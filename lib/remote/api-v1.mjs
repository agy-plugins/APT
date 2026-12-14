import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import {
  acquireScopedOperationLockInDb,
  openStoreDb,
  queryActiveThreadsByScope,
  queryAllCoordinators,
  queryCoordinatorByConversationId,
  queryDecisionById,
  queryTasksByScope,
  queryThreadById,
  queryThreadByLocalIdInScope,
  releaseScopedOperationLockInDb,
  transitionScopedOperationLockToCooldownInDb,
} from '../db.mjs';
import { getThreadEngineType, normalizeEngineType } from '../engines/index.mjs';
import {
  cancelCascadeInvocation,
  connectPost,
  forceStopCascadeTree,
  isCascadeNotRunningError,
  resolveLsEndpoint,
  sendUserCascadeMessage,
} from '../ls-client.mjs';
import {
  buildBoardDecisions,
  buildStateTasksPayload,
  computeScopeTodoSummaryFast,
  dispatchThread,
  executeDecisionAction,
  executeTaskAction,
  executeTaskDossierAction,
  executeTaskTodosAction,
  getCachedCoordinatorLiveState,
  getTaskDossierForScope,
  isSameScopeKey,
  isTaskDossierRefreshThread,
  listTasksForScope,
  loadSettings,
  manageTasks,
  normalizeKey,
  normalizeThreadType,
  probeCoordinatorLiveState,
  resolveAppLocale,
  uriToPath,
} from '../store.mjs';
import {
  extractUserMessageWithQuotes,
  loadTranscriptSteps,
  parseThreadTranscript,
} from '../transcript.mjs';
import { formatClearSessionCookie, formatSessionCookie } from './auth.mjs';

const LS_SVC = 'exa.language_server_pb.LanguageServerService';
const LS_PROBE_CACHE_TTL_MS = 1500;
const COORD_SEND_LOCK_KIND = 'remote_coord_send';
const COORD_SEND_IDEMPOTENCY_TTL_MS = 60 * 1000;
const COORD_SEND_INFLIGHT_TTL_MS = 30 * 1000;
const COORD_MESSAGE_MAX_CHARS = 64 * 1024;
const CLIENT_REQUEST_ID_MAX_LEN = 128;
const CLIENT_REQUEST_ID_CONTROL_RE = /[\x00-\x1f\x7f]/;

const FORBIDDEN_COORD_SEND_KEYS = new Set([
  'customagentspec',
  'custom_agent_spec',
  'model',
  'modelid',
  'modelenum',
  'modeloralias',
  'modelalias',
  'cascadeconfig',
  'cascade_config',
  'plannerconfig',
  'planner_config',
  'reasoningeffort',
  'effort',
]);

function parseBoolFlag(val, fallback = false) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === '1' || s === 'true') return true;
  if (s === '0' || s === 'false') return false;
  return fallback;
}

function makeErrorPayload(statusCode, code, message, extra = {}) {
  return {
    statusCode,
    body: {
      ok: false,
      statusCode,
      code,
      errorCode: code,
      error: message,
      ...extra,
    },
  };
}

function getCoordDisplayName(coord) {
  const rawProject = String(coord?.projectName || '').trim();
  if (rawProject) return rawProject;
  const wsPath = String(coord?.workspacePath || coord?.repoRoot || '').trim();
  if (wsPath) return basename(wsPath) || wsPath;
  const title = String(coord?.title || '')
    .replace(/^(?:\[Coordinator\]\s*)+/i, '')
    .trim();
  return title || String(coord?.key || 'Project');
}

function lookupProjectSettingsValue(projectsMap, scopeKey, workspacePath = '') {
  if (!projectsMap || typeof projectsMap !== 'object') return null;
  for (const cand of [scopeKey, workspacePath].filter(Boolean)) {
    if (Object.prototype.hasOwnProperty.call(projectsMap, cand) && projectsMap[cand]) {
      return projectsMap[cand];
    }
  }
  const targets = new Set([scopeKey, workspacePath].filter(Boolean).map((x) => normalizeKey(x)));
  for (const [k, v] of Object.entries(projectsMap)) {
    if (v && typeof v === 'object' && targets.has(normalizeKey(k))) {
      return v;
    }
  }
  return null;
}

function resolveEffectiveEngineForDispatch(settings, scopeKey, workspacePath, threadType, explicitEngine) {
  const rawEngine = String(explicitEngine || '').trim();
  if (rawEngine) {
    return normalizeEngineType(rawEngine);
  }
  const projEntry = lookupProjectSettingsValue(settings?.projects, scopeKey, workspacePath);
  const candidate =
    projEntry?.defaultEngines?.[threadType] ||
    projEntry?.codex?.defaultEngines?.[threadType] ||
    settings?.defaultEngines?.[threadType] ||
    settings?.codex?.defaultEngines?.[threadType] ||
    'antigravity';
  return normalizeEngineType(candidate, 'antigravity');
}

/**
 * Detects UNC paths (`\\host\share`, `//host/share`), Windows device paths (`\\.\`, `\\?\`),
 * and non-local `file://host/...` URIs to prevent host SMB NTLM relay / device open before fs calls.
 */
export function isUnsafeUncOrDevicePath(rawPath) {
  const raw = String(rawPath ?? '').trim();
  if (!raw) return false;
  if (/[\x00-\x1f\x7f]/.test(raw)) return true;
  if (/^[\\/]{2}/.test(raw)) return true;
  if (/^file:\/\//i.test(raw)) {
    const afterScheme = raw.slice('file://'.length);
    if (/^[\\/]{2}/.test(afterScheme)) return true;
    const slashIdx = afterScheme.search(/[\\/]/);
    const authority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
    const cleanAuth = authority.trim().toLowerCase();
    if (cleanAuth && cleanAuth !== 'localhost') {
      return true;
    }
  }
  try {
    const decoded = String(uriToPath(raw) || '').trim();
    if (decoded && (/^[\\/]{2}/.test(decoded) || /[\x00-\x1f\x7f]/.test(decoded))) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * Validates scope aliases (`workspace`/`workspacePath`, `workspaceKey`/`scopeKey`) individually
 * and rejects `worktreePath`, UNC/device paths, or conflicting scope alias pairs.
 */
export function validateAndExtractScopeAliases(params = {}) {
  const src = params && typeof params === 'object' ? params : {};
  if (src.worktreePath !== undefined && String(src.worktreePath).trim() !== '') {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_worktree_path',
      error: 'Remote requests are forbidden from specifying arbitrary worktreePath.',
    };
  }

  const rawWsPath = String(src.workspacePath ?? '').trim();
  const rawWorkspace = String(src.workspace ?? '').trim();
  const rawWsKey = String(src.workspaceKey ?? '').trim();
  const rawScopeKey = String(src.scopeKey ?? '').trim();
  const rawCoordId = String(src.coordinatorId ?? '').trim();
  const rawConvId = String(src.conversationId ?? '').trim();
  const rawProjId =
    src.projectId && src.projectId !== 'outside-of-project'
      ? String(src.projectId).trim()
      : '';
  const rawThreadId = String(src.threadId ?? '').trim();

  if (isUnsafeUncOrDevicePath(rawWsPath) || isUnsafeUncOrDevicePath(rawWorkspace)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_unsafe_path',
      error: 'UNC and Windows device paths are forbidden.',
    };
  }
  if (isUnsafeUncOrDevicePath(rawWsKey) || isUnsafeUncOrDevicePath(rawScopeKey)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_unsafe_path',
      error: 'UNC and Windows device paths are forbidden in scope keys.',
    };
  }

  if (rawWsPath && rawWorkspace) {
    const normWsPath = normalizeKey(uriToPath(rawWsPath));
    const normWorkspace = normalizeKey(uriToPath(rawWorkspace));
    if (!normWsPath || !normWorkspace || normWsPath !== normWorkspace) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_scope_alias_mismatch',
        error: 'Conflicting workspace and workspacePath aliases rejected.',
      };
    }
  }

  if (rawWsKey && rawScopeKey && !isSameScopeKey(rawWsKey, rawScopeKey)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'forbidden_scope_alias_mismatch',
      error: 'Conflicting workspaceKey and scopeKey aliases rejected.',
    };
  }

  const pathValues = [];
  if (rawWsPath) pathValues.push(rawWsPath);
  if (rawWorkspace) pathValues.push(rawWorkspace);

  const keyValues = [];
  if (rawWsKey) keyValues.push(rawWsKey);
  if (rawScopeKey) keyValues.push(rawScopeKey);

  return {
    ok: true,
    rawWsPath,
    rawWorkspace,
    pathValues,
    rawWsKey,
    rawScopeKey,
    keyValues,
    rawCoordId,
    rawConvId,
    rawProjId,
    rawThreadId,
    hasWorkspaceKeyAlias: Object.prototype.hasOwnProperty.call(src, 'workspaceKey'),
    hasScopeKeyAlias: Object.prototype.hasOwnProperty.call(src, 'scopeKey'),
    hasWorkspaceAlias: Object.prototype.hasOwnProperty.call(src, 'workspace'),
    hasWorkspacePathAlias: Object.prototype.hasOwnProperty.call(src, 'workspacePath'),
  };
}

/**
 * Resolves a registered Coordinator scope from input parameters.
 * Rejects unregistered scopes, worktreePath, UNC paths, or conflicting scope aliases Fail-Closed.
 */
