import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNodeSqliteRuntime,
  checkpointStoreDb,
  closeStoreDb,
  configureStoreDbRuntime,
  openStoreDb,
} from '../../lib/db.mjs';
import { inspectPluginInstallGuard } from '../../lib/install-guard.mjs';
import {
  getAppDataDir,
  getCascadeModelCatalog,
  getConversation,
  getStateDir,
  resolveLsEndpoint,
  THREAD_ATTACHMENT_MAX_COUNT,
  validateMessageSegmentsInput,
} from '../../lib/ls-client.mjs';
import {
  dismissMigrationNotice,
  getLastMigrationError,
  getMigrationNoticeState,
} from '../../lib/migration.mjs';
import {
  applyPluginUpdate,
  checkPluginUpdate,
  getPluginUpdateJobStatus,
  getPluginUpdateStatus,
  hotReloadAptMcp,
  maybeTriggerStartupRecovery,
  runStartupAutoHotReloadIfNeeded,
  setPluginUpdateDismissed,
  triggerControlledSidecarRestart,
} from '../../lib/updater.mjs';
import { normalizePluginRootPath, serveSidecarControl } from '../../lib/runtime-control.mjs';
import { createDriftMonitor, evaluatePluginDriftState } from '../../lib/version-drift.mjs';
import {
  createWatchdogScheduler,
  getWatchdogStatus,
  snoozeWatchdogThread,
  triggerWatchdogPatrol,
} from '../../lib/watchdog.mjs';
import { CLAUDE_WORKTREE_PERMISSION_MODES } from '../../lib/engines/index.mjs';
import {
  archiveExternalCodexSessionsAsync,
  archiveExternalSessionsAsync,
  archiveThread,
  assertNotRetiredCoordinator,
  assertValidConversationIdFormat,
  buildCachedStateSnapshot,
  cancelThread,
  CLAUDE_DOCS_URL,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  cleanupThreadWorktree,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
  createAndRebindCoordinator,
  deletePromptForScope,
  deleteSkillForScope,
  dispatchThread,
  executeDecisionAction,
  executeMirrorPullbackAction,
  executeTaskAction,
  executeTaskDossierAction,
  executeTaskTodosAction,
  finalizeAuthorizedCoordinatorScope,
  getEffectiveSettings,
  getExternalCodexSessionDetailAsync,
  getExternalSessionDetailAsync,
  getMirrorPullbackDetail,
  getPromptsForScope,
  getSkillContentForScope,
  getSkillsForScope,
  importSkillForScope,
  getTaskDossierForScope,
  getTaskTodosForScope,
  computeScopeTodoSummaryFast,
  getThreadContextDetailForScope,
  getThreadMessages,
  hasActiveSyncThreadsInFlight,
  initCoordinator,
  installCodexFromScope,
  isPureUiPrefsSavePayload,
  listCoordinatorCandidates,
  listExternalCodexSessionsAsync,
  listExternalSessionsAsync,
  listScopedSlashCommands,
  listScopedWorkspaceFiles,
  listTasksForScope,
  loadSettings,
  saveSettings,
  markThreadRead,
  migrateProjectMemory,
  tidyProjectMemory,
  normalizeThreadType,
  normalizeUiPrefsConfig,
  defaultRemoteAccessConfig,
  normalizeRemoteAccessConfig,
  validateRemoteAccessPatchInput,
  parseAndValidateRawScopeInputs,
  previewClaudeSshReviewContextForScope,
  probeClaudeEnvironment,
  probeCodexEnvironment,
  readMemoryTopic,
  readProjectMemory,
  readTaskDossierDocForScope,
  readThreadMediaForScope,
  rebindCoordinator,
  refreshExistingProjectMemoryHygiene,
  requestBatchArchiveWorktreesToCoordinator,
  requestWorktreeMergeToCoordinator,
  resetClaudeProbeCache,
  resetCodexProbeCache,
  resolveAppLocale,
  resolveAppLocaleState,
  resolveClaudeProbeContextForScope,
  resolveProjectScope,
  resolveUiPrefsMetaState,
  resolveUiPrefsState,
  savePromptForScope,
  saveSettingsWithFastResponse,
  saveUiPrefsFast,
  sendThreadMessage,
  syncCompletionToCoordinator,
  syncThreads,
  togglePromptForScope,
  toggleSkillForScope,
  unarchiveExternalCodexSessionsAsync,
  unarchiveExternalSessionsAsync,
  unarchiveThread,
  updateProjectMemory,
  validatePromptIdsInput,
  validateSkillRefsInput,
} from '../../lib/store.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const HERE = dirname(THIS_FILE);
const DEFAULT_PLUGIN_ROOT = resolve(HERE, '..', '..');

function resolvePluginRoot() {
  const override = String(
    process.env.APT_PLUGIN_ROOT || process.env.PROJECT_THREADS_PLUGIN_ROOT || '',
  ).trim();
  return override ? resolve(override) : DEFAULT_PLUGIN_ROOT;
}

const SERVER_API_REVISION = 52;
const SERVER_CAPABILITIES = [
  'settings',
  'settings_save_fast',
  'update_status',
  'update_check',
  'update_apply',
  'hot_reload_mcp',
  'decisions',
  'decision_custom_reply',
  'rebind_coordinator',
  'create_and_rebind_coordinator',
  'coordinator_candidates',
  'review_model',
  'topic_memory',
  'legacy_topic_split',
  'memory_tidy',
  'watchdog_patrol',
  'unified_local_thread_id',
  'thread_cancel',
  'thread_unarchive',
  'slash_commands',
  'version_drift_details',
  'compact_state_payload',
  'batch_archive_worktrees',
  'codex_engine',
  'claude_engine',
  'claude_ssh_transport',
  'claude_ssh_remote_mirror',
  'claude_ssh_mirror_filters',
  'claude_ssh_mirror_content_scan_toggle',
  'claude_ssh_remote_mirror_write',
  'external_codex_sessions',
  'external_codex_archive',
  'external_sessions_hub',
  'dual_install_guard',
  'migration_transition_notice',
  'coordinator_tasks',
  'coordinator_task_archive_threads',
  'coordinator_task_dossier',
  'task_dossier_background_refresh',
  'thread_context_detail',
  'thread_message_quotes',
  'thread_attachments',
  'thread_worktree_merge_request',
  'task_dossier_todo_edit',
  'task_dossier_todo_advance',
  'task_dossier_todo_reorder',
  'task_dossier_review_approval',
  'ui_language_setting',
  'coordinator_task_labels',
  'model_fallback_settings',
  'ui_prefs_persistence',
  'task_todos_workbench',
  'remote_access_gateway',
  'remote_access_tailscale_serve',
  'remote_access_streaming_and_attachments',
  'remote_access_client_diagnostics',
  'update_dismiss_and_fallback',
  'detached_bundle_update',
  'controlled_sidecar_restart',
  'prompt_mounts',
  'prompt_mounts_model_filter',
  'skills_panel',
  'skills_manage',
];

export { SERVER_API_REVISION, SERVER_CAPABILITIES };

export class DefaultSidecarResponse {
  constructor(body = '', init = {}) {
    this.body = body;
    this.init = init && typeof init === 'object' ? { ...init } : {};
    this.status = Number(this.init.status) || 200;
    this.contentType = String(
      this.init.contentType ||
        this.init.headers?.['Content-Type'] ||
        this.init.headers?.['content-type'] ||
        '',
    );
    this.headers =
      this.init.headers && typeof this.init.headers === 'object' ? { ...this.init.headers } : {};
  }
}

export function assertValidRouteSideEffect(sideEffect, routeLabel = 'route') {
  if (sideEffect !== 'read' && sideEffect !== 'write') {
    throw new TypeError(
      `Invalid sideEffect for ${routeLabel}: expected 'read' or 'write', got ${JSON.stringify(sideEffect)}.`,
    );
  }
  return sideEffect;
}

const EXPLICIT_API_ROUTE_META = Object.freeze({
  'GET /api/state': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false, readRequiresSnapshot: true }),
  'GET /api/thread_messages': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/thread_context_detail': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/workspace_files': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/thread_media': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/thread_merge_request': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/create_and_rebind_coordinator': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/thread_unarchive': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/mirror_pullback_detail': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/mirror_pullback_action': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/memory': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/memory_tidy': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/prompts': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/skills': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/skills/content': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/skills/toggle': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/skills/import': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/skills/delete': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/prompts/save': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/prompts/toggle': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/prompts/delete': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/claude_probe': Object.freeze({ sideEffect: 'write', dualRegistered: true, legacyGetAlias: false }),
  'GET /api/claude_probe': Object.freeze({ sideEffect: 'read', dualRegistered: true, legacyGetAlias: false }),
  'GET /api/claude_probe_get': Object.freeze({ sideEffect: 'read', dualRegistered: true, legacyGetAlias: true }),
  'POST /api/claude_ssh_preview': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/codex_install': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/external_codex_sessions': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/external_codex_session_detail': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/external_codex_archive': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/external_codex_unarchive': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/external_sessions': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/external_session_detail': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/external_session_archive': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/external_session_unarchive': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/tasks': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/task_action': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/task_dossier': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/task_dossier_doc': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/task_dossier_action': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/task_todos': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/task_todos_action': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/hot_reload': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/update_dismiss': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/update_job_status': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/update_restart': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /_sidecar/get-conversation-metadata': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/remote_access_status': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/remote_access_save': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/remote_access_pair': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/remote_access_devices': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
  'POST /api/remote_access_revoke': Object.freeze({ sideEffect: 'write', dualRegistered: false, legacyGetAlias: false }),
  'GET /api/remote_access_tailscale_probe': Object.freeze({ sideEffect: 'read', dualRegistered: false, legacyGetAlias: false }),
});

const EVENT_LOOP_LAG_CHECK_MS = 1000;
const EVENT_LOOP_LAG_WARN_MS = 500;
const WAL_PASSIVE_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;
const INSTALL_GUARD_THROTTLE_MS = 5000;
const STATE_SYNC_BUDGET_MS = 7000;
const STATE_INFLIGHT_STALE_MS = 30_000;
const SLOW_STATE_LOG_THRESHOLD_MS = 5000;
const SCOPE_TODO_SUMMARY_CACHE_MAX = 64;
const sharedAppliedPluginUpdateRef = { value: null };

function resolveDriftThrottleMs() {
  const raw = String(
    process.env.APT_DRIFT_THROTTLE_MS ?? process.env.PROJECT_THREADS_DRIFT_THROTTLE_MS ?? '',
  ).trim();
  return raw !== '' && Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : 1500;
}

function resolvePendingReloadTtlMs() {
  const raw = String(process.env.APT_PENDING_RELOAD_TTL_MS ?? '').trim();
  if (raw !== '' && Number.isFinite(Number(raw))) {
    return Math.max(0, Number(raw));
  }
  return undefined;
}

function logSidecarStderr(message) {
  const ts = new Date().toISOString();
  process.stderr.write(`[${ts}] ${message}\n`);
}

function resolvePositiveMs(raw, fallback) {
  const val = Number(raw);
  return Number.isFinite(val) && val > 0 ? val : fallback;
}

function ensureStateTasksFields(snap, { archivedOnly = false } = {}) {
  if (!snap || typeof snap !== 'object' || archivedOnly || snap.error) return snap;
  return {
    ...snap,
    tasks: Array.isArray(snap.tasks) ? snap.tasks : [],
    tasksDigest:
      typeof snap.tasksDigest === 'string' && snap.tasksDigest ? snap.tasksDigest : '0:0:empty',
    archivedTasksCount: Number.isFinite(Number(snap.archivedTasksCount))
      ? Number(snap.archivedTasksCount)
      : 0,
    archivedTasksDigest:
      typeof snap.archivedTasksDigest === 'string' && snap.archivedTasksDigest
        ? snap.archivedTasksDigest
        : '0:empty',
    coordinatorLive:
      snap.coordinatorLive && typeof snap.coordinatorLive === 'object' ? snap.coordinatorLive : null,
  };
}

function escapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function setHtmlTagAttr(htmlStr, attrName, attrVal) {
  const safeVal = escapeHtmlAttr(attrVal);
  const attrRe = new RegExp(
    `(<html\\b[^>]*\\s${attrName}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s>]+)`,
    'i',
  );
  if (attrRe.test(htmlStr)) {
    return htmlStr.replace(attrRe, (_m, prefix) => `${prefix}"${safeVal}"`);
  }
  if (/<html\b/i.test(htmlStr)) {
    return htmlStr.replace(/<html\b/i, (m) => `${m} ${attrName}="${safeVal}"`);
  }
  return htmlStr;
}

function readStaticAsset(filename, fallback = '') {
  const target = join(HERE, filename);
  if (!existsSync(target)) return fallback;
  try {
    return readFileSync(target, 'utf8');
  } catch {
    return fallback;
  }
}

async function handleThreadSyncCoord(data = {}) {
  try {
    const res = await syncCompletionToCoordinator({
      threadId: data.threadId || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      force: true,
    });
    return { ...res, locale: resolveAppLocale() };
  } catch (err) {
    return { ok: false, error: err.message, locale: resolveAppLocale() };
  }
}

/**
 * Pure side-effect-free route factory for APT Sidecar & optional Remote Gateway.
 * Never spawns background timers, binds sockets, or attaches process exit hooks.
 */
