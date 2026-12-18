import { createHash, randomUUID } from 'node:crypto';
import { realpath as realpathAsync, stat as statAsync } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  acquireScopedOperationLockInDb,
  openStoreDb,
  queryActiveThreadsByScope,
  queryAllCoordinators,
  queryCoordinatorByConversationId,
  queryDecisionById,
  queryRetiredCoordinator,
  queryTasksByScope,
  queryThreadByConversationId,
  queryThreadById,
  queryThreadByLocalIdInScope,
  queryThreadByProjectSeqInScope,
  queryThreadWorktreePathsByScope,
  releaseScopedOperationLockInDb,
  transitionScopedOperationLockToCooldownInDb,
} from '../db.mjs';
import { getThreadEngineType, normalizeEngineType } from '../engines/index.mjs';
import { isClaudeThreadProcessRunning } from '../engines/claude-engine.mjs';
import { isCodexThreadProcessRunning } from '../engines/codex-engine.mjs';
import {
  getClaudeEventsPath,
  getClaudeRunDir,
  getClaudeTurnFiles,
} from '../engines/claude-events.mjs';
import {
  getCodexEventsPath,
  getCodexRunDir,
  getCodexTurnFiles,
} from '../engines/codex-events.mjs';
import {
  buildUserMessageDedupKey,
  cancelCascadeInvocation,
  connectPost,
  detectAttachmentMagicMime,
  forceStopCascadeTree,
  getAppDataDir,
  isCascadeNotRunningError,
  isPathUnderOsTmpdir,
  normalizeAttachmentDedupTokens,
  normalizeAttachmentMimeType,
  normalizeThreadAttachmentMetadata,
  resolveLsEndpoint,
  sanitizeAttachmentName,
  sendUserCascadeMessage,
  THREAD_ATTACHMENT_ALLOWED_BINARY_MIMES,
  THREAD_ATTACHMENT_MAX_BINARY_BYTES,
  THREAD_ATTACHMENT_MAX_COUNT,
  THREAD_ATTACHMENT_MAX_TOTAL_BINARY_BYTES,
  THREAD_ATTACHMENT_MEDIA_PLACEHOLDER,
  validateThreadAttachments,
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
  getThreadDisplayId,
  getThreadMessages,
  invalidateCoordinatorLiveCache,
  isSameScopeKey,
  isTaskDossierRefreshThread,
  isUnifiedLocalThreadId,
  listTasksForScope,
  loadSettings,
  manageTasks,
  normalizeKey,
  normalizeThreadType,
  parseLocalThreadSeqRef,
  parseUnifiedLocalThreadSeq,
  formatLocalThreadId,
  probeCoordinatorLiveState,
  recordCoordinatorCancelWatermark,
  resolveAppLocale,
  sendThreadMessage,
  uriToPath,
} from '../store.mjs';
import { isFilesystemPathKey, normalizeOptionalDossierRefreshMode, resolveSafeWorkspaceFilePath } from '../tasks.mjs';
import {
  extractMediaAttachmentsFromStep,
  extractUserMessageWithQuotes,
  invalidateTranscriptActivity,
  loadTranscriptSteps,
  mergePendingUserMessages,
  parseThreadTranscript,
} from '../transcript.mjs';
import { formatClearSessionCookie, formatSessionCookie } from './auth.mjs';
import { saveClientDiagnosticsReport } from './client-diagnostics.mjs';
import {
  hasSensitivePathSegments,
  inferFileMimeAndCategory,
  isSensitiveSegment,
  listAuthorizedScopeFiles,
  nativeRealpathSync,
  parseRemoteFileTargetInput,
  prepareAuthorizedFileStream,
} from './file-stream.mjs';

const LS_SVC = 'exa.language_server_pb.LanguageServerService';
const LS_PROBE_CACHE_TTL_MS = 3000;
const DEFAULT_WORKSPACE_HEALTH_TTL_MS = 12_000;
const DEFAULT_WORKSPACE_HEALTH_TIMEOUT_MS = 400;
const DEFAULT_WORKSPACE_HEALTH_CACHE_MAX = 256;
const COORD_SEND_LOCK_KIND = 'remote_coord_send';
const THREAD_SEND_LOCK_KIND = 'remote_thread_send';
const COORD_SEND_IDEMPOTENCY_TTL_MS = 60 * 1000;
const COORD_SEND_INFLIGHT_TTL_MS = 30 * 1000;
const COORD_MESSAGE_MAX_CHARS = 64 * 1024;
const INLINE_TEXT_ATTACHMENT_MAX_BYTES = 64 * 1024;
const INLINE_TEXT_ATTACHMENT_MAX_TOTAL_BYTES = 64 * 1024;
const CLIENT_REQUEST_ID_MAX_LEN = 128;
const CLIENT_REQUEST_ID_CONTROL_RE = /[\x00-\x1f\x7f]/;
const COORD_PENDING_MAX_CONVERSATIONS = 64;
const COORD_PENDING_MAX_PER_CONV = 16;
const COORD_PENDING_TTL_MS = 90_000;

function resolveCoordinatorTranscriptPaths(conversationId, appDataDir) {
  const cid = String(conversationId || '').trim();
  if (!cid || !/^[a-zA-Z0-9_-]{8,128}$/.test(cid) || !appDataDir) {
    return { mainPath: '', fullPath: '' };
  }
  const logsDir = join(appDataDir, 'brain', cid, '.system_generated', 'logs');
  return {
    mainPath: join(logsDir, 'transcript.jsonl'),
    fullPath: join(logsDir, 'transcript_full.jsonl'),
  };
}

async function statFileStampAsync(filePath, statFn = statAsync) {
  const p = String(filePath || '').trim();
  if (!p) return 'missing';
  try {
    const st = await statFn(p);
    if (!st || (typeof st.isFile === 'function' && !st.isFile())) {
      return 'missing';
    }
    return `${Number(st.ino) || 0}:${Number(st.mtimeMs) || 0}:${Number(st.size) || 0}`;
  } catch {
    return 'missing';
  }
}

async function statConversationTranscriptAsync(conversationId, appDataDir, statFn = statAsync) {
  const { mainPath, fullPath } = resolveCoordinatorTranscriptPaths(conversationId, appDataDir);
  const [mainStamp, fullStamp] = await Promise.all([
    statFileStampAsync(mainPath, statFn),
    statFileStampAsync(fullPath, statFn),
  ]);
  return { mainStamp, fullStamp };
}

async function statWorkerThreadFilesAsync(thread, appDataDir, statFn = statAsync) {
  const eng = getThreadEngineType(thread);
  const canceledAt = String(thread?.canceledAt || '');
  if (eng === 'codex') {
    const turnSeq = Math.max(0, Number(thread?.codex?.turnSeq) || 0);
    const eventsPath = getCodexEventsPath(thread);
    const turnFiles = turnSeq > 0 ? getCodexTurnFiles(thread, turnSeq) : null;
    const [eventsStamp, stderrStamp, lastMsgStamp] = await Promise.all([
      statFileStampAsync(eventsPath, statFn),
      turnFiles?.stderrFile ? statFileStampAsync(turnFiles.stderrFile, statFn) : Promise.resolve('missing'),
      turnFiles?.lastMsgFile ? statFileStampAsync(turnFiles.lastMsgFile, statFn) : Promise.resolve('missing'),
    ]);
    return {
      engine: eng,
      eventsStamp,
      stderrStamp,
      lastMsgStamp,
      turnSeq: String(turnSeq),
      exitedAt: String(thread?.codex?.exitedAt || ''),
      abnormalExit: thread?.codex?.abnormalExit ? '1' : '0',
      canceledAt,
    };
  }
  if (eng === 'claude') {
    const turnSeq = Math.max(0, Number(thread?.claude?.turnSeq) || 0);
    const eventsPath = getClaudeEventsPath(thread);
    const turnFiles = turnSeq > 0 ? getClaudeTurnFiles(thread, turnSeq) : null;
    const [eventsStamp, stderrStamp] = await Promise.all([
      statFileStampAsync(eventsPath, statFn),
      turnFiles?.stderrFile ? statFileStampAsync(turnFiles.stderrFile, statFn) : Promise.resolve('missing'),
    ]);
    return {
      engine: eng,
      eventsStamp,
      stderrStamp,
      turnSeq: String(turnSeq),
      exitedAt: String(thread?.claude?.exitedAt || ''),
      abnormalExit: thread?.claude?.abnormalExit ? '1' : '0',
      canceledAt,
    };
  }
  const cid = String(thread?.conversationId || '').trim();
  const { mainStamp, fullStamp } = await statConversationTranscriptAsync(cid, appDataDir, statFn);
  return {
    engine: eng,
    mainStamp,
    fullStamp,
    bgTasksKilledAt: String(thread?.bgTasksKilledAt || ''),
    canceledAt,
  };
}

function buildPendingStampFingerprint(pendingList = []) {
  if (!Array.isArray(pendingList) || pendingList.length === 0) return '0';
  return `${pendingList.length}:${pendingList
    .map((pm) => {
      const id = String(pm?.id || pm?.clientRequestId || pm?.createdAt || '');
      const sentMs = Number(pm?.sentAtMs) || (pm?.createdAt ? Date.parse(String(pm.createdAt)) || 0 : 0);
      const attCount = Array.isArray(pm?.attachments) ? pm.attachments.length : 0;
      const attSummary = Array.isArray(pm?.attachmentDedupSummary)
        ? pm.attachmentDedupSummary.join('+')
        : normalizeAttachmentDedupTokens(pm?.attachments).join('+');
      const dedupSig = String(
        pm?.dedupKey ||
          buildUserMessageDedupKey(pm?.text || '', pm?.quotes, pm?.attachments, pm?.segments),
      );
      return `${id}@${sentMs}@${attCount}@${attSummary}@${dedupSig}`;
    })
    .join(',')}`;
}

function parseOptionalBeforeIndex(rawVal) {
  if (rawVal === undefined || rawVal === null) return { ok: true, raw: '', value: null };
  const raw = String(rawVal).trim();
  if (!raw) return { ok: true, raw: '', value: null };
  if (!/^\d+$/.test(raw)) {
    return { ok: false, raw, value: null };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) {
    return { ok: false, raw, value: null };
  }
  return { ok: true, raw, value: num };
}

function sliceMessagesPage(allItems, { limit = 50, beforeIndex = null, sourceHasMore = false } = {}) {
  const list = Array.isArray(allItems) ? allItems : [];
  if (beforeIndex !== null && Number.isInteger(beforeIndex) && beforeIndex >= 0) {
    const end = Math.min(list.length, beforeIndex);
    const start = Math.max(0, end - limit);
    return {
      sliced: list.slice(start, end),
      hasMore: Boolean(sourceHasMore || start > 0),
    };
  }
  const start = list.length > limit ? list.length - limit : 0;
  return {
    sliced: start > 0 ? list.slice(start) : list,
    hasMore: Boolean(sourceHasMore || start > 0),
  };
}

function normalizeCoordinatorMessagesLiveState(liveState, conversationId) {
  const runState = String(liveState?.runState || '');
  const waitingForUserLocked = runState === 'RUN_STATE_WAITING_FOR_USER';
  const normalizedLiveState = liveState
    ? {
        ...liveState,
        waitingForUserLocked,
      }
    : {
        conversationId,
        runState: '',
        isRunning: false,
        waitingForUserLocked: false,
      };
  const isRunning = Boolean(normalizedLiveState.isRunning);
  const status = waitingForUserLocked ? 'waiting' : isRunning ? 'running' : 'idle';
  const activeActivity = isRunning
    ? String(
        normalizedLiveState.activeToolLabel ||
          normalizedLiveState.activeTool ||
          normalizedLiveState.currentStepTitle ||
          '',
      )
    : '';
  return {
    runState,
    waitingForUserLocked,
    normalizedLiveState,
    status,
    activeActivity,
  };
}

function computeSideThreadsDigest(sideThreads = [], compact = true) {
  if (!Array.isArray(sideThreads) || sideThreads.length === 0) return '0';
  return sideThreads
    .map((st) =>
      [
        st?.threadId || '',
        st?.localId || '',
        st?.conversationId || '',
        st?.title || '',
        st?.status || '',
        st?.engine || '',
        ...(compact ? [] : [st?.runState || '', st?.bucket || '', st?.updatedAt || '']),
      ].join('|'),
    )
    .join(';');
}

function computeMessagesStamp(parts = {}) {
  const raw = JSON.stringify([
    'v1',
    parts.targetKind || 'coord',
    String(parts.targetId || ''),
    parts.fileStats || {},
    buildPendingStampFingerprint(parts.pendingList),
    Number(parts.limit) || 0,
    String(parts.beforeIndex || ''),
    parts.compactMessages ? '1' : '0',
    ...(parts.sideThreadsDigest ? [String(parts.sideThreadsDigest)] : []),
  ]);
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24);
  return `m1_${digest}`;
}