export function resolveRegisteredCoordinatorScope(db, params = {}) {
  const extracted = validateAndExtractScopeAliases(params);
  if (!extracted.ok) {
    return extracted;
  }

  const coordinatorsMap = queryAllCoordinators(db);
  const allCoords = Object.values(coordinatorsMap).filter((c) => c && c.key);

  const findByScopeKey = (sk) => {
    const clean = String(sk || '').trim();
    if (!clean) return null;
    if (coordinatorsMap[clean]) return coordinatorsMap[clean];
    const norm = normalizeKey(clean);
    return (
      allCoords.find(
        (c) => isSameScopeKey(c.key, clean) || (norm && normalizeKey(c.key) === norm),
      ) || null
    );
  };

  const findByPath = (p) => {
    if (isUnsafeUncOrDevicePath(p)) return null;
    const decoded = uriToPath(p);
    if (!decoded) return null;
    const norm = normalizeKey(decoded);
    if (!norm) return null;
    return (
      allCoords.find((c) => {
        if (isSameScopeKey(c.key, norm)) return true;
        if (c.workspacePath && normalizeKey(c.workspacePath) === norm) return true;
        if (c.repoRoot && normalizeKey(c.repoRoot) === norm) return true;
        return false;
      }) || null
    );
  };

  const findByCoordId = (cid) => {
    if (!cid) return null;
    return allCoords.find((c) => c.conversationId === cid) || null;
  };

  const findByProjId = (pid) => {
    if (!pid) return null;
    return allCoords.find((c) => c.projectId === pid) || null;
  };

  const resolvedCoords = [];
  if (extracted.rawCoordId) {
    const hit = findByCoordId(extracted.rawCoordId);
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unregistered_scope',
        error: `Unregistered coordinatorId "${extracted.rawCoordId}".`,
      };
    }
    resolvedCoords.push(hit);
  }
  for (const kVal of extracted.keyValues) {
    const hit = findByScopeKey(kVal);
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unregistered_scope',
        error: `Unregistered scope key "${kVal}".`,
      };
    }
    resolvedCoords.push(hit);
  }
  for (const pVal of extracted.pathValues) {
    const hit = findByPath(pVal);
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unregistered_scope',
        error: `Unregistered workspacePath "${pVal}".`,
      };
    }
    resolvedCoords.push(hit);
  }
  if (extracted.rawProjId) {
    const hit = findByProjId(extracted.rawProjId);
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_unregistered_scope',
        error: `Unregistered projectId "${extracted.rawProjId}".`,
      };
    }
    resolvedCoords.push(hit);
  }

  if (resolvedCoords.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      code: 'scope_required',
      error: 'A registered coordinatorId, workspaceKey, or workspacePath is required.',
    };
  }

  const primary = resolvedCoords[0];
  for (const other of resolvedCoords.slice(1)) {
    if (!isSameScopeKey(primary.key, other.key)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_cross_project',
        error: 'Scope identifiers refer to different registered projects.',
      };
    }
  }

  return { ok: true, coordinator: primary, coordinatorsMap };
}

function summarizeCoordinatorRecord(coord, db, { liveState = null, locale = 'en' } = {}) {
  const scopeKey = coord.key;
  const activeThreads = queryActiveThreadsByScope(db, scopeKey, { includeTaskPrompt: false }).filter(
    (t) => t && !isTaskDossierRefreshThread(t),
  );
  const runningThreadCount = activeThreads.filter(
    (t) => t.runState === 'RUN_STATE_RUNNING' || Boolean(t.hasPendingBgTask),
  ).length;
  const waitingThreadCount = activeThreads.filter(
    (t) => t.runState === 'RUN_STATE_WAITING_FOR_USER',
  ).length;

  const regCtx = {
    __isDbScopeContext: true,
    __db: db,
    coordinators: { [scopeKey]: coord },
  };
  const decisions = buildBoardDecisions(
    { scopeKey, projectId: coord.projectId || '', coordinatorId: coord.conversationId || '' },
    activeThreads,
    { reg: regCtx, locale },
  );

  const tasks = queryTasksByScope(db, scopeKey, { includeArchived: false });
  const workspacePath = coord.workspacePath || coord.repoRoot || '';
  let openTodoCount = 0;
  try {
    const todoSum = computeScopeTodoSummaryFast({
      scopeKey,
      baseDir: workspacePath,
      tasks,
      tasksDigest: `${tasks.length}`,
    });
    openTodoCount = (Number(todoSum?.todoOpenCount) || 0) + (Number(todoSum?.todoDocOpenCount) || 0);
  } catch {
    openTodoCount = 0;
  }

  const effectiveLive = liveState || (coord.conversationId ? getCachedCoordinatorLiveState(coord.conversationId) : null);

  return {
    scopeKey,
    coordinatorId: coord.conversationId || '',
    projectId: coord.projectId || '',
    projectName: getCoordDisplayName(coord),
    workspacePath,
    defaultBranch: coord.defaultBranch || '',
    updatedAt: coord.updatedAt || coord.boundAt || coord.createdAt || '',
    activeThreadCount: activeThreads.length,
    runningThreadCount,
    waitingThreadCount,
    pendingDecisionCount: decisions.length,
    activeTaskCount: tasks.length,
    openTodoCount,
    coordinatorLive: effectiveLive
      ? {
          runState: effectiveLive.runState || '',
          isRunning: Boolean(effectiveLive.isRunning),
          waitingForUserLocked: effectiveLive.runState === 'RUN_STATE_WAITING_FOR_USER',
          currentStepTitle: effectiveLive.currentStepTitle || '',
          activeToolLabel: effectiveLive.activeToolLabel || '',
          stepsDone: Number(effectiveLive.stepsDone) || 0,
          stepsTotal: Number(effectiveLive.stepsTotal) || 0,
          stepsPercent: effectiveLive.stepsPercent ?? null,
          updatedAt: effectiveLive.updatedAt || '',
        }
      : null,
  };
}

function findForbiddenCoordSendKeys(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const hits = [];
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_COORD_SEND_KEYS.has(String(key || '').trim().toLowerCase())) {
      hits.push(key);
    }
  }
  return hits;
}

function normalizeTextForComparison(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
}

function getLatestUserStepIndex(steps) {
  let maxIdx = -1;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s && s.type === 'USER_INPUT') {
      const idx = Number.isInteger(s.step_index) ? s.step_index : i;
      if (idx > maxIdx) maxIdx = idx;
    }
  }
  return maxIdx;
}

function verifyMessageAppearedInTranscript(steps, baselineUserIdx, targetMessage, sentAfterMs) {
  const expectedNorm = normalizeTextForComparison(targetMessage);
  if (!expectedNorm || !Array.isArray(steps)) return false;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || step.type !== 'USER_INPUT') continue;
    const stepIdx = Number.isInteger(step.step_index) ? step.step_index : i;
    if (stepIdx <= baselineUserIdx) continue;
    const stepMs = step.created_at ? Date.parse(step.created_at) : NaN;
    if (Number.isFinite(stepMs) && stepMs < sentAfterMs - 5000) continue;
    const extracted = extractUserMessageWithQuotes(step.content || '');
    const stepTextNorm = normalizeTextForComparison(extracted?.text || step.content || '');
    // Strict full-string equality only (never substring .includes())
    if (stepTextNorm === expectedNorm) {
      return true;
    }
  }
  return false;
}

/**
 * Creates the unified `/_r/api/v1/*` request handler serving both native iOS Bearer clients
 * and browser Cookie sessions.
 */