export function registerThreadsRoutes(appLike, options = {}) {
  if (!appLike || typeof appLike.page !== 'function' || typeof appLike.api !== 'function') {
    throw new TypeError(
      'registerThreadsRoutes(appLike, options) requires appLike with page(path, handler) and api(path, handler, method).',
    );
  }

  const Response =
    typeof options?.ResponseCtor === 'function' ? options.ResponseCtor : DefaultSidecarResponse;
  const PLUGIN_ROOT = String(options?.pluginRoot || '').trim()
    ? resolve(String(options.pluginRoot).trim())
    : resolvePluginRoot();
  const disableLegacyGetWriteFallback = Boolean(options?.disableLegacyGetWriteFallback);
  const forceSnapshotOnlyState = Boolean(options?.forceSnapshotOnlyState);
  const onRouteRegistered =
    typeof options?.onRouteRegistered === 'function' ? options.onRouteRegistered : null;
  const deferHostMetadataOverride = Boolean(options?.deferHostMetadataOverride);
  const tailscaleDeps =
    options?.tailscaleRunner || options?.tailscaleDeps
      ? {
          ...(options?.tailscaleDeps && typeof options.tailscaleDeps === 'object'
            ? options.tailscaleDeps
            : {}),
          ...(typeof options?.tailscaleRunner === 'function'
            ? { runTailscale: options.tailscaleRunner }
            : {}),
        }
      : undefined;
  const watchdogScheduler =
    options?.watchdogScheduler && typeof options.watchdogScheduler.reconcile === 'function'
      ? options.watchdogScheduler
      : { reconcile() {} };
  const DRIFT_THROTTLE_MS = resolveDriftThrottleMs();
  const driftMonitor =
    options?.driftMonitor ||
    createDriftMonitor({
      pluginRoot: PLUGIN_ROOT,
      throttleMs: DRIFT_THROTTLE_MS,
    });
  const STARTED_VERSION = driftMonitor.startedVersion;
  const STARTED_AT = new Date().toISOString();
  const BOOT_TOKEN = randomUUID();
  const readStartedGitSha = () =>
    typeof options?.getStartedGitSha === 'function'
      ? String(options.getStartedGitSha() || '')
      : String(options?.startedGitSha || '');

  let installGuardCache = { checkedAt: 0, value: null };
  const appliedUpdateRef =
    options?.appliedUpdateRef && typeof options.appliedUpdateRef === 'object'
      ? options.appliedUpdateRef
      : sharedAppliedPluginUpdateRef;
  if (!('value' in appliedUpdateRef)) {
    appliedUpdateRef.value = null;
  }
  let cachedAggregateDrift = null;

  function getInstallGuardCached({ force = false } = {}) {
    const now = Date.now();
    if (!force && installGuardCache.value && now - installGuardCache.checkedAt < INSTALL_GUARD_THROTTLE_MS) {
      return installGuardCache.value;
    }
    try {
      const guard = inspectPluginInstallGuard({ pluginRoot: PLUGIN_ROOT });
      installGuardCache = { checkedAt: now, value: guard };
      return guard;
    } catch {
      return (
        installGuardCache.value || {
          status: 'clean',
          hasConflict: false,
          severity: 'none',
          installs: [],
          conflicts: [],
          fingerprint: '',
        }
      );
    }
  }

  function buildServerInfo(opts = {}) {
    const force = Boolean(opts?.force || opts?.forceDriftCheck);
    const forceInstallGuard = Boolean(opts?.force || opts?.forceInstallGuard || opts?.forceDriftCheck);
    const drift = driftMonitor.check({ force });
    const installGuard = getInstallGuardCached({ force: forceInstallGuard });
    const migrationError = getLastMigrationError(getAppDataDir());
    const applied = appliedUpdateRef.value ? { ...appliedUpdateRef.value } : null;

    let agg = null;
    if (
      !force &&
      DRIFT_THROTTLE_MS > 0 &&
      cachedAggregateDrift &&
      cachedAggregateDrift.checkedAt === drift.checkedAt &&
      cachedAggregateDrift.appliedRef === appliedUpdateRef.value
    ) {
      agg = cachedAggregateDrift.value;
    } else {
      const ttlOverride = resolvePendingReloadTtlMs();
      agg = evaluatePluginDriftState({
        pluginRoot: PLUGIN_ROOT,
        stateDir: getStateDir(),
        driftMonitor,
        sidecarDrift: drift,
        force,
        appliedUpdate: applied,
        ...(ttlOverride !== undefined ? { pendingReloadTtlMs: ttlOverride } : {}),
      });
      cachedAggregateDrift = {
        checkedAt: drift.checkedAt,
        appliedRef: appliedUpdateRef.value,
        value: agg,
      };
    }

    const diskFiles = [...(agg.changedFiles || drift.changedFiles || [])];
    return {
      startedVersion: agg.startedVersion || drift.startedVersion,
      sidecarStartedVersion: agg.sidecarStartedVersion || drift.startedVersion,
      diskVersion: agg.diskVersion || drift.diskVersion || applied?.currentVersion || drift.startedVersion,
      currentVersion: agg.currentVersion || agg.diskVersion || drift.diskVersion || drift.startedVersion,
      startedGitSha: readStartedGitSha(),
      startedAt: STARTED_AT,
      bootToken: BOOT_TOKEN,
      apiRevision: SERVER_API_REVISION,
      capabilities: SERVER_CAPABILITIES,
      versionDrifted: Boolean(agg.versionDrifted),
      driftSource: agg.driftSource || 'none',
      driftReason: agg.driftReason || '',
      changedFiles: diskFiles,
      driftedFiles: [...diskFiles],
      driftSummary: agg.driftSummary || '',
      diskFingerprint: agg.diskFingerprint || drift.diskFingerprint,
      mcpDrift: agg.mcpDrift || null,
      pendingReload: agg.pendingReload || null,
      appliedUpdate: applied,
      installGuard,
      migrationError,
    };
  }

  function buildStaticHeaders() {
    return {
      'Cache-Control': 'no-store',
      'X-PT-Server-Version': STARTED_VERSION || 'unknown',
      'X-PT-Api-Revision': String(SERVER_API_REVISION),
    };
  }

  function buildClientBootMetaPayload() {
    const localeState = resolveAppLocaleState();
    const uiPrefsMeta = resolveUiPrefsMetaState();
    return {
      startedVersion: STARTED_VERSION,
      startedGitSha: readStartedGitSha(),
      apiRevision: SERVER_API_REVISION,
      capabilities: SERVER_CAPABILITIES,
      bootToken: BOOT_TOKEN,
      locale: localeState.locale,
      uiLanguage: localeState.uiLanguage,
      detectedLocale: localeState.detectedLocale,
      uiPrefs: uiPrefsMeta.uiPrefs,
      uiPrefsPersisted: uiPrefsMeta.uiPrefsPersisted,
      uiPrefsPersistedKeys: uiPrefsMeta.uiPrefsPersistedKeys,
    };
  }

  function renderIndexHtml() {
    const rawHtml = readStaticAsset('index.html', '<!doctype html><title>APT</title>');
    const bootPayload = buildClientBootMetaPayload();
    const bootJson = JSON.stringify(bootPayload);
    const metaTag = `<meta name="pt-client-boot" content="${escapeHtmlAttr(bootJson)}">`;
    let html = rawHtml;
    const bootLocale = String(bootPayload.locale || 'en').trim() || 'en';
    const bootPrefs = bootPayload.uiPrefs || {};
    html = setHtmlTagAttr(html, 'lang', bootLocale);
    html = setHtmlTagAttr(html, 'data-status-tint', bootPrefs.statusTintMode || 'off');
    html = setHtmlTagAttr(html, 'data-layout-width', bootPrefs.layoutWidthMode || 'wide');
    html = setHtmlTagAttr(html, 'data-motion', bootPrefs.motionPreference || 'normal');
    if (/<script\s+id="pt-client-boot"\b/i.test(html)) {
      return html.replace(/<script\s+id="pt-client-boot"\b/i, (m) => `${metaTag}\n  ${m}`);
    }
    if (/<\/head>/i.test(html)) {
      return html.replace(/<\/head>/i, () => `  ${metaTag}\n</head>`);
    }
    if (/<head[^>]*>/i.test(html)) {
      return html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${metaTag}`);
    }
    return `${metaTag}\n${html}`;
  }

  const pages = [];
  const routes = [];
  const manifest = [];

  function recordManifestEntry({
    path,
    method,
    kind,
    sideEffect,
    dualRegistered,
    legacyGetAlias,
    readRequiresSnapshot = false,
    handler,
  }) {
    const manifestEntry = Object.freeze({
      path,
      method,
      kind,
      sideEffect,
      dualRegistered: Boolean(dualRegistered),
      legacyGetAlias: Boolean(legacyGetAlias),
      ...(readRequiresSnapshot ? { readRequiresSnapshot: true } : {}),
    });
    manifest.push(manifestEntry);
    if (kind === 'page') {
      pages.push({ ...manifestEntry, handler });
    } else {
      routes.push({ ...manifestEntry, handler });
    }
    if (onRouteRegistered) {
      onRouteRegistered(manifestEntry);
    }
    return manifestEntry;
  }

  function registerPageRoute(path, handler) {
    const cleanPath = String(path || '').trim();
    if (!cleanPath) {
      throw new TypeError('app.page requires a non-empty path.');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`app.page(${cleanPath}) requires a handler function.`);
    }
    appLike.page(cleanPath, handler);
    recordManifestEntry({
      path: cleanPath,
      method: 'GET',
      kind: 'page',
      sideEffect: 'read',
      dualRegistered: false,
      legacyGetAlias: false,
      handler,
    });
  }

  function registerApiRoute(path, handler, method = 'POST', metaOverride = null) {
    const cleanPath = String(path || '').trim();
    const normMethod = String(method || 'POST').trim().toUpperCase();
    if (!cleanPath) {
      throw new TypeError('app.api requires a non-empty path.');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`app.api(${normMethod} ${cleanPath}) requires a handler function.`);
    }
    const meta = metaOverride || EXPLICIT_API_ROUTE_META[`${normMethod} ${cleanPath}`];
    if (!meta || typeof meta !== 'object') {
      throw new TypeError(
        `Missing explicit sideEffect metadata for API route ${normMethod} ${cleanPath}.`,
      );
    }
    const sideEffect = assertValidRouteSideEffect(meta.sideEffect, `${normMethod} ${cleanPath}`);
    const dualRegistered = Boolean(meta.dualRegistered);
    const legacyGetAlias =
      meta.legacyGetAlias !== undefined ? Boolean(meta.legacyGetAlias) : cleanPath.endsWith('_get');
    const readRequiresSnapshot = Boolean(meta.readRequiresSnapshot);
    const shouldBlockLegacyGetWrite =
      disableLegacyGetWriteFallback &&
      sideEffect === 'write' &&
      (normMethod === 'GET' || legacyGetAlias);
    const finalHandler = shouldBlockLegacyGetWrite
      ? () => {
          const localeState = resolveAppLocaleState();
          const payload = {
            ok: false,
            statusCode: 405,
            errorCode: 'method_not_allowed',
            error: 'GET write fallback is disabled on this endpoint; use POST.',
            locale: localeState.locale,
            uiLanguage: localeState.uiLanguage,
            detectedLocale: localeState.detectedLocale,
            serverInfo: buildServerInfo(),
          };
          return new Response(JSON.stringify(payload), {
            status: 405,
            contentType: 'application/json; charset=utf-8',
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'no-store',
              Allow: 'POST',
            },
          });
        }
      : handler;
    appLike.api(cleanPath, finalHandler, normMethod);
    recordManifestEntry({
      path: cleanPath,
      method: normMethod,
      kind: 'api',
      sideEffect,
      dualRegistered,
      legacyGetAlias,
      readRequiresSnapshot,
      handler: finalHandler,
    });
  }

  const app = {
    page: registerPageRoute,
    api: (path, handler, method = 'POST') => registerApiRoute(path, handler, method),
  };

  function registerDualApi(basePath, handler, opts) {
    const cleanPath = String(basePath || '').trim();
    if (!cleanPath) {
      throw new TypeError('registerDualApi requires a non-empty basePath.');
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`registerDualApi(${cleanPath}) requires a handler function.`);
    }
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
      throw new TypeError(
        `registerDualApi(${cleanPath}) requires { sideEffect: 'read' | 'write' }.`,
      );
    }
    const sideEffect = assertValidRouteSideEffect(opts.sideEffect, cleanPath);
    registerApiRoute(cleanPath, (data) => handler(data, { method: 'POST' }), 'POST', {
      sideEffect,
      dualRegistered: true,
      legacyGetAlias: false,
    });
    registerApiRoute(cleanPath, (data) => handler(data, { method: 'GET' }), 'GET', {
      sideEffect,
      dualRegistered: true,
      legacyGetAlias: false,
    });
    registerApiRoute(`${cleanPath}_get`, (data) => handler(data, { method: 'GET' }), 'GET', {
      sideEffect,
      dualRegistered: true,
      legacyGetAlias: true,
    });
  }

app.page('/', () =>
  new Response(renderIndexHtml(), {
    contentType: 'text/html; charset=utf-8',
    headers: buildStaticHeaders(),
  }),
);

app.page('/theme.css', () =>
  new Response(readStaticAsset('theme.css', '/* loading */'), {
    contentType: 'text/css; charset=utf-8',
    headers: buildStaticHeaders(),
  }),
);

app.page('/app.js', () =>
  new Response(readStaticAsset('app.js', '// loading'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: buildStaticHeaders(),
  }),
);

const stateApiInFlight = new Map(); // scopeSig -> { promise, startedAt }
const stateBgSyncInFlight = new Map(); // scopeSig -> { promise, startedAt, settled }

function hasActiveBgStateSync() {
  const now = Date.now();
  const staleMs = resolvePositiveMs(
    process.env.APT_STATE_INFLIGHT_STALE_MS,
    STATE_INFLIGHT_STALE_MS,
  );
  for (const entry of stateBgSyncInFlight.values()) {
    if (entry && !entry.settled && now - entry.startedAt < staleMs) {
      return true;
    }
  }
  return false;
}

if (typeof options?.onSyncStateReady === 'function') {
  options.onSyncStateReady({
    hasActiveStateSync: () => stateApiInFlight.size > 0 || hasActiveBgStateSync(),
  });
}

const scopeTodoSummaryCache =
  options?.todoSummaryCache instanceof Map
    ? options.todoSummaryCache
    : new Map();

function cacheScopeTodoSummary(scopeKey, summary) {
  const cleanKey = String(scopeKey || '').trim().toLowerCase();
  if (!cleanKey || !summary || typeof summary !== 'object') return;
  if (scopeTodoSummaryCache.has(cleanKey)) {
    scopeTodoSummaryCache.delete(cleanKey);
  } else {
    while (scopeTodoSummaryCache.size >= SCOPE_TODO_SUMMARY_CACHE_MAX) {
      const oldest = scopeTodoSummaryCache.keys().next().value;
      if (oldest === undefined) break;
      scopeTodoSummaryCache.delete(oldest);
    }
  }
  scopeTodoSummaryCache.set(cleanKey, {
    todoOpenCount: Math.max(0, Number(summary.todoOpenCount) || 0),
    todoDocOpenCount: Math.max(0, Number(summary.todoDocOpenCount) || 0),
  });
}

function getCachedScopeTodoSummary(scopeKey) {
  const cleanKey = String(scopeKey || '').trim().toLowerCase();
  if (!cleanKey || !scopeTodoSummaryCache.has(cleanKey)) return null;
  const hit = scopeTodoSummaryCache.get(cleanKey);
  scopeTodoSummaryCache.delete(cleanKey);
  scopeTodoSummaryCache.set(cleanKey, hit);
  return { ...hit };
}

function buildCachedStateResponse({
  workspacePath,
  conversationId,
  coordinatorId,
  projectId,
  includeArchived,
  archivedOnly,
  compact,
  allWorkspaces,
  degradedReason = 'sync_timeout',
  snapshotOnly = false,
}) {
  const fallbackSnap = buildCachedStateSnapshot({
    workspacePath,
    conversationId,
    coordinatorId,
    projectId,
    includeArchived,
    archivedOnly,
    compact,
    allWorkspaces,
    degradedReason,
  });
  const cachedTodoSummary =
    !archivedOnly && fallbackSnap && !fallbackSnap.error && fallbackSnap.scopeKey
      ? getCachedScopeTodoSummary(fallbackSnap.scopeKey)
      : null;
  const migrationNotice = getMigrationNoticeState({
    appDataDir: getAppDataDir(),
    scopeKey: fallbackSnap?.scopeKey || '',
    coordinatorId: fallbackSnap?.coordinator?.conversationId || '',
  });
  const localeState = resolveAppLocaleState();
  const uiPrefsMeta = resolveUiPrefsMetaState();
  const basePayload = ensureStateTasksFields(fallbackSnap, { archivedOnly });
  if (snapshotOnly) {
    const {
      degraded: _omitDegraded,
      degradedReason: _omitDegradedReason,
      ...cleanSnapshot
    } = basePayload && typeof basePayload === 'object' ? basePayload : {};
    return {
      ...cleanSnapshot,
      ...(cachedTodoSummary || {}),
      locale: localeState.locale,
      uiLanguage: localeState.uiLanguage,
      detectedLocale: localeState.detectedLocale,
      uiPrefs: uiPrefsMeta.uiPrefs,
      uiPrefsPersisted: uiPrefsMeta.uiPrefsPersisted,
      uiPrefsPersistedKeys: uiPrefsMeta.uiPrefsPersistedKeys,
      snapshotOnly: true,
      migrationNotice,
      serverInfo: buildServerInfo(),
    };
  }
  return {
    ...basePayload,
    ...(cachedTodoSummary || {}),
    locale: localeState.locale,
    uiLanguage: localeState.uiLanguage,
    detectedLocale: localeState.detectedLocale,
    uiPrefs: uiPrefsMeta.uiPrefs,
    uiPrefsPersisted: uiPrefsMeta.uiPrefsPersisted,
    uiPrefsPersistedKeys: uiPrefsMeta.uiPrefsPersistedKeys,
    degraded: true,
    degradedReason,
    migrationNotice,
    serverInfo: buildServerInfo(),
  };
}

function buildDegradedStateResponse(params) {
  return buildCachedStateResponse({ ...params, snapshotOnly: false });
}

app.api(
  '/api/state',
  async (data = {}) => {
    const workspacePath = data.workspace || data.workspacePath || '';
    const conversationId = data.conversationId || '';
    const coordinatorId = data.coordinatorId || '';
    const projectId = data.projectId || '';
    const includeArchived =
      data.includeArchived === '1' || data.includeArchived === 'true' || data.includeArchived === true;
    const archivedOnly =
      data.archivedOnly === '1' || data.archivedOnly === 'true' || data.archivedOnly === true;
    const compact =
      data.compact === undefined || data.compact === ''
        ? true
        : data.compact === '1' || data.compact === 'true' || data.compact === true;
    const allWorkspaces =
      data.allWorkspaces === '1' || data.allWorkspaces === 'true' || data.allWorkspaces === true;
    const snapshotOnly = Boolean(forceSnapshotOnlyState) || parseBool(data.snapshotOnly, false);
    if (snapshotOnly) {
      return buildCachedStateResponse({
        workspacePath,
        conversationId,
        coordinatorId,
        projectId,
        includeArchived,
        archivedOnly,
        compact,
        allWorkspaces,
        snapshotOnly: true,
      });
    }
    resolveLsEndpoint();
    const scopeSig = JSON.stringify([
      String(workspacePath || '').trim().toLowerCase(),
      String(conversationId || '').trim(),
      String(coordinatorId || '').trim(),
      String(projectId || '').trim(),
      includeArchived,
      archivedOnly,
      compact,
      allWorkspaces,
    ]);
    const reqStartedAt = Date.now();
    const staleMs = resolvePositiveMs(
      process.env.APT_STATE_INFLIGHT_STALE_MS,
      STATE_INFLIGHT_STALE_MS,
    );
    const existing = stateApiInFlight.get(scopeSig);
    if (existing) {
      if (reqStartedAt - existing.startedAt < staleMs) {
        return existing.promise;
      }
      stateApiInFlight.delete(scopeSig);
    }

    const bgExisting = stateBgSyncInFlight.get(scopeSig);
    if (bgExisting) {
      if (!bgExisting.settled && reqStartedAt - bgExisting.startedAt < staleMs) {
        return buildDegradedStateResponse({
          workspacePath,
          conversationId,
          coordinatorId,
          projectId,
          includeArchived,
          archivedOnly,
          compact,
          allWorkspaces,
          degradedReason: 'sync_timeout',
        });
      }
      stateBgSyncInFlight.delete(scopeSig);
    }

    let entry = null;
    const flight = (async () => {
      const budgetMs = resolvePositiveMs(
        process.env.APT_STATE_SYNC_BUDGET_MS,
        STATE_SYNC_BUDGET_MS,
      );
      let timedOut = false;
      let budgetTimer = null;
      try {
        const syncPromise = syncThreads({
          workspacePath,
          conversationId,
          coordinatorId,
          projectId,
          includeArchived,
          archivedOnly,
          compact,
          allWorkspaces,
          backgroundSideEffects: true,
          inflightStaleMs: staleMs,
        });
        const bgEntry = { promise: syncPromise, startedAt: reqStartedAt, settled: false };
        stateBgSyncInFlight.set(scopeSig, bgEntry);
        syncPromise
          .catch((bgErr) => {
            if (timedOut) {
              logSidecarStderr(
                `[apt sidecar] ERROR: /api/state background sync rejected after ${Date.now() - reqStartedAt}ms timeout: ${bgErr?.stack || bgErr?.message || bgErr}`,
              );
            }
          })
          .finally(() => {
            bgEntry.settled = true;
            if (stateBgSyncInFlight.get(scopeSig) === bgEntry) {
              stateBgSyncInFlight.delete(scopeSig);
            }
          });
        const timeoutPromise = new Promise((resolveTimeout) => {
          budgetTimer = setTimeout(() => {
            timedOut = true;
            resolveTimeout({ __ptSyncBudgetTimedOut: true });
          }, budgetMs);
          budgetTimer.unref?.();
        });
        const raceResult = await Promise.race([syncPromise, timeoutPromise]);
        if (budgetTimer) {
          clearTimeout(budgetTimer);
          budgetTimer = null;
        }
        const elapsedMs = Date.now() - reqStartedAt;
        if (raceResult && raceResult.__ptSyncBudgetTimedOut) {
          logSidecarStderr(
            `[apt sidecar] WARNING: /api/state sync exceeded ${budgetMs}ms budget (${elapsedMs}ms); returning cached snapshot`,
          );
          return buildDegradedStateResponse({
            workspacePath,
            conversationId,
            coordinatorId,
            projectId,
            includeArchived,
            archivedOnly,
            compact,
            allWorkspaces,
            degradedReason: 'sync_timeout',
          });
        }
        if (elapsedMs > SLOW_STATE_LOG_THRESHOLD_MS) {
          logSidecarStderr(
            `[apt sidecar] WARNING: /api/state slow response (${elapsedMs}ms)`,
          );
        }
        const snap = raceResult;
        let todoSummaryFields = {};
        if (!archivedOnly && snap && !snap.error && snap.scopeKey) {
          try {
            const ts = computeScopeTodoSummaryFast({
              scopeKey: snap.scopeKey,
              baseDir: snap.workspacePath || workspacePath || '',
              tasks: snap.tasks || [],
              tasksDigest: snap.tasksDigest || '',
            });
            if (ts && typeof ts === 'object') {
              todoSummaryFields = ts;
              cacheScopeTodoSummary(snap.scopeKey, ts);
            }
          } catch {
            // Ignore optional fast todo summary failure
          }
        }
        const migrationNotice = getMigrationNoticeState({
          appDataDir: getAppDataDir(),
          scopeKey: snap?.scopeKey || '',
          coordinatorId: snap?.coordinator?.conversationId || '',
        });
        const localeState = resolveAppLocaleState();
        const uiPrefsMeta = resolveUiPrefsMetaState();
        return {
          ...ensureStateTasksFields(snap, { archivedOnly }),
          ...todoSummaryFields,
          locale: localeState.locale,
          uiLanguage: localeState.uiLanguage,
          detectedLocale: localeState.detectedLocale,
          uiPrefs: uiPrefsMeta.uiPrefs,
          uiPrefsPersisted: uiPrefsMeta.uiPrefsPersisted,
          uiPrefsPersistedKeys: uiPrefsMeta.uiPrefsPersistedKeys,
          migrationNotice,
          serverInfo: buildServerInfo(),
        };
      } catch (err) {
        if (budgetTimer) {
          clearTimeout(budgetTimer);
          budgetTimer = null;
        }
        const elapsedMs = Date.now() - reqStartedAt;
        logSidecarStderr(
          `[apt sidecar] ERROR: /api/state failed (${elapsedMs}ms): ${err?.stack || err?.message || err}`,
        );
        const localeState = resolveAppLocaleState();
        const uiPrefsMeta = resolveUiPrefsMetaState();
        return {
          error: 'sync_failed',
          message: err.message,
          locale: localeState.locale,
          uiLanguage: localeState.uiLanguage,
          detectedLocale: localeState.detectedLocale,
          uiPrefs: uiPrefsMeta.uiPrefs,
          uiPrefsPersisted: uiPrefsMeta.uiPrefsPersisted,
          uiPrefsPersistedKeys: uiPrefsMeta.uiPrefsPersistedKeys,
          serverInfo: buildServerInfo(),
        };
      }
    })().finally(() => {
      if (stateApiInFlight.get(scopeSig) === entry) {
        stateApiInFlight.delete(scopeSig);
      }
    });
    flight.catch(() => {});
    entry = { promise: flight, startedAt: reqStartedAt };
    stateApiInFlight.set(scopeSig, entry);
    return flight;
  },
  'GET',
);

app.api(
  '/api/thread_messages',
  async (data = {}) => {
    try {
      const res = await getThreadMessages({
        threadId: data.threadId || '',
        clientStamp: data.stamp || '',
        markRead: data.markRead === '1' || data.markRead === 'true' || data.markRead === true,
        workspacePath: data.workspacePath || data.workspace || '',
        workspaceKey: data.workspaceKey || '',
        coordinatorId: data.coordinatorId || '',
        conversationId: data.conversationId || '',
        projectId: data.projectId || '',
      });
      if (res && typeof res === 'object' && res.ok) {
        return {
          ...res,
          serverInfo: buildServerInfo(),
        };
      }
      return res;
    } catch (err) {
      return { ok: false, error: err.message, locale: resolveAppLocale() };
    }
  },
  'GET',
);

async function handleThreadContextDetail(data = {}) {
  try {
    const legacyExtSid = data.externalCodexSessionId ?? '';
    const genericExtSid = data.externalSessionId ?? '';
    const extEngine =
      data.externalEngine !== undefined && data.externalEngine !== ''
        ? data.externalEngine
        : legacyExtSid && !genericExtSid
          ? 'codex'
          : '';
    const res = await getThreadContextDetailForScope({
      threadId: data.threadId ?? '',
      externalCodexSessionId: legacyExtSid,
      externalSessionId: genericExtSid,
      externalEngine: extEngine,
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      forceRefresh: parseBool(data.refresh, false),
    });
    return {
      ...res,
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err?.message || 'Failed to load thread context detail.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/thread_context_detail', handleThreadContextDetail, 'GET');

async function handleWorkspaceFiles(data = {}) {
  try {
    const res = await listScopedWorkspaceFiles({
      threadId: data.threadId ?? '',
      q: data.q ?? '',
      limit: data.limit,
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      forceRefresh: parseBool(data.refresh, false),
    });
    return {
      ...res,
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err?.message || 'Failed to list workspace files.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/workspace_files', handleWorkspaceFiles, 'GET');

function buildMediaJsonErrorResponse(status, errorCode, error) {
  const payload = {
    ok: false,
    statusCode: status,
    errorCode: errorCode || 'media_error',
    error: error || 'Failed to load thread media.',
    locale: resolveAppLocale(),
    serverInfo: buildServerInfo(),
  };
  return new Response(JSON.stringify(payload), {
    status,
    contentType: 'application/json; charset=utf-8',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

async function handleThreadMedia(data = {}) {
  try {
    const res = await readThreadMediaForScope({
      threadId: data.threadId ?? '',
      name: data.name ?? '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    if (res?.ok && Buffer.isBuffer(res.buffer)) {
      return new Response(res.buffer, {
        status: 200,
        contentType: res.mimeType,
        headers: {
          'Content-Type': res.mimeType,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=300',
        },
      });
    }
    const status = inferTaskErrorStatusCode({ statusCode: res?.statusCode, message: res?.error });
    return buildMediaJsonErrorResponse(status, res?.errorCode || 'media_error', res?.error);
  } catch (err) {
    const status = inferTaskErrorStatusCode(err);
    return buildMediaJsonErrorResponse(status, inferTaskErrorCode(err), err?.message);
  }
}
app.api('/api/thread_media', handleThreadMedia, 'GET');

async function handleModels(data = {}) {
  try {
    const forceRefresh = parseBool(data.refresh, false);
    const catalog = await getCascadeModelCatalog({ forceRefresh });
    return {
      ok: catalog.ok,
      models: catalog.models,
      defaultModelId: catalog.defaultModel?.id || '',
      defaultModelEnum: catalog.defaultModel?.modelEnum || '',
      error: catalog.error || '',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      models: [],
      defaultModelId: '',
      defaultModelEnum: '',
      error: err.message,
      locale: resolveAppLocale(),
    };
  }
}
registerDualApi('/api/models', handleModels, { sideEffect: 'read' });

async function handleCommands(data = {}) {
  try {
    const res = await listScopedSlashCommands({
      threadId: data.threadId || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      forceRefresh: parseBool(data.refresh, false),
    });
    return {
      ...res,
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      skills: [],
      hostCommands: [],
      commands: [],
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/commands', handleCommands, { sideEffect: 'read' });

const THREAD_SEND_MAX_ATTACHMENTS_PAYLOAD_BYTES = 12 * 1024 * 1024;
const THREAD_SEND_MAX_SEGMENTS_PAYLOAD_BYTES = 2 * 1024 * 1024;

async function handleThreadSend(data = {}) {
  try {
    let parsedModelOrAlias = data.modelOrAlias || null;
    if (typeof parsedModelOrAlias === 'string') {
      try {
        parsedModelOrAlias = JSON.parse(parsedModelOrAlias);
      } catch {
        parsedModelOrAlias = null;
      }
    }
    let parsedQuotes = data.quotes;
    if (typeof parsedQuotes === 'string') {
      try {
        parsedQuotes = JSON.parse(parsedQuotes);
      } catch {
        parsedQuotes = [];
      }
    }
    let parsedSegments = data.segments;
    if (typeof parsedSegments === 'string') {
      if (Buffer.byteLength(parsedSegments, 'utf8') > THREAD_SEND_MAX_SEGMENTS_PAYLOAD_BYTES) {
        const err = new Error('Segments payload exceeds 2 MB limit.');
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
      try {
        parsedSegments = parsedSegments.trim() ? JSON.parse(parsedSegments) : [];
      } catch {
        const err = new Error('Invalid JSON in `segments`.');
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
    }
    validateMessageSegmentsInput(parsedSegments);
    if (Array.isArray(parsedSegments) && parsedSegments.length > 0) {
      let estimatedSegmentBytes = 0;
      for (const seg of parsedSegments) {
        const segText =
          typeof seg?.text === 'string'
            ? seg.text
            : typeof seg?.content === 'string'
              ? seg.content
              : '';
        const segLabel = typeof seg?.label === 'string' ? seg.label : '';
        estimatedSegmentBytes +=
          Buffer.byteLength(segText, 'utf8') + Buffer.byteLength(segLabel, 'utf8') + 64;
        if (estimatedSegmentBytes > THREAD_SEND_MAX_SEGMENTS_PAYLOAD_BYTES) {
          const err = new Error('Segments payload exceeds 2 MB limit.');
          err.code = 'invalid_request';
          err.statusCode = 400;
          throw err;
        }
      }
    }
    let parsedAttachments = data.attachments;
    if (typeof parsedAttachments === 'string') {
      if (Buffer.byteLength(parsedAttachments, 'utf8') > THREAD_SEND_MAX_ATTACHMENTS_PAYLOAD_BYTES) {
        const err = new Error('Attachments payload exceeds 12 MB limit.');
        err.code = 'attachment_limit_exceeded';
        err.statusCode = 400;
        throw err;
      }
      try {
        parsedAttachments = parsedAttachments.trim() ? JSON.parse(parsedAttachments) : [];
      } catch {
        const err = new Error('Invalid JSON in `attachments`.');
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
    }
    if (
      parsedAttachments !== undefined &&
      parsedAttachments !== null &&
      !Array.isArray(parsedAttachments)
    ) {
      const err = new Error('`attachments` must be an array.');
      err.code = 'invalid_request';
      err.statusCode = 400;
      throw err;
    }
    if (Array.isArray(parsedAttachments) && parsedAttachments.length > THREAD_ATTACHMENT_MAX_COUNT) {
      const err = new Error(
        `Too many attachments: maximum ${THREAD_ATTACHMENT_MAX_COUNT} per message.`,
      );
      err.code = 'attachment_limit_exceeded';
      err.statusCode = 400;
      throw err;
    }
    if (Array.isArray(parsedAttachments) && parsedAttachments.length > 0) {
      let estimatedBase64Bytes = 0;
      for (const item of parsedAttachments) {
        if (typeof item?.dataBase64 === 'string') {
          estimatedBase64Bytes += item.dataBase64.length;
          if (estimatedBase64Bytes > THREAD_SEND_MAX_ATTACHMENTS_PAYLOAD_BYTES) {
            const err = new Error('Attachments payload exceeds 12 MB limit.');
            err.code = 'attachment_limit_exceeded';
            err.statusCode = 400;
            throw err;
          }
        }
      }
    }
    const rawSendPermissionMode =
      data.permissionMode !== undefined && data.permissionMode !== null
        ? String(data.permissionMode).trim()
        : '';
    if (rawSendPermissionMode) {
      const err = new Error(
        'permissionMode override is not supported on follow-up thread_send requests.',
      );
      err.code = 'invalid_request';
      err.statusCode = 400;
      throw err;
    }
    const res = await sendThreadMessage({
      threadId: data.threadId || '',
      message: data.message ?? '',
      quotes: parsedQuotes,
      segments: parsedSegments,
      attachments: parsedAttachments,
      skillName: data.skillName || '',
      model: data.model || '',
      modelEnum: data.modelEnum || '',
      modelOrAlias: parsedModelOrAlias,
      modelDisplayName: data.modelDisplayName || '',
      reasoningEffort: data.reasoningEffort || data.effort || '',
      effort: data.effort || data.reasoningEffort || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      action: res?.action || 'send',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'send',
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: err?.code ? String(err.code) : inferTaskErrorCode(err),
      ...(Array.isArray(err?.findings) && err.findings.length > 0
        ? {
            secretHit: {
              rule: String(err.findings[0]?.rule || ''),
              path: String(err.findings[0]?.path || ''),
              line: Number(err.findings[0]?.line) || 0,
            },
            secretHits: err.findings.map((f) => ({
              rule: String(f?.rule || ''),
              path: String(f?.path || ''),
              line: Number(f?.line) || 0,
            })),
          }
        : {}),
      ...(err?.activeThreadId ? { activeThreadId: String(err.activeThreadId) } : {}),
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/thread_send', handleThreadSend, { sideEffect: 'write' });

async function handleThreadCancel(data = {}) {
  try {
    const hasKillBg =
      data.killBackgroundTasks !== undefined &&
      data.killBackgroundTasks !== null &&
      data.killBackgroundTasks !== '';
    const hasNotifyParent =
      data.notifyParent !== undefined &&
      data.notifyParent !== null &&
      data.notifyParent !== '';
    const res = await cancelThread({
      threadId: data.threadId || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      ...(hasKillBg ? { killBackgroundTasks: parseBool(data.killBackgroundTasks, true) } : {}),
      ...(hasNotifyParent ? { notifyParent: parseBool(data.notifyParent, false) } : {}),
    });
    return {
      ...res,
      action: res?.action || 'cancel',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'cancel',
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/thread_cancel', handleThreadCancel, { sideEffect: 'write' });

registerDualApi('/api/thread_sync_coord', handleThreadSyncCoord, { sideEffect: 'write' });

async function handleThreadMarkRead(data = {}) {
  try {
    return await markThreadRead({
      threadId: data.threadId || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
  } catch (err) {
    return { ok: false, error: err.message, locale: resolveAppLocale() };
  }
}
registerDualApi('/api/thread_mark_read', handleThreadMarkRead, { sideEffect: 'write' });

async function handleThreadMergeRequest(data = {}) {
  const safeData = data && typeof data === 'object' ? data : {};
  try {
    const res = await requestWorktreeMergeToCoordinator({
      threadId: safeData.threadId,
      workspacePath: safeData.workspacePath || safeData.workspace || '',
      workspaceKey: safeData.workspaceKey || '',
      scopeKey: safeData.scopeKey || '',
      projectId: safeData.projectId || '',
      coordinatorId: safeData.coordinatorId || '',
      conversationId: safeData.conversationId || '',
      targetBranch: safeData.targetBranch,
      mergeStrategy: safeData.mergeStrategy,
      note: safeData.note,
      locale: safeData.locale || '',
    });
    return {
      ...res,
      action: res?.action || 'thread_worktree_merge_request',
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    const statusCode = inferTaskErrorStatusCode(err);
    const errorCode = err?.code ? String(err.code) : inferTaskErrorCode(err);
    return {
      ok: false,
      action: 'thread_worktree_merge_request',
      statusCode: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
      errorCode: errorCode || 'merge_request_failed',
      error: err?.message || 'Failed to request worktree merge.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/thread_merge_request', handleThreadMergeRequest, 'POST');

async function handleInit(data = {}) {
  try {
    const coord = await initCoordinator({
      workspacePath: data.workspace || '',
      conversationId: data.conversationId || '',
      coordinatorId: data.coordinatorId || '',
      projectId: data.projectId || '',
      title: data.title || '',
    });
    watchdogScheduler.reconcile();
    return { ok: true, locale: resolveAppLocale(), coordinator: coord };
  } catch (err) {
    return { ok: false, error: err.message, locale: resolveAppLocale() };
  }
}
registerDualApi('/api/init', handleInit, { sideEffect: 'write' });

async function handleRebindCoordinator(data = {}) {
  try {
    const newCoordinatorId = assertValidConversationIdFormat(
      data.newCoordinatorId,
      'newCoordinatorId',
    );
    const res = await rebindCoordinator({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      projectId: data.projectId || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      newCoordinatorId,
      title: data.title || '',
      migrateActiveThreads: parseBool(data.migrateActiveThreads, true),
    });
    watchdogScheduler.reconcile();
    return {
      ...res,
      action: res?.action || 'rebind_coordinator',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'rebind_coordinator',
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/rebind_coordinator', handleRebindCoordinator, { sideEffect: 'write' });

async function handleCreateAndRebindCoordinator(data = {}) {
  try {
    const res = await createAndRebindCoordinator({
      workspacePath: data.workspacePath || data.workspace || '',
      scopeKey: data.scopeKey || '',
      workspaceKey: data.workspaceKey || '',
      projectId: data.projectId || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      title: data.title || '',
      migrateActiveThreads: parseBool(data.migrateActiveThreads, true),
    });
    watchdogScheduler.reconcile();
    return {
      ...res,
      action: res?.action || 'create_and_rebind_coordinator',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'create_and_rebind_coordinator',
      error: err.message,
      ...(err?.code ? { errorCode: err.code } : {}),
      ...(err?.code === 'in_progress' ? { deduplicated: true, inProgress: true } : {}),
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/create_and_rebind_coordinator', handleCreateAndRebindCoordinator, 'POST');

async function handleCoordinatorCandidates(data = {}) {
  try {
    const res = await listCoordinatorCandidates({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      projectId: data.projectId || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
    });
    return { ...res, locale: resolveAppLocale(), serverInfo: buildServerInfo() };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      candidates: [],
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/coordinator_candidates', handleCoordinatorCandidates, { sideEffect: 'read' });

async function handleDispatch(data = {}) {
  try {
    const hasExplicitCreateWt =
      data.createWorktree !== undefined && data.createWorktree !== null && data.createWorktree !== '';
    const explicitCreateWt = hasExplicitCreateWt ? parseBool(data.createWorktree, true) : undefined;
    const rawPermissionMode =
      data.permissionMode !== undefined && data.permissionMode !== null
        ? String(data.permissionMode).trim()
        : '';
    if (rawPermissionMode) {
      if (!CLAUDE_WORKTREE_PERMISSION_MODES.has(rawPermissionMode)) {
        const err = new Error(
          `Invalid Claude Code permissionMode "${rawPermissionMode}". Expected one of: ${Array.from(CLAUDE_WORKTREE_PERMISSION_MODES).join(', ')}.`,
        );
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
      const effectiveWtFlag = explicitCreateWt ?? true;
      const normalizedType = normalizeThreadType(data.threadType || '', effectiveWtFlag);
      if (!effectiveWtFlag || normalizedType !== 'worktree') {
        const err = new Error(
          'Claude Code permissionMode override is only permitted for Worktree threads.',
        );
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
      const rawEngineVal = String(data.engine || '').trim().toLowerCase();
      if (rawEngineVal && rawEngineVal !== 'claude') {
        const err = new Error(
          `permissionMode override is only supported for engine "claude" (got "${rawEngineVal}").`,
        );
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
    }
    let parsedReviewContext;
    if (
      data.reviewContext !== undefined &&
      data.reviewContext !== null &&
      data.reviewContext !== ''
    ) {
      if (typeof data.reviewContext === 'string') {
        const trimmedCtx = data.reviewContext.trim();
        if (trimmedCtx) {
          try {
            parsedReviewContext = JSON.parse(trimmedCtx);
          } catch {
            const err = new Error('Invalid JSON in `reviewContext`.');
            err.code = 'invalid_request';
            err.statusCode = 400;
            throw err;
          }
        }
      } else if (typeof data.reviewContext === 'object' && !Array.isArray(data.reviewContext)) {
        parsedReviewContext = data.reviewContext;
      } else {
        const err = new Error('Invalid `reviewContext`: expected an object or JSON string.');
        err.code = 'invalid_request';
        err.statusCode = 400;
        throw err;
      }
    }
    let parsedPromptIds;
    if (data.promptIds !== undefined && data.promptIds !== '') {
      let rawIds = data.promptIds;
      if (typeof rawIds === 'string') {
        const trimmedIds = rawIds.trim();
        if (trimmedIds.startsWith('[')) {
          try {
            rawIds = JSON.parse(trimmedIds);
          } catch {
            const err = new Error('Invalid JSON in `promptIds`.');
            err.code = 'invalid_request';
            err.statusCode = 400;
            throw err;
          }
        } else {
          const err = new Error('Invalid `promptIds`: expected an array of prompt ID strings.');
          err.code = 'invalid_request';
          err.statusCode = 400;
          throw err;
        }
      }
      parsedPromptIds = validatePromptIdsInput(rawIds, { fieldName: 'promptIds' });
    }
    const parseJsonStringArrayField = (rawVal, fieldName) => {
      if (rawVal === undefined || rawVal === '') return undefined;
      let val = rawVal;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed.startsWith('[')) {
          try {
            val = JSON.parse(trimmed);
          } catch {
            const err = new Error(`Invalid JSON in \`${fieldName}\`.`);
            err.code = 'invalid_request';
            err.statusCode = 400;
            throw err;
          }
        } else {
          const err = new Error(`Invalid \`${fieldName}\`: expected an array of strings.`);
          err.code = 'invalid_request';
          err.statusCode = 400;
          throw err;
        }
      }
      return validateSkillRefsInput(val, { fieldName });
    };
    const parsedSkillIds = parseJsonStringArrayField(data.skillIds, 'skillIds');
    const parsedSkillPaths = parseJsonStringArrayField(data.skillPaths, 'skillPaths');
    const thread = await dispatchThread({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || data.conversationId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      title: data.title || '',
      taskPrompt: data.taskPrompt || '',
      branch: data.branch || '',
      baseRef: data.baseRef || '',
      worktreePath: data.worktreePath || '',
      model: data.model || '',
      threadType: data.threadType || '',
      engine: data.engine || '',
      reasoningEffort: data.reasoningEffort || data.effort || '',
      effort: data.effort || data.reasoningEffort || '',
      permissionMode: rawPermissionMode,
      sandboxMode: data.sandboxMode || '',
      taskId: data.taskId || '',
      ...(data.fromSettingsDefault !== undefined
        ? { fromSettingsDefault: parseBool(data.fromSettingsDefault, false) }
        : {}),
      ...(data.allowFallback !== undefined && data.allowFallback !== ''
        ? { allowFallback: data.allowFallback }
        : {}),
      ...(parsedReviewContext !== undefined ? { reviewContext: parsedReviewContext } : {}),
      ...(parsedPromptIds !== undefined ? { promptIds: parsedPromptIds } : {}),
      ...(parsedSkillIds !== undefined ? { skillIds: parsedSkillIds } : {}),
      ...(parsedSkillPaths !== undefined ? { skillPaths: parsedSkillPaths } : {}),
      ...(hasExplicitCreateWt ? { createWorktree: explicitCreateWt } : {}),
    });
    return { ok: true, locale: resolveAppLocale(), thread, serverInfo: buildServerInfo() };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      ...(Array.isArray(err?.findings) && err.findings.length > 0
        ? {
            secretHit: {
              rule: String(err.findings[0]?.rule || ''),
              path: String(err.findings[0]?.path || ''),
              line: Number(err.findings[0]?.line) || 0,
            },
          }
        : {}),
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/dispatch', handleDispatch, { sideEffect: 'write' });