function buildWorkerThreadLiveState(threadView, liveProbe = null) {
  const convId = threadView.conversationId || '';
  const archived = Boolean(threadView.archived);
  let runState = String(threadView.runState || '');
  let hasPendingBg = Boolean(threadView.hasPendingBgTask);
  let currentStepTitle = String(threadView.stepsProgress?.currentTitle || '');
  let activeToolLabel = String(threadView.activeTool || '');
  let stepsDone = Number(threadView.stepsProgress?.done) || 0;
  let stepsTotal = Number(threadView.stepsProgress?.total) || 0;
  let stepsPercent = stepsTotal > 0 ? Math.round((stepsDone / stepsTotal) * 100) : null;
  let updatedAt = threadView.updatedAt || '';

  if (!archived && liveProbe && typeof liveProbe === 'object') {
    const probeRunState = String(liveProbe.runState || '');
    const suppressStaleRunningAfterCancel = Boolean(
      threadView.canceledAt && probeRunState === 'RUN_STATE_RUNNING',
    );
    if (probeRunState && !suppressStaleRunningAfterCancel) {
      runState = probeRunState;
    }
    if (typeof liveProbe.isRunning === 'boolean' && !suppressStaleRunningAfterCancel) {
      hasPendingBg = liveProbe.isRunning && runState !== 'RUN_STATE_RUNNING';
    }
    if (liveProbe.currentStepTitle !== undefined) {
      currentStepTitle = String(liveProbe.currentStepTitle || '');
    }
    if (liveProbe.activeToolLabel !== undefined) {
      activeToolLabel = String(liveProbe.activeToolLabel || '');
    } else if (liveProbe.activeTool !== undefined) {
      activeToolLabel = String(liveProbe.activeTool || '');
    }
    if (
      liveProbe.stepsTotal !== null &&
      liveProbe.stepsTotal !== undefined &&
      liveProbe.stepsTotal !== '' &&
      Number.isFinite(Number(liveProbe.stepsTotal))
    ) {
      stepsTotal = Math.max(0, Math.floor(Number(liveProbe.stepsTotal)));
      stepsDone =
        liveProbe.stepsDone !== null &&
        liveProbe.stepsDone !== undefined &&
        liveProbe.stepsDone !== '' &&
        Number.isFinite(Number(liveProbe.stepsDone))
          ? Math.max(0, Math.min(stepsTotal, Math.floor(Number(liveProbe.stepsDone))))
          : 0;
      stepsPercent = stepsTotal > 0 ? Math.round((stepsDone / stepsTotal) * 100) : null;
    }
    if (liveProbe.updatedAt) {
      updatedAt = String(liveProbe.updatedAt);
    }
  }

  const isRunning = Boolean(
    !archived && (runState === 'RUN_STATE_RUNNING' || hasPendingBg),
  );
  const waitingForUserLocked = runState === 'RUN_STATE_WAITING_FOR_USER';
  const hasUnflushedPendingUser = Boolean(
    isRunning && Array.isArray(threadView.pendingUserMessages) && threadView.pendingUserMessages.length > 0,
  );
  return {
    conversationId: convId,
    runState,
    isRunning,
    waitingForUserLocked,
    currentStepTitle: hasUnflushedPendingUser ? '' : currentStepTitle,
    activeToolLabel: hasUnflushedPendingUser ? '' : (isRunning ? activeToolLabel : ''),
    stepsDone: hasUnflushedPendingUser ? 0 : stepsDone,
    stepsTotal: hasUnflushedPendingUser ? 0 : stepsTotal,
    stepsPercent: hasUnflushedPendingUser ? null : stepsPercent,
    updatedAt,
  };
}

function buildRemoteSideThreads(db, scopeKey, { compact = false } = {}) {
  return queryActiveThreadsByScope(db, scopeKey, { includeTaskPrompt: false })
    .filter((t) => t && !isTaskDossierRefreshThread(t))
    .sort((a, b) => {
      const ta = String(a.updatedAt || a.createdAt || '');
      const tb = String(b.updatedAt || b.createdAt || '');
      if (tb !== ta) return tb.localeCompare(ta);
      const aRun = a.runState === 'RUN_STATE_RUNNING' || a.hasPendingBgTask ? 1 : 0;
      const bRun = b.runState === 'RUN_STATE_RUNNING' || b.hasPendingBgTask ? 1 : 0;
      return bRun - aRun;
    })
    .slice(0, 8)
    .map((t) => {
      const localId = t.localId || getThreadDisplayId(t) || '';
      const base = {
        threadId: t.threadId,
        localId,
        conversationId: t.conversationId || '',
        title: t.title || t.displayTitle || localId || t.threadId,
        status: resolveRemoteThreadStatus(t),
        engine: getThreadEngineType(t),
      };
      if (compact) return base;
      return {
        ...base,
        runState: t.runState || '',
        bucket: t.bucket || '',
        updatedAt: t.updatedAt || t.createdAt || '',
      };
    });
}

const ALLOWED_TEXT_CODE_MIMES = new Set([
  'application/json',
  'application/javascript',
  'application/typescript',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/sql',
  'application/x-sh',
  'application/toml',
  'application/x-httpd-php',
  'application/xhtml+xml',
]);
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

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

const FORBIDDEN_THREAD_SEND_EXTRA_KEYS = new Set([
  'permissionmode',
  'permission_mode',
  'sandboxmode',
  'sandbox_mode',
]);

function shouldUseCompactMessagesPayload(query = {}, headers = {}) {
  if (query.compact !== undefined && query.compact !== null && query.compact !== '') {
    return parseBoolFlag(query.compact, false);
  }
  const rawClient = headers?.['x-apt-remote-client'];
  const clientVal = Array.isArray(rawClient) ? rawClient[0] : rawClient;
  return String(clientVal || '').trim().toLowerCase() === 'ios';
}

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

function extractWorkspaceProbeTarget(coord) {
  const scopeKey = String(coord?.key || '').trim();
  const workspacePath = coord?.workspacePath || coord?.repoRoot || '';
  const rawPath = String(workspacePath || '').trim();
  const isVirtualNonPathScope =
    (scopeKey.startsWith('project:') ||
      scopeKey.startsWith('conv:') ||
      scopeKey.startsWith('__')) &&
    !rawPath;
  if (isVirtualNonPathScope) {
    return { needsProbe: false, health: { workspaceExists: true, stale: false }, decodedPath: '' };
  }
  const candidateRaw = rawPath || (isFilesystemPathKey(scopeKey) ? scopeKey : '');
  if (!candidateRaw) {
    return { needsProbe: false, health: { workspaceExists: true, stale: false }, decodedPath: '' };
  }
  // Never pass UNC/device paths to fs calls (prevents SMB NTLM relay or hanging network I/O);
  // read endpoints only return advisory stale markers and never delete database records.
  if (isUnsafeUncOrDevicePath(candidateRaw)) {
    return { needsProbe: false, health: { workspaceExists: false, stale: true }, decodedPath: '' };
  }
  const decodedPath = uriToPath(candidateRaw) || candidateRaw;
  if (!decodedPath || isUnsafeUncOrDevicePath(decodedPath)) {
    return { needsProbe: false, health: { workspaceExists: false, stale: true }, decodedPath: '' };
  }
  return { needsProbe: true, health: null, decodedPath };
}

function summarizeCoordinatorRecord(
  coord,
  db,
  { liveState = null, locale = 'en', workspaceHealth = null } = {},
) {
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
  const resolvedHealth =
    workspaceHealth ||
    extractWorkspaceProbeTarget(coord).health || {
      workspaceExists: true,
      stale: false,
      probeTimedOut: false,
    };
  let openTodoCount = 0;
  try {
    if (!resolvedHealth.workspaceExists || resolvedHealth.probeTimedOut) {
      // Skip computeScopeTodoSummaryFast completely on missing/UNC/device or timed-out workspaces:
      // computeScopeTodoSummaryFast falls back from empty baseDir to scopeKey -> sync lstatSync.
      for (const tk of tasks) {
        if (!tk || typeof tk !== 'object' || tk.archived) continue;
        const st = String(tk.status || 'active').trim().toLowerCase();
        if (st !== 'active' && st !== 'blocked') continue;
        if (tk.roadmapSummary && typeof tk.roadmapSummary === 'object') {
          const tot = Math.max(0, Number(tk.roadmapSummary.total) || 0);
          const done = Math.max(0, Math.min(tot, Number(tk.roadmapSummary.done) || 0));
          openTodoCount += Math.max(0, tot - done);
        }
      }
    } else {
      const todoSum = computeScopeTodoSummaryFast({
        scopeKey,
        baseDir: workspacePath,
        tasks,
        tasksDigest: `${tasks.length}`,
      });
      openTodoCount = (Number(todoSum?.todoOpenCount) || 0) + (Number(todoSum?.todoDocOpenCount) || 0);
    }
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
    workspaceExists: Boolean(resolvedHealth.workspaceExists),
    stale: Boolean(resolvedHealth.stale),
    probeTimedOut: Boolean(resolvedHealth.probeTimedOut),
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

function findForbiddenCoordSendKeys(body, extraForbiddenKeys = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const hits = [];
  for (const key of Object.keys(body)) {
    const norm = String(key || '').trim().toLowerCase();
    if (
      FORBIDDEN_COORD_SEND_KEYS.has(norm) ||
      (extraForbiddenKeys && extraForbiddenKeys.has(norm))
    ) {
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
  if (!Array.isArray(steps)) return maxIdx;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s && s.type === 'USER_INPUT' && Number.isInteger(s.step_index)) {
      if (s.step_index > maxIdx) maxIdx = s.step_index;
    }
  }
  return maxIdx;
}

function getMaxIntegerStepIndex(steps) {
  let maxIdx = -1;
  if (!Array.isArray(steps)) return maxIdx;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s && Number.isInteger(s.step_index) && s.step_index > maxIdx) {
      maxIdx = s.step_index;
    }
  }
  return maxIdx;
}

function verifyMessageAppearedInTranscript(
  steps,
  baselineUserIdx,
  targetMessage,
  sentAfterMs,
  expectedBinaryAttachments = [],
) {
  const expectedNorm = normalizeTextForComparison(targetMessage);
  const expBin = Array.isArray(expectedBinaryAttachments) ? expectedBinaryAttachments : [];
  if ((!expectedNorm && expBin.length === 0) || !Array.isArray(steps)) {
    return { matched: false, stepIndex: -1 };
  }

  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || step.type !== 'USER_INPUT') continue;
    const realStepIdx = Number.isInteger(step.step_index) ? step.step_index : null;
    const cmpStepIdx = realStepIdx !== null ? realStepIdx : i;
    if (cmpStepIdx <= baselineUserIdx) continue;
    const stepMs = step.created_at ? Date.parse(step.created_at) : NaN;
    if (Number.isFinite(stepMs) && stepMs < sentAfterMs - 5000) continue;

    const extracted = extractUserMessageWithQuotes(
      Array.isArray(step?.userInput?.items) && step.userInput.items.length > 0
        ? step
        : step.content || '',
    );
    const stepTextNorm = normalizeTextForComparison(
      extracted?.text || (typeof step.content === 'string' ? step.content : ''),
    );

    const stepMedia = extractMediaAttachmentsFromStep(step);
    const stepExplicitAtts = Array.isArray(step.attachments) ? step.attachments : [];
    const stepAtts = stepMedia.length > 0 ? stepMedia : stepExplicitAtts;

    if (expectedNorm) {
      // Strict full-string equality only (never substring .includes())
      if (stepTextNorm !== expectedNorm) continue;
      if (expBin.length > 0 && stepAtts.length > 0) {
        if (stepAtts.length !== expBin.length) continue;
        const mimeMismatch = expBin.some((exp, idx) => {
          const gotMime = normalizeAttachmentMimeType(stepAtts[idx]?.mimeType || stepAtts[idx]?.mime_type || '');
          return gotMime && gotMime !== exp.mimeType;
        });
        if (mimeMismatch) continue;
      }
      return { matched: true, stepIndex: realStepIdx };
    }

    // Pure-attachment message (empty user text): verify attachment placeholder + matching media count/MIMEs
    const isPlaceholderOrEmpty =
      stepTextNorm === '' || stepTextNorm === THREAD_ATTACHMENT_MEDIA_PLACEHOLDER;
    if (!isPlaceholderOrEmpty) continue;
    if (stepAtts.length !== expBin.length || stepAtts.length === 0) continue;
    const mimeMismatch = expBin.some((exp, idx) => {
      const gotMime = normalizeAttachmentMimeType(stepAtts[idx]?.mimeType || stepAtts[idx]?.mime_type || '');
      return gotMime && gotMime !== exp.mimeType;
    });
    if (mimeMismatch) continue;
    return { matched: true, stepIndex: realStepIdx };
  }
  return { matched: false, stepIndex: -1 };
}

function isAllowedTextCodeMime(mimeType) {
  return mimeType.startsWith('text/') || ALLOWED_TEXT_CODE_MIMES.has(mimeType);
}

function isSameDeclaredAndPrefixMime(prefixMime, declaredMime) {
  if (!prefixMime || !declaredMime) return true;
  if (prefixMime === declaredMime) return true;
  if (
    (prefixMime === 'image/heic' || prefixMime === 'image/heif') &&
    (declaredMime === 'image/heic' || declaredMime === 'image/heif')
  ) {
    return true;
  }
  return false;
}

function isCompatibleTextDataUrlPrefix(prefixMime, declaredMime) {
  if (isSameDeclaredAndPrefixMime(prefixMime, declaredMime)) return true;
  if (
    (prefixMime === 'text/plain' || prefixMime === 'application/octet-stream') &&
    isAllowedTextCodeMime(declaredMime)
  ) {
    return true;
  }
  return false;
}