export function createRemoteApiV1Handler(options = {}) {
  const authStore = options.authStore;
  const cookiePolicy = options.cookiePolicy;
  if (!authStore || !cookiePolicy) {
    throw new TypeError('createRemoteApiV1Handler requires authStore and cookiePolicy.');
  }

  const hostName = String(options.hostName || hostname() || 'APT Host').trim();
  const apiRevision = Number(options.apiRevision) || 41;
  const capabilities = Array.isArray(options.capabilities) ? [...options.capabilities] : [];

  const getDb = typeof options.getStateDb === 'function' ? options.getStateDb : () => openStoreDb();
  const resolveLsEndpointFn =
    typeof options.resolveLsEndpoint === 'function' ? options.resolveLsEndpoint : resolveLsEndpoint;
  const probeLsOnlineOverride =
    typeof options.probeLsOnline === 'function' ? options.probeLsOnline : null;
  const probeCoordinatorLiveStateFn =
    typeof options.probeCoordinatorLiveState === 'function'
      ? options.probeCoordinatorLiveState
      : probeCoordinatorLiveState;
  const getCachedCoordinatorLiveStateFn =
    typeof options.getCachedCoordinatorLiveState === 'function'
      ? options.getCachedCoordinatorLiveState
      : getCachedCoordinatorLiveState;
  const sendUserCascadeMessageFn =
    typeof options.sendUserCascadeMessage === 'function'
      ? options.sendUserCascadeMessage
      : sendUserCascadeMessage;
  const cancelCascadeInvocationFn =
    typeof options.cancelCascadeInvocation === 'function'
      ? options.cancelCascadeInvocation
      : cancelCascadeInvocation;
  const forceStopCascadeTreeFn =
    typeof options.forceStopCascadeTree === 'function'
      ? options.forceStopCascadeTree
      : forceStopCascadeTree;
  const dispatchThreadFn =
    typeof options.dispatchThread === 'function' ? options.dispatchThread : dispatchThread;
  const executeDecisionActionFn =
    typeof options.executeDecisionAction === 'function'
      ? options.executeDecisionAction
      : executeDecisionAction;
  const executeTaskTodosActionFn =
    typeof options.executeTaskTodosAction === 'function'
      ? options.executeTaskTodosAction
      : executeTaskTodosAction;
  const executeTaskDossierActionFn =
    typeof options.executeTaskDossierAction === 'function'
      ? options.executeTaskDossierAction
      : executeTaskDossierAction;
  const executeTaskActionFn =
    typeof options.executeTaskAction === 'function' ? options.executeTaskAction : executeTaskAction;
  const getTaskDossierForScopeFn =
    typeof options.getTaskDossierForScope === 'function'
      ? options.getTaskDossierForScope
      : getTaskDossierForScope;
  const manageTasksFn =
    typeof options.manageTasks === 'function' ? options.manageTasks : manageTasks;
  const listTasksForScopeFn =
    typeof options.listTasksForScope === 'function' ? options.listTasksForScope : listTasksForScope;
  const loadSettingsFn =
    typeof options.loadSettings === 'function' ? options.loadSettings : loadSettings;
  const resolveAppLocaleFn =
    typeof options.resolveAppLocale === 'function' ? options.resolveAppLocale : resolveAppLocale;
  const parseThreadTranscriptFn =
    typeof options.parseThreadTranscript === 'function'
      ? options.parseThreadTranscript
      : parseThreadTranscript;
  const loadTranscriptStepsFn =
    typeof options.loadTranscriptSteps === 'function'
      ? options.loadTranscriptSteps
      : loadTranscriptSteps;
  const acquireLockFn =
    typeof options.acquireScopedOperationLockInDb === 'function'
      ? options.acquireScopedOperationLockInDb
      : acquireScopedOperationLockInDb;
  const transitionCooldownFn =
    typeof options.transitionScopedOperationLockToCooldownInDb === 'function'
      ? options.transitionScopedOperationLockToCooldownInDb
      : transitionScopedOperationLockToCooldownInDb;
  const releaseLockFn =
    typeof options.releaseScopedOperationLockInDb === 'function'
      ? options.releaseScopedOperationLockInDb
      : releaseScopedOperationLockInDb;

  let lsProbeCache = { checkedAt: 0, online: false };

  async function checkLsOnline({ force = false } = {}) {
    if (probeLsOnlineOverride) {
      try {
        const online = Boolean(await probeLsOnlineOverride({ force }));
        lsProbeCache = { checkedAt: Date.now(), online };
        return online;
      } catch {
        lsProbeCache = { checkedAt: Date.now(), online: false };
        return false;
      }
    }
    const nowMs = Date.now();
    if (!force && lsProbeCache.checkedAt > 0 && nowMs - lsProbeCache.checkedAt < LS_PROBE_CACHE_TTL_MS) {
      return lsProbeCache.online;
    }
    let online = false;
    try {
      const ep = resolveLsEndpointFn();
      if (!ep || !ep.address) {
        online = false;
      } else {
        await connectPost(LS_SVC, 'GetCascadeModelConfigData', {}, 1500, { endpoint: ep });
        online = true;
      }
    } catch {
      online = false;
    }
    lsProbeCache = { checkedAt: Date.now(), online };
    return online;
  }

  function inferErrStatus(err, fallback = 500) {
    const explicit = Number(err?.statusCode);
    if (Number.isInteger(explicit) && explicit >= 400 && explicit < 600) {
      return explicit;
    }
    const msg = String(err?.message || '');
    if (/Cross-project access denied|retired|forbidden|unauthorized|worker thread/i.test(msg)) {
      return 403;
    }
    if (/not found/i.test(msg)) return 404;
    if (/conflict|already in progress|recently/i.test(msg)) return 409;
    if (/invalid|required|must/i.test(msg)) return 400;
    return fallback;
  }

  async function handleRequest({ method, pathname, query = {}, body = {}, auth = null, headers = {}, clientIp = '' }) {
    const normMethod = String(method || 'GET').toUpperCase();
    const locale = resolveAppLocaleFn();

    // 1. GET /_r/api/v1/health
    if (pathname === '/_r/api/v1/health') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      if (!auth?.authenticated) {
        return {
          statusCode: 200,
          body: { ok: true, apiVersion: 'v1', authRequired: true },
        };
      }
      const lsOnline = await checkLsOnline();
      return {
        statusCode: 200,
        body: {
          ok: true,
          apiVersion: 'v1',
          authRequired: false,
          lsOnline,
          apiRevision,
          hostName,
          capabilities,
          role: auth.device.role,
          deviceId: auth.device.id,
        },
      };
    }

    // 2. POST /_r/api/v1/auth/redeem
    if (pathname === '/_r/api/v1/auth/redeem') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      const clientHint = String(headers['x-apt-remote-client'] || '').trim().toLowerCase();
      if (clientHint !== 'web' && clientHint !== 'ios') {
        return makeErrorPayload(403, 'forbidden_client_header', 'X-APT-Remote-Client header must be "web" or "ios".');
      }
      const rawClientMode = String(body.clientMode || '').trim().toLowerCase();
      const lockedClientMode = clientHint === 'ios' ? 'bearer' : 'cookie';
      if (rawClientMode && rawClientMode !== lockedClientMode) {
        return makeErrorPayload(
          400,
          'invalid_client_mode',
          `clientMode "${rawClientMode}" conflicts with X-APT-Remote-Client "${clientHint}" (expected "${lockedClientMode}").`,
        );
      }
      const clientMode = lockedClientMode;

      const redeemed = authStore.redeemPairing({
        pairToken: body.pairToken ?? '',
        shortCode: body.shortCode ?? '',
        pairId: body.pairId ?? '',
        deviceName: body.deviceName ?? '',
        platform: body.platform ?? (clientHint === 'ios' ? 'ios' : 'web'),
        userAgent: String(headers['user-agent'] || ''),
        remoteIp: clientIp,
      });

      if (!redeemed.ok) {
        return makeErrorPayload(redeemed.statusCode || 401, redeemed.errorCode || 'invalid_pairing', redeemed.error || 'Pairing failed.', {
          ...(redeemed.attemptsRemaining !== undefined ? { attemptsRemaining: redeemed.attemptsRemaining } : {}),
        });
      }

      if (clientMode === 'bearer') {
        return {
          statusCode: 200,
          body: {
            ok: true,
            token: redeemed.token,
            device: redeemed.device,
            hostName: redeemed.hostName || hostName,
            apiRev: redeemed.apiRev || apiRevision,
            role: redeemed.device.role,
          },
        };
      }

      return {
        statusCode: 200,
        headers: {
          'Set-Cookie': formatSessionCookie(cookiePolicy, redeemed.token),
        },
        body: {
          ok: true,
          device: redeemed.device,
          csrfToken: redeemed.csrfToken,
          hostName: redeemed.hostName || hostName,
          apiRev: redeemed.apiRev || apiRevision,
          role: redeemed.device.role,
        },
      };
    }

    // All remaining endpoints require authentication
    if (!auth?.authenticated || !auth?.device) {
      return makeErrorPayload(401, 'unauthorized', 'Authentication required.');
    }

    const isControl = auth.device.role === 'control';

    // 3. GET /_r/api/v1/auth/session
    if (pathname === '/_r/api/v1/auth/session') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      return {
        statusCode: 200,
        body: {
          ok: true,
          authenticated: true,
          device: auth.device,
          role: auth.device.role,
          authMode: auth.authMode,
          hostName,
          apiRev: apiRevision,
          ...(auth.authMode === 'cookie' ? { csrfToken: auth.csrfToken } : {}),
        },
      };
    }

    // 4. GET /_r/api/v1/auth/devices
    if (pathname === '/_r/api/v1/auth/devices') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      if (!isControl) {
        const allDevices = authStore.listDevices();
        const ownDevices = allDevices.filter((d) => d && d.id === auth.device.id);
        return {
          statusCode: 200,
          body: {
            ok: true,
            devices: ownDevices.length > 0 ? ownDevices : [auth.device],
          },
        };
      }
      return {
        statusCode: 200,
        body: {
          ok: true,
          devices: authStore.listDevices(),
        },
      };
    }

    // 5. POST /_r/api/v1/auth/revoke
    if (pathname === '/_r/api/v1/auth/revoke') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      const selfFlag = body.self === true;
      const allFlag = body.all === true;
      const targetDeviceId = String(body.deviceId || '').trim();
      if (!isControl) {
        const onlySelf =
          selfFlag && !allFlag && (!targetDeviceId || targetDeviceId === auth.device.id);
        if (!onlySelf) {
          return makeErrorPayload(
            403,
            'forbidden_readonly',
            'Read-only device may only revoke itself with { self: true }.',
          );
        }
      }

      if (allFlag) {
        const exceptDeviceId = body.exceptCurrent ? auth.device.id : '';
        const res = authStore.revokeAllDevices({ exceptDeviceId });
        const selfRevoked = !exceptDeviceId;
        return {
          statusCode: 200,
          ...(selfRevoked && auth.authMode === 'cookie'
            ? { headers: { 'Set-Cookie': formatClearSessionCookie(cookiePolicy) } }
            : {}),
          body: {
            ok: true,
            revokedCount: res.revokedCount,
            selfRevoked,
          },
        };
      }

      const resolvedTargetId = selfFlag ? auth.device.id : targetDeviceId;
      if (!resolvedTargetId) {
        return makeErrorPayload(400, 'invalid_request', 'Specify `deviceId` or `{ self: true }`.');
      }
      const res = authStore.revokeDevice(resolvedTargetId);
      if (!res.ok) {
        return makeErrorPayload(404, 'device_not_found', `Device "${resolvedTargetId}" not found.`);
      }
      const selfRevoked = resolvedTargetId === auth.device.id;
      return {
        statusCode: 200,
        ...(selfRevoked && auth.authMode === 'cookie'
          ? { headers: { 'Set-Cookie': formatClearSessionCookie(cookiePolicy) } }
          : {}),
        body: {
          ok: true,
          revoked: true,
          deviceId: resolvedTargetId,
          alreadyRevoked: Boolean(res.alreadyRevoked),
          selfRevoked,
          device: res.device,
        },
      };
    }

    // 6. GET /_r/api/v1/summary
    if (pathname === '/_r/api/v1/summary') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      const db = getDb();
      const lsOnline = await checkLsOnline();
      const coords = Object.values(queryAllCoordinators(db)).filter((c) => c && c.key);
      coords.sort((a, b) =>
        String(b.updatedAt || b.boundAt || '').localeCompare(String(a.updatedAt || a.boundAt || '')),
      );
      const projects = coords.map((c) => summarizeCoordinatorRecord(c, db, { locale }));
      const totals = projects.reduce(
        (acc, p) => {
          acc.activeThreadCount += p.activeThreadCount;
          acc.runningThreadCount += p.runningThreadCount;
          acc.pendingDecisionCount += p.pendingDecisionCount;
          acc.openTodoCount += p.openTodoCount;
          return acc;
        },
        { activeThreadCount: 0, runningThreadCount: 0, pendingDecisionCount: 0, openTodoCount: 0 },
      );

      return {
        statusCode: 200,
        body: {
          ok: true,
          hostName,
          lsOnline,
          apiRevision,
          projectCount: projects.length,
          activeThreadCount: totals.activeThreadCount,
          runningThreadCount: totals.runningThreadCount,
          pendingDecisionCount: totals.pendingDecisionCount,
          openTodoCount: totals.openTodoCount,
          projects,
        },
      };
    }

    // 7. GET /_r/api/v1/projects
    if (pathname === '/_r/api/v1/projects') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      const db = getDb();
      const lsOnline = await checkLsOnline();
      const coords = Object.values(queryAllCoordinators(db)).filter((c) => c && c.key);
      coords.sort((a, b) =>
        String(b.updatedAt || b.boundAt || '').localeCompare(String(a.updatedAt || a.boundAt || '')),
      );

      const activeCoordId = String(query.activeCoordinatorId || '').trim();
      const probeIds = new Set();
      if (isControl && lsOnline) {
        if (activeCoordId && coords.some((c) => c.conversationId === activeCoordId)) {
          probeIds.add(activeCoordId);
        }
        for (const c of coords.slice(0, 3)) {
          if (c.conversationId) probeIds.add(c.conversationId);
        }
      }

      const liveByCoordId = new Map();
      if (probeIds.size > 0) {
        await Promise.all(
          [...probeIds].map(async (cid) => {
            try {
              const live = await probeCoordinatorLiveStateFn(cid, { timeoutMs: 450 });
              if (live) liveByCoordId.set(cid, live);
            } catch {
              // Ignore single probe error
            }
          }),
        );
      }

      const projects = coords.map((c) =>
        summarizeCoordinatorRecord(c, db, {
          liveState: liveByCoordId.get(c.conversationId) || null,
          locale,
        }),
      );

      return {
        statusCode: 200,
        body: {
          ok: true,
          hostName,
          lsOnline,
          apiRevision,
          probedCoordinatorIds: [...probeIds],
          projects,
        },
      };
    }

    // 8. GET /_r/api/v1/decisions
    if (pathname === '/_r/api/v1/decisions') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      const db = getDb();
      const lsOnline = await checkLsOnline();
      const hasScopeFilter = Boolean(
        query.coordinatorId || query.workspaceKey || query.scopeKey || query.workspacePath || query.workspace || query.projectId,
      );
      let targetCoords = [];
      if (hasScopeFilter) {
        const scoped = resolveRegisteredCoordinatorScope(db, query);
        if (!scoped.ok) {
          return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
        }
        targetCoords = [scoped.coordinator];
      } else {
        targetCoords = Object.values(queryAllCoordinators(db)).filter((c) => c && c.key);
      }

      const decisions = [];
      for (const coord of targetCoords) {
        const regCtx = {
          __isDbScopeContext: true,
          __db: db,
          coordinators: { [coord.key]: coord },
        };
        const items = buildBoardDecisions(
          {
            scopeKey: coord.key,
            projectId: coord.projectId || '',
            coordinatorId: coord.conversationId || '',
          },
          null,
          { reg: regCtx, locale },
        );
        const projectName = getCoordDisplayName(coord);
        for (const item of items) {
          const opts = Array.isArray(item.options)
            ? item.options.map((o) => {
                const act = String(o?.action || 'send_coordinator').trim();
                const requiresLs = act !== 'dismiss' && act !== 'archive_thread';
                return {
                  ...o,
                  requiresLsOnline: requiresLs,
                  executable: isControl && (!requiresLs || lsOnline),
                };
              })
            : [];
          decisions.push({
            ...item,
            scopeKey: item.workspaceKey || coord.key,
            coordinatorId: item.coordinatorId || coord.conversationId || '',
            projectId: item.projectId || coord.projectId || '',
            projectName,
            lsOnline,
            canMutate: isControl,
            canDismiss: isControl,
            canSendToCoordinator: isControl && lsOnline,
            options: opts,
          });
        }
      }

      return {
        statusCode: 200,
        body: {
          ok: true,
          hostName,
          lsOnline,
          total: decisions.length,
          decisions,
        },
      };
    }

    // 9. POST /_r/api/v1/decisions/resolve (control only)
    if (pathname === '/_r/api/v1/decisions/resolve') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      if (!isControl) {
        return makeErrorPayload(403, 'forbidden_readonly', 'Read-only device cannot resolve decisions.');
      }
      const db = getDb();
      const aliasCheck = validateAndExtractScopeAliases(body);
      if (!aliasCheck.ok) {
        return makeErrorPayload(aliasCheck.statusCode, aliasCheck.code, aliasCheck.error);
      }
      const decisionId = String(body.decisionId || '').trim();
      const optionId = String(body.optionId || '').trim();
      const requestedAction = String(body.action || '').trim();
      const requestedCustom = String(body.customMessage ?? body.customReply ?? '').trim();
      const explicitDec = decisionId ? queryDecisionById(db, decisionId) : null;

      let resolvedCoord = null;
      const hasScopeParam = Boolean(
        body.coordinatorId || body.workspaceKey || body.scopeKey || body.workspacePath || body.workspace || body.projectId,
      );
      if (hasScopeParam) {
        const scoped = resolveRegisteredCoordinatorScope(db, body);
        if (!scoped.ok) {
          return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
        }
        resolvedCoord = scoped.coordinator;
        if (explicitDec?.workspaceKey && !isSameScopeKey(explicitDec.workspaceKey, resolvedCoord.key)) {
          return makeErrorPayload(403, 'forbidden_cross_project', 'Decision belongs to a different project scope.');
        }
      } else if (explicitDec?.workspaceKey) {
        const scoped = resolveRegisteredCoordinatorScope(db, { workspaceKey: explicitDec.workspaceKey });
        if (!scoped.ok) {
          return makeErrorPayload(403, 'forbidden_unregistered_scope', 'Decision project scope is not registered.');
        }
        resolvedCoord = scoped.coordinator;
      } else if (body.threadId) {
        const cleanTid = String(body.threadId).trim();
        const th = queryThreadById(db, cleanTid, { includeTaskPrompt: false });
        if (th?.workspaceKey) {
          const scoped = resolveRegisteredCoordinatorScope(db, { workspaceKey: th.workspaceKey });
          if (!scoped.ok) {
            return makeErrorPayload(403, 'forbidden_unregistered_scope', 'Thread project scope is not registered.');
          }
          resolvedCoord = scoped.coordinator;
        }
      }

      if (!resolvedCoord) {
        return makeErrorPayload(403, 'forbidden_unregistered_scope', 'Target decision scope must belong to a registered project.');
      }

      // Check local threadId references inside resolved scope if no explicit decision
      if (!explicitDec && body.threadId) {
        const cleanTid = String(body.threadId).trim();
        const byId = queryThreadById(db, cleanTid, { includeTaskPrompt: false });
        const byLocal = byId ? null : queryThreadByLocalIdInScope(db, resolvedCoord.key, cleanTid);
        const foundTh = byId || byLocal;
        if (foundTh && !isSameScopeKey(foundTh.workspaceKey, resolvedCoord.key)) {
          return makeErrorPayload(403, 'forbidden_cross_project', 'Thread belongs to a different project scope.');
        }
      }

      const matchedOption =
        explicitDec && optionId
          ? (explicitDec.options || []).find((o) => o && o.id === optionId) || null
          : null;
      const effectiveAction = requestedAction
        ? requestedAction
        : requestedCustom
          ? 'custom_reply'
          : matchedOption?.action || (decisionId && !explicitDec && !optionId ? 'dismiss' : 'send_coordinator');

      const requiresCoordinatorDelivery =
        effectiveAction !== 'dismiss' && effectiveAction !== 'archive_thread';
      if (requiresCoordinatorDelivery) {
        const online = await checkLsOnline({ force: true });
        if (!online) {
          return makeErrorPayload(
            503,
            'LS_OFFLINE',
            'Antigravity Language Server is offline; cannot deliver decision to Coordinator.',
          );
        }
      }

      try {
        const res = await executeDecisionActionFn({
          decisionId,
          optionId,
          action: requestedAction,
          dismissedBy: body.dismissedBy || '',
          threadId: body.threadId || '',
          autoKind: body.autoKind || '',
          lastCommit: body.lastCommit || '',
          message: body.message || '',
          customMessage: body.customMessage ?? body.customReply ?? '',
          label: body.label || '',
          title: body.title || '',
          summary: body.summary || '',
          workspacePath: resolvedCoord.workspacePath || resolvedCoord.repoRoot || '',
          workspaceKey: resolvedCoord.key,
          coordinatorId: resolvedCoord.conversationId || '',
          projectId: resolvedCoord.projectId || '',
        });
        if (res && res.ok === false) {
          const st = res.alreadyResolved || res.inProgress ? 409 : 400;
          return makeErrorPayload(st, res.reason || 'decision_action_rejected', res.error || 'Decision action failed.', { result: res });
        }
        return {
          statusCode: 200,
          body: {
            ok: true,
            scopeKey: resolvedCoord.key,
            coordinatorId: resolvedCoord.conversationId || '',
            ...res,
          },
        };
      } catch (err) {
        const st = inferErrStatus(err, 400);
        return makeErrorPayload(st, err?.code || 'decision_action_failed', err?.message || 'Decision action failed.');
      }
    }

    // 10. GET /_r/api/v1/tasks
    if (pathname === '/_r/api/v1/tasks') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      const db = getDb();
      const hasScopeFilter = Boolean(
        query.coordinatorId || query.workspaceKey || query.scopeKey || query.workspacePath || query.workspace || query.projectId,
      );
      const includeArchived = parseBoolFlag(query.includeArchived, false);
      const includeThreads = parseBoolFlag(query.includeThreads, true);
      const statusFilter = String(query.status || '').trim().toLowerCase();

      if (hasScopeFilter) {
        const scoped = resolveRegisteredCoordinatorScope(db, query);
        if (!scoped.ok) {
          return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
        }
        const coord = scoped.coordinator;
        try {
          const res = await listTasksForScopeFn({
            workspaceKey: coord.key,
            workspacePath: coord.workspacePath || coord.repoRoot || '',
            coordinatorId: coord.conversationId || '',
            projectId: coord.projectId || '',
            taskId: query.taskId || '',
            status: statusFilter,
            includeArchived,
            includeThreads,
          });
          const projectName = getCoordDisplayName(coord);
          const tasks = (res.tasks || []).map((tk) => ({
            ...tk,
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            projectName,
          }));
          return {
            statusCode: 200,
            body: {
              ok: true,
              scopeKey: coord.key,
              coordinatorId: coord.conversationId || '',
              projectName,
              total: tasks.length,
              tasks,
            },
          };
        } catch (err) {
          return makeErrorPayload(inferErrStatus(err, 400), err?.code || 'tasks_error', err?.message || 'Failed to list tasks.');
        }
      }

      // Cross-project aggregation across all registered coordinators
      const coords = Object.values(queryAllCoordinators(db)).filter((c) => c && c.key);
      const allTasks = [];
      for (const coord of coords) {
        const scopeKey = coord.key;
        const rawTasks = queryTasksByScope(db, scopeKey, { includeArchived });
        const activeThreads = queryActiveThreadsByScope(db, scopeKey, { includeTaskPrompt: false }).filter(
          (t) => t && !isTaskDossierRefreshThread(t),
        );
        const regCtx = {
          __isDbScopeContext: true,
          __db: db,
          coordinators: { [scopeKey]: coord },
          tasks: Object.fromEntries(rawTasks.map((tk) => [tk.taskKey, tk])),
          threads: Object.fromEntries(activeThreads.map((th) => [th.threadId, th])),
        };
        const payload = buildStateTasksPayload(regCtx, scopeKey, activeThreads, {
          baseDir: coord.workspacePath || coord.repoRoot || '',
          resolveDiskRoadmapSummary: true,
        });
        const threadsByTask = new Map();
        for (const th of activeThreads) {
          if (!th.taskId) continue;
          if (!threadsByTask.has(th.taskId)) threadsByTask.set(th.taskId, []);
          threadsByTask.get(th.taskId).push({
            threadId: th.threadId,
            localId: th.localId || '',
            title: th.title || '',
            engine: getThreadEngineType(th),
            runState: th.runState || 'RUN_STATE_IDLE',
            branch: th.branch || '',
            updatedAt: th.updatedAt || '',
          });
        }
        const projectName = getCoordDisplayName(coord);
        for (const tk of payload.tasks || []) {
          if (statusFilter && statusFilter !== 'all' && tk.status !== statusFilter) continue;
          allTasks.push({
            ...tk,
            scopeKey,
            coordinatorId: coord.conversationId || '',
            projectName,
            ...(includeThreads ? { threads: threadsByTask.get(tk.taskKey) || [] } : {}),
          });
        }
      }

      return {
        statusCode: 200,
        body: {
          ok: true,
          total: allTasks.length,
          tasks: allTasks,
        },
      };
    }

    // 11. POST /_r/api/v1/dispatch (control only)
    if (pathname === '/_r/api/v1/dispatch') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      if (!isControl) {
        return makeErrorPayload(403, 'forbidden_readonly', 'Read-only device cannot dispatch threads.');
      }
      const title = String(body.title || '').trim();
      const taskPrompt = String(body.taskPrompt || '').trim();
      if (!title || !taskPrompt) {
        return makeErrorPayload(400, 'invalid_request', 'Both `title` and `taskPrompt` are required.');
      }

      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, body);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      const coord = scoped.coordinator;
      const hasExplicitCreateWt =
        body.createWorktree !== undefined && body.createWorktree !== null && body.createWorktree !== '';
      const explicitCreateWt = hasExplicitCreateWt ? parseBoolFlag(body.createWorktree, true) : undefined;
      const resolvedThreadType = normalizeThreadType(
        body.threadType || '',
        explicitCreateWt ?? true,
      );

      let resolvedEngine;
      try {
        const settings = loadSettingsFn();
        resolvedEngine = resolveEffectiveEngineForDispatch(
          settings,
          coord.key,
          coord.workspacePath || coord.repoRoot || '',
          resolvedThreadType,
          body.engine,
        );
      } catch (err) {
        return makeErrorPayload(400, 'invalid_engine', err?.message || 'Unsupported execution engine.');
      }

      if (resolvedEngine === 'antigravity') {
        const online = await checkLsOnline({ force: true });
        if (!online) {
          return makeErrorPayload(
            503,
            'LS_OFFLINE',
            'Antigravity Language Server is offline; cannot dispatch Antigravity thread.',
            { engine: 'antigravity' },
          );
        }
      }

      try {
        const thread = await dispatchThreadFn({
          workspacePath: coord.workspacePath || coord.repoRoot || '',
          workspaceKey: coord.key,
          coordinatorId: coord.conversationId || '',
          projectId: coord.projectId || '',
          title,
          taskPrompt,
          branch: body.branch || '',
          baseRef: body.baseRef || '',
          model: body.model || '',
          threadType: body.threadType || '',
          engine: resolvedEngine,
          reasoningEffort: body.reasoningEffort || body.effort || '',
          effort: body.effort || body.reasoningEffort || '',
          permissionMode: body.permissionMode || '',
          sandboxMode: body.sandboxMode || '',
          taskId: body.taskId || '',
          ...(hasExplicitCreateWt ? { createWorktree: explicitCreateWt } : {}),
        });
        return {
          statusCode: 200,
          body: {
            ok: true,
            engine: resolvedEngine,
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            thread,
          },
        };
      } catch (err) {
        return makeErrorPayload(
          inferErrStatus(err, 400),
          err?.code || 'dispatch_failed',
          err?.message || 'Failed to dispatch thread.',
        );
      }
    }

    // 12. POST /_r/api/v1/todos/advance (control only)
    if (pathname === '/_r/api/v1/todos/advance') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      if (!isControl) {
        return makeErrorPayload(403, 'forbidden_readonly', 'Read-only device cannot advance todos.');
      }
      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, body);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      const coord = scoped.coordinator;

      const online = await checkLsOnline({ force: true });
      if (!online) {
        return makeErrorPayload(
          503,
          'LS_OFFLINE',
          'Antigravity Language Server is offline; cannot advance todos to Coordinator.',
        );
      }

      const scopeParams = {
        workspacePath: coord.workspacePath || coord.repoRoot || '',
        workspaceKey: coord.key,
        coordinatorId: coord.conversationId || '',
        projectId: coord.projectId || '',
      };

      try {
        let res;
        if (Array.isArray(body.items) && body.items.length > 0) {
          res = await executeTaskTodosActionFn({
            action: 'advance_multi_todos',
            ...scopeParams,
            items: body.items,
            ...(body.note !== undefined ? { note: body.note } : {}),
            ...(body.message !== undefined ? { message: body.message } : {}),
          });
        } else if (body.taskId) {
          res = await executeTaskDossierActionFn({
            action: 'advance_todos',
            ...scopeParams,
            taskId: body.taskId,
            ...(body.todoIndices !== undefined ? { todoIndices: body.todoIndices } : {}),
            ...(body.todoLineHashes !== undefined ? { todoLineHashes: body.todoLineHashes } : {}),
            ...(body.todoItems !== undefined ? { todoItems: body.todoItems } : {}),
            ...(body.note !== undefined ? { note: body.note } : {}),
            ...(body.message !== undefined ? { message: body.message } : {}),
          });
        } else {
          return makeErrorPayload(
            400,
            'invalid_request',
            'Provide `items` array or `taskId` with `todoIndices`/`todoItems`.',
          );
        }

        return {
          statusCode: 200,
          body: {
            ok: true,
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            ...res,
          },
        };
      } catch (err) {
        return makeErrorPayload(
          inferErrStatus(err, 400),
          err?.code || 'todo_advance_failed',
          err?.message || 'Failed to advance todos.',
        );
      }
    }

    // 13. GET /_r/api/v1/coordinator/messages
    if (pathname === '/_r/api/v1/coordinator/messages') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, query);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      const coord = scoped.coordinator;
      if (!coord.conversationId) {
        return makeErrorPayload(404, 'coordinator_not_bound', 'Project has no bound Coordinator conversation.');
      }

      const rawLimit = Number(query.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
      const lsOnline = await checkLsOnline();

      let liveState = null;
      if (isControl && lsOnline) {
        try {
          liveState = await probeCoordinatorLiveStateFn(coord.conversationId, {
            forceRefresh: parseBoolFlag(query.refresh, false),
            timeoutMs: 450,
          });
        } catch {
          liveState = null;
        }
      }
      if (!liveState) {
        liveState = getCachedCoordinatorLiveStateFn(coord.conversationId) || null;
      }

      let parsedTranscript = { items: [], activeActivity: '', stepCount: 0 };
      try {
        parsedTranscript = parseThreadTranscriptFn(coord.conversationId) || {
          items: [],
          activeActivity: '',
          stepCount: 0,
        };
      } catch {
        parsedTranscript = { items: [], activeActivity: '', stepCount: 0 };
      }

      const allItems = Array.isArray(parsedTranscript.items) ? parsedTranscript.items : [];
      const items = allItems.length > limit ? allItems.slice(allItems.length - limit) : allItems;
      const runState = String(liveState?.runState || '');
      const waitingForUserLocked = runState === 'RUN_STATE_WAITING_FOR_USER';

      return {
        statusCode: 200,
        body: {
          ok: true,
          scopeKey: coord.key,
          coordinatorId: coord.conversationId,
          projectName: getCoordDisplayName(coord),
          lsOnline,
          waitingForUserLocked,
          liveState: liveState
            ? {
                ...liveState,
                waitingForUserLocked,
              }
            : {
                conversationId: coord.conversationId,
                runState: '',
                isRunning: false,
                waitingForUserLocked: false,
              },
          activeActivity: parsedTranscript.activeActivity || '',
          stepCount: Number(parsedTranscript.stepCount) || 0,
          totalItems: allItems.length,
          hasMore: allItems.length > items.length,
          items,
          messages: items,
        },
      };
    }

    // 14. POST /_r/api/v1/coordinator/send (control only, strict PoC #1/#2 + P1-7)
    if (pathname === '/_r/api/v1/coordinator/send') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      if (!isControl) {
        return makeErrorPayload(403, 'forbidden_readonly', 'Read-only device cannot message Coordinator.');
      }

      const forbiddenKeys = findForbiddenCoordSendKeys(body);
      if (forbiddenKeys.length > 0) {
        return makeErrorPayload(
          403,
          'FORBIDDEN_COORDINATOR_OVERRIDE',
          `Forbidden coordinator send field(s): ${forbiddenKeys.join(', ')}. customAgentSpec and mid-run model switching are prohibited.`,
        );
      }

      const db = getDb();
      const aliasCheck = validateAndExtractScopeAliases(body);
      if (!aliasCheck.ok) {
        return makeErrorPayload(aliasCheck.statusCode, aliasCheck.code, aliasCheck.error);
      }
      const rawCoordId = String(body.coordinatorId || '').trim();
      if (!rawCoordId) {
        return makeErrorPayload(403, 'forbidden_unregistered_scope', 'Registered coordinatorId is required.');
      }
      const coordLookup = queryCoordinatorByConversationId(db, rawCoordId);
      if (!coordLookup?.coordinator) {
        return makeErrorPayload(403, 'forbidden_unregistered_scope', `Unregistered or retired coordinatorId "${rawCoordId}".`);
      }
      const coord = coordLookup.coordinator;
      if (
        (body.workspaceKey && !isSameScopeKey(coord.key, body.workspaceKey)) ||
        (body.scopeKey && !isSameScopeKey(coord.key, body.scopeKey)) ||
        (body.workspacePath && normalizeKey(uriToPath(body.workspacePath)) !== normalizeKey(coord.workspacePath || coord.repoRoot || coord.key)) ||
        (body.workspace && normalizeKey(uriToPath(body.workspace)) !== normalizeKey(coord.workspacePath || coord.repoRoot || coord.key))
      ) {
        return makeErrorPayload(403, 'forbidden_cross_project', 'Coordinator does not belong to the specified workspace.');
      }

      const clientRequestId = typeof body.clientRequestId === 'string' ? body.clientRequestId.trim() : '';
      if (
        !clientRequestId ||
        clientRequestId.length > CLIENT_REQUEST_ID_MAX_LEN ||
        CLIENT_REQUEST_ID_CONTROL_RE.test(clientRequestId)
      ) {
        return makeErrorPayload(
          400,
          'INVALID_CLIENT_REQUEST_ID',
          `clientRequestId must be a non-empty string <= ${CLIENT_REQUEST_ID_MAX_LEN} characters.`,
        );
      }

      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message) {
        return makeErrorPayload(400, 'invalid_request', '`message` is required.');
      }
      if (message.length > COORD_MESSAGE_MAX_CHARS) {
        return makeErrorPayload(400, 'message_too_large', `Message exceeds ${COORD_MESSAGE_MAX_CHARS} characters.`);
      }

      const forceMode = String(body.forceMode || 'none').trim();
      if (forceMode !== 'none' && forceMode !== 'cancel_and_send' && forceMode !== 'send_anyway') {
        return makeErrorPayload(400, 'invalid_force_mode', 'forceMode must be "none", "cancel_and_send", or "send_anyway".');
      }

      const online = await checkLsOnline({ force: true });
      if (!online) {
        return makeErrorPayload(
          503,
          'LS_OFFLINE',
          'Antigravity Language Server is offline; cannot send message to Coordinator.',
        );
      }

      const lockKey = `${coord.conversationId}:${clientRequestId}`;
      const claimToken = randomUUID();
      const msgSig = createHash('sha256')
        .update(`${coord.conversationId}\0${message}`, 'utf8')
        .digest('hex')
        .slice(0, 24);
      const lockRes = acquireLockFn(db, {
        lockKind: COORD_SEND_LOCK_KIND,
        lockKey,
        ownerPid: process.pid,
        claimToken,
        meta: {
          coordinatorId: coord.conversationId,
          deviceId: auth.device.id,
          clientRequestId,
          sig: msgSig,
        },
        ttlMs: COORD_SEND_INFLIGHT_TTL_MS,
        pidGraceMs: 0,
      });

      if (!lockRes?.claimed) {
        let existingSig = '';
        try {
          const parsedMeta = JSON.parse(String(lockRes?.existing?.meta_json || '{}'));
          existingSig = String(parsedMeta?.sig || '').trim();
        } catch {
          existingSig = '';
        }
        if (existingSig && existingSig !== msgSig) {
          return makeErrorPayload(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'clientRequestId is already in flight with a different message payload.',
            { clientRequestId },
          );
        }
        return makeErrorPayload(
          409,
          'DUPLICATE_IN_FLIGHT',
          'A request with the same clientRequestId is already in progress.',
          { deduplicated: true, clientRequestId },
        );
      }

      if (lockRes.prevCooldown) {
        // Always restore the 60s cooldown row first before comparing signature
        try {
          releaseLockFn(db, {
            lockKind: COORD_SEND_LOCK_KIND,
            lockKey,
            claimToken,
            restoreCooldown: lockRes.prevCooldown,
          });
        } catch {
          // Best-effort restore
        }
        const cooldownSig = String(lockRes.prevCooldown?.sig || '').trim();
        if (cooldownSig && cooldownSig !== msgSig) {
          return makeErrorPayload(
            409,
            'IDEMPOTENCY_KEY_CONFLICT',
            'clientRequestId was already used with a different message payload.',
            { clientRequestId },
          );
        }
        return {
          statusCode: 200,
          body: {
            ok: true,
            sent: true,
            deduplicated: true,
            idempotentReplay: true,
            clientRequestId,
            coordinatorId: coord.conversationId,
            sentAt: new Date(lockRes.prevCooldown.sentAtMs || Date.now()).toISOString(),
          },
        };
      }

      let delivered = false;
      try {
        const live = await probeCoordinatorLiveStateFn(coord.conversationId, {
          forceRefresh: true,
          timeoutMs: 800,
        });
        const runState = String(live?.runState || '');
        const isWaitingForUser = runState === 'RUN_STATE_WAITING_FOR_USER';
        const isIdle = Boolean(live) && runState === 'RUN_STATE_IDLE' && !live.isRunning;
        const isUnknown = !live || !runState;

        if (isWaitingForUser) {
          // Strict PoC guard: NEVER bypass waiting_for_user with send_anyway or cancel_and_send
          return makeErrorPayload(
            409,
            'COORDINATOR_WAITING_FOR_USER',
            'Coordinator is waiting for user approval in the desktop IDE.',
            {
              requiresDesktopApproval: true,
              runState,
              liveState: live,
              coordinatorId: coord.conversationId,
            },
          );
        }

        if (!isIdle) {
          if (isUnknown) {
            if (forceMode === 'none') {
              return makeErrorPayload(
                409,
                'COORDINATOR_BUSY',
                'Coordinator live state is unknown; confirm cancel_and_send or send_anyway.',
                {
                  recommendedAction: 'cancel_and_send',
                  runState: 'UNKNOWN',
                  liveState: live || null,
                  coordinatorId: coord.conversationId,
                },
              );
            }
          } else if (forceMode !== 'cancel_and_send') {
            // Known active state (e.g., RUN_STATE_RUNNING): only cancel_and_send is permitted, never send_anyway
            return makeErrorPayload(
              409,
              'COORDINATOR_BUSY',
              'Coordinator is currently running; confirm cancel_and_send.',
              {
                recommendedAction: 'cancel_and_send',
                runState,
                liveState: live,
                coordinatorId: coord.conversationId,
              },
            );
          }
        }

        if (!isIdle && forceMode === 'cancel_and_send') {
          try {
            await cancelCascadeInvocationFn(coord.conversationId, {
              killBackgroundTasks: true,
              timeoutMs: 5000,
            });
          } catch (cancelErr) {
            if (!isCascadeNotRunningError(cancelErr)) {
              return makeErrorPayload(
                502,
                'COORDINATOR_CANCEL_FAILED',
                cancelErr?.message || 'Failed to cancel active Coordinator invocation.',
              );
            }
          }

          const postCancelLive = await probeCoordinatorLiveStateFn(coord.conversationId, {
            forceRefresh: true,
            timeoutMs: 800,
          });
          const postState = String(postCancelLive?.runState || '');
          const postStillBlocked =
            !postCancelLive ||
            postCancelLive.isRunning ||
            postState === 'RUN_STATE_RUNNING' ||
            postState === 'RUN_STATE_WAITING_FOR_USER';
          if (postStillBlocked) {
            return makeErrorPayload(
              409,
              'CANCEL_CONFIRMATION_FAILED',
              'Coordinator did not transition out of active/waiting state after cancel.',
              {
                runState: postState || 'UNKNOWN',
                liveState: postCancelLive || null,
              },
            );
          }
        }

        let baselineUserIdx = -1;
        let baselineAvailable = false;
        try {
          let beforeData = loadTranscriptStepsFn({
            conversationId: coord.conversationId,
            tailBytes: 128 * 1024,
            resolveFull: false,
          });
          if (beforeData && Array.isArray(beforeData.steps) && beforeData.stamp) {
            baselineUserIdx = getLatestUserStepIndex(beforeData.steps);
            if (baselineUserIdx < 0 && beforeData.truncatedByTail) {
              beforeData = loadTranscriptStepsFn({
                conversationId: coord.conversationId,
                tailBytes: 0,
                resolveFull: false,
              });
              if (beforeData && Array.isArray(beforeData.steps) && beforeData.stamp) {
                baselineUserIdx = getLatestUserStepIndex(beforeData.steps);
                baselineAvailable = true;
              }
            } else {
              baselineAvailable = true;
            }
          }
        } catch {
          baselineAvailable = false;
        }

        const sendStartedAtMs = Date.now();
        let verifiedViaTranscript = false;
        try {
          // Security boundary: NEVER pass customAgentSpec or model override options
          await sendUserCascadeMessageFn(coord.conversationId, message, {
            timeoutMs: 10_000,
          });
          delivered = true;
        } catch (sendErr) {
          if (baselineAvailable) {
            try {
              const afterData = loadTranscriptStepsFn({
                conversationId: coord.conversationId,
                tailBytes: 128 * 1024,
                resolveFull: false,
              });
              if (
                afterData &&
                Array.isArray(afterData.steps) &&
                verifyMessageAppearedInTranscript(
                  afterData.steps,
                  baselineUserIdx,
                  message,
                  sendStartedAtMs,
                )
              ) {
                delivered = true;
                verifiedViaTranscript = true;
              }
            } catch {
              // Transcript check failure keeps delivered = false
            }
          }
          if (!delivered) {
            const isTimeout = Boolean(sendErr?.isTimeout || sendErr?.code === 'ETIMEDOUT');
            return makeErrorPayload(
              isTimeout ? 504 : 502,
              'COORDINATOR_SEND_FAILED',
              sendErr?.message || 'Failed to send message to Coordinator.',
              { verifiedDelivered: false, baselineAvailable },
            );
          }
        }

        // Best-effort transition to 60s idempotency cooldown after confirmed delivery
        try {
          transitionCooldownFn(db, {
            lockKind: COORD_SEND_LOCK_KIND,
            lockKey,
            claimToken,
            sig: msgSig,
            cooldownMs: COORD_SEND_IDEMPOTENCY_TTL_MS,
            meta: {
              coordinatorId: coord.conversationId,
              deviceId: auth.device.id,
              clientRequestId,
            },
          });
        } catch {
          // Never turn a confirmed delivery into a failed HTTP response
        }

        return {
          statusCode: 200,
          body: {
            ok: true,
            sent: true,
            deduplicated: false,
            ...(verifiedViaTranscript ? { verifiedViaTranscript: true } : {}),
            clientRequestId,
            coordinatorId: coord.conversationId,
            sentAt: new Date().toISOString(),
          },
        };
      } finally {
        if (!delivered) {
          try {
            releaseLockFn(db, {
              lockKind: COORD_SEND_LOCK_KIND,
              lockKey,
              claimToken,
            });
          } catch {
            // Ignore cleanup failure
          }
        }
      }
    }

    // 15. POST /_r/api/v1/coordinator/cancel (control only)
    if (pathname === '/_r/api/v1/coordinator/cancel') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      if (!isControl) {
        return makeErrorPayload(403, 'forbidden_readonly', 'Read-only device cannot cancel Coordinator.');
      }

      const db = getDb();
      const aliasCheck = validateAndExtractScopeAliases(body);
      if (!aliasCheck.ok) {
        return makeErrorPayload(aliasCheck.statusCode, aliasCheck.code, aliasCheck.error);
      }
      const rawCoordId = String(body.coordinatorId || '').trim();
      if (!rawCoordId) {
        return makeErrorPayload(403, 'forbidden_unregistered_scope', 'Registered coordinatorId is required.');
      }
      const coordLookup = queryCoordinatorByConversationId(db, rawCoordId);
      if (!coordLookup?.coordinator) {
        return makeErrorPayload(403, 'forbidden_unregistered_scope', `Unregistered or retired coordinatorId "${rawCoordId}".`);
      }

      const online = await checkLsOnline({ force: true });
      if (!online) {
        return makeErrorPayload(
          503,
          'LS_OFFLINE',
          'Antigravity Language Server is offline; cannot cancel Coordinator.',
        );
      }

      const killBackgroundTasks = body.killBackgroundTasks !== false;
      const forceTree = body.forceTree === true;
      try {
        if (forceTree) {
          await forceStopCascadeTreeFn(rawCoordId, { timeoutMs: 8000 });
        } else {
          await cancelCascadeInvocationFn(rawCoordId, {
            killBackgroundTasks,
            timeoutMs: 8000,
          });
        }
        return {
          statusCode: 200,
          body: {
            ok: true,
            canceled: true,
            alreadyIdle: false,
            coordinatorId: rawCoordId,
          },
        };
      } catch (err) {
        if (isCascadeNotRunningError(err)) {
          return {
            statusCode: 200,
            body: {
              ok: true,
              canceled: false,
              alreadyIdle: true,
              coordinatorId: rawCoordId,
            },
          };
        }
        return makeErrorPayload(502, 'COORDINATOR_CANCEL_FAILED', err?.message || 'Failed to cancel Coordinator.');
      }
    }

    // Helper: enforce threadId / threadIds remain strictly inside authorized project scope
    const assertScopedThreadRefs = (db, coord, refs) => {
      for (const rawRef of refs) {
        const cleanRef = String(rawRef || '').trim();
        if (!cleanRef) continue;
        if (/^thr-\d+$/i.test(cleanRef)) {
          // Local thread refs resolve only inside coord.key, never cross-project
          continue;
        }
        const row = queryThreadById(db, cleanRef);
        if (row && !isSameScopeKey(row.workspaceKey, coord.key)) {
          return makeErrorPayload(
            403,
            'forbidden_cross_project',
            `Cross-project access denied for thread "${cleanRef}".`,
          );
        }
      }
      return null;
    };

    const normalizeRemoteDocs = (rawDocs) => {
      if (!Array.isArray(rawDocs)) return [];
      return rawDocs.map((d) => {
        const docId = String(d?.docId || d?.id || '').trim() || null;
        const target = String(d?.target || '');
        const title = String(d?.title || d?.label || target || '');
        return {
          ...d,
          ...(docId ? { docId, id: docId } : {}),
          kind: String(d?.kind || 'doc'),
          title,
          label: String(d?.label || title),
          target,
        };
      });
    };

    const normalizeRemoteTaskDto = (rawTask, coord) => {
      if (!rawTask || typeof rawTask !== 'object') return null;
      const projectName = getCoordDisplayName(coord);
      return {
        ...rawTask,
        scopeKey: coord.key,
        coordinatorId: coord.conversationId || '',
        projectName,
        docs: normalizeRemoteDocs(rawTask.docs),
      };
    };

    const normalizeRemoteDossierDto = (rawDossier) => {
      if (!rawDossier || typeof rawDossier !== 'object') return null;
      const rawTodos = Array.isArray(rawDossier.todos) ? rawDossier.todos : [];
      return {
        ...rawDossier,
        exists: Boolean(rawDossier.exists),
        briefPath: String(rawDossier.briefPath || ''),
        contentSha256: String(rawDossier.contentSha256 || ''),
        roadmapSummary: rawDossier.roadmapSummary || null,
        hasTodosSection: Boolean(rawDossier.hasTodosSection),
        docs: normalizeRemoteDocs(rawDossier.docs),
        todos: rawTodos.map((td, idx) => ({
          ...td,
          index: Number.isInteger(td?.index) ? td.index : (Number.isInteger(td?.todoIndex) ? td.todoIndex : idx),
          lineHash: td?.lineHash || null,
          text: String(td?.text || ''),
          checked: Boolean(td?.checked),
          depth: Number.isInteger(td?.depth) ? td.depth : 0,
          sectionHeading: td?.sectionHeading ? String(td.sectionHeading) : null,
        })),
      };
    };

    // 16. GET /_r/api/v1/tasks/dossier (readonly & control, createIfMissing forced false, LS-offline safe)
    if (pathname === '/_r/api/v1/tasks/dossier') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, query);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      const coord = scoped.coordinator;
      const taskId = String(query.taskId || '').trim();
      if (!taskId) {
        return makeErrorPayload(400, 'invalid_request', '`taskId` is required.');
      }
      const lsOnline = await checkLsOnline();
      try {
        const res = await getTaskDossierForScopeFn({
          workspacePath: coord.workspacePath || coord.repoRoot || '',
          workspaceKey: coord.key,
          coordinatorId: coord.conversationId || '',
          projectId: coord.projectId || '',
          taskId,
          ...(typeof query.briefPath === 'string' && query.briefPath ? { briefPath: query.briefPath } : {}),
          createIfMissing: false,
        });
        const projectName = getCoordDisplayName(coord);
        const enrichedTask = normalizeRemoteTaskDto(res?.task, coord);
        const enrichedDossier = normalizeRemoteDossierDto(res?.dossier);
        return {
          statusCode: 200,
          body: {
            ok: true,
            hostName,
            lsOnline,
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            projectName,
            ...res,
            task: enrichedTask,
            dossier: enrichedDossier,
          },
        };
      } catch (err) {
        return makeErrorPayload(
          inferErrStatus(err, 400),
          err?.code || 'task_dossier_failed',
          err?.message || 'Failed to read task dossier.',
        );
      }
    }

    // 17. POST /_r/api/v1/tasks/action (control only; offline-safe DB/FS unless archiveThreads: true)
    if (pathname === '/_r/api/v1/tasks/action') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      if (!isControl) {
        return makeErrorPayload(403, 'forbidden_readonly', 'Read-only device cannot mutate tasks.');
      }
      const normAction = String(body.action || '').trim().toLowerCase();
      const allowedTaskActions = new Set([
        'create',
        'update',
        'complete',
        'reopen',
        'archive',
        'link_thread',
        'unlink_thread',
      ]);
      if (!allowedTaskActions.has(normAction)) {
        return makeErrorPayload(
          400,
          'invalid_action',
          `Unsupported task action "${normAction || ''}".`,
        );
      }
      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, body);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      const coord = scoped.coordinator;

      const refsToCheck = [];
      if (body.threadId !== undefined && body.threadId !== null && body.threadId !== '') {
        refsToCheck.push(body.threadId);
      }
      if (Array.isArray(body.threadIds)) {
        refsToCheck.push(...body.threadIds);
      }
      const crossProjectErr = assertScopedThreadRefs(db, coord, refsToCheck);
      if (crossProjectErr) {
        return crossProjectErr;
      }

      if (normAction === 'archive' && body.archiveThreads === true) {
        const online = await checkLsOnline({ force: true });
        if (!online) {
          return makeErrorPayload(
            503,
            'LS_OFFLINE',
            'Antigravity Language Server is offline; cannot archive linked threads.',
          );
        }
      }

      try {
        const res = await executeTaskActionFn({
          action: normAction,
          workspacePath: coord.workspacePath || coord.repoRoot || '',
          workspaceKey: coord.key,
          coordinatorId: coord.conversationId || '',
          projectId: coord.projectId || '',
          ...(body.taskId !== undefined ? { taskId: body.taskId } : {}),
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.summary !== undefined ? { summary: body.summary } : {}),
          ...(body.issueRef !== undefined ? { issueRef: body.issueRef } : {}),
          ...(body.labels !== undefined ? { labels: body.labels } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.threadId !== undefined ? { threadId: body.threadId } : {}),
          ...(Array.isArray(body.threadIds) ? { threadIds: body.threadIds } : {}),
          ...(body.archiveThreads === true ? { archiveThreads: true } : {}),
          ...(body.forceReassign !== undefined ? { forceReassign: Boolean(body.forceReassign) } : {}),
          ...(body.includeArchived !== undefined ? { includeArchived: Boolean(body.includeArchived) } : {}),
          ...(body.includeThreads !== undefined ? { includeThreads: Boolean(body.includeThreads) } : {}),
        });
        const enrichedTask = normalizeRemoteTaskDto(res?.task, coord);
        return {
          statusCode: 200,
          body: {
            ok: true,
            ...res,
            action: normAction,
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            ...(res?.task !== undefined ? { task: enrichedTask } : {}),
          },
        };
      } catch (err) {
        return makeErrorPayload(
          inferErrStatus(err, 400),
          err?.code || 'task_action_failed',
          err?.message || 'Failed to execute task action.',
        );
      }
    }

    // 18. POST /_r/api/v1/tasks/dossier/action (control only; FS/DB offline-safe, coordinator actions require LS)
    if (pathname === '/_r/api/v1/tasks/dossier/action') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      if (!isControl) {
        return makeErrorPayload(403, 'forbidden_readonly', 'Read-only device cannot mutate task dossiers.');
      }
      const normAction = String(body.action || '').trim().toLowerCase();
      const DOSSIER_OFFLINE_ALLOWED_ACTIONS = new Set([
        'init',
        'upsert_brief',
        'toggle_todo',
        'add_todo',
        'edit_todo',
        'delete_todo',
        'reorder_todo',
        'attach_doc',
        'detach_doc',
      ]);
      const DOSSIER_LS_REQUIRED_ACTIONS = new Set([
        'refresh_by_coordinator',
        'advance_todos',
      ]);
      if (!DOSSIER_OFFLINE_ALLOWED_ACTIONS.has(normAction) && !DOSSIER_LS_REQUIRED_ACTIONS.has(normAction)) {
        return makeErrorPayload(
          400,
          'invalid_action',
          `Unsupported task dossier action "${normAction || ''}".`,
        );
      }

      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, body);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      const coord = scoped.coordinator;
      const taskId = String(body.taskId || '').trim();
      if (!taskId) {
        return makeErrorPayload(400, 'invalid_request', '`taskId` is required.');
      }

      if (body.threadId !== undefined && body.threadId !== null && body.threadId !== '') {
        const crossProjectErr = assertScopedThreadRefs(db, coord, [body.threadId]);
        if (crossProjectErr) {
          return crossProjectErr;
        }
      }

      if (DOSSIER_LS_REQUIRED_ACTIONS.has(normAction)) {
        const online = await checkLsOnline({ force: true });
        if (!online) {
          return makeErrorPayload(
            503,
            'LS_OFFLINE',
            `Antigravity Language Server is offline; cannot execute "${normAction}".`,
          );
        }
      }

      const scopeParams = {
        workspacePath: coord.workspacePath || coord.repoRoot || '',
        workspaceKey: coord.key,
        coordinatorId: coord.conversationId || '',
        projectId: coord.projectId || '',
        taskId,
      };

      try {
        let res;
        if (normAction === 'upsert_brief') {
          if (body.expectedBaseSha256 !== undefined && body.expectedBaseSha256 !== null && String(body.expectedBaseSha256).trim()) {
            const cur = await getTaskDossierForScopeFn({
              ...scopeParams,
              ...(typeof body.briefPath === 'string' && body.briefPath ? { briefPath: body.briefPath } : {}),
              createIfMissing: false,
            });
            const curSha = String(cur?.dossier?.contentSha256 || '').trim().toLowerCase();
            const expSha = String(body.expectedBaseSha256).trim().toLowerCase();
            if (curSha && expSha !== curSha) {
              return makeErrorPayload(
                409,
                'dossier_conflict',
                'Dossier content checksum mismatch against expectedBaseSha256.',
                {
                  currentSha256: curSha,
                  ...(cur?.dossier ? { dossier: normalizeRemoteDossierDto(cur.dossier) } : {}),
                  ...(cur?.task ? { task: normalizeRemoteTaskDto(cur.task, coord) } : {}),
                },
              );
            }
          }
          res = await manageTasksFn({
            action: 'update_dossier',
            ...scopeParams,
            section: body.section || 'background',
            mode: body.mode || 'replace',
            content:
              body.content !== undefined
                ? body.content
                : (body.summary !== undefined ? body.summary : (body.text ?? '')),
            ...(typeof body.briefPath === 'string' && body.briefPath ? { briefPath: body.briefPath } : {}),
            ...(body.expectedBaseSha256 !== undefined ? { expectedBaseSha256: body.expectedBaseSha256 } : {}),
          });
        } else {
          res = await executeTaskDossierActionFn({
            action: normAction,
            ...scopeParams,
            ...(typeof body.briefPath === 'string' && body.briefPath ? { briefPath: body.briefPath } : {}),
            ...(body.expectedBaseSha256 !== undefined ? { expectedBaseSha256: body.expectedBaseSha256 } : {}),
            ...(body.expectedCurrentSha256 !== undefined
              ? { expectedCurrentSha256: body.expectedCurrentSha256 }
              : {}),
            ...(body.lineHash !== undefined ? { lineHash: body.lineHash } : {}),
            ...(body.todoIndex !== undefined ? { todoIndex: body.todoIndex } : {}),
            ...(body.checked !== undefined ? { checked: body.checked } : {}),
            ...(body.text !== undefined ? { text: body.text } : {}),
            ...(body.fromTodoIndex !== undefined ? { fromTodoIndex: body.fromTodoIndex } : {}),
            ...(body.toTodoIndex !== undefined ? { toTodoIndex: body.toTodoIndex } : {}),
            ...(body.targetIndex !== undefined ? { targetIndex: body.targetIndex } : {}),
            ...(body.fromLineHash !== undefined ? { fromLineHash: body.fromLineHash } : {}),
            ...(body.toLineHash !== undefined ? { toLineHash: body.toLineHash } : {}),
            ...(body.position !== undefined ? { position: body.position } : {}),
            ...(body.docId !== undefined ? { docId: body.docId } : {}),
            ...(body.target !== undefined ? { target: body.target } : {}),
            ...(body.docKind !== undefined ? { docKind: body.docKind } : {}),
            ...(body.label !== undefined
              ? { label: body.label }
              : (body.title !== undefined ? { label: body.title } : {})),
            ...(body.todoIndices !== undefined ? { todoIndices: body.todoIndices } : {}),
            ...(body.todoLineHashes !== undefined ? { todoLineHashes: body.todoLineHashes } : {}),
            ...(body.todoItems !== undefined ? { todoItems: body.todoItems } : {}),
            ...(body.note !== undefined ? { note: body.note } : {}),
            ...(body.message !== undefined ? { message: body.message } : {}),
            ...(body.threadId !== undefined ? { threadId: body.threadId } : {}),
          });
        }

        let resolvedDossier = res?.dossier || null;
        let resolvedTask = res?.task || null;
        if (!resolvedDossier && (normAction === 'attach_doc' || normAction === 'detach_doc' || normAction === 'upsert_brief')) {
          try {
            const refreshed = await getTaskDossierForScopeFn({
              ...scopeParams,
              ...(typeof body.briefPath === 'string' && body.briefPath ? { briefPath: body.briefPath } : {}),
              createIfMissing: false,
            });
            resolvedDossier = refreshed?.dossier || resolvedDossier;
            resolvedTask = refreshed?.task || resolvedTask;
          } catch {
            // Keep primary mutation response if snapshot refresh is skipped
          }
        }

        const enrichedTask = normalizeRemoteTaskDto(resolvedTask, coord);
        const enrichedDossier = normalizeRemoteDossierDto(resolvedDossier);
        const currentSha256 = String(enrichedDossier?.contentSha256 || res?.currentSha256 || '').trim() || undefined;
        return {
          statusCode: 200,
          body: {
            ok: true,
            ...res,
            action: normAction,
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            ...(enrichedTask ? { task: enrichedTask } : {}),
            ...(enrichedDossier ? { dossier: enrichedDossier } : {}),
            ...(currentSha256 ? { currentSha256 } : {}),
          },
        };
      } catch (err) {
        const statusCode = inferErrStatus(err, 400);
        const errCode = err?.code || (statusCode === 409 ? 'dossier_conflict' : 'dossier_action_failed');
        const extra = {};
        if (err?.currentSha256) extra.currentSha256 = err.currentSha256;
        if (err?.dossier) extra.dossier = normalizeRemoteDossierDto(err.dossier);
        if (err?.task) extra.task = normalizeRemoteTaskDto(err.task, coord);
        return makeErrorPayload(
          statusCode,
          errCode,
          err?.message || 'Failed to execute task dossier action.',
          extra,
        );
      }
    }

    return makeErrorPayload(404, 'not_found', `Unknown remote API v1 route: ${pathname}`);
  }

  return {
    handleRequest,
    checkLsOnline,
  };
}