function parseBool(val, defaultVal = false) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return defaultVal;
}

async function handleArchive(data = {}) {
  try {
    const res = await archiveThread(data.threadId || '', {
      removeWorktree: parseBool(data.removeWorktree, true),
      forceWorktree: parseBool(data.forceWorktree, false),
      deleteBranch: parseBool(data.deleteBranch, true),
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return { ok: true, locale: resolveAppLocale(), ...res };
  } catch (err) {
    return { ok: false, error: err.message, locale: resolveAppLocale() };
  }
}
registerDualApi('/api/archive', handleArchive, { sideEffect: 'write' });

async function handleThreadUnarchive(data = {}) {
  const safeData = data && typeof data === 'object' ? data : {};
  try {
    const cleanThreadId = String(safeData.threadId || '').trim();
    if (!cleanThreadId) {
      return {
        ok: false,
        action: 'thread_unarchive',
        statusCode: 400,
        errorCode: 'invalid_request',
        error: '`threadId` is required.',
        locale: resolveAppLocale(),
        serverInfo: buildServerInfo(),
      };
    }
    const res = await unarchiveThread(
      cleanThreadId,
      {
        workspacePath: safeData.workspacePath || safeData.workspace || '',
        workspaceKey: safeData.workspaceKey || safeData.scopeKey || '',
        coordinatorId: safeData.coordinatorId || '',
        conversationId: safeData.conversationId || '',
        projectId: safeData.projectId || '',
        requireScope: true,
      },
      {
        source: 'manual',
        syncLs: true,
      },
    );
    return {
      ...res,
      ok: Boolean(res?.ok),
      action: res?.action || 'thread_unarchive',
      lsSynced: res?.lsSynced !== false,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'thread_unarchive',
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: err?.code ? String(err.code) : inferTaskErrorCode(err),
      error: err?.message || 'Failed to restore thread.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/thread_unarchive', handleThreadUnarchive, 'POST');

async function handleMirrorPullbackDetail(data = {}) {
  try {
    const scope = {
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      requireScope: true,
    };
    const threadRef = String(data.threadId || '').trim();
    const res = await getMirrorPullbackDetail(threadRef, scope);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: err?.code ? String(err.code) : inferTaskErrorCode(err),
      error: err?.message || 'Failed to load mirror pullback detail.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/mirror_pullback_detail', handleMirrorPullbackDetail, 'GET');

async function handleMirrorPullbackAction(data = {}) {
  try {
    const scope = {
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      requireScope: true,
    };
    const threadRef = String(data.threadId || '').trim();
    const raw = data && typeof data === 'object' ? data : {};
    const sanitizedPayload = {
      action: raw.action,
      ...(raw.patchId !== undefined ? { patchId: raw.patchId } : {}),
      ...(raw.files !== undefined ? { files: raw.files } : {}),
      ...(raw.expectedLocalCasSha256 !== undefined
        ? { expectedLocalCasSha256: raw.expectedLocalCasSha256 }
        : {}),
    };
    // Security boundary: never forward 4th internalOpts arg (`claudeDeps`, `fsHooks`, `allowBinary`, `budget`) from HTTP.
    const res = await executeMirrorPullbackAction(threadRef, sanitizedPayload, scope);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: String(data?.action || '').trim(),
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: err?.code ? String(err.code) : inferTaskErrorCode(err),
      error: err?.message || 'Failed to execute mirror pullback action.',
      ...(err?.path ? { path: String(err.path) } : {}),
      ...(err?.expectedLocalCasSha256 !== undefined
        ? { expectedLocalCasSha256: String(err.expectedLocalCasSha256) }
        : {}),
      ...(err?.actualLocalCasSha256 !== undefined
        ? { actualLocalCasSha256: String(err.actualLocalCasSha256) }
        : {}),
      ...(err?.conflictReason ? { conflictReason: String(err.conflictReason) } : {}),
      ...(Array.isArray(err?.conflicts) ? { conflicts: err.conflicts } : {}),
      ...(Array.isArray(err?.rejectedPaths) ? { rejectedPaths: err.rejectedPaths } : {}),
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/mirror_pullback_action', handleMirrorPullbackAction, 'POST');

async function handleCleanupWorktree(data = {}) {
  try {
    const res = await cleanupThreadWorktree(data.threadId || '', {
      forceWorktree: parseBool(data.forceWorktree, false),
      deleteBranch: parseBool(data.deleteBranch, true),
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return { locale: resolveAppLocale(), ...res };
  } catch (err) {
    return { ok: false, error: err.message, locale: resolveAppLocale() };
  }
}
registerDualApi('/api/cleanup_worktree', handleCleanupWorktree, { sideEffect: 'write' });

async function handleArchiveReadyWorktrees(data = {}) {
  try {
    const res = await requestBatchArchiveWorktreesToCoordinator({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      projectId: data.projectId || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      ...(data.threadIds !== undefined ? { threadIds: data.threadIds } : {}),
      locale: data.locale || '',
    });
    return {
      ...res,
      action: res?.action || 'coordinator_archive_worktrees',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'coordinator_archive_worktrees',
      count: 0,
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/archive_ready_worktrees', handleArchiveReadyWorktrees, { sideEffect: 'write' });

async function handleDecisionAction(data = {}) {
  try {
    const rawAction = String(data.action || '').trim();
    const rawDismissedBy = String(data.dismissedBy || '').trim();
    const inferredDismissedBy =
      rawDismissedBy ||
      (rawAction === 'dismiss' ? (data.optionId ? 'board_option' : 'board_dismiss_btn') : '');
    const res = await executeDecisionAction({
      decisionId: data.decisionId || '',
      optionId: data.optionId || '',
      action: rawAction,
      ...(inferredDismissedBy ? { dismissedBy: inferredDismissedBy } : {}),
      threadId: data.threadId || '',
      autoKind: data.autoKind || '',
      lastCommit: data.lastCommit || '',
      message: data.message || '',
      customMessage: data.customMessage ?? data.customReply ?? '',
      label: data.label || '',
      title: data.title || '',
      summary: data.summary || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      conversationId: data.conversationId || '',
      coordinatorId: data.coordinatorId || '',
      projectId: data.projectId || '',
    });
    return { ...res, locale: resolveAppLocale(), serverInfo: buildServerInfo() };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/decision_action', handleDecisionAction, { sideEffect: 'write' });

app.api(
  '/api/memory',
  async (data = {}) => {
    try {
      const scope = await resolveProjectScope({
        workspacePath: data.workspacePath || data.workspace || '',
        conversationId: data.conversationId || '',
        coordinatorId: data.coordinatorId || '',
        projectId: data.projectId || '',
      });
      const rawTopic = String(data.topic || '').trim();
      if (scope.scopeKey) {
        refreshExistingProjectMemoryHygiene(scope.baseDir, scope.scopeKey);
      }
      if (rawTopic) {
        if (!scope.scopeKey) {
          return {
            ok: false,
            error: 'No project scope resolved.',
            locale: resolveAppLocale(),
            serverInfo: buildServerInfo(),
          };
        }
        const topic = readMemoryTopic(scope.baseDir, scope.scopeKey, rawTopic);
        const mem = readProjectMemory(scope.baseDir, scope.scopeKey);
        return {
          ok: true,
          locale: resolveAppLocale(),
          scopeKey: scope.scopeKey,
          topic,
          topics: mem.topics,
          budget: mem.budget,
          budgetWarning: mem.budgetWarning,
          migration: mem.migration,
          serverInfo: buildServerInfo(),
        };
      }
      const mem = scope.scopeKey
        ? readProjectMemory(scope.baseDir, scope.scopeKey)
        : { path: '', content: '', topicsDir: '', topics: [], budget: null, budgetWarning: '', migration: null };
      return {
        ok: true,
        locale: resolveAppLocale(),
        scopeKey: scope.scopeKey,
        ...mem,
        serverInfo: buildServerInfo(),
      };
    } catch (err) {
      return {
        ok: false,
        error: err.message,
        locale: resolveAppLocale(),
        serverInfo: buildServerInfo(),
      };
    }
  },
  'GET',
);

async function handleSaveMemory(data = {}) {
  try {
    let keywords = data.keywords;
    if (typeof keywords === 'string') {
      const trimmed = keywords.trim();
      if (trimmed.startsWith('[')) {
        try {
          keywords = JSON.parse(trimmed);
        } catch {
          // Keep comma-separated string for normalizeKeywords
        }
      }
    }
    const res = await updateProjectMemory({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      conversationId: data.conversationId || '',
      coordinatorId: data.coordinatorId || '',
      projectId: data.projectId || '',
      content: data.content !== undefined ? String(data.content) : '',
      mode: data.mode || 'replace',
      section: data.section || 'Active Decisions & Constraints',
      topic: data.topic || '',
      title: data.title || '',
      summary: data.summary || '',
      keywords,
      createOnly: parseBool(data.createOnly, false),
    });
    return {
      ok: true,
      locale: resolveAppLocale(),
      ...res,
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      ...(err?.code ? { errorCode: err.code } : {}),
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/memory_save', handleSaveMemory, { sideEffect: 'write' });

async function handleMigrateMemory(data = {}) {
  const normAction = String(data.action || '').trim().toLowerCase();
  try {
    const res = await migrateProjectMemory({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      conversationId: data.conversationId || '',
      coordinatorId: data.coordinatorId || '',
      projectId: data.projectId || '',
      action: data.action || '',
      topicId: data.topicId || data.topic || '',
    });
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      ...(normAction ? { action: normAction } : {}),
      error: err.message,
      ...(err?.code ? { errorCode: err.code } : {}),
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/memory_migrate', handleMigrateMemory, { sideEffect: 'write' });

function inferMemoryTidyErrorStatusCode(err) {
  const explicit = Number(err?.statusCode);
  if (Number.isInteger(explicit) && explicit >= 400 && explicit < 600) {
    return explicit;
  }
  const code = String(err?.code || '').trim();
  if (code === 'invalid_scope' || code === 'invalid_topic_id' || code === 'invalid_request') {
    return 400;
  }
  if (
    code === 'SYMLINK_ESCAPE' ||
    code === 'forbidden_cross_project' ||
    code === 'coordinator_retired' ||
    code === 'worker_session_forbidden' ||
    code === 'scope_required'
  ) {
    return 403;
  }
  if (code === 'topic_not_found') {
    return 404;
  }
  if (
    code === 'coordinator_required' ||
    code === 'coordinator_changed' ||
    code === 'TIDY_IN_PROGRESS' ||
    code === 'TIDY_DUPLICATE_RECENT'
  ) {
    return 409;
  }
  if (code === 'TIDY_BUSY') {
    return 429;
  }
  if (code === 'delivery_timeout' || err?.isTimeout) {
    return 504;
  }
  const msg = String(err?.message || '');
  if (/Cross-project access denied|has been retired|Worker Thread conversation|Unable to resolve project scope/i.test(msg)) {
    return 403;
  }
  if (/No registered active Coordinator|Target coordinator changed|does not match the active Coordinator/i.test(msg)) {
    return 409;
  }
  return 500;
}

async function handleTidyMemory(data = {}) {
  try {
    const res = await tidyProjectMemory({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      conversationId: data.conversationId || '',
      coordinatorId: data.coordinatorId || '',
      projectId: data.projectId || '',
      scope: data.scope || '',
      topicId: data.topicId || data.topic || '',
      note: data.note ?? '',
    });
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    const statusCode = inferMemoryTidyErrorStatusCode(err);
    const errorCode =
      String(err?.code || '').trim() ||
      (statusCode === 409 && /No registered active Coordinator/i.test(String(err?.message || ''))
        ? 'coordinator_required'
        : statusCode === 409 && /changed|does not match/i.test(String(err?.message || ''))
          ? 'coordinator_changed'
          : statusCode === 504
            ? 'delivery_timeout'
            : 'memory_tidy_failed');
    return buildJsonStatusResponse(
      {
        ok: false,
        action: 'memory_tidy',
        statusCode,
        error: err?.message || 'Failed to queue memory tidy request.',
        errorCode,
        locale: resolveAppLocale(),
        serverInfo: buildServerInfo(),
      },
      statusCode,
    );
  }
}
app.api('/api/memory_tidy', handleTidyMemory, 'POST');

function inferPromptApiStatusCode(err) {
  const explicit = Number(err?.statusCode);
  if (Number.isInteger(explicit) && explicit >= 400 && explicit < 600) {
    return explicit;
  }
  const code = String(err?.code || '').trim();
  if (
    code === 'invalid_prompt_id' ||
    code === 'invalid_file_path' ||
    code === 'invalid_file_extension' ||
    code === 'prompt_too_large' ||
    code === 'invalid_request' ||
    code === 'invalid_scope'
  ) {
    return 400;
  }
  if (
    code === 'SYMLINK_ESCAPE' ||
    code === 'forbidden_cross_project' ||
    code === 'coordinator_retired' ||
    code === 'scope_required'
  ) {
    return 403;
  }
  return inferTaskErrorStatusCode(err);
}

function buildPromptApiErrorResponse(action, err) {
  const statusCode = inferPromptApiStatusCode(err);
  const errorCode = String(err?.code || '').trim() || inferTaskErrorCode(err);
  return buildJsonStatusResponse(
    {
      ok: false,
      action,
      statusCode,
      errorCode,
      error: err?.message || 'Prompt mount operation failed.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    },
    statusCode,
  );
}

async function handleGetPrompts(data = {}) {
  try {
    const res = await getPromptsForScope(data);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildPromptApiErrorResponse('prompts_list', err);
  }
}
app.api('/api/prompts', handleGetPrompts, 'GET');

async function handleSavePrompt(data = {}) {
  try {
    const res = await savePromptForScope(data);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildPromptApiErrorResponse('prompts_save', err);
  }
}
app.api('/api/prompts/save', handleSavePrompt, 'POST');

async function handleTogglePrompt(data = {}) {
  try {
    const res = await togglePromptForScope(data);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildPromptApiErrorResponse('prompts_toggle', err);
  }
}
app.api('/api/prompts/toggle', handleTogglePrompt, 'POST');

async function handleDeletePrompt(data = {}) {
  try {
    const res = await deletePromptForScope(data);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildPromptApiErrorResponse('prompts_delete', err);
  }
}
app.api('/api/prompts/delete', handleDeletePrompt, 'POST');

function buildSkillApiErrorResponse(action, err) {
  const explicitStatus = Number(err?.statusCode);
  const statusCode =
    Number.isInteger(explicitStatus) && explicitStatus >= 400 && explicitStatus <= 599
      ? explicitStatus
      : inferPromptApiStatusCode(err);
  const errorCode = String(err?.code || '').trim() || inferTaskErrorCode(err);
  return buildJsonStatusResponse(
    {
      ok: false,
      action,
      statusCode,
      errorCode,
      error: err?.message || 'Skill query failed.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    },
    statusCode,
  );
}

async function handleGetSkills(data = {}) {
  try {
    const res = await getSkillsForScope({
      ...data,
      forceRefresh: parseBool(data.refresh || data.forceRefresh, false),
    });
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildSkillApiErrorResponse('skills_list', err);
  }
}
app.api('/api/skills', handleGetSkills, 'GET');

async function handleGetSkillContent(data = {}) {
  try {
    const res = await getSkillContentForScope(data);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildSkillApiErrorResponse('skill_content', err);
  }
}
app.api('/api/skills/content', handleGetSkillContent, 'GET');

async function handleToggleSkill(data = {}) {
  try {
    const res = await toggleSkillForScope(data);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildSkillApiErrorResponse('skills_toggle', err);
  }
}
app.api('/api/skills/toggle', handleToggleSkill, 'POST');

async function handleImportSkill(data = {}) {
  try {
    const res = await importSkillForScope(data);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildSkillApiErrorResponse('skills_import', err);
  }
}
app.api('/api/skills/import', handleImportSkill, 'POST');

async function handleDeleteSkill(data = {}) {
  try {
    const res = await deleteSkillForScope(data);
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return buildSkillApiErrorResponse('skills_delete', err);
  }
}
app.api('/api/skills/delete', handleDeleteSkill, 'POST');

function buildSettingsScopeOpts(data = {}) {
  return {
    workspacePath: data.workspacePath || data.workspace || '',
    conversationId: data.conversationId || '',
    coordinatorId: data.coordinatorId || '',
    projectId: data.projectId || '',
  };
}

async function resolveSettingsScopeKey(data = {}) {
  const explicitKey = String(data.workspaceKey || '').trim();
  if (explicitKey) return explicitKey;
  const scope = await resolveProjectScope(buildSettingsScopeOpts(data));
  return scope.scopeKey || '';
}

function withSoftTimeout(promise, timeoutMs, fallback = null) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(fallback), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function buildClaudeProbePayload(probe, fallbackError = '', probeCtx = null) {
  const src = probe && typeof probe === 'object' ? probe : {};
  const effClaude = probeCtx?.effectiveClaude && typeof probeCtx.effectiveClaude === 'object' ? probeCtx.effectiveClaude : {};
  const effSsh = effClaude?.ssh && typeof effClaude.ssh === 'object' ? effClaude.ssh : {};
  const transport = String(src.transport || effClaude.transport || 'local').trim() || 'local';
  const isSsh = transport === 'ssh';
  const installCommands =
    src.installCommands && typeof src.installCommands === 'object'
      ? src.installCommands
      : CLAUDE_INSTALL_COMMANDS;
  const loginStatus =
    src.loginStatus && typeof src.loginStatus === 'object'
      ? src.loginStatus
      : { checked: false, loggedIn: false, authMode: '', statusText: '', error: '' };
  const gitBash =
    src.gitBash && typeof src.gitBash === 'object'
      ? src.gitBash
      : isSsh
        ? { required: false, available: true, path: '', source: 'ssh_not_required' }
        : { required: process.platform === 'win32', available: false, path: '', source: '' };
  const config =
    src.config && typeof src.config === 'object'
      ? src.config
      : { exists: false, model: '', effortLevel: '' };
  const sshExecutable =
    src.sshExecutable && typeof src.sshExecutable === 'object'
      ? {
          found: Boolean(src.sshExecutable.found),
          binaryPath: String(src.sshExecutable.binaryPath || ''),
          source: String(src.sshExecutable.source || ''),
        }
      : { found: false, binaryPath: '', source: '' };
  const remoteDir =
    src.remoteDir && typeof src.remoteDir === 'object'
      ? {
          path: String(src.remoteDir.path || probeCtx?.remoteWorkDir || effSsh.remoteCwd || ''),
          ok: Boolean(src.remoteDir.ok),
          writable: Boolean(src.remoteDir.writable),
        }
      : {
          path: String(probeCtx?.remoteWorkDir || effSsh.remoteCwd || ''),
          ok: false,
          writable: false,
        };
  const localeInfo =
    src.locale && typeof src.locale === 'object'
      ? { ok: Boolean(src.locale.ok), lang: String(src.locale.lang || '') }
      : { ok: false, lang: '' };
  const found = Boolean(src.installed ?? src.found);
  const checked = isSsh
    ? Boolean(src.probed || (!src.cacheOnly && (src.checkedAt || src.probeError || fallbackError)))
    : Boolean(src.checkedAt || found);
  const needsManualProbe = isSsh && !checked;
  return {
    found,
    installed: found,
    transport,
    sshMode: String(src.sshMode || effSsh.mode || 'stdin_review'),
    sshHost: String(src.host ?? effSsh.host ?? ''),
    sshPort: src.port !== undefined && src.port !== null ? src.port : effSsh.port ?? null,
    sshBinaryPath: String(sshExecutable.binaryPath || effSsh.sshBinaryPath || ''),
    sshExecutable,
    remoteBinaryPath: String(effSsh.remoteBinaryPath || (isSsh ? src.binaryPath : '') || ''),
    remoteCwd: String(effSsh.remoteCwd || ''),
    mirrorRoot: String(src.mirrorRoot || effSsh.mirrorRoot || ''),
    remoteWorkDir: String(remoteDir.path || ''),
    remoteWorkDirMapped: Boolean(probeCtx?.remoteWorkDirMapped),
    remoteDirOk: Boolean(remoteDir.ok),
    remoteDirWritable: Boolean(remoteDir.writable),
    remoteDir,
    ...(src.remoteGit && typeof src.remoteGit === 'object'
      ? { remoteGit: { ok: Boolean(src.remoteGit.ok) } }
      : {}),
    remoteLocale: String(localeInfo.lang || ''),
    remoteLocaleOk: Boolean(localeInfo.ok),
    locale: localeInfo,
    checked,
    needsManualProbe,
    cached: Boolean(src.cached),
    binaryPath: String(src.binaryPath || (isSsh ? effSsh.remoteBinaryPath || '' : '')),
    source: String(src.source || (isSsh ? 'ssh' : '')),
    resolvedType: String(src.resolvedType || (isSsh ? 'ssh' : '')),
    configuredPath: String(src.configuredPath || ''),
    version: String(src.version || ''),
    loginStatus,
    gitBash,
    config,
    models: Array.isArray(src.models) ? src.models : [],
    modelsSource: String(src.modelsSource || ''),
    installCommands,
    loginCommand: String(src.loginCommand || CLAUDE_LOGIN_COMMAND),
    docsUrl: String(src.docsUrl || CLAUDE_DOCS_URL),
    checkedAt: String(src.checkedAt || ''),
    probeError: String(src.probeError || fallbackError || ''),
  };
}

async function handleSettings(data = {}, { method = 'POST' } = {}) {
  try {
    const scopeOpts = buildSettingsScopeOpts(data);
    const scopeKey = await resolveSettingsScopeKey(data);
    const requestedForceRefresh = parseBool(data.forceRefresh ?? data.refresh, false);
    const readOnlyRemoteGet =
      (disableLegacyGetWriteFallback || forceSnapshotOnlyState) &&
      String(method || 'POST').toUpperCase() === 'GET';
    const forceRefresh = readOnlyRemoteGet ? false : requestedForceRefresh;
    const settings = loadSettings();
    const probeCtxRes = await resolveClaudeProbeContextForScope({
      ...pickProbeScopeFields(data),
      workspaceKey: data.workspaceKey || scopeKey || '',
    }).catch(() => null);
    const probeCtx = probeCtxRes?.ok ? probeCtxRes : null;
    const effClaude = probeCtx?.effectiveClaude || settings?.claude || {};
    const isSshTransport = effClaude.transport === 'ssh';
    if (forceRefresh && !isSshTransport) {
      resetClaudeProbeCache();
    }
    // Never spawn implicit SSH network calls on settings load: SSH uses unexpired cache only.
    // Under remote/readonly GET mode, ignore ?refresh=1 and force cacheOnly: true (zero local CLI probes).
    const claudeProbeOpts = {
      configuredPath: String(effClaude.binaryPath || '').trim(),
      transport: effClaude.transport || 'local',
      ssh: effClaude.ssh,
      remoteWorkDir: probeCtx?.remoteWorkDir || '',
      forceRefresh: isSshTransport || readOnlyRemoteGet ? false : forceRefresh,
      cacheOnly: isSshTransport || readOnlyRemoteGet,
    };
    const [effective, rawClaudeProbe] = await Promise.all([
      getEffectiveSettings({
        ...scopeOpts,
        workspaceKey: scopeKey,
        forceRefresh,
      }),
      withSoftTimeout(
        probeClaudeEnvironment({
          ...claudeProbeOpts,
          skipSystemPathLookup: true,
        }),
        1200,
        null,
      ),
    ]);
    const localeState = resolveAppLocaleState();
    const uiPrefsMeta = resolveUiPrefsMetaState();
    return {
      ok: true,
      locale: localeState.locale,
      uiLanguage: settings?.uiLanguage || localeState.uiLanguage || 'auto',
      detectedLocale: localeState.detectedLocale,
      uiPrefs: uiPrefsMeta.uiPrefs,
      uiPrefsPersisted: uiPrefsMeta.uiPrefsPersisted,
      uiPrefsPersistedKeys: uiPrefsMeta.uiPrefsPersistedKeys,
      settings,
      effective,
      claudeProbe: rawClaudeProbe
        ? buildClaudeProbePayload(rawClaudeProbe, '', {
            effectiveClaude: effective?.claude || effClaude,
            remoteWorkDir: probeCtx?.remoteWorkDir || '',
            remoteWorkDirMapped: probeCtx?.remoteWorkDirMapped || false,
          })
        : null,
      scopeKey: effective.scopeKey || scopeKey || '',
      projectName: effective.projectName || '',
      scopeLabel: effective.scopeLabel || '',
      coordinatorModelDisplayName: effective.coordinatorModelDisplayName || '',
      coordinatorModel: effective.coordinatorModel || '',
      serverInfo: buildServerInfo({ force: true }),
    };
  } catch (err) {
    const localeState = resolveAppLocaleState();
    return {
      ok: false,
      error: err.message,
      locale: localeState.locale,
      uiLanguage: localeState.uiLanguage,
      detectedLocale: localeState.detectedLocale,
      serverInfo: buildServerInfo({ force: true }),
    };
  }
}
registerDualApi('/api/settings', handleSettings, { sideEffect: 'read' });

async function handleMigrationNoticeDismiss(data = {}) {
  try {
    const rawInputs = parseAndValidateRawScopeInputs(data, 'migration notice dismiss');
    const reg = {
      __isDbScopeContext: true,
      __db: openStoreDb(),
      coordinators: {},
      threads: {},
      tasks: {},
    };
    assertNotRetiredCoordinator(reg, {
      coordinatorId: rawInputs.rawCoordId,
      conversationId: rawInputs.rawConvId,
    });

    const initialScope = await resolveProjectScope({
      workspacePath: rawInputs.rawWsPath,
      conversationId: rawInputs.rawConvId || rawInputs.rawCoordId,
      coordinatorId: rawInputs.rawCoordId,
      projectId: rawInputs.rawProjId,
      reg,
    });

    const auth = await finalizeAuthorizedCoordinatorScope({
      reg,
      scope: initialScope,
      ...rawInputs,
      actionLabel: 'migration notice dismiss',
    });

    const res = dismissMigrationNotice({
      appDataDir: getAppDataDir(),
      scopeKey: auth.scopeKey,
      coordinatorId: auth.registeredCoordId,
      dismissAll: false,
    });
    return {
      ...res,
      action: 'migration_notice_dismiss',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'migration_notice_dismiss',
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/migration_notice_dismiss', handleMigrationNoticeDismiss, { sideEffect: 'write' });

function pickProbeScopeFields(src = {}) {
  const out = {};
  if (src.workspaceKey) out.workspaceKey = src.workspaceKey;
  if (src.scopeKey && !src.workspaceKey) out.scopeKey = src.scopeKey;
  const wsPath = src.workspacePath || src.workspace || '';
  if (wsPath) out.workspacePath = wsPath;
  if (src.coordinatorId) out.coordinatorId = src.coordinatorId;
  if (src.conversationId) out.conversationId = src.conversationId;
  if (src.projectId) out.projectId = src.projectId;
  return out;
}

const FORBIDDEN_GET_SSH_SENSITIVE_FIELDS = [
  'secretScanExemptPaths',
  'mirrorContentSecretScanMode',
  'mirrorWriteMode',
];

function containsGetFieldToken(keyStr, lowerTarget) {
  const kLower = String(keyStr || '').trim().toLowerCase();
  if (!kLower || !lowerTarget) return false;
  return (
    kLower === lowerTarget ||
    kLower.startsWith(`${lowerTarget}.`) ||
    kLower.startsWith(`${lowerTarget}[`) ||
    kLower.includes(`[${lowerTarget}]`) ||
    kLower.endsWith(`.${lowerTarget}`) ||
    kLower.includes(`.${lowerTarget}.`) ||
    kLower.includes(`.${lowerTarget}[`)
  );
}

function hasForbiddenGetSshFieldInput(data = {}, fieldName) {
  if (!data || typeof data !== 'object') return false;
  const lowerTarget = String(fieldName || '').trim().toLowerCase();
  if (!lowerTarget) return false;
  if (fieldName in data && data[fieldName] !== undefined) {
    return true;
  }
  for (const [key, val] of Object.entries(data)) {
    if (val !== undefined && containsGetFieldToken(key, lowerTarget)) {
      return true;
    }
  }
  const inspectLayer = (rawVal, depth = 0) => {
    if (depth > 8 || rawVal === undefined || rawVal === null) return false;
    let obj = rawVal;
    if (typeof obj === 'string') {
      if (obj.toLowerCase().includes(lowerTarget)) return true;
      try {
        obj = JSON.parse(obj);
      } catch {
        return false;
      }
    }
    if (Array.isArray(obj)) {
      return obj.some((item) => inspectLayer(item, depth + 1));
    }
    if (!obj || typeof obj !== 'object') return false;
    for (const [k, v] of Object.entries(obj)) {
      if (k.toLowerCase() === lowerTarget && v !== undefined) {
        return true;
      }
      if (v !== undefined && typeof v === 'object' && inspectLayer(v, depth + 1)) {
        return true;
      }
      if (typeof v === 'string' && v.toLowerCase().includes(lowerTarget) && inspectLayer(v, depth + 1)) {
        return true;
      }
    }
    return false;
  };
  if (inspectLayer(data.claude) || inspectLayer(data.ssh)) {
    return true;
  }
  if (typeof data.projects === 'string' && data.projects.toLowerCase().includes(lowerTarget)) {
    return true;
  }
  if (data.projects && typeof data.projects === 'object') {
    for (const projEntry of Object.values(data.projects)) {
      if (inspectLayer(projEntry)) return true;
    }
  }
  return false;
}

function hasTruthyGetResetInput(data = {}) {
  if (!data || typeof data !== 'object') return false;
  const isTruthyResetVal = (val) => {
    if (val === undefined || val === null || val === false || val === 0) return false;
    if (val === true) return true;
    if (typeof val === 'number') return !Number.isNaN(val) && val !== 0;
    if (Array.isArray(val)) return val.some((item) => isTruthyResetVal(item));
    if (typeof val === 'object') return true;
    const norm = String(val).trim().toLowerCase();
    if (!norm || norm === '0' || norm === 'false' || norm === 'no' || norm === 'off' || norm === 'null') {
      return false;
    }
    return true;
  };
  for (const [k, v] of Object.entries(data)) {
    const kl = String(k || '').trim().toLowerCase();
    if (
      (kl === 'reset' || kl.startsWith('reset[') || kl.startsWith('reset.')) &&
      isTruthyResetVal(v)
    ) {
      return true;
    }
  }
  return false;
}

function findForbiddenGetSettingsField(data = {}) {
  for (const fieldName of FORBIDDEN_GET_SSH_SENSITIVE_FIELDS) {
    if (hasForbiddenGetSshFieldInput(data, fieldName)) {
      return fieldName;
    }
  }
  if (hasTruthyGetResetInput(data)) {
    return 'reset';
  }
  if (hasForbiddenGetSshFieldInput(data, 'claude') || hasForbiddenGetSshFieldInput(data, 'ssh')) {
    return 'claude';
  }
  if (hasForbiddenGetSshFieldInput(data, 'fallbacks')) {
    return 'fallbacks';
  }
  if (hasForbiddenGetSshFieldInput(data, 'uiPrefs')) {
    return 'uiPrefs';
  }
  if (hasForbiddenGetSshFieldInput(data, 'remoteAccess')) {
    return 'remoteAccess';
  }
  if (hasForbiddenGetSshFieldInput(data, 'promptMounts')) {
    return 'promptMounts';
  }
  return '';
}

async function handleSaveSettings(data = {}, { method = 'POST' } = {}) {
  const forbiddenGetField = method === 'GET' ? findForbiddenGetSettingsField(data) : '';
  if (forbiddenGetField) {
    const localeState = resolveAppLocaleState();
    const payload = {
      ok: false,
      action: 'settings_save',
      statusCode: 405,
      errorCode: 'method_not_allowed',
      error: `Saving ${forbiddenGetField} requires HTTP POST.`,
      locale: localeState.locale,
      uiLanguage: localeState.uiLanguage,
      detectedLocale: localeState.detectedLocale,
      serverInfo: buildServerInfo(),
    };
    return new Response(JSON.stringify(payload), {
      status: 405,
      contentType: 'application/json; charset=utf-8',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  }
  try {
    if (isPureUiPrefsSavePayload(data)) {
      const fastUiRes = saveUiPrefsFast(data);
      return {
        ...fastUiRes,
        action: 'settings_save',
        serverInfo: buildServerInfo(),
      };
    }
    const scopeOnlyData = pickProbeScopeFields(data);
    const prevProbeCtxRes = await resolveClaudeProbeContextForScope(scopeOnlyData).catch(() => null);
    const prevEffClaude = prevProbeCtxRes?.ok ? prevProbeCtxRes.effectiveClaude : null;
    const prevClaudePath = String(
      prevEffClaude?.binaryPath ?? loadSettings()?.claude?.binaryPath ?? '',
    ).trim();
    const prevSshSig = JSON.stringify([
      prevEffClaude?.transport || 'local',
      prevEffClaude?.ssh?.mode || '',
      prevEffClaude?.ssh?.host || '',
      prevEffClaude?.ssh?.port ?? null,
      prevEffClaude?.ssh?.sshBinaryPath || '',
      prevEffClaude?.ssh?.remoteBinaryPath || '',
      prevEffClaude?.ssh?.remoteCwd || '',
      prevEffClaude?.ssh?.mirrorRoot || '',
      prevEffClaude?.ssh?.connectTimeoutSec ?? null,
    ]);
    const prevRemoteCfg = normalizeRemoteAccessConfig(loadSettings()?.remoteAccess);
    const prevRemoteCfgJson = JSON.stringify(prevRemoteCfg);
    const res = await saveSettingsWithFastResponse(data);
    if (res?.ok) {
      watchdogScheduler.reconcile();
      const nextRemoteCfg = normalizeRemoteAccessConfig((res?.settings || loadSettings())?.remoteAccess);
      const nextRemoteCfgJson = JSON.stringify(nextRemoteCfg);
      const resetSection = String(data?.section || '').trim().toLowerCase();
      const isRemoteAccessReset =
        parseBool(data.reset, false) &&
        (resetSection === 'remote_access' || resetSection === 'remoteaccess' || resetSection === 'all');
      if (
        nextRemoteCfgJson !== prevRemoteCfgJson ||
        (isRemoteAccessReset && existsSync(resolveManagedTailscaleServeFile(getStateDir())))
      ) {
        const remoteSyncRes = await startOrSyncRemoteGatewayFromSettings({
          rollbackOnFailure: true,
          tailscaleDeps,
        });
        if (!remoteSyncRes.ok) {
          return {
            ok: false,
            statusCode: remoteSyncRes.statusCode || 400,
            errorCode: remoteSyncRes.errorCode || 'remote_gateway_start_failed',
            error: remoteSyncRes.error || '远程网关启动失败，已保持关闭状态。',
            ...(remoteSyncRes.actionUrl ? { actionUrl: remoteSyncRes.actionUrl } : {}),
            ...(remoteSyncRes.suggestedPort ? { suggestedPort: remoteSyncRes.suggestedPort } : {}),
            ...(remoteSyncRes.suggestedOrigin ? { suggestedOrigin: remoteSyncRes.suggestedOrigin } : {}),
            ...(remoteSyncRes.existingTarget ? { existingTarget: remoteSyncRes.existingTarget } : {}),
            settings: remoteSyncRes.persistedSettings || res.settings || loadSettings(),
            effective: res.effective,
            serverInfo: buildServerInfo(),
          };
        }
      }
      const nextProbeCtxRes = await resolveClaudeProbeContextForScope(scopeOnlyData).catch(() => null);
      const nextEffClaude =
        (nextProbeCtxRes?.ok ? nextProbeCtxRes.effectiveClaude : null) ||
        res?.effective?.claude ||
        res?.settings?.claude ||
        {};
      const nextClaudePath = String(nextEffClaude.binaryPath || '').trim();
      const nextSshSig = JSON.stringify([
        nextEffClaude.transport || 'local',
        nextEffClaude.ssh?.mode || '',
        nextEffClaude.ssh?.host || '',
        nextEffClaude.ssh?.port ?? null,
        nextEffClaude.ssh?.sshBinaryPath || '',
        nextEffClaude.ssh?.remoteBinaryPath || '',
        nextEffClaude.ssh?.remoteCwd || '',
        nextEffClaude.ssh?.mirrorRoot || '',
        nextEffClaude.ssh?.connectTimeoutSec ?? null,
      ]);
      if (
        nextClaudePath !== prevClaudePath ||
        nextSshSig !== prevSshSig ||
        parseBool(data.reset, false)
      ) {
        resetClaudeProbeCache();
      }
      const isSshTransport = nextEffClaude.transport === 'ssh';
      // Never initiate implicit SSH probes on settings save; read memory cache only under SSH.
      const claudeProbeOpts = {
        configuredPath: nextClaudePath,
        transport: nextEffClaude.transport || 'local',
        ssh: nextEffClaude.ssh,
        remoteWorkDir: nextProbeCtxRes?.ok ? nextProbeCtxRes.remoteWorkDir : '',
        forceRefresh: false,
        cacheOnly: isSshTransport,
      };
      const fastClaudeProbe = await withSoftTimeout(
        probeClaudeEnvironment({
          ...claudeProbeOpts,
          skipSystemPathLookup: true,
        }),
        400,
        null,
      );
      return {
        ...res,
        claudeProbe: fastClaudeProbe
          ? buildClaudeProbePayload(fastClaudeProbe, '', {
              effectiveClaude: nextEffClaude,
              remoteWorkDir: nextProbeCtxRes?.ok ? nextProbeCtxRes.remoteWorkDir : '',
              remoteWorkDirMapped: nextProbeCtxRes?.ok ? nextProbeCtxRes.remoteWorkDirMapped : false,
            })
          : null,
        serverInfo: buildServerInfo(),
      };
    }
    const localeState = resolveAppLocaleState();
    return {
      ...res,
      locale: res?.locale || localeState.locale,
      uiLanguage: res?.uiLanguage || localeState.uiLanguage,
      detectedLocale: res?.detectedLocale || localeState.detectedLocale,
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    const localeState = resolveAppLocaleState();
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: err?.code ? String(err.code) : inferTaskErrorCode(err),
      error: err.message,
      locale: localeState.locale,
      uiLanguage: localeState.uiLanguage,
      detectedLocale: localeState.detectedLocale,
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/settings_save', handleSaveSettings, { sideEffect: 'write' });

async function handleClaudeProbe(data = {}, { method = 'POST' } = {}) {
  try {
    const hasDraftParams =
      (data.transport !== undefined && data.transport !== null && data.transport !== '') ||
      (data.ssh !== undefined && data.ssh !== null && data.ssh !== '') ||
      (data.claude !== undefined && data.claude !== null && data.claude !== '');
    if (method === 'GET' && hasDraftParams) {
      const msg = 'Draft probe overrides require HTTP POST.';
      return {
        ok: false,
        action: 'claude_probe',
        statusCode: 405,
        errorCode: 'method_not_allowed',
        claude: buildClaudeProbePayload(null, msg),
        error: msg,
        locale: resolveAppLocale(),
        serverInfo: buildServerInfo(),
      };
    }
    const requestedForceRefresh = parseBool(data.forceRefresh ?? data.refresh, false);
    const requestedCacheOnly = parseBool(data.cacheOnly, false);
    const probeCtx = await resolveClaudeProbeContextForScope(data);
    if (!probeCtx?.ok) {
      return {
        ok: false,
        action: 'claude_probe',
        statusCode: probeCtx?.statusCode || 403,
        errorCode: probeCtx?.errorCode || 'forbidden_cross_project',
        claude: buildClaudeProbePayload(null, probeCtx?.error || 'Claude probe scope denied.'),
        error: probeCtx?.error || 'Claude probe scope denied.',
        locale: resolveAppLocale(),
        serverInfo: buildServerInfo(),
      };
    }
    const effClaude = probeCtx.effectiveClaude || {};
    const isSshTransport = effClaude.transport === 'ssh';
    const readOnlyRemoteGet =
      (disableLegacyGetWriteFallback || forceSnapshotOnlyState) &&
      String(method || 'POST').toUpperCase() === 'GET';
    // Defense-in-depth (P2-A): GET /api/claude_probe (and _get) MUST NEVER initiate a live SSH network probe,
    // and in remote/readonly mode GET also avoids spawning local CLI probes (?refresh=1 ignored).
    // Only explicit POST (without explicit cacheOnly: true) may perform a live check.
    let cacheOnly = method === 'GET' && isSshTransport ? true : requestedCacheOnly;
    if (readOnlyRemoteGet) {
      cacheOnly = true;
    }
    const forceRefresh = cacheOnly || (method === 'GET' && isSshTransport) ? false : requestedForceRefresh;
    if (forceRefresh) {
      resetClaudeProbeCache();
    }
    const connectTimeoutSec = Number(effClaude?.ssh?.connectTimeoutSec) || 10;
    const claudeProbeOpts = {
      configuredPath: String(effClaude.binaryPath || '').trim(),
      transport: effClaude.transport || 'local',
      ssh: effClaude.ssh,
      remoteWorkDir: probeCtx.remoteWorkDir || '',
      forceRefresh,
      cacheOnly,
      ...(isSshTransport ? { timeoutMs: Math.max(2500, connectTimeoutSec * 1000 + 2000) } : {}),
    };
    const probe = await probeClaudeEnvironment({
      ...claudeProbeOpts,
      skipSystemPathLookup: true,
    });
    const payload = buildClaudeProbePayload(probe, '', probeCtx);
    return {
      ok: true,
      action: 'claude_probe',
      claude: payload,
      claudeProbe: payload,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'claude_probe',
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      claude: buildClaudeProbePayload(null, err?.message || 'Claude probe failed.'),
      error: err?.message || 'Claude probe failed.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/claude_probe', (data) => handleClaudeProbe(data, { method: 'POST' }), 'POST');
app.api('/api/claude_probe', (data) => handleClaudeProbe(data, { method: 'GET' }), 'GET');
app.api('/api/claude_probe_get', (data) => handleClaudeProbe(data, { method: 'GET' }), 'GET');

async function handleClaudeSshPreview(data = {}) {
  try {
    const res = await previewClaudeSshReviewContextForScope(data);
    return {
      ...res,
      action: res?.action || 'claude_ssh_preview',
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'claude_ssh_preview',
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err?.message || 'SSH review context preview failed.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/claude_ssh_preview', handleClaudeSshPreview, 'POST');

async function handleCodexProbe(data = {}) {
  try {
    const forceRefresh = parseBool(data.refresh, false);
    const configuredPath = String(loadSettings()?.codex?.binaryPath || '').trim();
    if (forceRefresh) {
      resetCodexProbeCache();
    }
    const probe = await probeCodexEnvironment({
      configuredPath,
      forceRefresh,
    });
    return {
      ...probe,
      installCommand: CODEX_INSTALL_COMMAND,
      loginCommand: CODEX_LOGIN_COMMAND,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      installed: false,
      installCommand: CODEX_INSTALL_COMMAND,
      loginCommand: CODEX_LOGIN_COMMAND,
      error: err?.message || 'Codex probe failed.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/codex_probe', handleCodexProbe, { sideEffect: 'write' });

async function handleCodexInstall(data = {}) {
  try {
    const res = await installCodexFromScope(data);
    return {
      ...res,
      action: 'codex_install',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'codex_install',
      errorCode: err?.code || 'codex_install_failed',
      error: err?.message || 'Codex CLI installation failed.',
      installCommand: CODEX_INSTALL_COMMAND,
      loginCommand: CODEX_LOGIN_COMMAND,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/codex_install', handleCodexInstall, 'POST');

async function handleExternalCodexSessions(data = {}) {
  try {
    const res = await listExternalCodexSessionsAsync({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      refresh: parseBool(data.refresh, false),
      view: data.view || 'active',
      includeArchived: parseBool(data.includeArchived, false),
      ...(data.limit !== undefined && data.limit !== '' ? { limit: data.limit } : {}),
      ...(data.offset !== undefined && data.offset !== '' ? { offset: data.offset } : {}),
    });
    return {
      ...res,
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 500,
      error: err?.message || 'Failed to discover external Codex sessions.',
      sessions: [],
      activeCount: 0,
      archivedCount: 0,
      totalCount: 0,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/external_codex_sessions', handleExternalCodexSessions, 'GET');

async function handleExternalCodexSessionDetail(data = {}) {
  try {
    const res = await getExternalCodexSessionDetailAsync({
      sessionId: data.sessionId || '',
      clientStamp: data.stamp || data.clientStamp || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 500,
      error: err?.message || 'Failed to load external Codex session detail.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/external_codex_session_detail', handleExternalCodexSessionDetail, 'GET');

async function handleExternalCodexArchive(data = {}) {
  try {
    const res = await archiveExternalCodexSessionsAsync({
      sessionId: data.sessionId || '',
      sessionIds: data.sessionIds,
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      action: res?.action || 'external_codex_archive',
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'external_codex_archive',
      statusCode: err?.statusCode || 500,
      errorCode: err?.code || 'external_codex_archive_failed',
      error: err?.message || 'Failed to archive external Codex session(s).',
      archivedIds: [],
      archivedCount: 0,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/external_codex_archive', handleExternalCodexArchive, 'POST');

async function handleExternalCodexUnarchive(data = {}) {
  try {
    const res = await unarchiveExternalCodexSessionsAsync({
      sessionId: data.sessionId || '',
      sessionIds: data.sessionIds,
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      action: res?.action || 'external_codex_unarchive',
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'external_codex_unarchive',
      statusCode: err?.statusCode || 500,
      errorCode: err?.code || 'external_codex_unarchive_failed',
      error: err?.message || 'Failed to unarchive external Codex session(s).',
      unarchivedIds: [],
      archivedCount: 0,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/external_codex_unarchive', handleExternalCodexUnarchive, 'POST');

async function handleExternalSessions(data = {}) {
  try {
    const res = await listExternalSessionsAsync({
      engine: data.engine !== undefined && data.engine !== '' ? data.engine : 'all',
      view: data.view || 'active',
      includeArchived: parseBool(data.includeArchived, false),
      refresh: parseBool(data.refresh, false),
      ...(data.limit !== undefined && data.limit !== '' ? { limit: data.limit } : {}),
      ...(data.offset !== undefined && data.offset !== '' ? { offset: data.offset } : {}),
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      action: 'external_sessions',
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'external_sessions',
      statusCode: inferTaskErrorStatusCode(err) || 500,
      errorCode: inferTaskErrorCode(err),
      error: err?.message || 'Failed to discover external sessions.',
      sessions: [],
      activeCount: 0,
      archivedCount: 0,
      totalCount: 0,
      engineCounts: { codex: 0, claude: 0 },
      sources: {
        codex: { ok: false, count: 0, cacheHit: false },
        claude: { ok: false, count: 0, cacheHit: false },
      },
      claudeTransport: 'local',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/external_sessions', handleExternalSessions, 'GET');

async function handleExternalSessionDetail(data = {}) {
  try {
    const res = await getExternalSessionDetailAsync({
      engine: data.engine ?? '',
      sessionId: data.sessionId ?? '',
      clientStamp: data.stamp || data.clientStamp || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err) || 500,
      errorCode: inferTaskErrorCode(err),
      error: err?.message || 'Failed to load external session detail.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/external_session_detail', handleExternalSessionDetail, 'GET');

async function handleExternalSessionArchive(data = {}) {
  try {
    const res = await archiveExternalSessionsAsync({
      engine: data.engine ?? '',
      sessionId: data.sessionId ?? '',
      sessionIds: data.sessionIds,
      items: data.items,
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      action: 'external_session_archive',
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'external_session_archive',
      statusCode: err?.statusCode || inferTaskErrorStatusCode(err) || 500,
      errorCode: err?.code || 'external_session_archive_failed',
      error: err?.message || 'Failed to archive external session(s).',
      archivedItems: [],
      archivedIds: [],
      archivedCount: 0,
      engineCounts: { codex: 0, claude: 0 },
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/external_session_archive', handleExternalSessionArchive, 'POST');

async function handleExternalSessionUnarchive(data = {}) {
  try {
    const res = await unarchiveExternalSessionsAsync({
      engine: data.engine ?? '',
      sessionId: data.sessionId ?? '',
      sessionIds: data.sessionIds,
      items: data.items,
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      action: 'external_session_unarchive',
      locale: res?.locale || resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'external_session_unarchive',
      statusCode: err?.statusCode || inferTaskErrorStatusCode(err) || 500,
      errorCode: err?.code || 'external_session_unarchive_failed',
      error: err?.message || 'Failed to unarchive external session(s).',
      unarchivedItems: [],
      unarchivedIds: [],
      archivedCount: 0,
      engineCounts: { codex: 0, claude: 0 },
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/external_session_unarchive', handleExternalSessionUnarchive, 'POST');

function inferTaskErrorStatusCode(err) {
  const explicit = Number(err?.statusCode);
  if (Number.isInteger(explicit) && explicit >= 400 && explicit < 600) {
    return explicit;
  }
  if (err?.code === 'invalid_request') {
    return 400;
  }
  if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) {
    return 500;
  }
  const msg = String(err?.message || '');
  if (
    /Cross-project access denied|retired|has been retired|worker thread|Worker Thread|Project scope is required|Unable to resolve project scope|No active Coordinator|does not match the active Coordinator|cannot authorize|forbidden|unauthorized/i.test(
      msg,
    )
  ) {
    return 403;
  }
  if (/not found/i.test(msg)) {
    return 404;
  }
  return 400;
}

function inferTaskErrorCode(err) {
  if (err?.code) return String(err.code);
  const msg = String(err?.message || '');
  if (/Cross-project access denied/i.test(msg)) return 'forbidden_cross_project';
  if (/retired/i.test(msg)) return 'coordinator_retired';
  if (/worker thread|Worker Thread/i.test(msg)) return 'worker_session_forbidden';
  if (/Project scope is required|Unable to resolve project scope/i.test(msg)) return 'scope_required';
  if (/No active Coordinator|does not match the active Coordinator/i.test(msg)) {
    return 'coordinator_required';
  }
  if (/Task not found/i.test(msg)) return 'task_not_found';
  if (/Thread not found/i.test(msg)) return 'thread_not_found';
  if (/archived/i.test(msg)) return 'task_archived';
  if (/Invalid workspace|Invalid workspaceKey|Invalid issueRef|Invalid task status|Invalid/i.test(msg)) {
    return 'invalid_request';
  }
  return 'task_error';
}

async function handleTasks(data = {}) {
  try {
    const hasIncludeArchived =
      data.includeArchived !== undefined &&
      data.includeArchived !== null &&
      data.includeArchived !== '';
    const hasIncludeThreads =
      data.includeThreads !== undefined &&
      data.includeThreads !== null &&
      data.includeThreads !== '';
    const res = await listTasksForScope({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      taskId: data.taskId || '',
      status: data.status || '',
      ...(data.label !== undefined ? { label: data.label } : {}),
      ...(data.query !== undefined ? { query: data.query } : {}),
      ...(hasIncludeArchived ? { includeArchived: parseBool(data.includeArchived, false) } : {}),
      ...(hasIncludeThreads ? { includeThreads: parseBool(data.includeThreads, false) } : {}),
    });
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err.message,
      tasks: [],
      total: 0,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/tasks', handleTasks, 'GET');

async function handleTaskAction(data = {}) {
  const normAction = String(data?.action || '').trim().toLowerCase();
  try {
    let threadIds = data.threadIds;
    if (typeof threadIds === 'string') {
      const trimmed = threadIds.trim();
      if (trimmed.startsWith('[')) {
        try {
          threadIds = JSON.parse(trimmed);
        } catch {
          // Let executeTaskAction reject malformed JSON array cleanly
        }
      }
    }
    let labels = data.labels;
    if (typeof labels === 'string') {
      const trimmed = labels.trim();
      if (trimmed.startsWith('[')) {
        try {
          labels = JSON.parse(trimmed);
        } catch {
          // Let executeTaskAction reject malformed JSON array cleanly
        }
      }
    }
    const hasForceReassign =
      data.forceReassign !== undefined &&
      data.forceReassign !== null &&
      data.forceReassign !== '';
    const hasIncludeArchived =
      data.includeArchived !== undefined &&
      data.includeArchived !== null &&
      data.includeArchived !== '';
    const hasIncludeThreads =
      data.includeThreads !== undefined &&
      data.includeThreads !== null &&
      data.includeThreads !== '';
    const res = await executeTaskAction({
      action: data.action || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      taskId: data.taskId || '',
      threadId: data.threadId || '',
      ...(threadIds !== undefined ? { threadIds } : {}),
      ...(data.title !== undefined ? { title: data.title } : {}),
      ...(data.summary !== undefined ? { summary: data.summary } : {}),
      ...(data.issueRef !== undefined ? { issueRef: data.issueRef } : {}),
      ...(labels !== undefined ? { labels } : {}),
      ...(data.status !== undefined ? { status: data.status } : {}),
      ...(hasForceReassign ? { forceReassign: parseBool(data.forceReassign, true) } : {}),
      ...(hasIncludeArchived ? { includeArchived: parseBool(data.includeArchived, false) } : {}),
      ...(hasIncludeThreads ? { includeThreads: parseBool(data.includeThreads, false) } : {}),
      ...(data.archiveThreads === true ? { archiveThreads: true } : {}),
    });
    return {
      ...res,
      action: res?.action || normAction,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      ...(normAction ? { action: normAction } : {}),
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/task_action', handleTaskAction, 'POST');

async function handleTaskDossier(data = {}) {
  try {
    const hasCreateIfMissing =
      data.createIfMissing !== undefined &&
      data.createIfMissing !== null &&
      data.createIfMissing !== '';
    const res = await getTaskDossierForScope({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      taskId: data.taskId || '',
      ...(typeof data.briefPath === 'string' ? { briefPath: data.briefPath } : {}),
      ...(hasCreateIfMissing ? { createIfMissing: parseBool(data.createIfMissing, false) } : {}),
    });
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/task_dossier', handleTaskDossier, 'GET');

async function handleTaskDossierDoc(data = {}) {
  try {
    const res = await readTaskDossierDocForScope({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      taskId: data.taskId || '',
      docId: data.docId || '',
      target: data.target || data.path || '',
    });
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/task_dossier_doc', handleTaskDossierDoc, 'GET');

async function handleTaskDossierAction(data = {}) {
  const normAction = String(data?.action || '').trim().toLowerCase();
  try {
    const rawTarget =
      data.target !== undefined
        ? data.target
        : data.path !== undefined
          ? data.path
          : data.url;
    const hasExplicitUrlOnly =
      data.url !== undefined &&
      data.target === undefined &&
      data.path === undefined &&
      data.docKind === undefined;
    const resolvedDocKind =
      data.docKind !== undefined
        ? data.docKind
        : hasExplicitUrlOnly && String(data.url || '').trim()
          ? 'url'
          : undefined;
    const res = await executeTaskDossierAction({
      action: data.action || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      taskId: data.taskId || '',
      ...(typeof data.briefPath === 'string' ? { briefPath: data.briefPath } : {}),
      ...(data.threadId !== undefined ? { threadId: data.threadId } : {}),
      ...(data.engine !== undefined ? { engine: data.engine } : {}),
      ...(data.model !== undefined ? { model: data.model } : {}),
      ...(data.reasoningEffort !== undefined ? { reasoningEffort: data.reasoningEffort } : {}),
      ...(data.refreshMode !== undefined ? { refreshMode: data.refreshMode } : {}),
      ...(data.forceOverwrite !== undefined ? { forceOverwrite: data.forceOverwrite } : {}),
      ...(data.expectedBaseSha256 !== undefined ? { expectedBaseSha256: data.expectedBaseSha256 } : {}),
      ...(data.expectedCurrentSha256 !== undefined
        ? { expectedCurrentSha256: data.expectedCurrentSha256 }
        : {}),
      ...(data.expectedCandidateSha256 !== undefined
        ? { expectedCandidateSha256: data.expectedCandidateSha256 }
        : {}),
      ...(data.docId !== undefined ? { docId: data.docId } : {}),
      ...(resolvedDocKind !== undefined ? { docKind: resolvedDocKind } : {}),
      ...(data.label !== undefined ? { label: data.label } : {}),
      ...(rawTarget !== undefined ? { target: rawTarget } : {}),
      ...(data.todoIndex !== undefined ? { todoIndex: data.todoIndex } : {}),
      ...(data.lineIndex !== undefined ? { lineIndex: data.lineIndex } : {}),
      ...(data.lineHash !== undefined ? { lineHash: data.lineHash } : {}),
      ...(data.fromTodoIndex !== undefined ? { fromTodoIndex: data.fromTodoIndex } : {}),
      ...(data.fromLineIndex !== undefined ? { fromLineIndex: data.fromLineIndex } : {}),
      ...(data.fromLineHash !== undefined ? { fromLineHash: data.fromLineHash } : {}),
      ...(data.toTodoIndex !== undefined ? { toTodoIndex: data.toTodoIndex } : {}),
      ...(data.targetIndex !== undefined ? { targetIndex: data.targetIndex } : {}),
      ...(data.toLineIndex !== undefined ? { toLineIndex: data.toLineIndex } : {}),
      ...(data.toLineHash !== undefined ? { toLineHash: data.toLineHash } : {}),
      ...(data.text !== undefined ? { text: data.text } : {}),
      ...(data.checked !== undefined ? { checked: data.checked } : {}),
      ...(data.position !== undefined ? { position: data.position } : {}),
      ...(data.todoIndices !== undefined ? { todoIndices: data.todoIndices } : {}),
      ...(data.todoLineHashes !== undefined ? { todoLineHashes: data.todoLineHashes } : {}),
      ...(data.todoItems !== undefined ? { todoItems: data.todoItems } : {}),
      ...(data.note !== undefined ? { note: data.note } : {}),
      ...(data.message !== undefined ? { message: data.message } : {}),
      ...(data.reason !== undefined ? { reason: data.reason } : {}),
      ...(data.includeAllSections !== undefined ? { includeAllSections: data.includeAllSections } : {}),
    });
    return {
      ...res,
      action: res?.action || normAction,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      ...(normAction ? { action: normAction } : {}),
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err.message,
      ...(err?.deduplicated !== undefined ? { deduplicated: Boolean(err.deduplicated) } : {}),
      ...(err?.conflictReason !== undefined ? { conflictReason: err.conflictReason } : {}),
      ...(err?.conflictSource !== undefined ? { conflictSource: err.conflictSource } : {}),
      ...(err?.conflictDetail !== undefined ? { conflictDetail: err.conflictDetail } : {}),
      ...(err?.backgroundRefresh !== undefined ? { backgroundRefresh: err.backgroundRefresh } : {}),
      ...(err?.pendingReview !== undefined ? { pendingReview: err.pendingReview } : {}),
      ...(err?.dossier !== undefined ? { dossier: err.dossier } : {}),
      ...(err?.task !== undefined ? { task: err.task } : {}),
      ...(err?.currentSha256 !== undefined ? { currentSha256: err.currentSha256 } : {}),
      ...(err?.expectedCurrentSha256 !== undefined
        ? { expectedCurrentSha256: err.expectedCurrentSha256 }
        : {}),
      ...(err?.candidateSha256 !== undefined ? { candidateSha256: err.candidateSha256 } : {}),
      ...(err?.expectedCandidateSha256 !== undefined
        ? { expectedCandidateSha256: err.expectedCandidateSha256 }
        : {}),
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/task_dossier_action', handleTaskDossierAction, 'POST');

async function handleTaskTodos(data = {}) {
  try {
    const res = await getTaskTodosForScope({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err.message,
      sources: [],
      counts: { total: 0, done: 0, open: 0, next: 0, running: 0, backlog: 0 },
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/task_todos', handleTaskTodos, 'GET');

async function handleTaskTodosAction(data = {}) {
  const normAction = String(data?.action || '').trim().toLowerCase();
  try {
    let items = data.items;
    if (typeof items === 'string') {
      const trimmed = items.trim();
      if (trimmed.startsWith('[')) {
        try {
          items = JSON.parse(trimmed);
        } catch {
          // Let executeTaskTodosAction reject malformed JSON cleanly
        }
      }
    }
    const rawFilePath =
      data.filePath !== undefined
        ? data.filePath
        : data.path !== undefined
          ? data.path
          : data.target;
    const res = await executeTaskTodosAction({
      action: data.action || '',
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || data.scopeKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      ...(data.docId !== undefined ? { docId: data.docId } : {}),
      ...(data.sourceId !== undefined ? { sourceId: data.sourceId } : {}),
      ...(rawFilePath !== undefined ? { filePath: rawFilePath } : {}),
      ...(data.label !== undefined ? { label: data.label } : {}),
      ...(data.selector !== undefined ? { selector: data.selector } : {}),
      ...(data.lineHash !== undefined ? { lineHash: data.lineHash } : {}),
      ...(data.todoIndex !== undefined ? { todoIndex: data.todoIndex } : {}),
      ...(data.lineIndex !== undefined ? { lineIndex: data.lineIndex } : {}),
      ...(data.checked !== undefined ? { checked: data.checked } : {}),
      ...(data.text !== undefined ? { text: data.text } : {}),
      ...(data.sectionGroup !== undefined ? { sectionGroup: data.sectionGroup } : {}),
      ...(data.sectionHeading !== undefined ? { sectionHeading: data.sectionHeading } : {}),
      ...(data.sectionOrder !== undefined ? { sectionOrder: data.sectionOrder } : {}),
      ...(data.position !== undefined ? { position: data.position } : {}),
      ...(data.expectedBaseSha256 !== undefined
        ? { expectedBaseSha256: data.expectedBaseSha256 }
        : {}),
      ...(data.expectedCurrentSha256 !== undefined
        ? { expectedCurrentSha256: data.expectedCurrentSha256 }
        : {}),
      ...(items !== undefined ? { items } : {}),
      ...(data.note !== undefined ? { note: data.note } : {}),
      ...(data.message !== undefined ? { message: data.message } : {}),
    });
    return {
      ...res,
      action: res?.action || normAction,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  } catch (err) {
    return {
      ok: false,
      ...(normAction ? { action: normAction } : {}),
      statusCode: inferTaskErrorStatusCode(err),
      errorCode: inferTaskErrorCode(err),
      error: err.message,
      ...(err?.deduplicated !== undefined ? { deduplicated: Boolean(err.deduplicated) } : {}),
      ...(err?.currentSha256 !== undefined ? { currentSha256: err.currentSha256 } : {}),
      ...(err?.expectedCurrentSha256 !== undefined
        ? { expectedCurrentSha256: err.expectedCurrentSha256 }
        : {}),
      ...(err?.sourceId !== undefined ? { sourceId: err.sourceId } : {}),
      ...(err?.source !== undefined ? { source: err.source } : {}),
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/task_todos_action', handleTaskTodosAction, 'POST');

async function handleWatchdogStatus(data = {}) {
  try {
    const res = await getWatchdogStatus({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return { ...res, locale: resolveAppLocale(), serverInfo: buildServerInfo() };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/watchdog_status', handleWatchdogStatus, { sideEffect: 'read' });

async function handleWatchdogPatrol(data = {}) {
  try {
    const res = await triggerWatchdogPatrol({
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
      threadId: data.threadId || '',
      wakeCheck: parseBool(data.wakeCheck, false),
    });
    return { ...res, locale: resolveAppLocale(), serverInfo: buildServerInfo() };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/watchdog_patrol', handleWatchdogPatrol, { sideEffect: 'write' });

async function handleWatchdogSnooze(data = {}) {
  try {
    const res = await snoozeWatchdogThread({
      threadId: data.threadId || '',
      minutes: data.minutes,
      clear: parseBool(data.clear, false),
      workspacePath: data.workspacePath || data.workspace || '',
      workspaceKey: data.workspaceKey || '',
      coordinatorId: data.coordinatorId || '',
      conversationId: data.conversationId || '',
      projectId: data.projectId || '',
    });
    return { ...res, locale: resolveAppLocale(), serverInfo: buildServerInfo() };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
registerDualApi('/api/watchdog_snooze', handleWatchdogSnooze, { sideEffect: 'write' });

function buildJsonStatusResponse(payload, statusCode = 500) {
  const status =
    Number.isInteger(Number(statusCode)) && Number(statusCode) >= 400 && Number(statusCode) < 600
      ? Number(statusCode)
      : 500;
  return new Response(JSON.stringify(payload), {
    status,
    contentType: 'application/json; charset=utf-8',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

async function handleUpdateStatus(data = {}, { method = 'POST' } = {}) {
  try {
    const readOnlyRemoteGet =
      (disableLegacyGetWriteFallback || forceSnapshotOnlyState) &&
      String(method || 'POST').toUpperCase() === 'GET';
    const status = await getPluginUpdateStatus({
      channel: data.channel || '',
      backgroundRefresh: readOnlyRemoteGet ? false : parseBool(data.bg, true),
      autoPolicy: readOnlyRemoteGet ? false : parseBool(data.autoPolicy, false),
      readOnly: readOnlyRemoteGet,
      pluginDir: PLUGIN_ROOT,
    });
    return { ...status, locale: resolveAppLocale(), serverInfo: buildServerInfo({ force: true }) };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo({ force: true }),
    };
  }
}
registerDualApi('/api/update_status', handleUpdateStatus, { sideEffect: 'read' });

async function handleUpdateCheck(data = {}) {
  try {
    const status = await checkPluginUpdate({
      channel: data.channel || '',
      force: parseBool(data.force, true),
      persistChannel: parseBool(data.persistChannel, true),
      pluginDir: PLUGIN_ROOT,
    });
    return { ...status, locale: resolveAppLocale(), serverInfo: buildServerInfo({ force: true }) };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo({ force: true }),
    };
  }
}
registerDualApi('/api/update_check', handleUpdateCheck, { sideEffect: 'write' });

async function handleUpdateDismiss(data = {}) {
  try {
    const res = await setPluginUpdateDismissed({
      dismissed: parseBool(data.dismissed, true),
      version: typeof data.version === 'string' ? data.version : '',
      targetSha: typeof data.targetSha === 'string' ? data.targetSha : '',
      channel: typeof data.channel === 'string' ? data.channel : '',
      pluginDir: PLUGIN_ROOT,
    });
    const payload = {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo({ force: true }),
    };
    const statusCode = Number(res?.statusCode);
    if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) {
      return buildJsonStatusResponse(payload, statusCode);
    }
    return payload;
  } catch (err) {
    const statusCode = inferTaskErrorStatusCode(err);
    return buildJsonStatusResponse(
      {
        ok: false,
        statusCode,
        errorCode: String(err?.errorCode || err?.code || 'update_dismiss_failed'),
        error: err?.message || 'Failed to update dismiss preference.',
        locale: resolveAppLocale(),
        serverInfo: buildServerInfo({ force: true }),
      },
      statusCode,
    );
  }
}
app.api('/api/update_dismiss', handleUpdateDismiss, 'POST');

async function handleUpdateApply(data = {}) {
  try {
    const res = await applyPluginUpdate({
      channel: data.channel || '',
      persistChannel: parseBool(data.persistChannel, true),
      expectedVersion: typeof data.expectedVersion === 'string' ? data.expectedVersion : '',
      bootToken: BOOT_TOKEN,
      pluginDir: PLUGIN_ROOT,
    });
    if (res?.ok && (res.updated || res.needsReload) && !res.accepted) {
      appliedUpdateRef.value = {
        appliedAt: new Date().toISOString(),
        previousVersion: String(res.previousVersion || ''),
        currentVersion: String(
          res.currentVersion || res.status?.currentVersion || STARTED_VERSION || '',
        ),
        previousBranch: String(res.previousBranch || ''),
        currentBranch: String(res.currentBranch || ''),
        previousSha: String(res.previousSha || ''),
        currentSha: String(res.currentSha || ''),
        codeChanged: Boolean(res.currentSha && res.previousSha && res.currentSha !== res.previousSha),
      };
    }
    const payload = {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo({ force: true }),
    };
    const statusCode = Number(res?.statusCode);
    if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) {
      return buildJsonStatusResponse(payload, statusCode);
    }
    return payload;
  } catch (err) {
    const statusCode = inferTaskErrorStatusCode(err);
    return buildJsonStatusResponse(
      {
        ok: false,
        statusCode,
        errorCode: String(err?.errorCode || err?.code || 'update_apply_failed'),
        error: err?.message || 'Plugin update failed.',
        locale: resolveAppLocale(),
        serverInfo: buildServerInfo({ force: true }),
      },
      statusCode,
    );
  }
}
registerDualApi('/api/update_apply', handleUpdateApply, { sideEffect: 'write' });

async function handleHotReload() {
  try {
    const res = await hotReloadAptMcp({
      pluginRoot: PLUGIN_ROOT,
      stateDir: getStateDir(),
      driftMonitor,
    });
    if (res?.ok && res.mcpHotReloaded) {
      cachedAggregateDrift = null;
      if (!res.sidecarDrifted && !res.versionDrifted) {
        appliedUpdateRef.value = null;
      }
    }
    return {
      ...res,
      action: 'hot_reload',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo({ force: true }),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'hot_reload',
      statusCode: 500,
      errorCode: 'hot_reload_failed',
      fallbackManual: true,
      message: err?.message || 'MCP hot-reload failed.',
      error: err?.message || 'MCP hot-reload failed.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo({ force: true }),
    };
  }
}
app.api('/api/hot_reload', handleHotReload, 'POST');

async function handleUpdateJobStatus() {
  try {
    const res = getPluginUpdateJobStatus({
      pluginDir: PLUGIN_ROOT,
      currentBootToken: BOOT_TOKEN,
    });
    const terminalDone =
      res?.job?.status === 'completed' || res?.job?.status === 'rolled-back';
    return {
      ...res,
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo({ force: terminalDone }),
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'update_job_status_failed',
      error: err?.message || 'Failed to read update job status.',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo(),
    };
  }
}
app.api('/api/update_job_status', handleUpdateJobStatus, 'GET');

async function handleUpdateRestart() {
  try {
    const res = await triggerControlledSidecarRestart({
      pluginDir: PLUGIN_ROOT,
      bootToken: BOOT_TOKEN,
    });
    const payload = {
      ...res,
      action: 'sidecar_restart',
      locale: resolveAppLocale(),
      serverInfo: buildServerInfo({ force: true }),
    };
    const statusCode = Number(res?.statusCode);
    if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) {
      return buildJsonStatusResponse(payload, statusCode);
    }
    return payload;
  } catch (err) {
    const statusCode = inferTaskErrorStatusCode(err);
    return buildJsonStatusResponse(
      {
        ok: false,
        action: 'sidecar_restart',
        statusCode,
        errorCode: String(err?.errorCode || err?.code || 'sidecar_restart_failed'),
        error: err?.message || 'Controlled Sidecar restart failed.',
        locale: resolveAppLocale(),
        serverInfo: buildServerInfo({ force: true }),
      },
      statusCode,
    );
  }
}
app.api('/api/update_restart', handleUpdateRestart, 'POST');

  let hostMetadataRegistered = false;
  function registerHostMetadataOverride(targetApp = appLike) {
    if (!targetApp || typeof targetApp.api !== 'function') {
      throw new TypeError('registerHostMetadataOverride requires targetApp.api().');
    }
    const cleanPath = '/_sidecar/get-conversation-metadata';
    const meta = EXPLICIT_API_ROUTE_META[`POST ${cleanPath}`];
    const handler = async (data = {}) => getSidecarConversationMetadata(data?.conversationId || '');
    targetApp.api(cleanPath, handler, 'POST');
    if (!hostMetadataRegistered) {
      hostMetadataRegistered = true;
      recordManifestEntry({
        path: cleanPath,
        method: 'POST',
        kind: 'api',
        sideEffect: meta.sideEffect,
        dualRegistered: Boolean(meta.dualRegistered),
        legacyGetAlias: Boolean(meta.legacyGetAlias),
        handler,
      });
    }
  }

  if (!deferHostMetadataOverride) {
    registerHostMetadataOverride(appLike);
  }

  function clearLocalCaches({ shared = false } = {}) {
    stateApiInFlight.clear();
    stateBgSyncInFlight.clear();
    scopeTodoSummaryCache.clear();
    installGuardCache = { checkedAt: 0, value: null };
    cachedAggregateDrift = null;
    if (shared) {
      appliedUpdateRef.value = null;
      resetSidecarConversationMetadataCache();
    }
  }

  app.api('/api/remote_access_status', handleRemoteAccessStatus, 'GET');
  app.api('/api/remote_access_save', (data) => handleRemoteAccessSave(data, { tailscaleDeps }), 'POST');
  app.api('/api/remote_access_pair', handleRemoteAccessPair, 'POST');
  app.api('/api/remote_access_devices', handleRemoteAccessDevices, 'GET');
  app.api('/api/remote_access_revoke', handleRemoteAccessRevoke, 'POST');
  app.api(
    '/api/remote_access_tailscale_probe',
    (data) => handleRemoteAccessTailscaleProbe(data, { tailscaleDeps }),
    'GET',
  );

  return {
    routes,
    pages,
    getRouteManifest: () => Object.freeze(manifest.map((entry) => Object.freeze({ ...entry }))),
    buildServerInfo,
    clearLocalCaches,
    getCachedTodoSummary: (scopeKey) => getCachedScopeTodoSummary(scopeKey),
    registerHostMetadataOverride,
    registerDualApi,
    bootToken: BOOT_TOKEN,
    driftMonitor,
  };
}

// ============================================================================
// Optional Built-in Remote Access Gateway Lazy-Load Lifecycle (Phase 1B)
// ============================================================================
// INVARIANT: Never static-import any lib/remote/*.mjs at top-level.
// Only dynamic await import(...) when remoteAccess.enabled === true or
// managing persisted auth.db devices while stopped.

let activeRemoteGateway = null;
let activeRemoteStateDir = '';
let activeRemoteAppliedConfigJson = '';
let lastRemoteGatewayError = '';
let remoteGatewayOpChain = Promise.resolve();

function withRemoteGatewayLock(fn) {
  const next = remoteGatewayOpChain.then(fn, fn);
  remoteGatewayOpChain = next.catch(() => {});
  return next;
}

function resolveRemoteAuthDbFile(stateDir = getStateDir()) {
  return join(String(stateDir || getStateDir()), 'apt-remote', 'auth.db');
}

function resolveManagedTailscaleServeFile(stateDir = getStateDir()) {
  return join(String(stateDir || getStateDir()), 'apt-remote', 'managed-tailscale-serve.json');
}

async function readManagedTailscaleServeSummarySafe(stateDir = getStateDir()) {
  const filePath = resolveManagedTailscaleServeFile(stateDir);
  if (!existsSync(filePath)) return null;
  try {
    const { readManagedTailscaleServeState } = await import('../../lib/remote/tailscale-serve.mjs');
    return readManagedTailscaleServeState(stateDir);
  } catch {
    return null;
  }
}

async function cleanupManagedTailscaleServeIfPresent(stateDir = getStateDir(), tailscaleDeps = undefined) {
  const filePath = resolveManagedTailscaleServeFile(stateDir);
  if (!existsSync(filePath)) {
    return { ok: true, cleaned: false, reason: 'not_managed' };
  }
  try {
    const { cleanupManagedTailscaleServe } = await import('../../lib/remote/tailscale-serve.mjs');
    return await cleanupManagedTailscaleServe({ stateDir, deps: tailscaleDeps });
  } catch (err) {
    return {
      ok: false,
      cleaned: false,
      errorCode: 'tailscale_serve_cleanup_failed',
      error: String(err?.message || err || '清理 Tailscale Serve 映射失败。'),
    };
  }
}

function buildRemoteAccessRuntimeSnapshot(configInput = null) {
  const stateDir = getStateDir();
  const cfg = configInput ? normalizeRemoteAccessConfig(configInput) : normalizeRemoteAccessConfig(loadSettings()?.remoteAccess);
  const runningGateway =
    activeRemoteGateway && activeRemoteStateDir === stateDir ? activeRemoteGateway : null;
  const gwStatus = runningGateway && typeof runningGateway.getStatus === 'function' ? runningGateway.getStatus() : null;
  const isRunning = Boolean(gwStatus && gwStatus.running);
  return {
    running: isRunning,
    host: String((isRunning && gwStatus.host) || cfg.host || '127.0.0.1'),
    port: Number((isRunning && gwStatus.port) || cfg.port || 47821),
    origin: isRunning ? String(gwStatus.origin || '') : '',
    publicOrigin: String(cfg.publicOrigin || ''),
    trustedProxy: String(cfg.trustedProxy || 'none'),
    hostName: String((isRunning && gwStatus.hostName) || cfg.hostName || osHostname() || 'APT Host'),
    allowedHosts: isRunning && Array.isArray(gwStatus.allowedHosts) ? gwStatus.allowedHosts : [],
    startedAt: isRunning ? gwStatus.startedAt || null : null,
    lastError: String(lastRemoteGatewayError || ''),
  };
}

async function buildRemoteAccessStatusPayload() {
  const stateDir = getStateDir();
  const config = normalizeRemoteAccessConfig(loadSettings()?.remoteAccess);
  const managedTailscaleServe = await readManagedTailscaleServeSummarySafe(stateDir);
  return {
    config,
    runtime: buildRemoteAccessRuntimeSnapshot(config),
    managedTailscaleServe,
    apiRevision: SERVER_API_REVISION,
  };
}

async function stopRemoteGatewayUnlocked() {
  const gw = activeRemoteGateway;
  activeRemoteGateway = null;
  activeRemoteStateDir = '';
  activeRemoteAppliedConfigJson = '';
  if (gw && typeof gw.stop === 'function') {
    await gw.stop();
  }
}

export async function stopRemoteGateway() {
  return withRemoteGatewayLock(async () => {
    await stopRemoteGatewayUnlocked();
    return { ok: true };
  });
}

async function syncRemoteGatewayFromConfigUnlocked(
  nextCfg,
  { forceRestart = false, tailscaleDeps = undefined } = {},
) {
  const stateDir = getStateDir();
  const normalized = normalizeRemoteAccessConfig(nextCfg);
  if (!normalized.enabled) {
    await stopRemoteGatewayUnlocked();
    await cleanupManagedTailscaleServeIfPresent(stateDir, tailscaleDeps);
    lastRemoteGatewayError = '';
    return {
      ok: true,
      config: normalized,
      runtime: buildRemoteAccessRuntimeSnapshot(normalized),
      managedTailscaleServe: await readManagedTailscaleServeSummarySafe(stateDir),
    };
  }

  const normalizedJson = JSON.stringify(normalized);
  if (
    !forceRestart &&
    activeRemoteGateway &&
    activeRemoteStateDir === stateDir &&
    typeof activeRemoteGateway.getStatus === 'function' &&
    activeRemoteGateway.getStatus()?.running &&
    activeRemoteAppliedConfigJson === normalizedJson
  ) {
    lastRemoteGatewayError = '';
    return {
      ok: true,
      skippedRestart: true,
      config: normalized,
      runtime: buildRemoteAccessRuntimeSnapshot(normalized),
      managedTailscaleServe: await readManagedTailscaleServeSummarySafe(stateDir),
    };
  }

  const { createRemoteGateway, validateRemoteGatewayConfig } = await import('../../lib/remote/gateway.mjs');
  const resolvedHostName = String(normalized.hostName || osHostname() || 'APT Host').trim();
  try {
    validateRemoteGatewayConfig({
      host: normalized.host,
      port: normalized.port,
      publicOrigin: normalized.publicOrigin,
      trustedProxy: normalized.trustedProxy,
      allowInsecureLoopbackHttp: normalized.allowInsecureLoopbackHttp,
      allowRewrittenLocalHost: normalized.allowRewrittenLocalHost,
      allowUntrustedHttpsProxy: normalized.allowUntrustedHttpsProxy,
      hostName: resolvedHostName,
    });
  } catch (err) {
    await stopRemoteGatewayUnlocked();
    await cleanupManagedTailscaleServeIfPresent(stateDir, tailscaleDeps);
    lastRemoteGatewayError = String(err?.message || err || '远程网关安全配置校验未通过。');
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'remote_gateway_config_invalid',
      error: lastRemoteGatewayError,
    };
  }

  if (normalized.trustedProxy === 'tailscale' && normalized.autoManageTailscaleServe) {
    const configuredBindHost = String(normalized.host || '').trim();
    if (configuredBindHost !== '127.0.0.1') {
      await stopRemoteGatewayUnlocked();
      await cleanupManagedTailscaleServeIfPresent(stateDir, tailscaleDeps);
      lastRemoteGatewayError =
        'Tailscale Serve 自动托管仅支持绑定 IPv4 回环地址 127.0.0.1（不支持 ::1 / localhost 等其它地址）。';
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'tailscale_serve_requires_ipv4_loopback',
        error: lastRemoteGatewayError,
      };
    }
  }

  await stopRemoteGatewayUnlocked();
  const gw = createRemoteGateway({
    stateDir,
    host: normalized.host,
    port: normalized.port,
    publicOrigin: normalized.publicOrigin,
    trustedProxy: normalized.trustedProxy,
    allowInsecureLoopbackHttp: normalized.allowInsecureLoopbackHttp,
    allowRewrittenLocalHost: normalized.allowRewrittenLocalHost,
    allowUntrustedHttpsProxy: normalized.allowUntrustedHttpsProxy,
    hostName: resolvedHostName,
  });

  try {
    await gw.start();
  } catch (err) {
    try {
      await gw.stop();
    } catch {
      // Ignore cleanup failure after start failure
    }
    await cleanupManagedTailscaleServeIfPresent(stateDir, tailscaleDeps);
    lastRemoteGatewayError = String(err?.message || err || '远程网关启动失败。');
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'remote_gateway_start_failed',
      error: lastRemoteGatewayError,
    };
  }

  if (normalized.trustedProxy === 'tailscale' && normalized.autoManageTailscaleServe) {
    const gwStatus = typeof gw.getStatus === 'function' ? gw.getStatus() : null;
    const actualBindHost = String(gwStatus?.host || normalized.host || '').trim();
    if (actualBindHost !== '127.0.0.1') {
      try {
        await gw.stop();
      } catch {
        // Ignore stop error during fail-closed rollback
      }
      await stopRemoteGatewayUnlocked();
      await cleanupManagedTailscaleServeIfPresent(stateDir, tailscaleDeps);
      lastRemoteGatewayError =
        'Tailscale Serve 自动托管仅支持网关实际绑定 IPv4 127.0.0.1。';
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'tailscale_serve_requires_ipv4_loopback',
        error: lastRemoteGatewayError,
      };
    }
    const boundLocalPort = Number(gwStatus?.port || normalized.port || 47821);
    const { applyManagedTailscaleServe } = await import('../../lib/remote/tailscale-serve.mjs');
    const tsRes = await applyManagedTailscaleServe({
      localHost: actualBindHost,
      localPort: boundLocalPort,
      publicOrigin: normalized.publicOrigin,
      stateDir,
      deps: tailscaleDeps,
    });
    if (!tsRes?.ok) {
      try {
        await gw.stop();
      } catch {
        // Ignore stop error during fail-closed rollback
      }
      await stopRemoteGatewayUnlocked();
      await cleanupManagedTailscaleServeIfPresent(stateDir, tailscaleDeps);
      lastRemoteGatewayError = String(tsRes?.error || 'Tailscale Serve 自动托管失败。');
      return {
        ok: false,
        statusCode: 400,
        errorCode: tsRes?.errorCode || 'tailscale_serve_apply_failed',
        error: lastRemoteGatewayError,
        ...(tsRes?.actionUrl ? { actionUrl: tsRes.actionUrl } : {}),
        ...(tsRes?.suggestedPort ? { suggestedPort: tsRes.suggestedPort } : {}),
        ...(tsRes?.suggestedOrigin ? { suggestedOrigin: tsRes.suggestedOrigin } : {}),
        ...(tsRes?.existingTarget ? { existingTarget: tsRes.existingTarget } : {}),
      };
    }
  } else {
    await cleanupManagedTailscaleServeIfPresent(stateDir, tailscaleDeps);
  }

  activeRemoteGateway = gw;
  activeRemoteStateDir = stateDir;
  activeRemoteAppliedConfigJson = normalizedJson;
  lastRemoteGatewayError = '';
  return {
    ok: true,
    config: normalized,
    runtime: buildRemoteAccessRuntimeSnapshot(normalized),
    managedTailscaleServe: await readManagedTailscaleServeSummarySafe(stateDir),
  };
}

export async function startOrSyncRemoteGatewayFromSettings({
  rollbackOnFailure = false,
  forceRestart = false,
  tailscaleDeps = undefined,
} = {}) {
  return withRemoteGatewayLock(async () => {
    const stateDir = getStateDir();
    const cfg = normalizeRemoteAccessConfig(loadSettings()?.remoteAccess);
    const syncRes = await syncRemoteGatewayFromConfigUnlocked(cfg, { forceRestart, tailscaleDeps });
    if (!syncRes.ok && rollbackOnFailure) {
      await stopRemoteGatewayUnlocked();
      const failClosedCfg = normalizeRemoteAccessConfig({ ...cfg, enabled: false });
      let persistedFailClosed = null;
      try {
        persistedFailClosed = saveSettings({ scope: 'global', remoteAccess: failClosedCfg });
      } catch {
        // Best-effort fail-closed persistence
      }
      return {
        ...syncRes,
        config: failClosedCfg,
        runtime: buildRemoteAccessRuntimeSnapshot(failClosedCfg),
        managedTailscaleServe: await readManagedTailscaleServeSummarySafe(stateDir),
        persistedSettings: persistedFailClosed,
      };
    }
    return syncRes;
  });
}

async function withRemoteAuthStoreRead(fn) {
  const stateDir = getStateDir();
  if (activeRemoteGateway && activeRemoteStateDir === stateDir && activeRemoteGateway.authStore) {
    return fn(activeRemoteGateway.authStore);
  }
  const authDbPath = resolveRemoteAuthDbFile(stateDir);
  if (!existsSync(authDbPath)) {
    return fn(null);
  }
  const { createRemoteAuthStore } = await import('../../lib/remote/auth.mjs');
  const tempStore = createRemoteAuthStore({ authDbPath });
  try {
    return await fn(tempStore);
  } finally {
    try {
      tempStore.close();
    } catch {
      // Ignore transient authStore close failure
    }
  }
}

async function handleRemoteAccessStatus() {
  return {
    ok: true,
    ...(await buildRemoteAccessStatusPayload()),
  };
}

async function handleRemoteAccessTailscaleProbe(data = {}, { tailscaleDeps = undefined } = {}) {
  const stateDir = getStateDir();
  const cfg = normalizeRemoteAccessConfig(loadSettings()?.remoteAccess);
  const runningPort =
    activeRemoteGateway && activeRemoteStateDir === stateDir && typeof activeRemoteGateway.getStatus === 'function'
      ? Number(activeRemoteGateway.getStatus()?.port || 0)
      : 0;
  const cfgPort = Number(cfg.port);
  const fallbackPort =
    runningPort >= 1 && runningPort <= 65535
      ? runningPort
      : Number.isInteger(cfgPort) && cfgPort >= 1 && cfgPort <= 65535
        ? cfgPort
        : 47821;
  const rawPort = data?.port !== undefined && data?.port !== '' ? Number(data.port) : fallbackPort;
  const localPort =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : fallbackPort;
  const publicOrigin =
    data?.publicOrigin !== undefined
      ? String(data.publicOrigin || '').trim()
      : String(cfg.publicOrigin || '').trim();
  const { probeTailscaleEnvironment } = await import('../../lib/remote/tailscale-serve.mjs');
  const probe = await probeTailscaleEnvironment({
    localPort,
    publicOrigin,
    stateDir,
    deps: tailscaleDeps,
  });
  return {
    ok: true,
    probe,
    apiRevision: SERVER_API_REVISION,
  };
}

async function handleRemoteAccessSave(data = {}, { tailscaleDeps = undefined } = {}) {
  let rawPatch = data && Object.prototype.hasOwnProperty.call(data, 'remoteAccess') ? data.remoteAccess : data;
  if (typeof rawPatch === 'string') {
    try {
      rawPatch = JSON.parse(rawPatch);
    } catch {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_request',
        error: 'Invalid JSON in remoteAccess payload.',
        ...(await buildRemoteAccessStatusPayload()),
      };
    }
  }
  const validation = validateRemoteAccessPatchInput(rawPatch, { isProjectOverride: false });
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: validation.errorCode || 'invalid_request',
      error: validation.error || 'Invalid remoteAccess configuration.',
      ...(await buildRemoteAccessStatusPayload()),
    };
  }

  return withRemoteGatewayLock(async () => {
    const stateDir = getStateDir();
    const prevCfg = normalizeRemoteAccessConfig(loadSettings()?.remoteAccess);
    const nextCfg = normalizeRemoteAccessConfig({ ...prevCfg, ...validation.value });
    if (!nextCfg.enabled) {
      await stopRemoteGatewayUnlocked();
      await cleanupManagedTailscaleServeIfPresent(stateDir, tailscaleDeps);
      lastRemoteGatewayError = '';
      const saved = saveSettings({ scope: 'global', remoteAccess: nextCfg });
      const finalCfg = normalizeRemoteAccessConfig(saved.remoteAccess);
      return {
        ok: true,
        config: finalCfg,
        runtime: buildRemoteAccessRuntimeSnapshot(finalCfg),
        managedTailscaleServe: await readManagedTailscaleServeSummarySafe(stateDir),
      };
    }

    const syncRes = await syncRemoteGatewayFromConfigUnlocked(nextCfg, { tailscaleDeps });
    if (!syncRes.ok) {
      await stopRemoteGatewayUnlocked();
      const failClosedCfg = normalizeRemoteAccessConfig({ ...nextCfg, enabled: false });
      try {
        saveSettings({ scope: 'global', remoteAccess: failClosedCfg });
      } catch {
        // Best-effort fail-closed persistence
      }
      return {
        ok: false,
        statusCode: syncRes.statusCode || 400,
        errorCode: syncRes.errorCode || 'remote_gateway_start_failed',
        error: syncRes.error || '远程网关启动失败，已保持关闭状态。',
        ...(syncRes.actionUrl ? { actionUrl: syncRes.actionUrl } : {}),
        ...(syncRes.suggestedPort ? { suggestedPort: syncRes.suggestedPort } : {}),
        ...(syncRes.suggestedOrigin ? { suggestedOrigin: syncRes.suggestedOrigin } : {}),
        ...(syncRes.existingTarget ? { existingTarget: syncRes.existingTarget } : {}),
        config: failClosedCfg,
        runtime: buildRemoteAccessRuntimeSnapshot(failClosedCfg),
        managedTailscaleServe: await readManagedTailscaleServeSummarySafe(stateDir),
      };
    }

    const saved = saveSettings({ scope: 'global', remoteAccess: nextCfg });
    const finalCfg = normalizeRemoteAccessConfig(saved.remoteAccess);
    return {
      ok: true,
      config: finalCfg,
      runtime: buildRemoteAccessRuntimeSnapshot(finalCfg),
      managedTailscaleServe: await readManagedTailscaleServeSummarySafe(stateDir),
    };
  });
}

async function handleRemoteAccessPair(data = {}) {
  const rawRole =
    data?.role === undefined || data?.role === null || data?.role === ''
      ? 'control'
      : String(data.role).trim().toLowerCase();
  if (rawRole !== 'control' && rawRole !== 'readonly') {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_role',
      error: 'Invalid pairing role: expected "control" or "readonly".',
    };
  }
  const enableShortCode =
    data?.enableShortCode === undefined
      ? true
      : typeof data.enableShortCode === 'string'
        ? data.enableShortCode.trim().toLowerCase() !== 'false'
        : Boolean(data.enableShortCode);

  return withRemoteGatewayLock(async () => {
    const stateDir = getStateDir();
    const gw = activeRemoteGateway && activeRemoteStateDir === stateDir ? activeRemoteGateway : null;
    const gwStatus = gw && typeof gw.getStatus === 'function' ? gw.getStatus() : null;
    if (!gw || !gwStatus?.running || !gw.authStore) {
      return {
        ok: false,
        statusCode: 409,
        errorCode: 'remote_gateway_not_running',
        error: '远程访问网关当前未运行，请先启用并保存有效配置后再生成配对二维码。',
      };
    }

    const cfg = normalizeRemoteAccessConfig(loadSettings()?.remoteAccess);
    const origin = String(gwStatus.origin || cfg.publicOrigin || `http://${gwStatus.host}:${gwStatus.port}`)
      .trim()
      .replace(/\/+$/, '');
    const hostName = String(cfg.hostName || gwStatus.hostName || osHostname() || 'APT Host').trim();
    const pairing = gw.authStore.createPairingSession({
      hostName,
      origin,
      apiRev: SERVER_API_REVISION,
      role: rawRole,
      enableShortCode,
    });
    const { renderQrSvg } = await import('../../lib/remote/qr-svg.mjs');
    const qrPayloadJson =
      pairing.qrPayloadJson ||
      JSON.stringify({
        v: 1,
        hostName,
        origin,
        pairToken: pairing.pairToken,
        apiRev: SERVER_API_REVISION,
      });
    const pairUrl = pairing.pairUrl || `${origin}/_r/pair#p=${encodeURIComponent(pairing.pairToken)}`;
    return {
      ok: true,
      pairingId: pairing.pairingId || pairing.id || '',
      role: pairing.role || rawRole,
      hostName: pairing.hostName || hostName,
      origin: pairing.origin || origin,
      apiRev: SERVER_API_REVISION,
      pairUrl,
      shortCode: pairing.shortCode || null,
      expiresAt: pairing.expiresAt,
      qrPayload: pairing.qrPayload || JSON.parse(qrPayloadJson),
      qrPayloadJson,
      iosQrSvg: renderQrSvg(qrPayloadJson),
      webQrSvg: renderQrSvg(pairUrl),
    };
  });
}

async function handleRemoteAccessDevices() {
  const devices = await withRemoteAuthStoreRead(async (store) => {
    if (!store) return [];
    return store.listDevices();
  });
  return {
    ok: true,
    devices,
    total: devices.length,
  };
}

async function handleRemoteAccessRevoke(data = {}) {
  const revokeAll =
    data?.all === true ||
    (typeof data?.all === 'string' && data.all.trim().toLowerCase() === 'true') ||
    data?.revokeAll === true ||
    (typeof data?.revokeAll === 'string' && data.revokeAll.trim().toLowerCase() === 'true');
  const deviceId = String(data?.deviceId || '').trim();
  if (!revokeAll && !deviceId) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_request',
      error: 'deviceId or all=true is required.',
    };
  }

  return withRemoteGatewayLock(async () => {
    return withRemoteAuthStoreRead(async (store) => {
      if (!store) {
        if (revokeAll) {
          return { ok: true, revokedAll: true, revokedCount: 0, devices: [] };
        }
        return {
          ok: false,
          statusCode: 404,
          errorCode: 'device_not_found',
          error: '未找到指定设备或设备库尚未初始化。',
          devices: [],
        };
      }
      if (revokeAll) {
        const res = store.revokeAllDevices();
        const devices = store.listDevices();
        return {
          ok: true,
          revokedAll: true,
          revokedCount: Number(res?.revokedCount || 0),
          devices,
        };
      }
      const res = store.revokeDevice(deviceId);
      const devices = store.listDevices();
      if (!res || !res.revoked) {
        return {
          ok: false,
          statusCode: 404,
          errorCode: 'device_not_found',
          error: '未找到指定设备或无法吊销。',
          devices,
        };
      }
      return {
        ok: true,
        revoked: true,
        alreadyRevoked: Boolean(res.alreadyRevoked),
        device: res.device || null,
        devices,
      };
    });
  });
}

let activeBackgroundLoopHandle = null;

/**
 * Start background maintenance loops (event-loop lag check, completion sync, watchdog patrol,
 * and SQLite WAL passive checkpointing) strictly when invoked by the Sidecar runtime entrypoint.
 */
export function startThreadsBackgroundLoops({
  watchdogScheduler = createWatchdogScheduler(),
  hasActiveForegroundStateSync = () => false,
  registerExitHook = true,
} = {}) {
  let stopped = false;
  let lastEventLoopTickAt = Date.now();
  const eventLoopLagTimer = setInterval(() => {
    const now = Date.now();
    const lagMs = now - lastEventLoopTickAt - EVENT_LOOP_LAG_CHECK_MS;
    lastEventLoopTickAt = now;
    if (lagMs > EVENT_LOOP_LAG_WARN_MS) {
      logSidecarStderr(
        `[apt sidecar] WARNING: event loop lag ${lagMs}ms (>${EVENT_LOOP_LAG_WARN_MS}ms)`,
      );
    }
  }, EVENT_LOOP_LAG_CHECK_MS);
  eventLoopLagTimer.unref?.();

  // Background watcher: ensures thread completions sync back to Coordinator even when side panel is collapsed
  let completionSyncInFlight = false;
  const completionSyncTimer = setInterval(() => {
    if (
      completionSyncInFlight ||
      hasActiveForegroundStateSync() ||
      hasActiveSyncThreadsInFlight()
    ) {
      return;
    }
    completionSyncInFlight = true;
    syncThreads({
      allWorkspaces: true,
      backgroundSideEffects: true,
      skipGitInspect: true,
      compact: true,
      skipSnapshotBuild: true,
    })
      .catch((err) => {
        logSidecarStderr(
          `[apt sidecar] ERROR: background completion sync failed: ${err?.stack || err?.message || err}`,
        );
      })
      .finally(() => {
        completionSyncInFlight = false;
      });
  }, 3500);
  completionSyncTimer.unref?.();

  // Per-project non-blocking Watchdog patrol scheduler (zero LLM token idle loop)
  if (watchdogScheduler && typeof watchdogScheduler.start === 'function') {
    watchdogScheduler.start();
  }

  // Periodic non-blocking WAL PASSIVE checkpoint (every 5 minutes) to prevent unbounded -wal growth
  const walCheckpointTimer = setInterval(() => {
    try {
      checkpointStoreDb('', 'PASSIVE');
    } catch {
      // Periodic checkpoint failure is non-fatal
    }
  }, WAL_PASSIVE_CHECKPOINT_INTERVAL_MS);
  walCheckpointTimer.unref?.();

  const stop = ({ closeDb = true } = {}) => {
    void stopRemoteGateway().catch(() => {});
    if (stopped) return;
    stopped = true;
    try {
      activeSidecarControlHandle?.unlinkDescriptorSync?.();
    } catch {
      // ignore descriptor cleanup failures during shutdown
    }
    clearInterval(eventLoopLagTimer);
    clearInterval(completionSyncTimer);
    clearInterval(walCheckpointTimer);
    if (watchdogScheduler && typeof watchdogScheduler.stop === 'function') {
      watchdogScheduler.stop();
    }
    if (closeDb) {
      try {
        closeStoreDb('', { checkpoint: 'TRUNCATE' });
      } catch {
        // Shutdown checkpoint/close must not throw or affect exit code
      }
    }
  };

  if (registerExitHook) {
    process.once('exit', () => stop({ closeDb: true }));
  }

  const handle = { watchdogScheduler, stop };
  activeBackgroundLoopHandle = handle;
  return handle;
}

function shutdownBackgroundLoops() {
  if (activeBackgroundLoopHandle) {
    activeBackgroundLoopHandle.stop({ closeDb: true });
    return;
  }
  try {
    closeStoreDb('', { checkpoint: 'TRUNCATE' });
  } catch {
    // Shutdown checkpoint/close must not throw or affect exit code
  }
}

let processDiagnosticsRegistered = false;

function isMainModuleEntry() {
  const entryPath = String(process.argv?.[1] || '').trim();
  if (!entryPath) return false;
  try {
    const resolvedEntry = realpathSync(resolve(entryPath));
    const resolvedSelf = realpathSync(resolve(THIS_FILE));
    return process.platform === 'win32'
      ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedEntry === resolvedSelf;
  } catch {
    const resolvedEntry = resolve(entryPath);
    const resolvedSelf = resolve(THIS_FILE);
    return process.platform === 'win32'
      ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedEntry === resolvedSelf;
  }
}

let activeSidecarControlHandle = null;

function cleanupActiveSidecarControlSync() {
  const handle = activeSidecarControlHandle;
  activeSidecarControlHandle = null;
  if (!handle) return Promise.resolve();
  return handle.close().catch(() => {});
}

export function registerProcessDiagnostics() {
  if (processDiagnosticsRegistered) return false;
  processDiagnosticsRegistered = true;
  process.once('SIGINT', () => {
    void stopRemoteGateway().catch(() => {});
    logSidecarStderr('[apt sidecar] received SIGINT; shutting down');
    shutdownBackgroundLoops();
    void Promise.race([
      cleanupActiveSidecarControlSync(),
      new Promise((resolveWait) => setTimeout(resolveWait, 400)),
    ]).finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void stopRemoteGateway().catch(() => {});
    logSidecarStderr('[apt sidecar] received SIGTERM; shutting down');
    shutdownBackgroundLoops();
    void Promise.race([
      cleanupActiveSidecarControlSync(),
      new Promise((resolveWait) => setTimeout(resolveWait, 400)),
    ]).finally(() => process.exit(0));
  });
  process.on('uncaughtException', (err) => {
    logSidecarStderr(
      `[apt sidecar] FATAL uncaughtException: ${err?.stack || err?.message || err}`,
    );
    shutdownBackgroundLoops();
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
    logSidecarStderr(`[apt sidecar] ERROR unhandledRejection: ${detail}`);
  });
  return true;
}

const SIDECAR_META_TIMEOUT_MS = 1500;
const SIDECAR_META_POS_TTL_MS = 15_000;
const SIDECAR_META_NEG_TTL_MS = 8_000;
const SIDECAR_META_CACHE_MAX = 120;
const sidecarConvMetaCache = new Map(); // `${endpointKey}\0${convId}` -> { expiresAt, payload }
const sidecarConvMetaInFlight = new Map(); // `${endpointKey}\0${convId}` -> Promise

export function resetSidecarConversationMetadataCache() {
  sidecarConvMetaCache.clear();
  sidecarConvMetaInFlight.clear();
}

function buildSidecarConvMetadataPayload(metadata = {}, errorCode = '') {
  const safeMeta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  const payload = {
    response: {
      conversationMetadata: {
        metadata: safeMeta,
      },
    },
  };
  if (errorCode) {
    payload.error = String(errorCode);
  }
  return payload;
}

function setSidecarConvMetaCacheEntry(cacheKey, entry) {
  sidecarConvMetaCache.delete(cacheKey);
  sidecarConvMetaCache.set(cacheKey, entry);
  while (sidecarConvMetaCache.size > SIDECAR_META_CACHE_MAX) {
    const oldest = sidecarConvMetaCache.keys().next().value;
    if (oldest === undefined) break;
    sidecarConvMetaCache.delete(oldest);
  }
}

export async function getSidecarConversationMetadata(conversationId, options = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId) {
    return buildSidecarConvMetadataPayload({});
  }

  const ep = resolveLsEndpoint();
  const endpointKey = String(ep?.address || '');
  const cacheKey = `${endpointKey}\0${convId}`;
  const nowMs = Date.now();
  const forceRefresh = Boolean(options?.forceRefresh);

  if (!forceRefresh) {
    const cached = sidecarConvMetaCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      sidecarConvMetaCache.delete(cacheKey);
      sidecarConvMetaCache.set(cacheKey, cached);
      return cached.payload;
    }
    const inFlight = sidecarConvMetaInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }
  }

  const timeoutMs = resolvePositiveMs(options?.timeoutMs, SIDECAR_META_TIMEOUT_MS);
  if (!ep) {
    const emptyPayload = buildSidecarConvMetadataPayload({}, 'metadata_unavailable');
    setSidecarConvMetaCacheEntry(cacheKey, {
      expiresAt: nowMs + SIDECAR_META_NEG_TTL_MS,
      payload: emptyPayload,
    });
    return emptyPayload;
  }

  const flight = (async () => {
    const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
    let timeoutTimer = null;
    try {
      const rpcPromise = getConversation(
        convId,
        timeoutMs,
        abortCtrl ? { signal: abortCtrl.signal } : undefined,
      );
      const timeoutPromise = new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => {
          abortCtrl?.abort();
          const err = new Error(`sidecar get-conversation-metadata timed out after ${timeoutMs}ms`);
          err.code = 'ETIMEDOUT';
          reject(err);
        }, timeoutMs + 50);
        timeoutTimer.unref?.();
      });
      const res = await Promise.race([rpcPromise, timeoutPromise]);
      const conv = res?.conversation || res || null;
      if (!conv || typeof conv !== 'object' || Object.keys(conv).length === 0) {
        const emptyPayload = buildSidecarConvMetadataPayload({}, 'metadata_unavailable');
        setSidecarConvMetaCacheEntry(cacheKey, {
          expiresAt: Date.now() + SIDECAR_META_NEG_TTL_MS,
          payload: emptyPayload,
        });
        return emptyPayload;
      }
      const rawMeta =
        conv?.metadata && typeof conv.metadata === 'object' && !Array.isArray(conv.metadata)
          ? { ...conv.metadata }
          : {};
      if (!rawMeta.projectId && !rawMeta.project_id && conv?.projectId) {
        rawMeta.projectId = String(conv.projectId).trim();
      }
      const payload = buildSidecarConvMetadataPayload(rawMeta);
      setSidecarConvMetaCacheEntry(cacheKey, {
        expiresAt: Date.now() + SIDECAR_META_POS_TTL_MS,
        payload,
      });
      return payload;
    } catch {
      abortCtrl?.abort();
      const emptyPayload = buildSidecarConvMetadataPayload({}, 'metadata_unavailable');
      setSidecarConvMetaCacheEntry(cacheKey, {
        expiresAt: Date.now() + SIDECAR_META_NEG_TTL_MS,
        payload: emptyPayload,
      });
      return emptyPayload;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (sidecarConvMetaInFlight.get(cacheKey) === flight) {
        sidecarConvMetaInFlight.delete(cacheKey);
      }
    }
  })();

  if (!forceRefresh) {
    sidecarConvMetaInFlight.set(cacheKey, flight);
  }
  return flight;
}

function isAutostartSuppressed() {
  return (
    process.env.APT_SIDECAR_NO_AUTOSTART === '1' ||
    globalThis.__APT_SIDECAR_NO_AUTOSTART === true
  );
}

async function tryImportSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      return null;
    }
    throw err;
  }
}

export async function bootstrapDefaultSidecar(sdkModule = null, bootOptions = {}) {
  try {
    assertNodeSqliteRuntime('sidecar');
  } catch (err) {
    process.stderr.write(`[apt sidecar] FATAL: ${err?.message || err}\n`);
    process.exit(1);
  }

  const sdk = sdkModule || (await import('sidecar_sdk'));
  const { Response: SdkResponse, SidecarApp } = sdk;

  configureStoreDbRuntime({
    busyTimeoutMs: 750,
    slowWriteLogMs: 500,
    onSlowWrite: ({ elapsedMs, async: isAsync, attempts }) => {
      logSidecarStderr(
        `[apt sidecar] WARNING: slow SQLite write transaction (${elapsedMs}ms, async=${Boolean(isAsync)}, attempts=${attempts})`,
      );
    },
  });

  const pluginRoot = resolvePluginRoot();
  const app = new SidecarApp();
  const watchdogScheduler = createWatchdogScheduler();

  resolveLsEndpoint();

  try {
    const initialGuard = inspectPluginInstallGuard({ pluginRoot });
    if (initialGuard?.hasConflict) {
      const conflictSummary = (initialGuard.conflicts || [])
        .map((c) => `${c.dirPath} (enabled=${c.enabled})`)
        .join(', ');
      process.stderr.write(
        `[apt sidecar] WARNING: Duplicate APT / project-threads plugin install detected (${initialGuard.severity}): ${conflictSummary}\n`,
      );
    }
  } catch {
    // Non-fatal startup guard check
  }

  let startedGitSha = '';
  execFile(
    'git',
    ['rev-parse', '--short', 'HEAD'],
    { cwd: pluginRoot, encoding: 'utf8', timeout: 2000, windowsHide: true },
    (err, stdout) => {
      if (!err && stdout) {
        startedGitSha = String(stdout).trim();
      }
    },
  );

  let syncStateProbe = { hasActiveStateSync: () => false };
  const factory = registerThreadsRoutes(app, {
    pluginRoot,
    ResponseCtor: SdkResponse,
    watchdogScheduler,
    getStartedGitSha: () => startedGitSha,
    deferHostMetadataOverride: true,
    onSyncStateReady: (probe) => {
      if (probe && typeof probe.hasActiveStateSync === 'function') {
        syncStateProbe = probe;
      }
    },
  });

  const backgroundLoops = startThreadsBackgroundLoops({
    watchdogScheduler,
    hasActiveForegroundStateSync: () => syncStateProbe.hasActiveStateSync(),
  });

  if (isMainModuleEntry()) {
    registerProcessDiagnostics();
  }

  app.run();
  // Override sidecar_sdk's blocking built-in metadata handler with an async cached LS RPC route after app.run().
  factory.registerHostMetadataOverride(app);

  let controlServer = null;
  if (process.env.APT_SIDECAR_NO_AUTOSTART !== '1') {
    if (normalizeRemoteAccessConfig(loadSettings()?.remoteAccess).enabled) {
      void startOrSyncRemoteGatewayFromSettings().catch(() => {});
    }

    try {
      const stateDir = getStateDir();
      const runtimeDir = join(stateDir, 'runtime');
      const serverMeta = factory.buildServerInfo();
      controlServer = await serveSidecarControl({
        runtimeDir,
        version: serverMeta.startedVersion || '',
        apiRevision: SERVER_API_REVISION,
        bootToken: factory.bootToken,
        startedFingerprint: factory.driftMonitor?.startedFingerprint || serverMeta.diskFingerprint || '',
        pluginRootNorm: normalizePluginRootPath(pluginRoot),
        unref: true,
        checkHealth: () => {
          const db = openStoreDb(stateDir);
          db.prepare('SELECT 1').get();
          return { dbReady: true, healthy: true };
        },
        onStop: async () => {
          await stopRemoteGateway().catch(() => {});
          backgroundLoops.stop({ closeDb: false });
          try {
            closeStoreDb('', { checkpoint: 'TRUNCATE', busyTimeoutMs: 1500 });
          } catch {
            // ignore DB close failures during controlled stop
          }
        },
        onAfterStop: () => {
          if (!bootOptions?.skipProcessExit) {
            process.exit(0);
          }
        },
      });
      activeSidecarControlHandle = controlServer;
    } catch (err) {
      logSidecarStderr(
        `[apt sidecar] WARNING: failed to start runtime control server: ${err?.message || err}`,
      );
    }

    try {
      const stateDir = getStateDir();
      void maybeTriggerStartupRecovery({ pluginDir: pluginRoot, stateDir }).catch(() => {});
      const autoHotReloadTimer = setTimeout(() => {
        void runStartupAutoHotReloadIfNeeded({
          pluginRoot,
          stateDir,
          driftMonitor: factory.driftMonitor,
        }).catch(() => {});
      }, 600);
      autoHotReloadTimer.unref?.();
    } catch {
      // ignore startup recovery / auto hot-reload scheduling errors
    }
  }
  return { app, factory, backgroundLoops, controlServer };
}

if (!isAutostartSuppressed()) {
  const mainEntry = isMainModuleEntry();
  const sdkMod = await tryImportSidecarSdk();
  if (sdkMod) {
    await bootstrapDefaultSidecar(sdkMod);
  } else if (mainEntry) {
    await import('sidecar_sdk');
  }
}