function decodeTextAttachmentPayload(rawPayload, declaredMime) {
  if (typeof rawPayload !== 'string' || !rawPayload.trim()) {
    const err = new Error('Text attachment requires non-empty `dataUrl` or `dataBase64`.');
    err.code = 'invalid_request';
    err.statusCode = 400;
    throw err;
  }
  const s = rawPayload.trim();
  let buffer;
  if (/^data:/i.test(s)) {
    const b64Match = s.match(/^data:([^;,]*)(?:;[^;,]*)*;base64,([\s\S]*)$/i);
    if (b64Match) {
      const prefixMime = normalizeAttachmentMimeType(b64Match[1] || '');
      if (!isCompatibleTextDataUrlPrefix(prefixMime, declaredMime)) {
        const err = new Error(`Attachment data URL MIME "${prefixMime}" does not match "${declaredMime}".`);
        err.code = 'invalid_attachment_magic';
        err.statusCode = 400;
        throw err;
      }
      const cleanB64 = (b64Match[2] || '').replace(/\s+/g, '');
      if (!cleanB64 || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
        const err = new Error('Attachment `dataUrl` base64 is invalid.');
        err.code = 'invalid_attachment_magic';
        err.statusCode = 400;
        throw err;
      }
      const padding = cleanB64.endsWith('==') ? 2 : cleanB64.endsWith('=') ? 1 : 0;
      const estBytes = Math.floor((cleanB64.length * 3) / 4) - padding;
      if (estBytes > INLINE_TEXT_ATTACHMENT_MAX_BYTES) {
        const err = new Error(`Text attachment exceeds ${INLINE_TEXT_ATTACHMENT_MAX_BYTES} bytes limit.`);
        err.code = 'attachment_limit_exceeded';
        err.statusCode = 400;
        throw err;
      }
      buffer = Buffer.from(cleanB64, 'base64');
    } else {
      const plainMatch = s.match(/^data:([^;,]*)(?:;[^;,]*)*,([\s\S]*)$/i);
      if (!plainMatch) {
        const err = new Error('Invalid data URL attachment payload.');
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
      const prefixMime = normalizeAttachmentMimeType(plainMatch[1] || '');
      if (!isCompatibleTextDataUrlPrefix(prefixMime, declaredMime)) {
        const err = new Error(`Attachment data URL MIME "${prefixMime}" does not match "${declaredMime}".`);
        err.code = 'invalid_attachment_magic';
        err.statusCode = 400;
        throw err;
      }
      let decodedStr;
      try {
        decodedStr = decodeURIComponent(plainMatch[2] || '');
      } catch {
        const err = new Error('Invalid URL-encoded text attachment dataUrl.');
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
      buffer = Buffer.from(decodedStr, 'utf8');
    }
  } else {
    const cleanB64 = s.replace(/\s+/g, '');
    if (!cleanB64 || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
      const err = new Error('Attachment `dataBase64` is not valid base64.');
      err.code = 'invalid_attachment_magic';
      err.statusCode = 400;
      throw err;
    }
    const padding = cleanB64.endsWith('==') ? 2 : cleanB64.endsWith('=') ? 1 : 0;
    const estBytes = Math.floor((cleanB64.length * 3) / 4) - padding;
    if (estBytes > INLINE_TEXT_ATTACHMENT_MAX_BYTES) {
      const err = new Error(`Text attachment exceeds ${INLINE_TEXT_ATTACHMENT_MAX_BYTES} bytes limit.`);
      err.code = 'attachment_limit_exceeded';
      err.statusCode = 400;
      throw err;
    }
    buffer = Buffer.from(cleanB64, 'base64');
  }

  if (!buffer || buffer.length === 0) {
    const err = new Error('Text attachment payload is empty.');
    err.code = 'invalid_attachment_magic';
    err.statusCode = 400;
    throw err;
  }
  if (buffer.length > INLINE_TEXT_ATTACHMENT_MAX_BYTES) {
    const err = new Error(`Text attachment exceeds ${INLINE_TEXT_ATTACHMENT_MAX_BYTES} bytes limit.`);
    err.code = 'attachment_limit_exceeded';
    err.statusCode = 400;
    throw err;
  }
  if (buffer.includes(0) || detectAttachmentMagicMime(buffer)) {
    const err = new Error('Binary content cannot be uploaded as a plain-text attachment.');
    err.code = 'invalid_attachment_magic';
    err.statusCode = 400;
    throw err;
  }
  let textContent;
  try {
    textContent = UTF8_FATAL_DECODER.decode(buffer);
  } catch {
    const err = new Error('Plain-text attachment must be valid UTF-8.');
    err.code = 'invalid_attachment_magic';
    err.statusCode = 400;
    throw err;
  }
  return { buffer, textContent };
}

function normalizeAndValidateRemoteAttachments(rawAttachments, { workspaceRoot = '' } = {}) {
  if (rawAttachments === undefined || rawAttachments === null) {
    return {
      ok: true,
      hasAttachments: false,
      binaryAttachments: [],
      textAttachments: [],
      workspaceFiles: [],
      rawForThreadSend: [],
      digestItems: [],
      totalInlineBytes: 0,
    };
  }
  if (!Array.isArray(rawAttachments)) {
    return makeErrorPayload(400, 'invalid_request', '`attachments` must be an array.');
  }
  if (rawAttachments.length === 0) {
    return {
      ok: true,
      hasAttachments: false,
      binaryAttachments: [],
      textAttachments: [],
      workspaceFiles: [],
      rawForThreadSend: [],
      digestItems: [],
      totalInlineBytes: 0,
    };
  }
  if (rawAttachments.length > THREAD_ATTACHMENT_MAX_COUNT) {
    return makeErrorPayload(
      400,
      'attachment_limit_exceeded',
      `Too many attachments: maximum ${THREAD_ATTACHMENT_MAX_COUNT} per message.`,
    );
  }

  const binaryAttachments = [];
  const textAttachments = [];
  const workspaceFiles = [];
  const rawForThreadSend = [];
  const digestItems = [];
  let totalInlineBytes = 0;
  let totalInlineTextBytes = 0;

  try {
    for (let i = 0; i < rawAttachments.length; i++) {
      const att = rawAttachments[i];
      if (!att || typeof att !== 'object' || Array.isArray(att)) {
        return makeErrorPayload(400, 'invalid_request', `Attachment at index ${i} must be an object.`);
      }
      const rawKind = String(att.kind || '').trim().toLowerCase();
      if (rawKind === 'workspace_file') {
        if (typeof att.path !== 'string' || !att.path.trim()) {
          return makeErrorPayload(400, 'invalid_request', `Workspace file attachment at index ${i} requires \`path\`.`);
        }
        if (!workspaceRoot) {
          return makeErrorPayload(400, 'invalid_request', 'Workspace directory is unavailable for workspace_file attachment.');
        }
        if (hasSensitivePathSegments(att.path)) {
          return makeErrorPayload(
            403,
            'forbidden_sensitive_file',
            'Workspace file attachment references a forbidden sensitive path.',
          );
        }
        const resolved = resolveSafeWorkspaceFilePath(workspaceRoot, att.path, {
          requireExists: true,
          maxBytes: 0,
        });
        if (hasSensitivePathSegments(resolved.relPath)) {
          return makeErrorPayload(
            403,
            'forbidden_sensitive_file',
            'Workspace file attachment references a forbidden sensitive path.',
          );
        }
        const realWsRoot = nativeRealpathSync(resolved.rootReal || workspaceRoot);
        const realTarget = nativeRealpathSync(resolved.absPath);
        const realRel = relative(realWsRoot, realTarget);
        if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
          return makeErrorPayload(
            403,
            'forbidden_outside_scope',
            'Workspace file attachment resolves outside workspace boundary.',
          );
        }
        if (hasSensitivePathSegments(realRel)) {
          return makeErrorPayload(
            403,
            'forbidden_sensitive_file',
            'Resolved workspace file attachment references a forbidden sensitive path.',
          );
        }
        const wsMeta = {
          kind: 'workspace_file',
          path: resolved.relPath,
          name: sanitizeAttachmentName(att.name || resolved.relPath.split('/').pop() || 'file', ''),
          ...(Number(resolved.byteSize) > 0 ? { byteSize: Number(resolved.byteSize) } : {}),
        };
        workspaceFiles.push(wsMeta);
        rawForThreadSend.push({ kind: 'workspace_file', path: resolved.relPath, name: wsMeta.name });
        digestItems.push({ kind: 'workspace_file', path: resolved.relPath, name: wsMeta.name });
        continue;
      }

      if (rawKind && rawKind !== 'image' && rawKind !== 'file' && rawKind !== 'text' && rawKind !== 'code') {
        return makeErrorPayload(400, 'invalid_request', `Unsupported attachment kind "${att.kind}".`);
      }

      const rawPayload = att.dataBase64 !== undefined ? att.dataBase64 : att.dataUrl;
      let prefixMime = '';
      if (typeof rawPayload === 'string' && /^data:/i.test(rawPayload.trim())) {
        const pm = rawPayload.trim().match(/^data:([^;,]*)/i);
        if (pm) prefixMime = normalizeAttachmentMimeType(pm[1] || '');
      }
      const declaredMime = normalizeAttachmentMimeType(att.mimeType || att.mime_type || '');
      const effectiveMime = declaredMime || prefixMime;

      if (!effectiveMime) {
        return makeErrorPayload(400, 'attachment_mime_unsupported', `Attachment at index ${i} requires a valid mimeType.`);
      }
      if (rawKind === 'image' && !effectiveMime.startsWith('image/')) {
        return makeErrorPayload(
          400,
          'attachment_mime_unsupported',
          `Attachment MIME type "${effectiveMime}" is incompatible with kind "image".`,
        );
      }

      if (THREAD_ATTACHMENT_ALLOWED_BINARY_MIMES.has(effectiveMime)) {
        const effectiveKind = rawKind === 'image' ? 'image' : (effectiveMime.startsWith('image/') ? 'image' : 'file');
        const validated = validateThreadAttachments(
          [
            {
              kind: effectiveKind,
              name: att.name,
              mimeType: effectiveMime,
              dataBase64: rawPayload,
            },
          ],
          { engine: 'antigravity', deferModelMimeCheck: true },
        );
        const binItem = validated.binaryAttachments[0];
        if (!binItem) {
          return makeErrorPayload(400, 'invalid_request', `Failed to decode binary attachment at index ${i}.`);
        }
        if (totalInlineBytes + binItem.buffer.length > THREAD_ATTACHMENT_MAX_TOTAL_BINARY_BYTES) {
          return makeErrorPayload(
            400,
            'attachment_limit_exceeded',
            `Total attachments size exceeds ${THREAD_ATTACHMENT_MAX_TOTAL_BINARY_BYTES} bytes limit.`,
          );
        }
        totalInlineBytes += binItem.buffer.length;
        const sha256 = createHash('sha256').update(binItem.buffer).digest('hex');
        binaryAttachments.push(binItem);
        rawForThreadSend.push({
          kind: binItem.kind,
          name: binItem.name,
          mimeType: binItem.mimeType,
          dataBase64: binItem.dataBase64,
        });
        digestItems.push({
          kind: binItem.kind,
          name: binItem.name,
          mimeType: binItem.mimeType,
          byteSize: binItem.byteSize,
          sha256,
        });
        continue;
      }

      if (isAllowedTextCodeMime(effectiveMime) && rawKind !== 'image') {
        const { buffer, textContent } = decodeTextAttachmentPayload(rawPayload, declaredMime || prefixMime);
        if (totalInlineTextBytes + buffer.length > INLINE_TEXT_ATTACHMENT_MAX_TOTAL_BYTES) {
          return makeErrorPayload(
            400,
            'attachment_limit_exceeded',
            `Total inline text attachments size exceeds ${INLINE_TEXT_ATTACHMENT_MAX_TOTAL_BYTES} bytes limit.`,
          );
        }
        if (totalInlineBytes + buffer.length > THREAD_ATTACHMENT_MAX_TOTAL_BINARY_BYTES) {
          return makeErrorPayload(
            400,
            'attachment_limit_exceeded',
            `Total attachments size exceeds ${THREAD_ATTACHMENT_MAX_TOTAL_BINARY_BYTES} bytes limit.`,
          );
        }
        totalInlineTextBytes += buffer.length;
        totalInlineBytes += buffer.length;
        const name = sanitizeAttachmentName(att.name, 'txt');
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        textAttachments.push({
          kind: 'file',
          name,
          mimeType: effectiveMime,
          byteSize: buffer.length,
          textContent,
          sha256,
        });
        digestItems.push({
          kind: 'text',
          name,
          mimeType: effectiveMime,
          byteSize: buffer.length,
          sha256,
        });
        continue;
      }

      return makeErrorPayload(
        400,
        'attachment_mime_unsupported',
        `Unsupported attachment MIME type "${effectiveMime}".`,
      );
    }
  } catch (err) {
    return makeErrorPayload(
      Number(err?.statusCode) || 400,
      err?.code || 'invalid_attachment',
      err?.message || 'Invalid attachment payload.',
    );
  }

  return {
    ok: true,
    hasAttachments: binaryAttachments.length > 0 || textAttachments.length > 0 || workspaceFiles.length > 0,
    binaryAttachments,
    textAttachments,
    workspaceFiles,
    rawForThreadSend,
    digestItems,
    totalInlineBytes,
  };
}

function formatInlineTextAttachmentsBlock(textAttachments = []) {
  if (!Array.isArray(textAttachments) || textAttachments.length === 0) return '';
  return textAttachments
    .map((att) => `[Attached File: ${att.name} (${att.mimeType})]\n\`\`\`\n${att.textContent}\n\`\`\``)
    .join('\n\n');
}

function resolveRemoteThreadStatus(t) {
  if (!t || typeof t !== 'object') return 'idle';
  if (t.archived) return 'archived';
  if (t.runState === 'RUN_STATE_RUNNING' || Boolean(t.hasPendingBgTask)) return 'running';
  if (t.runState === 'RUN_STATE_WAITING_FOR_USER') return 'waiting';
  const eng = getThreadEngineType(t);
  if (
    t.bucket === 'error' ||
    t.waitingReason === 'error' ||
    Boolean(t.error) ||
    Boolean(t.fallbackInfo?.exhausted) ||
    (eng === 'codex' && Boolean(t.codex?.abnormalExit)) ||
    (eng === 'claude' && Boolean(t.claude?.abnormalExit))
  ) {
    return 'error';
  }
  if (t.bucket === 'waiting') return 'waiting';
  return 'idle';
}

function resolveRemoteAttachmentUri(att, { coord, targetThread = null, conversationId = '', appDataDir = '' } = {}) {
  if (!att || typeof att !== 'object') return '';
  if (att.kind === 'workspace_file' && att.path) {
    const baseDir = targetThread?.worktreePath || coord?.workspacePath || coord?.repoRoot || '';
    if (!baseDir) return '';
    const relPosix = String(att.path || '').trim();
    if (!relPosix || isAbsolute(relPosix)) return '';
    const absTarget = resolve(baseDir, relPosix);
    const relCheck = relative(resolve(baseDir), absTarget);
    if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck) || hasSensitivePathSegments(relCheck)) {
      return '';
    }
    return pathToFileURL(absTarget).href;
  }

  const mediaName = String(att.mediaName || '').trim();
  if (mediaName) {
    if (
      mediaName.includes('/') ||
      mediaName.includes('\\') ||
      mediaName.includes('..') ||
      isSensitiveSegment(mediaName)
    ) {
      return '';
    }
    const eng = targetThread ? getThreadEngineType(targetThread) : 'antigravity';
    if (eng === 'codex') {
      const runDir = getCodexRunDir(targetThread);
      return runDir ? pathToFileURL(join(runDir, 'attachments', mediaName)).href : '';
    }
    if (eng === 'claude') {
      const runDir = getClaudeRunDir(targetThread);
      return runDir ? pathToFileURL(join(runDir, 'attachments', mediaName)).href : '';
    }
    if (conversationId && !conversationId.includes('..') && !/[\\/]/.test(conversationId)) {
      const effectiveAppDataDir = appDataDir || getAppDataDir();
      return pathToFileURL(join(effectiveAppDataDir, 'brain', conversationId, '.user_uploaded', mediaName)).href;
    }
  }

  if (typeof att.uri === 'string' && att.uri.trim()) {
    const parsedUri = parseRemoteFileTargetInput(att.uri);
    if (parsedUri.ok && !parsedUri.isRelative && !hasSensitivePathSegments(parsedUri.fsPath)) {
      return att.uri.trim();
    }
  }
  return '';
}

function enrichRemoteMessagesWithAttachments(items, ctx = {}) {
  if (!Array.isArray(items)) return [];
  const effectiveAppDataDir = ctx.appDataDir || getAppDataDir();
  return items.map((item) => {
    if (!item || typeof item !== 'object' || !Array.isArray(item.attachments) || item.attachments.length === 0) {
      return item;
    }
    const enrichedAttachments = [];
    for (const att of item.attachments) {
      if (!att || typeof att !== 'object') continue;
      const name = String(att.name || att.mediaName || 'attachment');
      const mimeInfo = inferFileMimeAndCategory(
        att.path || att.mediaName || name,
        att.mimeType || att.mime_type || '',
      );
      const uri = resolveRemoteAttachmentUri(att, {
        ...ctx,
        appDataDir: effectiveAppDataDir,
      });
      enrichedAttachments.push({
        name,
        mimeType: mimeInfo.mimeType,
        uri,
        category: mimeInfo.category,
        ...(att.kind ? { kind: att.kind } : {}),
        ...(att.mediaName ? { mediaName: att.mediaName } : {}),
        ...(att.path ? { path: att.path } : {}),
        ...(Number(att.byteSize) > 0 ? { byteSize: Number(att.byteSize) } : {}),
        ...(att.isImage !== undefined ? { isImage: Boolean(att.isImage) } : {}),
      });
    }
    return {
      ...item,
      attachments: enrichedAttachments,
    };
  });
}

function resolveTargetThreadForRemote(
  db,
  coord,
  { threadId = '', conversationId = '' } = {},
  { allowCoordinatorReadonly = false } = {},
) {
  const cleanTid = String(threadId || '').trim();
  const cleanCid = String(conversationId || '').trim();
  if (!cleanTid && !cleanCid) {
    return makeErrorPayload(400, 'invalid_request', '`threadId` or `conversationId` is required.');
  }

  const lookupSingleRef = (rawRef) => {
    const hashSeq = parseLocalThreadSeqRef(rawRef);
    if (hashSeq > 0) {
      const byHashLocal = queryThreadByLocalIdInScope(db, coord.key, rawRef, { includeTaskPrompt: false });
      if (byHashLocal) return { kind: 'thread', thread: byHashLocal };
      const bySeq = queryThreadByProjectSeqInScope(db, coord.key, hashSeq, { includeTaskPrompt: false });
      if (bySeq) return { kind: 'thread', thread: bySeq };
      const canonical = formatLocalThreadId(hashSeq);
      const byCanonical = canonical
        ? queryThreadByLocalIdInScope(db, coord.key, canonical, { includeTaskPrompt: false })
        : null;
      if (byCanonical) return { kind: 'thread', thread: byCanonical };
      return { kind: 'not_found' };
    }

    if (isUnifiedLocalThreadId(rawRef)) {
      const unifiedSeq = parseUnifiedLocalThreadSeq(rawRef);
      const canonical = unifiedSeq > 0 ? formatLocalThreadId(unifiedSeq) : rawRef;
      const byLocal =
        (canonical && queryThreadByLocalIdInScope(db, coord.key, canonical, { includeTaskPrompt: false })) ||
        queryThreadByLocalIdInScope(db, coord.key, rawRef, { includeTaskPrompt: false });
      if (byLocal) return { kind: 'thread', thread: byLocal };
      if (unifiedSeq > 0) {
        const bySeq = queryThreadByProjectSeqInScope(db, coord.key, unifiedSeq, { includeTaskPrompt: false });
        if (bySeq) return { kind: 'thread', thread: bySeq };
        const byLegacyHash = queryThreadByLocalIdInScope(db, coord.key, `#${unifiedSeq}`, { includeTaskPrompt: false });
        if (byLegacyHash) return { kind: 'thread', thread: byLegacyHash };
      }
      const byGlobalId = queryThreadById(db, rawRef, { includeTaskPrompt: false });
      if (byGlobalId) {
        return isSameScopeKey(byGlobalId.workspaceKey, coord.key)
          ? { kind: 'thread', thread: byGlobalId }
          : { kind: 'cross_project' };
      }
      return { kind: 'not_found' };
    }

    const byGlobal =
      queryThreadById(db, rawRef, { includeTaskPrompt: false }) ||
      queryThreadByConversationId(db, rawRef, { includeTaskPrompt: false });
    if (byGlobal) {
      return isSameScopeKey(byGlobal.workspaceKey, coord.key)
        ? { kind: 'thread', thread: byGlobal }
        : { kind: 'cross_project' };
    }

    const coordHit = queryCoordinatorByConversationId(db, rawRef);
    if (coordHit?.coordinator) {
      return isSameScopeKey(coordHit.scopeKey, coord.key)
        ? { kind: 'coordinator', conversationId: rawRef }
        : { kind: 'cross_project' };
    }

    const retiredHits = queryRetiredCoordinator(db, rawRef);
    if (Array.isArray(retiredHits) && retiredHits.length > 0) {
      const sameProj = retiredHits.some((r) => isSameScopeKey(r.scopeKey, coord.key));
      return sameProj
        ? { kind: 'coordinator', conversationId: rawRef }
        : { kind: 'cross_project' };
    }

    return { kind: 'not_found' };
  };

  let primaryRes;
  if (cleanTid && cleanCid) {
    const tidRes = lookupSingleRef(cleanTid);
    const cidRes = lookupSingleRef(cleanCid);
    if (tidRes.kind === 'cross_project' || cidRes.kind === 'cross_project') {
      return makeErrorPayload(
        403,
        'forbidden_cross_project',
        'Target thread belongs to a different project scope.',
      );
    }
    const tidEntityId =
      tidRes.kind === 'thread'
        ? tidRes.thread.threadId
        : tidRes.kind === 'coordinator'
          ? tidRes.conversationId
          : '';
    const cidEntityId =
      cidRes.kind === 'thread'
        ? cidRes.thread.threadId
        : cidRes.kind === 'coordinator'
          ? cidRes.conversationId
          : '';
    if (
      tidRes.kind === 'not_found' ||
      cidRes.kind === 'not_found' ||
      tidRes.kind !== cidRes.kind ||
      tidEntityId !== cidEntityId
    ) {
      return makeErrorPayload(
        403,
        'forbidden_cross_project',
        'Conflicting or mismatched threadId and conversationId target references.',
      );
    }
    primaryRes = tidRes;
  } else {
    primaryRes = lookupSingleRef(cleanTid || cleanCid);
  }

  if (primaryRes.kind === 'cross_project') {
    return makeErrorPayload(
      403,
      'forbidden_cross_project',
      'Cross-project thread access is forbidden.',
    );
  }
  if (primaryRes.kind === 'coordinator') {
    if (allowCoordinatorReadonly) {
      return { ok: true, isCoordinator: true, conversationId: primaryRes.conversationId };
    }
    return makeErrorPayload(
      403,
      'forbidden_coordinator_target',
      'Coordinator conversation must be messaged via /_r/api/v1/coordinator/send.',
    );
  }
  if (primaryRes.kind === 'not_found' || !primaryRes.thread) {
    return makeErrorPayload(404, 'thread_not_found', `Thread "${cleanTid || cleanCid}" not found.`);
  }
  return { ok: true, isCoordinator: false, thread: primaryRes.thread };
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
  const configuredStateDir = String(options.stateDir || '').trim();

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
  const invalidateCoordinatorLiveCacheFn =
    typeof options.invalidateCoordinatorLiveCache === 'function'
      ? options.invalidateCoordinatorLiveCache
      : invalidateCoordinatorLiveCache;
  const recordCoordinatorCancelWatermarkFn =
    typeof options.recordCoordinatorCancelWatermark === 'function'
      ? options.recordCoordinatorCancelWatermark
      : recordCoordinatorCancelWatermark;
  const invalidateTranscriptActivityFn =
    typeof options.invalidateTranscriptActivity === 'function'
      ? options.invalidateTranscriptActivity
      : invalidateTranscriptActivity;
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
  const sendThreadMessageFn =
    typeof options.sendThreadMessage === 'function'
      ? options.sendThreadMessage
      : sendThreadMessage;
  const getThreadMessagesFn =
    typeof options.getThreadMessages === 'function'
      ? options.getThreadMessages
      : getThreadMessages;
  const getAppDataDirFn =
    typeof options.getAppDataDir === 'function' ? options.getAppDataDir : getAppDataDir;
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
  const saveClientDiagnosticsReportFn =
    typeof options.saveClientDiagnosticsReport === 'function'
      ? options.saveClientDiagnosticsReport
      : saveClientDiagnosticsReport;
  const diagnosticsOptions =
    options.diagnosticsOptions && typeof options.diagnosticsOptions === 'object'
      ? options.diagnosticsOptions
      : {};
  const diagnosticsNowFn =
    typeof options.nowFn === 'function'
      ? options.nowFn
      : typeof diagnosticsOptions.nowFn === 'function'
        ? diagnosticsOptions.nowFn
        : undefined;

  let lsProbeSeq = 0;
  let lsProbeCache = { checkedAt: 0, online: false, seq: 0 };
  let lsProbeInFlight = null;

  const workspaceStatFn = typeof options.workspaceStat === 'function' ? options.workspaceStat : statAsync;
  const statFileFn = typeof options.statFile === 'function' ? options.statFile : statAsync;
  const hasCustomGetThreadMessages = typeof options.getThreadMessages === 'function';
  const probeThreadLiveStateFn =
    typeof options.probeThreadLiveState === 'function'
      ? options.probeThreadLiveState
      : probeCoordinatorLiveStateFn;
  const isCodexThreadProcessRunningFn =
    typeof options.isCodexThreadProcessRunning === 'function'
      ? options.isCodexThreadProcessRunning
      : isCodexThreadProcessRunning;
  const isClaudeThreadProcessRunningFn =
    typeof options.isClaudeThreadProcessRunning === 'function'
      ? options.isClaudeThreadProcessRunning
      : isClaudeThreadProcessRunning;
  const pendingTtlMs =
    options.coordinatorPendingTtlMs !== undefined &&
    options.coordinatorPendingTtlMs !== null &&
    Number.isFinite(Number(options.coordinatorPendingTtlMs)) &&
    Number(options.coordinatorPendingTtlMs) > 0
      ? Math.floor(Number(options.coordinatorPendingTtlMs))
      : COORD_PENDING_TTL_MS;
  const pendingMaxConversations =
    options.coordinatorPendingMaxConversations !== undefined &&
    options.coordinatorPendingMaxConversations !== null &&
    Number.isFinite(Number(options.coordinatorPendingMaxConversations)) &&
    Number(options.coordinatorPendingMaxConversations) >= 1
      ? Math.floor(Number(options.coordinatorPendingMaxConversations))
      : COORD_PENDING_MAX_CONVERSATIONS;
  const pendingMaxPerConv =
    options.coordinatorPendingMaxPerConv !== undefined &&
    options.coordinatorPendingMaxPerConv !== null &&
    Number.isFinite(Number(options.coordinatorPendingMaxPerConv)) &&
    Number(options.coordinatorPendingMaxPerConv) >= 1
      ? Math.floor(Number(options.coordinatorPendingMaxPerConv))
      : COORD_PENDING_MAX_PER_CONV;
  const pendingNowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const coordinatorPendingMessages = new Map();
  let pendingSeq = 0;

  function isPendingEntryActive(entry, nowMs) {
    return Boolean(
      entry &&
        Number.isFinite(entry.expiresAtMs) &&
        nowMs < entry.expiresAtMs &&
        nowMs + 60_000 >= Number(entry.sentAtMs || 0),
    );
  }

  function trimConsumedStepSetInPlace(consumedSet) {
    if (!(consumedSet instanceof Set)) return;
    const maxTracked = Math.max(16, pendingMaxPerConv * 4);
    while (consumedSet.size > maxTracked) {
      const oldest = consumedSet.values().next().value;
      if (oldest === undefined) break;
      consumedSet.delete(oldest);
    }
  }

  function isConsumedStateActive(convState, nowMs) {
    return Boolean(
      convState?.consumedStepIndices instanceof Set &&
        convState.consumedStepIndices.size > 0 &&
        Number.isFinite(convState.consumedExpiresAtMs) &&
        nowMs < convState.consumedExpiresAtMs &&
        nowMs + 60_000 >= Number(convState.consumedUpdatedAtMs || 0),
    );
  }

  function evictOldestPendingConversationIfAtCap() {
    while (coordinatorPendingMessages.size >= pendingMaxConversations) {
      const oldestKey = coordinatorPendingMessages.keys().next().value;
      if (oldestKey === undefined) break;
      coordinatorPendingMessages.delete(oldestKey);
    }
  }

  function pruneExpiredPendingEntriesInPlace(nowMs = pendingNowFn()) {
    for (const [cid, convState] of coordinatorPendingMessages.entries()) {
      const list = Array.isArray(convState?.entries) ? convState.entries : [];
      const live = list.filter((e) => isPendingEntryActive(e, nowMs));
      const keepConsumed = isConsumedStateActive(convState, nowMs);
      if (live.length === 0 && !keepConsumed) {
        coordinatorPendingMessages.delete(cid);
        continue;
      }
      if (live.length !== list.length) {
        convState.entries = live;
      }
      if (!keepConsumed && convState?.consumedStepIndices instanceof Set && convState.consumedStepIndices.size > 0) {
        convState.consumedStepIndices.clear();
        convState.consumedExpiresAtMs = 0;
        convState.consumedUpdatedAtMs = 0;
      }
    }
  }

  function getCoordinatorPendingState(conversationId, nowMs = pendingNowFn()) {
    const cid = String(conversationId || '').trim();
    if (!cid) return { pendingList: [], consumedStepIndices: null };
    const existingState = coordinatorPendingMessages.get(cid);
    if (!existingState) {
      return { pendingList: [], consumedStepIndices: null };
    }
    const existingList = Array.isArray(existingState.entries) ? existingState.entries : [];
    const active = existingList.filter((e) => isPendingEntryActive(e, nowMs));
    const keepConsumed = isConsumedStateActive(existingState, nowMs);
    coordinatorPendingMessages.delete(cid);
    if (active.length === 0 && !keepConsumed) {
      return { pendingList: [], consumedStepIndices: null };
    }
    const consumedStepIndices = keepConsumed ? existingState.consumedStepIndices : new Set();
    coordinatorPendingMessages.set(cid, {
      entries: active,
      consumedStepIndices,
      consumedUpdatedAtMs: keepConsumed ? existingState.consumedUpdatedAtMs : 0,
      consumedExpiresAtMs: keepConsumed ? existingState.consumedExpiresAtMs : 0,
    });
    return {
      pendingList: active.map((e) => ({ ...e })),
      consumedStepIndices: keepConsumed ? consumedStepIndices : null,
    };
  }

  function recordCoordinatorConsumedStepIndex(conversationId, stepIndex, nowMs = pendingNowFn()) {
    const cid = String(conversationId || '').trim();
    if (!cid || !Number.isInteger(stepIndex) || stepIndex < 0) return;
    pruneExpiredPendingEntriesInPlace(nowMs);
    const prevState = coordinatorPendingMessages.get(cid);
    const prevEntries = Array.isArray(prevState?.entries) ? prevState.entries : [];
    const consumedStepIndices =
      prevState && isConsumedStateActive(prevState, nowMs) ? prevState.consumedStepIndices : new Set();
    consumedStepIndices.add(stepIndex);
    trimConsumedStepSetInPlace(consumedStepIndices);
    if (coordinatorPendingMessages.has(cid)) {
      coordinatorPendingMessages.delete(cid);
    } else {
      evictOldestPendingConversationIfAtCap();
    }
    coordinatorPendingMessages.set(cid, {
      entries: prevEntries,
      consumedStepIndices,
      consumedUpdatedAtMs: nowMs,
      consumedExpiresAtMs: nowMs + pendingTtlMs,
    });
  }

  function recordCoordinatorPendingMessage(
    conversationId,
    {
      clientRequestId = '',
      text = '',
      attachments = [],
      baselineUserIdx = null,
      enforceSentAtBaseline = false,
      sentAtMs = pendingNowFn(),
      nowMs = sentAtMs,
    } = {},
  ) {
    const cid = String(conversationId || '').trim();
    if (!cid) return null;
    const normAttachments = normalizeThreadAttachmentMetadata(attachments);
    const cleanText = String(text ?? '');
    if (!cleanText.trim() && normAttachments.length === 0) return null;

    const effectiveNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : sentAtMs;
    pruneExpiredPendingEntriesInPlace(effectiveNowMs);
    const prevState = coordinatorPendingMessages.get(cid);
    const prevEntries = Array.isArray(prevState?.entries) ? prevState.entries : [];
    const keepConsumed = prevState ? isConsumedStateActive(prevState, effectiveNowMs) : false;
    const consumedStepIndices = keepConsumed ? prevState.consumedStepIndices : new Set();
    if (coordinatorPendingMessages.has(cid)) {
      coordinatorPendingMessages.delete(cid);
    } else {
      evictOldestPendingConversationIfAtCap();
    }

    const cleanReqId = String(clientRequestId || '').trim();
    const baseId = cleanReqId ? `pending-${cleanReqId}` : `pending-${sentAtMs}-${++pendingSeq}`;
    const hasIdCollision = prevEntries.some((e) => e && e.id === baseId);
    const entryId = hasIdCollision ? `${baseId}-${++pendingSeq}` : baseId;
    const sentAt = new Date(sentAtMs).toISOString();
    const entry = {
      id: entryId,
      clientRequestId: cleanReqId,
      text: cleanText,
      ...(normAttachments.length > 0 ? { attachments: normAttachments } : {}),
      attachmentDedupSummary: normalizeAttachmentDedupTokens(normAttachments),
      dedupKey: buildUserMessageDedupKey(cleanText, [], normAttachments),
      baselineUserIdx: Number.isInteger(baselineUserIdx) ? baselineUserIdx : null,
      enforceSentAtBaseline: Boolean(enforceSentAtBaseline),
      sentAt,
      createdAt: sentAt,
      sentAtMs,
      expiresAtMs: effectiveNowMs + pendingTtlMs,
    };
    const next = [...prevEntries, entry];
    const bounded = next.length > pendingMaxPerConv ? next.slice(next.length - pendingMaxPerConv) : next;
    coordinatorPendingMessages.set(cid, {
      entries: bounded,
      consumedStepIndices,
      consumedUpdatedAtMs: keepConsumed ? prevState.consumedUpdatedAtMs : 0,
      consumedExpiresAtMs: keepConsumed ? prevState.consumedExpiresAtMs : 0,
    });
    return entry;
  }

  function pruneFlushedCoordinatorPendingMessages(
    conversationId,
    checkedPendingList,
    stillPendingIds,
    matchedStepById = null,
    nowMs = pendingNowFn(),
  ) {
    const cid = String(conversationId || '').trim();
    if (!cid || !Array.isArray(checkedPendingList) || checkedPendingList.length === 0) {
      return getCoordinatorPendingState(cid, nowMs).pendingList;
    }
    const curState = coordinatorPendingMessages.get(cid);
    if (!curState) {
      return [];
    }
    const curEntries = Array.isArray(curState.entries) ? curState.entries : [];
    const hadActiveConsumed = isConsumedStateActive(curState, nowMs);
    const consumedStepIndices = hadActiveConsumed ? curState.consumedStepIndices : new Set();
    const checkedIds = new Set(checkedPendingList.map((p) => p && p.id).filter(Boolean));
    const remaining = [];
    let addedConsumed = false;
    for (const entry of curEntries) {
      if (!isPendingEntryActive(entry, nowMs)) continue;
      if (!checkedIds.has(entry.id) || stillPendingIds.has(entry.id)) {
        remaining.push(entry);
        continue;
      }
      if (matchedStepById && matchedStepById.has(entry.id)) {
        const matchedIdx = matchedStepById.get(entry.id);
        if (Number.isInteger(matchedIdx) && matchedIdx >= 0) {
          consumedStepIndices.add(matchedIdx);
          addedConsumed = true;
        }
      }
    }
    trimConsumedStepSetInPlace(consumedStepIndices);
    const keepConsumed = consumedStepIndices.size > 0 && (hadActiveConsumed || addedConsumed);
    coordinatorPendingMessages.delete(cid);
    if (remaining.length > 0 || keepConsumed) {
      coordinatorPendingMessages.set(cid, {
        entries: remaining,
        consumedStepIndices: keepConsumed ? consumedStepIndices : new Set(),
        consumedUpdatedAtMs: addedConsumed
          ? nowMs
          : hadActiveConsumed
            ? curState.consumedUpdatedAtMs
            : 0,
        consumedExpiresAtMs: addedConsumed
          ? nowMs + pendingTtlMs
          : hadActiveConsumed
            ? curState.consumedExpiresAtMs
            : 0,
      });
    }
    return remaining.map((e) => ({ ...e }));
  }

  async function resolveCoordinatorMessagesView({
    coord,
    conversationId,
    limit,
    beforeIndex,
    beforeIndexNum = null,
    compactMessages,
    sinceStamp,
    preFileStats = null,
    sideThreadsDigest = '',
  }) {
    const appDataDir = getAppDataDirFn();
    const fileStats =
      preFileStats || (await statConversationTranscriptAsync(conversationId, appDataDir, statFileFn));
    const isHistoryPage = beforeIndexNum !== null;
    const pendingState = isHistoryPage
      ? { pendingList: [], consumedStepIndices: null }
      : getCoordinatorPendingState(conversationId);
    const pendingList = pendingState.pendingList;
    const consumedStepIndices = pendingState.consumedStepIndices;
    const preStamp = computeMessagesStamp({
      targetKind: 'coord',
      targetId: conversationId,
      fileStats,
      pendingList,
      limit,
      beforeIndex,
      compactMessages,
      sideThreadsDigest,
    });

    if (sinceStamp && sinceStamp === preStamp) {
      return {
        unchanged: true,
        stamp: preStamp,
      };
    }

    const parseMaxItems = isHistoryPage
      ? Math.max(limit, Math.min(2000, beforeIndexNum || limit))
      : pendingList.length > limit
        ? pendingList.length
        : limit;
    const matchedStepById = new Map();
    const onPendingMatched = (pm, matchedEntry) => {
      if (pm?.id && Number.isInteger(matchedEntry?.stepIndex)) {
        matchedStepById.set(pm.id, matchedEntry.stepIndex);
      }
    };
    let parsedTranscript = { items: [], activeActivity: '', stepCount: 0 };
    try {
      parsedTranscript = parseThreadTranscriptFn(conversationId, pendingList, {
        maxItems: parseMaxItems,
        sliceTailItems: !isHistoryPage,
        consumedStepIndices,
        onPendingMatched,
      }) || {
        items: [],
        activeActivity: '',
        stepCount: 0,
      };
    } catch {
      parsedTranscript = { items: [], activeActivity: '', stepCount: 0 };
    }

    let allItemsRaw = Array.isArray(parsedTranscript.items) ? parsedTranscript.items : [];
    if (!isHistoryPage && pendingList.length > 0 && parseThreadTranscriptFn !== parseThreadTranscript) {
      const pendingIdSet = new Set(pendingList.map((p) => p.id));
      const mockHandledPending = allItemsRaw.some((it) => it && it.pending === true && pendingIdSet.has(it.id));
      if (!mockHandledPending) {
        allItemsRaw = mergePendingUserMessages(allItemsRaw, pendingList, {
          consumedStepIndices,
          onMatch: onPendingMatched,
        });
      }
    }
    const cleanAllItems = isHistoryPage ? allItemsRaw.filter((it) => !it?.pending) : allItemsRaw;

    let remainingPending = [];
    if (!isHistoryPage && pendingList.length > 0) {
      const stillPendingIds = new Set(
        cleanAllItems.filter((it) => it && it.pending === true && it.id).map((it) => it.id),
      );
      remainingPending = pruneFlushedCoordinatorPendingMessages(
        conversationId,
        pendingList,
        stillPendingIds,
        matchedStepById,
      );
    }

    const totalItems = isHistoryPage
      ? cleanAllItems.length
      : Number.isFinite(parsedTranscript.totalItems)
        ? Math.max(cleanAllItems.length, parsedTranscript.totalItems)
        : cleanAllItems.length;
    const sourceHasMore = isHistoryPage
      ? Boolean(parsedTranscript.hasMore)
      : Boolean(parsedTranscript.hasMore || totalItems > cleanAllItems.length);
    const { sliced: slicedRaw, hasMore } = sliceMessagesPage(cleanAllItems, {
      limit,
      beforeIndex: beforeIndexNum,
      sourceHasMore,
    });
    const items = enrichRemoteMessagesWithAttachments(slicedRaw, {
      coord,
      conversationId,
      appDataDir,
    });
    const finalStamp = computeMessagesStamp({
      targetKind: 'coord',
      targetId: conversationId,
      fileStats,
      pendingList: remainingPending,
      limit,
      beforeIndex,
      compactMessages,
      sideThreadsDigest,
    });

    return {
      unchanged: false,
      stamp: finalStamp,
      activeActivity: parsedTranscript.activeActivity || '',
      stepCount: Number(parsedTranscript.stepCount) || 0,
      totalItems,
      hasMore,
      items,
    };
  }
  const workspaceRealpathFn =
    typeof options.workspaceRealpath === 'function' ? options.workspaceRealpath : realpathAsync;
  const workspaceHealthTtlMs =
    options.workspaceHealthTtlMs !== undefined &&
    options.workspaceHealthTtlMs !== null &&
    Number.isFinite(Number(options.workspaceHealthTtlMs)) &&
    Number(options.workspaceHealthTtlMs) >= 0
      ? Number(options.workspaceHealthTtlMs)
      : DEFAULT_WORKSPACE_HEALTH_TTL_MS;
  const workspaceHealthTimeoutMs =
    options.workspaceHealthTimeoutMs !== undefined &&
    options.workspaceHealthTimeoutMs !== null &&
    Number.isFinite(Number(options.workspaceHealthTimeoutMs)) &&
    Number(options.workspaceHealthTimeoutMs) > 0
      ? Number(options.workspaceHealthTimeoutMs)
      : DEFAULT_WORKSPACE_HEALTH_TIMEOUT_MS;
  const workspaceHealthCacheMax =
    options.workspaceHealthCacheMax !== undefined &&
    options.workspaceHealthCacheMax !== null &&
    Number.isFinite(Number(options.workspaceHealthCacheMax)) &&
    Number(options.workspaceHealthCacheMax) >= 1
      ? Math.floor(Number(options.workspaceHealthCacheMax))
      : DEFAULT_WORKSPACE_HEALTH_CACHE_MAX;
  const workspaceHealthCache = new Map();
  const workspaceHealthInFlight = new Map();

  async function probeSingleWorkspaceHealth(decodedPath) {
    const curTmpDir = tmpdir();
    const inTmpdirLexical = isPathUnderOsTmpdir(decodedPath, curTmpDir, { skipTargetRealpath: true });
    let dirExists = false;
    try {
      const st = await workspaceStatFn(decodedPath);
      dirExists = Boolean(st && typeof st.isDirectory === 'function' && st.isDirectory());
    } catch {
      dirExists = false;
    }
    // Missing/deleted ghost directories immediately yield stale=true without any realpath ancestor walk.
    if (!dirExists) {
      return { workspaceExists: false, stale: true };
    }
    if (inTmpdirLexical) {
      return { workspaceExists: true, stale: true };
    }
    let inTmpdirPhysical = false;
    try {
      const realTarget = await workspaceRealpathFn(decodedPath);
      if (realTarget) {
        inTmpdirPhysical = isPathUnderOsTmpdir(realTarget, curTmpDir, { skipTargetRealpath: true });
      }
    } catch {
      inTmpdirPhysical = false;
    }
    return {
      workspaceExists: true,
      stale: inTmpdirPhysical,
    };
  }

  function setWorkspaceHealthCacheEntry(cacheKey, health, now = Date.now()) {
    if (workspaceHealthTtlMs <= 0) return;
    if (workspaceHealthCache.has(cacheKey)) {
      workspaceHealthCache.delete(cacheKey);
    }
    while (workspaceHealthCache.size >= workspaceHealthCacheMax) {
      const oldestKey = workspaceHealthCache.keys().next().value;
      if (oldestKey === undefined) break;
      workspaceHealthCache.delete(oldestKey);
    }
    workspaceHealthCache.set(cacheKey, {
      workspaceExists: Boolean(health.workspaceExists),
      stale: Boolean(health.stale),
      checkedAt: now,
    });
  }

  async function resolveWorkspaceHealthCached(decodedPath) {
    const curTmpDir = tmpdir();
    const cacheKey = `${normalizeKey(curTmpDir)}\0${normalizeKey(decodedPath)}`;
    const now = Date.now();
    if (workspaceHealthTtlMs > 0) {
      const hit = workspaceHealthCache.get(cacheKey);
      if (hit && now >= hit.checkedAt && now - hit.checkedAt < workspaceHealthTtlMs) {
        workspaceHealthCache.delete(cacheKey);
        workspaceHealthCache.set(cacheKey, hit);
        return {
          workspaceExists: hit.workspaceExists,
          stale: hit.stale,
          probeTimedOut: false,
        };
      }
    }

    const existingInFlight = workspaceHealthInFlight.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const rawProbeWithBackfill = probeSingleWorkspaceHealth(decodedPath).then((realRes) => {
      const normalized = {
        workspaceExists: Boolean(realRes.workspaceExists),
        stale: Boolean(realRes.stale),
        probeTimedOut: false,
      };
      setWorkspaceHealthCacheEntry(cacheKey, normalized, Date.now());
      return normalized;
    });
    rawProbeWithBackfill.catch(() => null);

    let timerId = null;
    const guardedPromise = Promise.race([
      rawProbeWithBackfill,
      new Promise((resolvePromise) => {
        timerId = setTimeout(() => {
          // Conservative fallback on slow/sleeping disks: never misclassify as stale=true
          // and never write timeout fallback into the 12s cache; rawProbeWithBackfill backfills when settled.
          resolvePromise({
            workspaceExists: true,
            stale: false,
            probeTimedOut: true,
          });
        }, workspaceHealthTimeoutMs);
        if (typeof timerId.unref === 'function') timerId.unref();
      }),
    ]).finally(() => {
      if (timerId !== null) clearTimeout(timerId);
    });

    workspaceHealthInFlight.set(cacheKey, guardedPromise);
    Promise.allSettled([guardedPromise, rawProbeWithBackfill]).then(() => {
      if (workspaceHealthInFlight.get(cacheKey) === guardedPromise) {
        workspaceHealthInFlight.delete(cacheKey);
      }
    });
    return guardedPromise;
  }

  async function resolveCoordinatorWorkspaceHealthMap(coords) {
    const byScopeKey = new Map();
    const probeTargets = new Map();
    for (const coord of coords) {
      if (!coord?.key) continue;
      const target = extractWorkspaceProbeTarget(coord);
      if (!target.needsProbe) {
        byScopeKey.set(coord.key, target.health);
        continue;
      }
      const normPathKey = normalizeKey(target.decodedPath);
      if (!probeTargets.has(normPathKey)) {
        probeTargets.set(normPathKey, { decodedPath: target.decodedPath, scopeKeys: [] });
      }
      probeTargets.get(normPathKey).scopeKeys.push(coord.key);
    }
    if (probeTargets.size > 0) {
      await Promise.all(
        [...probeTargets.values()].map(async ({ decodedPath, scopeKeys }) => {
          const health = await resolveWorkspaceHealthCached(decodedPath);
          for (const sk of scopeKeys) {
            byScopeKey.set(sk, health);
          }
        }),
      );
    }
    return byScopeKey;
  }
  const overrideCacheTtlMs =
    options.lsProbeOverrideTtlMs !== undefined &&
    options.lsProbeOverrideTtlMs !== null &&
    Number.isFinite(Number(options.lsProbeOverrideTtlMs)) &&
    Number(options.lsProbeOverrideTtlMs) >= 0
      ? Number(options.lsProbeOverrideTtlMs)
      : 0;

  async function checkLsOnline({ force = false } = {}) {
    if (probeLsOnlineOverride) {
      // Test hook note: injected `probeLsOnline` delegates live online status directly on sequential reads
      // so tests can toggle `lsOnline` dynamically without waiting 3s (unless `lsProbeOverrideTtlMs` > 0 is explicitly set),
      // while still testing single-flight in-flight coalescing and monotonic `lsProbeCache.seq` ordering.
      const overrideNow = Date.now();
      if (
        !force &&
        overrideCacheTtlMs > 0 &&
        lsProbeCache.checkedAt > 0 &&
        overrideNow >= lsProbeCache.checkedAt &&
        overrideNow - lsProbeCache.checkedAt < overrideCacheTtlMs
      ) {
        return lsProbeCache.online;
      }
      if (!force && lsProbeInFlight) {
        return lsProbeInFlight;
      }
      const seq = ++lsProbeSeq;
      const runOverride = async () => {
        let online = false;
        try {
          online = Boolean(await probeLsOnlineOverride({ force }));
        } catch {
          online = false;
        }
        if (seq >= lsProbeCache.seq) {
          lsProbeCache = { checkedAt: Date.now(), online, seq };
        }
        return online;
      };
      if (force) {
        return runOverride();
      }
      const flight = runOverride().finally(() => {
        if (lsProbeInFlight === flight) {
          lsProbeInFlight = null;
        }
      });
      lsProbeInFlight = flight;
      return flight;
    }
    const nowMs = Date.now();
    if (
      !force &&
      lsProbeCache.checkedAt > 0 &&
      nowMs >= lsProbeCache.checkedAt &&
      nowMs - lsProbeCache.checkedAt < LS_PROBE_CACHE_TTL_MS
    ) {
      return lsProbeCache.online;
    }
    if (!force && lsProbeInFlight) {
      return lsProbeInFlight;
    }
    const seq = ++lsProbeSeq;
    const runProbe = async () => {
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
      if (seq >= lsProbeCache.seq) {
        lsProbeCache = { checkedAt: Date.now(), online, seq };
      }
      return online;
    };
    if (force) {
      return runProbe();
    }
    const flight = runProbe().finally(() => {
      if (lsProbeInFlight === flight) {
        lsProbeInFlight = null;
      }
    });
    lsProbeInFlight = flight;
    return flight;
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

  async function handleRequest({ method, pathname, query = {}, body = {}, auth = null, headers = {}, clientIp = '', requestId = '' }) {
    const normMethod = String(method || 'GET').toUpperCase();
    let cachedLocale = '';
    const getLocale = () => {
      if (!cachedLocale) cachedLocale = resolveAppLocaleFn();
      return cachedLocale;
    };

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
      const workspaceHealthByScope = await resolveCoordinatorWorkspaceHealthMap(coords);
      const projects = coords.map((c) =>
        summarizeCoordinatorRecord(c, db, {
          locale: getLocale(),
          workspaceHealth: workspaceHealthByScope.get(c.key) || null,
        }),
      );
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

      const [liveByCoordId, workspaceHealthByScope] = await Promise.all([
        (async () => {
          const map = new Map();
          if (probeIds.size > 0) {
            await Promise.all(
              [...probeIds].map(async (cid) => {
                try {
                  const live = await probeCoordinatorLiveStateFn(cid, { timeoutMs: 450 });
                  if (live) map.set(cid, live);
                } catch {
                  // Ignore single probe error
                }
              }),
            );
          }
          return map;
        })(),
        resolveCoordinatorWorkspaceHealthMap(coords),
      ]);

      const projects = coords.map((c) =>
        summarizeCoordinatorRecord(c, db, {
          liveState: liveByCoordId.get(c.conversationId) || null,
          locale: getLocale(),
          workspaceHealth: workspaceHealthByScope.get(c.key) || null,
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
          { reg: regCtx, locale: getLocale() },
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
      const beforeParsed = parseOptionalBeforeIndex(query.beforeIndex);
      if (!beforeParsed.ok) {
        return makeErrorPayload(400, 'invalid_request', 'Invalid beforeIndex query parameter.');
      }
      const beforeIndex = beforeParsed.raw;
      const beforeIndexNum = beforeParsed.value;
      const sinceStamp = typeof query.sinceStamp === 'string' ? query.sinceStamp.trim() : '';
      const compactMessages = shouldUseCompactMessagesPayload(query, headers);

      const lsOnline = await checkLsOnline();
      let liveState = null;
      if (lsOnline) {
        try {
          liveState = await probeCoordinatorLiveStateFn(coord.conversationId, {
            forceRefresh: isControl ? parseBoolFlag(query.refresh, false) : false,
            timeoutMs: 450,
          });
        } catch {
          liveState = null;
        }
      }
      if (!liveState) {
        liveState = getCachedCoordinatorLiveStateFn(coord.conversationId) || null;
      }

      // P1-3: stat transcript strictly AFTER probeCoordinatorLiveStateFn settles and BEFORE disk parsing
      const preFileStats = await statConversationTranscriptAsync(
        coord.conversationId,
        getAppDataDirFn(),
        statFileFn,
      );
      const liveMeta = normalizeCoordinatorMessagesLiveState(liveState, coord.conversationId);
      const sideThreads = buildRemoteSideThreads(db, coord.key, {
        compact: compactMessages,
      });
      const sideThreadsDigest = computeSideThreadsDigest(sideThreads, compactMessages);

      const txView = await resolveCoordinatorMessagesView({
        coord,
        conversationId: coord.conversationId,
        limit,
        beforeIndex,
        beforeIndexNum,
        compactMessages,
        sinceStamp,
        preFileStats,
        sideThreadsDigest,
      });

      if (txView.unchanged) {
        return {
          statusCode: 200,
          body: {
            ok: true,
            unchanged: true,
            stamp: txView.stamp,
            lsOnline,
            status: liveMeta.status,
            runState: liveMeta.runState,
            waitingForUserLocked: liveMeta.waitingForUserLocked,
            activeActivity: liveMeta.activeActivity,
            liveState: liveMeta.normalizedLiveState,
          },
        };
      }

      return {
        statusCode: 200,
        body: {
          ok: true,
          unchanged: false,
          stamp: txView.stamp,
          scopeKey: coord.key,
          coordinatorId: coord.conversationId,
          projectName: getCoordDisplayName(coord),
          lsOnline,
          waitingForUserLocked: liveMeta.waitingForUserLocked,
          liveState: liveMeta.normalizedLiveState,
          activeActivity: txView.activeActivity,
          stepCount: txView.stepCount,
          totalItems: txView.totalItems,
          hasMore: txView.hasMore,
          ...(compactMessages ? { messages: txView.items } : { items: txView.items, messages: txView.items }),
          sideThreads,
        },
      };
    }

    // 14. POST /_r/api/v1/coordinator/send (control only, strict PoC #1/#2 + P1-7 + 12MB attachments)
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
      let coord = null;
      if (rawCoordId) {
        const coordLookup = queryCoordinatorByConversationId(db, rawCoordId);
        if (!coordLookup?.coordinator) {
          return makeErrorPayload(403, 'forbidden_unregistered_scope', `Unregistered or retired coordinatorId "${rawCoordId}".`);
        }
        coord = coordLookup.coordinator;
        if (
          (body.workspaceKey && !isSameScopeKey(coord.key, body.workspaceKey)) ||
          (body.scopeKey && !isSameScopeKey(coord.key, body.scopeKey)) ||
          (body.workspacePath && normalizeKey(uriToPath(body.workspacePath)) !== normalizeKey(coord.workspacePath || coord.repoRoot || coord.key)) ||
          (body.workspace && normalizeKey(uriToPath(body.workspace)) !== normalizeKey(coord.workspacePath || coord.repoRoot || coord.key))
        ) {
          return makeErrorPayload(403, 'forbidden_cross_project', 'Coordinator does not belong to the specified workspace.');
        }
      } else {
        const scoped = resolveRegisteredCoordinatorScope(db, body);
        if (!scoped.ok) {
          return makeErrorPayload(
            scoped.statusCode === 400 ? 403 : scoped.statusCode,
            scoped.code === 'scope_required' ? 'forbidden_unregistered_scope' : scoped.code,
            scoped.error,
          );
        }
        coord = scoped.coordinator;
        if (!coord?.conversationId) {
          return makeErrorPayload(404, 'coordinator_not_bound', 'Project has no bound Coordinator conversation.');
        }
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

      if (body.text !== undefined && body.text !== null && typeof body.text !== 'string') {
        return makeErrorPayload(400, 'invalid_request', '`text` must be a string.');
      }
      if (body.message !== undefined && body.message !== null && typeof body.message !== 'string') {
        return makeErrorPayload(400, 'invalid_request', '`message` must be a string.');
      }
      const message =
        typeof body.text === 'string'
          ? body.text.trim()
          : typeof body.message === 'string'
            ? body.message.trim()
            : '';
      if (message.length > COORD_MESSAGE_MAX_CHARS) {
        return makeErrorPayload(400, 'message_too_large', `Message exceeds ${COORD_MESSAGE_MAX_CHARS} characters.`);
      }

      const attRes = normalizeAndValidateRemoteAttachments(body.attachments, {
        workspaceRoot: coord.workspacePath || coord.repoRoot || '',
      });
      if (!attRes.ok) {
        return attRes;
      }

      if (!message && !attRes.hasAttachments) {
        return makeErrorPayload(400, 'invalid_request', '`message`/`text` or `attachments` is required.');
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

      const wsAttBlock = attRes.workspaceFiles.length > 0
        ? attRes.workspaceFiles.map((f) => `[Attached Workspace File: ${f.path}] (Please read this file inside the current workspace/worktree.)`).join('\n')
        : '';
      const textAttBlock = formatInlineTextAttachmentsBlock(attRes.textAttachments);
      const blockParts = [wsAttBlock, textAttBlock].filter(Boolean);
      const deliveredMessage = blockParts.length > 0
        ? (message ? `${message}\n\n${blockParts.join('\n\n')}` : blockParts.join('\n\n'))
        : message;
      const lsMediaItems = attRes.binaryAttachments.map((att) => ({
        mimeType: att.mimeType,
        description: att.name || '',
        inlineData: att.dataBase64,
      }));

      const lockKey = `${coord.conversationId}:${clientRequestId}`;
      const claimToken = randomUUID();
      const sigSource = attRes.hasAttachments
        ? `${coord.conversationId}\0${message}\0att:${JSON.stringify(attRes.digestItems)}`
        : `${coord.conversationId}\0${message}`;
      const msgSig = createHash('sha256')
        .update(sigSource, 'utf8')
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

          const cancelDoneAt = new Date().toISOString();
          recordCoordinatorCancelWatermarkFn(coord.conversationId, {
            canceledAt: cancelDoneAt,
            bgTasksKilledAt: cancelDoneAt,
          });
          invalidateCoordinatorLiveCacheFn(coord.conversationId);
          invalidateTranscriptActivityFn(coord.conversationId);

          const postCancelLive = await probeCoordinatorLiveStateFn(coord.conversationId, {
            forceRefresh: true,
            timeoutMs: 800,
            canceledAt: cancelDoneAt,
            bgTasksKilledAt: cancelDoneAt,
          });
          const postState = String(postCancelLive?.runState || '');
          const postStillBlocked =
            !postCancelLive ||
            postState === 'RUN_STATE_RUNNING' ||
            postState === 'RUN_STATE_WAITING_FOR_USER' ||
            (Boolean(postCancelLive.isRunning) && postState !== 'RUN_STATE_IDLE');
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

        const transcriptVerifyTailBytes = Math.max(
          128 * 1024,
          Buffer.byteLength(deliveredMessage, 'utf8') * 2 + 64 * 1024,
        );
        let baselineUserIdx = -1;
        let baselineAvailable = false;
        let pendingBaselineKnown = false;
        try {
          const beforeData = loadTranscriptStepsFn({
            conversationId: coord.conversationId,
            tailBytes: transcriptVerifyTailBytes,
            resolveFull: false,
          });
          if (beforeData && Array.isArray(beforeData.steps)) {
            if (beforeData.stamp) {
              const userIdx = getLatestUserStepIndex(beforeData.steps);
              if (userIdx >= 0) {
                baselineUserIdx = userIdx;
                baselineAvailable = true;
                pendingBaselineKnown = true;
              } else if (!beforeData.truncatedByTail) {
                baselineUserIdx = -1;
                baselineAvailable = true;
                pendingBaselineKnown = true;
              } else {
                // Bounded tail check only (NEVER pass tailBytes: 0 on large >48MB transcripts)
                let maxTailIdx = getMaxIntegerStepIndex(beforeData.steps);
                if (maxTailIdx < 0) {
                  const expandedTailBytes = Math.min(
                    2 * 1024 * 1024,
                    Math.max(1024 * 1024, transcriptVerifyTailBytes * 8),
                  );
                  const expandedData = loadTranscriptStepsFn({
                    conversationId: coord.conversationId,
                    tailBytes: expandedTailBytes,
                    resolveFull: false,
                  });
                  if (expandedData && Array.isArray(expandedData.steps) && expandedData.stamp) {
                    const expUserIdx = getLatestUserStepIndex(expandedData.steps);
                    maxTailIdx = expUserIdx >= 0 ? expUserIdx : getMaxIntegerStepIndex(expandedData.steps);
                  }
                }
                if (maxTailIdx >= 0) {
                  baselineUserIdx = maxTailIdx;
                  baselineAvailable = true;
                  pendingBaselineKnown = true;
                }
              }
            } else if (beforeData.steps.length === 0) {
              baselineUserIdx = -1;
              pendingBaselineKnown = true;
            }
          }
        } catch {
          baselineAvailable = false;
          pendingBaselineKnown = false;
        }

        const sendStartedAtMs = pendingNowFn();
        let verifiedViaTranscript = false;
        let verifiedStepIndex = null;
        try {
          // Security boundary: NEVER pass customAgentSpec or model override options
          await sendUserCascadeMessageFn(coord.conversationId, deliveredMessage, {
            timeoutMs: 10_000,
            ...(lsMediaItems.length > 0 ? { media: lsMediaItems } : {}),
          });
          delivered = true;
        } catch (sendErr) {
          if (baselineAvailable) {
            try {
              const afterData = loadTranscriptStepsFn({
                conversationId: coord.conversationId,
                tailBytes: transcriptVerifyTailBytes,
                resolveFull: false,
              });
              if (afterData && Array.isArray(afterData.steps)) {
                const verifyRes = verifyMessageAppearedInTranscript(
                  afterData.steps,
                  baselineUserIdx,
                  deliveredMessage,
                  sendStartedAtMs,
                  attRes.binaryAttachments,
                );
                if (verifyRes.matched) {
                  delivered = true;
                  verifiedViaTranscript = true;
                  verifiedStepIndex = verifyRes.stepIndex;
                }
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
        invalidateCoordinatorLiveCacheFn(coord.conversationId);
        invalidateTranscriptActivityFn(coord.conversationId);
        const sentRecordedAtMs = pendingNowFn();
        if (verifiedViaTranscript) {
          if (Number.isInteger(verifiedStepIndex) && verifiedStepIndex >= 0) {
            recordCoordinatorConsumedStepIndex(
              coord.conversationId,
              verifiedStepIndex,
              sentRecordedAtMs,
            );
          }
        } else {
          const pendingDisplayText = textAttBlock
            ? (message ? `${message}\n\n${textAttBlock}` : textAttBlock)
            : message;
          const pendingAttachmentsSource = [
            ...attRes.workspaceFiles,
            ...attRes.binaryAttachments.map((att) => ({
              kind: att.kind,
              name: att.name,
              mimeType: att.mimeType,
              byteSize: att.byteSize,
              isImage: att.isImage,
            })),
          ];
          recordCoordinatorPendingMessage(coord.conversationId, {
            clientRequestId,
            text: pendingDisplayText,
            attachments: pendingAttachmentsSource,
            baselineUserIdx: pendingBaselineKnown ? baselineUserIdx : null,
            enforceSentAtBaseline: !pendingBaselineKnown,
            sentAtMs: sendStartedAtMs,
            nowMs: sentRecordedAtMs,
          });
        }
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
            sentAt: new Date(sentRecordedAtMs).toISOString(),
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
      const markCoordCanceled = () => {
        const cancelDoneAt = new Date().toISOString();
        recordCoordinatorCancelWatermarkFn(rawCoordId, {
          canceledAt: cancelDoneAt,
          ...(killBackgroundTasks || forceTree ? { bgTasksKilledAt: cancelDoneAt } : {}),
        });
        invalidateCoordinatorLiveCacheFn(rawCoordId);
        invalidateTranscriptActivityFn(rawCoordId);
      };
      try {
        if (forceTree) {
          await forceStopCascadeTreeFn(rawCoordId, { timeoutMs: 8000 });
        } else {
          await cancelCascadeInvocationFn(rawCoordId, {
            killBackgroundTasks,
            timeoutMs: 8000,
          });
        }
        markCoordCanceled();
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
          markCoordCanceled();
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

      let normalizedRefreshMode = '';
      try {
        normalizedRefreshMode = normalizeOptionalDossierRefreshMode(body.refreshMode);
      } catch (modeErr) {
        return makeErrorPayload(
          modeErr?.statusCode || 400,
          modeErr?.code || 'invalid_request',
          modeErr?.message || 'Invalid refreshMode.',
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

      const normExpectedBaseSha =
        body.expectedBaseSha256 !== undefined && body.expectedBaseSha256 !== null
          ? String(body.expectedBaseSha256).trim().toLowerCase()
          : '';

      try {
        let res;
        if (normAction === 'upsert_brief') {
          if (normExpectedBaseSha) {
            const cur = await getTaskDossierForScopeFn({
              ...scopeParams,
              ...(typeof body.briefPath === 'string' && body.briefPath ? { briefPath: body.briefPath } : {}),
              createIfMissing: false,
            });
            const curSha = String(cur?.dossier?.contentSha256 || '').trim().toLowerCase();
            if (curSha && normExpectedBaseSha !== curSha) {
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
            ...(normExpectedBaseSha ? { expectedBaseSha256: normExpectedBaseSha } : {}),
            callerSource: 'remote_ui',
          });
        } else {
          res = await executeTaskDossierActionFn({
            action: normAction,
            ...scopeParams,
            ...(typeof body.briefPath === 'string' && body.briefPath ? { briefPath: body.briefPath } : {}),
            ...(normExpectedBaseSha ? { expectedBaseSha256: normExpectedBaseSha } : {}),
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
            ...(normalizedRefreshMode ? { refreshMode: normalizedRefreshMode } : {}),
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

    // 19. GET /_r/api/v1/thread/messages (readonly & control)
    if (pathname === '/_r/api/v1/thread/messages') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, query);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      const coord = scoped.coordinator;

      const targetRes = resolveTargetThreadForRemote(
        db,
        coord,
        { threadId: query.threadId || '', conversationId: query.conversationId || '' },
        { allowCoordinatorReadonly: true },
      );
      if (!targetRes.ok) {
        return targetRes;
      }

      const rawLimit = Number(query.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 80;
      const beforeParsed = parseOptionalBeforeIndex(query.beforeIndex);
      if (!beforeParsed.ok) {
        return makeErrorPayload(400, 'invalid_request', 'Invalid beforeIndex query parameter.');
      }
      const beforeIndex = beforeParsed.raw;
      const beforeIndexNum = beforeParsed.value;
      const isHistoryPage = beforeIndexNum !== null;
      const sinceStamp = typeof query.sinceStamp === 'string' ? query.sinceStamp.trim() : '';
      const compactMessages = shouldUseCompactMessagesPayload(query, headers);

      if (targetRes.isCoordinator) {
        const cid = targetRes.conversationId || coord.conversationId;
        const lsOnline = await checkLsOnline();
        let liveState = null;
        if (lsOnline && cid === coord.conversationId) {
          try {
            liveState = await probeCoordinatorLiveStateFn(cid, {
              forceRefresh: isControl ? parseBoolFlag(query.refresh, false) : false,
              timeoutMs: 450,
            });
          } catch {
            liveState = null;
          }
        }
        if (!liveState) {
          liveState = getCachedCoordinatorLiveStateFn(cid) || null;
        }
        // P1-3: stat transcript strictly AFTER probeCoordinatorLiveStateFn settles and BEFORE disk parsing
        const preFileStats = await statConversationTranscriptAsync(cid, getAppDataDirFn(), statFileFn);
        const liveMeta = normalizeCoordinatorMessagesLiveState(liveState, cid);

        const txView = await resolveCoordinatorMessagesView({
          coord,
          conversationId: cid,
          limit,
          beforeIndex,
          beforeIndexNum,
          compactMessages,
          sinceStamp,
          preFileStats,
        });

        if (txView.unchanged) {
          return {
            statusCode: 200,
            body: {
              ok: true,
              unchanged: true,
              stamp: txView.stamp,
              lsOnline,
              status: liveMeta.status,
              runState: liveMeta.runState,
              waitingForUserLocked: liveMeta.waitingForUserLocked,
              activeActivity: liveMeta.activeActivity,
              liveState: liveMeta.normalizedLiveState,
            },
          };
        }

        return {
          statusCode: 200,
          body: {
            ok: true,
            unchanged: false,
            stamp: txView.stamp,
            hostName,
            lsOnline,
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            projectName: getCoordDisplayName(coord),
            threadId: cid,
            localId: '',
            conversationId: cid,
            title: coord.title || getCoordDisplayName(coord),
            engine: 'antigravity',
            status: liveMeta.status,
            runState: liveMeta.runState,
            waitingForUserLocked: liveMeta.waitingForUserLocked,
            liveState: liveMeta.normalizedLiveState,
            activeActivity: txView.activeActivity,
            stepCount: txView.stepCount,
            totalItems: txView.totalItems,
            hasMore: txView.hasMore,
            ...(compactMessages ? { messages: txView.items } : { items: txView.items, messages: txView.items }),
          },
        };
      }

      const targetThread = targetRes.thread;
      const appDataDir = getAppDataDirFn();
      const eng = getThreadEngineType(targetThread);
      const lsOnline = await checkLsOnline();
      const prePending = isHistoryPage
        ? []
        : Array.isArray(targetThread.pendingUserMessages)
          ? targetThread.pendingUserMessages
          : [];

      let preFileStats = null;
      if (sinceStamp) {
        let liveProbe = null;
        if (
          eng === 'antigravity' &&
          !targetThread.archived &&
          targetThread.conversationId &&
          !hasCustomGetThreadMessages
        ) {
          if (lsOnline) {
            try {
              liveProbe = await probeThreadLiveStateFn(targetThread.conversationId, {
                forceRefresh: isControl ? parseBoolFlag(query.refresh, false) : false,
                timeoutMs: 450,
                canceledAt: targetThread.canceledAt || '',
                bgTasksKilledAt: targetThread.bgTasksKilledAt || '',
              });
            } catch {
              liveProbe = null;
            }
          }
          if (!liveProbe) {
            liveProbe = getCachedCoordinatorLiveStateFn(targetThread.conversationId) || null;
          }
        }
        preFileStats = await statWorkerThreadFilesAsync(targetThread, appDataDir, statFileFn);
        const preStamp = computeMessagesStamp({
          targetKind: 'thread',
          targetId: targetThread.threadId,
          fileStats: preFileStats,
          pendingList: prePending,
          limit,
          beforeIndex,
          compactMessages,
        });

        if (preStamp === sinceStamp) {
          // Check CLI orphan exit ONLY after preStamp hits, with skipEventsLoad=true (zero synchronous fs stat)
          const shouldBypassUnchangedForCliExit = Boolean(
            !hasCustomGetThreadMessages &&
              (eng === 'codex' || eng === 'claude') &&
              !targetThread.archived &&
              targetThread.runState === 'RUN_STATE_RUNNING' &&
              !(eng === 'codex'
                ? isCodexThreadProcessRunningFn(targetThread, { skipEventsLoad: true })
                : isClaudeThreadProcessRunningFn(targetThread, { skipEventsLoad: true })),
          );
          if (!shouldBypassUnchangedForCliExit) {
            const liveState = buildWorkerThreadLiveState(targetThread, liveProbe);
            const effectiveThreadView = {
              ...targetThread,
              runState: liveState.runState,
              hasPendingBgTask: liveState.isRunning && liveState.runState !== 'RUN_STATE_RUNNING',
              ...(liveProbe &&
              liveState.runState === 'RUN_STATE_IDLE' &&
              !liveState.isRunning &&
              targetThread.bucket === 'waiting' &&
              !targetThread.error &&
              targetThread.waitingReason !== 'error'
                ? { bucket: 'idle' }
                : {}),
            };
            const status = resolveRemoteThreadStatus(effectiveThreadView);
            return {
              statusCode: 200,
              body: {
                ok: true,
                unchanged: true,
                stamp: preStamp,
                lsOnline,
                status,
                runState: liveState.runState,
                waitingForUserLocked: liveState.waitingForUserLocked,
                activeActivity: liveState.activeToolLabel,
                liveState,
              },
            };
          }
        }
      }

      if (!preFileStats) {
        preFileStats = await statWorkerThreadFilesAsync(targetThread, appDataDir, statFileFn);
      }

      try {
        const workerMaxItems = isHistoryPage
          ? Math.max(limit, Math.min(2000, beforeIndexNum || limit))
          : limit;
        const msgRes = await getThreadMessagesFn({
          threadId: targetThread.threadId,
          markRead: false,
          workspacePath: coord.workspacePath || coord.repoRoot || '',
          workspaceKey: coord.key,
          coordinatorId: coord.conversationId || '',
          projectId: coord.projectId || '',
          requireScope: true,
          lsSoftTimeoutMs: lsOnline ? 450 : 50,
          maxItems: workerMaxItems,
          ...(isHistoryPage ? { sliceTailItems: false } : {}),
        });
        const threadView = msgRes?.thread || targetThread;
        const rawItems = Array.isArray(msgRes?.items) ? msgRes.items : [];
        const allItemsRaw = isHistoryPage ? rawItems.filter((it) => !it?.pending) : rawItems;
        const totalItems = isHistoryPage
          ? allItemsRaw.length
          : Number.isFinite(msgRes?.totalItems)
            ? Math.max(allItemsRaw.length, msgRes.totalItems)
            : allItemsRaw.length;
        const sourceHasMore = isHistoryPage
          ? Boolean(msgRes?.hasMore)
          : Boolean(msgRes?.hasMore || totalItems > allItemsRaw.length);
        const { sliced: slicedRaw, hasMore } = sliceMessagesPage(allItemsRaw, {
          limit,
          beforeIndex: beforeIndexNum,
          sourceHasMore,
        });
        const items = enrichRemoteMessagesWithAttachments(slicedRaw, {
          coord,
          targetThread: threadView,
          conversationId: threadView.conversationId || targetThread.conversationId || '',
          appDataDir,
        });
        const postEng = getThreadEngineType(threadView);
        const liveState = buildWorkerThreadLiveState(threadView);
        const status = resolveRemoteThreadStatus(threadView);
        const postPending = isHistoryPage
          ? []
          : Array.isArray(threadView.pendingUserMessages)
            ? threadView.pendingUserMessages
            : prePending;
        let postFileStats = preFileStats;
        const resolvedCanceledAt =
          threadView.canceledAt !== undefined
            ? String(threadView.canceledAt || '')
            : String(targetThread.canceledAt || '');
        if (postEng === 'antigravity') {
          const resolvedBgKilledAt =
            threadView.bgTasksKilledAt !== undefined
              ? String(threadView.bgTasksKilledAt || '')
              : String(targetThread.bgTasksKilledAt || '');
          if (
            resolvedBgKilledAt !== (preFileStats.bgTasksKilledAt || '') ||
            resolvedCanceledAt !== (preFileStats.canceledAt || '')
          ) {
            postFileStats = {
              ...preFileStats,
              bgTasksKilledAt: resolvedBgKilledAt,
              canceledAt: resolvedCanceledAt,
            };
          }
        } else {
          const resolvedTurnSeq = String(
            Math.max(0, Number(threadView[postEng]?.turnSeq ?? targetThread[postEng]?.turnSeq) || 0),
          );
          const resolvedExitedAt =
            threadView[postEng]?.exitedAt !== undefined
              ? String(threadView[postEng]?.exitedAt || '')
              : String(targetThread[postEng]?.exitedAt || '');
          const resolvedAbnormalExit =
            threadView[postEng]?.abnormalExit !== undefined
              ? (threadView[postEng]?.abnormalExit ? '1' : '0')
              : (targetThread[postEng]?.abnormalExit ? '1' : '0');
          if (
            resolvedTurnSeq !== (preFileStats.turnSeq || '0') ||
            resolvedExitedAt !== (preFileStats.exitedAt || '') ||
            resolvedAbnormalExit !== (preFileStats.abnormalExit || '0') ||
            resolvedCanceledAt !== (preFileStats.canceledAt || '')
          ) {
            postFileStats = {
              ...preFileStats,
              turnSeq: resolvedTurnSeq,
              exitedAt: resolvedExitedAt,
              abnormalExit: resolvedAbnormalExit,
              canceledAt: resolvedCanceledAt,
            };
          }
        }
        const finalStamp = computeMessagesStamp({
          targetKind: 'thread',
          targetId: targetThread.threadId,
          fileStats: postFileStats,
          pendingList: postPending,
          limit,
          beforeIndex,
          compactMessages,
        });

        return {
          statusCode: 200,
          body: {
            ok: true,
            unchanged: false,
            stamp: finalStamp,
            hostName,
            lsOnline,
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            projectName: getCoordDisplayName(coord),
            threadId: threadView.threadId || targetThread.threadId,
            localId: threadView.localId || getThreadDisplayId(threadView) || '',
            conversationId: threadView.conversationId || targetThread.conversationId || '',
            title: threadView.title || threadView.displayTitle || threadView.localId || targetThread.threadId,
            engine: postEng,
            status,
            runState: liveState.runState,
            bucket: threadView.bucket || '',
            archived: Boolean(threadView.archived),
            waitingForUserLocked: liveState.waitingForUserLocked,
            liveState,
            activeActivity: String(threadView.activeTool || ''),
            totalItems,
            hasMore,
            ...(compactMessages ? { messages: items } : { items, messages: items }),
          },
        };
      } catch (err) {
        return makeErrorPayload(
          inferErrStatus(err, 500),
          err?.code || 'thread_messages_failed',
          err?.message || 'Failed to load thread messages.',
        );
      }
    }

    // 20. POST /_r/api/v1/thread/send (control only; supports 12MB attachments & optional 60s idempotency)
    if (pathname === '/_r/api/v1/thread/send') {
      if (normMethod !== 'POST') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' });
      }
      if (!isControl) {
        return makeErrorPayload(403, 'forbidden_readonly', 'Read-only device cannot message worker threads.');
      }

      const forbiddenThreadKeys = findForbiddenCoordSendKeys(body, FORBIDDEN_THREAD_SEND_EXTRA_KEYS);
      if (forbiddenThreadKeys.length > 0) {
        return makeErrorPayload(
          403,
          'FORBIDDEN_THREAD_OVERRIDE',
          `Forbidden thread send field(s): ${forbiddenThreadKeys.join(', ')}. customAgentSpec, permissionMode, sandboxMode, and mid-run model switching are prohibited.`,
        );
      }

      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, body);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      const coord = scoped.coordinator;

      const targetRes = resolveTargetThreadForRemote(
        db,
        coord,
        { threadId: body.threadId || '', conversationId: body.conversationId || '' },
        { allowCoordinatorReadonly: false },
      );
      if (!targetRes.ok) {
        return targetRes;
      }
      const targetThread = targetRes.thread;
      if (isTaskDossierRefreshThread(targetThread)) {
        return makeErrorPayload(
          403,
          'internal_thread_forbidden',
          'Internal background task dossier refresh sessions cannot receive follow-up messages.',
        );
      }

      const rawClientReqId = body.clientRequestId;
      let clientRequestId = '';
      if (rawClientReqId !== undefined && rawClientReqId !== null && rawClientReqId !== '') {
        if (typeof rawClientReqId !== 'string') {
          return makeErrorPayload(400, 'INVALID_CLIENT_REQUEST_ID', 'clientRequestId must be a string.');
        }
        clientRequestId = rawClientReqId.trim();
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
      }

      if (body.text !== undefined && body.text !== null && typeof body.text !== 'string') {
        return makeErrorPayload(400, 'invalid_request', '`text` must be a string.');
      }
      if (body.message !== undefined && body.message !== null && typeof body.message !== 'string') {
        return makeErrorPayload(400, 'invalid_request', '`message` must be a string.');
      }
      const text =
        typeof body.text === 'string'
          ? body.text.trim()
          : typeof body.message === 'string'
            ? body.message.trim()
            : '';
      if (text.length > COORD_MESSAGE_MAX_CHARS) {
        return makeErrorPayload(400, 'message_too_large', `Message exceeds ${COORD_MESSAGE_MAX_CHARS} characters.`);
      }

      const attWorkspaceRoot = targetThread.worktreePath || coord.workspacePath || coord.repoRoot || '';
      const attRes = normalizeAndValidateRemoteAttachments(body.attachments, {
        workspaceRoot: attWorkspaceRoot,
      });
      if (!attRes.ok) {
        return attRes;
      }
      if (!text && !attRes.hasAttachments) {
        return makeErrorPayload(400, 'invalid_request', '`text`/`message` or `attachments` is required.');
      }

      const threadEngine = getThreadEngineType(targetThread);
      if (threadEngine === 'antigravity') {
        const online = await checkLsOnline({ force: true });
        if (!online) {
          return makeErrorPayload(
            503,
            'LS_OFFLINE',
            'Antigravity Language Server is offline; cannot send message to Antigravity thread.',
            { engine: 'antigravity' },
          );
        }
      }

      const textAttBlock = formatInlineTextAttachmentsBlock(attRes.textAttachments);
      const deliveredText = textAttBlock
        ? (text ? `${text}\n\n${textAttBlock}` : textAttBlock)
        : text;

      const lockKey = clientRequestId ? `${targetThread.threadId}:${clientRequestId}` : '';
      const claimToken = clientRequestId ? randomUUID() : '';
      const msgSig = clientRequestId
        ? createHash('sha256')
            .update(
              attRes.hasAttachments
                ? `${targetThread.threadId}\0${text}\0att:${JSON.stringify(attRes.digestItems)}`
                : `${targetThread.threadId}\0${text}`,
              'utf8',
            )
            .digest('hex')
            .slice(0, 24)
        : '';

      if (clientRequestId) {
        const lockRes = acquireLockFn(db, {
          lockKind: THREAD_SEND_LOCK_KIND,
          lockKey,
          ownerPid: process.pid,
          claimToken,
          meta: {
            threadId: targetThread.threadId,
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
              'clientRequestId is already in flight with a different thread message payload.',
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
          try {
            releaseLockFn(db, {
              lockKind: THREAD_SEND_LOCK_KIND,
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
              'clientRequestId was already used with a different thread message payload.',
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
              scopeKey: coord.key,
              coordinatorId: coord.conversationId || '',
              threadId: targetThread.threadId,
              localId: targetThread.localId || getThreadDisplayId(targetThread) || '',
              conversationId: targetThread.conversationId || '',
              engine: threadEngine,
              sentAt: new Date(lockRes.prevCooldown.sentAtMs || Date.now()).toISOString(),
            },
          };
        }
      }

      let delivered = false;
      try {
        const sendRes = await sendThreadMessageFn({
          threadId: targetThread.threadId,
          message: deliveredText,
          attachments: attRes.rawForThreadSend,
          workspacePath: coord.workspacePath || coord.repoRoot || '',
          workspaceKey: coord.key,
          coordinatorId: coord.conversationId || '',
          projectId: coord.projectId || '',
          requireScope: true,
        });
        delivered = true;
        if (clientRequestId) {
          try {
            transitionCooldownFn(db, {
              lockKind: THREAD_SEND_LOCK_KIND,
              lockKey,
              claimToken,
              sig: msgSig,
              cooldownMs: COORD_SEND_IDEMPOTENCY_TTL_MS,
              meta: {
                threadId: targetThread.threadId,
                deviceId: auth.device.id,
                clientRequestId,
              },
            });
          } catch {
            // Best-effort cooldown
          }
        }
        const outThread = sendRes?.thread || targetThread;
        return {
          statusCode: 200,
          body: {
            ok: true,
            sent: true,
            deduplicated: false,
            ...(clientRequestId ? { clientRequestId } : {}),
            scopeKey: coord.key,
            coordinatorId: coord.conversationId || '',
            threadId: outThread.threadId || targetThread.threadId,
            localId: outThread.localId || getThreadDisplayId(outThread) || '',
            conversationId: outThread.conversationId || targetThread.conversationId || '',
            engine: threadEngine,
            ...(sendRes?.thread ? { thread: sendRes.thread } : {}),
            sentAt: new Date().toISOString(),
          },
        };
      } catch (err) {
        return makeErrorPayload(
          inferErrStatus(err, 400),
          err?.code || 'thread_send_failed',
          err?.message || 'Failed to send message to thread.',
        );
      } finally {
        if (clientRequestId && !delivered) {
          try {
            releaseLockFn(db, {
              lockKind: THREAD_SEND_LOCK_KIND,
              lockKey,
              claimToken,
            });
          } catch {
            // Ignore lock release failure
          }
        }
      }
    }

    // 21. GET /_r/api/v1/files/list (readonly & control)
    if (pathname === '/_r/api/v1/files/list') {
      if (normMethod !== 'GET') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET' });
      }
      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, query);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      return listAuthorizedScopeFiles({
        db,
        coord: scoped.coordinator,
        query,
        options: {
          appDataDir: getAppDataDirFn(),
          ...(configuredStateDir ? { stateDir: configuredStateDir } : {}),
        },
      });
    }

    // 22. GET / HEAD /_r/api/v1/files/stream (readonly & control; Range 206 + sandbox CSP)
    if (pathname === '/_r/api/v1/files/stream') {
      if (normMethod !== 'GET' && normMethod !== 'HEAD') {
        return makeErrorPayload(405, 'method_not_allowed', 'Method not allowed.', { allow: 'GET, HEAD' });
      }
      const db = getDb();
      const scoped = resolveRegisteredCoordinatorScope(db, query);
      if (!scoped.ok) {
        return makeErrorPayload(scoped.statusCode, scoped.code, scoped.error);
      }
      return prepareAuthorizedFileStream({
        db,
        coord: scoped.coordinator,
        method: normMethod,
        query,
        headers,
        options: {
          appDataDir: getAppDataDirFn(),
          ...(configuredStateDir ? { stateDir: configuredStateDir } : {}),
        },
      });
    }

    // 23. POST /_r/api/v1/diagnostics/client-logs (readonly & control; available even when LS is offline; zero apt.db/scope access)
    if (pathname === '/_r/api/v1/diagnostics/client-logs') {
      if (normMethod !== 'POST') {
        return {
          statusCode: 405,
          headers: { Allow: 'POST' },
          body: {
            ok: false,
            statusCode: 405,
            code: 'method_not_allowed',
            errorCode: 'method_not_allowed',
            error: 'Method not allowed on /_r/api/v1/diagnostics/client-logs.',
          },
        };
      }
      return saveClientDiagnosticsReportFn({
        rawPayload: body,
        auth,
        headers,
        requestId,
        hostName,
        apiRevision,
        stateDir: configuredStateDir,
        ...(diagnosticsNowFn ? { nowFn: diagnosticsNowFn } : {}),
        ...diagnosticsOptions,
      });
    }

    return makeErrorPayload(404, 'not_found', `Unknown remote API v1 route: ${pathname}`);
  }

  return {
    handleRequest,
    checkLsOnline,
  };
}
