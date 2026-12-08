import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  lstat as lstatAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  realpath as realpathAsync,
} from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, normalize, posix, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  allocateAndInsertThreadInDb,
  claimCompletionSyncLocksInDb,
  claimExplicitDecisionInDb,
  claimInFlightLockInDb,
  closeStoreDb,
  countArchivedThreadsByScope,
  createDecisionInDb,
  getDbArchivedCacheStamp,
  getDbCacheStamp,
  getDbPath,
  getDbPerfStats,
  hasActiveSyncClaimInDb,
  hasAnyThreadOrDecisionInScope,
  hasScopeProjectIdConflictInDb,
  hasScopeThreadMatchingCallerInDb,
  hasThreadWithLocalSeqGloballyInDb,
  healRegistryPathsInDb,
  markCompletionSyncLocksSyncedInDb,
  markThreadReadInDb,
  mutateWatchdogThreadInDb,
  openStoreDb,
  pruneSyncClaimsInDb,
  queryActiveThreadsByScope,
  queryAllCoordinators,
  queryAllThreadPathDescriptors,
  queryArchivedDigestRowsByScope,
  queryArchivedLinkedThreadsForActiveTasks,
  queryArchivedTasksCountByScope,
  queryArchivedThreadsPage,
  queryCompletionSyncLocksByThread,
  queryCoordinatorByConversationId,
  queryCoordinatorByProjectId,
  queryCoordinatorByScope,
  queryDecisionById,
  queryDecisionsByScope,
  queryDismissedAutoDecisionsByScope,
  queryDismissedAutoDecisionsByThreadKind,
  queryDistinctScopesByProjectIdInDb,
  queryInFlightAutoDecisions,
  queryPendingDecisionsByScope,
  queryResolvedExplicitDecisionForCommit,
  queryRetiredCoordinator,
  queryScopeArchivedFingerprintInDb,
  querySequencesForScope,
  queryTaskByRefInScope,
  queryTasksByKeys,
  queryTasksByScope,
  queryThreadByConversationId,
  queryThreadById,
  queryThreadByLocalIdInScope,
  queryThreadByProjectSeqInScope,
  queryThreadProjectSeqSlotsInScope,
  queryWatchdogStateByScope,
  readRegistrySnapshotFromDb,
  releaseCompletionSyncLocksInDb,
  releaseExplicitDecisionClaimInDb,
  releaseInFlightLockInDb,
  resetDbPerfStats,
  resolveDecisionInDb,
  runInWriteTransaction,
  runInWriteTransactionAsync,
  updateCoordinatorStepCount,
  updateTaskLastDossierRefreshInDb,
  updateThreadFieldsOptimistic,
  upsertCoordinator,
  upsertDecisionInDb,
  upsertDismissedAutoDecisionInDb,
  upsertThreadInDb,
  writeRegistrySnapshotToDb,
} from './db.mjs';
import {
  assertAttachmentsSupportedByEngineAndModel,
  cancelCascadeInvocation,
  createConversation,
  deleteConversation,
  deriveTextAndQuotesFromSegments,
  detectAttachmentMagicMime,
  forceStopCascadeTree,
  formatQuotesAsMarkdown,
  formatSegmentsAsMarkdown,
  formatWorkspaceFileAttachmentsBlock,
  getAppDataDir,
  getCachedModelConfigLookup,
  getCascadeModelCatalog,
  getConversation,
  getGeminiDir,
  getModelConfigLookup,
  getProjectMetadata,
  getSelectableModels,
  getStateDir,
  getThreadContextDetail,
  getThreadGeneratorModel,
  isCascadeNotRunningError,
  isConcreteModelEnum,
  isEmptyPromptRejectionError,
  isExplicitEmptyPromptRejectionError,
  isForbiddenHostStateDirGuardActive,
  isModelRejectionError,
  listConversations,
  normalizeMessageQuotes,
  normalizeMessageSegments,
  normalizeThreadAttachmentMetadata,
  resolveAgentApiExe,
  resolveAgentApiShimTargetFile,
  resolveLsEndpoint,
  resolveModelLabelFromLookup,
  resolveProjectName,
  sanitizeAttachmentName,
  sendUserCascadeMessage,
  THREAD_ATTACHMENT_MAX_COUNT,
  THREAD_MEDIA_MAX_SERVE_BYTES,
  updateConversation,
  validateMessageSegmentsInput,
  validateThreadAttachments,
  WORKER_UPDATE_STEPS_AGENT_SPEC,
} from './ls-client.mjs';
import { remapLegacyStatePath } from './migration.mjs';
import {
  formatModelDisplay,
  hasKnownModelConflict,
  isSameModelFamily,
  isSameModelVariant,
  isTierAlias,
  sanitizeModelDisplayText,
} from './model-format.mjs';
import {
  archiveMemoryToLegacyTopic,
  assertSafeTopicFileWithinScope,
  buildDefaultMergeConventionsSection,
  buildInitialProjectMemory,
  buildLegacyV1MergeConventionsSection,
  deleteMemoryTopic,
  ensureGitExcludeSync,
  ensureProjectMemoryFile,
  evaluateIndexBudget,
  getMemoryFilePath,
  getMemoryTopicsDir,
  getTopicFilePath,
  getTopicRelativePath,
  hasMergeConventionsSection,
  inspectMemoryMigrationStatus,
  listMemoryTopics,
  MERGE_CONVENTIONS_HEADING_RE,
  MERGE_CONVENTIONS_MARKER,
  MERGE_HYGIENE_END_MARKER,
  MERGE_HYGIENE_START_MARKER,
  MERGE_HYGIENE_VERSION,
  normalizeKeywords,
  parseTopicDocument,
  parseTopicIndexTable,
  readMemoryTopic,
  readProjectMemory,
  recommendTopicsForTask,
  refreshExistingProjectMemoryHygiene,
  REPO_MEMORY_EXCLUDE_PATTERNS,
  resolveNextLegacyTopicId,
  syncMemoryFilesToWorktree,
  syncTopicIndexInThinMemory,
  THIN_INDEX_SOFT_MAX_BYTES,
  THIN_INDEX_SOFT_MAX_LINES,
  TOPIC_INDEX_END_MARKER,
  TOPIC_INDEX_START_MARKER,
  upgradeManagedMergeConventions,
  upsertTopicIndexSection,
  validateTopicId,
  withMemoryLock,
  WORKTREE_MEMORY_EXCLUDE_PATTERNS,
  writeMemoryFileAtomic,
  writeMemoryTopic,
} from './memory.mjs';
import {
  discoverSlashCatalog,
  formatSkillTriggerBlock,
  resetSlashCatalogCache,
  resolveAuthorizedSkill,
} from './slash-commands.mjs';
import {
  extractLatestAssistantText,
  extractLatestRawAssistantText,
  extractThreadCompletion,
  extractTranscriptDuration,
  extractTranscriptModel,
  extractTranscriptUsage,
  invalidateTranscriptActivity,
  parseThreadTranscript,
  peekLiveActivity,
} from './transcript.mjs';
import {
  buildClearedWatchdogEntry,
  buildWatchdogBoardSummary,
  describeStallReason,
  formatWatchdogDuration,
  getThreadWatchdogSummary,
  hasWatchdogOverrides,
  normalizeWatchdogConfig,
  resolveEffectiveWatchdogConfig,
  snoozeThreadWatchdogInReg,
} from './watchdog.mjs';
import {
  archiveExternalCodexSessionsInStore,
  archiveExternalSessionsInStore,
  assertClaudeWorktreeAvailableForFollowUp,
  assertCodexWorktreeAvailableForFollowUp,
  buildProjectPathMatcher,
  CLAUDE_BUILTIN_MODELS,
  CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
  CLAUDE_DOCS_URL,
  CLAUDE_EFFORT_SET,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  CLAUDE_PERMISSION_MODE_SET,
  CLAUDE_SSH_DEFAULTS,
  CLAUDE_SSH_SERIAL_LOCK_TTL_MS,
  CLAUDE_TRANSPORT_SET,
  CLAUDE_WORKTREE_PERMISSION_MODES,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
  collectGitWorktreePathsFromDotGit,
  createClaudeEngineAdapter,
  createCodexEngineAdapter,
  discoverExternalClaudeSessionsAsync,
  discoverExternalCodexSessions,
  discoverExternalCodexSessionsAsync,
  formatClaudeModelDisplay,
  formatCodexModelDisplay,
  getDefaultClaudeAdapter,
  getDefaultCodexAdapter,
  getEngineCapabilities,
  getThreadEngineType,
  installCodexCli,
  isClaudeThreadProcessRunning,
  isCodexThreadProcessRunning,
  isValidExternalClaudeSessionId,
  listArchivedExternalCodexSessions,
  listArchivedExternalSessions,
  loadExternalClaudeSessionDetailAsync,
  loadExternalCodexSessionDetail,
  loadExternalCodexSessionDetailAsync,
  mapLocalPathToRemotePosix,
  normalizeClaudeSshConfig,
  normalizeClaudeSshHostKey,
  normalizeEngineType,
  normalizeExternalSessionEngine,
  packStdinReviewPayload,
  parseClaudeModelAndEffort,
  probeClaudeEnvironment,
  probeCodexEnvironment,
  resetClaudeProbeCache,
  resetCodexProbeCache,
  resetExternalClaudeSessionsCache,
  resetExternalCodexSessionsCache,
  resolveClaudeCompactLimit,
  resolveExternalClaudeSessionSummariesByIdsAsync,
  resolveExternalCodexSessionSummariesByIds,
  resolveExternalCodexSessionSummariesByIdsAsync,
  resolveGitRepoRootPureFs,
  unarchiveExternalCodexSessionsInStore,
  unarchiveExternalSessionsInStore,
  validateClaudeEffort,
  validateClaudeModelSlug,
  validateClaudePermissionMode,
  validateClaudeSessionId,
  validateClaudeSshConfigPatch,
  validateClaudeSshHost,
  validateReviewContextInput,
} from './engines/index.mjs';
import {
  CLAUDE_MODEL_SLUG_RE,
  CLAUDE_SESSION_ID_RE,
  readClaudeSettingsSummary,
  resolveClaudeModelsCatalog,
} from './engines/claude-client.mjs';
import {
  extractClaudeThreadCompletion,
  getClaudeEventsPath,
  getClaudeRunDir,
  loadClaudeEvents,
  peekClaudeLiveActivity,
  readClaudeTurnStderrTail,
} from './engines/claude-events.mjs';
import {
  CODEX_EFFORT_SET,
  CODEX_MODEL_SLUG_RE,
  CODEX_SANDBOX_MODE_SET,
  CODEX_SESSION_ID_RE,
  getCodexHome,
  readCodexConfigSummary,
  validateCodexModelSlug,
} from './engines/codex-client.mjs';
import {
  extractCodexThreadCompletion,
  getCodexEventsPath,
  getCodexRunDir,
  loadCodexEvents,
  peekCodexLiveActivity,
  readCodexTurnStderrTail,
} from './engines/codex-events.mjs';
import { loadCodexRolloutUsageBySessionIdAsync } from './engines/codex-external-sessions.mjs';
import {
  appendDeterministicDossierTimelineEvent,
  buildDossierCandidatePreview,
  buildDossierReviewSummary,
  buildStateTasksPayload as buildStateTasksPayloadCore,
  cleanupTaskDossierDraftFiles,
  cloneTasksMap,
  computeDossierContentSha256,
  createTaskService,
  DOSSIER_AUTO_REFRESH_DEFAULTS,
  DOSSIER_AUTO_REFRESH_LIMITS,
  DOSSIER_AUTO_REFRESH_MODES,
  extractDossierBlockFromText,
  formatLocalTaskId,
  getTaskDisplayId,
  hasDossierAutoRefreshOverrides,
  isFilesystemPathKey,
  isSameScopeKey,
  isTaskDossierRefreshThread,
  isUnifiedLocalTaskId,
  linkDispatchedThreadInReg,
  mapWithConcurrency,
  mergeDossierAutoRefreshPatch,
  nextIsoAfter,
  normalizeDossierAutoRefreshConfig,
  normalizeDossierTriggerSource,
  normalizeKey,
  normalizeScopeKeyForMatch,
  normalizeTaskBriefPath,
  normalizeTaskDocs,
  normalizeTaskRecord,
  normalizeTaskRoadmapSummary,
  normalizeTaskScopeKey,
  normalizeTaskSeqsMap,
  parseDossierRequireReviewFlag,
  parseStrictWorkspaceInput,
  parseUnifiedLocalTaskSeq,
  readTaskDossierPendingDraft,
  resolveEffectiveDossierAutoRefreshConfig,
  resolveSafeWorkspaceFilePath,
  resolveScopedTaskTarget,
  resolveTaskDossierLocation,
  TASK_DOSSIER_MAX_BYTES,
  THREAD_PURPOSE_TASK_DOSSIER_REFRESH,
  updateTaskDossierSection,
  uriToPath,
  validateDossierAutoRefreshPatchInput,
  writeTaskDossierPendingDraft,
} from './tasks.mjs';

export {
  archiveMemoryToLegacyTopic,
  assertSafeTopicFileWithinScope,
  buildDefaultMergeConventionsSection,
  buildLegacyV1MergeConventionsSection,
  deleteMemoryTopic,
  ensureGitExcludeSync,
  ensureProjectMemoryFile,
  evaluateIndexBudget,
  getMemoryFilePath,
  getMemoryTopicsDir,
  getTopicFilePath,
  getTopicRelativePath,
  hasMergeConventionsSection,
  inspectMemoryMigrationStatus,
  listMemoryTopics,
  MERGE_CONVENTIONS_MARKER,
  MERGE_HYGIENE_END_MARKER,
  MERGE_HYGIENE_START_MARKER,
  MERGE_HYGIENE_VERSION,
  normalizeKeywords,
  parseTopicDocument,
  parseTopicIndexTable,
  readMemoryTopic,
  readProjectMemory,
  recommendTopicsForTask,
  refreshExistingProjectMemoryHygiene,
  REPO_MEMORY_EXCLUDE_PATTERNS,
  resolveNextLegacyTopicId,
  syncMemoryFilesToWorktree,
  syncTopicIndexInThinMemory,
  THIN_INDEX_SOFT_MAX_BYTES,
  THIN_INDEX_SOFT_MAX_LINES,
  TOPIC_INDEX_END_MARKER,
  TOPIC_INDEX_START_MARKER,
  upgradeManagedMergeConventions,
  upsertTopicIndexSection,
  validateTopicId,
  WORKTREE_MEMORY_EXCLUDE_PATTERNS,
  writeMemoryTopic,
  discoverSlashCatalog,
  resetSlashCatalogCache,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
  CLAUDE_DOCS_URL,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  getEngineCapabilities,
  getThreadEngineType,
  installCodexCli,
  isClaudeThreadProcessRunning,
  isCodexThreadProcessRunning,
  normalizeEngineType,
  probeClaudeEnvironment,
  probeCodexEnvironment,
  resetClaudeProbeCache,
  resetCodexProbeCache,
  resetExternalClaudeSessionsCache,
  resetExternalCodexSessionsCache,
  appendDeterministicDossierTimelineEvent,
  DOSSIER_AUTO_REFRESH_DEFAULTS,
  DOSSIER_AUTO_REFRESH_LIMITS,
  DOSSIER_AUTO_REFRESH_MODES,
  formatLocalTaskId,
  getTaskDisplayId,
  hasDossierAutoRefreshOverrides,
  isSameScopeKey,
  isTaskDossierRefreshThread,
  isUnifiedLocalTaskId,
  normalizeDossierAutoRefreshConfig,
  normalizeDossierTriggerSource,
  normalizeKey,
  parseDossierRequireReviewFlag,
  parseUnifiedLocalTaskSeq,
  previewClaudeSshReviewContextForScope,
  resolveClaudeProbeContextForScope,
  resolveEffectiveDossierAutoRefreshConfig,
  THREAD_PURPOSE_TASK_DOSSIER_REFRESH,
  uriToPath,
};

const PROCESS_BOOT_ISO = new Date().toISOString();
const seenRunningThreadIds = new Set();
const codexSendInFlightThreads = new Set();
const claudeSendInFlightThreads = new Set();
const autoCleanupInFlight = new Set();
const autoSyncInFlight = new Set();
const SYNC_THREADS_INFLIGHT_STALE_MS = 30_000;
const syncThreadsInFlight = new Map(); // syncSig -> { promise, startedAt }

export function hasActiveSyncThreadsInFlight() {
  const now = Date.now();
  for (const entry of syncThreadsInFlight.values()) {
    if (entry && now - entry.startedAt < SYNC_THREADS_INFLIGHT_STALE_MS) {
      return true;
    }
  }
  return false;
}
const LEGACY_TOPIC_ID_RE = /^legacy(?:-[a-z0-9]+)*$/i;
const SPLIT_LEGACY_DEDUP_WINDOW_MS = 10_000;
const splitLegacyInFlight = new Set(); // `${scopeKey}|${coordId}|${topicId}`
const splitLegacyRecentSent = new Map(); // `${scopeKey}|${coordId}|${topicId}` -> sentAtMs
const createAndRebindInFlight = new Set(); // `${stateDir}|${normScopeKey}`

const WORKTREE_ADD_TIMEOUT_MS = 120_000;

const REGISTRY_FILE = () => join(getStateDir(), 'registry.json');
const SETTINGS_FILE = () => join(getStateDir(), 'settings.json');

const UI_LANGUAGE_CANONICAL = new Map([
  ['auto', 'auto'],
  ['zh-cn', 'zh-CN'],
  ['zh-tw', 'zh-TW'],
  ['en', 'en'],
]);
const EXPLICIT_UI_LOCALES = new Set(['zh-CN', 'zh-TW', 'en']);
let localeCache = { key: '', locale: 'en', detectedLocale: 'en', uiLanguage: 'auto' };

export function resetAppLocaleCache() {
  localeCache = { key: '', locale: 'en', detectedLocale: 'en', uiLanguage: 'auto' };
}

function normalizeUiLanguage(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return UI_LANGUAGE_CANONICAL.get(trimmed.toLowerCase()) || '';
}

export function validateUiLanguageInput(raw) {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: 'Invalid uiLanguage: expected one of "auto", "zh-CN", "zh-TW", or "en".',
    };
  }
  const normalized = normalizeUiLanguage(raw);
  if (!normalized) {
    return {
      ok: false,
      error: `Invalid uiLanguage "${raw}". Expected one of "auto", "zh-CN", "zh-TW", or "en".`,
    };
  }
  return { ok: true, value: normalized };
}

function normalizeLocaleTag(raw) {
  const s = String(raw || '').trim();
  if (!s || /unspecified|auto|default/i.test(s)) return '';
  const cleaned = s.replace(/^(?:language|locale)[-_]/i, '');
  if (/^zh[-_](tw|hk|mo|hant)|traditional\s*chinese|繁體|繁体/i.test(cleaned)) return 'zh-TW';
  if (/^zh|simplified\s*chinese|简体/i.test(cleaned)) return 'zh-CN';
  if (/^en|english/i.test(cleaned)) return 'en';
  return '';
}

function safeFileStamp(p) {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

function detectHostLocaleFromFiles(appConfigPath, ptSettingsPath) {
  let powertoolsPluginEnabled = true;
  let detected = '';

  if (existsSync(appConfigPath)) {
    try {
      const raw = readFileSync(appConfigPath, 'utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      if (parsed) {
        const appLang =
          parsed?.userSettings?.language ||
          parsed?.userSettings?.locale ||
          parsed?.userSettings?.displayLanguage ||
          parsed?.language ||
          parsed?.locale ||
          '';
        detected = normalizeLocaleTag(appLang);
        if (parsed?.plugins?.['agy-powertools']?.enabled === false) {
          powertoolsPluginEnabled = false;
        }
      } else {
        const m = raw.match(/"(?:language|locale)"\s*:\s*"([^"]+)"/);
        if (m) detected = normalizeLocaleTag(m[1]);
      }
    } catch {
      // Ignore read errors
    }
  }

  if (!detected && powertoolsPluginEnabled && existsSync(ptSettingsPath)) {
    try {
      const pt = JSON.parse(readFileSync(ptSettingsPath, 'utf8'));
      if (pt?.enabled !== false && pt?.language) {
        detected = normalizeLocaleTag(pt.language);
      }
    } catch {
      // Ignore read errors
    }
  }

  return detected || 'en';
}

function readUiLanguageFromSettingsFile(settingsPath) {
  if (!settingsPath || !existsSync(settingsPath)) return 'auto';
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    return normalizeUiLanguage(parsed?.uiLanguage) || 'auto';
  } catch {
    return 'auto';
  }
}

export function resolveAppLocaleState() {
  const geminiDir = getGeminiDir();
  const appDataDir = getAppDataDir();
  const settingsPath = SETTINGS_FILE();
  const appConfigPath = join(geminiDir, 'config', 'config.json');
  const ptSettingsPath = join(appDataDir, 'plugin_data', 'agy-powertools', 'settings.json');

  const stamp = `${settingsPath}:${safeFileStamp(settingsPath)}|${appConfigPath}:${safeFileStamp(appConfigPath)}|${ptSettingsPath}:${safeFileStamp(ptSettingsPath)}`;
  if (localeCache.key === stamp) {
    return {
      locale: localeCache.locale,
      detectedLocale: localeCache.detectedLocale,
      uiLanguage: localeCache.uiLanguage,
    };
  }

  const uiLanguage = readUiLanguageFromSettingsFile(settingsPath);
  const detectedLocale = detectHostLocaleFromFiles(appConfigPath, ptSettingsPath);
  const finalLocale = EXPLICIT_UI_LOCALES.has(uiLanguage) ? uiLanguage : detectedLocale || 'en';
  localeCache = {
    key: stamp,
    locale: finalLocale,
    detectedLocale: detectedLocale || 'en',
    uiLanguage,
  };
  return {
    locale: localeCache.locale,
    detectedLocale: localeCache.detectedLocale,
    uiLanguage: localeCache.uiLanguage,
  };
}

export function resolveDetectedHostLocale() {
  return resolveAppLocaleState().detectedLocale;
}

export function resolveAppLocale() {
  return resolveAppLocaleState().locale;
}

function writeJsonFileAtomic(file, data) {
  const parent = dirname(file);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
  const payload = JSON.stringify(data, null, 2);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, payload, 'utf8');
    renameSync(tmp, file);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore tmp cleanup errors
    }
    writeFileSync(file, payload, 'utf8');
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

let registryWriteDepth = 0;

function refreshRegistryReadCacheAfterWrite(db, stateDir, reg) {
  if (!db || !reg || typeof reg !== 'object') return;
  const dbFile = getDbPath(stateDir);
  const writtenStamp = getDbCacheStamp(db, stateDir);
  if (writtenStamp) {
    registryReadCache = {
      file: dbFile,
      stamp: writtenStamp,
      reg: cloneRegistrySnapshot(reg),
    };
  }
}

export function mutateRegistry(mutator) {
  const stateDir = getStateDir();
  const db = openStoreDb(stateDir);
  let result;
  let savedReg = null;
  registryWriteDepth += 1;
  try {
    result = runInWriteTransaction(db, () => {
      const reg = loadRegistry({ bypassCache: true });
      const res = mutator(reg);
      saveRegistry(reg);
      savedReg = reg;
      return res;
    });
  } finally {
    registryWriteDepth -= 1;
  }
  if (registryWriteDepth === 0 && savedReg) {
    refreshRegistryReadCacheAfterWrite(db, stateDir, savedReg);
  }
  return result;
}

function emptyRegistry() {
  return {
    version: 1,
    seq: 0,
    decisionSeq: 0,
    projectSeqs: {},
    taskSeqs: {},
    coordinators: {},
    threads: {},
    tasks: {},
    decisions: {},
    dismissedAutoDecisions: {},
    watchdogState: {},
  };
}

const UNIFIED_LOCAL_ID_RE = /^thr-(\d+)$/i;
const INTERNAL_SCOPED_THREAD_ID_RE = /^pt-[a-f0-9]+-/i;

function parsePositiveSeq(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export function formatLocalThreadId(projectSeq) {
  const n = parsePositiveSeq(projectSeq);
  return n > 0 ? `thr-${String(n).padStart(3, '0')}` : '';
}

export function parseUnifiedLocalThreadSeq(raw) {
  const m = UNIFIED_LOCAL_ID_RE.exec(String(raw || '').trim());
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export function isUnifiedLocalThreadId(raw) {
  return parseUnifiedLocalThreadSeq(raw) > 0;
}

export function getThreadDisplayId(t) {
  if (!t || typeof t !== 'object') return '';
  const rawLocal = String(t.localId || '').trim();
  const localNum = parseUnifiedLocalThreadSeq(rawLocal);
  if (localNum > 0) {
    return formatLocalThreadId(localNum);
  }
  const rawDisplay = String(t.displayId || '').trim();
  const displayNum = parseUnifiedLocalThreadSeq(rawDisplay);
  if (displayNum > 0) {
    return formatLocalThreadId(displayNum);
  }
  const rawTid = String(t.threadId || '').trim();
  if (rawTid && !INTERNAL_SCOPED_THREAD_ID_RE.test(rawTid)) {
    return rawTid;
  }
  const seq = parsePositiveSeq(t.projectSeq);
  if (seq > 0) {
    return formatLocalThreadId(seq);
  }
  return rawLocal || rawDisplay || rawTid;
}

/**
 * Return true when an archived thread still references a worktree directory pending cleanup.
 * @param {object|null|undefined} th
 * @returns {boolean}
 */
export function hasPendingCleanupWorktree(th) {
  return Boolean(
    th &&
      th.archived &&
      String(th.worktreePath || '').trim() &&
      th.git?.exists !== false,
  );
}

function normalizeProjectSeqsMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const normKey = normalizeScopeKeyForMatch(k);
    const seq = parsePositiveSeq(v);
    if (!normKey || seq <= 0) continue;
    if (!out[normKey] || seq > out[normKey]) {
      out[normKey] = seq;
    }
  }
  return out;
}

function extractThreadNumericId(threadId) {
  const m = /^thr-(\d+)$/i.exec(String(threadId || '').trim());
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

function computeScopeProjectSeqMapFromSlots(slots = []) {
  const seqByThreadId = new Map();
  if (!Array.isArray(slots) || slots.length === 0) {
    return { seqByThreadId, maxSeq: 0 };
  }

  const used = new Set();
  let maxSeq = 0;
  const missing = [];

  for (const t of slots) {
    const tid = String(t?.threadId || t?.thread_id || '').trim();
    if (!tid) continue;
    const explicit = parsePositiveSeq(t.projectSeq ?? t.project_seq);
    if (explicit > 0) {
      seqByThreadId.set(tid, explicit);
      used.add(explicit);
      if (explicit > maxSeq) maxSeq = explicit;
    } else {
      missing.push({
        threadId: tid,
        createdAt: String(t.createdAt ?? t.created_at ?? ''),
      });
    }
  }

  if (missing.length > 0) {
    missing.sort((a, b) => {
      const ta = String(a.createdAt || '');
      const tb = String(b.createdAt || '');
      if (ta !== tb) return ta.localeCompare(tb);
      const na = extractThreadNumericId(a.threadId);
      const nb = extractThreadNumericId(b.threadId);
      if (na !== nb) return na - nb;
      return String(a.threadId || '').localeCompare(String(b.threadId || ''));
    });
    let nextCand = 1;
    for (const t of missing) {
      while (used.has(nextCand)) nextCand++;
      seqByThreadId.set(t.threadId, nextCand);
      used.add(nextCand);
      if (nextCand > maxSeq) maxSeq = nextCand;
      nextCand++;
    }
  }

  return { seqByThreadId, maxSeq };
}

function computeScopeProjectSeqMap(reg, workspaceKey) {
  const normScope = normalizeScopeKeyForMatch(workspaceKey);
  if (!normScope) {
    return { seqByThreadId: new Map(), maxSeq: 0 };
  }

  if (reg?.__isDbScopeContext) {
    if (!reg.__scopeSeqSlots) reg.__scopeSeqSlots = new Map();
    if (!reg.__scopeSeqSlots.has(normScope)) {
      const db = reg.__db || openStoreDb();
      reg.__scopeSeqSlots.set(normScope, queryThreadProjectSeqSlotsInScope(db, normScope));
    }
    return computeScopeProjectSeqMapFromSlots(reg.__scopeSeqSlots.get(normScope));
  }

  if (!reg?.threads || typeof reg.threads !== 'object') {
    return { seqByThreadId: new Map(), maxSeq: 0 };
  }

  const scopeThreads = Object.values(reg.threads).filter(
    (t) => t && typeof t === 'object' && t.threadId && isSameScopeKey(t.workspaceKey, normScope),
  );
  return computeScopeProjectSeqMapFromSlots(scopeThreads);
}

function getEffectiveThreadProjectSeq(t, reg, scopeMapCache = null) {
  if (!t || typeof t !== 'object') return 0;
  const explicit = parsePositiveSeq(t.projectSeq);
  if (explicit > 0) return explicit;
  const normScope = normalizeScopeKeyForMatch(t.workspaceKey);
  if (!normScope || !reg) return 0;
  let computed = scopeMapCache?.get(normScope);
  if (!computed) {
    computed = computeScopeProjectSeqMap(reg, normScope);
    scopeMapCache?.set(normScope, computed);
  }
  return computed.seqByThreadId.get(t.threadId) || 0;
}

function decorateThreadRecord(t, reg, scopeMapCache = null) {
  if (!t || typeof t !== 'object') return t;
  const seq = getEffectiveThreadProjectSeq(t, reg, scopeMapCache);
  const explicit = parsePositiveSeq(t.projectSeq);
  const effectiveSeq = seq > 0 ? seq : explicit;
  const probeRecord =
    effectiveSeq > 0 && !explicit ? { ...t, projectSeq: effectiveSeq } : t;
  const displayId = getThreadDisplayId(probeRecord);
  const cleanDisplay = t.modelDisplayName
    ? sanitizeModelDisplayText(t.modelDisplayName)
    : '';
  const displayPatch = t.modelDisplayName ? { modelDisplayName: cleanDisplay } : {};
  // Lightweight disk check only for archived threads with non-empty worktreePath (zero LS/Git overhead)
  const archivedWtPath = t.archived ? String(t.worktreePath || '').trim() : '';
  const archivedMissingGitPatch =
    archivedWtPath && t.git?.exists !== false && !existsSync(archivedWtPath)
      ? {
          git: {
            ...(t.git && typeof t.git === 'object' ? t.git : {}),
            exists: false,
          },
        }
      : null;
  const engine = getThreadEngineType(t);
  const engineCapabilities = getEngineCapabilities({ ...t, engine });
  const rawTaskId = String(t.taskId || '').trim();
  const linkedTask =
    rawTaskId && reg?.tasks && typeof reg.tasks === 'object' ? reg.tasks[rawTaskId] || null : null;
  const sameTaskScope = Boolean(
    !linkedTask ||
      !t.workspaceKey ||
      !linkedTask.workspaceKey ||
      isSameScopeKey(t.workspaceKey, linkedTask.workspaceKey),
  );
  const taskId = sameTaskScope ? rawTaskId : '';
  const taskLocalId = taskId && linkedTask ? getTaskDisplayId(linkedTask) || '' : '';
  if (effectiveSeq > 0) {
    const resolvedDisplayId = displayId || formatLocalThreadId(effectiveSeq);
    return {
      ...t,
      ...displayPatch,
      ...(archivedMissingGitPatch || {}),
      engine,
      engineCapabilities,
      taskId,
      taskLocalId,
      projectSeq: effectiveSeq,
      localId: resolvedDisplayId,
      displayId: resolvedDisplayId,
    };
  }
  return displayId
    ? {
        ...t,
        ...displayPatch,
        ...(archivedMissingGitPatch || {}),
        engine,
        engineCapabilities,
        taskId,
        taskLocalId,
        localId: displayId,
        displayId,
      }
    : {
        ...t,
        ...displayPatch,
        ...(archivedMissingGitPatch || {}),
        engine,
        engineCapabilities,
        taskId,
        taskLocalId,
      };
}

function buildTaskSnippet(taskPrompt, maxLen = 160) {
  const raw = String(taskPrompt || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/^(?:任务目标|任務目標|Task\s+Objective|Objective|Goal)\s*[:：\-—]?\s*/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return '';
  const cap = Math.max(40, Number(maxLen) || 160);
  return cleaned.length > cap ? `${cleaned.slice(0, cap - 1)}…` : cleaned;
}

function toCompactThreadRecord(decorated) {
  if (!decorated || typeof decorated !== 'object') return decorated;
  const out = { ...decorated };
  if ('taskPrompt' in out) {
    out.taskSnippet = out.taskSnippet || buildTaskSnippet(out.taskPrompt);
    delete out.taskPrompt;
  } else if (out.taskSnippet) {
    out.taskSnippet = buildTaskSnippet(out.taskSnippet);
  }
  if (out.codex && typeof out.codex === 'object') {
    const compactCodex = { ...out.codex };
    delete compactCodex.events;
    delete compactCodex.rawEvents;
    delete compactCodex.items;
    if (typeof compactCodex.lastError === 'string' && compactCodex.lastError.length > 600) {
      compactCodex.lastError = compactCodex.lastError.slice(0, 600);
    }
    out.codex = compactCodex;
  }
  if (out.claude && typeof out.claude === 'object') {
    const compactClaude = { ...out.claude };
    if (compactClaude.ssh && typeof compactClaude.ssh === 'object') {
      compactClaude.ssh = { ...compactClaude.ssh };
    }
    delete compactClaude.events;
    delete compactClaude.rawEvents;
    delete compactClaude.items;
    if (typeof compactClaude.lastError === 'string' && compactClaude.lastError.length > 600) {
      compactClaude.lastError = compactClaude.lastError.slice(0, 600);
    }
    out.claude = compactClaude;
  }
  delete out.pendingUserMessages;
  delete out.reboundBaselineStepIndex;
  delete out.reboundBaselineAt;
  delete out.acknowledgedStepIndex;
  delete out.lastSyncedStepIndex;
  return out;
}

function computeArchivedDigest(archivedThreads = []) {
  const list = Array.isArray(archivedThreads) ? archivedThreads : [];
  if (list.length === 0) return '0:empty';
  const sorted = [...list].sort((a, b) =>
    String(a?.threadId || '').localeCompare(String(b?.threadId || '')),
  );
  const hash = createHash('sha1');
  for (const t of sorted) {
    if (!t || typeof t !== 'object') continue;
    const wtPath = String(t.worktreePath || '').trim();
    const wtExists = Boolean(wtPath && t.git?.exists !== false && existsSync(wtPath));
    hash.update(
      [
        t.threadId || '',
        t.localId || '',
        t.projectSeq || 0,
        t.updatedAt || '',
        t.title || '',
        t.lastSummary || '',
        t.completionSummary || '',
        t.taskSnippet || buildTaskSnippet(t.taskPrompt),
        t.branch || '',
        wtPath,
        t.git?.exists !== false ? 1 : 0,
        wtExists ? 1 : 0,
        t.git?.lastCommit || '',
        t.git?.aheadCount || 0,
        t.git?.dirtyCount || 0,
        Boolean(t.git?.merged),
        t.git?.mergeMethod || '',
        t.pushedToCoordinatorAt || '',
        t.notifiedCoordinatorAt || '',
        t.engine || '',
        t.modelDisplayName || '',
        t.usage?.totalTokens || 0,
        t.duration?.totalMs ?? '',
        t.duration?.frozenAt || '',
        t.bucket || '',
        t.taskId || '',
        t.taskLocalId || '',
      ].join('\x00'),
    );
    hash.update('\n');
  }
  return `${sorted.length}:${hash.digest('hex').slice(0, 16)}`;
}

function computeScopeMaxUsedThreadNum(reg, workspaceKey) {
  const normScope = normalizeScopeKeyForMatch(workspaceKey);
  if (!normScope || !reg?.threads || typeof reg.threads !== 'object') {
    return { maxUsedNum: 0, threadCount: 0 };
  }
  const scopeThreads = Object.values(reg.threads).filter(
    (t) => t && typeof t === 'object' && t.threadId && isSameScopeKey(t.workspaceKey, normScope),
  );
  let maxUsedNum = 0;
  for (const t of scopeThreads) {
    const seq = parsePositiveSeq(t.projectSeq);
    if (seq > maxUsedNum) maxUsedNum = seq;
    const localNum = parseUnifiedLocalThreadSeq(t.localId);
    if (localNum > 0) {
      if (localNum > maxUsedNum) maxUsedNum = localNum;
    } else {
      // Legacy thread (pre-Issue-#12, no unified thr-NNN localId): never collide with its historical thr-NNN
      const legacyNum = parseUnifiedLocalThreadSeq(t.threadId);
      if (legacyNum > maxUsedNum) maxUsedNum = legacyNum;
    }
  }
  return { maxUsedNum, threadCount: scopeThreads.length };
}

function allocateNextProjectSeqInReg(reg, workspaceKey) {
  const normScope = normalizeScopeKeyForMatch(workspaceKey);
  if (!normScope) return 0;
  if (!reg.projectSeqs || typeof reg.projectSeqs !== 'object' || Array.isArray(reg.projectSeqs)) {
    reg.projectSeqs = {};
  }
  const normalized = normalizeProjectSeqsMap(reg.projectSeqs);
  const storedVal = normalized[normScope] || 0;
  const { maxSeq } = computeScopeProjectSeqMap(reg, normScope);
  const { maxUsedNum, threadCount } = computeScopeMaxUsedThreadNum(reg, normScope);
  const nextSeq = Math.max(storedVal, maxSeq, maxUsedNum, threadCount) + 1;
  normalized[normScope] = nextSeq;
  reg.projectSeqs = normalized;
  return nextSeq;
}

function allocateInternalThreadKeyInReg(reg, workspaceKey, localId, reservedSeq) {
  const normScope = normalizeScopeKeyForMatch(workspaceKey) || '__global__';
  const scopeHash = createHash('sha1').update(normScope).digest('hex').slice(0, 8);
  const idPart = localId || `thr-${String(reservedSeq || 1).padStart(3, '0')}`;
  const base = `pt-${scopeHash}-${idPart}`;
  if (!reg?.threads || !reg.threads[base]) return base;
  let suffix = Math.max(2, Number(reservedSeq) || 2);
  while (reg.threads[`${base}-${suffix}`]) suffix++;
  return `${base}-${suffix}`;
}

function inferMaxDecisionSeq(decisionsMap) {
  let maxSeq = 0;
  if (!decisionsMap || typeof decisionsMap !== 'object') return 0;
  for (const key of Object.keys(decisionsMap)) {
    const m = /^dec-(\d+)$/i.exec(String(key || '').trim());
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return maxSeq;
}

const POLLUTED_PLUGIN_RE = /\.gemini[\\/]+config[\\/]+plugins[\\/]+(?:project-threads|apt)/i;

function isPollutedCoordinatorEntry(key, coord) {
  const k = String(key || '');
  if (POLLUTED_PLUGIN_RE.test(k)) return true;
  if (coord && typeof coord === 'object') {
    if (POLLUTED_PLUGIN_RE.test(String(coord.key || ''))) return true;
    if (POLLUTED_PLUGIN_RE.test(String(coord.workspacePath || ''))) return true;
    if (POLLUTED_PLUGIN_RE.test(String(coord.repoRoot || ''))) return true;
    if (POLLUTED_PLUGIN_RE.test(String(coord.memoryPath || ''))) return true;
  }
  return false;
}

let registryReadCache = null; // { file, stamp, reg }
let registryDiskReads = 0;
let registryCacheHits = 0;

function cloneThreadRecordForCache(t) {
  if (!t || typeof t !== 'object') return t;
  return {
    ...t,
    ...(t.git && typeof t.git === 'object' ? { git: { ...t.git } } : {}),
    ...(t.codex && typeof t.codex === 'object' ? { codex: { ...t.codex } } : {}),
    ...(t.claude && typeof t.claude === 'object'
      ? {
          claude: {
            ...t.claude,
            ...(t.claude.ssh && typeof t.claude.ssh === 'object'
              ? {
                  ssh: {
                    ...t.claude.ssh,
                    ...(Array.isArray(t.claude.ssh.pathMappings)
                      ? {
                          pathMappings: t.claude.ssh.pathMappings.map((m) =>
                            m && typeof m === 'object' ? { ...m } : m,
                          ),
                        }
                      : {}),
                    ...(t.claude.ssh.reviewContext && typeof t.claude.ssh.reviewContext === 'object'
                      ? {
                          reviewContext: {
                            ...t.claude.ssh.reviewContext,
                            ...(Array.isArray(t.claude.ssh.reviewContext.files)
                              ? { files: [...t.claude.ssh.reviewContext.files] }
                              : {}),
                          },
                        }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(t.engineCapabilities && typeof t.engineCapabilities === 'object'
      ? { engineCapabilities: { ...t.engineCapabilities } }
      : {}),
    ...(t.usage && typeof t.usage === 'object' ? { usage: { ...t.usage } } : {}),
    ...(t.duration && typeof t.duration === 'object' ? { duration: { ...t.duration } } : {}),
    ...(t.activeToolObj && typeof t.activeToolObj === 'object'
      ? { activeToolObj: { ...t.activeToolObj } }
      : {}),
    ...(t.stepsProgress && typeof t.stepsProgress === 'object'
      ? { stepsProgress: { ...t.stepsProgress } }
      : {}),
    ...(Array.isArray(t.stepsList)
      ? { stepsList: t.stepsList.map((s) => (s && typeof s === 'object' ? { ...s } : s)) }
      : {}),
    ...(Array.isArray(t.pendingUserMessages)
      ? {
          pendingUserMessages: t.pendingUserMessages.map((p) =>
            p && typeof p === 'object'
              ? {
                  ...p,
                  ...(Array.isArray(p.quotes)
                    ? { quotes: p.quotes.map((q) => (q && typeof q === 'object' ? { ...q } : q)) }
                    : {}),
                  ...(Array.isArray(p.segments)
                    ? { segments: p.segments.map((s) => (s && typeof s === 'object' ? { ...s } : s)) }
                    : {}),
                  ...(Array.isArray(p.attachments)
                    ? {
                        attachments: p.attachments.map((a) =>
                          a && typeof a === 'object' ? { ...a } : a,
                        ),
                      }
                    : {}),
                }
              : p,
          ),
        }
      : {}),
    ...(t.pendingModelSwitch && typeof t.pendingModelSwitch === 'object'
      ? { pendingModelSwitch: { ...t.pendingModelSwitch } }
      : {}),
  };
}

function cloneRegistrySnapshot(reg) {
  if (!reg || typeof reg !== 'object') return emptyRegistry();
  const threads = {};
  for (const [k, v] of Object.entries(reg.threads || {})) {
    threads[k] = cloneThreadRecordForCache(v);
  }
  return {
    version: 1,
    seq: Number(reg.seq) || 0,
    decisionSeq: Number(reg.decisionSeq) || 0,
    projectSeqs: structuredClone(reg.projectSeqs || {}),
    taskSeqs: structuredClone(reg.taskSeqs || {}),
    coordinators: structuredClone(reg.coordinators || {}),
    threads,
    tasks: cloneTasksMap(reg.tasks),
    decisions: structuredClone(reg.decisions || {}),
    dismissedAutoDecisions: structuredClone(reg.dismissedAutoDecisions || {}),
    inFlightAutoDecisions: structuredClone(reg.inFlightAutoDecisions || {}),
    watchdogState: structuredClone(reg.watchdogState || {}),
  };
}

export function loadRegistry({ bypassCache = false } = {}) {
  const stateDir = getStateDir();
  const dbFile = getDbPath(stateDir);
  const legacyRegFile = REGISTRY_FILE();
  const legacyArchFile = join(stateDir, 'external-codex-archives.json');
  if (!existsSync(dbFile) && !existsSync(legacyRegFile) && !existsSync(legacyArchFile)) {
    closeStoreDb(stateDir, { checkpoint: '' });
    registryReadCache = null;
    return emptyRegistry();
  }
  try {
    const db = openStoreDb(stateDir);
    const stamp = getDbCacheStamp(db, stateDir);
    if (
      !bypassCache &&
      registryReadCache &&
      registryReadCache.file === dbFile &&
      registryReadCache.stamp === stamp
    ) {
      registryCacheHits += 1;
      return cloneRegistrySnapshot(registryReadCache.reg);
    }
    registryDiskReads += 1;
    const parsed = readRegistrySnapshotFromDb(db);
    const rawCoordinators = parsed.coordinators && typeof parsed.coordinators === 'object'
      ? parsed.coordinators
      : {};
    const coordinators = {};
    let healed = false;
    const pollutedCoordinatorKeys = [];
    const coordinatorMemoryPatches = [];
    const codexThreadPatches = [];
    const claudeThreadPatches = [];
    const appDataDir = getAppDataDir();
    for (const [k, v] of Object.entries(rawCoordinators)) {
      if (isPollutedCoordinatorEntry(k, v)) {
        pollutedCoordinatorKeys.push(k);
        healed = true;
        continue;
      }
      if (v && typeof v === 'object' && v.memoryPath) {
        const origMem = v.memoryPath;
        const healedMem = remapLegacyStatePath(origMem, appDataDir, { requireExists: true });
        if (healedMem && healedMem !== origMem) {
          v.memoryPath = healedMem;
          coordinatorMemoryPatches.push({ scopeKey: k, oldPath: origMem, newPath: healedMem });
          healed = true;
        }
      }
      coordinators[k] = v;
    }
    const threads = parsed.threads && typeof parsed.threads === 'object' ? parsed.threads : {};
    for (const [tidKey, thread] of Object.entries(threads)) {
      if (!thread || typeof thread !== 'object') continue;
      if (thread.codex && typeof thread.codex === 'object') {
        const fields = [];
        for (const field of ['runDir', 'eventsFile']) {
          if (!thread.codex[field]) continue;
          const origPath = thread.codex[field];
          const healedCodexPath = remapLegacyStatePath(origPath, appDataDir, { requireExists: true });
          if (healedCodexPath && healedCodexPath !== origPath) {
            thread.codex[field] = healedCodexPath;
            fields.push({ field, oldPath: origPath, newPath: healedCodexPath });
            healed = true;
          }
        }
        if (fields.length > 0) {
          codexThreadPatches.push({ threadId: thread.threadId || tidKey, fields });
        }
      }
      if (thread.claude && typeof thread.claude === 'object') {
        const claudeFields = [];
        for (const field of ['runDir', 'eventsFile']) {
          if (!thread.claude[field]) continue;
          const origPath = thread.claude[field];
          const healedClaudePath = remapLegacyStatePath(origPath, appDataDir, { requireExists: true });
          if (healedClaudePath && healedClaudePath !== origPath) {
            thread.claude[field] = healedClaudePath;
            claudeFields.push({ field, oldPath: origPath, newPath: healedClaudePath });
            healed = true;
          }
        }
        if (claudeFields.length > 0) {
          claudeThreadPatches.push({ threadId: thread.threadId || tidKey, fields: claudeFields });
        }
      }
    }
    const decisions =
      parsed.decisions && typeof parsed.decisions === 'object' && !Array.isArray(parsed.decisions)
        ? parsed.decisions
        : {};
    const dismissedAutoDecisions =
      parsed.dismissedAutoDecisions &&
      typeof parsed.dismissedAutoDecisions === 'object' &&
      !Array.isArray(parsed.dismissedAutoDecisions)
        ? parsed.dismissedAutoDecisions
        : {};
    const inFlightAutoDecisions =
      parsed.inFlightAutoDecisions &&
      typeof parsed.inFlightAutoDecisions === 'object' &&
      !Array.isArray(parsed.inFlightAutoDecisions)
        ? parsed.inFlightAutoDecisions
        : {};
    const watchdogState =
      parsed.watchdogState &&
      typeof parsed.watchdogState === 'object' &&
      !Array.isArray(parsed.watchdogState)
        ? parsed.watchdogState
        : {};
    const inferredDecSeq = inferMaxDecisionSeq(decisions);
    const projectSeqs = normalizeProjectSeqsMap(parsed.projectSeqs);
    const taskSeqs = normalizeTaskSeqsMap(parsed.taskSeqs);
    const rawTasks =
      parsed.tasks && typeof parsed.tasks === 'object' && !Array.isArray(parsed.tasks)
        ? parsed.tasks
        : {};
    const tasks = {};
    for (const [tk, tv] of Object.entries(rawTasks)) {
      if (!tv || typeof tv !== 'object') continue;
      const normTask = normalizeTaskRecord({ taskKey: tk, ...tv });
      if (normTask) tasks[tk] = normTask;
    }
    const reg = {
      version: 1,
      seq: Number(parsed.seq) || 0,
      decisionSeq: Math.max(Number(parsed.decisionSeq) || 0, inferredDecSeq),
      projectSeqs,
      taskSeqs,
      coordinators,
      threads,
      tasks,
      decisions,
      dismissedAutoDecisions,
      inFlightAutoDecisions,
      watchdogState,
    };
    if (healed) {
      registryReadCache = null;
      if (registryWriteDepth === 0) {
        try {
          healRegistryPathsInDb(db, {
            pollutedCoordinatorKeys,
            coordinatorMemoryPatches,
            codexThreadPatches,
            claudeThreadPatches,
          });
        } catch {
          // Ignore heal write race
        }
      }
    } else if (registryWriteDepth === 0) {
      const postStamp = getDbCacheStamp(db, stateDir);
      if (postStamp && postStamp === stamp) {
        registryReadCache = {
          file: dbFile,
          stamp: postStamp,
          reg: cloneRegistrySnapshot(reg),
        };
      } else {
        registryReadCache = null;
      }
    }
    return reg;
  } catch (err) {
    registryReadCache = null;
    if (
      err?.message &&
      (err.message.startsWith('Unsafe APT') ||
        err.message.includes('node:sqlite') ||
        err.message.includes('Unable to resolve canonical APT'))
    ) {
      throw err;
    }
    return emptyRegistry();
  }
}

const MAX_RETIRED_COORDINATOR_IDS = 50;
const STALE_IDLE_REBIND_GRACE_MS = 120_000;

function normalizeRetiredCoordinatorIds(list, activeConvId = '') {
  const active = String(activeConvId || '').trim();
  const out = [];
  const seen = new Set();
  const items = Array.isArray(list) ? list : [];
  // Walk backwards so we keep the most recent entries when capping length
  for (let i = items.length - 1; i >= 0; i--) {
    const id = String(items[i] || '').trim();
    if (!id || id === active || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_RETIRED_COORDINATOR_IDS) break;
  }
  out.reverse();
  return out;
}

export function findRetiredCoordinatorOwner(reg, convId) {
  const cid = String(convId || '').trim();
  if (!cid) return null;
  if (!reg || reg.__isDbScopeContext) {
    const db = reg?.__db || openStoreDb();
    const activeMatch = queryCoordinatorByConversationId(db, cid);
    if (activeMatch) return null;
    const retiredList = queryRetiredCoordinator(db, cid);
    if (!retiredList.length) return null;
    const valid = retiredList
      .map((entry) => entry.coordinator)
      .filter(
        (c) =>
          c &&
          c.conversationId &&
          c.conversationId !== cid &&
          Array.isArray(c.retiredCoordinatorIds) &&
          c.retiredCoordinatorIds.includes(cid),
      );
    if (!valid.length) return null;
    return valid[0];
  }
  if (!reg?.coordinators) return null;
  const isActiveSomewhere = Object.values(reg.coordinators).some(
    (c) => c && c.conversationId === cid,
  );
  if (isActiveSomewhere) return null;
  const matches = Object.values(reg.coordinators).filter(
    (c) =>
      c &&
      c.conversationId &&
      c.conversationId !== cid &&
      Array.isArray(c.retiredCoordinatorIds) &&
      c.retiredCoordinatorIds.includes(cid),
  );
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const seqDiff = (Number(b.rebindSeq) || 0) - (Number(a.rebindSeq) || 0);
    if (seqDiff !== 0) return seqDiff;
    return String(b.reboundAt || b.updatedAt || '').localeCompare(
      String(a.reboundAt || a.updatedAt || ''),
    );
  });
  return matches[0];
}

export function assertNotRetiredCoordinator(reg, { coordinatorId = '', conversationId = '' } = {}) {
  for (const rawId of [coordinatorId, conversationId]) {
    const cid = String(rawId || '').trim();
    if (!cid) continue;
    const owner = findRetiredCoordinatorOwner(reg || null, cid);
    if (owner) {
      throw new Error(
        `Coordinator session "${cid}" has been retired for scope "${owner.key}". Active Coordinator is now "${owner.conversationId}" (conversation://${owner.conversationId}). Write operations from retired Coordinator sessions are rejected.`,
      );
    }
  }
}

export function saveRegistry(reg) {
  const stateDir = getStateDir();
  const db = openStoreDb(stateDir);
  registryWriteDepth += 1;
  try {
    runInWriteTransaction(db, (txDb) => {
      const saveNowMs = Date.now();
      if (reg && typeof reg === 'object') {
        if (!reg.coordinators || typeof reg.coordinators !== 'object') reg.coordinators = {};
        for (const [ck, coord] of Object.entries(reg.coordinators)) {
          if (!coord || isPollutedCoordinatorEntry(ck, coord)) {
            delete reg.coordinators[ck];
          }
        }
        if (!reg.threads || typeof reg.threads !== 'object') reg.threads = {};
        for (const t of Object.values(reg.threads)) {
          if (!t || typeof t !== 'object') continue;
          const projSeq = parsePositiveSeq(t.projectSeq);
          if (
            projSeq > 0 &&
            !t.localId &&
            INTERNAL_SCOPED_THREAD_ID_RE.test(String(t.threadId || ''))
          ) {
            t.localId = formatLocalThreadId(projSeq);
          }
        }
        reg.projectSeqs = normalizeProjectSeqsMap(reg.projectSeqs);
        reg.taskSeqs = normalizeTaskSeqsMap(reg.taskSeqs);
        if (!reg.tasks || typeof reg.tasks !== 'object' || Array.isArray(reg.tasks)) {
          reg.tasks = {};
        } else {
          const normalizedTasks = {};
          for (const [tk, tv] of Object.entries(reg.tasks)) {
            if (!tv || typeof tv !== 'object') continue;
            const normTask = normalizeTaskRecord({ taskKey: tk, ...tv });
            if (normTask) normalizedTasks[tk] = normTask;
          }
          reg.tasks = normalizedTasks;
        }
        if (!reg.decisions || typeof reg.decisions !== 'object' || Array.isArray(reg.decisions)) {
          reg.decisions = {};
        }
        if (
          !reg.dismissedAutoDecisions ||
          typeof reg.dismissedAutoDecisions !== 'object' ||
          Array.isArray(reg.dismissedAutoDecisions)
        ) {
          reg.dismissedAutoDecisions = {};
        }
        if (
          !reg.inFlightAutoDecisions ||
          typeof reg.inFlightAutoDecisions !== 'object' ||
          Array.isArray(reg.inFlightAutoDecisions)
        ) {
          reg.inFlightAutoDecisions = {};
        } else {
          for (const [fk, entry] of Object.entries(reg.inFlightAutoDecisions)) {
            const refTs =
              entry && typeof entry === 'object' ? entry.updatedAt || entry.claimedAt || '' : '';
            if (!isDecisionClaimFresh(refTs)) {
              delete reg.inFlightAutoDecisions[fk];
            }
          }
        }
        if (
          !reg.watchdogState ||
          typeof reg.watchdogState !== 'object' ||
          Array.isArray(reg.watchdogState)
        ) {
          reg.watchdogState = {};
        }
        reg.decisionSeq = Math.max(
          Number(reg.decisionSeq) || 0,
          inferMaxDecisionSeq(reg.decisions),
        );
      }
      registryReadCache = null;
      writeRegistrySnapshotToDb(txDb, reg, {
        nowIso: new Date(saveNowMs).toISOString(),
      });
    });
  } finally {
    registryWriteDepth -= 1;
  }
  if (registryWriteDepth === 0 && reg && typeof reg === 'object') {
    refreshRegistryReadCacheAfterWrite(db, stateDir, reg);
  }
}

function isInheritModel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s === 'inherit' || s === '__inherit__';
}

function isOmittedOrDefaultModel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return !s || s === 'default' || s === 'auto' || s === '__follow_global__';
}

function isBareCodexEffortToken(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return Boolean(s && CODEX_EFFORT_SET.has(s));
}

function isInvalidStoredAgyToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  return isBareCodexEffortToken(s) || /^family:/i.test(s);
}

function isValidStoredLabelKey(rawKey) {
  const kStr = String(rawKey || '').trim();
  return Boolean(
    kStr &&
      kStr !== '__proto__' &&
      kStr !== 'constructor' &&
      kStr !== 'prototype' &&
      !isInheritModel(kStr) &&
      !isOmittedOrDefaultModel(kStr) &&
      !isInvalidStoredAgyToken(kStr),
  );
}

function mergeSanitizedModelLabels(baseLabels, rawLabels) {
  const merged = { ...(baseLabels || {}) };
  if (!rawLabels || typeof rawLabels !== 'object' || Array.isArray(rawLabels)) {
    return merged;
  }
  for (const [mk, mv] of Object.entries(rawLabels)) {
    const kStr = String(mk || '').trim();
    if (!isValidStoredLabelKey(kStr)) continue;
    const vStr = sanitizeModelDisplayText(mv);
    if (vStr) merged[kStr] = vStr;
  }
  return merged;
}

function canonicalizeTierAlias(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'default' || s === 'auto' || s === 'inherit') return '';
  if (s === 'pro' || s === 'gemini pro' || s === 'gemini-pro') return 'pro';
  if (s === 'flash' || s === 'gemini flash' || s === 'gemini-flash') return 'flash';
  if (
    s === 'flash_lite' ||
    s === 'flash-lite' ||
    s === 'lite' ||
    s === 'gemini flash lite' ||
    s === 'gemini-flash-lite'
  ) {
    return 'flash_lite';
  }
  return '';
}

function isHumanDisplayLabel(raw) {
  const s = String(raw || '').trim();
  if (!s || isTierAlias(s)) return false;
  if (/^MODEL_[A-Z0-9_]+$/i.test(s)) return false;
  return /\s|[()（）]/.test(s);
}

function normalizeStoredModelValue(raw, fallback = '') {
  const s = String(raw || '').trim();
  if (isInheritModel(s)) return 'inherit';
  if (isOmittedOrDefaultModel(s) || isInvalidStoredAgyToken(s)) return fallback;
  const tier = canonicalizeTierAlias(s);
  if (tier) return tier;
  return s;
}

function lookupProjectSettingsEntry(projectsMap, scopeKey, workspacePath = '') {
  if (!projectsMap || typeof projectsMap !== 'object') return null;
  const candidates = [scopeKey, workspacePath].filter(Boolean);
  for (const c of candidates) {
    if (Object.prototype.hasOwnProperty.call(projectsMap, c) && projectsMap[c]) {
      return projectsMap[c];
    }
  }
  const normalizedTargets = new Set(
    candidates.map((c) => (isFilesystemPathKey(c) ? normalizeKey(c) : String(c).trim())),
  );
  for (const [k, v] of Object.entries(projectsMap)) {
    if (!v || typeof v !== 'object') continue;
    const normK = isFilesystemPathKey(k) ? normalizeKey(k) : String(k).trim();
    if (normalizedTargets.has(normK)) return v;
  }
  return null;
}

function deleteProjectSettingsEntry(projectsMap, targetKey) {
  if (!projectsMap || typeof projectsMap !== 'object' || !targetKey) return;
  delete projectsMap[targetKey];
  if (!isFilesystemPathKey(targetKey)) return;
  const normTarget = normalizeKey(targetKey);
  for (const existingKey of Object.keys(projectsMap)) {
    if (isFilesystemPathKey(existingKey) && normalizeKey(existingKey) === normTarget) {
      delete projectsMap[existingKey];
    }
  }
}

const VALID_EXPLICIT_ENGINE_TOKENS = new Set([
  'antigravity',
  'agy',
  'codex',
  'codex-cli',
  'codex_cli',
  'claude',
  'claude-code',
  'claude_code',
  'claude-cli',
]);
const VALID_SETTINGS_MODES = new Set(['worktree', 'readonly', 'review']);

function normalizeStoredEngineVal(raw, allowEmpty = false) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return allowEmpty ? '' : 'antigravity';
  if (s === 'codex' || s === 'codex-cli' || s === 'codex_cli') return 'codex';
  if (s === 'claude' || s === 'claude-code' || s === 'claude_code' || s === 'claude-cli') return 'claude';
  if (s === 'antigravity' || s === 'agy') return 'antigravity';
  return allowEmpty ? '' : 'antigravity';
}

export function validateDefaultEnginesPatchInput(rawPatch, { isProjectOverride = false } = {}) {
  if (rawPatch === null) {
    return isProjectOverride
      ? { ok: true, value: null }
      : { ok: false, error: 'Invalid defaultEngines payload: expected an object.' };
  }
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    return { ok: false, error: 'Invalid defaultEngines payload: expected an object.' };
  }
  for (const [modeKey, rawVal] of Object.entries(rawPatch)) {
    if (!VALID_SETTINGS_MODES.has(modeKey)) {
      return {
        ok: false,
        error: `Invalid defaultEngines key "${modeKey}". Expected worktree, readonly, or review.`,
      };
    }
    if (rawVal === undefined) continue;
    const isInheritOrClear =
      rawVal === null ||
      (typeof rawVal === 'string' &&
        (rawVal.trim() === '' || rawVal.trim().toLowerCase() === 'inherit'));
    if (isProjectOverride && isInheritOrClear) {
      continue;
    }
    if (typeof rawVal !== 'string' || !VALID_EXPLICIT_ENGINE_TOKENS.has(rawVal.trim().toLowerCase())) {
      return {
        ok: false,
        error: `Invalid engine "${String(rawVal)}" for defaultEngines.${modeKey}. Expected antigravity, codex, or claude${isProjectOverride ? ' (or empty/inherit)' : ''}.`,
      };
    }
  }
  return { ok: true, value: rawPatch };
}

function normalizeCodexEngineVal(raw, allowEmpty = false) {
  return normalizeStoredEngineVal(raw, allowEmpty);
}

function normalizeDefaultEnginesConfig(raw, { isProjectOverride = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (isProjectOverride) {
    const out = {};
    for (const key of ['worktree', 'readonly', 'review']) {
      if (key in src) {
        const val = normalizeStoredEngineVal(src[key], true);
        if (val) out[key] = val;
      }
    }
    return out;
  }
  return {
    worktree: normalizeStoredEngineVal(src.worktree, false),
    readonly: normalizeStoredEngineVal(src.readonly, false),
    review: normalizeStoredEngineVal(src.review, false),
  };
}

function resolveDefaultEnginesFromRaw({
  defaultEnginesRaw = null,
  codexDefaultEnginesRaw = null,
  isProjectOverride = false,
} = {}) {
  const top =
    defaultEnginesRaw && typeof defaultEnginesRaw === 'object' && !Array.isArray(defaultEnginesRaw)
      ? defaultEnginesRaw
      : {};
  const legacy =
    codexDefaultEnginesRaw &&
    typeof codexDefaultEnginesRaw === 'object' &&
    !Array.isArray(codexDefaultEnginesRaw)
      ? codexDefaultEnginesRaw
      : {};
  const merged = {};
  for (const key of ['worktree', 'readonly', 'review']) {
    if (key in top) merged[key] = top[key];
    else if (key in legacy) merged[key] = legacy[key];
  }
  return normalizeDefaultEnginesConfig(merged, { isProjectOverride });
}

function clearEngineSelectionFromDefaultEngines(
  rawEngines,
  engineToClear,
  { isProjectOverride = false } = {},
) {
  const target = normalizeStoredEngineVal(engineToClear, true);
  const cur = normalizeDefaultEnginesConfig(rawEngines, { isProjectOverride });
  if (!target) return cur;
  const next = {};
  for (const key of ['worktree', 'readonly', 'review']) {
    if (cur[key] === target) {
      if (!isProjectOverride) next[key] = 'antigravity';
    } else if (cur[key]) {
      next[key] = cur[key];
    }
  }
  return normalizeDefaultEnginesConfig(next, { isProjectOverride });
}

function mergeDefaultEnginesForLayer({
  prevDefaultEngines = null,
  prevCodex = null,
  inputDefaultEngines = undefined,
  inputCodex = undefined,
  isProjectOverride = false,
} = {}) {
  const base = resolveDefaultEnginesFromRaw({
    defaultEnginesRaw: prevDefaultEngines,
    codexDefaultEnginesRaw: prevCodex?.defaultEngines,
    isProjectOverride,
  });
  if (inputDefaultEngines === null && isProjectOverride && (!inputCodex || !('defaultEngines' in inputCodex))) {
    return {};
  }
  const hasTop =
    inputDefaultEngines && typeof inputDefaultEngines === 'object' && !Array.isArray(inputDefaultEngines);
  const hasCodexEngines =
    inputCodex &&
    typeof inputCodex === 'object' &&
    'defaultEngines' in inputCodex &&
    inputCodex.defaultEngines &&
    typeof inputCodex.defaultEngines === 'object' &&
    !Array.isArray(inputCodex.defaultEngines);
  if (!hasTop && !hasCodexEngines) {
    return base;
  }
  const merged = { ...base };
  for (const key of ['worktree', 'readonly', 'review']) {
    if (hasCodexEngines && key in inputCodex.defaultEngines) {
      merged[key] = inputCodex.defaultEngines[key];
    }
    if (hasTop && key in inputDefaultEngines) {
      merged[key] = inputDefaultEngines[key];
    }
  }
  return normalizeDefaultEnginesConfig(merged, { isProjectOverride });
}

function normalizeStoredCodexModelSlug(rawModel) {
  const s = String(rawModel || '').trim();
  if (!s || !CODEX_MODEL_SLUG_RE.test(s)) return '';
  if (
    s === '__follow_global__' ||
    s === '__inherit__' ||
    isInheritModel(s) ||
    isOmittedOrDefaultModel(s) ||
    isTierAlias(s) ||
    isBareCodexEffortToken(s) ||
    /^MODEL_/i.test(s) ||
    /^family:/i.test(s)
  ) {
    return '';
  }
  return s;
}

function normalizeCodexModeModelEntry(rawEntry, { isProjectOverride = false } = {}) {
  const entry = rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) ? rawEntry : {};
  const model = normalizeStoredCodexModelSlug(entry.model);
  const rawEffort = String(entry.reasoningEffort || '').trim().toLowerCase();
  const reasoningEffort = CODEX_EFFORT_SET.has(rawEffort) ? rawEffort : '';
  if (isProjectOverride) {
    const out = {};
    if (model) out.model = model;
    if (reasoningEffort) out.reasoningEffort = reasoningEffort;
    return out;
  }
  return { model, reasoningEffort };
}

function normalizeCodexSettingsConfig(raw, { isProjectOverride = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const defaultModel = normalizeStoredCodexModelSlug(src.defaultModel);
  const rawEffort = String(src.defaultReasoningEffort || '').trim().toLowerCase();
  const defaultReasoningEffort = CODEX_EFFORT_SET.has(rawEffort) ? rawEffort : '';
  const rawSandbox = String(src.worktreeSandboxMode || '').trim().toLowerCase();
  const worktreeSandboxMode =
    rawSandbox === 'danger-full-access' || rawSandbox === 'workspace-write'
      ? rawSandbox
      : isProjectOverride
        ? ''
        : 'workspace-write';

  const rawEngines =
    src.defaultEngines && typeof src.defaultEngines === 'object' && !Array.isArray(src.defaultEngines)
      ? src.defaultEngines
      : {};
  const rawModeModels =
    src.modeModels && typeof src.modeModels === 'object' && !Array.isArray(src.modeModels)
      ? src.modeModels
      : {};

  if (isProjectOverride) {
    const enginesOut = {};
    for (const key of ['worktree', 'readonly', 'review']) {
      if (key in rawEngines) {
        const val = normalizeCodexEngineVal(rawEngines[key], true);
        if (val) enginesOut[key] = val;
      }
    }
    const modeModelsOut = {};
    for (const key of ['worktree', 'readonly', 'review']) {
      if (key in rawModeModels) {
        const entry = normalizeCodexModeModelEntry(rawModeModels[key], { isProjectOverride: true });
        if (Object.keys(entry).length > 0) modeModelsOut[key] = entry;
      }
    }
    const out = {};
    if (defaultModel) out.defaultModel = defaultModel;
    if (defaultReasoningEffort) out.defaultReasoningEffort = defaultReasoningEffort;
    if (worktreeSandboxMode) out.worktreeSandboxMode = worktreeSandboxMode;
    if (Object.keys(enginesOut).length > 0) out.defaultEngines = enginesOut;
    if (Object.keys(modeModelsOut).length > 0) out.modeModels = modeModelsOut;
    return out;
  }

  const binaryPath = String(src.binaryPath || '')
    .replace(/[\r\n\u0000]/g, '')
    .trim();

  return {
    binaryPath,
    defaultModel,
    defaultReasoningEffort,
    worktreeSandboxMode,
    defaultEngines: {
      worktree: normalizeCodexEngineVal(rawEngines.worktree, false),
      readonly: normalizeCodexEngineVal(rawEngines.readonly, false),
      review: normalizeCodexEngineVal(rawEngines.review, false),
    },
    modeModels: {
      worktree: normalizeCodexModeModelEntry(rawModeModels.worktree, { isProjectOverride: false }),
      readonly: normalizeCodexModeModelEntry(rawModeModels.readonly, { isProjectOverride: false }),
      review: normalizeCodexModeModelEntry(rawModeModels.review, { isProjectOverride: false }),
    },
  };
}

function mergeCodexSettingsPatch(existingCodex, patchCodex, { isProjectOverride = false } = {}) {
  if (patchCodex === null) {
    return isProjectOverride ? null : normalizeCodexSettingsConfig({}, { isProjectOverride: false });
  }
  const prev =
    existingCodex && typeof existingCodex === 'object' && !Array.isArray(existingCodex)
      ? existingCodex
      : isProjectOverride
        ? {}
        : normalizeCodexSettingsConfig({}, { isProjectOverride: false });
  const patch = patchCodex && typeof patchCodex === 'object' && !Array.isArray(patchCodex) ? patchCodex : {};

  const hasPatchEngines =
    'defaultEngines' in patch && patch.defaultEngines && typeof patch.defaultEngines === 'object';
  const mergedEngines = {
    ...(prev.defaultEngines || {}),
    ...(hasPatchEngines ? patch.defaultEngines : {}),
  };

  const prevModeModels =
    prev.modeModels && typeof prev.modeModels === 'object' && !Array.isArray(prev.modeModels)
      ? prev.modeModels
      : {};
  const patchModeModels =
    'modeModels' in patch && patch.modeModels && typeof patch.modeModels === 'object' && !Array.isArray(patch.modeModels)
      ? patch.modeModels
      : null;
  const mergedModeModels = {};
  for (const key of ['worktree', 'readonly', 'review']) {
    if (patchModeModels && key in patchModeModels) {
      mergedModeModels[key] = patchModeModels[key];
    } else if (key in prevModeModels) {
      mergedModeModels[key] = prevModeModels[key];
    }
  }

  return normalizeCodexSettingsConfig(
    {
      ...prev,
      ...patch,
      defaultEngines: mergedEngines,
      modeModels: mergedModeModels,
    },
    { isProjectOverride },
  );
}

function stripCodexModeOverrides(codexRaw, { isProjectOverride = false } = {}) {
  const cur = codexRaw && typeof codexRaw === 'object' && !Array.isArray(codexRaw) ? codexRaw : {};
  const stripped = {
    binaryPath: cur.binaryPath || '',
    worktreeSandboxMode: cur.worktreeSandboxMode || (isProjectOverride ? '' : 'workspace-write'),
  };
  const normalized = normalizeCodexSettingsConfig(stripped, { isProjectOverride });
  if (isProjectOverride && Object.keys(normalized).length === 0) return null;
  return normalized;
}

function stripCodexRuntimeOverrides(codexRaw, { isProjectOverride = false } = {}) {
  const cur = codexRaw && typeof codexRaw === 'object' && !Array.isArray(codexRaw) ? codexRaw : {};
  const stripped = {
    ...cur,
    binaryPath: '',
    worktreeSandboxMode: isProjectOverride ? '' : 'workspace-write',
  };
  const normalized = normalizeCodexSettingsConfig(stripped, { isProjectOverride });
  if (isProjectOverride && Object.keys(normalized).length === 0) return null;
  return normalized;
}

function hasCodexSettingsOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const norm = normalizeCodexSettingsConfig(raw, { isProjectOverride: true });
  return Object.keys(norm).length > 0;
}

function resolveCodexLayerMode(cfg, mode) {
  const mEntry = cfg?.modeModels?.[mode] || null;
  if (mEntry?.model) {
    return {
      model: mEntry.model,
      reasoningEffort: mEntry.reasoningEffort || '',
    };
  }
  return {
    model: cfg?.defaultModel || '',
    reasoningEffort: mEntry?.reasoningEffort || cfg?.defaultReasoningEffort || '',
  };
}

function resolveEffectiveCodexSettings(settings, scopeKey = '', workspacePath = '') {
  const globalCfg = normalizeCodexSettingsConfig(settings?.codex, { isProjectOverride: false });
  const projEntry = scopeKey
    ? lookupProjectSettingsEntry(settings?.projects, scopeKey, workspacePath)
    : null;
  const projectOverride = normalizeCodexSettingsConfig(projEntry?.codex, { isProjectOverride: true });
  const hasProjectOverride = hasCodexSettingsOverrides(projectOverride);
  const hasModeOverride = Boolean(
    projectOverride.defaultEngines ||
      projectOverride.modeModels ||
      projectOverride.defaultModel ||
      projectOverride.defaultReasoningEffort,
  );
  const hasRuntimeOverride = Boolean(projectOverride.worktreeSandboxMode);
  const effectiveModeModels = {};
  for (const mode of ['worktree', 'readonly', 'review']) {
    const gResolved = resolveCodexLayerMode(globalCfg, mode);
    const pResolved = resolveCodexLayerMode(projectOverride, mode);
    effectiveModeModels[mode] = pResolved.model
      ? {
          model: pResolved.model,
          reasoningEffort: pResolved.reasoningEffort || '',
        }
      : {
          model: gResolved.model || '',
          reasoningEffort: pResolved.reasoningEffort || gResolved.reasoningEffort || '',
        };
  }
  return {
    binaryPath: globalCfg.binaryPath,
    defaultModel: projectOverride.defaultModel || globalCfg.defaultModel,
    defaultReasoningEffort:
      projectOverride.defaultReasoningEffort || globalCfg.defaultReasoningEffort,
    worktreeSandboxMode:
      projectOverride.worktreeSandboxMode || globalCfg.worktreeSandboxMode || 'workspace-write',
    defaultEngines: {
      worktree: projectOverride.defaultEngines?.worktree || globalCfg.defaultEngines.worktree,
      readonly: projectOverride.defaultEngines?.readonly || globalCfg.defaultEngines.readonly,
      review: projectOverride.defaultEngines?.review || globalCfg.defaultEngines.review,
    },
    modeModels: effectiveModeModels,
    hasProjectOverride,
    hasModeOverride,
    hasRuntimeOverride,
    global: globalCfg,
    project: projectOverride,
  };
}

function normalizeStoredClaudeModelSlug(rawModel) {
  const s = String(rawModel || '').trim();
  if (!s || !CLAUDE_MODEL_SLUG_RE.test(s)) return '';
  if (
    s === '__follow_global__' ||
    s === '__inherit__' ||
    isInheritModel(s) ||
    isOmittedOrDefaultModel(s) ||
    isTierAlias(s) ||
    isBareCodexEffortToken(s) ||
    /^MODEL_/i.test(s) ||
    /^family:/i.test(s)
  ) {
    return '';
  }
  return s;
}

function normalizeClaudeModeModelEntry(rawEntry, { isProjectOverride = false } = {}) {
  const entry = rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) ? rawEntry : {};
  const model = normalizeStoredClaudeModelSlug(entry.model);
  const rawEffort = String(entry.effort ?? entry.reasoningEffort ?? '').trim().toLowerCase();
  const effort = CLAUDE_EFFORT_SET.has(rawEffort) ? rawEffort : '';
  if (isProjectOverride) {
    const out = {};
    if (model) out.model = model;
    if (effort) out.effort = effort;
    return out;
  }
  return { model, effort };
}

function validateClaudeModelPatchField(rawModel, fieldLabel) {
  if (rawModel === undefined) return { ok: true };
  if (typeof rawModel !== 'string') {
    return { ok: false, error: `Invalid ${fieldLabel}: expected a string.` };
  }
  const trimmed = rawModel.trim();
  if (!trimmed) return { ok: true };
  if (normalizeStoredClaudeModelSlug(trimmed) !== trimmed) {
    return {
      ok: false,
      error: `Invalid Claude model slug "${trimmed}" in ${fieldLabel}.`,
    };
  }
  return { ok: true };
}

function validateClaudeEffortPatchField(rawEffort, fieldLabel) {
  if (rawEffort === undefined) return { ok: true };
  if (typeof rawEffort !== 'string') {
    return { ok: false, error: `Invalid ${fieldLabel}: expected a string.` };
  }
  const trimmed = rawEffort.trim().toLowerCase();
  if (!trimmed) return { ok: true };
  if (!CLAUDE_EFFORT_SET.has(trimmed)) {
    return {
      ok: false,
      error: `Invalid Claude effort "${rawEffort}" in ${fieldLabel}. Expected low, medium, high, xhigh, or max.`,
    };
  }
  return { ok: true };
}

export function validateClaudeSettingsPatchInput(rawPatch, { isProjectOverride = false } = {}) {
  if (rawPatch === null) {
    return isProjectOverride
      ? { ok: true, value: null }
      : { ok: false, error: 'Invalid claude payload: expected an object.' };
  }
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
    return { ok: false, error: 'Invalid claude payload: expected an object.' };
  }
  if ('binaryPath' in rawPatch && rawPatch.binaryPath !== undefined) {
    if (typeof rawPatch.binaryPath !== 'string' || /[\r\n\u0000]/.test(rawPatch.binaryPath)) {
      return { ok: false, error: 'Invalid claude.binaryPath: expected a clean path string.' };
    }
  }
  if ('transport' in rawPatch && rawPatch.transport !== undefined) {
    const rawTr = rawPatch.transport;
    const isTrClear =
      isProjectOverride &&
      (rawTr === null ||
        (typeof rawTr === 'string' &&
          (rawTr.trim() === '' || rawTr.trim().toLowerCase() === 'inherit')));
    if (!isTrClear) {
      if (typeof rawTr !== 'string' || !CLAUDE_TRANSPORT_SET.has(rawTr.trim().toLowerCase())) {
        return {
          ok: false,
          error: `Invalid claude.transport "${String(rawTr)}". Expected local or ssh${isProjectOverride ? ' (or empty/null/inherit)' : ''}.`,
        };
      }
    }
  }
  if ('ssh' in rawPatch && rawPatch.ssh !== undefined) {
    const sshCheck = validateClaudeSshConfigPatch(rawPatch.ssh, { isProjectOverride });
    if (!sshCheck.ok) return sshCheck;
  }
  if ('worktreePermissionMode' in rawPatch && rawPatch.worktreePermissionMode !== undefined) {
    const rawPerm = rawPatch.worktreePermissionMode;
    const isInheritOrClear =
      rawPerm === null ||
      (typeof rawPerm === 'string' &&
        (rawPerm.trim() === '' || rawPerm.trim().toLowerCase() === 'inherit'));
    if (isProjectOverride && isInheritOrClear) {
      // Valid project inheritance / clearing token
    } else if (
      typeof rawPerm !== 'string' ||
      !CLAUDE_WORKTREE_PERMISSION_MODES.has(rawPerm.trim())
    ) {
      return {
        ok: false,
        error: `Invalid claude.worktreePermissionMode "${String(rawPerm)}". Expected bypassPermissions, acceptEdits, or auto${isProjectOverride ? ' (or empty/null/inherit)' : ''}.`,
      };
    }
  }
  if ('defaultModel' in rawPatch) {
    const mv = validateClaudeModelPatchField(rawPatch.defaultModel, 'claude.defaultModel');
    if (!mv.ok) return mv;
  }
  if ('defaultEffort' in rawPatch) {
    const ev = validateClaudeEffortPatchField(rawPatch.defaultEffort, 'claude.defaultEffort');
    if (!ev.ok) return ev;
  }
  if ('defaultReasoningEffort' in rawPatch) {
    const ev = validateClaudeEffortPatchField(
      rawPatch.defaultReasoningEffort,
      'claude.defaultReasoningEffort',
    );
    if (!ev.ok) return ev;
  }
  if ('modeModels' in rawPatch && rawPatch.modeModels !== undefined) {
    const mm = rawPatch.modeModels;
    if (!mm || typeof mm !== 'object' || Array.isArray(mm)) {
      return { ok: false, error: 'Invalid claude.modeModels: expected an object.' };
    }
    for (const [modeKey, entry] of Object.entries(mm)) {
      if (!VALID_SETTINGS_MODES.has(modeKey)) {
        return {
          ok: false,
          error: `Invalid claude.modeModels key "${modeKey}". Expected worktree, readonly, or review.`,
        };
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          ok: false,
          error: `Invalid claude.modeModels.${modeKey}: expected an object.`,
        };
      }
      if ('model' in entry) {
        const mv = validateClaudeModelPatchField(entry.model, `claude.modeModels.${modeKey}.model`);
        if (!mv.ok) return mv;
      }
      if ('effort' in entry) {
        const ev = validateClaudeEffortPatchField(entry.effort, `claude.modeModels.${modeKey}.effort`);
        if (!ev.ok) return ev;
      }
      if ('reasoningEffort' in entry) {
        const ev = validateClaudeEffortPatchField(
          entry.reasoningEffort,
          `claude.modeModels.${modeKey}.reasoningEffort`,
        );
        if (!ev.ok) return ev;
      }
    }
  }
  return { ok: true, value: rawPatch };
}

function normalizeClaudeSettingsConfig(raw, { isProjectOverride = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const defaultModel = normalizeStoredClaudeModelSlug(src.defaultModel);
  const rawEffort = String(src.defaultEffort ?? src.defaultReasoningEffort ?? '').trim().toLowerCase();
  const defaultEffort = CLAUDE_EFFORT_SET.has(rawEffort) ? rawEffort : '';
  const rawPerm = String(src.worktreePermissionMode || '').trim();
  const worktreePermissionMode = CLAUDE_WORKTREE_PERMISSION_MODES.has(rawPerm)
    ? rawPerm
    : isProjectOverride
      ? ''
      : CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE;
  const rawModeModels =
    src.modeModels && typeof src.modeModels === 'object' && !Array.isArray(src.modeModels)
      ? src.modeModels
      : {};
  const rawTransport = String(src.transport || '').trim().toLowerCase();
  const transport = CLAUDE_TRANSPORT_SET.has(rawTransport)
    ? rawTransport
    : isProjectOverride
      ? ''
      : 'local';
  const ssh = normalizeClaudeSshConfig(src.ssh, { isProjectOverride });

  if (isProjectOverride) {
    const modeModelsOut = {};
    for (const key of ['worktree', 'readonly', 'review']) {
      if (key in rawModeModels) {
        const entry = normalizeClaudeModeModelEntry(rawModeModels[key], { isProjectOverride: true });
        if (Object.keys(entry).length > 0) modeModelsOut[key] = entry;
      }
    }
    const out = {};
    if (defaultModel) out.defaultModel = defaultModel;
    if (defaultEffort) out.defaultEffort = defaultEffort;
    if (worktreePermissionMode) out.worktreePermissionMode = worktreePermissionMode;
    if (transport) out.transport = transport;
    if (ssh && Object.keys(ssh).length > 0) out.ssh = ssh;
    if (Object.keys(modeModelsOut).length > 0) out.modeModels = modeModelsOut;
    return out;
  }

  const binaryPath = String(src.binaryPath || '')
    .replace(/[\r\n\u0000]/g, '')
    .trim();

  return {
    binaryPath,
    defaultModel,
    defaultEffort,
    worktreePermissionMode,
    transport,
    ssh,
    modeModels: {
      worktree: normalizeClaudeModeModelEntry(rawModeModels.worktree, { isProjectOverride: false }),
      readonly: normalizeClaudeModeModelEntry(rawModeModels.readonly, { isProjectOverride: false }),
      review: normalizeClaudeModeModelEntry(rawModeModels.review, { isProjectOverride: false }),
    },
  };
}

function mergeClaudeSettingsPatch(existingClaude, patchClaude, { isProjectOverride = false } = {}) {
  if (patchClaude === null) {
    return isProjectOverride ? null : normalizeClaudeSettingsConfig({}, { isProjectOverride: false });
  }
  const prev =
    existingClaude && typeof existingClaude === 'object' && !Array.isArray(existingClaude)
      ? existingClaude
      : isProjectOverride
        ? {}
        : normalizeClaudeSettingsConfig({}, { isProjectOverride: false });
  const patch =
    patchClaude && typeof patchClaude === 'object' && !Array.isArray(patchClaude) ? patchClaude : {};

  const prevModeModels =
    prev.modeModels && typeof prev.modeModels === 'object' && !Array.isArray(prev.modeModels)
      ? prev.modeModels
      : {};
  const patchModeModels =
    'modeModels' in patch &&
    patch.modeModels &&
    typeof patch.modeModels === 'object' &&
    !Array.isArray(patch.modeModels)
      ? patch.modeModels
      : null;
  const mergedModeModels = {};
  for (const key of ['worktree', 'readonly', 'review']) {
    if (patchModeModels && key in patchModeModels) {
      mergedModeModels[key] = patchModeModels[key];
    } else if (key in prevModeModels) {
      mergedModeModels[key] = prevModeModels[key];
    }
  }

  let mergedSsh;
  if ('ssh' in patch) {
    if (patch.ssh === null) {
      mergedSsh = isProjectOverride ? undefined : { ...CLAUDE_SSH_DEFAULTS };
    } else if (patch.ssh && typeof patch.ssh === 'object' && !Array.isArray(patch.ssh)) {
      const nextSsh = {
        ...(prev.ssh && typeof prev.ssh === 'object' ? prev.ssh : {}),
        ...patch.ssh,
      };
      if ('pathMappings' in patch.ssh) {
        delete nextSsh.pathMap;
        if (patch.ssh.pathMappings === null) delete nextSsh.pathMappings;
      } else if ('pathMap' in patch.ssh) {
        delete nextSsh.pathMappings;
      }
      if (isProjectOverride) {
        if ('mode' in patch.ssh && (!patch.ssh.mode || String(patch.ssh.mode).trim().toLowerCase() === 'inherit')) {
          delete nextSsh.mode;
        }
        if ('host' in patch.ssh && !patch.ssh.host) delete nextSsh.host;
        if ('port' in patch.ssh && patch.ssh.port === null) delete nextSsh.port;
        if ('remoteBinaryPath' in patch.ssh && !patch.ssh.remoteBinaryPath) delete nextSsh.remoteBinaryPath;
        if ('remoteCwd' in patch.ssh && !patch.ssh.remoteCwd) delete nextSsh.remoteCwd;
        if ('connectTimeoutSec' in patch.ssh && (patch.ssh.connectTimeoutSec === null || patch.ssh.connectTimeoutSec === '')) {
          delete nextSsh.connectTimeoutSec;
        }
        if ('maxPayloadBytes' in patch.ssh && (patch.ssh.maxPayloadBytes === null || patch.ssh.maxPayloadBytes === '')) {
          delete nextSsh.maxPayloadBytes;
        }
        if ('serialOnly' in patch.ssh && patch.ssh.serialOnly === null) delete nextSsh.serialOnly;
      }
      const effModeForSerial = String(nextSsh.mode || (!isProjectOverride ? 'stdin_review' : '')).trim().toLowerCase();
      if (patch.ssh.serialOnly === false && effModeForSerial === 'stdin_review') {
        throwInvalidSettingsInput('Invalid claude.ssh.serialOnly: stdin_review mode forbids serialOnly: false.');
      }
      mergedSsh = nextSsh;
    } else {
      mergedSsh = prev.ssh;
    }
  } else {
    mergedSsh = prev.ssh;
  }

  return normalizeClaudeSettingsConfig(
    {
      ...prev,
      ...patch,
      ...(mergedSsh !== undefined ? { ssh: mergedSsh } : {}),
      modeModels: mergedModeModels,
    },
    { isProjectOverride },
  );
}

function stripClaudeModeOverrides(claudeRaw, { isProjectOverride = false } = {}) {
  const cur = claudeRaw && typeof claudeRaw === 'object' && !Array.isArray(claudeRaw) ? claudeRaw : {};
  const stripped = {
    binaryPath: cur.binaryPath || '',
    worktreePermissionMode:
      cur.worktreePermissionMode || (isProjectOverride ? '' : CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE),
    ...(cur.transport ? { transport: cur.transport } : {}),
    ...(cur.ssh && typeof cur.ssh === 'object' ? { ssh: cur.ssh } : {}),
  };
  const normalized = normalizeClaudeSettingsConfig(stripped, { isProjectOverride });
  if (isProjectOverride && Object.keys(normalized).length === 0) return null;
  return normalized;
}

function stripClaudeRuntimeOverrides(claudeRaw, { isProjectOverride = false } = {}) {
  const cur = claudeRaw && typeof claudeRaw === 'object' && !Array.isArray(claudeRaw) ? claudeRaw : {};
  const stripped = {
    ...cur,
    binaryPath: '',
    worktreePermissionMode: isProjectOverride ? '' : CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
    transport: isProjectOverride ? '' : 'local',
    ssh: isProjectOverride ? null : { ...CLAUDE_SSH_DEFAULTS },
  };
  const normalized = normalizeClaudeSettingsConfig(stripped, { isProjectOverride });
  if (isProjectOverride && Object.keys(normalized).length === 0) return null;
  return normalized;
}

function hasClaudeSettingsOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const norm = normalizeClaudeSettingsConfig(raw, { isProjectOverride: true });
  return Object.keys(norm).length > 0;
}

function resolveClaudeLayerMode(cfg, mode) {
  const mEntry = cfg?.modeModels?.[mode] || null;
  if (mEntry?.model) {
    return {
      model: mEntry.model,
      effort: mEntry.effort || '',
    };
  }
  return {
    model: cfg?.defaultModel || '',
    effort: mEntry?.effort || cfg?.defaultEffort || '',
  };
}

function resolveEffectiveClaudeSettings(settings, scopeKey = '', workspacePath = '') {
  const globalCfg = normalizeClaudeSettingsConfig(settings?.claude, { isProjectOverride: false });
  const projEntry = scopeKey
    ? lookupProjectSettingsEntry(settings?.projects, scopeKey, workspacePath)
    : null;
  const projectOverride = normalizeClaudeSettingsConfig(projEntry?.claude, { isProjectOverride: true });
  const hasProjectOverride = hasClaudeSettingsOverrides(projectOverride);
  const hasModeOverride = Boolean(
    projectOverride.modeModels || projectOverride.defaultModel || projectOverride.defaultEffort,
  );
  const hasRuntimeOverride = Boolean(
    projectOverride.worktreePermissionMode ||
      projectOverride.transport ||
      (projectOverride.ssh && Object.keys(projectOverride.ssh).length > 0),
  );
  const effectiveModeModels = {};
  for (const mode of ['worktree', 'readonly', 'review']) {
    const gResolved = resolveClaudeLayerMode(globalCfg, mode);
    const pResolved = resolveClaudeLayerMode(projectOverride, mode);
    effectiveModeModels[mode] = pResolved.model
      ? {
          model: pResolved.model,
          effort: pResolved.effort || '',
        }
      : {
          model: gResolved.model || '',
          effort: pResolved.effort || gResolved.effort || '',
        };
  }
  const gSsh = globalCfg.ssh || CLAUDE_SSH_DEFAULTS;
  const pSsh = projectOverride.ssh || {};
  const effSshMode = pSsh.mode || gSsh.mode || 'stdin_review';
  const effSsh = {
    mode: effSshMode,
    host: pSsh.host || gSsh.host || '',
    port: pSsh.port !== undefined && pSsh.port !== null ? pSsh.port : gSsh.port ?? null,
    sshBinaryPath: gSsh.sshBinaryPath || '',
    remoteBinaryPath: pSsh.remoteBinaryPath || gSsh.remoteBinaryPath || CLAUDE_SSH_DEFAULTS.remoteBinaryPath,
    remoteCwd: pSsh.remoteCwd || gSsh.remoteCwd || CLAUDE_SSH_DEFAULTS.remoteCwd,
    connectTimeoutSec: pSsh.connectTimeoutSec ?? gSsh.connectTimeoutSec ?? CLAUDE_SSH_DEFAULTS.connectTimeoutSec,
    maxPayloadBytes: pSsh.maxPayloadBytes ?? gSsh.maxPayloadBytes ?? CLAUDE_SSH_DEFAULTS.maxPayloadBytes,
    serialOnly:
      effSshMode === 'stdin_review'
        ? true
        : typeof pSsh.serialOnly === 'boolean'
          ? pSsh.serialOnly
          : Boolean(gSsh.serialOnly ?? true),
    pathMappings:
      Array.isArray(pSsh.pathMappings) && pSsh.pathMappings.length > 0
        ? pSsh.pathMappings.map((m) => ({ ...m }))
        : (gSsh.pathMappings || []).map((m) => ({ ...m })),
  };
  return {
    binaryPath: globalCfg.binaryPath,
    defaultModel: projectOverride.defaultModel || globalCfg.defaultModel,
    defaultEffort: projectOverride.defaultEffort || globalCfg.defaultEffort,
    worktreePermissionMode:
      projectOverride.worktreePermissionMode ||
      globalCfg.worktreePermissionMode ||
      CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
    transport: projectOverride.transport || globalCfg.transport || 'local',
    ssh: effSsh,
    modeModels: effectiveModeModels,
    hasProjectOverride,
    hasModeOverride,
    hasRuntimeOverride,
    global: globalCfg,
    project: projectOverride,
  };
}

function resolveEffectiveDefaultEngines(settings, scopeKey = '', workspacePath = '') {
  const globalEngines = resolveDefaultEnginesFromRaw({
    defaultEnginesRaw: settings?.defaultEngines,
    codexDefaultEnginesRaw: settings?.codex?.defaultEngines,
    isProjectOverride: false,
  });
  const projEntry = scopeKey
    ? lookupProjectSettingsEntry(settings?.projects, scopeKey, workspacePath)
    : null;
  const projectEngines = resolveDefaultEnginesFromRaw({
    defaultEnginesRaw: projEntry?.defaultEngines,
    codexDefaultEnginesRaw: projEntry?.codex?.defaultEngines,
    isProjectOverride: true,
  });
  return {
    effective: {
      worktree: projectEngines.worktree || globalEngines.worktree,
      readonly: projectEngines.readonly || globalEngines.readonly,
      review: projectEngines.review || globalEngines.review,
    },
    global: globalEngines,
    project: projectEngines,
    hasProjectOverride: Object.keys(projectEngines).length > 0,
  };
}

function upsertProjectSettingsEntry(
  projectsMap,
  key,
  wt,
  ro,
  rev = '',
  watchdogRaw = null,
  codexRaw = null,
  dossierAutoRefreshRaw = null,
  claudeRaw = null,
  defaultEnginesRaw = null,
) {
  const wd =
    watchdogRaw && typeof watchdogRaw === 'object'
      ? normalizeWatchdogConfig(watchdogRaw, { isProjectOverride: true })
      : {};
  const hasWd = hasWatchdogOverrides(wd);
  let cx =
    codexRaw && typeof codexRaw === 'object'
      ? normalizeCodexSettingsConfig(codexRaw, { isProjectOverride: true })
      : {};
  const de = resolveDefaultEnginesFromRaw({
    defaultEnginesRaw,
    codexDefaultEnginesRaw: cx.defaultEngines,
    isProjectOverride: true,
  });
  const hasDe = Object.keys(de).length > 0;
  if (hasDe) {
    cx = { ...cx, defaultEngines: { ...de } };
  } else if (cx.defaultEngines) {
    delete cx.defaultEngines;
  }
  const hasCx = hasCodexSettingsOverrides(cx);
  const cl =
    claudeRaw && typeof claudeRaw === 'object'
      ? normalizeClaudeSettingsConfig(claudeRaw, { isProjectOverride: true })
      : {};
  const hasCl = hasClaudeSettingsOverrides(cl);
  const dar =
    dossierAutoRefreshRaw && typeof dossierAutoRefreshRaw === 'object'
      ? normalizeDossierAutoRefreshConfig(dossierAutoRefreshRaw, { isProjectOverride: true })
      : {};
  const hasDar = hasDossierAutoRefreshOverrides(dar);
  if (wt || ro || rev || hasWd || hasCx || hasCl || hasDe || hasDar) {
    projectsMap[key] = {
      worktreeModel: wt,
      readOnlyModel: ro,
      reviewModel: rev,
      ...(hasWd ? { watchdog: wd } : {}),
      ...(hasCx ? { codex: cx } : {}),
      ...(hasCl ? { claude: cl } : {}),
      ...(hasDe ? { defaultEngines: de } : {}),
      ...(hasDar ? { dossierAutoRefresh: dar } : {}),
    };
  } else {
    deleteProjectSettingsEntry(projectsMap, key);
  }
}

function normalizeUpdateChannel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'stable' || s === 'dev') return s;
  return '';
}

function emptySettings() {
  const defaultEngines = normalizeDefaultEnginesConfig({}, { isProjectOverride: false });
  const codex = normalizeCodexSettingsConfig({}, { isProjectOverride: false });
  codex.defaultEngines = { ...defaultEngines };
  return {
    version: 1,
    uiLanguage: 'auto',
    defaults: {
      worktreeModel: 'inherit',
      readOnlyModel: 'inherit',
      reviewModel: 'inherit',
    },
    defaultEngines,
    watchdog: normalizeWatchdogConfig({}, { isProjectOverride: false }),
    codex,
    claude: normalizeClaudeSettingsConfig({}, { isProjectOverride: false }),
    dossierAutoRefresh: normalizeDossierAutoRefreshConfig({}, { isProjectOverride: false }),
    projects: {},
  };
}

function normalizeSettingsDoc(parsed, { strict = false } = {}) {
  const base = emptySettings();
  if (!parsed || typeof parsed !== 'object') return base;
  if ('uiLanguage' in parsed && parsed.uiLanguage !== undefined) {
    const langCheck = validateUiLanguageInput(parsed.uiLanguage);
    if (!langCheck.ok) {
      if (strict) throwInvalidSettingsInput(langCheck.error);
    } else {
      base.uiLanguage = langCheck.value;
    }
  }
  const rawDefaults = parsed.defaults && typeof parsed.defaults === 'object' ? parsed.defaults : {};
  base.defaults = {
    worktreeModel: normalizeStoredModelValue(rawDefaults.worktreeModel, 'inherit'),
    readOnlyModel: normalizeStoredModelValue(rawDefaults.readOnlyModel, 'inherit'),
    reviewModel: normalizeStoredModelValue(rawDefaults.reviewModel, 'inherit'),
  };
  base.watchdog = normalizeWatchdogConfig(parsed.watchdog, { isProjectOverride: false });
  base.codex = normalizeCodexSettingsConfig(parsed.codex, { isProjectOverride: false });
  base.defaultEngines = resolveDefaultEnginesFromRaw({
    defaultEnginesRaw: parsed.defaultEngines,
    codexDefaultEnginesRaw: parsed.codex?.defaultEngines,
    isProjectOverride: false,
  });
  base.codex.defaultEngines = { ...base.defaultEngines };
  base.claude = normalizeClaudeSettingsConfig(parsed.claude, { isProjectOverride: false });
  base.dossierAutoRefresh = normalizeDossierAutoRefreshConfig(parsed.dossierAutoRefresh, {
    isProjectOverride: false,
  });
  const rawProjects = parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {};
  for (const [k, entry] of Object.entries(rawProjects)) {
    const key = String(k || '').trim();
    if (!key || !entry || typeof entry !== 'object') continue;
    if (strict && 'uiLanguage' in entry && entry.uiLanguage !== undefined) {
      throwInvalidSettingsInput('uiLanguage is a global setting and cannot be overridden per project.');
    }
    const wt = normalizeStoredModelValue(entry.worktreeModel, '');
    const ro = normalizeStoredModelValue(entry.readOnlyModel, '');
    const rev = normalizeStoredModelValue(entry.reviewModel, '');
    const wd = entry.watchdog
      ? normalizeWatchdogConfig(entry.watchdog, { isProjectOverride: true })
      : {};
    const hasWd = hasWatchdogOverrides(wd);
    const cx = entry.codex
      ? normalizeCodexSettingsConfig(entry.codex, { isProjectOverride: true })
      : {};
    const de = resolveDefaultEnginesFromRaw({
      defaultEnginesRaw: entry.defaultEngines,
      codexDefaultEnginesRaw: entry.codex?.defaultEngines,
      isProjectOverride: true,
    });
    const hasDe = Object.keys(de).length > 0;
    if (hasDe) {
      cx.defaultEngines = { ...de };
    } else if (cx.defaultEngines) {
      delete cx.defaultEngines;
    }
    const hasCx = hasCodexSettingsOverrides(cx);
    const cl = entry.claude
      ? normalizeClaudeSettingsConfig(entry.claude, { isProjectOverride: true })
      : {};
    const hasCl = hasClaudeSettingsOverrides(cl);
    const dar = entry.dossierAutoRefresh
      ? normalizeDossierAutoRefreshConfig(entry.dossierAutoRefresh, { isProjectOverride: true })
      : {};
    const hasDar = hasDossierAutoRefreshOverrides(dar);
    if (wt || ro || rev || hasWd || hasCx || hasCl || hasDe || hasDar) {
      base.projects[key] = {
        worktreeModel: wt,
        readOnlyModel: ro,
        reviewModel: rev,
        ...(hasWd ? { watchdog: wd } : {}),
        ...(hasCx ? { codex: cx } : {}),
        ...(hasCl ? { claude: cl } : {}),
        ...(hasDe ? { defaultEngines: de } : {}),
        ...(hasDar ? { dossierAutoRefresh: dar } : {}),
      };
    }
  }
  if (parsed.labels && typeof parsed.labels === 'object') {
    const cleanLabels = mergeSanitizedModelLabels({}, parsed.labels);
    if (Object.keys(cleanLabels).length > 0) base.labels = cleanLabels;
  }
  const updateChannel = normalizeUpdateChannel(parsed.updateChannel);
  if (updateChannel) base.updateChannel = updateChannel;
  if (parsed.updatedAt) base.updatedAt = String(parsed.updatedAt);
  return base;
}

function readRawSettingsDoc() {
  const file = SETTINGS_FILE();
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildDiskSettingsDoc(next, rawCurrent, input) {
  const disk = {
    ...next,
    defaults: { ...(next.defaults || {}) },
    defaultEngines: { ...(next.defaultEngines || next.codex?.defaultEngines || {}) },
    codex: { ...(next.codex || {}) },
    claude: { ...(next.claude || {}) },
  };
  if (disk.codex.defaultEngines) {
    disk.codex.defaultEngines = { ...disk.codex.defaultEngines };
  }
  const isFullReplace =
    input.version !== undefined &&
    input.defaults &&
    typeof input.defaults === 'object' &&
    input.projects &&
    typeof input.projects === 'object';
  if (isFullReplace) {
    for (const k of ['worktreeModel', 'readOnlyModel', 'reviewModel']) {
      if (!(k in input.defaults)) delete disk.defaults[k];
    }
    const inTopEngines =
      input.defaultEngines && typeof input.defaultEngines === 'object' ? input.defaultEngines : null;
    const inCodexEngines =
      input.codex && typeof input.codex === 'object' && input.codex.defaultEngines
        ? input.codex.defaultEngines
        : null;
    if (!inTopEngines && !inCodexEngines) {
      delete disk.codex.defaultEngines;
      delete disk.defaultEngines;
    } else {
      for (const ek of ['worktree', 'readonly', 'review']) {
        const rawVal =
          inTopEngines && ek in inTopEngines
            ? inTopEngines[ek]
            : inCodexEngines && ek in inCodexEngines
              ? inCodexEngines[ek]
              : '';
        if (!normalizeStoredEngineVal(rawVal, true)) {
          delete disk.codex.defaultEngines[ek];
          delete disk.defaultEngines[ek];
        }
      }
      if (Object.keys(disk.codex.defaultEngines).length === 0) {
        delete disk.codex.defaultEngines;
      }
      if (Object.keys(disk.defaultEngines).length === 0) {
        delete disk.defaultEngines;
      }
    }
    return disk;
  }

  const isGlobalOrUnscoped = input.scope !== 'project';
  const isReset = parseBoolLike(input.reset, false);
  const section = String(input.section || '').trim().toLowerCase();
  const resetDefaults =
    isGlobalOrUnscoped && isReset && (!section || section === 'models' || section === 'all');
  const resetEngines =
    isGlobalOrUnscoped &&
    isReset &&
    (section === 'models' || section === 'codex' || section === 'claude' || section === 'all');

  const prevRawDefaults =
    rawCurrent?.defaults && typeof rawCurrent.defaults === 'object' ? rawCurrent.defaults : {};
  for (const k of ['worktreeModel', 'readOnlyModel', 'reviewModel']) {
    const explicitInScope =
      (input.scope === 'global' && k in input) ||
      (!input.scope &&
        (k in input || (input.defaults && typeof input.defaults === 'object' && k in input.defaults)));
    if (explicitInScope && (!isReset || !input.scope)) {
      continue;
    }
    if (!resetDefaults && Object.prototype.hasOwnProperty.call(prevRawDefaults, k)) {
      continue;
    }
    delete disk.defaults[k];
  }

  const prevRawTopEngines =
    rawCurrent?.defaultEngines && typeof rawCurrent.defaultEngines === 'object'
      ? rawCurrent.defaultEngines
      : {};
  const prevRawCodexEngines =
    rawCurrent?.codex?.defaultEngines && typeof rawCurrent.codex.defaultEngines === 'object'
      ? rawCurrent.codex.defaultEngines
      : {};
  const inputTopEngines =
    isGlobalOrUnscoped && input.defaultEngines && typeof input.defaultEngines === 'object'
      ? input.defaultEngines
      : null;
  const inputCodexEngines =
    isGlobalOrUnscoped &&
    input.codex &&
    typeof input.codex === 'object' &&
    input.codex.defaultEngines &&
    typeof input.codex.defaultEngines === 'object'
      ? input.codex.defaultEngines
      : null;
  if (!disk.codex.defaultEngines) disk.codex.defaultEngines = {};
  if (!disk.defaultEngines) disk.defaultEngines = {};
  for (const ek of ['worktree', 'readonly', 'review']) {
    const hasTopKey = Boolean(inputTopEngines && ek in inputTopEngines && (!isReset || !input.scope));
    const hasCodexKey = Boolean(
      inputCodexEngines && ek in inputCodexEngines && (!isReset || !input.scope),
    );
    if (hasTopKey || hasCodexKey) {
      const rawVal = hasTopKey ? inputTopEngines[ek] : inputCodexEngines[ek];
      const normIn = normalizeStoredEngineVal(rawVal, true);
      if (!normIn) {
        delete disk.codex.defaultEngines[ek];
        delete disk.defaultEngines[ek];
      }
      continue;
    }
    const prevVal =
      normalizeStoredEngineVal(prevRawTopEngines[ek], true) ||
      normalizeStoredEngineVal(prevRawCodexEngines[ek], true);
    if (!resetEngines && prevVal) {
      continue;
    }
    // Preserve non-target engine when section resets only 'codex' or only 'claude'
    if (
      resetEngines &&
      (section === 'codex' || section === 'claude') &&
      prevVal &&
      prevVal !== section
    ) {
      continue;
    }
    delete disk.codex.defaultEngines[ek];
    delete disk.defaultEngines[ek];
  }
  if (Object.keys(disk.codex.defaultEngines).length === 0) {
    delete disk.codex.defaultEngines;
  }
  if (Object.keys(disk.defaultEngines).length === 0) {
    delete disk.defaultEngines;
  }
  return disk;
}

export function loadSettings() {
  const file = SETTINGS_FILE();
  if (!existsSync(file)) return emptySettings();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return normalizeSettingsDoc(parsed);
  } catch {
    return emptySettings();
  }
}

function throwInvalidSettingsInput(message) {
  const err = new Error(message);
  err.code = 'invalid_request';
  err.statusCode = 400;
  throw err;
}

function validateSettingsLayerPatchInputs(layerPatch, { isProjectOverride = false } = {}) {
  if (!layerPatch || typeof layerPatch !== 'object' || Array.isArray(layerPatch)) return;
  if ('uiLanguage' in layerPatch && layerPatch.uiLanguage !== undefined) {
    if (isProjectOverride) {
      throwInvalidSettingsInput('uiLanguage is a global setting and cannot be overridden per project.');
    }
    const langCheck = validateUiLanguageInput(layerPatch.uiLanguage);
    if (!langCheck.ok) throwInvalidSettingsInput(langCheck.error);
  }
  if ('claude' in layerPatch && layerPatch.claude !== undefined) {
    const clCheck = validateClaudeSettingsPatchInput(layerPatch.claude, { isProjectOverride });
    if (!clCheck.ok) throwInvalidSettingsInput(clCheck.error);
  }
  if ('defaultEngines' in layerPatch && layerPatch.defaultEngines !== undefined) {
    const deCheck = validateDefaultEnginesPatchInput(layerPatch.defaultEngines, { isProjectOverride });
    if (!deCheck.ok) throwInvalidSettingsInput(deCheck.error);
  }
  if (
    'codex' in layerPatch &&
    layerPatch.codex &&
    typeof layerPatch.codex === 'object' &&
    !Array.isArray(layerPatch.codex) &&
    'defaultEngines' in layerPatch.codex &&
    layerPatch.codex.defaultEngines !== undefined
  ) {
    const cxDeCheck = validateDefaultEnginesPatchInput(layerPatch.codex.defaultEngines, {
      isProjectOverride,
    });
    if (!cxDeCheck.ok) throwInvalidSettingsInput(cxDeCheck.error);
  }
}

function validateEffectiveClaudeSettingsBeforeSave(next, input = {}) {
  const isReset = Boolean(input?.reset);
  if (isReset) return;

  const checkEffective = (eff, label, rawSshPatch = null) => {
    if (
      rawSshPatch &&
      typeof rawSshPatch === 'object' &&
      rawSshPatch.serialOnly === false &&
      eff.ssh?.mode === 'stdin_review'
    ) {
      throwInvalidSettingsInput(
        `Invalid claude.ssh.serialOnly (${label}): stdin_review mode forbids serialOnly: false.`,
      );
    }
    if (eff.ssh?.mode === 'stdin_review' && eff.ssh?.serialOnly === false) {
      throwInvalidSettingsInput(
        `Invalid claude.ssh.serialOnly (${label}): stdin_review mode forbids serialOnly: false.`,
      );
    }
    if (eff.transport === 'ssh' && !String(eff.ssh?.host || '').trim()) {
      throwInvalidSettingsInput(
        `Invalid claude.ssh.host (${label}): SSH host cannot be empty when effective transport is "ssh".`,
      );
    }
  };

  if (input.scope === 'project') {
    const wk = String(input.workspaceKey || '').trim();
    if (wk) {
      checkEffective(
        resolveEffectiveClaudeSettings(next, wk),
        'project',
        input?.claude?.ssh || null,
      );
    }
    return;
  }

  checkEffective(
    resolveEffectiveClaudeSettings(next, ''),
    'global',
    input?.claude?.ssh || null,
  );
  if (input.scope === 'global') {
    if (input?.claude?.ssh && 'host' in input.claude.ssh) {
      for (const projKey of Object.keys(next.projects || {})) {
        const effProj = resolveEffectiveClaudeSettings(next, projKey);
        if (effProj.transport === 'ssh' && !String(effProj.ssh?.host || '').trim()) {
          throwInvalidSettingsInput(
            `Invalid claude.ssh.host: project "${projKey}" has transport="ssh" and relies on a non-empty SSH host.`,
          );
        }
      }
    }
    return;
  }

  if (input.projects && typeof input.projects === 'object') {
    for (const [projKey, projPatch] of Object.entries(input.projects)) {
      const k = String(projKey || '').trim();
      if (!k) continue;
      checkEffective(
        resolveEffectiveClaudeSettings(next, k),
        `project:${k}`,
        projPatch?.claude?.ssh || null,
      );
    }
  }
}

export function saveSettings(patchOrFull = {}) {
  const rawCurrent = readRawSettingsDoc();
  const current = rawCurrent ? normalizeSettingsDoc(rawCurrent) : emptySettings();
  const input = patchOrFull && typeof patchOrFull === 'object' ? patchOrFull : {};
  let next;

  if (input.scope === 'global' || input.scope === 'project') {
    next = normalizeSettingsDoc(current);
    const isReset = Boolean(input.reset);
    const section = String(input.section || '').trim().toLowerCase();
    if (input.reset !== true) {
      validateSettingsLayerPatchInputs(input, { isProjectOverride: input.scope === 'project' });
    }
    if (input.scope === 'global') {
      if (isReset) {
        if (section === 'watchdog') {
          next.watchdog = normalizeWatchdogConfig({}, { isProjectOverride: false });
        } else if (section === 'codex') {
          const remainingEngines = clearEngineSelectionFromDefaultEngines(
            next.defaultEngines || next.codex?.defaultEngines,
            'codex',
            { isProjectOverride: false },
          );
          next.codex = normalizeCodexSettingsConfig({}, { isProjectOverride: false });
          next.defaultEngines = remainingEngines;
          next.codex.defaultEngines = { ...remainingEngines };
        } else if (section === 'codex_runtime') {
          next.codex = stripCodexRuntimeOverrides(next.codex, { isProjectOverride: false });
        } else if (section === 'claude') {
          const remainingEngines = clearEngineSelectionFromDefaultEngines(
            next.defaultEngines || next.codex?.defaultEngines,
            'claude',
            { isProjectOverride: false },
          );
          next.claude = normalizeClaudeSettingsConfig({}, { isProjectOverride: false });
          next.defaultEngines = remainingEngines;
          next.codex.defaultEngines = { ...remainingEngines };
        } else if (section === 'claude_runtime') {
          next.claude = stripClaudeRuntimeOverrides(next.claude, { isProjectOverride: false });
        } else if (section === 'dossier_auto_refresh') {
          next.dossierAutoRefresh = normalizeDossierAutoRefreshConfig({}, { isProjectOverride: false });
        } else if (section === 'ui_language' || section === 'uilanguage') {
          next.uiLanguage = 'auto';
        } else if (section === 'all') {
          next.uiLanguage = 'auto';
          next.defaults = { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' };
          next.watchdog = normalizeWatchdogConfig({}, { isProjectOverride: false });
          next.codex = normalizeCodexSettingsConfig({}, { isProjectOverride: false });
          next.claude = normalizeClaudeSettingsConfig({}, { isProjectOverride: false });
          next.defaultEngines = normalizeDefaultEnginesConfig({}, { isProjectOverride: false });
          next.codex.defaultEngines = { ...next.defaultEngines };
          next.dossierAutoRefresh = normalizeDossierAutoRefreshConfig({}, { isProjectOverride: false });
        } else if (section === 'models') {
          // Reset top unified card: defaults + per-mode engines + Codex/Claude modeModels while preserving runtimes & watchdog & dossierAutoRefresh
          next.defaults = { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' };
          next.codex = stripCodexModeOverrides(next.codex, { isProjectOverride: false });
          next.claude = stripClaudeModeOverrides(next.claude, { isProjectOverride: false });
          next.defaultEngines = normalizeDefaultEnginesConfig({}, { isProjectOverride: false });
          next.codex.defaultEngines = { ...next.defaultEngines };
        } else {
          // Default (''): reset ONLY model defaults so legacy callers never wipe watchdog/codex/claude/dossierAutoRefresh config
          next.defaults = { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' };
        }
      } else {
        if ('worktreeModel' in input) {
          next.defaults.worktreeModel = normalizeStoredModelValue(input.worktreeModel, 'inherit');
        }
        if ('readOnlyModel' in input) {
          next.defaults.readOnlyModel = normalizeStoredModelValue(input.readOnlyModel, 'inherit');
        }
        if ('reviewModel' in input) {
          next.defaults.reviewModel = normalizeStoredModelValue(input.reviewModel, 'inherit');
        }
        if ('watchdog' in input && input.watchdog && typeof input.watchdog === 'object') {
          next.watchdog = normalizeWatchdogConfig(
            { ...(next.watchdog || {}), ...input.watchdog },
            { isProjectOverride: false },
          );
        }
        const mergedEngines = mergeDefaultEnginesForLayer({
          prevDefaultEngines: next.defaultEngines,
          prevCodex: next.codex,
          inputDefaultEngines: 'defaultEngines' in input ? input.defaultEngines : undefined,
          inputCodex: 'codex' in input ? input.codex : undefined,
          isProjectOverride: false,
        });
        if ('codex' in input && input.codex && typeof input.codex === 'object') {
          next.codex = mergeCodexSettingsPatch(next.codex, input.codex, {
            isProjectOverride: false,
          });
        }
        next.defaultEngines = mergedEngines;
        next.codex.defaultEngines = { ...mergedEngines };
        if ('claude' in input && input.claude && typeof input.claude === 'object') {
          next.claude = mergeClaudeSettingsPatch(next.claude, input.claude, {
            isProjectOverride: false,
          });
        }
        if (
          'dossierAutoRefresh' in input &&
          (input.dossierAutoRefresh === null ||
            (input.dossierAutoRefresh && typeof input.dossierAutoRefresh === 'object'))
        ) {
          next.dossierAutoRefresh = mergeDossierAutoRefreshPatch(
            next.dossierAutoRefresh,
            input.dossierAutoRefresh,
            { isProjectOverride: false },
          );
        }
      }
    } else {
      const wk = String(input.workspaceKey || '').trim();
      if (!wk) {
        throw new Error('`workspaceKey` is required to save project-scoped settings.');
      }
      const existingProj =
        lookupProjectSettingsEntry(next.projects, wk) || {
          worktreeModel: '',
          readOnlyModel: '',
          reviewModel: '',
        };
      if (isReset) {
        if (section === 'watchdog') {
          upsertProjectSettingsEntry(
            next.projects,
            wk,
            existingProj.worktreeModel || '',
            existingProj.readOnlyModel || '',
            existingProj.reviewModel || '',
            null,
            existingProj.codex || null,
            existingProj.dossierAutoRefresh || null,
            existingProj.claude || null,
            existingProj.defaultEngines || null,
          );
        } else if (section === 'codex') {
          const remainingEngines = clearEngineSelectionFromDefaultEngines(
            existingProj.defaultEngines || existingProj.codex?.defaultEngines,
            'codex',
            { isProjectOverride: true },
          );
          upsertProjectSettingsEntry(
            next.projects,
            wk,
            existingProj.worktreeModel || '',
            existingProj.readOnlyModel || '',
            existingProj.reviewModel || '',
            existingProj.watchdog || null,
            null,
            existingProj.dossierAutoRefresh || null,
            existingProj.claude || null,
            Object.keys(remainingEngines).length > 0 ? remainingEngines : null,
          );
        } else if (section === 'codex_runtime') {
          upsertProjectSettingsEntry(
            next.projects,
            wk,
            existingProj.worktreeModel || '',
            existingProj.readOnlyModel || '',
            existingProj.reviewModel || '',
            existingProj.watchdog || null,
            stripCodexRuntimeOverrides(existingProj.codex, { isProjectOverride: true }),
            existingProj.dossierAutoRefresh || null,
            existingProj.claude || null,
            existingProj.defaultEngines || null,
          );
        } else if (section === 'claude') {
          const remainingEngines = clearEngineSelectionFromDefaultEngines(
            existingProj.defaultEngines || existingProj.codex?.defaultEngines,
            'claude',
            { isProjectOverride: true },
          );
          const nextCodex = existingProj.codex ? { ...existingProj.codex } : null;
          if (nextCodex) {
            if (Object.keys(remainingEngines).length > 0) {
              nextCodex.defaultEngines = { ...remainingEngines };
            } else {
              delete nextCodex.defaultEngines;
            }
          }
          upsertProjectSettingsEntry(
            next.projects,
            wk,
            existingProj.worktreeModel || '',
            existingProj.readOnlyModel || '',
            existingProj.reviewModel || '',
            existingProj.watchdog || null,
            nextCodex,
            existingProj.dossierAutoRefresh || null,
            null,
            Object.keys(remainingEngines).length > 0 ? remainingEngines : null,
          );
        } else if (section === 'claude_runtime') {
          upsertProjectSettingsEntry(
            next.projects,
            wk,
            existingProj.worktreeModel || '',
            existingProj.readOnlyModel || '',
            existingProj.reviewModel || '',
            existingProj.watchdog || null,
            existingProj.codex || null,
            existingProj.dossierAutoRefresh || null,
            stripClaudeRuntimeOverrides(existingProj.claude, { isProjectOverride: true }),
            existingProj.defaultEngines || null,
          );
        } else if (section === 'dossier_auto_refresh') {
          upsertProjectSettingsEntry(
            next.projects,
            wk,
            existingProj.worktreeModel || '',
            existingProj.readOnlyModel || '',
            existingProj.reviewModel || '',
            existingProj.watchdog || null,
            existingProj.codex || null,
            null,
            existingProj.claude || null,
            existingProj.defaultEngines || null,
          );
        } else if (section === 'all') {
          deleteProjectSettingsEntry(next.projects, wk);
        } else if (section === 'models') {
          // Clear model overrides AND per-mode Codex/Claude overrides while preserving runtimes, watchdog, dossierAutoRefresh
          upsertProjectSettingsEntry(
            next.projects,
            wk,
            '',
            '',
            '',
            existingProj.watchdog || null,
            stripCodexModeOverrides(existingProj.codex, { isProjectOverride: true }),
            existingProj.dossierAutoRefresh || null,
            stripClaudeModeOverrides(existingProj.claude, { isProjectOverride: true }),
            null,
          );
        } else {
          // Default (''): clear ONLY model overrides while preserving any project watchdog/codex/claude/defaultEngines/dossierAutoRefresh override
          upsertProjectSettingsEntry(
            next.projects,
            wk,
            '',
            '',
            '',
            existingProj.watchdog || null,
            existingProj.codex || null,
            existingProj.dossierAutoRefresh || null,
            existingProj.claude || null,
            existingProj.defaultEngines || null,
          );
        }
      } else {
        const wt =
          'worktreeModel' in input
            ? normalizeStoredModelValue(input.worktreeModel, '')
            : existingProj.worktreeModel || '';
        const ro =
          'readOnlyModel' in input
            ? normalizeStoredModelValue(input.readOnlyModel, '')
            : existingProj.readOnlyModel || '';
        const rev =
          'reviewModel' in input
            ? normalizeStoredModelValue(input.reviewModel, '')
            : existingProj.reviewModel || '';
        const wd =
          'watchdog' in input
            ? input.watchdog === null
              ? null
              : normalizeWatchdogConfig(
                  { ...(existingProj.watchdog || {}), ...(input.watchdog || {}) },
                  { isProjectOverride: true },
                )
            : existingProj.watchdog || null;
        const de = mergeDefaultEnginesForLayer({
          prevDefaultEngines: existingProj.defaultEngines,
          prevCodex: existingProj.codex,
          inputDefaultEngines: 'defaultEngines' in input ? input.defaultEngines : undefined,
          inputCodex: 'codex' in input ? input.codex : undefined,
          isProjectOverride: true,
        });
        const cx =
          'codex' in input
            ? mergeCodexSettingsPatch(existingProj.codex, input.codex, { isProjectOverride: true })
            : existingProj.codex || null;
        const cl =
          'claude' in input
            ? mergeClaudeSettingsPatch(existingProj.claude, input.claude, { isProjectOverride: true })
            : existingProj.claude || null;
        const dar =
          'dossierAutoRefresh' in input
            ? mergeDossierAutoRefreshPatch(existingProj.dossierAutoRefresh, input.dossierAutoRefresh, {
                isProjectOverride: true,
              })
            : existingProj.dossierAutoRefresh || null;
        upsertProjectSettingsEntry(next.projects, wk, wt, ro, rev, wd, cx, dar, cl, de);
      }
    }
  } else if (
    input.version !== undefined &&
    input.defaults &&
    typeof input.defaults === 'object' &&
    input.projects &&
    typeof input.projects === 'object'
  ) {
    next = normalizeSettingsDoc(input, { strict: true });
    if (!('uiLanguage' in input) || input.uiLanguage === undefined) {
      next.uiLanguage = normalizeUiLanguage(current.uiLanguage) || 'auto';
    }
  } else {
    next = normalizeSettingsDoc(current);
    if (input.reset !== true) {
      if (!input.scope) {
        validateSettingsLayerPatchInputs(input, { isProjectOverride: false });
      }
      if (input.projects && typeof input.projects === 'object') {
        for (const projPatch of Object.values(input.projects)) {
          if (projPatch && typeof projPatch === 'object') {
            validateSettingsLayerPatchInputs(projPatch, { isProjectOverride: true });
          }
        }
      }
    }
    if (input.reset === true) {
      const section = String(input.section || '').trim().toLowerCase();
      if (section === 'watchdog') {
        next.watchdog = normalizeWatchdogConfig({}, { isProjectOverride: false });
      } else if (section === 'codex') {
        const remainingGlobalEngines = clearEngineSelectionFromDefaultEngines(
          next.defaultEngines || next.codex?.defaultEngines,
          'codex',
          { isProjectOverride: false },
        );
        next.codex = normalizeCodexSettingsConfig({}, { isProjectOverride: false });
        next.defaultEngines = remainingGlobalEngines;
        next.codex.defaultEngines = { ...remainingGlobalEngines };
        for (const [k, proj] of Object.entries({ ...next.projects })) {
          const remainingProjEngines = clearEngineSelectionFromDefaultEngines(
            proj?.defaultEngines || proj?.codex?.defaultEngines,
            'codex',
            { isProjectOverride: true },
          );
          upsertProjectSettingsEntry(
            next.projects,
            k,
            proj?.worktreeModel || '',
            proj?.readOnlyModel || '',
            proj?.reviewModel || '',
            proj?.watchdog || null,
            null,
            proj?.dossierAutoRefresh || null,
            proj?.claude || null,
            Object.keys(remainingProjEngines).length > 0 ? remainingProjEngines : null,
          );
        }
      } else if (section === 'codex_runtime') {
        next.codex = stripCodexRuntimeOverrides(next.codex, { isProjectOverride: false });
        for (const [k, proj] of Object.entries({ ...next.projects })) {
          upsertProjectSettingsEntry(
            next.projects,
            k,
            proj?.worktreeModel || '',
            proj?.readOnlyModel || '',
            proj?.reviewModel || '',
            proj?.watchdog || null,
            stripCodexRuntimeOverrides(proj?.codex, { isProjectOverride: true }),
            proj?.dossierAutoRefresh || null,
            proj?.claude || null,
            proj?.defaultEngines || null,
          );
        }
      } else if (section === 'claude') {
        const remainingGlobalEngines = clearEngineSelectionFromDefaultEngines(
          next.defaultEngines || next.codex?.defaultEngines,
          'claude',
          { isProjectOverride: false },
        );
        next.claude = normalizeClaudeSettingsConfig({}, { isProjectOverride: false });
        next.defaultEngines = remainingGlobalEngines;
        next.codex.defaultEngines = { ...remainingGlobalEngines };
        for (const [k, proj] of Object.entries({ ...next.projects })) {
          const remainingProjEngines = clearEngineSelectionFromDefaultEngines(
            proj?.defaultEngines || proj?.codex?.defaultEngines,
            'claude',
            { isProjectOverride: true },
          );
          const projCodex = proj?.codex ? { ...proj.codex } : null;
          if (projCodex) {
            if (Object.keys(remainingProjEngines).length > 0) {
              projCodex.defaultEngines = { ...remainingProjEngines };
            } else {
              delete projCodex.defaultEngines;
            }
          }
          upsertProjectSettingsEntry(
            next.projects,
            k,
            proj?.worktreeModel || '',
            proj?.readOnlyModel || '',
            proj?.reviewModel || '',
            proj?.watchdog || null,
            projCodex,
            proj?.dossierAutoRefresh || null,
            null,
            Object.keys(remainingProjEngines).length > 0 ? remainingProjEngines : null,
          );
        }
      } else if (section === 'claude_runtime') {
        next.claude = stripClaudeRuntimeOverrides(next.claude, { isProjectOverride: false });
        for (const [k, proj] of Object.entries({ ...next.projects })) {
          upsertProjectSettingsEntry(
            next.projects,
            k,
            proj?.worktreeModel || '',
            proj?.readOnlyModel || '',
            proj?.reviewModel || '',
            proj?.watchdog || null,
            proj?.codex || null,
            proj?.dossierAutoRefresh || null,
            stripClaudeRuntimeOverrides(proj?.claude, { isProjectOverride: true }),
            proj?.defaultEngines || null,
          );
        }
      } else if (section === 'dossier_auto_refresh') {
        next.dossierAutoRefresh = normalizeDossierAutoRefreshConfig({}, { isProjectOverride: false });
        for (const [k, proj] of Object.entries({ ...next.projects })) {
          upsertProjectSettingsEntry(
            next.projects,
            k,
            proj?.worktreeModel || '',
            proj?.readOnlyModel || '',
            proj?.reviewModel || '',
            proj?.watchdog || null,
            proj?.codex || null,
            null,
            proj?.claude || null,
            proj?.defaultEngines || null,
          );
        }
      } else if (section === 'ui_language' || section === 'uilanguage') {
        next.uiLanguage = 'auto';
      } else if (section === 'all') {
        next.uiLanguage = 'auto';
        next.defaults = { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' };
        next.watchdog = normalizeWatchdogConfig({}, { isProjectOverride: false });
        next.codex = normalizeCodexSettingsConfig({}, { isProjectOverride: false });
        next.claude = normalizeClaudeSettingsConfig({}, { isProjectOverride: false });
        next.defaultEngines = normalizeDefaultEnginesConfig({}, { isProjectOverride: false });
        next.codex.defaultEngines = { ...next.defaultEngines };
        next.dossierAutoRefresh = normalizeDossierAutoRefreshConfig({}, { isProjectOverride: false });
        next.projects = {};
      } else if (section === 'models') {
        next.defaults = { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' };
        next.codex = stripCodexModeOverrides(next.codex, { isProjectOverride: false });
        next.claude = stripClaudeModeOverrides(next.claude, { isProjectOverride: false });
        next.defaultEngines = normalizeDefaultEnginesConfig({}, { isProjectOverride: false });
        next.codex.defaultEngines = { ...next.defaultEngines };
        for (const [k, proj] of Object.entries({ ...next.projects })) {
          upsertProjectSettingsEntry(
            next.projects,
            k,
            '',
            '',
            '',
            proj?.watchdog || null,
            stripCodexModeOverrides(proj?.codex, { isProjectOverride: true }),
            proj?.dossierAutoRefresh || null,
            stripClaudeModeOverrides(proj?.claude, { isProjectOverride: true }),
            null,
          );
        }
      } else {
        // Default (''): reset model defaults and project model overrides while preserving watchdog/codex/claude/defaultEngines/dossierAutoRefresh config
        next.defaults = { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' };
        for (const [k, proj] of Object.entries({ ...next.projects })) {
          if (
            (proj?.watchdog && hasWatchdogOverrides(proj.watchdog)) ||
            (proj?.codex && hasCodexSettingsOverrides(proj.codex)) ||
            (proj?.claude && hasClaudeSettingsOverrides(proj.claude)) ||
            (proj?.defaultEngines && Object.keys(proj.defaultEngines).length > 0) ||
            (proj?.dossierAutoRefresh && hasDossierAutoRefreshOverrides(proj.dossierAutoRefresh))
          ) {
            upsertProjectSettingsEntry(
              next.projects,
              k,
              '',
              '',
              '',
              proj.watchdog || null,
              proj.codex || null,
              proj.dossierAutoRefresh || null,
              proj.claude || null,
              proj.defaultEngines || null,
            );
          } else {
            deleteProjectSettingsEntry(next.projects, k);
          }
        }
      }
    }
    if (input.defaults && typeof input.defaults === 'object') {
      if ('worktreeModel' in input.defaults) {
        next.defaults.worktreeModel = normalizeStoredModelValue(input.defaults.worktreeModel, 'inherit');
      }
      if ('readOnlyModel' in input.defaults) {
        next.defaults.readOnlyModel = normalizeStoredModelValue(input.defaults.readOnlyModel, 'inherit');
      }
      if ('reviewModel' in input.defaults) {
        next.defaults.reviewModel = normalizeStoredModelValue(input.defaults.reviewModel, 'inherit');
      }
    }
    if ('watchdog' in input && input.watchdog && typeof input.watchdog === 'object' && !input.scope) {
      next.watchdog = normalizeWatchdogConfig(
        { ...(next.watchdog || {}), ...input.watchdog },
        { isProjectOverride: false },
      );
    }
    if (!input.scope) {
      const mergedGlobalEngines = mergeDefaultEnginesForLayer({
        prevDefaultEngines: next.defaultEngines,
        prevCodex: next.codex,
        inputDefaultEngines: 'defaultEngines' in input ? input.defaultEngines : undefined,
        inputCodex: 'codex' in input ? input.codex : undefined,
        isProjectOverride: false,
      });
      if ('codex' in input && input.codex && typeof input.codex === 'object') {
        next.codex = mergeCodexSettingsPatch(next.codex, input.codex, {
          isProjectOverride: false,
        });
      }
      next.defaultEngines = mergedGlobalEngines;
      next.codex.defaultEngines = { ...mergedGlobalEngines };
      if ('claude' in input && input.claude && typeof input.claude === 'object') {
        next.claude = mergeClaudeSettingsPatch(next.claude, input.claude, {
          isProjectOverride: false,
        });
      }
    }
    if (
      'dossierAutoRefresh' in input &&
      !input.scope &&
      (input.dossierAutoRefresh === null ||
        (input.dossierAutoRefresh && typeof input.dossierAutoRefresh === 'object'))
    ) {
      next.dossierAutoRefresh = mergeDossierAutoRefreshPatch(
        next.dossierAutoRefresh,
        input.dossierAutoRefresh,
        { isProjectOverride: false },
      );
    }
    if ('worktreeModel' in input && !input.scope) {
      next.defaults.worktreeModel = normalizeStoredModelValue(input.worktreeModel, 'inherit');
    }
    if ('readOnlyModel' in input && !input.scope) {
      next.defaults.readOnlyModel = normalizeStoredModelValue(input.readOnlyModel, 'inherit');
    }
    if ('reviewModel' in input && !input.scope) {
      next.defaults.reviewModel = normalizeStoredModelValue(input.reviewModel, 'inherit');
    }
    if (input.projects && typeof input.projects === 'object') {
      for (const [rawKey, projPatch] of Object.entries(input.projects)) {
        const key = String(rawKey || '').trim();
        if (!key) continue;
        if (!projPatch || typeof projPatch !== 'object') {
          deleteProjectSettingsEntry(next.projects, key);
          continue;
        }
        const existingProj =
          lookupProjectSettingsEntry(next.projects, key) || {
            worktreeModel: '',
            readOnlyModel: '',
            reviewModel: '',
          };
        const wt =
          'worktreeModel' in projPatch
            ? normalizeStoredModelValue(projPatch.worktreeModel, '')
            : existingProj.worktreeModel || '';
        const ro =
          'readOnlyModel' in projPatch
            ? normalizeStoredModelValue(projPatch.readOnlyModel, '')
            : existingProj.readOnlyModel || '';
        const rev =
          'reviewModel' in projPatch
            ? normalizeStoredModelValue(projPatch.reviewModel, '')
            : existingProj.reviewModel || '';
        const wd =
          'watchdog' in projPatch
            ? projPatch.watchdog === null
              ? null
              : normalizeWatchdogConfig(
                  { ...(existingProj.watchdog || {}), ...(projPatch.watchdog || {}) },
                  { isProjectOverride: true },
                )
            : existingProj.watchdog || null;
        const de = mergeDefaultEnginesForLayer({
          prevDefaultEngines: existingProj.defaultEngines,
          prevCodex: existingProj.codex,
          inputDefaultEngines: 'defaultEngines' in projPatch ? projPatch.defaultEngines : undefined,
          inputCodex: 'codex' in projPatch ? projPatch.codex : undefined,
          isProjectOverride: true,
        });
        const cx =
          'codex' in projPatch
            ? mergeCodexSettingsPatch(existingProj.codex, projPatch.codex, {
                isProjectOverride: true,
              })
            : existingProj.codex || null;
        const cl =
          'claude' in projPatch
            ? mergeClaudeSettingsPatch(existingProj.claude, projPatch.claude, {
                isProjectOverride: true,
              })
            : existingProj.claude || null;
        const dar =
          'dossierAutoRefresh' in projPatch
            ? mergeDossierAutoRefreshPatch(
                existingProj.dossierAutoRefresh,
                projPatch.dossierAutoRefresh,
                { isProjectOverride: true },
              )
            : existingProj.dossierAutoRefresh || null;
        upsertProjectSettingsEntry(next.projects, key, wt, ro, rev, wd, cx, dar, cl, de);
      }
    }
  }

  if (input.labels && typeof input.labels === 'object') {
    const mergedLabels = mergeSanitizedModelLabels(next.labels, input.labels);
    if (Object.keys(mergedLabels).length > 0) next.labels = mergedLabels;
  }

  if ('updateChannel' in input) {
    const ch = normalizeUpdateChannel(input.updateChannel);
    if (ch) next.updateChannel = ch;
    else delete next.updateChannel;
  } else if (!next.updateChannel && current.updateChannel) {
    const ch = normalizeUpdateChannel(current.updateChannel);
    if (ch) next.updateChannel = ch;
  }

  if (
    !input.reset &&
    input.scope !== 'project' &&
    'uiLanguage' in input &&
    input.uiLanguage !== undefined
  ) {
    const langCheck = validateUiLanguageInput(input.uiLanguage);
    if (!langCheck.ok) throwInvalidSettingsInput(langCheck.error);
    next.uiLanguage = langCheck.value;
  } else if (!next.uiLanguage) {
    next.uiLanguage = normalizeUiLanguage(current.uiLanguage) || 'auto';
  }

  validateEffectiveClaudeSettingsBeforeSave(next, input);
  next.updatedAt = new Date().toISOString();
  const diskNext = buildDiskSettingsDoc(next, rawCurrent, input);
  writeJsonFileAtomic(SETTINGS_FILE(), diskNext);
  resetAppLocaleCache();
  return next;
}

const INJECTED_RULE_UNTRACKED_RE =
  /^\?\??\s+\.agents\/(?:rules\/(?:worker-thread-context\.md|project-memory\.md)|(?:memory|tasks)(?:\/.*)?)$/;
const WORKTREE_LOCK_ERR_RE =
  /EBUSY|EPERM|EACCES|Permission denied|Resource busy|Device or resource busy|being used by another process|failed to delete|unable to unlink|Directory not empty/i;

let resolvedGitExeCache = { pathEnv: null, exe: 'git' };
let gitActiveCount = 0;
let gitPeakConcurrency = 0;
let worktreeGitSpawnCount = 0;
let worktreeGitCacheHitCount = 0;
const gitWaitQueue = [];

export function resolveGitExecutable() {
  if (process.platform !== 'win32') return 'git';
  const rawPath = String(process.env.PATH || '');
  if (resolvedGitExeCache.pathEnv === rawPath) {
    return resolvedGitExeCache.exe;
  }
  let resolved = 'git';
  for (const rawDir of rawPath.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '');
    if (!dir) continue;
    const candidate = join(dir, 'git.exe');
    if (!existsSync(candidate)) continue;
    if (basename(dir).toLowerCase() === 'cmd') {
      const mingwCandidate = join(dirname(dir), 'mingw64', 'bin', 'git.exe');
      if (existsSync(mingwCandidate)) {
        resolved = mingwCandidate;
        break;
      }
    }
    resolved = candidate;
    break;
  }
  resolvedGitExeCache = { pathEnv: rawPath, exe: resolved };
  return resolved;
}

function getGitMaxConcurrency() {
  const raw = Number(process.env.APT_GIT_MAX_CONCURRENCY);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.max(1, Math.floor(raw));
  }
  return process.platform === 'win32' ? 3 : 6;
}

function acquireGitSlot() {
  const maxConc = getGitMaxConcurrency();
  if (gitActiveCount < maxConc) {
    gitActiveCount += 1;
    if (gitActiveCount > gitPeakConcurrency) {
      gitPeakConcurrency = gitActiveCount;
    }
    return Promise.resolve();
  }
  return new Promise((resolveSlot) => {
    gitWaitQueue.push(resolveSlot);
  });
}

function releaseGitSlot() {
  gitActiveCount = Math.max(0, gitActiveCount - 1);
  const maxConc = getGitMaxConcurrency();
  while (gitWaitQueue.length > 0 && gitActiveCount < maxConc) {
    const nextResolve = gitWaitQueue.shift();
    gitActiveCount += 1;
    if (gitActiveCount > gitPeakConcurrency) {
      gitPeakConcurrency = gitActiveCount;
    }
    nextResolve();
  }
}

async function runGitResult(args, cwd, timeout = 12000, { trackWorktreeGit = false } = {}) {
  await acquireGitSlot();
  try {
    if (trackWorktreeGit) worktreeGitSpawnCount += 1;
    const gitExe = resolveGitExecutable();
    return await new Promise((resolveOut) => {
      execFile(
        gitExe,
        args,
        { cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const rawOut = String(stdout || '');
          const rawErr = String(stderr || '');
          if (err) {
            const code = typeof err.code === 'number' ? err.code : 1;
            resolveOut({
              ok: false,
              code,
              stdout: rawOut,
              stderr: rawErr,
              error: (rawErr || rawOut || err.message || 'git command failed').trim(),
            });
          } else {
            resolveOut({
              ok: true,
              code: 0,
              stdout: rawOut,
              stderr: rawErr,
              error: '',
            });
          }
        },
      );
    });
  } finally {
    releaseGitSlot();
  }
}

async function runGit(args, cwd, timeout = 12000) {
  const res = await runGitResult(args, cwd, timeout);
  if (!res.ok) throw new Error(res.error);
  return res.stdout.trim();
}

const CONV_META_TTL_MS = 60_000;
const CONV_META_TIMEOUT_MS = 3000;
const REPO_INFO_GIT_TIMEOUT_MS = 3500;
const RESOLVE_PROJECT_NAME_TIMEOUT_MS = 2000;
const convMetaCache = new Map(); // convId -> { expiresAt, meta }
const THREAD_MODEL_RUNNING_TTL_MS = 3500;
const THREAD_MODEL_OPEN_DEBOUNCE_MS = 1500;
const THREAD_MODEL_OFFLINE_RETRY_MS = 15000;
const THREAD_MODEL_EMPTY_RETRY_MS = 10000;
const THREAD_PENDING_MODEL_IDLE_GRACE_MS = 15000;
const THREAD_MODEL_CACHE_MAX = 512;
const threadModelCache = new Map(); // convId -> { checkedAt, updatedAt, runState, modelDisplayName, resolvedModel, modelEnum, usage, genMetaCount, fromLs, archivedResolved }

const REPO_INFO_TTL_MS = 30_000;
const REPO_INFO_NEGATIVE_TTL_MS = 5_000;
const REPO_INFO_CACHE_MAX = 256;
const repoInfoCache = new Map(); // normPath -> { expiresAt, dirStamp, gitHeadPath, gitHeadStamp, gitHeadContent, worktreeDotGitPath, info }
let repoInfoGitSpawnCount = 0;

function storeLruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function storeLruSet(map, key, val, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, val);
  while (map.size > maxEntries) {
    map.delete(map.keys().next().value);
  }
}

const SYNC_CLAIM_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CLAIMS_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const CLAIM_STALE_MS = 30_000;
const CLAIM_DEAD_PID_MIN_AGE_MS = 2000;
const ARCHIVED_DIGEST_CACHE_MAX = 200;
const lastClaimsPruneAtByDir = new Map();
const archivedDigestCache = new Map();
let claimsPrunedCount = 0;
let claimsReaddirCount = 0;

function computeArchivedDigestFromDescriptors(descriptors = []) {
  if (!Array.isArray(descriptors) || descriptors.length === 0) return '0:empty';
  const hash = createHash('sha1');
  for (const d of descriptors) {
    const wtExists = Boolean(d.wtPath && d.gitExistsFlag !== 0 && existsSync(d.wtPath));
    hash.update(
      [
        d.threadId,
        d.localId,
        d.projectSeq,
        d.updatedAt,
        d.title,
        d.lastSummary,
        d.completionSummary,
        d.taskSnippet,
        d.branch,
        d.wtPath,
        d.gitExistsFlag,
        wtExists ? 1 : 0,
        d.lastCommit,
        d.aheadCount,
        d.dirtyCount,
        d.merged,
        d.mergeMethod,
        d.pushedToCoordinatorAt,
        d.notifiedCoordinatorAt,
        d.engine,
        d.modelDisplayName,
        d.totalTokens,
        d.totalMs,
        d.frozenAt,
        d.bucket,
        d.taskId,
        d.taskLocalId,
      ].join('\x00'),
    );
    hash.update('\n');
  }
  return `${descriptors.length}:${hash.digest('hex').slice(0, 16)}`;
}

function getScopeArchivedSummaryFromDb(db, stateDir, scopeKey = '') {
  const { dbKey, dv, ae, oe } = getDbArchivedCacheStamp(db, stateDir);
  const cleanScope = String(scopeKey || '').trim();
  const cacheKey = `${dbKey}|oe:${oe}\x00${cleanScope || '*'}`;
  const cached = storeLruGet(archivedDigestCache, cacheKey);
  if (cached && cached.ae === ae && cached.dv === dv) {
    return {
      archivedCount: cached.count,
      archivedDigest:
        cached.count === 0 ? '0:empty' : computeArchivedDigestFromDescriptors(cached.descriptors),
    };
  }

  const fp = queryScopeArchivedFingerprintInDb(db, cleanScope);
  if (cached && cached.ae === ae && cached.fingerprint === fp.fingerprint) {
    cached.dv = dv;
    return {
      archivedCount: cached.count,
      archivedDigest:
        cached.count === 0 ? '0:empty' : computeArchivedDigestFromDescriptors(cached.descriptors),
    };
  }

  if (fp.count === 0) {
    storeLruSet(
      archivedDigestCache,
      cacheKey,
      { ae, dv, fingerprint: fp.fingerprint, count: 0, descriptors: [] },
      ARCHIVED_DIGEST_CACHE_MAX,
    );
    return { archivedCount: 0, archivedDigest: '0:empty' };
  }

  const rows = queryArchivedDigestRowsByScope(db, cleanScope);
  let fallbackSeqMap = null;
  const descriptors = [];
  for (const r of rows) {
    let projectSeq = parsePositiveSeq(r.project_seq);
    let localId = String(r.local_id || '');
    if (projectSeq <= 0 && r.workspace_key) {
      if (!fallbackSeqMap) {
        const slots = queryThreadProjectSeqSlotsInScope(db, r.workspace_key);
        fallbackSeqMap = computeScopeProjectSeqMapFromSlots(slots).seqByThreadId;
      }
      const computedSeq = fallbackSeqMap.get(r.thread_id) || 0;
      if (computedSeq > 0) projectSeq = computedSeq;
    }
    const displayId = getThreadDisplayId({
      threadId: r.thread_id,
      localId,
      displayId: localId,
      projectSeq,
    });
    const effectiveLocalId =
      projectSeq > 0 && !parsePositiveSeq(r.project_seq)
        ? displayId || formatLocalThreadId(projectSeq)
        : displayId || localId;

    let gitObj = null;
    if (r.git_json) {
      try {
        gitObj = JSON.parse(r.git_json);
      } catch {
        gitObj = null;
      }
    }
    let usageObj = null;
    if (r.usage_json) {
      try {
        usageObj = JSON.parse(r.usage_json);
      } catch {
        usageObj = null;
      }
    }
    let durationObj = null;
    if (r.duration_json) {
      try {
        durationObj = JSON.parse(r.duration_json);
      } catch {
        durationObj = null;
      }
    }

    const rawTaskId = String(r._linked_task_key || '').trim();
    const sameTaskScope = Boolean(
      !rawTaskId ||
        !r.workspace_key ||
        !r._linked_task_workspace_key ||
        isSameScopeKey(r.workspace_key, r._linked_task_workspace_key),
    );
    const taskId = sameTaskScope ? rawTaskId : '';
    let taskLocalId = '';
    if (taskId) {
      taskLocalId =
        getTaskDisplayId({
          taskKey: taskId,
          localId: r._linked_task_local_id || '',
          id: r._linked_task_local_id || '',
          projectSeq: Number(r._linked_task_project_seq) || 0,
        }) || '';
    }

    const cleanDisplayModel = r.model_display_name
      ? sanitizeModelDisplayText(r.model_display_name)
      : '';
    const engine = getThreadEngineType({
      engine: r.engine,
      conversationId: r.conversation_id,
    });

    descriptors.push({
      threadId: r.thread_id || '',
      localId: effectiveLocalId || '',
      projectSeq: projectSeq || 0,
      updatedAt: r.updated_at || '',
      title: r.title || '',
      lastSummary: r.last_summary || '',
      completionSummary: r.completion_summary || '',
      taskSnippet: r.task_snippet || '',
      branch: r.branch || '',
      wtPath: String(r.worktree_path || '').trim(),
      gitExistsFlag: gitObj?.exists !== false ? 1 : 0,
      lastCommit: gitObj?.lastCommit || '',
      aheadCount: gitObj?.aheadCount || 0,
      dirtyCount: gitObj?.dirtyCount || 0,
      merged: Boolean(gitObj?.merged),
      mergeMethod: gitObj?.mergeMethod || '',
      pushedToCoordinatorAt: r.pushed_to_coordinator_at || '',
      notifiedCoordinatorAt: r.notified_coordinator_at || '',
      engine,
      modelDisplayName: cleanDisplayModel || '',
      totalTokens: usageObj?.totalTokens || 0,
      totalMs: durationObj?.totalMs ?? '',
      frozenAt: durationObj?.frozenAt || '',
      bucket: r.bucket || '',
      taskId,
      taskLocalId,
    });
  }

  storeLruSet(
    archivedDigestCache,
    cacheKey,
    { ae, dv, fingerprint: fp.fingerprint, count: descriptors.length, descriptors },
    ARCHIVED_DIGEST_CACHE_MAX,
  );
  return {
    archivedCount: descriptors.length,
    archivedDigest: computeArchivedDigestFromDescriptors(descriptors),
  };
}

function pruneSyncClaimsForThread(threadId, nowMs = Date.now()) {
  const tid = String(threadId || '').trim();
  if (!tid) return 0;
  try {
    const db = openStoreDb();
    const res = pruneSyncClaimsInDb(db, {
      threadId: tid,
      nowMs,
      isPidAliveFn: isProcessAlive,
    });
    const removed = Number(res?.pruned || 0);
    if (removed > 0) claimsPrunedCount += removed;
    return removed;
  } catch {
    return 0;
  }
}

export function pruneSyncClaims({
  reg = null,
  maxAgeMs = SYNC_CLAIM_RETENTION_MS,
  nowMs = Date.now(),
  force = false,
} = {}) {
  const stateDir = getStateDir();
  const effectiveNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const effectiveMaxAgeMs =
    Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) > 0
      ? Number(maxAgeMs)
      : SYNC_CLAIM_RETENTION_MS;
  if (!force) {
    const lastAt = lastClaimsPruneAtByDir.get(stateDir) || 0;
    if (lastAt > 0 && effectiveNow - lastAt < CLAIMS_PRUNE_INTERVAL_MS) {
      return { pruned: 0, scanned: 0, skipped: true };
    }
  }
  lastClaimsPruneAtByDir.set(stateDir, effectiveNow);

  try {
    const db = openStoreDb(stateDir);
    const res = pruneSyncClaimsInDb(db, {
      nowMs: effectiveNow,
      maxAgeMs: effectiveMaxAgeMs,
      isPidAliveFn: isProcessAlive,
    });
    const pruned = Number(res?.pruned || 0);
    const scanned = Number(res?.scanned || 0);
    if (pruned > 0) claimsPrunedCount += pruned;
    return { pruned, scanned, skipped: false };
  } catch {
    return { pruned: 0, scanned: 0, skipped: true };
  }
}

export function resetRepoInfoCache() {
  repoInfoCache.clear();
  repoInfoGitSpawnCount = 0;
}

export function resetStorePerfCaches() {
  repoInfoCache.clear();
  threadModelCache.clear();
  convMetaCache.clear();
  resetCoordinatorLiveCache();
  lastClaimsPruneAtByDir.clear();
  archivedDigestCache.clear();
  baseBranchRefCache.clear();
  packedRefsCache.clear();
  worktreeGitCache.clear();
  lastCommitByShaCache.clear();
  aheadMergedCache.clear();
  worktreeGitGlobalInvEpoch += 1;
  worktreeGitInvEpoch.clear();
  resolvedGitExeCache = { pathEnv: null, exe: 'git' };
  registryReadCache = null;
  repoInfoGitSpawnCount = 0;
  worktreeGitSpawnCount = 0;
  worktreeGitCacheHitCount = 0;
  gitPeakConcurrency = 0;
  registryDiskReads = 0;
  registryCacheHits = 0;
  claimsPrunedCount = 0;
  claimsReaddirCount = 0;
  resetDbPerfStats();
  try {
    closeStoreDb();
  } catch {
    // Ignore close errors during test cache resets
  }
}

export function getStorePerfCounters() {
  const dbStats = getDbPerfStats();
  return {
    repoInfoGitSpawns: repoInfoGitSpawnCount,
    worktreeGitSpawns: worktreeGitSpawnCount,
    worktreeGitCacheHits: worktreeGitCacheHitCount,
    maxConcurrentGitSpawns: gitPeakConcurrency,
    repoInfoCacheSize: repoInfoCache.size,
    threadModelCacheSize: threadModelCache.size,
    registryDiskReads,
    registryCacheHits,
    dbQueries: dbStats.queries,
    dbWriteTxns: dbStats.writeTxns,
    dbFullSnapshotReads: dbStats.fullSnapshotReads,
    dbFullSnapshotWrites: dbStats.fullSnapshotWrites,
    claimsPrunedCount,
    claimsReaddirCount,
  };
}

async function resolveNonTierModelDisplay(
  rawModel,
  { allowCachedOnly = false, settingsLabels = null } = {},
) {
  const raw = String(rawModel || '').trim();
  if (!raw || isTierAlias(raw)) return '';
  if (isHumanDisplayLabel(raw)) {
    return sanitizeModelDisplayText(raw);
  }
  const lookup = await getModelConfigLookup({ timeoutMs: 2500, allowCachedOnly });
  const mapped = resolveModelLabelFromLookup(raw, lookup);
  if (mapped) return sanitizeModelDisplayText(mapped);
  const labelsMap = settingsLabels || loadSettings().labels || {};
  const cachedLabel = labelsMap?.[raw] || '';
  if (cachedLabel) return sanitizeModelDisplayText(cachedLabel);
  return /^MODEL_PLACEHOLDER_/i.test(raw) ? '' : formatModelDisplay(raw);
}

function matchSelectableModelInList(rawInput, models) {
  const raw = String(rawInput || '').trim();
  if (!raw || isTierAlias(raw) || !Array.isArray(models) || !models.length) return null;
  const cleanRaw = sanitizeModelDisplayText(raw);
  const lower = raw.toLowerCase();
  const cleanLower = cleanRaw.toLowerCase();
  const untiered = lower.replace(/-tiered-/g, '-');
  const exact =
    models.find(
      (m) =>
        m.id === raw ||
        m.modelId === raw ||
        m.modelEnum === raw ||
        m.modelAlias === raw ||
        m.label === raw ||
        (cleanRaw && m.label === cleanRaw),
    ) ||
    models.find(
      (m) =>
        (m.id && m.id.toLowerCase() === lower) ||
        (m.modelId && m.modelId.toLowerCase() === lower) ||
        (m.modelId && m.modelId.toLowerCase().replace(/-tiered-/g, '-') === untiered) ||
        (m.label && (m.label.toLowerCase() === lower || m.label.toLowerCase() === cleanLower)),
    ) ||
    null;
  if (exact) return exact;
  if (!/^MODEL_PLACEHOLDER_/i.test(raw)) {
    const variantMatches = models.filter(
      (m) =>
        isSameModelVariant(cleanRaw, m.modelId || m.id || m.label) ||
        (m.label && isSameModelVariant(cleanRaw, m.label)),
    );
    if (variantMatches.length === 1) return variantMatches[0];
  }
  return null;
}

async function findSelectableModelMatch(rawInput, { allowCachedOnly = false } = {}) {
  const raw = String(rawInput || '').trim();
  if (!raw || isTierAlias(raw)) return null;
  const models = await getSelectableModels({ timeoutMs: 2500, allowCachedOnly });
  return matchSelectableModelInList(raw, models);
}

const TIER_CONFLICT_VENDOR_RE =
  /\b(?:claude|openai|chatgpt|codex|qwen|deepseek|llama|mistral)\b/i;

function catalogModelSearchText(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return [entry.label, entry.modelId, entry.id, entry.familyName]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .join(' ');
}

function getConcreteCatalogModelEnum(entry) {
  const cand = String(entry?.modelEnum || entry?.modelOrAlias?.model || '').trim();
  return isConcreteModelEnum(cand) ? cand : '';
}

function pickSingleConcreteTierMatch(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const defaultMatches = candidates.filter((m) => Boolean(m.isDefault));
  if (defaultMatches.length === 1) return defaultMatches[0];
  const recommendedMatches = candidates.filter((m) => Boolean(m.isRecommended));
  if (recommendedMatches.length === 1) return recommendedMatches[0];
  return null;
}

/**
 * Resolves a tier alias (`pro` / `flash` / `flash_lite`) to an unambiguous concrete Gemini
 * catalog entry with a `MODEL_*` enum so initial SendUserCascadeMessage can unlock `update_steps`
 * without model drift. Returns `null` when offline or ambiguous so dispatch falls back safely.
 */
function resolveConcreteCatalogModelForTier(tierAlias, catalogModels = []) {
  const tierKey = canonicalizeTierAlias(tierAlias);
  if (!tierKey || !Array.isArray(catalogModels) || catalogModels.length === 0) {
    return null;
  }
  const geminiConcreteEntries = catalogModels.filter((m) => {
    if (!getConcreteCatalogModelEnum(m)) return false;
    const txt = catalogModelSearchText(m);
    return /\bgemini\b/i.test(txt) && !TIER_CONFLICT_VENDOR_RE.test(txt);
  });
  if (geminiConcreteEntries.length === 0) return null;

  if (tierKey === 'flash_lite') {
    const liteMatches = geminiConcreteEntries.filter((m) =>
      /\bflash[-_\s]*lite\b|\blite\b/i.test(catalogModelSearchText(m)),
    );
    return pickSingleConcreteTierMatch(liteMatches);
  }

  if (tierKey === 'flash') {
    const flashMatches = geminiConcreteEntries.filter((m) => {
      const txt = catalogModelSearchText(m);
      return /\bflash\b/i.test(txt) && !/\b(?:flash[-_\s]*lite|lite)\b/i.test(txt);
    });
    return pickSingleConcreteTierMatch(flashMatches);
  }

  if (tierKey === 'pro') {
    const nonFlashCandidates = geminiConcreteEntries.filter(
      (m) => !/\b(?:flash|lite)\b/i.test(catalogModelSearchText(m)),
    );
    const directPick = pickSingleConcreteTierMatch(nonFlashCandidates);
    if (directPick) return directPick;
    const namedPro = nonFlashCandidates.filter((m) => /\bpro\b/i.test(catalogModelSearchText(m)));
    return pickSingleConcreteTierMatch(namedPro);
  }

  return null;
}

function loadScopeContextFromDb(
  scopeKey = '',
  {
    db = null,
    includeActiveThreads = true,
    includeArchivedLinkedThreads = false,
    includeTasks = true,
    includeArchivedTasks = false,
    includePendingDecisions = false,
    includeAllDecisions = false,
    includeDismissedAuto = false,
    includeWatchdog = false,
    includeInFlightAuto = false,
    includeTaskPrompt = false,
    includeAllCoordinators = false,
  } = {},
) {
  const activeDb = db || openStoreDb();
  const cleanScope = String(scopeKey || '').trim();
  const coordinators = {};
  if (includeAllCoordinators) {
    Object.assign(coordinators, queryAllCoordinators(activeDb));
  } else if (cleanScope) {
    const c = queryCoordinatorByScope(activeDb, cleanScope);
    if (c) coordinators[c.key] = c;
  }

  const threads = {};
  if (includeActiveThreads && cleanScope) {
    for (const t of queryActiveThreadsByScope(activeDb, cleanScope, { includeTaskPrompt })) {
      threads[t.threadId] = t;
    }
  }
  if (includeArchivedLinkedThreads && cleanScope) {
    for (const t of queryArchivedLinkedThreadsForActiveTasks(activeDb, cleanScope)) {
      if (!threads[t.threadId]) threads[t.threadId] = t;
    }
  }

  const tasks = {};
  let archivedTasksCount = 0;
  if (includeTasks && cleanScope) {
    for (const tk of queryTasksByScope(activeDb, cleanScope, { includeArchived: includeArchivedTasks })) {
      tasks[tk.taskKey] = tk;
    }
    archivedTasksCount = includeArchivedTasks
      ? Object.values(tasks).filter((x) => x.status === 'archived').length
      : queryArchivedTasksCountByScope(activeDb, cleanScope);
  }

  const decisions = {};
  if ((includeAllDecisions || includePendingDecisions) && cleanScope) {
    const list = includeAllDecisions
      ? queryDecisionsByScope(activeDb, cleanScope)
      : queryPendingDecisionsByScope(activeDb, cleanScope);
    for (const d of list) decisions[d.id] = d;
  }

  const dismissedAutoDecisions =
    includeDismissedAuto && cleanScope ? queryDismissedAutoDecisionsByScope(activeDb, cleanScope) : {};

  const watchdogState = {};
  if (includeWatchdog && cleanScope) {
    const wd = queryWatchdogStateByScope(activeDb, cleanScope);
    if (wd) watchdogState[wd.scopeKey] = wd;
  }

  const inFlightAutoDecisions = includeInFlightAuto ? queryInFlightAutoDecisions(activeDb) : {};

  return {
    version: 1,
    coordinators,
    threads,
    tasks,
    decisions,
    dismissedAutoDecisions,
    inFlightAutoDecisions,
    watchdogState,
    __isDbScopeContext: true,
    __db: activeDb,
    __scopeKey: cleanScope,
    __archivedTasksCount: archivedTasksCount,
  };
}

function lookupCoordinatorForScope(
  reg,
  { scopeKey = '', workspacePath = '', projectId = '', conversationId = '' } = {},
) {
  if (!reg || reg.__isDbScopeContext) {
    const db = reg?.__db || openStoreDb();
    if (scopeKey) {
      const direct = queryCoordinatorByScope(db, scopeKey);
      if (direct) return direct;
    }
    const candidates = [scopeKey, workspacePath].filter(Boolean);
    const fsCands = candidates.filter((c) => isFilesystemPathKey(c)).map((c) => normalizeKey(c));
    if (fsCands.length > 0) {
      for (const normCand of fsCands) {
        const byNorm = queryCoordinatorByScope(db, normCand);
        if (byNorm) return byNorm;
      }
      const allCoords = queryAllCoordinators(db);
      for (const normCand of fsCands) {
        for (const [ck, c] of Object.entries(allCoords)) {
          if (isFilesystemPathKey(ck) && normalizeKey(ck) === normCand) return c;
        }
      }
    }
    if (projectId) {
      const byProj = queryCoordinatorByProjectId(db, projectId);
      if (byProj?.coordinator) return byProj.coordinator;
    }
    if (conversationId) {
      const byConv = queryCoordinatorByConversationId(db, conversationId);
      if (byConv?.coordinator) return byConv.coordinator;
    }
    return null;
  }

  const coords = reg?.coordinators && typeof reg.coordinators === 'object' ? reg.coordinators : {};
  if (scopeKey && coords[scopeKey]) return coords[scopeKey];
  const candidates = [scopeKey, workspacePath].filter(Boolean);
  for (const cand of candidates) {
    if (!isFilesystemPathKey(cand)) continue;
    const normCand = normalizeKey(cand);
    for (const [ck, c] of Object.entries(coords)) {
      if (isFilesystemPathKey(ck) && normalizeKey(ck) === normCand) return c;
    }
  }
  if (projectId) {
    const byProj = Object.values(coords).find((c) => c?.projectId === projectId);
    if (byProj) return byProj;
  }
  if (conversationId) {
    const byConv = Object.values(coords).find((c) => c?.conversationId === conversationId);
    if (byConv) return byConv;
  }
  return null;
}

function resolveTargetCoordinatorId({
  coordinatorId = '',
  conversationId = '',
  scopeKey = '',
  workspacePath = '',
  projectId = '',
  reg = null,
} = {}) {
  const explicitCoordId = String(coordinatorId || '').trim();
  const explicitConvId = String(conversationId || '').trim();
  if (!reg || reg.__isDbScopeContext) {
    const db = reg?.__db || openStoreDb();
    const isWorkerConv = (id) => Boolean(id && queryThreadByConversationId(db, id, { includeTaskPrompt: false }));
    const coordRecord = lookupCoordinatorForScope(reg || { __isDbScopeContext: true, __db: db }, {
      scopeKey,
      workspacePath,
      projectId,
      conversationId: explicitCoordId || explicitConvId,
    });
    const retiredExplicitOwner = explicitCoordId
      ? findRetiredCoordinatorOwner({ __isDbScopeContext: true, __db: db }, explicitCoordId)
      : null;
    const isRetiredExplicitCoord = Boolean(
      retiredExplicitOwner ||
        (explicitCoordId &&
          coordRecord?.conversationId &&
          coordRecord.conversationId !== explicitCoordId &&
          Array.isArray(coordRecord.retiredCoordinatorIds) &&
          coordRecord.retiredCoordinatorIds.includes(explicitCoordId)),
    );
    if (explicitCoordId && !isWorkerConv(explicitCoordId) && !isRetiredExplicitCoord) {
      return explicitCoordId;
    }
    if (coordRecord?.conversationId) {
      return String(coordRecord.conversationId).trim();
    }
    if (retiredExplicitOwner?.conversationId) {
      return String(retiredExplicitOwner.conversationId).trim();
    }
    if (explicitConvId) {
      const workerMatch = queryThreadByConversationId(db, explicitConvId, { includeTaskPrompt: false });
      if (workerMatch) {
        const wCoord = workerMatch.workspaceKey
          ? queryCoordinatorByScope(db, workerMatch.workspaceKey)
          : null;
        return String(wCoord?.conversationId || workerMatch.coordinatorId || '').trim();
      }
      const retiredOwner = findRetiredCoordinatorOwner({ __isDbScopeContext: true, __db: db }, explicitConvId);
      if (retiredOwner?.conversationId) {
        return String(retiredOwner.conversationId).trim();
      }
      return explicitConvId;
    }
    return '';
  }

  const activeReg = reg;
  const threads = Object.values(activeReg.threads || {});

  const isWorkerConv = (id) => Boolean(id && threads.some((t) => t?.conversationId === id));
  const coordRecord = lookupCoordinatorForScope(activeReg, {
    scopeKey,
    workspacePath,
    projectId,
    conversationId: explicitCoordId || explicitConvId,
  });

  const retiredExplicitOwner = explicitCoordId
    ? findRetiredCoordinatorOwner(activeReg, explicitCoordId)
    : null;
  const isRetiredExplicitCoord = Boolean(
    retiredExplicitOwner ||
      (explicitCoordId &&
        coordRecord?.conversationId &&
        coordRecord.conversationId !== explicitCoordId &&
        Array.isArray(coordRecord.retiredCoordinatorIds) &&
        coordRecord.retiredCoordinatorIds.includes(explicitCoordId)),
  );

  if (explicitCoordId && !isWorkerConv(explicitCoordId) && !isRetiredExplicitCoord) {
    return explicitCoordId;
  }
  if (coordRecord?.conversationId) {
    return String(coordRecord.conversationId).trim();
  }
  if (retiredExplicitOwner?.conversationId) {
    return String(retiredExplicitOwner.conversationId).trim();
  }
  if (explicitConvId) {
    const workerMatch = threads.find((t) => t?.conversationId === explicitConvId);
    if (workerMatch) {
      return String(
        activeReg.coordinators?.[workerMatch.workspaceKey]?.conversationId ||
          workerMatch.coordinatorId ||
          '',
      ).trim();
    }
    const retiredOwner = findRetiredCoordinatorOwner(activeReg, explicitConvId);
    if (retiredOwner?.conversationId) {
      return String(retiredOwner.conversationId).trim();
    }
    return explicitConvId;
  }
  return '';
}

/**
 * Dynamically resolves the active Coordinator conversation's live model (via LS generator metadata,
 * falling back to transcript.jsonl) and normalizes it into a CreateConversation-compatible modelId
 * slug, MODEL_* enum, or safe 'pro' fallback. Never returns literal 'inherit' or human labels.
 */
export async function resolveInheritedCoordinatorModel({
  coordinatorId = '',
  conversationId = '',
  workspacePath = '',
  workspaceKey = '',
  projectId = '',
  reg = null,
  catalogModels = null,
  settingsLabels = null,
  allowCachedOnly = false,
  lsTimeoutMs = 2500,
} = {}) {
  const activeReg = reg || { __isDbScopeContext: true, __db: openStoreDb() };
  let effectiveScopeKey = String(workspaceKey || '').trim();
  let effectiveWorkspacePath = String(workspacePath || '').trim();
  let effectiveProjectId = String(projectId || '').trim();

  if (
    !allowCachedOnly &&
    !effectiveScopeKey &&
    (effectiveWorkspacePath || coordinatorId || conversationId || effectiveProjectId)
  ) {
    const scope = await resolveProjectScope({
      workspacePath: effectiveWorkspacePath,
      conversationId: conversationId || coordinatorId,
      coordinatorId,
      projectId: effectiveProjectId,
      reg: activeReg,
    });
    effectiveScopeKey = scope.scopeKey || '';
    effectiveProjectId = effectiveProjectId || scope.projectId || '';
    if (!effectiveWorkspacePath && scope.baseDir) effectiveWorkspacePath = scope.baseDir;
  }

  const targetCoordId = resolveTargetCoordinatorId({
    coordinatorId,
    conversationId,
    scopeKey: effectiveScopeKey,
    workspacePath: effectiveWorkspacePath,
    projectId: effectiveProjectId,
    reg: activeReg,
  });

  if (!targetCoordId) {
    return {
      coordinatorId: '',
      model: 'pro',
      displayName: '',
      modelEnum: '',
      matched: null,
      source: 'fallback',
    };
  }

  let models = Array.isArray(catalogModels) ? catalogModels : null;
  if (!models) {
    try {
      models = await getSelectableModels({
        timeoutMs: Math.max(200, Number(lsTimeoutMs) || 2500),
        allowCachedOnly,
      });
    } catch {
      models = [];
    }
  }
  const labelsMap = settingsLabels || loadSettings().labels || {};

  let genRes = { ok: false, info: null, count: 0 };
  if (allowCachedOnly) {
    const cachedCoord = threadModelCache.get(targetCoordId);
    if (
      cachedCoord &&
      (cachedCoord.modelDisplayName || cachedCoord.resolvedModel || cachedCoord.modelEnum)
    ) {
      genRes = {
        ok: true,
        info: {
          displayName: cachedCoord.modelDisplayName || '',
          responseModel: cachedCoord.resolvedModel || '',
          modelEnum: cachedCoord.modelEnum || '',
        },
        count: cachedCoord.genMetaCount || 0,
      };
    }
  } else {
    try {
      genRes = await getThreadGeneratorModel(targetCoordId, Math.max(200, Number(lsTimeoutMs) || 2500));
    } catch {
      genRes = { ok: false, info: null, count: 0 };
    }
    if (genRes.ok && genRes.info) {
      const prevCached = threadModelCache.get(targetCoordId) || {};
      threadModelCache.set(targetCoordId, {
        ...prevCached,
        checkedAt: Date.now(),
        modelDisplayName: genRes.info.displayName || prevCached.modelDisplayName || '',
        resolvedModel: genRes.info.responseModel || genRes.info.modelEnum || prevCached.resolvedModel || '',
        modelEnum: genRes.info.modelEnum || prevCached.modelEnum || '',
        genMetaCount: Number.isInteger(genRes.count) ? genRes.count : prevCached.genMetaCount || 0,
        fromLs: true,
      });
    } else if (genRes.ok && !genRes.info) {
      threadModelCache.delete(targetCoordId);
    }
  }

  let txModel = { displayName: '', modelSlug: '' };
  if (!genRes.ok || !genRes.info || (!genRes.info.responseModel && !genRes.info.modelEnum)) {
    txModel = extractTranscriptModel(targetCoordId);
  }

  const rawCandidates = [];
  if (genRes.info) {
    if (genRes.info.modelEnum) rawCandidates.push(genRes.info.modelEnum);
    if (genRes.info.responseModel) rawCandidates.push(genRes.info.responseModel);
    if (genRes.info.displayName) rawCandidates.push(genRes.info.displayName);
  }
  // When transcript has a displayName (either newer <USER_SETTINGS_CHANGE> or matching family), prefer it first
  if (txModel.displayName) rawCandidates.push(txModel.displayName);
  if (txModel.modelSlug) rawCandidates.push(txModel.modelSlug);

  const knownDisplayName = sanitizeModelDisplayText(genRes.info?.displayName || txModel.displayName || '');

  if (models.length > 0) {
    for (const cand of rawCandidates) {
      const hit = matchSelectableModelInList(cand, models);
      if (hit) {
        const resolvedModel = hit.modelId || hit.modelEnum || '';
        if (resolvedModel && !isInheritModel(resolvedModel) && !isOmittedOrDefaultModel(resolvedModel)) {
          return {
            coordinatorId: targetCoordId,
            model: resolvedModel,
            displayName: sanitizeModelDisplayText(
              hit.label || knownDisplayName || formatModelDisplay(resolvedModel),
            ),
            modelEnum: hit.modelEnum || genRes.info?.modelEnum || '',
            matched: hit,
            source: genRes.ok && genRes.info ? 'ls' : 'transcript',
          };
        }
      }
    }
  }

  const txSlugValid =
    txModel.modelSlug &&
    (!txModel.displayName || !hasKnownModelConflict(txModel.displayName, txModel.modelSlug))
      ? txModel.modelSlug
      : '';
  const slugCand = String(genRes.info?.responseModel || txSlugValid || '').trim();
  const enumCand = String(
    genRes.info?.modelEnum ||
      (isConcreteModelEnum(txSlugValid) ? txSlugValid : '') ||
      '',
  ).trim();
  const safeSlug =
    slugCand &&
    !isInheritModel(slugCand) &&
    !isOmittedOrDefaultModel(slugCand) &&
    !isHumanDisplayLabel(slugCand) &&
    !/^MODEL_/i.test(slugCand)
      ? slugCand
      : '';
  const safeEnum =
    enumCand &&
    !isInheritModel(enumCand) &&
    !isOmittedOrDefaultModel(enumCand) &&
    isConcreteModelEnum(enumCand)
      ? enumCand
      : '';

  if (safeSlug || safeEnum) {
    const fallbackModel = safeSlug || safeEnum;
    const fallbackLabel = sanitizeModelDisplayText(
      knownDisplayName ||
        labelsMap[fallbackModel] ||
        (safeEnum && labelsMap[safeEnum]) ||
        (!/^MODEL_PLACEHOLDER_/i.test(fallbackModel) ? formatModelDisplay(fallbackModel) : ''),
    );
    return {
      coordinatorId: targetCoordId,
      model: fallbackModel,
      displayName: fallbackLabel,
      modelEnum: safeEnum,
      matched: null,
      source: genRes.ok && genRes.info ? 'ls' : 'transcript',
    };
  }

  if (knownDisplayName && labelsMap && typeof labelsMap === 'object') {
    const labelEntry = Object.entries(labelsMap).find(([, lbl]) => {
      const cleanLbl = sanitizeModelDisplayText(lbl);
      return cleanLbl && cleanLbl.toLowerCase() === knownDisplayName.toLowerCase();
    });
    if (labelEntry) {
      const savedKey = String(labelEntry[0] || '').trim();
      if (
        savedKey &&
        !isInheritModel(savedKey) &&
        !isOmittedOrDefaultModel(savedKey) &&
        !isHumanDisplayLabel(savedKey)
      ) {
        return {
          coordinatorId: targetCoordId,
          model: savedKey,
          displayName: knownDisplayName,
          modelEnum: isConcreteModelEnum(savedKey) ? savedKey : '',
          matched: null,
          source: genRes.ok && genRes.info ? 'ls' : 'transcript',
        };
      }
    }
  }

  return {
    coordinatorId: targetCoordId,
    model: 'pro',
    displayName: knownDisplayName,
    modelEnum: '',
    matched: null,
    source: knownDisplayName ? (genRes.ok && genRes.info ? 'ls' : 'transcript') : 'fallback',
  };
}

function resolveModelEntryFromCatalog(
  rawInput,
  catalogModels = [],
  labelsMap = {},
  coordInfo = null,
) {
  const raw = String(rawInput || '').trim();
  if (isOmittedOrDefaultModel(raw) || isInvalidStoredAgyToken(raw)) {
    return {
      raw: '',
      canonical: '',
      createModelArg: '',
      label: '',
      modelId: '',
      modelEnum: '',
      matched: null,
      isTier: false,
      isInherit: false,
    };
  }
  if (isInheritModel(raw)) {
    const coordDisplay = coordInfo?.displayName || '';
    return {
      raw,
      canonical: 'inherit',
      createModelArg: 'inherit',
      label: coordDisplay ? `Follow Coordinator (${coordDisplay})` : formatModelDisplay('inherit'),
      modelId: coordInfo?.model || '',
      modelEnum: coordInfo?.modelEnum || '',
      matched: coordInfo?.matched || null,
      isTier: false,
      isInherit: true,
    };
  }
  const tier = canonicalizeTierAlias(raw);
  if (tier) {
    return {
      raw,
      canonical: tier,
      createModelArg: tier,
      label: formatModelDisplay(tier),
      modelId: '',
      modelEnum: '',
      matched: null,
      isTier: true,
      isInherit: false,
    };
  }
  const matched = matchSelectableModelInList(raw, catalogModels);
  if (matched) {
    const createModelArg = matched.modelId || matched.modelEnum || 'pro';
    const canonical = isHumanDisplayLabel(raw) ? createModelArg : raw;
    return {
      raw,
      canonical,
      createModelArg,
      label: sanitizeModelDisplayText(matched.label || formatModelDisplay(createModelArg)),
      modelId: matched.modelId || '',
      modelEnum: matched.modelEnum || '',
      matched,
      isTier: false,
      isInherit: false,
    };
  }
  if (isHumanDisplayLabel(raw)) {
    return {
      raw,
      canonical: 'pro',
      createModelArg: 'pro',
      label: formatModelDisplay('pro'),
      modelId: '',
      modelEnum: '',
      matched: null,
      isTier: true,
      isInherit: false,
    };
  }
  const cachedLabel = sanitizeModelDisplayText(labelsMap?.[raw] || '');
  const fallbackLabel =
    cachedLabel || (/^MODEL_PLACEHOLDER_/i.test(raw) ? raw : formatModelDisplay(raw));
  return {
    raw,
    canonical: raw,
    createModelArg: raw,
    label: fallbackLabel || raw,
    modelId: /^MODEL_/i.test(raw) ? '' : raw,
    modelEnum: isConcreteModelEnum(raw) ? raw : '',
    matched: null,
    isTier: false,
    isInherit: false,
  };
}

export function canonicalizeModelForSettings(rawInput, catalogModels = []) {
  const s = String(rawInput || '').trim();
  if (isInheritModel(s)) return { value: 'inherit', label: formatModelDisplay('inherit') };
  if (isOmittedOrDefaultModel(s) || isInvalidStoredAgyToken(s)) return { value: '', label: '' };
  const tier = canonicalizeTierAlias(s);
  if (tier) return { value: tier, label: formatModelDisplay(tier) };
  const matched = matchSelectableModelInList(s, catalogModels);
  if (matched) {
    const value = matched.modelId || matched.modelEnum || s;
    return { value, label: sanitizeModelDisplayText(matched.label || '') };
  }
  return { value: s, label: '' };
}

function parseBoolLike(val, defaultVal = false) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return defaultVal;
}

function withSoftTimeout(promise, timeoutMs, fallbackVal = null) {
  const ms = Math.max(50, Number(timeoutMs) || 1500);
  const guarded = Promise.resolve(promise).catch(() => fallbackVal);
  return new Promise((resolveOut) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveOut(fallbackVal);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    guarded.then((val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOut(val);
    });
  });
}

function isNormalizedPathEqualOrDescendant(childNorm, parentNorm) {
  if (!childNorm || !parentNorm) return false;
  if (childNorm === parentNorm) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = parentNorm.endsWith(sep) ? parentNorm : `${parentNorm}${sep}`;
  return childNorm.startsWith(prefix);
}

function inferScopeKeyFromRegistry(
  { workspacePath = '', conversationId = '', coordinatorId = '', projectId = '' } = {},
  reg = null,
) {
  if (!reg || reg.__isDbScopeContext) {
    const db = reg?.__db || openStoreDb();
    const convId = String(conversationId || coordinatorId || '').trim();
    if (convId) {
      const thrHit = queryThreadByConversationId(db, convId, { includeTaskPrompt: false });
      if (thrHit?.workspaceKey) return String(thrHit.workspaceKey);
      const coordHit = queryCoordinatorByConversationId(db, convId);
      if (coordHit?.coordinator?.key) return String(coordHit.coordinator.key);
      const retiredHit = findRetiredCoordinatorOwner({ __isDbScopeContext: true, __db: db }, convId);
      if (retiredHit?.key) return String(retiredHit.key);
    }

    const cleanWs = uriToPath(workspacePath);
    if (cleanWs) {
      const normWs = normalizeKey(cleanWs);
      const pathRows = queryAllThreadPathDescriptors(db);
      const wtHit = pathRows.find(
        (t) =>
          t?.worktree_path &&
          t?.workspace_key &&
          isNormalizedPathEqualOrDescendant(normWs, normalizeKey(t.worktree_path)),
      );
      if (wtHit?.workspace_key) return String(wtHit.workspace_key);

      const directCoord = queryCoordinatorByScope(db, normWs);
      if (directCoord?.key) return String(directCoord.key);

      const allCoords = queryAllCoordinators(db);
      for (const [ck, c] of Object.entries(allCoords)) {
        if (isFilesystemPathKey(ck) && normalizeKey(ck) === normWs) return ck;
        const roots = [c?.repoRoot, c?.workspacePath].filter(Boolean);
        if (roots.some((r) => normalizeKey(r) === normWs)) return ck;
      }

      let bestAncestorKey = '';
      let bestAncestorLen = 0;
      for (const [ck, c] of Object.entries(allCoords)) {
        const roots = [
          ...(isFilesystemPathKey(ck) ? [ck] : []),
          c?.repoRoot,
          c?.workspacePath,
        ].filter(Boolean);
        for (const r of roots) {
          const normRoot = normalizeKey(r);
          if (
            isNormalizedPathEqualOrDescendant(normWs, normRoot) &&
            normRoot.length > bestAncestorLen
          ) {
            bestAncestorLen = normRoot.length;
            bestAncestorKey = ck;
          }
        }
      }
      if (bestAncestorKey) return bestAncestorKey;
    }

    const cleanProj =
      projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';
    if (cleanProj) {
      const projCoord = queryCoordinatorByProjectId(db, cleanProj);
      if (projCoord?.coordinator?.key) return String(projCoord.coordinator.key);
      return `project:${cleanProj}`;
    }
    return '';
  }

  const activeReg = reg;
  const coords = activeReg?.coordinators && typeof activeReg.coordinators === 'object' ? activeReg.coordinators : {};
  const threads = activeReg?.threads && typeof activeReg.threads === 'object' ? activeReg.threads : {};

  // 1. Conversation ID -> registered Worker Thread or Coordinator (including retired IDs) takes highest priority
  const convId = String(conversationId || coordinatorId || '').trim();
  if (convId) {
    const thrHit = Object.values(threads).find((t) => t?.conversationId === convId && t?.workspaceKey);
    if (thrHit?.workspaceKey) return String(thrHit.workspaceKey);
    const coordHit = Object.values(coords).find((c) => c?.conversationId === convId && c?.key);
    if (coordHit?.key) return String(coordHit.key);
    const retiredHit = Object.values(coords).find(
      (c) =>
        c?.key &&
        Array.isArray(c.retiredCoordinatorIds) &&
        c.retiredCoordinatorIds.includes(convId),
    );
    if (retiredHit?.key) return String(retiredHit.key);
  }

  // 2. Workspace path -> match known thread worktreePath or registered coordinator root/ancestor (never bare existsSync)
  const cleanWs = uriToPath(workspacePath);
  if (cleanWs) {
    const normWs = normalizeKey(cleanWs);
    const wtHit = Object.values(threads).find(
      (t) =>
        t?.worktreePath &&
        t?.workspaceKey &&
        isNormalizedPathEqualOrDescendant(normWs, normalizeKey(t.worktreePath)),
    );
    if (wtHit?.workspaceKey) return String(wtHit.workspaceKey);

    if (coords[normWs]) return normWs;
    for (const [ck, c] of Object.entries(coords)) {
      if (isFilesystemPathKey(ck) && normalizeKey(ck) === normWs) return ck;
      const roots = [c?.repoRoot, c?.workspacePath].filter(Boolean);
      if (roots.some((r) => normalizeKey(r) === normWs)) return ck;
    }

    let bestAncestorKey = '';
    let bestAncestorLen = 0;
    for (const [ck, c] of Object.entries(coords)) {
      const roots = [
        ...(isFilesystemPathKey(ck) ? [ck] : []),
        c?.repoRoot,
        c?.workspacePath,
      ].filter(Boolean);
      for (const r of roots) {
        const normRoot = normalizeKey(r);
        if (
          isNormalizedPathEqualOrDescendant(normWs, normRoot) &&
          normRoot.length > bestAncestorLen
        ) {
          bestAncestorLen = normRoot.length;
          bestAncestorKey = ck;
        }
      }
    }
    if (bestAncestorKey) return bestAncestorKey;
  }

  // 3. Explicit projectId -> registered coordinator or project:<id>
  const cleanProj =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';
  if (cleanProj) {
    const projCoord = Object.values(coords).find((c) => c?.projectId === cleanProj && c?.key);
    if (projCoord?.key) return String(projCoord.key);
    return `project:${cleanProj}`;
  }
  return '';
}

export function buildFallbackEffectiveSettings(
  settingsInput = null,
  { scopeKey = '', workspacePath = '', reg = null, catalogModels = [] } = {},
) {
  const settings = normalizeSettingsDoc(settingsInput || loadSettings());
  const cleanScopeKey = String(scopeKey || '').trim();
  const coord = cleanScopeKey
    ? lookupCoordinatorForScope(reg || { __isDbScopeContext: true, __db: openStoreDb() }, {
        scopeKey: cleanScopeKey,
        workspacePath,
      })
    : null;
  const scopeKind = !cleanScopeKey
    ? 'unscoped'
    : cleanScopeKey.startsWith('project:')
      ? 'project'
      : cleanScopeKey.startsWith('conv:')
        ? 'conversation'
        : 'workspace';
  const scopeProjectName = String(coord?.projectName || '').trim();
  let scopeLabel = scopeProjectName;
  if (!scopeLabel && coord?.title) {
    scopeLabel = String(coord.title).replace(/^(?:\[Coordinator\]\s*)+/i, '').trim();
  } else if (!scopeLabel && cleanScopeKey && isFilesystemPathKey(cleanScopeKey)) {
    scopeLabel = basename(cleanScopeKey);
  }

  const cachedCoord = coord?.conversationId ? threadModelCache.get(coord.conversationId) : null;
  const coordDisplay = sanitizeModelDisplayText(cachedCoord?.modelDisplayName || '');
  const coordModel = String(cachedCoord?.resolvedModel || cachedCoord?.modelEnum || '').trim();
  const coordCtx = coordDisplay || coordModel
    ? {
        coordinatorId: coord?.conversationId || '',
        model: coordModel || 'pro',
        displayName: coordDisplay || (coordModel ? formatModelDisplay(coordModel) : ''),
        modelEnum: cachedCoord?.modelEnum || '',
        matched: null,
      }
    : null;

  const globalWorktreeRaw = normalizeStoredModelValue(settings.defaults?.worktreeModel, 'inherit');
  const globalReadOnlyRaw = normalizeStoredModelValue(settings.defaults?.readOnlyModel, 'inherit');
  const globalReviewRaw = normalizeStoredModelValue(settings.defaults?.reviewModel, 'inherit');
  const projEntry = cleanScopeKey
    ? lookupProjectSettingsEntry(settings.projects, cleanScopeKey, workspacePath)
    : null;
  const projWorktreeRaw = normalizeStoredModelValue(projEntry?.worktreeModel, '');
  const projReadOnlyRaw = normalizeStoredModelValue(projEntry?.readOnlyModel, '');
  const projReviewRaw = normalizeStoredModelValue(projEntry?.reviewModel, '');

  const globalWt = resolveModelEntryFromCatalog(globalWorktreeRaw, catalogModels, settings.labels, coordCtx);
  const globalRo = resolveModelEntryFromCatalog(globalReadOnlyRaw, catalogModels, settings.labels, coordCtx);
  const globalRev = resolveModelEntryFromCatalog(globalReviewRaw, catalogModels, settings.labels, coordCtx);
  const projWt = resolveModelEntryFromCatalog(projWorktreeRaw, catalogModels, settings.labels, coordCtx);
  const projRo = resolveModelEntryFromCatalog(projReadOnlyRaw, catalogModels, settings.labels, coordCtx);
  const projRev = resolveModelEntryFromCatalog(projReviewRaw, catalogModels, settings.labels, coordCtx);
  const effWt = projWorktreeRaw ? projWt : globalWt;
  const effRo = projReadOnlyRaw ? projRo : globalRo;
  const effRev = projReviewRaw ? projRev : globalRev;
  const effectiveWatchdog = resolveEffectiveWatchdogConfig(settings, cleanScopeKey, workspacePath);
  const effectiveDefaultEngines = resolveEffectiveDefaultEngines(settings, cleanScopeKey, workspacePath);
  const effectiveCodex = {
    ...resolveEffectiveCodexSettings(settings, cleanScopeKey, workspacePath),
    defaultEngines: effectiveDefaultEngines.effective,
  };
  const effectiveClaude = resolveEffectiveClaudeSettings(settings, cleanScopeKey, workspacePath);
  const effectiveDossierAutoRefresh = resolveEffectiveDossierAutoRefreshConfig(
    settings,
    cleanScopeKey,
    workspacePath,
  );

  return {
    scopeKey: cleanScopeKey,
    scopeKind,
    projectName: scopeProjectName,
    scopeLabel,
    hasProjectOverride: Boolean(projWorktreeRaw || projReadOnlyRaw || projReviewRaw),
    hasWatchdogProjectOverride: effectiveWatchdog.hasProjectOverride,
    hasCodexProjectOverride: effectiveCodex.hasProjectOverride || effectiveDefaultEngines.hasProjectOverride,
    hasClaudeProjectOverride: effectiveClaude.hasProjectOverride,
    hasDossierAutoRefreshProjectOverride: effectiveDossierAutoRefresh.hasProjectOverride,
    defaultEngines: effectiveDefaultEngines.effective,
    watchdog: effectiveWatchdog,
    codex: effectiveCodex,
    claude: effectiveClaude,
    dossierAutoRefresh: effectiveDossierAutoRefresh,
    coordinatorId: coord?.conversationId || '',
    coordinatorModel: coordCtx ? coordCtx.model : '',
    coordinatorModelDisplayName: coordCtx ? coordCtx.displayName : '',
    worktreeModel: effWt.createModelArg || 'inherit',
    readOnlyModel: effRo.createModelArg || 'inherit',
    reviewModel: effRev.createModelArg || 'inherit',
    worktreeModelLabel: effWt.label || formatModelDisplay(effWt.createModelArg || 'inherit'),
    readOnlyModelLabel: effRo.label || formatModelDisplay(effRo.createModelArg || 'inherit'),
    reviewModelLabel: effRev.label || formatModelDisplay(effRev.createModelArg || 'inherit'),
    worktreeSource: projWorktreeRaw ? 'project' : 'global',
    readOnlySource: projReadOnlyRaw ? 'project' : 'global',
    reviewSource: projReviewRaw ? 'project' : 'global',
    global: {
      worktreeModel: globalWt.createModelArg || 'inherit',
      readOnlyModel: globalRo.createModelArg || 'inherit',
      reviewModel: globalRev.createModelArg || 'inherit',
      worktreeModelLabel: globalWt.label || formatModelDisplay(globalWt.createModelArg || 'inherit'),
      readOnlyModelLabel: globalRo.label || formatModelDisplay(globalRo.createModelArg || 'inherit'),
      reviewModelLabel: globalRev.label || formatModelDisplay(globalRev.createModelArg || 'inherit'),
      defaultEngines: effectiveDefaultEngines.global,
    },
    project: {
      worktreeModel: projWt.createModelArg || '',
      readOnlyModel: projRo.createModelArg || '',
      reviewModel: projRev.createModelArg || '',
      worktreeModelLabel: projWt.label || '',
      readOnlyModelLabel: projRo.label || '',
      reviewModelLabel: projRev.label || '',
      defaultEngines: effectiveDefaultEngines.project,
    },
  };
}

export function getEffectiveAutoDossierEngineConfig(scopeKey = '', workspacePath = '') {
  const settings = loadSettings();
  const effectiveEngines = resolveEffectiveDefaultEngines(settings, scopeKey, workspacePath);
  const effectiveClaude = resolveEffectiveClaudeSettings(settings, scopeKey, workspacePath);
  return {
    readonlyEngine: effectiveEngines?.effective?.readonly || 'antigravity',
    claudeTransport: effectiveClaude?.transport || 'local',
    claudeSshMode: effectiveClaude?.ssh?.mode || 'stdin_review',
  };
}

export function getEffectiveDossierAutoRefreshSettings(scopeKey = '', workspacePath = '') {
  const settings = loadSettings();
  return resolveEffectiveDossierAutoRefreshConfig(settings, scopeKey, workspacePath);
}

export async function getEffectiveSettings({
  workspacePath = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  fast = false,
  forceRefresh = false,
  lsTimeoutMs = 2500,
  skipScopeResolve = false,
} = {}) {
  const settings = loadSettings();
  const dbCtx = { __isDbScopeContext: true, __db: openStoreDb(), coordinators: {} };
  let scopeKey = String(workspaceKey || '').trim();
  let scopeKind = '';
  let scopeLabel = '';
  let scopeProjectName = '';
  let scopeProjId =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';
  let scopeBaseDir = '';

  if (
    !skipScopeResolve &&
    !scopeKey &&
    (workspacePath || coordinatorId || conversationId || scopeProjId)
  ) {
    const scope = await resolveProjectScope({
      workspacePath,
      conversationId: conversationId || coordinatorId,
      coordinatorId,
      projectId: scopeProjId,
      reg: dbCtx,
    });
    scopeKey = scope.scopeKey || '';
    scopeKind = scope.scopeKind || '';
    scopeProjectName = scope.projectName || '';
    scopeLabel = scope.label || '';
    scopeProjId = scopeProjId || scope.projectId || '';
    scopeBaseDir = scope.baseDir || '';
  } else if (scopeKey) {
    const coord = queryCoordinatorByScope(dbCtx.__db, scopeKey);
    if (!scopeProjId && coord?.projectId && coord.projectId !== 'outside-of-project') {
      scopeProjId = coord.projectId;
    }
    if (!scopeProjId && scopeKey.startsWith('project:')) {
      const fromKey = scopeKey.slice('project:'.length).trim();
      if (fromKey && fromKey !== 'outside-of-project') {
        scopeProjId = fromKey;
      }
    }
    if (scopeProjId) {
      scopeProjectName = await resolveProjectName(scopeProjId, {
        allowCachedOnly: fast,
        timeoutMs: Math.max(200, Number(lsTimeoutMs) || 2500),
      });
      if (!scopeProjectName && coord?.projectName) {
        scopeProjectName = String(coord.projectName).trim();
      }
    }
    if (scopeProjectName) {
      scopeLabel = scopeProjectName;
    } else if (coord?.title) {
      scopeLabel = String(coord.title).replace(/^(?:\[Coordinator\]\s*)+/i, '').trim();
    } else if (isFilesystemPathKey(scopeKey)) {
      scopeLabel = basename(scopeKey);
    }
    scopeKind = scopeKey.startsWith('project:')
      ? 'project'
      : scopeKey.startsWith('conv:')
        ? 'conversation'
        : 'workspace';
  }

  const catalog = await getCascadeModelCatalog({
    timeoutMs: Math.max(200, Number(lsTimeoutMs) || 2500),
    allowCachedOnly: fast && !forceRefresh,
    forceRefresh: Boolean(forceRefresh),
  });
  const catalogModels = Array.isArray(catalog?.models) ? catalog.models : [];

  const coordResolved = await resolveInheritedCoordinatorModel({
    coordinatorId,
    conversationId,
    workspacePath: workspacePath || scopeBaseDir,
    workspaceKey: scopeKey,
    projectId: scopeProjId,
    reg: dbCtx,
    catalogModels,
    settingsLabels: settings.labels,
    allowCachedOnly: fast && !forceRefresh,
    lsTimeoutMs: Math.max(200, Number(lsTimeoutMs) || 2500),
  });
  const hasResolvedCoordModel = coordResolved.source !== 'fallback';
  const coordinatorModelDisplayName = hasResolvedCoordModel
    ? sanitizeModelDisplayText(coordResolved.displayName || formatModelDisplay(coordResolved.model))
    : '';
  const coordinatorModel = hasResolvedCoordModel ? coordResolved.model : '';
  const coordDisplayContext = hasResolvedCoordModel
    ? { ...coordResolved, displayName: coordinatorModelDisplayName }
    : null;

  const globalWorktreeRaw = normalizeStoredModelValue(settings.defaults?.worktreeModel, 'inherit');
  const globalReadOnlyRaw = normalizeStoredModelValue(settings.defaults?.readOnlyModel, 'inherit');
  const globalReviewRaw = normalizeStoredModelValue(settings.defaults?.reviewModel, 'inherit');
  const projEntry = scopeKey
    ? lookupProjectSettingsEntry(settings.projects, scopeKey, workspacePath)
    : null;
  const projWorktreeRaw = normalizeStoredModelValue(projEntry?.worktreeModel, '');
  const projReadOnlyRaw = normalizeStoredModelValue(projEntry?.readOnlyModel, '');
  const projReviewRaw = normalizeStoredModelValue(projEntry?.reviewModel, '');

  const globalWt = resolveModelEntryFromCatalog(
    globalWorktreeRaw,
    catalogModels,
    settings.labels,
    coordDisplayContext,
  );
  const globalRo = resolveModelEntryFromCatalog(
    globalReadOnlyRaw,
    catalogModels,
    settings.labels,
    coordDisplayContext,
  );
  const globalRev = resolveModelEntryFromCatalog(
    globalReviewRaw,
    catalogModels,
    settings.labels,
    coordDisplayContext,
  );
  const projWt = resolveModelEntryFromCatalog(
    projWorktreeRaw,
    catalogModels,
    settings.labels,
    coordDisplayContext,
  );
  const projRo = resolveModelEntryFromCatalog(
    projReadOnlyRaw,
    catalogModels,
    settings.labels,
    coordDisplayContext,
  );
  const projRev = resolveModelEntryFromCatalog(
    projReviewRaw,
    catalogModels,
    settings.labels,
    coordDisplayContext,
  );
  const effWt = projWorktreeRaw ? projWt : globalWt;
  const effRo = projReadOnlyRaw ? projRo : globalRo;
  const effRev = projReviewRaw ? projRev : globalRev;
  const effectiveWatchdog = resolveEffectiveWatchdogConfig(settings, scopeKey, workspacePath || scopeBaseDir);
  const effectiveDefaultEngines = resolveEffectiveDefaultEngines(settings, scopeKey, workspacePath || scopeBaseDir);
  const effectiveCodex = {
    ...resolveEffectiveCodexSettings(settings, scopeKey, workspacePath || scopeBaseDir),
    defaultEngines: effectiveDefaultEngines.effective,
  };
  const effectiveClaude = resolveEffectiveClaudeSettings(settings, scopeKey, workspacePath || scopeBaseDir);
  const effectiveDossierAutoRefresh = resolveEffectiveDossierAutoRefreshConfig(
    settings,
    scopeKey,
    workspacePath || scopeBaseDir,
  );

  return {
    scopeKey,
    scopeKind,
    projectName: scopeProjectName,
    scopeLabel,
    hasProjectOverride: Boolean(projWorktreeRaw || projReadOnlyRaw || projReviewRaw),
    hasWatchdogProjectOverride: effectiveWatchdog.hasProjectOverride,
    hasCodexProjectOverride: effectiveCodex.hasProjectOverride || effectiveDefaultEngines.hasProjectOverride,
    hasClaudeProjectOverride: effectiveClaude.hasProjectOverride,
    hasDossierAutoRefreshProjectOverride: effectiveDossierAutoRefresh.hasProjectOverride,
    defaultEngines: effectiveDefaultEngines.effective,
    watchdog: effectiveWatchdog,
    codex: effectiveCodex,
    claude: effectiveClaude,
    dossierAutoRefresh: effectiveDossierAutoRefresh,
    coordinatorId: coordResolved.coordinatorId || '',
    coordinatorModel,
    coordinatorModelDisplayName,
    worktreeModel: effWt.createModelArg || 'inherit',
    readOnlyModel: effRo.createModelArg || 'inherit',
    reviewModel: effRev.createModelArg || 'inherit',
    worktreeModelLabel: effWt.label || formatModelDisplay(effWt.createModelArg || 'inherit'),
    readOnlyModelLabel: effRo.label || formatModelDisplay(effRo.createModelArg || 'inherit'),
    reviewModelLabel: effRev.label || formatModelDisplay(effRev.createModelArg || 'inherit'),
    worktreeSource: projWorktreeRaw ? 'project' : 'global',
    readOnlySource: projReadOnlyRaw ? 'project' : 'global',
    reviewSource: projReviewRaw ? 'project' : 'global',
    global: {
      worktreeModel: globalWt.createModelArg || 'inherit',
      readOnlyModel: globalRo.createModelArg || 'inherit',
      reviewModel: globalRev.createModelArg || 'inherit',
      worktreeModelLabel: globalWt.label || formatModelDisplay(globalWt.createModelArg || 'inherit'),
      readOnlyModelLabel: globalRo.label || formatModelDisplay(globalRo.createModelArg || 'inherit'),
      reviewModelLabel: globalRev.label || formatModelDisplay(globalRev.createModelArg || 'inherit'),
      defaultEngines: effectiveDefaultEngines.global,
    },
    project: {
      worktreeModel: projWt.createModelArg || '',
      readOnlyModel: projRo.createModelArg || '',
      reviewModel: projRev.createModelArg || '',
      worktreeModelLabel: projWt.label || '',
      readOnlyModelLabel: projRo.label || '',
      reviewModelLabel: projRev.label || '',
      defaultEngines: effectiveDefaultEngines.project,
    },
  };
}

/**
 * Fast, timeout-bounded Settings write handler for Sidecar `/api/settings_save`.
 * Avoids blocking global saves on Git/LS RPCs, persists atomically first, and degrades cleanly
 * to cached/fallback effective metadata if LS is slow or offline.
 */
export async function saveSettingsWithFastResponse(
  data = {},
  {
    resolveScopeTimeoutMs = 1500,
    catalogTimeoutMs = 800,
    effectiveTimeoutMs = 1500,
  } = {},
) {
  const scope = data.scope === 'project' ? 'project' : 'global';
  const reset = parseBoolLike(data.reset, false);
  const scopeOpts = {
    workspacePath: data.workspacePath || data.workspace || '',
    conversationId: data.conversationId || '',
    coordinatorId: data.coordinatorId || '',
    projectId: data.projectId || '',
  };
  const explicitKey = String(data.workspaceKey || '').trim();
  const reg = {
    __isDbScopeContext: true,
    __db: openStoreDb(),
    coordinators: {},
  };

  let scopeKey = explicitKey;
  if (!scopeKey) {
    if (scope === 'global') {
      // Never spawn git subprocesses or block on LS GetConversation just to save global defaults
      scopeKey = inferScopeKeyFromRegistry(scopeOpts, reg);
    } else {
      const inferred = inferScopeKeyFromRegistry(scopeOpts, reg);
      if (inferred) {
        scopeKey = inferred;
      } else {
        const resolved = await withSoftTimeout(
          resolveProjectScope({ ...scopeOpts, reg }),
          resolveScopeTimeoutMs,
          null,
        );
        scopeKey = resolved?.scopeKey || '';
      }
    }
  }

  if (scope === 'project' && !scopeKey) {
    return {
      ok: false,
      error: 'No active project scope to save project override.',
      locale: resolveAppLocale(),
    };
  }

  let models = await getSelectableModels({ allowCachedOnly: true });
  const needsLiveCatalog =
    !reset &&
    models.length === 0 &&
    ['worktreeModel', 'readOnlyModel', 'reviewModel'].some(
      (f) => f in data && isHumanDisplayLabel(data[f]),
    );
  if (needsLiveCatalog) {
    const fetched = await withSoftTimeout(
      getSelectableModels({ timeoutMs: catalogTimeoutMs }),
      catalogTimeoutMs + 150,
      [],
    );
    if (Array.isArray(fetched) && fetched.length > 0) models = fetched;
  }

  const section = String(data.section || '').trim().toLowerCase();
  let submittedLabelsRaw = data.labels;
  if (typeof submittedLabelsRaw === 'string') {
    try {
      submittedLabelsRaw = JSON.parse(submittedLabelsRaw);
    } catch {
      submittedLabelsRaw = null;
    }
  }
  const submittedLabels = Object.create(null);
  if (submittedLabelsRaw && typeof submittedLabelsRaw === 'object' && !Array.isArray(submittedLabelsRaw)) {
    for (const [mk, mv] of Object.entries(submittedLabelsRaw)) {
      const kStr = String(mk || '').trim();
      if (
        !kStr ||
        kStr.length > 160 ||
        kStr === '__proto__' ||
        kStr === 'constructor' ||
        kStr === 'prototype' ||
        isInheritModel(kStr) ||
        isOmittedOrDefaultModel(kStr) ||
        isInvalidStoredAgyToken(kStr)
      ) {
        continue;
      }
      const vStr = sanitizeModelDisplayText(String(mv || '').slice(0, 200));
      if (vStr) submittedLabels[kStr] = vStr;
    }
  }
  const labels = {};
  const patch = {
    scope,
    reset,
    ...(section ? { section } : {}),
    ...(scope === 'project' ? { workspaceKey: scopeKey } : {}),
  };

  if (!reset) {
    for (const field of ['worktreeModel', 'readOnlyModel', 'reviewModel']) {
      if (!(field in data)) continue;
      const rawSubmitted = String(data[field] || '').trim();
      const { value, label } = canonicalizeModelForSettings(data[field], models);
      patch[field] = value;
      if (value && value !== 'inherit') {
        const resolvedLabel = sanitizeModelDisplayText(
          label || submittedLabels[value] || (rawSubmitted ? submittedLabels[rawSubmitted] : '') || '',
        );
        if (resolvedLabel) labels[value] = resolvedLabel;
      }
    }
    if (Object.keys(labels).length > 0) {
      patch.labels = labels;
    }
    if ('watchdog' in data) {
      let parsedWd = data.watchdog;
      if (typeof parsedWd === 'string') {
        try {
          parsedWd = JSON.parse(parsedWd);
        } catch {
          parsedWd = null;
        }
      }
      if (parsedWd === null || (parsedWd && typeof parsedWd === 'object')) {
        patch.watchdog = parsedWd;
      }
    }
    if ('codex' in data) {
      let parsedCx = data.codex;
      if (typeof parsedCx === 'string') {
        try {
          parsedCx = JSON.parse(parsedCx);
        } catch {
          parsedCx = null;
        }
      }
      if (parsedCx === null || (parsedCx && typeof parsedCx === 'object')) {
        if (
          parsedCx &&
          typeof parsedCx === 'object' &&
          'defaultEngines' in parsedCx &&
          parsedCx.defaultEngines !== undefined
        ) {
          const cxDeValidation = validateDefaultEnginesPatchInput(parsedCx.defaultEngines, {
            isProjectOverride: scope === 'project',
          });
          if (!cxDeValidation.ok) {
            return {
              ok: false,
              statusCode: 400,
              errorCode: 'invalid_request',
              error: cxDeValidation.error,
              locale: resolveAppLocale(),
            };
          }
        }
        patch.codex = parsedCx;
      }
    }
    if ('claude' in data && data.claude !== undefined) {
      let parsedCl = data.claude;
      if (typeof parsedCl === 'string') {
        try {
          parsedCl = JSON.parse(parsedCl);
        } catch {
          return {
            ok: false,
            statusCode: 400,
            errorCode: 'invalid_request',
            error: 'Invalid JSON in claude payload.',
            locale: resolveAppLocale(),
          };
        }
      }
      const clValidation = validateClaudeSettingsPatchInput(parsedCl, {
        isProjectOverride: scope === 'project',
      });
      if (!clValidation.ok) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_request',
          error: clValidation.error,
          locale: resolveAppLocale(),
        };
      }
      patch.claude = clValidation.value;
    }
    if ('defaultEngines' in data && data.defaultEngines !== undefined) {
      let parsedDe = data.defaultEngines;
      if (typeof parsedDe === 'string') {
        try {
          parsedDe = JSON.parse(parsedDe);
        } catch {
          return {
            ok: false,
            statusCode: 400,
            errorCode: 'invalid_request',
            error: 'Invalid JSON in defaultEngines payload.',
            locale: resolveAppLocale(),
          };
        }
      }
      const deValidation = validateDefaultEnginesPatchInput(parsedDe, {
        isProjectOverride: scope === 'project',
      });
      if (!deValidation.ok) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_request',
          error: deValidation.error,
          locale: resolveAppLocale(),
        };
      }
      patch.defaultEngines = deValidation.value;
    }
    if ('dossierAutoRefresh' in data && data.dossierAutoRefresh !== undefined) {
      let parsedDar = data.dossierAutoRefresh;
      if (typeof parsedDar === 'string') {
        try {
          parsedDar = JSON.parse(parsedDar);
        } catch {
          return {
            ok: false,
            statusCode: 400,
            errorCode: 'invalid_request',
            error: 'Invalid JSON in dossierAutoRefresh payload.',
            locale: resolveAppLocale(),
          };
        }
      }
      const darValidation = validateDossierAutoRefreshPatchInput(parsedDar, {
        isProjectOverride: scope === 'project',
      });
      if (!darValidation.ok) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_request',
          error: darValidation.error,
          locale: resolveAppLocale(),
        };
      }
      patch.dossierAutoRefresh = darValidation.value;
    }
    if ('uiLanguage' in data && data.uiLanguage !== undefined) {
      const langValidation = validateUiLanguageInput(data.uiLanguage);
      if (!langValidation.ok) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_request',
          error: langValidation.error,
          locale: resolveAppLocale(),
        };
      }
      patch.uiLanguage = langValidation.value;
    }
  }

  let settings;
  try {
    settings = saveSettings(patch);
  } catch (saveErr) {
    if (saveErr?.statusCode === 400) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: saveErr.code || 'invalid_request',
        error: saveErr.message,
        locale: resolveAppLocale(),
      };
    }
    throw saveErr;
  }
  const fastEffective = await withSoftTimeout(
    getEffectiveSettings({
      ...scopeOpts,
      workspaceKey: scopeKey,
      fast: true,
      skipScopeResolve: true,
      lsTimeoutMs: Math.min(1000, effectiveTimeoutMs),
    }),
    effectiveTimeoutMs,
    null,
  );
  const degraded = !fastEffective;
  const effective =
    fastEffective ||
    buildFallbackEffectiveSettings(settings, {
      scopeKey,
      workspacePath: scopeOpts.workspacePath,
      reg,
      catalogModels: models,
    });

  const localeState = resolveAppLocaleState();
  return {
    ok: true,
    locale: localeState.locale,
    detectedLocale: localeState.detectedLocale,
    uiLanguage: settings.uiLanguage || localeState.uiLanguage || 'auto',
    settings,
    effective,
    scopeKey: effective.scopeKey || scopeKey || '',
    projectName: effective.projectName || '',
    scopeLabel: effective.scopeLabel || '',
    coordinatorModelDisplayName: effective.coordinatorModelDisplayName || '',
    coordinatorModel: effective.coordinatorModel || '',
    ...(degraded ? { degraded: true } : {}),
  };
}

export function normalizeThreadType(rawType, createWorktree = true) {
  const s = String(rawType || '').trim().toLowerCase();
  if (s === 'review' || s === 'code-review' || s === 'code_review') return 'review';
  if (s === 'readonly' || s === 'read-only' || s === 'read_only') return 'readonly';
  if (s === 'worktree') return 'worktree';
  return createWorktree ? 'worktree' : 'readonly';
}

export async function resolveDefaultDispatchModel({
  threadType = '',
  createWorktree = true,
  workspacePath = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
} = {}) {
  const effective = await getEffectiveSettings({
    workspacePath,
    workspaceKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  const resolvedType = normalizeThreadType(threadType, createWorktree);
  const configured =
    (resolvedType === 'review'
      ? effective.reviewModel
      : resolvedType === 'readonly'
        ? effective.readOnlyModel
        : effective.worktreeModel) || 'inherit';
  if (isInheritModel(configured)) {
    return effective.coordinatorModel || 'pro';
  }
  return configured;
}

function isSameUsage(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.totalTokens === b.totalTokens &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.contextTokens === b.contextTokens &&
    a.compactLimit === b.compactLimit &&
    a.compactPercent === b.compactPercent &&
    a.compactCount === b.compactCount &&
    a.source === b.source &&
    (a.estimatedTokensUsed ?? 0) === (b.estimatedTokensUsed ?? 0) &&
    (a.cacheWriteTokens ?? 0) === (b.cacheWriteTokens ?? 0) &&
    (a.costUsd ?? 0) === (b.costUsd ?? 0) &&
    (a.lastInputTokens ?? 0) === (b.lastInputTokens ?? 0) &&
    (a.lastCacheReadTokens ?? 0) === (b.lastCacheReadTokens ?? 0) &&
    (a.lastOutputTokens ?? 0) === (b.lastOutputTokens ?? 0) &&
    (a.thinkingOutputTokens ?? 0) === (b.thinkingOutputTokens ?? 0) &&
    (a.responseOutputTokens ?? 0) === (b.responseOutputTokens ?? 0) &&
    (a.totalThinkingOutputTokens ?? 0) === (b.totalThinkingOutputTokens ?? 0) &&
    (a.latestTokPerSec ?? 0) === (b.latestTokPerSec ?? 0) &&
    (a.windowTokPerSec ?? 0) === (b.windowTokPerSec ?? 0) &&
    (a.avgTokPerSec ?? 0) === (b.avgTokPerSec ?? 0) &&
    (a.latestTtftMs ?? 0) === (b.latestTtftMs ?? 0) &&
    (a.latestStreamingMs ?? 0) === (b.latestStreamingMs ?? 0) &&
    (a.speedSampleCount ?? 0) === (b.speedSampleCount ?? 0)
  );
}

function mergeFallbackUsage(txUsage, prevUsage) {
  if (!txUsage) return prevUsage || null;
  const compactLimit =
    txUsage.compactLimit > 0
      ? txUsage.compactLimit
      : prevUsage?.compactLimit > 0
        ? prevUsage.compactLimit
        : 0;
  const compactPercent =
    compactLimit > 0
      ? Math.min(100, Math.max(0, Math.round((txUsage.contextTokens / compactLimit) * 100)))
      : null;
  const compactCount = Math.max(
    Number(txUsage.compactCount) || 0,
    Number(prevUsage?.compactCount) || 0,
  );
  return {
    ...txUsage,
    compactLimit,
    compactPercent,
    compactCount,
  };
}

function getLatestPendingTurnStartedAt(t) {
  const pending = Array.isArray(t?.pendingUserMessages) ? t.pendingUserMessages : [];
  for (let i = pending.length - 1; i >= 0; i--) {
    const iso = String(pending[i]?.createdAt || '').trim();
    if (iso) return iso;
  }
  return '';
}

function computeThreadDuration(t, { isRunning = false, nowMs = Date.now() } = {}) {
  if (!t || typeof t !== 'object') return null;
  if (t.archived) return t.duration || null;
  const eng = getThreadEngineType(t);
  if (eng === 'codex') {
    return getDefaultCodexAdapter().extractDuration(t, {
      fallbackCreatedAt: t.createdAt || '',
      fallbackCompletedAt: t.lastCompletedAt || t.codex?.exitedAt || t.updatedAt || '',
      isRunning: Boolean(isRunning),
      nowMs,
      pendingTurnStartedAt: getLatestPendingTurnStartedAt(t),
    });
  }
  if (eng === 'claude') {
    return getDefaultClaudeAdapter().extractDuration(t, {
      fallbackCreatedAt: t.createdAt || '',
      fallbackCompletedAt: t.lastCompletedAt || t.claude?.exitedAt || t.updatedAt || '',
      isRunning: Boolean(isRunning),
      nowMs,
      pendingTurnStartedAt: getLatestPendingTurnStartedAt(t),
    });
  }
  return extractTranscriptDuration(t.conversationId, {
    fallbackCreatedAt: t.createdAt || '',
    fallbackCompletedAt: t.lastCompletedAt || t.updatedAt || '',
    isRunning: Boolean(isRunning),
    nowMs,
    pendingTurnStartedAt: getLatestPendingTurnStartedAt(t),
  });
}

function freezeDurationSnapshot(dur) {
  if (!dur || typeof dur !== 'object') return null;
  const totalMs = Math.max(0, Number(dur.totalMs) || 0);
  return {
    totalMs,
    completedMs: totalMs,
    currentTurnMs: Math.max(0, Number(dur.currentTurnMs) || 0),
    activeRunStartedAt: null,
    turns: Math.max(0, Number(dur.turns) || 0),
    source: String(dur.source || 'fallback'),
  };
}

function startActiveDurationTurn(prevDur, nowIso) {
  const prev = prevDur && typeof prevDur === 'object' ? prevDur : null;
  const prevCompleted = Math.max(0, Number(prev?.totalMs ?? prev?.completedMs) || 0);
  const prevTurns = Math.max(0, Number(prev?.turns) || 0);
  const startMs = Date.parse(String(nowIso || '')) || Date.now();
  return {
    totalMs: prevCompleted,
    completedMs: prevCompleted,
    currentTurnMs: 0,
    activeRunStartedAt: startMs,
    turns: prevTurns + 1,
    source: prev?.source || 'fallback',
  };
}

function isSameDurationForPersist(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.activeRunStartedAt || b.activeRunStartedAt) {
    return (
      a.completedMs === b.completedMs &&
      a.activeRunStartedAt === b.activeRunStartedAt &&
      a.turns === b.turns &&
      a.source === b.source
    );
  }
  return (
    a.totalMs === b.totalMs &&
    a.completedMs === b.completedMs &&
    a.currentTurnMs === b.currentTurnMs &&
    a.activeRunStartedAt === b.activeRunStartedAt &&
    a.turns === b.turns &&
    a.source === b.source
  );
}

/**
 * Checks whether a display name is demonstrably consistent with `resolvedModel` via known-family
 * normalization, cached/live catalog lookup, or saved settings labels (returning false when an
 * unrecognized custom display name like "Custom Alpha" diverges from an older resolved slug/enum).
 */
function isResolvedModelConsistentWithDisplay(
  displayName,
  resolvedModel,
  catalogLookup = null,
) {
  const d = sanitizeModelDisplayText(displayName || '');
  const r = String(resolvedModel || '').trim();
  if (!d || !r) return true;
  if (hasKnownModelConflict(d, r)) return false;
  if (isSameModelFamily(d, r)) return true;
  const lookup = catalogLookup || getCachedModelConfigLookup();
  const mappedLabel = lookup
    ? sanitizeModelDisplayText(resolveModelLabelFromLookup(r, lookup) || '')
    : '';
  if (mappedLabel && mappedLabel.toLowerCase() === d.toLowerCase()) return true;
  const savedLabels = loadSettings().labels || {};
  const savedMapped = sanitizeModelDisplayText(savedLabels[r] || '');
  if (savedMapped && savedMapped.toLowerCase() === d.toLowerCase()) return true;
  return false;
}

/**
 * Applies synced/resolved model identity fields onto a fresh thread record, clearing stale
 * `modelEnum` (and divergent `resolvedModel`) whenever model identity changes to an enum-less
 * or display-only model while preserving concurrent backfills on unchanged threads.
 */
function applyModelIdentityFields(target, source) {
  if (!target || !source) return false;
  let changed = false;
  const targetDisplay = sanitizeModelDisplayText(target.modelDisplayName || '');
  const sourceDisplay = sanitizeModelDisplayText(source.modelDisplayName || '');
  const modelIdentityChanged =
    (source.resolvedModel || '') !== (target.resolvedModel || '') ||
    Boolean(sourceDisplay && sourceDisplay !== targetDisplay);

  const dirtyTargetMiddleDot = String(target.modelDisplayName || '').includes('\u00b7');
  if (source.modelDisplayName || (source.modelDisplayName === '' && dirtyTargetMiddleDot)) {
    if ((source.modelDisplayName || '') !== (target.modelDisplayName || '')) {
      target.modelDisplayName = source.modelDisplayName || '';
      changed = true;
    }
  }

  if (source.resolvedModel) {
    if (source.resolvedModel !== (target.resolvedModel || '')) {
      target.resolvedModel = source.resolvedModel;
      changed = true;
    }
  } else if (
    !source.resolvedModel &&
    target.resolvedModel &&
    sourceDisplay &&
    sourceDisplay !== targetDisplay &&
    !isResolvedModelConsistentWithDisplay(sourceDisplay, target.resolvedModel)
  ) {
    target.resolvedModel = '';
    changed = true;
  }

  if (source.modelEnum) {
    if (source.modelEnum !== (target.modelEnum || '')) {
      target.modelEnum = source.modelEnum;
      changed = true;
    }
  } else if (!source.modelEnum && modelIdentityChanged && target.modelEnum) {
    target.modelEnum = '';
    changed = true;
  }

  if (source.modelAlias) {
    if (target.modelAlias !== source.modelAlias) {
      target.modelAlias = source.modelAlias;
      changed = true;
    }
  } else if ((source.resolvedModel || source.modelEnum || modelIdentityChanged) && target.modelAlias) {
    target.modelAlias = '';
    changed = true;
  }

  if (
    Number.isInteger(source.modelSwitchBaselineGenCount) &&
    target.modelSwitchBaselineGenCount !== source.modelSwitchBaselineGenCount
  ) {
    target.modelSwitchBaselineGenCount = source.modelSwitchBaselineGenCount;
    changed = true;
  }

  return changed;
}

/**
 * Resolves and refreshes a thread's concrete `modelDisplayName`, `resolvedModel`, and token `usage`
 * using GetCascadeTrajectoryGeneratorMetadata (live, including mid-thread switches), falling back
 * to GetCascadeModelConfigData and transcript.jsonl when LS metadata is unavailable.
 */
export async function resolveThreadModelInfo(
  t,
  {
    forceLsCheck = false,
    bypassDebounce = false,
    convUpdatedAt = '',
    convRunState = '',
    lsTimeoutMs = 3500,
  } = {},
) {
  if (getThreadEngineType(t) !== 'antigravity') return false;
  const convId = String(t?.conversationId || '').trim();
  if (!convId) return false;

  const nowMs = Date.now();
  const cached = storeLruGet(threadModelCache, convId);
  const effectiveRunState = convRunState || t.runState || '';
  const effectiveUpdatedAt = convUpdatedAt || t.updatedAt || '';
  const isRunning = effectiveRunState === 'RUN_STATE_RUNNING';

  // Archived threads are static snapshots: never hit LS RPC and never re-parse transcript repeatedly.
  if (t.archived) {
    let nextDisplayName = sanitizeModelDisplayText(t.modelDisplayName || cached?.modelDisplayName || '');
    let nextResolvedModel = t.resolvedModel || cached?.resolvedModel || '';
    let nextModelEnum = t.modelEnum || cached?.modelEnum || '';
    let nextUsage = t.usage || cached?.usage || null;

    if (!cached?.archivedResolved) {
      if (!nextDisplayName) {
        const txModel = extractTranscriptModel(convId);
        if (txModel.displayName) {
          nextDisplayName = sanitizeModelDisplayText(txModel.displayName);
          nextResolvedModel = txModel.modelSlug || nextResolvedModel;
        } else if (txModel.modelSlug) {
          nextResolvedModel = txModel.modelSlug;
          nextDisplayName = await resolveNonTierModelDisplay(txModel.modelSlug, {
            allowCachedOnly: true,
          });
        }
      }
      if (!nextUsage) {
        const txUsage = extractTranscriptUsage(convId);
        nextUsage = mergeFallbackUsage(txUsage, t.usage || cached?.usage || null);
      }
      if (!nextDisplayName && t.model && !isTierAlias(t.model)) {
        nextDisplayName = await resolveNonTierModelDisplay(t.model, {
          allowCachedOnly: true,
        });
        if (nextDisplayName && !nextResolvedModel) {
          nextResolvedModel = t.model;
        }
      }
      nextDisplayName = sanitizeModelDisplayText(nextDisplayName);
      storeLruSet(
        threadModelCache,
        convId,
        {
          checkedAt: nowMs,
          updatedAt: effectiveUpdatedAt,
          runState: effectiveRunState,
          modelDisplayName: nextDisplayName,
          resolvedModel: nextResolvedModel,
          modelEnum: nextModelEnum,
          usage: nextUsage,
          genMetaCount: Number.isInteger(cached?.genMetaCount) ? cached.genMetaCount : 0,
          fromLs: Boolean(cached?.fromLs),
          archivedResolved: true,
        },
        THREAD_MODEL_CACHE_MAX,
      );
    }

    let changed = false;
    if (
      nextDisplayName !== (t.modelDisplayName || '') &&
      (nextDisplayName || String(t.modelDisplayName || '').includes('\u00b7'))
    ) {
      t.modelDisplayName = nextDisplayName;
      changed = true;
    }
    if (nextResolvedModel && nextResolvedModel !== (t.resolvedModel || '')) {
      t.resolvedModel = nextResolvedModel;
      changed = true;
    }
    if (nextModelEnum && nextModelEnum !== (t.modelEnum || '')) {
      t.modelEnum = nextModelEnum;
      changed = true;
    }
    if (nextUsage && !isSameUsage(nextUsage, t.usage || null)) {
      t.usage = nextUsage;
      changed = true;
    }
    return changed;
  }

  let shouldQueryLs = false;
  if (forceLsCheck) {
    if (bypassDebounce || !cached) {
      shouldQueryLs = true;
    } else if (!cached.fromLs) {
      shouldQueryLs = nowMs - cached.checkedAt >= 5000;
    } else if (
      effectiveUpdatedAt !== cached.updatedAt ||
      effectiveRunState !== cached.runState ||
      !t.modelDisplayName ||
      !t.usage ||
      Boolean(t.pendingModelSwitch)
    ) {
      shouldQueryLs = true;
    } else if (isRunning) {
      shouldQueryLs = nowMs - cached.checkedAt >= THREAD_MODEL_OPEN_DEBOUNCE_MS;
    }
  } else if (!cached) {
    shouldQueryLs = true;
  } else if (isRunning && nowMs - cached.checkedAt >= THREAD_MODEL_RUNNING_TTL_MS) {
    shouldQueryLs = true;
  } else if (
    effectiveUpdatedAt !== cached.updatedAt ||
    effectiveRunState !== cached.runState ||
    Boolean(t.pendingModelSwitch)
  ) {
    shouldQueryLs = true;
  } else if (!cached.fromLs && nowMs - cached.checkedAt >= THREAD_MODEL_OFFLINE_RETRY_MS) {
    shouldQueryLs = true;
  } else if ((!t.modelDisplayName || !t.usage) && nowMs - cached.checkedAt >= THREAD_MODEL_EMPTY_RETRY_MS) {
    shouldQueryLs = true;
  }

  const pendingBaseline =
    t.pendingModelSwitch && Number.isInteger(t.pendingModelSwitch.baselineGenMetaCount)
      ? t.pendingModelSwitch.baselineGenMetaCount
      : -1;
  const stickyBaseline =
    Number.isInteger(t.modelSwitchBaselineGenCount) && t.modelSwitchBaselineGenCount >= 0
      ? t.modelSwitchBaselineGenCount
      : -1;
  const effectiveBaseline = pendingBaseline >= 0 ? pendingBaseline : stickyBaseline;

  let nextDisplayName = '';
  let nextResolvedModel = '';
  let nextModelEnum = '';
  let nextModelAlias = t.modelAlias || '';
  let nextUsage = null;
  let fromLs = cached?.fromLs || false;
  let genMetaCount = Number.isInteger(cached?.genMetaCount) ? cached.genMetaCount : 0;
  let clearedPendingSwitch = false;
  let clearedViaExpiredGrace = false;
  let blockedByWatermark = false;
  let watermarkReleasedChanged = false;
  let keepPendingSwitch = false;
  let cachedLookupForConsistency = null;
  const effectiveLsTimeout = Math.max(80, Number(lsTimeoutMs) || 3500);

  if (shouldQueryLs) {
    const genRes = await getThreadGeneratorModel(convId, effectiveLsTimeout);
    fromLs = genRes.ok;
    if (genRes.ok) {
      genMetaCount = Number.isInteger(genRes.count) ? genRes.count : 0;
      if (genRes.usage) {
        nextUsage = genRes.usage;
      }
    }
    if (t.pendingModelSwitch) {
      const baseline = Number.isInteger(t.pendingModelSwitch.baselineGenMetaCount)
        ? t.pendingModelSwitch.baselineGenMetaCount
        : -1;
      const reqMs = Date.parse(t.pendingModelSwitch.requestedAt || '');
      const expiredIdle =
        !isRunning && Number.isFinite(reqMs) && nowMs - reqMs > THREAD_PENDING_MODEL_IDLE_GRACE_MS;
      const advancedTurn = Boolean(genRes.ok && genMetaCount > baseline);
      if (advancedTurn || expiredIdle) {
        if (!advancedTurn) clearedViaExpiredGrace = true;
        delete t.pendingModelSwitch;
        clearedPendingSwitch = true;
      } else {
        keepPendingSwitch = true;
      }
    }
    const watermarkHolding = Boolean(
      genRes.ok && effectiveBaseline >= 0 && genMetaCount <= effectiveBaseline,
    );
    const watermarkReleased = Boolean(
      genRes.ok && effectiveBaseline >= 0 && genMetaCount > effectiveBaseline,
    );
    if (watermarkReleased && (t.modelSwitchBaselineGenCount ?? -1) !== -1) {
      t.modelSwitchBaselineGenCount = -1;
      watermarkReleasedChanged = true;
    }
    blockedByWatermark = keepPendingSwitch || clearedViaExpiredGrace || watermarkHolding;

    if (!blockedByWatermark && genRes.ok && genRes.info) {
      nextResolvedModel = genRes.info.responseModel || genRes.info.modelEnum || '';
      nextModelEnum = genRes.info.modelEnum || '';
      if (nextResolvedModel || nextModelEnum) {
        nextModelAlias = '';
      }
      if (genRes.info.displayName) {
        nextDisplayName = sanitizeModelDisplayText(genRes.info.displayName);
      } else if (nextResolvedModel) {
        const lookup = await getModelConfigLookup({
          timeoutMs: Math.min(2500, effectiveLsTimeout),
        });
        cachedLookupForConsistency = lookup;
        const mapped =
          resolveModelLabelFromLookup(nextResolvedModel, lookup) ||
          resolveModelLabelFromLookup(genRes.info.modelEnum, lookup);
        const savedLabels = mapped ? null : loadSettings().labels || {};
        const savedMapped =
          !mapped && savedLabels
            ? savedLabels[nextResolvedModel] ||
              (genRes.info.modelEnum && savedLabels[genRes.info.modelEnum]) ||
              ''
            : '';
        nextDisplayName = sanitizeModelDisplayText(
          mapped ||
            savedMapped ||
            (!/^MODEL_PLACEHOLDER_/i.test(nextResolvedModel)
              ? formatModelDisplay(nextResolvedModel)
              : ''),
        );
      }
      if (
        !nextResolvedModel &&
        !nextModelEnum &&
        nextDisplayName &&
        nextDisplayName !== sanitizeModelDisplayText(t.modelDisplayName || '')
      ) {
        nextModelAlias = '';
      }
    } else if (clearedViaExpiredGrace || watermarkHolding) {
      nextDisplayName = sanitizeModelDisplayText(t.modelDisplayName || '');
      nextResolvedModel = t.resolvedModel || '';
      nextModelEnum = t.modelEnum || '';
      nextModelAlias = t.modelAlias || '';
    }
  } else if (cached) {
    nextDisplayName = sanitizeModelDisplayText(cached.modelDisplayName || t.modelDisplayName || '');
    nextResolvedModel = cached.resolvedModel || t.resolvedModel || '';
    nextModelAlias = cached.modelAlias ?? t.modelAlias ?? '';
    const cachedIdentityMatchesThread =
      (cached.resolvedModel || '') === (t.resolvedModel || '') &&
      (cached.modelAlias || '') === (t.modelAlias || '') &&
      sanitizeModelDisplayText(cached.modelDisplayName || '') ===
        sanitizeModelDisplayText(t.modelDisplayName || '');
    nextModelEnum =
      cached.modelEnum || (cachedIdentityMatchesThread ? t.modelEnum || '' : '');
    nextUsage = cached.usage || t.usage || null;
    if (t.pendingModelSwitch) {
      keepPendingSwitch = true;
    }
  }

  if (keepPendingSwitch && t.pendingModelSwitch) {
    nextDisplayName = sanitizeModelDisplayText(
      t.pendingModelSwitch.modelDisplayName || t.modelDisplayName || '',
    );
    nextModelAlias = t.pendingModelSwitch.modelAlias || '';
    nextResolvedModel = nextModelAlias
      ? ''
      : t.pendingModelSwitch.resolvedModel || t.resolvedModel || '';
    nextModelEnum = nextModelAlias ? '' : t.pendingModelSwitch.modelEnum || '';
  }

  if (!keepPendingSwitch && !blockedByWatermark && !nextModelAlias && (!nextDisplayName || !fromLs)) {
    const txModel = extractTranscriptModel(convId);
    if (txModel.displayName) {
      nextDisplayName = sanitizeModelDisplayText(txModel.displayName);
      if (txModel.modelSlug) {
        if (
          isResolvedModelConsistentWithDisplay(
            nextDisplayName,
            txModel.modelSlug,
            cachedLookupForConsistency,
          )
        ) {
          nextResolvedModel = txModel.modelSlug;
        }
      } else {
        nextResolvedModel = nextResolvedModel || '';
      }
      if (nextResolvedModel) nextModelAlias = '';
    } else if (txModel.modelSlug) {
      if (
        !t.modelDisplayName ||
        t.resolvedModel ||
        isResolvedModelConsistentWithDisplay(
          t.modelDisplayName,
          txModel.modelSlug,
          cachedLookupForConsistency,
        )
      ) {
        nextResolvedModel = txModel.modelSlug;
        nextModelAlias = '';
        nextDisplayName = await resolveNonTierModelDisplay(txModel.modelSlug, {
          allowCachedOnly: !fromLs,
        });
      }
    }
  }

  if (!nextUsage) {
    const txUsage = extractTranscriptUsage(convId);
    nextUsage = mergeFallbackUsage(txUsage, t.usage || cached?.usage || null);
  }

  if (!nextDisplayName && t.modelDisplayName) {
    nextDisplayName = sanitizeModelDisplayText(t.modelDisplayName);
    if (!nextModelAlias) {
      nextResolvedModel = nextResolvedModel || t.resolvedModel || '';
    }
  }

  if (!nextDisplayName && !nextModelAlias && t.model && !isTierAlias(t.model)) {
    nextDisplayName = await resolveNonTierModelDisplay(t.model, {
      allowCachedOnly: shouldQueryLs && !fromLs,
    });
    if (nextDisplayName && !nextResolvedModel) {
      nextResolvedModel = t.model;
    }
  }
  nextDisplayName = sanitizeModelDisplayText(nextDisplayName);

  storeLruSet(
    threadModelCache,
    convId,
    {
      checkedAt: shouldQueryLs ? nowMs : cached?.checkedAt || nowMs,
      updatedAt: effectiveUpdatedAt,
      runState: effectiveRunState,
      modelDisplayName: nextDisplayName,
      resolvedModel: nextResolvedModel,
      modelEnum: nextModelEnum,
      modelAlias: nextModelAlias,
      usage: nextUsage,
      genMetaCount,
      fromLs,
      archivedResolved: false,
    },
    THREAD_MODEL_CACHE_MAX,
  );

  let changed = clearedPendingSwitch || watermarkReleasedChanged;
  const prevDisplayName = t.modelDisplayName || '';
  const displayNameChanged = Boolean(
    nextDisplayName && nextDisplayName !== sanitizeModelDisplayText(prevDisplayName),
  );
  if (
    nextDisplayName !== prevDisplayName &&
    (nextDisplayName || String(prevDisplayName).includes('\u00b7'))
  ) {
    t.modelDisplayName = nextDisplayName;
    changed = true;
  }
  const resolvedModelChanged = Boolean(nextResolvedModel && nextResolvedModel !== (t.resolvedModel || ''));
  if (resolvedModelChanged) {
    t.resolvedModel = nextResolvedModel;
    changed = true;
  } else if (displayNameChanged && !nextResolvedModel && t.resolvedModel) {
    if (!cachedLookupForConsistency) {
      cachedLookupForConsistency = await getModelConfigLookup({
        timeoutMs: Math.min(2500, effectiveLsTimeout),
        allowCachedOnly: !shouldQueryLs,
      });
    }
    if (!isResolvedModelConsistentWithDisplay(nextDisplayName, t.resolvedModel, cachedLookupForConsistency)) {
      t.resolvedModel = '';
      changed = true;
    }
  }
  if (nextModelEnum && nextModelEnum !== (t.modelEnum || '')) {
    t.modelEnum = nextModelEnum;
    changed = true;
  } else if ((resolvedModelChanged || displayNameChanged) && !nextModelEnum && t.modelEnum) {
    t.modelEnum = '';
    changed = true;
  }
  if (nextModelAlias !== (t.modelAlias || '')) {
    t.modelAlias = nextModelAlias;
    changed = true;
  }
  if (nextUsage && !isSameUsage(nextUsage, t.usage || null)) {
    t.usage = nextUsage;
    changed = true;
  }
  return changed;
}

function normalizeConvProjectId(raw) {
  const s = String(raw || '').trim();
  if (!s || s.toLowerCase() === 'outside-of-project') return '';
  return s;
}

function extractConversationWorkspaceKeys(conv) {
  const keys = new Set();
  if (!conv || typeof conv !== 'object') return keys;
  const addCandidate = (raw) => {
    const p = uriToPath(raw);
    if (!p) return;
    const norm = normalizeKey(p);
    if (norm && norm !== '__global__') keys.add(norm);
  };
  const meta = conv.metadata && typeof conv.metadata === 'object' ? conv.metadata : {};
  const ann = conv.annotations && typeof conv.annotations === 'object' ? conv.annotations : {};
  for (const direct of [
    meta.workspacePath,
    meta.workspaceUri,
    meta.folderUri,
    conv.workspacePath,
    conv.workspaceUri,
    ann.workspacePath,
    ann.workspaceUri,
  ]) {
    if (typeof direct === 'string' && direct.trim()) addCandidate(direct);
  }
  for (const arr of [
    meta.workspaceUris,
    conv.workspaceUris,
    meta.folderUris,
    meta.workspaces,
    conv.workspaces,
  ]) {
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      if (typeof entry === 'string') {
        addCandidate(entry);
      } else if (entry && typeof entry === 'object') {
        for (const k of [
          entry.workspaceFolderAbsoluteUri,
          entry.workspaceUri,
          entry.folderUri,
          entry.uri,
          entry.path,
          entry.workspacePath,
        ]) {
          if (typeof k === 'string' && k.trim()) addCandidate(k);
        }
      }
    }
  }
  return keys;
}

function buildEmptyConversationMeta(notFound = false) {
  return {
    projectId: '',
    environmentId: '',
    title: '',
    workspaceKeys: [],
    archived: false,
    isTaggedWorker: false,
    notFound: Boolean(notFound),
  };
}

function isConversationNotFoundError(err) {
  const errMsg = String(err?.message || '');
  return (
    /\b(?:HTTP\s+404|404|not[\s_-]?found|does\s+not\s+exist|no\s+such\s+conversation)\b/i.test(
      errMsg,
    ) ||
    err?.code === 'NOT_FOUND' ||
    err?.statusCode === 404 ||
    err?.status === 404
  );
}

export async function getConversationMetaCached(
  conversationId,
  { timeoutMs = CONV_META_TIMEOUT_MS } = {},
) {
  const id = String(conversationId || '').trim();
  if (!id) {
    return buildEmptyConversationMeta(false);
  }
  const nowMs = Date.now();
  const cached = convMetaCache.get(id);
  if (cached && cached.expiresAt > nowMs) {
    return cached.meta;
  }
  const effectiveTimeoutMs =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.max(50, Number(timeoutMs))
      : CONV_META_TIMEOUT_MS;
  try {
    const res = await getConversation(id, effectiveTimeoutMs);
    const conv = res?.conversation || res;
    if (!conv || typeof conv !== 'object' || Object.keys(conv).length === 0) {
      return buildEmptyConversationMeta(true);
    }
    const meta = conv?.metadata || {};
    const rawProjId = meta.projectId || meta.project_id || conv?.projectId || '';
    const projectId =
      rawProjId && rawProjId !== 'outside-of-project' ? String(rawProjId).trim() : '';
    const rawEnvId = meta.environmentId || meta.environment_id || conv?.environmentId || '';
    const environmentId = rawEnvId ? String(rawEnvId).trim() : '';
    const title = String(
      conv?.annotations?.title || conv?.title || conv?.state?.summary || '',
    ).trim();
    const tags = Array.isArray(conv?.annotations?.tags) ? conv.annotations.tags : [];
    const archived = Boolean(conv?.annotations?.archived);
    const isTaggedWorker = tags.includes('project-thread');
    const workspaceKeys = [...extractConversationWorkspaceKeys(conv)];
    const resolvedMeta = {
      projectId,
      environmentId,
      title,
      workspaceKeys,
      archived,
      isTaggedWorker,
      notFound: false,
    };
    convMetaCache.set(id, { expiresAt: nowMs + CONV_META_TTL_MS, meta: resolvedMeta });
    if (convMetaCache.size > 120) {
      convMetaCache.delete(convMetaCache.keys().next().value);
    }
    return resolvedMeta;
  } catch (err) {
    return buildEmptyConversationMeta(isConversationNotFoundError(err));
  }
}

const COORDINATOR_LIVE_TTL_MS = 1200;
const COORDINATOR_LIVE_STALE_MAX_MS = 15_000;
const COORDINATOR_LIVE_TIMEOUT_MS = 450;
const COORDINATOR_LIVE_CACHE_MAX = 64;
const COORDINATOR_LIVE_TOOL_LABEL_MAX = 120;
const COORDINATOR_LIVE_TIMEOUT_SENTINEL = Symbol('coordinator_live_timeout');
const coordinatorLiveCache = new Map(); // `${appDataDir}\x00${coordId}` -> { checkedAt, state }
const coordinatorLiveInFlight = new Map(); // `${appDataDir}\x00${coordId}` -> { promise, epoch }
let coordinatorLiveCacheEpoch = 0;

function resolveCoordinatorLiveStaleMaxMs(opts) {
  const raw = opts?.staleMaxAgeMs;
  if (raw === undefined || raw === null || raw === '') {
    return COORDINATOR_LIVE_STALE_MAX_MS;
  }
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : COORDINATOR_LIVE_STALE_MAX_MS;
}

function resolveCoordinatorLiveNowMs(opts) {
  const raw = opts?.nowMs;
  if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw))) {
    return { hasExplicitNow: true, nowMs: Number(raw) };
  }
  return { hasExplicitNow: false, nowMs: Date.now() };
}

const COORDINATOR_TOOL_VERB_MAP = {
  en: {
    read: 'Reading',
    edit: 'Editing',
    cmd: 'Running',
    search: 'Searching',
    mcp: 'Calling',
    focus: '',
    other: 'Using',
  },
  'zh-CN': {
    read: '读取',
    edit: '修改',
    cmd: '执行',
    search: '搜索',
    mcp: '调用',
    focus: '',
    other: '运行',
  },
  'zh-TW': {
    read: '讀取',
    edit: '修改',
    cmd: '執行',
    search: '搜尋',
    mcp: '呼叫',
    focus: '',
    other: '執行',
  },
};

function buildCoordinatorLiveCacheKey(coordId) {
  return `${getAppDataDir()}\x00${coordId}`;
}

function cloneCoordinatorLiveState(state) {
  return state && typeof state === 'object' ? { ...state } : null;
}

function truncateCoordinatorToolLabel(text, maxLen = COORDINATOR_LIVE_TOOL_LABEL_MAX) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatCoordinatorToolLabel(activeTool, activeToolObj) {
  const cleanActiveTool = String(activeTool || '').replace(/\s+/g, ' ').trim();
  const cleanTarget = String(activeToolObj?.target || cleanActiveTool || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanTarget) return '';

  const cat = String(activeToolObj?.category || '').trim();
  const locRaw = resolveAppLocale();
  const loc = locRaw === 'zh-CN' || locRaw === 'zh-TW' ? locRaw : 'en';
  const verbs = COORDINATOR_TOOL_VERB_MAP[loc] || COORDINATOR_TOOL_VERB_MAP.en;
  const verb = cat && Object.prototype.hasOwnProperty.call(verbs, cat) ? verbs[cat] : '';

  let label = cleanTarget;
  if (verb) {
    const lowerTarget = cleanTarget.toLowerCase();
    const lowerVerb = verb.toLowerCase();
    if (!lowerTarget.startsWith(`${lowerVerb} `) && lowerTarget !== lowerVerb) {
      label = `${verb} ${cleanTarget}`;
    }
  }
  return truncateCoordinatorToolLabel(label, COORDINATOR_LIVE_TOOL_LABEL_MAX);
}

/**
 * Synchronously reads the cached coordinator live state when still within the
 * bounded staleness window (`COORDINATOR_LIVE_STALE_MAX_MS` = 15s); purges and
 * returns `null` when expired or clock-rolled-back.
 */
export function getCachedCoordinatorLiveState(coordId, opts = {}) {
  const cleanCoordId = String(coordId || '').trim();
  if (!cleanCoordId) return null;
  const options = opts && typeof opts === 'object' ? opts : {};
  const effectiveStaleMaxMs = resolveCoordinatorLiveStaleMaxMs(options);
  const { nowMs } = resolveCoordinatorLiveNowMs(options);
  const cacheKey = buildCoordinatorLiveCacheKey(cleanCoordId);
  const cached = coordinatorLiveCache.get(cacheKey);
  if (!cached?.state) return null;
  if (nowMs < cached.checkedAt || nowMs - cached.checkedAt > effectiveStaleMaxMs) {
    coordinatorLiveCache.delete(cacheKey);
    return null;
  }
  storeLruGet(coordinatorLiveCache, cacheKey);
  return cloneCoordinatorLiveState(cached.state);
}

/**
 * Clears in-memory coordinator live probe cache and detaches any pending in-flight coalescing.
 */
export function resetCoordinatorLiveCache() {
  coordinatorLiveCache.clear();
  coordinatorLiveInFlight.clear();
  coordinatorLiveCacheEpoch += 1;
}

/**
 * Lightweight, read-only coordinator live activity probe combining a soft-timed LS
 * `GetConversation` check with incremental `peekLiveActivity()` transcript parsing.
 * Never throws or writes SQLite; returns cached fallback within `staleMaxAgeMs`
 * or `null` on timeout/failure.
 */
export async function probeCoordinatorLiveState(coordId, opts = {}) {
  const cleanCoordId = String(coordId || '').trim();
  if (!cleanCoordId) {
    return null;
  }

  const options = opts && typeof opts === 'object' ? opts : {};
  const forceRefresh = Boolean(options.forceRefresh);
  const effectiveTtlMs =
    options.ttlMs !== undefined &&
    options.ttlMs !== null &&
    options.ttlMs !== '' &&
    Number.isFinite(Number(options.ttlMs)) &&
    Number(options.ttlMs) >= 0
      ? Number(options.ttlMs)
      : COORDINATOR_LIVE_TTL_MS;
  const effectiveStaleMaxMs = resolveCoordinatorLiveStaleMaxMs(options);
  const effectiveTimeoutMs =
    options.timeoutMs !== undefined &&
    options.timeoutMs !== null &&
    options.timeoutMs !== '' &&
    Number.isFinite(Number(options.timeoutMs)) &&
    Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : COORDINATOR_LIVE_TIMEOUT_MS;
  const { hasExplicitNow, nowMs } = resolveCoordinatorLiveNowMs(options);
  const getConversationFn =
    typeof options.getConversation === 'function' ? options.getConversation : getConversation;
  const peekLiveActivityFn =
    typeof options.peekLiveActivity === 'function' ? options.peekLiveActivity : peekLiveActivity;

  const cacheKey = buildCoordinatorLiveCacheKey(cleanCoordId);
  const cached = coordinatorLiveCache.get(cacheKey);
  if (
    !forceRefresh &&
    cached?.state &&
    nowMs >= cached.checkedAt &&
    nowMs - cached.checkedAt < effectiveTtlMs
  ) {
    storeLruGet(coordinatorLiveCache, cacheKey);
    return cloneCoordinatorLiveState(cached.state);
  }

  if (!forceRefresh) {
    const existingFlight = coordinatorLiveInFlight.get(cacheKey);
    if (existingFlight && existingFlight.epoch === coordinatorLiveCacheEpoch) {
      return existingFlight.promise.then(cloneCoordinatorLiveState);
    }
  }

  const startEpoch = coordinatorLiveCacheEpoch;
  const resolveStaleFallbackOrEvict = () => {
    const currentCached = coordinatorLiveCache.get(cacheKey);
    if (!currentCached?.state) return null;
    const checkNowMs = hasExplicitNow ? nowMs : Date.now();
    if (
      checkNowMs >= currentCached.checkedAt &&
      checkNowMs - currentCached.checkedAt <= effectiveStaleMaxMs
    ) {
      return cloneCoordinatorLiveState(currentCached.state);
    }
    if (coordinatorLiveCacheEpoch === startEpoch) {
      coordinatorLiveCache.delete(cacheKey);
    }
    return null;
  };

  let flightEntry = null;
  const flightPromise = (async () => {
    let probeErr = null;
    const liveRes = await withSoftTimeout(
      Promise.resolve()
        .then(() => getConversationFn(cleanCoordId, effectiveTimeoutMs))
        .catch((err) => {
          probeErr = err || new Error('getConversation failed');
          return null;
        }),
      effectiveTimeoutMs,
      COORDINATOR_LIVE_TIMEOUT_SENTINEL,
    );

    if (liveRes === COORDINATOR_LIVE_TIMEOUT_SENTINEL) {
      return resolveStaleFallbackOrEvict();
    }
    if (probeErr) {
      if (isConversationNotFoundError(probeErr)) {
        if (coordinatorLiveCacheEpoch === startEpoch) {
          coordinatorLiveCache.delete(cacheKey);
        }
        return null;
      }
      return resolveStaleFallbackOrEvict();
    }

    const conv = liveRes?.conversation || liveRes;
    if (!conv || typeof conv !== 'object' || Object.keys(conv).length === 0) {
      return resolveStaleFallbackOrEvict();
    }

    const runState = String(conv?.state?.runState || '').trim();
    let liveAct = null;
    try {
      liveAct = peekLiveActivityFn(cleanCoordId, { runState }) || null;
    } catch {
      liveAct = null;
    }

    const isRunning = runState === 'RUN_STATE_RUNNING' || Boolean(liveAct?.hasPendingBgTask);
    const activeTool = isRunning
      ? String(liveAct?.activeTool || '').replace(/\s+/g, ' ').trim()
      : '';
    const activeToolLabel = isRunning
      ? formatCoordinatorToolLabel(activeTool, liveAct?.activeToolObj || null)
      : '';

    const rawStepsProgress =
      liveAct?.stepsProgress && typeof liveAct.stepsProgress === 'object'
        ? liveAct.stepsProgress
        : null;
    const stepsTotal = rawStepsProgress
      ? Math.max(0, Math.floor(Number(rawStepsProgress.total) || 0))
      : 0;
    const stepsDone =
      stepsTotal > 0
        ? Math.max(0, Math.min(stepsTotal, Math.floor(Number(rawStepsProgress.done) || 0)))
        : 0;
    const stepsPercent =
      stepsTotal > 0 ? Math.max(0, Math.min(100, Math.round((stepsDone / stepsTotal) * 100))) : null;
    const currentStepTitle =
      isRunning && rawStepsProgress?.currentTitle
        ? String(rawStepsProgress.currentTitle).replace(/\s+/g, ' ').trim()
        : '';

    const rawUpdatedAt = String(conv?.state?.updateTime || conv?.lastModifiedTime || '').trim();
    const settledNowMs = hasExplicitNow ? nowMs : Date.now();
    const updatedAt =
      rawUpdatedAt && Number.isFinite(Date.parse(rawUpdatedAt))
        ? rawUpdatedAt
        : new Date(settledNowMs).toISOString();

    const result = {
      conversationId: cleanCoordId,
      runState,
      isRunning,
      activeTool,
      activeToolLabel,
      currentStepTitle,
      stepsDone,
      stepsTotal,
      stepsPercent,
      updatedAt,
    };

    if (coordinatorLiveCacheEpoch === startEpoch) {
      storeLruSet(
        coordinatorLiveCache,
        cacheKey,
        { checkedAt: settledNowMs, state: result },
        COORDINATOR_LIVE_CACHE_MAX,
      );
    }
    return result;
  })()
    .catch(() => resolveStaleFallbackOrEvict())
    .finally(() => {
      if (coordinatorLiveInFlight.get(cacheKey) === flightEntry) {
        coordinatorLiveInFlight.delete(cacheKey);
      }
    });

  flightEntry = { promise: flightPromise, epoch: startEpoch };
  if (!forceRefresh) {
    coordinatorLiveInFlight.set(cacheKey, flightEntry);
  }
  return flightPromise.then(cloneCoordinatorLiveState);
}

function readDirIdentityStamp(dirPath) {
  try {
    const st = statSync(dirPath);
    return `${st.isDirectory() ? 'd' : 'f'}:${st.ino || 0}:${st.ctimeMs}:${st.mtimeMs}`;
  } catch {
    return '';
  }
}

function readGitHeadProbe(headPath) {
  if (!headPath) return { stamp: '', content: '' };
  try {
    const st = statSync(headPath);
    const stamp = `${st.mtimeMs}:${st.size}`;
    const content = st.size <= 256 ? readFileSync(headPath, 'utf8').trim() : '';
    return { stamp, content };
  } catch {
    return { stamp: '', content: '' };
  }
}

function hasDotGitInAncestors(dirPath) {
  let cur = resolve(dirPath);
  for (let i = 0; i < 64; i++) {
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

function resolveRealpathExisting(targetPath) {
  const clean = uriToPath(targetPath);
  if (!clean) return '';
  const resolved = resolve(clean);
  try {
    lstatSync(resolved);
    return realpathSync(resolved);
  } catch {
    return '';
  }
}

function resolveRealpathOrNearestAncestor(targetPath) {
  const clean = uriToPath(targetPath);
  if (!clean) return '';
  let cur = resolve(clean);
  const tail = [];
  for (let i = 0; i < 64; i++) {
    let lst = null;
    try {
      lst = lstatSync(cur);
    } catch {
      lst = null;
    }
    if (lst) {
      try {
        const realBase = realpathSync(cur);
        return tail.length > 0 ? join(realBase, ...tail) : realBase;
      } catch {
        return '';
      }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  return '';
}

function hasDotGitEntry(dirPath) {
  const dotGit = join(dirPath, '.git');
  if (existsSync(dotGit)) return true;
  try {
    return Boolean(lstatSync(dotGit));
  } catch {
    return false;
  }
}

function hasNestedDotGitBeforeRoot(childPath, ancestorNormPath) {
  const cleanChild = uriToPath(childPath);
  if (!cleanChild || !ancestorNormPath) return false;
  let cur = resolve(cleanChild);
  let curNorm = normalizeKey(cur);
  if (isSameScopeKey(curNorm, ancestorNormPath)) return false;
  for (let i = 0; i < 64; i++) {
    if (isSameScopeKey(curNorm, ancestorNormPath)) return false;
    if (hasDotGitEntry(cur)) return true;
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
    curNorm = normalizeKey(cur);
  }
  return false;
}

function verifyPhysicalRootAndNoNestedGit(childPath, matchedRootPath) {
  const realChild = resolveRealpathOrNearestAncestor(childPath);
  const realRoot = resolveRealpathExisting(matchedRootPath);
  if (!realChild || !realRoot) return false;
  const normRealChild = normalizeKey(realChild);
  const normRealRoot = normalizeKey(realRoot);
  if (!isNormalizedPathEqualOrDescendant(normRealChild, normRealRoot)) {
    return false;
  }
  if (hasNestedDotGitBeforeRoot(realChild, normRealRoot)) {
    return false;
  }
  const normLexChild = normalizeKey(uriToPath(childPath));
  const normLexRoot = normalizeKey(uriToPath(matchedRootPath));
  if (
    isNormalizedPathEqualOrDescendant(normLexChild, normLexRoot) &&
    hasNestedDotGitBeforeRoot(childPath, normLexRoot)
  ) {
    return false;
  }
  return true;
}

export async function resolveRepoInfo(
  workspacePath,
  { gitTimeoutMs = REPO_INFO_GIT_TIMEOUT_MS } = {},
) {
  const effectiveGitTimeoutMs =
    Number.isFinite(Number(gitTimeoutMs)) && Number(gitTimeoutMs) > 0
      ? Math.max(50, Number(gitTimeoutMs))
      : REPO_INFO_GIT_TIMEOUT_MS;
  const candidate = uriToPath(workspacePath);
  if (!candidate) {
    return { workspacePath: '', repoRoot: '', mainRepoRoot: '', currentBranch: '' };
  }
  const dirStamp = readDirIdentityStamp(candidate);
  const cacheKey = normalizeKey(candidate);
  if (!dirStamp) {
    repoInfoCache.delete(cacheKey);
    return { workspacePath: candidate, repoRoot: '', mainRepoRoot: '', currentBranch: '' };
  }

  const nowMs = Date.now();
  const cached = storeLruGet(repoInfoCache, cacheKey);
  if (cached && cached.expiresAt > nowMs) {
    if (cached.info.repoRoot) {
      const headProbe = readGitHeadProbe(cached.gitHeadPath);
      const wtProbe = cached.worktreeDotGitPath
        ? readGitHeadProbe(cached.worktreeDotGitPath)
        : null;
      const wtOk =
        !cached.worktreeDotGitPath ||
        Boolean(
          wtProbe?.stamp &&
            wtProbe.stamp === cached.worktreeDotGitStamp &&
            wtProbe.content === cached.worktreeDotGitContent,
        );
      const noNestedGit = !hasNestedDotGitBeforeRoot(candidate, normalizeKey(cached.info.repoRoot));
      if (
        wtOk &&
        noNestedGit &&
        headProbe.stamp &&
        headProbe.stamp === cached.gitHeadStamp &&
        headProbe.content === cached.gitHeadContent
      ) {
        return { ...cached.info, workspacePath: candidate };
      }
    } else if (cached.dirStamp === dirStamp && !hasDotGitInAncestors(candidate)) {
      return { ...cached.info, workspacePath: candidate };
    }
    repoInfoCache.delete(cacheKey);
  }

  try {
    repoInfoGitSpawnCount += 1;
    const top = await runGit(['rev-parse', '--show-toplevel'], candidate, effectiveGitTimeoutMs);
    const repoRoot = normalize(top);
    let mainRepoRoot = repoRoot;
    let isStandardDotGitDir = false;
    try {
      isStandardDotGitDir = statSync(join(repoRoot, '.git')).isDirectory();
    } catch {
      isStandardDotGitDir = false;
    }
    if (!isStandardDotGitDir) {
      try {
        repoInfoGitSpawnCount += 1;
        const commonDir = await runGit(
          ['rev-parse', '--git-common-dir'],
          repoRoot,
          effectiveGitTimeoutMs,
        );
        if (commonDir) {
          const commonPath = resolve(repoRoot, commonDir);
          if (basename(commonPath).toLowerCase() === '.git') {
            mainRepoRoot = normalize(dirname(commonPath));
          }
        }
      } catch {
        mainRepoRoot = repoRoot;
      }
    }
    let currentBranch = 'HEAD';
    try {
      repoInfoGitSpawnCount += 1;
      currentBranch = await runGit(
        ['rev-parse', '--abbrev-ref', 'HEAD'],
        mainRepoRoot || repoRoot,
        effectiveGitTimeoutMs,
      );
    } catch {
      // Empty repo without commits yet
    }
    const info = { workspacePath: candidate, repoRoot, mainRepoRoot, currentBranch };
    const gitHeadPath = join(mainRepoRoot || repoRoot, '.git', 'HEAD');
    const headProbe = readGitHeadProbe(gitHeadPath);
    const worktreeDotGitPath = repoRoot !== mainRepoRoot ? join(repoRoot, '.git') : '';
    const wtProbe = worktreeDotGitPath ? readGitHeadProbe(worktreeDotGitPath) : null;
    // Skip caching empty/detached HEAD so initial commit immediately reflects the real branch name
    if (headProbe.stamp && currentBranch && currentBranch !== 'HEAD') {
      storeLruSet(
        repoInfoCache,
        cacheKey,
        {
          expiresAt: Date.now() + REPO_INFO_TTL_MS,
          dirStamp,
          gitHeadPath,
          gitHeadStamp: headProbe.stamp,
          gitHeadContent: headProbe.content,
          worktreeDotGitPath,
          worktreeDotGitStamp: wtProbe?.stamp || '',
          worktreeDotGitContent: wtProbe?.content || '',
          info,
        },
        REPO_INFO_CACHE_MAX,
      );
    }
    return { ...info };
  } catch {
    const emptyInfo = { workspacePath: candidate, repoRoot: '', mainRepoRoot: '', currentBranch: '' };
    storeLruSet(
      repoInfoCache,
      cacheKey,
      {
        expiresAt: Date.now() + REPO_INFO_NEGATIVE_TTL_MS,
        dirStamp,
        gitHeadPath: '',
        gitHeadStamp: '',
        gitHeadContent: '',
        worktreeDotGitPath: '',
        worktreeDotGitStamp: '',
        worktreeDotGitContent: '',
        info: emptyInfo,
      },
      REPO_INFO_CACHE_MAX,
    );
    return { ...emptyInfo };
  }
}

function stripCoordinatorTitlePrefix(raw) {
  return String(raw || '').replace(/^(?:\[Coordinator\]\s*)+/i, '').trim();
}

export function resolveScopeDisplayNames({
  projectName = '',
  workspaceName = '',
  baseDir = '',
  fallbackLabel = '',
} = {}) {
  const cleanProjectName = String(projectName || '').trim();
  const cleanWorkspaceName = String(workspaceName || (baseDir ? basename(baseDir) : '')).trim();
  const cleanFallback = String(fallbackLabel || '').trim();
  const scopeTitle = cleanProjectName || cleanWorkspaceName || cleanFallback;
  return {
    projectName: cleanProjectName,
    workspaceName: cleanWorkspaceName,
    scopeTitle,
  };
}

export async function resolveProjectScope({
  workspacePath = '',
  conversationId = '',
  coordinatorId = '',
  projectId = '',
  reg = null,
} = {}) {
  const isDbCtx = !reg || Boolean(reg.__isDbScopeContext);
  const db = isDbCtx ? reg?.__db || openStoreDb() : null;
  const activeReg = reg || { __isDbScopeContext: true, __db: db, coordinators: {} };
  const cleanConvArg = String(conversationId || '').trim();
  const cleanCoordArg = String(coordinatorId || '').trim();
  const convId = cleanConvArg || cleanCoordArg;
  const convCandidates = [...new Set([cleanConvArg, cleanCoordArg].filter(Boolean))];
  const cleanProjArg =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';
  const emptyConvMeta = { projectId: '', environmentId: '', title: '' };
  const emptyInfo = { workspacePath: '', repoRoot: '', mainRepoRoot: '', currentBranch: '' };
  const hasExplicitWs = Boolean(String(workspacePath || '').trim());

  let syncMatch = null;
  if (!hasExplicitWs) {
    for (const candConvId of convCandidates) {
      const matchedThread = isDbCtx
        ? queryThreadByConversationId(db, candConvId, { includeTaskPrompt: false })
        : Object.values(activeReg.threads).find((t) => t.conversationId === candConvId);
      if (matchedThread && matchedThread.workspaceKey) {
        syncMatch = { kind: 'thread', rec: matchedThread };
        break;
      }
      const matchedCoord = isDbCtx
        ? queryCoordinatorByConversationId(db, candConvId)?.coordinator || null
        : Object.values(activeReg.coordinators).find((c) => c.conversationId === candConvId);
      if (matchedCoord && matchedCoord.key) {
        syncMatch = { kind: 'coord', rec: matchedCoord };
        break;
      }
    }
  }

  let convMeta = emptyConvMeta;
  let explicitWsInfo = emptyInfo;
  let syncMatchInfo = emptyInfo;
  let preResolvedProjId = cleanProjArg;
  let preResolvedProjName = '';

  if (hasExplicitWs) {
    [convMeta, explicitWsInfo, preResolvedProjName] = await Promise.all([
      convId ? getConversationMetaCached(convId) : emptyConvMeta,
      resolveRepoInfo(workspacePath),
      cleanProjArg
        ? resolveProjectName(cleanProjArg, { timeoutMs: RESOLVE_PROJECT_NAME_TIMEOUT_MS })
        : '',
    ]);
  } else if (syncMatch) {
    const rawBase = syncMatch.rec.repoRoot || syncMatch.rec.workspacePath || '';
    const recProjId =
      syncMatch.rec.projectId && syncMatch.rec.projectId !== 'outside-of-project'
        ? syncMatch.rec.projectId
        : '';
    preResolvedProjId = cleanProjArg || recProjId;
    [convMeta, syncMatchInfo, preResolvedProjName] = await Promise.all([
      convId ? getConversationMetaCached(convId) : emptyConvMeta,
      rawBase ? resolveRepoInfo(rawBase) : emptyInfo,
      preResolvedProjId
        ? resolveProjectName(preResolvedProjId, { timeoutMs: RESOLVE_PROJECT_NAME_TIMEOUT_MS })
        : '',
    ]);
  } else {
    [convMeta, preResolvedProjName] = await Promise.all([
      convId ? getConversationMetaCached(convId) : emptyConvMeta,
      cleanProjArg
        ? resolveProjectName(cleanProjArg, { timeoutMs: RESOLVE_PROJECT_NAME_TIMEOUT_MS })
        : '',
    ]);
  }

  const effectiveProjId = cleanProjArg || convMeta.projectId || '';
  const effectiveEnvId = convMeta.environmentId || '';

  // a) Explicit workspacePath provided
  if (hasExplicitWs) {
    let info = explicitWsInfo;
    let baseDir = info.mainRepoRoot || info.repoRoot || info.workspacePath;
    let scopeKey = baseDir ? normalizeKey(baseDir) : '';
    // If workspacePath points to a deleted worktree or missing nested path, fall back to registry mapping
    if (!info.mainRepoRoot && !info.repoRoot && info.workspacePath) {
      const inferredKey = inferScopeKeyFromRegistry(
        { workspacePath: info.workspacePath },
        activeReg,
      );
      if (inferredKey && !inferredKey.startsWith('project:') && !inferredKey.startsWith('conv:')) {
        scopeKey = normalizeScopeKeyForMatch(inferredKey);
        const inferredCoord = lookupCoordinatorForScope(activeReg, { scopeKey });
        const inferredThread = !inferredCoord
          ? isDbCtx
            ? queryActiveThreadsByScope(db, scopeKey, { includeTaskPrompt: false }).find(
                (t) => t?.repoRoot || t?.workspacePath,
              ) ||
              queryArchivedThreadsPage(db, scopeKey, { limit: 1, includeTaskPrompt: false }).find(
                (t) => t?.repoRoot || t?.workspacePath,
              ) ||
              null
            : Object.values(activeReg.threads || {}).find(
                (t) =>
                  t?.workspaceKey &&
                  isSameScopeKey(t.workspaceKey, scopeKey) &&
                  (t.repoRoot || t.workspacePath),
              )
          : null;
        const fallbackDir =
          inferredCoord?.repoRoot ||
          inferredCoord?.workspacePath ||
          inferredThread?.repoRoot ||
          inferredThread?.workspacePath ||
          '';
        if (fallbackDir) {
          const fallbackInfo = await resolveRepoInfo(fallbackDir);
          info = {
            ...fallbackInfo,
            workspacePath: info.workspacePath,
          };
          baseDir = fallbackInfo.mainRepoRoot || fallbackInfo.repoRoot || fallbackDir;
        } else if (isFilesystemPathKey(inferredKey)) {
          baseDir = inferredKey;
        }
      }
    }
    if (baseDir) {
      if (!scopeKey) scopeKey = normalizeKey(baseDir);
      const existingCoord = lookupCoordinatorForScope(activeReg, {
        scopeKey,
        workspacePath: baseDir,
      });
      const coordProjId =
        existingCoord?.projectId && existingCoord.projectId !== 'outside-of-project'
          ? String(existingCoord.projectId).trim()
          : '';
      const convOwnerScope = convId
        ? inferScopeKeyFromRegistry({ conversationId: convId }, activeReg)
        : '';
      const isForeignConv = Boolean(
        convOwnerScope && !isSameScopeKey(convOwnerScope, scopeKey),
      );
      // Explicit caller projectId wins (preserving fail-closed mismatch checks),
      // otherwise prefer registered workspace coordinator's projectId over an unrelated session's convMeta.projectId.
      const scopeProjId =
        cleanProjArg || coordProjId || (isForeignConv ? '' : convMeta.projectId || '');
      const scopeEnvId =
        existingCoord?.environmentId || (isForeignConv ? '' : effectiveEnvId || '');
      const resolvedProjName = scopeProjId
        ? scopeProjId === preResolvedProjId
          ? preResolvedProjName
          : await resolveProjectName(scopeProjId, { timeoutMs: RESOLVE_PROJECT_NAME_TIMEOUT_MS })
        : '';
      const display = resolveScopeDisplayNames({
        projectName: resolvedProjName,
        baseDir,
      });
      return {
        scopeKey,
        scopeKind: 'workspace',
        baseDir,
        projectId: scopeProjId,
        projectName: display.projectName,
        workspaceName: display.workspaceName,
        scopeTitle: display.scopeTitle,
        environmentId: scopeEnvId,
        label: display.scopeTitle,
        info,
      };
    }
  }

  // b) & c) Match an existing Worker Thread or Coordinator (conversationId first, then coordinatorId)
  if (syncMatch?.kind === 'thread') {
    const matchedThread = syncMatch.rec;
    const scopeKey = matchedThread.workspaceKey;
    const rawBase = matchedThread.repoRoot || matchedThread.workspacePath || '';
    const info = syncMatchInfo;
    const baseDir = info.mainRepoRoot || info.repoRoot || rawBase;
    const scopeKind = baseDir
      ? 'workspace'
      : scopeKey.startsWith('project:')
        ? 'project'
        : 'conversation';
    const resolvedProjId =
      effectiveProjId ||
      (matchedThread.projectId && matchedThread.projectId !== 'outside-of-project'
        ? matchedThread.projectId
        : '') ||
      '';
    const resolvedEnvId = effectiveEnvId || matchedThread.environmentId || '';
    const coord = lookupCoordinatorForScope(activeReg, { scopeKey });
    const resolvedProjName = resolvedProjId
      ? resolvedProjId === preResolvedProjId
        ? preResolvedProjName
        : await resolveProjectName(resolvedProjId, { timeoutMs: RESOLVE_PROJECT_NAME_TIMEOUT_MS })
      : '';
    const fallbackLabel = coord?.title
      ? stripCoordinatorTitlePrefix(coord.title)
      : stripCoordinatorTitlePrefix(convMeta.title) || 'Project';
    const display = resolveScopeDisplayNames({
      projectName: resolvedProjName,
      baseDir,
      fallbackLabel,
    });
    return {
      scopeKey,
      scopeKind,
      baseDir,
      projectId: resolvedProjId,
      projectName: display.projectName,
      workspaceName: display.workspaceName,
      scopeTitle: display.scopeTitle,
      environmentId: resolvedEnvId,
      label: display.scopeTitle,
      info,
    };
  }

  if (syncMatch?.kind === 'coord') {
    const matchedCoord = syncMatch.rec;
    const scopeKey = matchedCoord.key;
    const rawBase = matchedCoord.repoRoot || matchedCoord.workspacePath || '';
    const info = syncMatchInfo;
    const baseDir = info.mainRepoRoot || info.repoRoot || rawBase;
    const scopeKind = baseDir
      ? 'workspace'
      : scopeKey.startsWith('project:')
        ? 'project'
        : 'conversation';
    const resolvedProjId =
      effectiveProjId ||
      (matchedCoord.projectId && matchedCoord.projectId !== 'outside-of-project'
        ? matchedCoord.projectId
        : '') ||
      '';
    const resolvedEnvId = effectiveEnvId || matchedCoord.environmentId || '';
    const resolvedProjName = resolvedProjId
      ? resolvedProjId === preResolvedProjId
        ? preResolvedProjName
        : await resolveProjectName(resolvedProjId, { timeoutMs: RESOLVE_PROJECT_NAME_TIMEOUT_MS })
      : '';
    const fallbackLabel = matchedCoord.title
      ? stripCoordinatorTitlePrefix(matchedCoord.title)
      : stripCoordinatorTitlePrefix(convMeta.title) || 'Project';
    const display = resolveScopeDisplayNames({
      projectName: resolvedProjName,
      baseDir,
      fallbackLabel,
    });
    return {
      scopeKey,
      scopeKind,
      baseDir,
      projectId: resolvedProjId,
      projectName: display.projectName,
      workspaceName: display.workspaceName,
      scopeTitle: display.scopeTitle,
      environmentId: resolvedEnvId,
      label: display.scopeTitle,
      info,
    };
  }

  // d) effectiveProjId is non-empty
  if (effectiveProjId) {
    const projCoord = isDbCtx
      ? queryCoordinatorByProjectId(db, effectiveProjId)?.coordinator || null
      : Object.values(activeReg.coordinators).find((c) => c.projectId === effectiveProjId);
    const rawBase = projCoord?.key ? projCoord.repoRoot || projCoord.workspacePath || '' : '';
    const [resolvedProjName, info] = await Promise.all([
      effectiveProjId === preResolvedProjId
        ? preResolvedProjName
        : resolveProjectName(effectiveProjId, { timeoutMs: RESOLVE_PROJECT_NAME_TIMEOUT_MS }),
      rawBase ? resolveRepoInfo(rawBase) : emptyInfo,
    ]);
    if (projCoord && projCoord.key) {
      const scopeKey = projCoord.key;
      const baseDir = info.mainRepoRoot || info.repoRoot || rawBase;
      const scopeKind = baseDir
        ? 'workspace'
        : scopeKey.startsWith('project:')
          ? 'project'
          : 'conversation';
      const resolvedEnvId = effectiveEnvId || projCoord.environmentId || '';
      const fallbackLabel = projCoord.title
        ? stripCoordinatorTitlePrefix(projCoord.title)
        : stripCoordinatorTitlePrefix(convMeta.title) || 'Project';
      const display = resolveScopeDisplayNames({
        projectName: resolvedProjName,
        baseDir,
        fallbackLabel,
      });
      return {
        scopeKey,
        scopeKind,
        baseDir,
        projectId: effectiveProjId,
        projectName: display.projectName,
        workspaceName: display.workspaceName,
        scopeTitle: display.scopeTitle,
        environmentId: resolvedEnvId,
        label: display.scopeTitle,
        info,
      };
    }

    const display = resolveScopeDisplayNames({
      projectName: resolvedProjName,
      fallbackLabel: stripCoordinatorTitlePrefix(convMeta.title) || 'Project',
    });
    return {
      scopeKey: `project:${effectiveProjId}`,
      scopeKind: 'project',
      baseDir: '',
      projectId: effectiveProjId,
      projectName: display.projectName,
      workspaceName: '',
      scopeTitle: display.scopeTitle,
      environmentId: effectiveEnvId,
      label: display.scopeTitle,
      info: emptyInfo,
    };
  }

  // e) Standalone conversation outside any project & without workspace
  if (convId) {
    const label = convMeta.title || 'Session';
    return {
      scopeKey: `conv:${convId}`,
      scopeKind: 'conversation',
      baseDir: '',
      projectId: '',
      projectName: '',
      workspaceName: '',
      scopeTitle: label,
      environmentId: effectiveEnvId,
      label,
      info: emptyInfo,
    };
  }

  // f) Unscoped (fail-closed)
  return {
    scopeKey: '',
    scopeKind: 'unscoped',
    baseDir: '',
    projectId: '',
    projectName: '',
    workspaceName: '',
    scopeTitle: '',
    environmentId: '',
    label: '',
    info: emptyInfo,
  };
}

function slugify(input) {
  const ascii = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return ascii || 'task';
}

async function appendWorktreeExclude(worktreePath, patterns) {
  ensureGitExcludeSync(worktreePath, patterns);
  try {
    const excludeRel = await runGit(['rev-parse', '--git-path', 'info/exclude'], worktreePath);
    const excludePath = resolve(worktreePath, excludeRel);
    mkdirSync(dirname(excludePath), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const existingSet = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const linesToAdd = patterns.filter((p) => !existingSet.has(p));
    if (linesToAdd.length > 0) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      writeFileSync(excludePath, `${existing}${prefix}${linesToAdd.join('\n')}\n`, 'utf8');
    }
  } catch {
    // Non-fatal if git info/exclude cannot be resolved
  }
}

function syncRulesIntoWorktree({ repoRoot, scopeKey = '', worktreePath, thread, taskContext = null }) {
  if (!worktreePath || !existsSync(worktreePath)) return;
  const rulesDir = join(worktreePath, '.agents', 'rules');
  mkdirSync(rulesDir, { recursive: true });

  syncMemoryFilesToWorktree({
    repoRoot,
    scopeKey: scopeKey || thread?.workspaceKey || '',
    worktreePath,
  });

  if (repoRoot && existsSync(repoRoot)) {
    let taskLocalId = taskContext ? getTaskDisplayId(taskContext) : '';
    let taskBriefPath = taskContext?.briefPath ? normalizeTaskBriefPath(taskContext.briefPath) : '';
    if ((!taskLocalId || !taskBriefPath) && thread?.taskId) {
      try {
        const taskRow = queryTasksByKeys(openStoreDb(), [thread.taskId])[thread.taskId] || null;
        if (taskRow) {
          if (!taskLocalId) taskLocalId = getTaskDisplayId(taskRow);
          if (!taskBriefPath && taskRow.briefPath) {
            taskBriefPath = normalizeTaskBriefPath(taskRow.briefPath);
          }
        }
      } catch {
        // Non-fatal fallback
      }
    }
    const dossierCandidates = [];
    if (taskBriefPath && taskBriefPath.startsWith('.agents/tasks/')) {
      dossierCandidates.push(taskBriefPath);
    }
    if (taskLocalId && /^[a-zA-Z0-9._-]+$/.test(taskLocalId)) {
      const defaultDossierRel = `.agents/tasks/${taskLocalId}.md`;
      if (!dossierCandidates.includes(defaultDossierRel)) {
        dossierCandidates.push(defaultDossierRel);
      }
    }
    for (const dossierRel of dossierCandidates) {
      try {
        const srcDossier = resolveSafeWorkspaceFilePath(repoRoot, dossierRel, { maxBytes: 0 });
        if (srcDossier.exists) {
          const dstDossier = resolveSafeWorkspaceFilePath(worktreePath, dossierRel, { maxBytes: 0 });
          mkdirSync(dirname(dstDossier.absPath), { recursive: true });
          copyFileSync(srcDossier.absPath, dstDossier.absPath);
          break;
        }
      } catch {
        // Non-fatal if dossier copy fails safety check
      }
    }
  }

  if (thread) {
    const displayId = getThreadDisplayId(thread);
    const lang = detectPromptLanguage(thread.title, '');
    const brief =
      lang === 'zh'
        ? [
            `# 当前子线程上下文 (${displayId})`,
            '',
            `- **线程 ID**: \`${displayId}\``,
            `- **任务标题**: ${thread.title}`,
            `- **隔离 Worktree**: \`${worktreePath}\``,
            `- **分配的 Git 分支**: \`${thread.branch}\``,
            thread.coordinatorId ? `- **总控会话**: [Coordinator](conversation://${thread.coordinatorId})` : '',
            '',
            '## 严格隔离与语言规范',
            `1. 所有文件读取、编辑、写入及 Shell 命令都必须在 \`${worktreePath}\` 内执行。`,
            repoRoot ? `2. **禁止**修改主工作区（\`${repoRoot}\`）中的任何文件。` : '',
            `3. 请使用与任务指令相同的语言撰写分析与回复；如任务要求提交，请在分支 \`${thread.branch}\` 上干净提交，并在最终回复末尾以 \`### 线程总结\`（或 \`### Thread Summary\`）概括改动、提交记录及可复用的架构约定。`,
            '',
          ]
            .filter(Boolean)
            .join('\n')
        : [
            `# Active Worker Thread Context (${displayId})`,
            '',
            `- **Thread ID**: \`${displayId}\``,
            `- **Title**: ${thread.title}`,
            `- **Isolated Worktree**: \`${worktreePath}\``,
            `- **Assigned Git Branch**: \`${thread.branch}\``,
            thread.coordinatorId ? `- **Coordinator Session**: [Coordinator](conversation://${thread.coordinatorId})` : '',
            '',
            '## Strict Isolation Rules',
            `1. Perform **all** file reads, edits, writes, and shell commands inside \`${worktreePath}\`.`,
            repoRoot ? `2. **Never** modify files in the main workspace (\`${repoRoot}\`).` : '',
            `3. Write your analysis and final summary in the same language as the task instructions. Keep work committed cleanly on branch \`${thread.branch}\` when requested, and conclude your final reply with a concise summary (\`### Thread Summary\`) of changes, commits, and any new shared architectural notes.`,
            '',
          ]
            .filter(Boolean)
            .join('\n');
    writeFileSync(join(rulesDir, 'worker-thread-context.md'), brief, 'utf8');
  }
}

async function localBranchExists(repoRoot, branchName) {
  if (!repoRoot || !branchName) return false;
  try {
    await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], repoRoot);
    return true;
  } catch {
    return false;
  }
}

async function createGitWorktree({ repoRoot, threadId, localId = '', title, requestedBranch, baseRef }) {
  const cleanLocalId = parseUnifiedLocalThreadSeq(localId) > 0
    ? formatLocalThreadId(parseUnifiedLocalThreadSeq(localId))
    : '';
  const idPrefix = cleanLocalId || threadId;
  const baseSlug = `${idPrefix}-${slugify(title)}`;
  const startRef = baseRef || 'HEAD';
  const worktreesRoot = join(dirname(repoRoot), '.worktrees', basename(repoRoot));
  mkdirSync(worktreesRoot, { recursive: true });

  let slug = baseSlug;
  let branch = requestedBranch || `thread/${slug}`;
  let worktreePath = join(worktreesRoot, slug);

  // Anti-collision guard for auto-generated branches/directories (e.g., after local registry reset)
  if (!requestedBranch) {
    let conflict = existsSync(worktreePath) || (await localBranchExists(repoRoot, branch));
    if (conflict) {
      let resolved = false;
      for (let attempt = 2; attempt <= 50; attempt++) {
        const candSlug = `${baseSlug}-${attempt}`;
        const candBranch = `thread/${candSlug}`;
        const candPath = join(worktreesRoot, candSlug);
        if (!existsSync(candPath) && !(await localBranchExists(repoRoot, candBranch))) {
          slug = candSlug;
          branch = candBranch;
          worktreePath = candPath;
          resolved = true;
          break;
        }
      }
      if (!resolved) {
        const suffix = randomUUID().slice(0, 6);
        slug = `${baseSlug}-${suffix}`;
        branch = `thread/${slug}`;
        worktreePath = join(worktreesRoot, slug);
      }
    }
  }

  let createdWorktree = false;
  let createdBranch = false;
  if (!existsSync(worktreePath)) {
    const branchExists = await localBranchExists(repoRoot, branch);

    if (branchExists) {
      await runGit(['worktree', 'add', worktreePath, branch], repoRoot, WORKTREE_ADD_TIMEOUT_MS);
      createdWorktree = true;
    } else {
      await runGit(
        ['worktree', 'add', '-b', branch, worktreePath, startRef],
        repoRoot,
        WORKTREE_ADD_TIMEOUT_MS,
      );
      createdWorktree = true;
      createdBranch = true;
    }
  }

  await appendWorktreeExclude(worktreePath, WORKTREE_MEMORY_EXCLUDE_PATTERNS);

  return { worktreePath, branch, baseRef: startRef, createdWorktree, createdBranch };
}

function resolveThreadCoordDefaultBranch(t, reg) {
  if (!t || !reg) return '';
  const coord =
    (t.workspaceKey && reg.coordinators?.[t.workspaceKey]) ||
    (t.coordinatorId &&
      Object.values(reg.coordinators || {}).find((c) => c.conversationId === t.coordinatorId)) ||
    null;
  const def = String(coord?.defaultBranch || '').trim();
  return def && def !== 'HEAD' ? def : '';
}

const BASE_BRANCH_REF_TTL_MS = 15_000;
const BASE_BRANCH_CACHE_MAX = 128;
const PACKED_REFS_CACHE_MAX = 64;
const WORKTREE_GIT_CACHE_MAX = 256;
const WORKTREE_GIT_LRU_MAX = 512;
const GIT_SHA_HEX_RE = /^[0-9a-f]{40,64}$/i;

const baseBranchRefCache = new Map(); // normRepoKey -> Map<candSig, { ref, sha, expiresAt }>
const packedRefsCache = new Map(); // commonGitDir -> { stamp, refsMap }
const worktreeGitCache = new Map(); // cacheKey -> { checkedAt, repoCwd, value }
const worktreeGitInFlight = new Map(); // flightKey -> { promise, globalEpoch, pathEpoch }
const worktreeGitInvEpoch = new Map(); // normPath -> number
let worktreeGitGlobalInvEpoch = 0;
const lastCommitByShaCache = new Map(); // wtHeadSha -> lastCommit
const aheadMergedCache = new Map(); // `${repoKey}|${baseSha}|${wtHeadSha}` -> { aheadCount, merged, mergeMethod }

export function invalidateWorktreeGitCache(worktreePath = '') {
  const clean = String(worktreePath || '').trim();
  if (!clean) {
    worktreeGitGlobalInvEpoch += 1;
    worktreeGitCache.clear();
    baseBranchRefCache.clear();
    packedRefsCache.clear();
    return;
  }
  const normTarget = normalizeKey(clean);
  worktreeGitInvEpoch.set(normTarget, (worktreeGitInvEpoch.get(normTarget) || 0) + 1);
  baseBranchRefCache.delete(normTarget);
  for (const [k, entry] of worktreeGitCache.entries()) {
    const wtPart = k.split('\x00')[0];
    if (wtPart === normTarget || (entry?.repoCwd && normalizeKey(entry.repoCwd) === normTarget)) {
      worktreeGitCache.delete(k);
    }
  }
}

function resolveGitDirsPureFs(gitCwd) {
  const pure = resolveGitRepoRootPureFs(gitCwd);
  if (!pure?.repoRoot || !pure?.mainRepoRoot) return null;
  const mainDotGit = join(pure.mainRepoRoot, '.git');
  try {
    const mainLst = lstatSync(mainDotGit);
    if (mainLst.isSymbolicLink() || !mainLst.isDirectory()) return null;
  } catch {
    return null;
  }
  let worktreeGitDir = mainDotGit;
  if (normalizeKey(pure.repoRoot) !== normalizeKey(pure.mainRepoRoot)) {
    const wtDotGit = join(pure.repoRoot, '.git');
    try {
      const wtLst = lstatSync(wtDotGit);
      if (wtLst.isFile() && wtLst.size <= 4096) {
        const content = readFileSync(wtDotGit, 'utf8');
        const m = /^gitdir:\s*(.+)$/m.exec(content);
        if (m) {
          const rawDir = m[1].trim();
          worktreeGitDir = isAbsolute(rawDir) ? resolve(rawDir) : resolve(pure.repoRoot, rawDir);
        }
      }
    } catch {
      worktreeGitDir = mainDotGit;
    }
  }
  return {
    repoRoot: pure.repoRoot,
    mainRepoRoot: pure.mainRepoRoot,
    commonGitDir: mainDotGit,
    worktreeGitDir,
  };
}

/**
 * Pure-FS check (zero child-process overhead) verifying `worktreePath` is an actual
 * linked Git worktree directory rather than a main-repo subdir or arbitrary non-Git dir.
 */
function isLinkedGitWorktreePathPureFs(worktreePath, expectedRepoRoot = '') {
  const cleanWt = uriToPath(worktreePath);
  if (!cleanWt || !existsSync(cleanWt)) return false;
  let realWt = '';
  try {
    const wtLst = lstatSync(cleanWt);
    if (wtLst.isSymbolicLink() || !wtLst.isDirectory()) return false;
    realWt = realpathSync(cleanWt);
  } catch {
    return false;
  }

  let realExpectedRepo = '';
  const cleanRepo = uriToPath(expectedRepoRoot);
  if (cleanRepo) {
    try {
      realExpectedRepo = existsSync(cleanRepo) ? realpathSync(cleanRepo) : resolve(cleanRepo);
    } catch {
      realExpectedRepo = resolve(cleanRepo);
    }
    const normWt = normalizeKey(realWt);
    const normRepo = normalizeKey(realExpectedRepo);
    const rel = relative(normRepo, normWt);
    if (
      normWt === normRepo ||
      rel === '' ||
      rel === '.' ||
      (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel))
    ) {
      return false;
    }
  }

  const wtDotGit = join(realWt, '.git');
  let rawGitDir = '';
  try {
    const gitLst = lstatSync(wtDotGit);
    if (gitLst.isSymbolicLink() || !gitLst.isFile() || gitLst.size <= 0 || gitLst.size > 4096) {
      return false;
    }
    const content = readFileSync(wtDotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/mi.exec(content);
    if (!m || !m[1]) return false;
    rawGitDir = m[1].trim();
  } catch {
    return false;
  }

  let realGitDir = '';
  try {
    const candidateGitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(realWt, rawGitDir);
    const gdLst = lstatSync(candidateGitDir);
    if (gdLst.isSymbolicLink() || !gdLst.isDirectory()) return false;
    realGitDir = realpathSync(candidateGitDir);
  } catch {
    return false;
  }

  if (basename(dirname(realGitDir)).toLowerCase() !== 'worktrees') {
    return false;
  }

  let commonGitDir = '';
  const commonDirFile = join(realGitDir, 'commondir');
  try {
    if (!existsSync(commonDirFile)) return false;
    const rawCommon = readFileSync(commonDirFile, 'utf8').trim();
    if (!rawCommon) return false;
    const candCommon = isAbsolute(rawCommon) ? resolve(rawCommon) : resolve(realGitDir, rawCommon);
    const cdLst = lstatSync(candCommon);
    if (cdLst.isSymbolicLink() || !cdLst.isDirectory()) return false;
    commonGitDir = realpathSync(candCommon);
  } catch {
    return false;
  }

  if (!commonGitDir || normalizeKey(realGitDir) === normalizeKey(commonGitDir)) {
    return false;
  }

  if (realExpectedRepo) {
    try {
      const repoGitDirs = resolveGitDirsPureFs(realExpectedRepo);
      const expectedDotGit = join(realExpectedRepo, '.git');
      const expectedCommonRaw =
        repoGitDirs?.commonGitDir || (existsSync(expectedDotGit) ? expectedDotGit : '');
      if (expectedCommonRaw && existsSync(expectedCommonRaw)) {
        const expectedCommonReal = realpathSync(expectedCommonRaw);
        if (normalizeKey(commonGitDir) !== normalizeKey(expectedCommonReal)) {
          return false;
        }
      }
    } catch {
      return false;
    }
  }

  return true;
}

function readCurrentBranchPureFs(repoRoot) {
  const cleanRoot = uriToPath(repoRoot);
  if (!cleanRoot) return { foundHead: false, currentBranch: '' };
  const gitDirs = resolveGitDirsPureFs(cleanRoot);
  const headDir = gitDirs?.commonGitDir || '';
  if (!headDir) return { foundHead: false, currentBranch: '' };
  const headPath = join(headDir, 'HEAD');
  try {
    const lst = lstatSync(headPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 512) {
      return { foundHead: false, currentBranch: '' };
    }
    const raw = readFileSync(headPath, 'utf8').trim();
    if (raw.startsWith('ref: ')) {
      const targetRef = raw.slice(5).trim();
      if (targetRef.startsWith('refs/heads/')) {
        return { foundHead: true, currentBranch: targetRef.slice('refs/heads/'.length).trim() };
      }
      return { foundHead: true, currentBranch: '' };
    }
    return { foundHead: true, currentBranch: '' };
  } catch {
    return { foundHead: false, currentBranch: '' };
  }
}

function readPackedRefSha(commonGitDir, fullRef) {
  const packedPath = join(commonGitDir, 'packed-refs');
  const stamp = safeFileStamp(packedPath);
  if (stamp === '-') return '';
  let entry = storeLruGet(packedRefsCache, commonGitDir);
  if (!entry || entry.stamp !== stamp) {
    const refsMap = new Map();
    try {
      const raw = readFileSync(packedPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx <= 0) continue;
        const sha = line.slice(0, spaceIdx).trim();
        const refName = line.slice(spaceIdx + 1).trim();
        if (GIT_SHA_HEX_RE.test(sha) && refName) {
          refsMap.set(refName, sha.toLowerCase());
        }
      }
    } catch {
      // Non-fatal packed-refs read error
    }
    entry = { stamp, refsMap };
    storeLruSet(packedRefsCache, commonGitDir, entry, PACKED_REFS_CACHE_MAX);
  }
  return entry.refsMap.get(fullRef) || '';
}

function resolveFullRefPureFs(commonGitDir, fullRef, depth = 0) {
  if (depth > 4 || !fullRef || !fullRef.startsWith('refs/')) return '';
  const segs = fullRef.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return '';
  const loosePath = join(commonGitDir, ...segs);
  try {
    const lst = lstatSync(loosePath);
    if (!lst.isSymbolicLink() && lst.isFile() && lst.size <= 512) {
      const val = readFileSync(loosePath, 'utf8').trim();
      if (GIT_SHA_HEX_RE.test(val)) return val.toLowerCase();
      if (val.startsWith('ref: ')) {
        return resolveFullRefPureFs(commonGitDir, val.slice(5).trim(), depth + 1);
      }
    }
  } catch {
    // Missing loose ref; check packed-refs below
  }
  return readPackedRefSha(commonGitDir, fullRef);
}

function resolveCandidateShaPureFs(gitDirs, candidateRef) {
  if (!gitDirs || !candidateRef) return '';
  if (candidateRef === 'HEAD') {
    const headPath = join(gitDirs.worktreeGitDir, 'HEAD');
    try {
      const lst = lstatSync(headPath);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 512) return '';
      const headVal = readFileSync(headPath, 'utf8').trim();
      if (GIT_SHA_HEX_RE.test(headVal)) return headVal.toLowerCase();
      if (headVal.startsWith('ref: ')) {
        const targetRef = headVal.slice(5).trim();
        return resolveFullRefPureFs(gitDirs.commonGitDir, targetRef);
      }
    } catch {
      return '';
    }
    return '';
  }
  if (candidateRef.includes('..') || /[\x00-\x1f\x7f~^:?*\[\\ @{}]/.test(candidateRef)) {
    return '';
  }
  // Resolve branches and remote-tracking refs directly on FS; leave refs/tags/* to git rev-parse ^{commit}
  // so annotated tag object SHAs are never mistaken for commit SHAs.
  if (candidateRef.startsWith('refs/heads/') || candidateRef.startsWith('refs/remotes/')) {
    return resolveFullRefPureFs(gitDirs.commonGitDir, candidateRef);
  }
  if (candidateRef.startsWith('refs/')) {
    return '';
  }
  const localBranchSha = resolveFullRefPureFs(gitDirs.commonGitDir, `refs/heads/${candidateRef}`);
  if (localBranchSha) return localBranchSha;
  if (
    candidateRef.includes('/') &&
    !resolveFullRefPureFs(gitDirs.commonGitDir, `refs/tags/${candidateRef}`)
  ) {
    return resolveFullRefPureFs(gitDirs.commonGitDir, `refs/remotes/${candidateRef}`);
  }
  return '';
}

async function resolveBaseBranchRef(
  gitCwd,
  {
    preferredRef = '',
    defaultBranch = '',
    excludeBranch = '',
    force = false,
    trackWorktreeGit = false,
  } = {},
) {
  if (!gitCwd || !existsSync(gitCwd)) return { ref: '', sha: '' };
  const candidates = [];
  const pushCandidate = (ref, allowIfExcluded = false) => {
    const clean = String(ref || '').trim();
    if (!clean) return;
    if (!allowIfExcluded && excludeBranch && clean === excludeBranch) return;
    if (!candidates.includes(clean)) candidates.push(clean);
  };

  const pref = String(preferredRef || '').trim();
  if (pref && pref !== 'HEAD') pushCandidate(pref, true);

  const defBranch = String(defaultBranch || '').trim();
  if (defBranch && defBranch !== 'HEAD') pushCandidate(defBranch, false);

  pushCandidate('main', false);
  pushCandidate('master', false);
  pushCandidate('HEAD', true);

  if (candidates.length === 0) return { ref: '', sha: '' };

  const repoCacheKey = normalizeKey(gitCwd);
  const candSig = candidates.join('\x00');
  const nowMs = Date.now();
  if (!force) {
    const repoMap = storeLruGet(baseBranchRefCache, repoCacheKey);
    const cached = repoMap?.get(candSig);
    if (cached && cached.expiresAt > nowMs) {
      return { ref: cached.ref, sha: cached.sha };
    }
  }

  let resolved = null;
  const gitDirs = resolveGitDirsPureFs(gitCwd);
  for (const cand of candidates) {
    if (gitDirs) {
      const pureSha = resolveCandidateShaPureFs(gitDirs, cand);
      if (pureSha) {
        resolved = { ref: cand, sha: pureSha };
        break;
      }
    }
    // Preserve strict priority order: immediately verify non-branch candidates (tags, commit SHAs, etc.)
    // via git rev-parse ^{commit} before falling through to lower-priority candidates.
    const verifyRes = await runGitResult(
      ['rev-parse', '--verify', '--quiet', `${cand}^{commit}`],
      gitCwd,
      5000,
      { trackWorktreeGit },
    );
    if (verifyRes.ok && verifyRes.stdout.trim()) {
      resolved = { ref: cand, sha: verifyRes.stdout.trim().toLowerCase() };
      break;
    }
  }

  const finalVal = resolved || { ref: '', sha: '' };
  if (finalVal.ref) {
    let repoMap = storeLruGet(baseBranchRefCache, repoCacheKey);
    if (!repoMap) {
      repoMap = new Map();
      storeLruSet(baseBranchRefCache, repoCacheKey, repoMap, BASE_BRANCH_CACHE_MAX);
    }
    repoMap.set(candSig, {
      ref: finalVal.ref,
      sha: finalVal.sha,
      expiresAt: Date.now() + BASE_BRANCH_REF_TTL_MS,
    });
  }
  return finalVal;
}

async function checkCherryPickMerged(repoRoot, baseRef, targetRef, { trackWorktreeGit = false } = {}) {
  const cherryRes = await runGitResult(['cherry', baseRef, targetRef], repoRoot, 8000, {
    trackWorktreeGit,
  });
  if (!cherryRes.ok) {
    return { ok: false, cherryMerged: false, error: cherryRes.error || '' };
  }
  const lines = cherryRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const cherryMerged = lines.length > 0 && lines.every((l) => l.startsWith('-'));
  return { ok: true, cherryMerged, error: '' };
}

function parsePorcelainV2Status(stdout) {
  let wtHeadSha = '';
  let branch = '';
  const dirtyLines = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim();
      wtHeadSha = oid === '(initial)' ? '' : oid.toLowerCase();
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      branch = head === '(detached)' ? 'HEAD' : head;
    } else if (line.startsWith('# ')) {
      continue;
    } else if (line.trim() && !INJECTED_RULE_UNTRACKED_RE.test(line)) {
      dirtyLines.push(line);
    }
  }
  return { wtHeadSha, branch, dirtyCount: dirtyLines.length };
}

async function inspectWorktreeGitImpl({
  worktreePath,
  preferredRef,
  defaultBranch,
  initialRepoCwd,
  force,
  maxAgeMs,
}) {
  try {
    let repoCwd = initialRepoCwd;
    if (!repoCwd) {
      const pure = resolveGitRepoRootPureFs(worktreePath);
      if (pure?.mainRepoRoot) {
        repoCwd = pure.mainRepoRoot;
      }
    }

    const [statusRes, commonRes] = await Promise.all([
      runGitResult(
        ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-uall'],
        worktreePath,
        5000,
        { trackWorktreeGit: true },
      ),
      repoCwd
        ? Promise.resolve(null)
        : runGitResult(['rev-parse', '--git-common-dir'], worktreePath, 5000, {
            trackWorktreeGit: true,
          }),
    ]);

    const { wtHeadSha, branch, dirtyCount } = statusRes.ok
      ? parsePorcelainV2Status(statusRes.stdout)
      : { wtHeadSha: '', branch: '', dirtyCount: 0 };

    if (!repoCwd && commonRes?.ok && commonRes.stdout.trim()) {
      const commonPath = resolve(worktreePath, commonRes.stdout.trim());
      if (basename(commonPath).toLowerCase() === '.git') {
        repoCwd = normalize(dirname(commonPath));
      }
    }
    const baseGitCwd = repoCwd || worktreePath;

    // Resolve lastCommit (LRU by wtHeadSha) and baseRef (pure FS + 15s cache, bypassed when maxAgeMs<=0 or force)
    const cachedCommit = wtHeadSha ? storeLruGet(lastCommitByShaCache, wtHeadSha) : undefined;
    const [lastCommit, baseInfo] = await Promise.all([
      !wtHeadSha
        ? Promise.resolve('')
        : cachedCommit !== undefined
          ? Promise.resolve(cachedCommit)
          : runGitResult(['log', '-1', '--pretty=format:%h %s', wtHeadSha], worktreePath, 5000, {
              trackWorktreeGit: true,
            }).then((logRes) => {
              const text = logRes.ok ? logRes.stdout.trim() : '';
              if (logRes.ok) {
                storeLruSet(lastCommitByShaCache, wtHeadSha, text, WORKTREE_GIT_LRU_MAX);
              }
              return text;
            }),
      resolveBaseBranchRef(baseGitCwd, {
        preferredRef,
        defaultBranch,
        excludeBranch: branch && branch !== 'HEAD' ? branch : '',
        force: force || maxAgeMs <= 0,
        trackWorktreeGit: true,
      }),
    ]);

    const countRef = baseInfo?.ref || '';
    const baseSha = baseInfo?.sha || '';

    let aheadCount = 0;
    let merged = true;
    let mergeMethod = '';

    if (countRef && wtHeadSha) {
      if (baseSha && baseSha === wtHeadSha) {
        aheadCount = 0;
        merged = true;
        mergeMethod = '';
      } else {
        const pairKey = baseSha ? `${normalizeKey(baseGitCwd)}|${baseSha}|${wtHeadSha}` : '';
        const cachedPair = pairKey ? storeLruGet(aheadMergedCache, pairKey) : undefined;
        if (cachedPair) {
          aheadCount = cachedPair.aheadCount;
          merged = cachedPair.merged;
          mergeMethod = cachedPair.mergeMethod;
        } else {
          const cntRes = await runGitResult(
            ['rev-list', '--count', `${countRef}..${wtHeadSha}`],
            baseGitCwd,
            5000,
            { trackWorktreeGit: true },
          );
          aheadCount = cntRes.ok ? Number(cntRes.stdout.trim()) || 0 : 0;
          let pairCacheable = cntRes.ok;
          if (aheadCount > 0) {
            const targetRef = branch && branch !== 'HEAD' ? `refs/heads/${branch}` : wtHeadSha;
            const cherryCheck = await checkCherryPickMerged(baseGitCwd, countRef, targetRef, {
              trackWorktreeGit: true,
            });
            if (cherryCheck.ok && cherryCheck.cherryMerged) {
              merged = true;
              mergeMethod = 'cherry-pick';
            } else {
              merged = false;
              if (!cherryCheck.ok) pairCacheable = false;
            }
          } else {
            merged = true;
          }
          if (pairKey && pairCacheable) {
            storeLruSet(
              aheadMergedCache,
              pairKey,
              { aheadCount, merged, mergeMethod },
              WORKTREE_GIT_LRU_MAX,
            );
          }
        }
      }
    } else if (!countRef) {
      merged = false;
    }

    return {
      repoCwd: baseGitCwd,
      result: {
        exists: true,
        branch,
        dirtyCount,
        aheadCount,
        merged,
        mergeMethod,
        lastCommit,
        baseRef: countRef || '',
      },
    };
  } catch {
    return {
      repoCwd: initialRepoCwd || '',
      result: {
        exists: false,
        branch: '',
        dirtyCount: 0,
        aheadCount: 0,
        merged: false,
        mergeMethod: '',
        lastCommit: '',
        baseRef: '',
      },
    };
  }
}

export async function inspectWorktreeGit(worktreePath, baseRefOrOpts = '', extraOpts = {}) {
  if (!worktreePath || !existsSync(worktreePath)) return null;
  const opts =
    baseRefOrOpts && typeof baseRefOrOpts === 'object'
      ? { ...baseRefOrOpts, ...extraOpts }
      : { baseRef: baseRefOrOpts || '', ...extraOpts };
  const preferredRef = String(opts.baseRef || '').trim();
  const defaultBranch = String(opts.defaultBranch || '').trim();
  const passedRepoRoot = String(opts.repoRoot || '').trim();
  const initialRepoCwd = passedRepoRoot && existsSync(passedRepoRoot) ? passedRepoRoot : '';
  const maxAgeMs = Math.max(0, Number(opts.maxAgeMs) || 0);
  const force = Boolean(opts.force);

  const normWtPath = normalizeKey(worktreePath);
  const normPassedRepo = initialRepoCwd ? normalizeKey(initialRepoCwd) : '';
  const cacheKey = `${normWtPath}\x00${preferredRef}\x00${defaultBranch}\x00${normPassedRepo}`;

  if (force) {
    worktreeGitInvEpoch.set(normWtPath, (worktreeGitInvEpoch.get(normWtPath) || 0) + 1);
  } else if (maxAgeMs > 0) {
    const cached = storeLruGet(worktreeGitCache, cacheKey);
    if (cached && Date.now() - cached.checkedAt < maxAgeMs) {
      worktreeGitCacheHitCount += 1;
      return { ...cached.value };
    }
  }

  const curGlobalEpoch = worktreeGitGlobalInvEpoch;
  const curPathEpoch = worktreeGitInvEpoch.get(normWtPath) || 0;

  if (!force) {
    const inFlight = worktreeGitInFlight.get(cacheKey);
    if (
      inFlight &&
      inFlight.globalEpoch === curGlobalEpoch &&
      inFlight.pathEpoch === curPathEpoch
    ) {
      return inFlight.promise.then((out) => (out ? { ...out } : out));
    }
  }

  let flightEntry = null;
  const promise = inspectWorktreeGitImpl({
    worktreePath,
    preferredRef,
    defaultBranch,
    initialRepoCwd,
    force,
    maxAgeMs,
  })
    .then(({ repoCwd, result }) => {
      if (
        result?.exists &&
        worktreeGitGlobalInvEpoch === curGlobalEpoch &&
        (worktreeGitInvEpoch.get(normWtPath) || 0) === curPathEpoch
      ) {
        storeLruSet(
          worktreeGitCache,
          cacheKey,
          { checkedAt: Date.now(), repoCwd, value: { ...result } },
          WORKTREE_GIT_CACHE_MAX,
        );
      }
      return result;
    })
    .finally(() => {
      if (worktreeGitInFlight.get(cacheKey) === flightEntry) {
        worktreeGitInFlight.delete(cacheKey);
      }
    });

  flightEntry = { promise, globalEpoch: curGlobalEpoch, pathEpoch: curPathEpoch };
  if (!force) {
    worktreeGitInFlight.set(cacheKey, flightEntry);
  }
  return promise.then((out) => (out ? { ...out } : out));
}

function hasActiveSyncClaimForThread(threadId) {
  const tid = String(threadId || '').trim();
  if (!tid) return false;
  try {
    return hasActiveSyncClaimInDb(openStoreDb(), tid, {
      pidGraceMs: CLAIM_DEAD_PID_MIN_AGE_MS,
      isPidAliveFn: isProcessAlive,
    });
  } catch {
    return false;
  }
}

function isHistoricalIdleThreadForBaseline(t, nowMs = Date.now()) {
  if (!t || t.archived) return false;
  if (t.runState === 'RUN_STATE_RUNNING' || Boolean(t.hasPendingBgTask)) return false;
  if (hasActiveSyncClaimForThread(t.threadId)) return false;
  const completedMs = Date.parse(t.lastCompletedAt || t.updatedAt || t.createdAt || '');
  if (!Number.isFinite(completedMs)) return false;
  // Preserve recently completed threads (within grace window, e.g. 8s poll window or Stop-hook retry)
  return nowMs - completedMs >= STALE_IDLE_REBIND_GRACE_MS;
}

function snapshotThreadCompletionsForScope(reg, scopeKey, { prevCoordId = '', nowMs = Date.now() } = {}) {
  const map = new Map();
  if (!scopeKey || !reg?.threads) return map;
  for (const t of Object.values(reg.threads)) {
    if (!t || t.archived) continue;
    const inScope =
      isSameScopeKey(t.workspaceKey, scopeKey) ||
      (!t.workspaceKey && prevCoordId && t.coordinatorId === prevCoordId);
    if (!inScope) continue;
    if (!isHistoricalIdleThreadForBaseline(t, nowMs)) continue;
    try {
      const eng = getThreadEngineType(t);
      const comp =
        eng === 'codex'
          ? getDefaultCodexAdapter().extractCompletion(t)
          : eng === 'claude'
            ? getDefaultClaudeAdapter().extractCompletion(t)
            : extractThreadCompletion(t.conversationId);
      map.set(t.threadId, comp);
    } catch {
      // Non-fatal if transcript is absent or unreadable
    }
  }
  return map;
}

export function isValidConversationIdFormat(rawId) {
  const cid = String(rawId || '').trim();
  return Boolean(cid && cid.length <= 200 && !/[\r\n\t\s]/.test(cid));
}

export function assertValidConversationIdFormat(rawId, label = 'conversationId') {
  const cid = String(rawId || '').trim();
  if (!cid) {
    throw new Error(`\`${label}\` is required.`);
  }
  if (!isValidConversationIdFormat(cid)) {
    throw new Error(`Invalid \`${label}\` format.`);
  }
  return cid;
}

async function validateRebindTargetWithLs({
  targetConvId,
  expectedProjectId = '',
}) {
  const ep = resolveLsEndpoint();
  if (!ep) {
    return { checked: false, meta: { projectId: '', environmentId: '', title: '' } };
  }
  try {
    const res = await getConversation(targetConvId);
    const conv = res?.conversation || res;
    if (!conv || typeof conv !== 'object' || !conv.id) {
      throw new Error(`Target conversation "${targetConvId}" was not found.`);
    }
    if (conv?.annotations?.archived === true) {
      throw new Error(
        `Cannot bind archived conversation "${targetConvId}" as the Project Coordinator.`,
      );
    }
    const tags = Array.isArray(conv?.annotations?.tags) ? conv.annotations.tags : [];
    if (tags.includes('project-thread')) {
      throw new Error(
        `Cannot bind Worker Thread conversation "${targetConvId}" as the Project Coordinator.`,
      );
    }
    const rawProjId =
      conv?.metadata?.projectId || conv?.metadata?.project_id || conv?.projectId || '';
    const targetProjId =
      rawProjId && rawProjId !== 'outside-of-project' ? String(rawProjId).trim() : '';
    const cleanExpectedProj =
      expectedProjectId && expectedProjectId !== 'outside-of-project'
        ? String(expectedProjectId).trim()
        : '';
    if (cleanExpectedProj && targetProjId && targetProjId !== cleanExpectedProj) {
      throw new Error(
        `Target conversation "${targetConvId}" belongs to a different project (${targetProjId}), expected "${cleanExpectedProj}".`,
      );
    }
    const rawEnvId =
      conv?.metadata?.environmentId || conv?.metadata?.environment_id || conv?.environmentId || '';
    const title = String(
      conv?.annotations?.title || conv?.title || conv?.state?.summary || '',
    ).trim();
    return {
      checked: true,
      meta: {
        projectId: targetProjId,
        environmentId: rawEnvId ? String(rawEnvId).trim() : '',
        title,
      },
    };
  } catch (err) {
    const msg = String(err?.message || '');
    const isDeterministicValidation =
      /Cannot bind|belongs to a different project|was not found|HTTP 40[0134]|not.?found|invalid.?argument|does not exist/i.test(
        msg,
      );
    if (isDeterministicValidation) {
      if (/Cannot bind|belongs to a different project|was not found/i.test(msg)) {
        throw err;
      }
      throw new Error(`Target conversation "${targetConvId}" does not exist or is inaccessible (${msg}).`);
    }
    // Transient network / LS offline / 5xx -> fall back to cached metadata without blocking offline workflows
    const fallbackMeta = await getConversationMetaCached(targetConvId);
    return { checked: false, meta: fallbackMeta };
  }
}

function assertEligibleCoordinatorConversation(reg, targetConvId, targetScopeKey = '') {
  const cid = String(targetConvId || '').trim();
  if (!cid) return;
  const workerMatch = Object.values(reg?.threads || {}).find(
    (t) => t && t.conversationId === cid,
  );
  if (workerMatch) {
    throw new Error(
      `Cannot bind Worker Thread "${workerMatch.threadId}" (${cid}) as the Project Coordinator.`,
    );
  }
  const otherCoord = Object.values(reg?.coordinators || {}).find(
    (c) =>
      c &&
      c.conversationId === cid &&
      (!targetScopeKey || !isSameScopeKey(c.key, targetScopeKey)),
  );
  if (otherCoord) {
    throw new Error(
      `Conversation "${cid}" is already bound as the Coordinator for another project (${otherCoord.key}).`,
    );
  }
}

function applyCoordinatorRebindInRegistry(
  freshReg,
  {
    scopeKey,
    targetCoordId = '',
    projectId = '',
    projectName = '',
    environmentId = '',
    workspacePath = '',
    repoRoot = '',
    defaultBranch = '',
    groupId = '',
    title = '',
    memoryPath = '',
    now = new Date().toISOString(),
    migrateActiveThreads = true,
    allowReactivateRetired = true,
    initialDirectiveVersion = undefined,
    precomputedCompletions = new Map(),
    fallbackExisting = null,
  },
) {
  const freshExisting = freshReg.coordinators[scopeKey] || fallbackExisting || null;
  const prevCoordId = String(freshExisting?.conversationId || '').trim();
  const nextCoordId = String(targetCoordId || prevCoordId || '').trim();
  const nowMs = Date.parse(now) || Date.now();

  if (nextCoordId) {
    assertEligibleCoordinatorConversation(freshReg, nextCoordId, scopeKey);
    if (!allowReactivateRetired) {
      const retiredOwner = findRetiredCoordinatorOwner(freshReg, nextCoordId);
      if (retiredOwner) {
        throw new Error(
          `Coordinator session "${nextCoordId}" has been retired for scope "${retiredOwner.key}". Active Coordinator is now "${retiredOwner.conversationId}" (conversation://${retiredOwner.conversationId}). Use Switch Coordinator to explicitly rebind.`,
        );
      }
    }
  }

  const isSameConv = Boolean(freshExisting && (!nextCoordId || nextCoordId === prevCoordId));
  const switchedConv = Boolean(nextCoordId && prevCoordId && nextCoordId !== prevCoordId);

  const prevRebindSeq = Number(freshExisting?.rebindSeq) || 0;
  const nextRebindSeq = switchedConv || (!freshExisting && nextCoordId)
    ? prevRebindSeq + 1
    : prevRebindSeq;

  const retiredBase = Array.isArray(freshExisting?.retiredCoordinatorIds)
    ? freshExisting.retiredCoordinatorIds
    : [];
  const nextRetiredIds = normalizeRetiredCoordinatorIds(
    switchedConv ? [...retiredBase, prevCoordId] : retiredBase,
    nextCoordId,
  );

  const nextRetiredNotified =
    freshExisting?.retiredNotified &&
    typeof freshExisting.retiredNotified === 'object' &&
    !Array.isArray(freshExisting.retiredNotified)
      ? { ...freshExisting.retiredNotified }
      : {};
  if (nextCoordId) delete nextRetiredNotified[nextCoordId];
  if (switchedConv && prevCoordId) delete nextRetiredNotified[prevCoordId];

  // Ensure nextCoordId and newly retired prevCoordId are not duplicated in other scopes' retired lists
  for (const [otherKey, otherCoord] of Object.entries(freshReg.coordinators || {})) {
    if (!otherCoord || isSameScopeKey(otherKey, scopeKey)) continue;
    if (Array.isArray(otherCoord.retiredCoordinatorIds)) {
      const filtered = otherCoord.retiredCoordinatorIds.filter(
        (id) => id !== nextCoordId && (!switchedConv || id !== prevCoordId),
      );
      if (filtered.length !== otherCoord.retiredCoordinatorIds.length) {
        if (filtered.length) otherCoord.retiredCoordinatorIds = filtered;
        else delete otherCoord.retiredCoordinatorIds;
      }
    }
  }

  const nextCoord = {
    ...(isSameConv && freshExisting?.directiveVersion
      ? { directiveVersion: freshExisting.directiveVersion }
      : Number.isInteger(initialDirectiveVersion)
        ? { directiveVersion: initialDirectiveVersion }
        : {}),
    ...(isSameConv && freshExisting?.lastStepCount
      ? { lastStepCount: freshExisting.lastStepCount }
      : {}),
    ...(isSameConv &&
    Number.isInteger(freshExisting?.lastCheckpointStep) &&
    freshExisting.lastCheckpointStep >= 0
      ? { lastCheckpointStep: freshExisting.lastCheckpointStep }
      : {}),
    ...(isSameConv &&
    Number.isInteger(freshExisting?.lastContextSummaryStep) &&
    freshExisting.lastContextSummaryStep >= 0
      ? { lastContextSummaryStep: freshExisting.lastContextSummaryStep }
      : {}),
    ...(isSameConv &&
    freshExisting?.transcriptProbeState &&
    typeof freshExisting.transcriptProbeState === 'object'
      ? { transcriptProbeState: freshExisting.transcriptProbeState }
      : {}),
    key: scopeKey,
    conversationId: nextCoordId,
    projectId: projectId || freshExisting?.projectId || '',
    projectName: projectName || freshExisting?.projectName || '',
    environmentId: environmentId || freshExisting?.environmentId || '',
    workspacePath: workspacePath || freshExisting?.workspacePath || '',
    repoRoot: repoRoot || freshExisting?.repoRoot || '',
    defaultBranch: defaultBranch || freshExisting?.defaultBranch || 'HEAD',
    groupId: freshExisting?.groupId || groupId || `proj-grp-${randomUUID().slice(0, 8)}`,
    title: title || freshExisting?.title || '[Coordinator] Project Hub',
    memoryPath: memoryPath || freshExisting?.memoryPath || '',
    ...(nextRetiredIds.length ? { retiredCoordinatorIds: nextRetiredIds } : {}),
    ...(Object.keys(nextRetiredNotified).length ? { retiredNotified: nextRetiredNotified } : {}),
    ...(nextRebindSeq > 0 ? { rebindSeq: nextRebindSeq } : {}),
    ...(switchedConv
      ? { reboundAt: now }
      : freshExisting?.reboundAt
        ? { reboundAt: freshExisting.reboundAt }
        : {}),
    createdAt: freshExisting?.createdAt || now,
    updatedAt: now,
  };
  freshReg.coordinators[scopeKey] = nextCoord;

  const migratedThreadIds = [];
  const suppressedAvalancheThreadIds = [];
  const migratedWorktreeThreads = [];

  if (migrateActiveThreads && nextCoordId) {
    for (const t of Object.values(freshReg.threads || {})) {
      if (!t || t.archived) continue;
      const inScope =
        isSameScopeKey(t.workspaceKey, scopeKey) ||
        (!t.workspaceKey && prevCoordId && t.coordinatorId === prevCoordId);
      if (!inScope) continue;
      if (t.coordinatorId === nextCoordId) continue;

      const preComp = precomputedCompletions.get(t.threadId) || null;
      const isActivelyWorking =
        t.runState === 'RUN_STATE_RUNNING' ||
        Boolean(t.hasPendingBgTask) ||
        Boolean(preComp?.waitingOnBackgroundTask);
      const isStaleHistoricalIdle =
        !isActivelyWorking && isHistoricalIdleThreadForBaseline(t, nowMs);

      t.coordinatorId = nextCoordId;
      t.coordinatorRebindSeq = Math.max(nextRebindSeq, (Number(t.coordinatorRebindSeq) || 0) + 1);
      t.coordinatorReboundAt = now;
      t.updatedAt = now;
      migratedThreadIds.push(t.threadId);
      if (t.worktreePath) {
        migratedWorktreeThreads.push({ ...t });
      }

      // Independent baseline anti-avalanche (P0-1 invariant):
      // NEVER mutate `lastSyncedStepIndex`, `notifiedCoordinatorAt`, or `pushedToCoordinatorAt` here.
      // Only record independent `reboundBaseline*` fields for genuinely stale historical IDLE threads
      // (older than grace window and with no active sync claim), so recent/pending deliveries are never dropped.
      if (isStaleHistoricalIdle) {
        seenRunningThreadIds.delete(t.threadId);
        t.reboundBaselineAt = now;
        if (preComp && Number.isInteger(preComp.stepIndex) && preComp.stepIndex >= 0) {
          t.reboundBaselineStepIndex = Math.max(
            Number.isInteger(t.reboundBaselineStepIndex) ? t.reboundBaselineStepIndex : -1,
            preComp.stepIndex,
          );
        }
        suppressedAvalancheThreadIds.push(t.threadId);
      }
    }

    // Keep pending explicit decisions in the same project aligned to the new Coordinator
    for (const d of Object.values(freshReg.decisions || {})) {
      if (!d || d.status !== 'pending' || !isSameScopeKey(d.workspaceKey, scopeKey)) continue;
      if (d.coordinatorId !== nextCoordId) {
        d.coordinatorId = nextCoordId;
        d.updatedAt = now;
      }
    }

    // Keep non-archived tasks in the same project aligned to the new Coordinator
    for (const task of Object.values(freshReg.tasks || {})) {
      if (!task || task.status === 'archived' || !isSameScopeKey(task.workspaceKey, scopeKey)) continue;
      if (task.coordinatorId !== nextCoordId) {
        task.coordinatorId = nextCoordId;
        task.updatedAt = nextIsoAfter(task.updatedAt, now);
      }
    }

    // Keep per-project watchdog state aligned to the new active Coordinator
    const normWdScope = normalizeScopeKeyForMatch(scopeKey);
    const wdScope =
      (normWdScope && freshReg.watchdogState?.[normWdScope]) ||
      freshReg.watchdogState?.[scopeKey] ||
      null;
    if (wdScope && typeof wdScope === 'object') {
      wdScope.coordinatorId = nextCoordId;
      wdScope.updatedAt = now;
      for (const entry of Object.values(wdScope.threads || {})) {
        if (entry?.pendingDeliveryPayload && typeof entry.pendingDeliveryPayload === 'object') {
          entry.pendingDeliveryPayload.coordinatorId = nextCoordId;
        }
      }
    }
  }

  return {
    coordRecord: nextCoord,
    previousCoordinatorId: prevCoordId,
    previousCoordinatorTitle: String(freshExisting?.title || '').trim(),
    isSameConv,
    switchedConv,
    migratedThreadIds,
    suppressedAvalancheThreadIds,
    migratedWorktreeThreads,
  };
}

async function syncCoordinatorConversationAnnotations({
  newCoordId = '',
  coordTitle = '',
  groupId = '',
  previousCoordinatorId = '',
  previousCoordinatorTitle = '',
  projectLabel = '',
}) {
  if (newCoordId) {
    try {
      await updateConversation(newCoordId, {
        title: coordTitle,
        pinned: true,
        tags: ['project-coordinator', `group:${groupId}`],
        conversationGroupId: groupId,
      });
    } catch {
      // Non-fatal if conversation metadata update is unavailable
    }
  }
  if (previousCoordinatorId && previousCoordinatorId !== newCoordId) {
    const baseName =
      stripCoordinatorTitlePrefix(previousCoordinatorTitle) ||
      stripCoordinatorTitlePrefix(projectLabel) ||
      'Project Hub';
    const retiredTitle = `[Retired Coordinator] ${baseName}`;
    try {
      await updateConversation(previousCoordinatorId, {
        title: retiredTitle,
        pinned: false,
        tags: ['project-coordinator-retired', `group:${groupId}`],
        conversationGroupId: groupId,
      });
    } catch {
      // Non-fatal if demoting old conversation metadata is unavailable
    }
  }
}

export async function initCoordinator({
  workspacePath = '',
  conversationId = '',
  coordinatorId = '',
  projectId = '',
  title = '',
  injectMergeConventions = true,
} = {}) {
  const reg = loadRegistry();
  let resolvedConvId = String(conversationId || coordinatorId || '').trim();
  if (!resolvedConvId) {
    try {
      const listed = await listConversations({});
      const convs = Array.isArray(listed?.conversations) ? listed.conversations : [];
      const knownWorkerIds = new Set(
        Object.values(reg.threads || {})
          .map((t) => t?.conversationId)
          .filter(Boolean),
      );
      const running = convs.filter(
        (c) =>
          c?.id &&
          !knownWorkerIds.has(c.id) &&
          c?.state?.runState === 'RUN_STATE_RUNNING',
      );
      if (running.length === 1) {
        resolvedConvId = String(running[0].id).trim();
      }
    } catch {
      // Non-fatal if ListConversations is unavailable
    }
  }
  if (resolvedConvId) {
    assertValidConversationIdFormat(resolvedConvId, 'conversationId');
    const workerMatch = Object.values(reg.threads || {}).find(
      (t) => t && t.conversationId === resolvedConvId,
    );
    if (workerMatch) {
      throw new Error(
        `Cannot bind Worker Thread "${workerMatch.threadId}" (${resolvedConvId}) as the Project Coordinator.`,
      );
    }
  }

  const scope = await resolveProjectScope({
    workspacePath,
    conversationId: resolvedConvId,
    projectId,
    reg,
  });
  if (!scope.scopeKey) {
    throw new Error('Provide workspacePath or conversationId to initialize a Project Coordinator.');
  }

  const key = scope.scopeKey;
  if (resolvedConvId) {
    assertEligibleCoordinatorConversation(reg, resolvedConvId, key);
    const retiredOwner = findRetiredCoordinatorOwner(reg, resolvedConvId);
    if (retiredOwner) {
      throw new Error(
        `Coordinator session "${resolvedConvId}" has been retired for scope "${retiredOwner.key}". Active Coordinator is now "${retiredOwner.conversationId}" (conversation://${retiredOwner.conversationId}). Use Switch Coordinator to explicitly rebind.`,
      );
    }
  }
  const existing = reg.coordinators[key];
  const groupId = existing?.groupId || `proj-grp-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  const repoRoot = scope.info.mainRepoRoot || scope.info.repoRoot || '';
  const rawLabel = scope.label || (scope.baseDir ? basename(scope.baseDir) : 'Project Hub');
  const projectLabel =
    String(rawLabel).replace(/^(?:\[Coordinator\]\s*)+/i, '').trim() || 'Project Hub';
  const cleanCustomTitle = String(title || '').replace(/^(?:\[Coordinator\]\s*)+/i, '').trim();
  const coordTitle = cleanCustomTitle
    ? `[Coordinator] ${cleanCustomTitle}`
    : `[Coordinator] ${projectLabel}`;

  const memoryPath = ensureProjectMemoryFile(scope.baseDir, projectLabel, key, {
    injectMergeConventions: injectMergeConventions !== false,
  });
  if (memoryPath) {
    const broadcastRepoRoot = repoRoot || scope.baseDir;
    for (const t of Object.values(reg.threads || {})) {
      if (!t.archived && t.workspaceKey === key && t.worktreePath) {
        syncRulesIntoWorktree({
          repoRoot: broadcastRepoRoot,
          scopeKey: key,
          worktreePath: t.worktreePath,
          thread: t,
        });
      }
    }
  }

  const resolvedProjId =
    scope.projectId ||
    (existing?.projectId && existing.projectId !== 'outside-of-project' ? existing.projectId : '') ||
    '';
  const resolvedProjName = resolvedProjId
    ? resolvedProjId === scope.projectId
      ? scope.projectName || ''
      : await resolveProjectName(resolvedProjId)
    : '';
  const resolvedEnvId = scope.environmentId || existing?.environmentId || '';
  const willSwitchOrBind = Boolean(
    resolvedConvId && (!existing || existing.conversationId !== resolvedConvId),
  );
  const precomputedCompletions = willSwitchOrBind
    ? snapshotThreadCompletionsForScope(reg, key, {
        prevCoordId: existing?.conversationId || '',
      })
    : new Map();

  const rebindOut = mutateRegistry((freshReg) =>
    applyCoordinatorRebindInRegistry(freshReg, {
      scopeKey: key,
      targetCoordId: resolvedConvId,
      projectId: resolvedProjId,
      projectName: resolvedProjName,
      environmentId: resolvedEnvId,
      workspacePath: scope.info.workspacePath || scope.baseDir || existing?.workspacePath || '',
      repoRoot: repoRoot || existing?.repoRoot || '',
      defaultBranch: scope.info.currentBranch || existing?.defaultBranch || 'HEAD',
      groupId,
      title: coordTitle,
      memoryPath,
      now,
      migrateActiveThreads: true,
      allowReactivateRetired: false,
      precomputedCompletions,
      fallbackExisting: existing,
    }),
  );

  // Update conversation titles/pins ONLY AFTER atomic lock validation and persistence succeed
  await syncCoordinatorConversationAnnotations({
    newCoordId: resolvedConvId,
    coordTitle,
    groupId: rebindOut.coordRecord.groupId || groupId,
    previousCoordinatorId: rebindOut.switchedConv ? rebindOut.previousCoordinatorId : '',
    previousCoordinatorTitle: rebindOut.previousCoordinatorTitle,
    projectLabel,
  });

  if (rebindOut.migratedWorktreeThreads.length > 0) {
    const broadcastRepoRoot = rebindOut.coordRecord.repoRoot || scope.baseDir || '';
    for (const t of rebindOut.migratedWorktreeThreads) {
      try {
        syncRulesIntoWorktree({
          repoRoot: broadcastRepoRoot,
          scopeKey: key,
          worktreePath: t.worktreePath,
          thread: t,
        });
      } catch {
        // Non-fatal if worktree directory is temporarily inaccessible
      }
    }
  }

  return rebindOut.coordRecord;
}

export async function rebindCoordinator({
  workspacePath = '',
  workspaceKey = '',
  projectId = '',
  coordinatorId = '',
  conversationId = '',
  newCoordinatorId = '',
  title = '',
  migrateActiveThreads = true,
  initialDirectiveVersion = undefined,
} = {}) {
  const reg = loadRegistry();
  const targetNewCoordId = assertValidConversationIdFormat(
    newCoordinatorId,
    'newCoordinatorId',
  );

  const explicitOldCoordId = String(coordinatorId || '').trim();
  const explicitScopeKey = String(workspaceKey || '').trim();
  const cleanProjId =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';

  // Fail fast if targetNewCoordId is a registered Worker Thread
  const workerMatch = Object.values(reg.threads || {}).find(
    (t) => t && t.conversationId === targetNewCoordId,
  );
  if (workerMatch) {
    throw new Error(
      `Cannot bind Worker Thread "${workerMatch.threadId}" (${targetNewCoordId}) as the Project Coordinator.`,
    );
  }

  // Resolve the current project scope stably (preserving workspace-less `conv:` keys)
  let existing = null;
  let key = '';
  let scope = null;

  if (explicitScopeKey) {
    const normExplicit = normalizeScopeKeyForMatch(explicitScopeKey);
    existing = lookupCoordinatorForScope(reg, {
      scopeKey: normExplicit,
      workspacePath,
      projectId: cleanProjId,
      conversationId: explicitOldCoordId,
    });
    key = existing?.key || normExplicit;
  }

  if (!key && explicitOldCoordId && !workspacePath) {
    const byOldCoord = Object.values(reg.coordinators || {}).find(
      (c) => c && c.conversationId === explicitOldCoordId,
    );
    if (byOldCoord?.key) {
      existing = byOldCoord;
      key = byOldCoord.key;
    }
  }

  if (!key) {
    scope = await resolveProjectScope({
      workspacePath,
      projectId: cleanProjId,
      coordinatorId: explicitOldCoordId,
      conversationId: explicitOldCoordId || targetNewCoordId,
      reg,
    });
    key = scope.scopeKey || '';
    if (key) {
      existing = reg.coordinators[key] || lookupCoordinatorForScope(reg, {
        scopeKey: key,
        workspacePath,
        projectId: cleanProjId || scope.projectId,
        conversationId: explicitOldCoordId,
      });
      if (existing?.key) key = existing.key;
    }
  }

  if (!key) {
    throw new Error('Unable to resolve project scope; provide workspacePath, workspaceKey, projectId, or coordinatorId.');
  }

  const activeCoordIdBefore = String(existing?.conversationId || '').trim();
  if (explicitOldCoordId && (!activeCoordIdBefore || activeCoordIdBefore !== explicitOldCoordId)) {
    throw new Error(
      `Coordinator for scope "${key}" has changed (expected "${explicitOldCoordId}", active "${activeCoordIdBefore || 'none'}"). Refresh and retry.`,
    );
  }

  assertEligibleCoordinatorConversation(reg, targetNewCoordId, key);

  if (!scope) {
    const rawWs = workspacePath || existing?.repoRoot || existing?.workspacePath || '';
    scope = await resolveProjectScope({
      workspacePath: rawWs,
      projectId: cleanProjId || existing?.projectId || '',
      coordinatorId: existing?.conversationId || explicitOldCoordId,
      conversationId: existing?.conversationId || explicitOldCoordId || targetNewCoordId,
      reg,
    });
  }

  const expectedProjectId =
    cleanProjId ||
    (existing?.projectId && existing.projectId !== 'outside-of-project' ? existing.projectId : '') ||
    (scope?.projectId && scope.projectId !== 'outside-of-project' ? scope.projectId : '') ||
    '';
  const targetValidation = await validateRebindTargetWithLs({
    targetConvId: targetNewCoordId,
    expectedProjectId,
  });
  const newMeta = targetValidation.meta;

  const now = new Date().toISOString();
  const baseDir = scope?.baseDir || existing?.repoRoot || existing?.workspacePath || '';
  const repoRoot =
    scope?.info?.mainRepoRoot || scope?.info?.repoRoot || existing?.repoRoot || '';
  const groupId = existing?.groupId || `proj-grp-${randomUUID().slice(0, 8)}`;

  const resolvedProjId =
    expectedProjectId ||
    (newMeta.projectId && newMeta.projectId !== 'outside-of-project' ? newMeta.projectId : '') ||
    '';
  const resolvedProjName = resolvedProjId
    ? resolvedProjId === scope?.projectId && scope?.projectName
      ? scope.projectName
      : await resolveProjectName(resolvedProjId)
    : existing?.projectName || '';
  const resolvedEnvId =
    newMeta.environmentId || existing?.environmentId || scope?.environmentId || '';

  const rawLabel =
    resolvedProjName ||
    (existing?.title ? stripCoordinatorTitlePrefix(existing.title) : '') ||
    scope?.label ||
    (baseDir ? basename(baseDir) : 'Project Hub');
  const projectLabel = stripCoordinatorTitlePrefix(rawLabel) || 'Project Hub';
  const cleanCustomTitle = stripCoordinatorTitlePrefix(title);
  const coordTitle = cleanCustomTitle
    ? `[Coordinator] ${cleanCustomTitle}`
    : existing?.title || `[Coordinator] ${projectLabel}`;

  const existingMemCandidate = existing?.memoryPath
    ? remapLegacyStatePath(existing.memoryPath, getAppDataDir(), { requireExists: true }) || existing.memoryPath
    : '';
  const memoryPath =
    existingMemCandidate && existsSync(existingMemCandidate)
      ? existingMemCandidate
      : ensureProjectMemoryFile(baseDir, projectLabel, key);

  const precomputedCompletions =
    migrateActiveThreads !== false
      ? snapshotThreadCompletionsForScope(reg, key, {
          prevCoordId: existing?.conversationId || explicitOldCoordId || '',
        })
      : new Map();

  const rebindOut = mutateRegistry((freshReg) => {
    const freshExisting =
      freshReg.coordinators?.[key] ||
      Object.values(freshReg.coordinators || {}).find((c) => c && isSameScopeKey(c.key, key)) ||
      null;
    const freshActiveCoordId = String(freshExisting?.conversationId || '').trim();
    if (explicitOldCoordId && (!freshActiveCoordId || freshActiveCoordId !== explicitOldCoordId)) {
      throw new Error(
        `Coordinator for scope "${key}" has changed concurrently (expected "${explicitOldCoordId}", active "${freshActiveCoordId || 'none'}"). Refresh and retry.`,
      );
    }
    return applyCoordinatorRebindInRegistry(freshReg, {
      scopeKey: freshExisting?.key || key,
      targetCoordId: targetNewCoordId,
      projectId: resolvedProjId,
      projectName: resolvedProjName,
      environmentId: resolvedEnvId,
      workspacePath: scope?.info?.workspacePath || baseDir || existing?.workspacePath || '',
      repoRoot: repoRoot || existing?.repoRoot || '',
      defaultBranch: scope?.info?.currentBranch || existing?.defaultBranch || 'HEAD',
      groupId,
      title: coordTitle,
      memoryPath,
      now,
      migrateActiveThreads: migrateActiveThreads !== false,
      allowReactivateRetired: true,
      initialDirectiveVersion,
      precomputedCompletions,
      fallbackExisting: existing,
    });
  });

  // Promote new Coordinator & demote retired Coordinator ONLY AFTER atomic persistence succeeds
  await syncCoordinatorConversationAnnotations({
    newCoordId: targetNewCoordId,
    coordTitle,
    groupId: rebindOut.coordRecord.groupId || groupId,
    previousCoordinatorId: rebindOut.switchedConv ? rebindOut.previousCoordinatorId : '',
    previousCoordinatorTitle: rebindOut.previousCoordinatorTitle,
    projectLabel,
  });

  if (rebindOut.migratedWorktreeThreads.length > 0) {
    const broadcastRepoRoot = rebindOut.coordRecord.repoRoot || baseDir || '';
    for (const t of rebindOut.migratedWorktreeThreads) {
      try {
        syncRulesIntoWorktree({
          repoRoot: broadcastRepoRoot,
          scopeKey: key,
          worktreePath: t.worktreePath,
          thread: t,
        });
      } catch {
        // Non-fatal if worktree directory is temporarily inaccessible
      }
    }
  }

  return {
    ok: true,
    action: 'rebind_coordinator',
    unchanged: rebindOut.isSameConv && rebindOut.migratedThreadIds.length === 0,
    scopeKey: key,
    previousCoordinatorId: rebindOut.previousCoordinatorId,
    coordinatorId: rebindOut.coordRecord.conversationId,
    coordinator: rebindOut.coordRecord,
    retiredCoordinatorIds: rebindOut.coordRecord.retiredCoordinatorIds || [],
    migratedThreadIds: rebindOut.migratedThreadIds,
    migratedCount: rebindOut.migratedThreadIds.length,
    suppressedAvalancheThreadIds: rebindOut.suppressedAvalancheThreadIds,
  };
}

export async function createAndRebindCoordinator({
  workspacePath = '',
  workspace = '',
  scopeKey = '',
  workspaceKey = '',
  projectId = '',
  coordinatorId = '',
  conversationId = '',
  title = '',
  migrateActiveThreads = true,
} = {}) {
  const rawInputs = parseAndValidateRawScopeInputs(
    { workspacePath, workspace, scopeKey, workspaceKey, projectId, coordinatorId, conversationId },
    'create and rebind coordinator',
  );
  const reg = loadRegistry({ bypassCache: true });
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
    rejectWorkerTarget: false,
    actionLabel: 'create and rebind coordinator',
  });

  const normScopeKey = normalizeScopeKeyForMatch(auth.scopeKey) || auth.scopeKey;
  const lockKey = `${getStateDir()}|${normScopeKey}`;
  const loc = resolveAppLocale();
  if (createAndRebindInFlight.has(lockKey)) {
    const err = new Error(
      loc === 'zh-CN'
        ? '正在创建并切换新总控会话，请勿重复点击。'
        : loc === 'zh-TW'
          ? '正在建立並切換新總控會話，請勿重複點擊。'
          : 'Creating and switching to a new Coordinator session is already in progress for this project.',
    );
    err.code = 'in_progress';
    throw err;
  }

  createAndRebindInFlight.add(lockKey);
  try {
    const existing = auth.coordRecord;
    let coordMeta = { projectId: '', environmentId: '', title: '', workspaceKeys: [] };
    if (auth.registeredCoordId) {
      coordMeta = await getConversationMetaCached(auth.registeredCoordId);
    }

    const resolvedProjId =
      rawInputs.rawProjId ||
      normalizeConvProjectId(existing?.projectId) ||
      normalizeConvProjectId(auth.scope?.projectId) ||
      normalizeConvProjectId(coordMeta.projectId) ||
      '';
    const resolvedEnvId = String(
      existing?.environmentId || auth.scope?.environmentId || coordMeta.environmentId || '',
    ).trim();

    const rawWsCandidate =
      auth.scope?.info?.workspacePath ||
      auth.scope?.baseDir ||
      existing?.repoRoot ||
      existing?.workspacePath ||
      rawInputs.rawWsPath ||
      '';
    const resolvedWorkspacePath = uriToPath(rawWsCandidate);

    const workspaceUris = [];
    if (resolvedWorkspacePath) {
      try {
        workspaceUris.push(pathToFileURL(resolve(resolvedWorkspacePath)).href);
      } catch {
        // Non-fatal if path cannot be converted to file:// URI
      }
    } else if (resolvedProjId) {
      try {
        const pMeta = await getProjectMetadata(resolvedProjId);
        if (Array.isArray(pMeta?.folderUris)) {
          for (const u of pMeta.folderUris) {
            const s = String(u || '').trim();
            if (s && !workspaceUris.includes(s)) workspaceUris.push(s);
          }
        }
      } catch {
        // Non-fatal if project metadata lookup fails
      }
    }

    const resolvedProjName = resolvedProjId
      ? resolvedProjId === auth.scope?.projectId && auth.scope?.projectName
        ? auth.scope.projectName
        : (existing?.projectName && existing?.projectId === resolvedProjId
            ? existing.projectName
            : '') || (await resolveProjectName(resolvedProjId))
      : existing?.projectName || '';

    const rawLabel =
      resolvedProjName ||
      (existing?.title ? stripCoordinatorTitlePrefix(existing.title) : '') ||
      auth.scope?.label ||
      (resolvedWorkspacePath ? basename(resolvedWorkspacePath) : 'Project Hub');
    const projectLabel = stripCoordinatorTitlePrefix(rawLabel) || 'Project Hub';
    const cleanCustomTitle = stripCoordinatorTitlePrefix(title);
    const coordTitle = cleanCustomTitle
      ? `[Coordinator] ${cleanCustomTitle}`
      : `[Coordinator] ${projectLabel}`;
    const groupId = existing?.groupId || `proj-grp-${randomUUID().slice(0, 8)}`;
    const tags = ['project-coordinator', `group:${groupId}`];

    // Fail-closed: if CreateConversation fails or returns no valid ID, old Coordinator remains untouched
    const createdConv = await createConversation({
      projectId: resolvedProjId,
      environmentId: resolvedEnvId,
      workspacePath: resolvedWorkspacePath,
      workspaceUris,
      conversationGroupId: groupId,
      title: coordTitle,
      tags,
      promptText: '',
    });
    const newCoordId = assertValidConversationIdFormat(
      createdConv?.id || '',
      'newCoordinatorId',
    );

    let rebindRes;
    try {
      rebindRes = await rebindCoordinator({
        workspacePath: resolvedWorkspacePath,
        workspaceKey: auth.scopeKey,
        projectId: resolvedProjId,
        coordinatorId: auth.registeredCoordId,
        newCoordinatorId: newCoordId,
        title: coordTitle,
        migrateActiveThreads: migrateActiveThreads !== false,
        initialDirectiveVersion: 0,
      });
    } catch (rebindErr) {
      try {
        await deleteConversation(newCoordId);
      } catch {
        await updateConversation(newCoordId, {
          archived: true,
          title: `[Orphaned Coordinator] ${projectLabel}`,
        }).catch(() => {});
      }
      throw new Error(
        `Created conversation "${newCoordId}" but failed to switch Coordinator: ${rebindErr?.message || rebindErr}`,
      );
    }

    return {
      ...rebindRes,
      ok: true,
      action: 'create_and_rebind_coordinator',
      coordinatorId: rebindRes.coordinatorId || newCoordId,
      title: rebindRes.coordinator?.title || coordTitle,
      migratedCount: Number(rebindRes.migratedCount) || 0,
    };
  } finally {
    createAndRebindInFlight.delete(lockKey);
  }
}

export async function listCoordinatorCandidates({
  workspacePath = '',
  workspaceKey = '',
  projectId = '',
  coordinatorId = '',
  conversationId = '',
} = {}) {
  const reg = loadRegistry();
  const cleanProjId =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';
  const explicitKey = String(workspaceKey || '').trim();
  let effectiveKey = explicitKey ? normalizeScopeKeyForMatch(explicitKey) : '';
  let scopeProjectId = cleanProjId;
  const rawHostConvId = String(conversationId || '').trim();
  const safeConvArg = isValidConversationIdFormat(rawHostConvId) ? rawHostConvId : '';
  let resolvedScope = null;

  if (!effectiveKey) {
    resolvedScope = await resolveProjectScope({
      workspacePath,
      projectId: cleanProjId,
      coordinatorId,
      conversationId: coordinatorId || safeConvArg,
      reg,
    });
    effectiveKey = resolvedScope.scopeKey || '';
    scopeProjectId = scopeProjectId || resolvedScope.projectId || '';
  }

  const coord = effectiveKey
    ? lookupCoordinatorForScope(reg, {
        scopeKey: effectiveKey,
        workspacePath,
        projectId: scopeProjectId,
        conversationId: coordinatorId,
      })
    : null;
  if (coord?.key) effectiveKey = coord.key;

  const currentCoordinatorId = String(coord?.conversationId || '').trim();
  const effectiveProjectId = String(
    cleanProjId ||
      scopeProjectId ||
      (coord?.projectId && coord.projectId !== 'outside-of-project' ? coord.projectId : '') ||
      '',
  ).trim();

  const scopeWorkspaceKeys = new Set();
  const addScopeWs = (raw) => {
    const p = uriToPath(raw);
    if (!p || !isFilesystemPathKey(p)) return;
    const norm = normalizeKey(p);
    if (norm && norm !== '__global__') scopeWorkspaceKeys.add(norm);
  };
  addScopeWs(workspacePath);
  if (effectiveKey && isFilesystemPathKey(effectiveKey)) addScopeWs(effectiveKey);
  addScopeWs(coord?.repoRoot);
  addScopeWs(coord?.workspacePath);
  addScopeWs(resolvedScope?.baseDir);
  addScopeWs(resolvedScope?.info?.workspacePath);
  addScopeWs(resolvedScope?.info?.repoRoot);
  addScopeWs(resolvedScope?.info?.mainRepoRoot);
  if (effectiveProjectId) {
    try {
      const pMeta = await getProjectMetadata(effectiveProjectId);
      if (Array.isArray(pMeta?.folderUris)) {
        for (const u of pMeta.folderUris) addScopeWs(u);
      }
    } catch {
      // Non-fatal
    }
  }

  const activeThreads = effectiveKey
    ? Object.values(reg.threads || {}).filter(
        (t) => t && !t.archived && isSameScopeKey(t.workspaceKey, effectiveKey),
      )
    : [];
  const knownWorkerIds = new Set(
    Object.values(reg.threads || {})
      .map((t) => t?.conversationId)
      .filter(Boolean),
  );
  const otherScopeCoordIds = new Set(
    Object.values(reg.coordinators || {})
      .filter((c) => c?.conversationId && (!effectiveKey || !isSameScopeKey(c.key, effectiveKey)))
      .map((c) => c.conversationId),
  );
  const retiredSet = new Set(
    Array.isArray(coord?.retiredCoordinatorIds) ? coord.retiredCoordinatorIds : [],
  );
  const hostConvId = isValidConversationIdFormat(rawHostConvId) ? rawHostConvId : '';
  const candidates = [];
  const seen = new Set();

  const tryPush = (item) => {
    const id = String(item?.id || '').trim();
    if (!isValidConversationIdFormat(id) || seen.has(id) || id === currentCoordinatorId) return;
    if (knownWorkerIds.has(id) || otherScopeCoordIds.has(id)) return;
    seen.add(id);
    candidates.push({
      id,
      title: String(item.title || '').trim(),
      runState: String(item.runState || '').trim(),
      updatedAt: String(item.updatedAt || '').trim(),
      isCurrentHost: Boolean(hostConvId && id === hostConvId),
      isRetired: retiredSet.has(id),
    });
  };

  if (
    hostConvId &&
    hostConvId !== currentCoordinatorId &&
    !knownWorkerIds.has(hostConvId) &&
    !otherScopeCoordIds.has(hostConvId)
  ) {
    const hostMeta = await getConversationMetaCached(hostConvId);
    const hostProjId = normalizeConvProjectId(hostMeta.projectId);
    const hostWsKeys = Array.isArray(hostMeta.workspaceKeys) ? hostMeta.workspaceKeys : [];
    const hostProjConflict = Boolean(
      hostProjId && (effectiveProjectId ? hostProjId !== effectiveProjectId : scopeWorkspaceKeys.size > 0 && !hostWsKeys.some((k) => scopeWorkspaceKeys.has(k))),
    );
    const hostWsConflict = Boolean(
      !hostProjId &&
        hostWsKeys.length > 0 &&
        scopeWorkspaceKeys.size > 0 &&
        !hostWsKeys.some((k) => scopeWorkspaceKeys.has(k)),
    );
    if (
      !hostMeta.archived &&
      !hostMeta.isTaggedWorker &&
      !hostMeta.notFound &&
      !hostProjConflict &&
      !hostWsConflict
    ) {
      tryPush({
        id: hostConvId,
        title: hostMeta.title || '',
        runState: '',
        updatedAt: '',
      });
    }
  }

  let convs = [];
  let usedFallbackUnfiltered = false;
  if (effectiveProjectId) {
    try {
      const listedByProj = await listConversations({ projectId: effectiveProjectId });
      const arr = Array.isArray(listedByProj?.conversations) ? listedByProj.conversations : [];
      if (arr.length > 0) {
        convs = arr;
      } else {
        usedFallbackUnfiltered = true;
      }
    } catch {
      usedFallbackUnfiltered = true;
    }
  }
  if (!effectiveProjectId || usedFallbackUnfiltered) {
    try {
      const listedAll = await listConversations({});
      convs = Array.isArray(listedAll?.conversations) ? listedAll.conversations : [];
    } catch {
      convs = [];
    }
  }

  for (const c of convs) {
    const cid = String(c?.id || '').trim();
    if (!isValidConversationIdFormat(cid) || c?.annotations?.archived) continue;
    const tags = Array.isArray(c?.annotations?.tags) ? c.annotations.tags : [];
    if (tags.includes('project-thread')) continue;

    const cProjId = normalizeConvProjectId(
      c?.metadata?.projectId || c?.metadata?.project_id || c?.projectId || '',
    );
    const cWsKeys = extractConversationWorkspaceKeys(c);
    const isRetiredKnown = retiredSet.has(cid);
    const hasWsMatch =
      cWsKeys.size > 0 &&
      scopeWorkspaceKeys.size > 0 &&
      [...cWsKeys].some((k) => scopeWorkspaceKeys.has(k));

    if (effectiveProjectId) {
      if (cProjId) {
        if (cProjId !== effectiveProjectId) continue;
      } else if (cWsKeys.size > 0) {
        if (!hasWsMatch && !isRetiredKnown) continue;
      } else if (!isRetiredKnown) {
        continue;
      }
    } else if (scopeWorkspaceKeys.size > 0) {
      if (cProjId && !hasWsMatch && !isRetiredKnown) continue;
      if (cWsKeys.size > 0) {
        if (!hasWsMatch && !isRetiredKnown) continue;
      } else if (!isRetiredKnown) {
        continue;
      }
    } else if (!isRetiredKnown && (cProjId || cWsKeys.size > 0)) {
      continue;
    }

    tryPush({
      id: cid,
      title: c?.annotations?.title || c?.title || c?.state?.summary || '',
      runState: c?.state?.runState || '',
      updatedAt: c?.state?.updateTime || c?.state?.createTime || '',
    });
  }

  candidates.sort((a, b) => {
    if (a.isCurrentHost !== b.isCurrentHost) return a.isCurrentHost ? -1 : 1;
    if (a.isRetired !== b.isRetired) return a.isRetired ? 1 : -1;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  return {
    ok: true,
    scopeKey: effectiveKey,
    currentCoordinatorId,
    currentCoordinatorTitle: coord?.title || '',
    activeThreadCount: activeThreads.length,
    candidates: candidates.slice(0, 20),
  };
}

const HAN_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const KANA_OR_HANGUL_RE = /[\u3040-\u30ff\uac00-\ud7af]/;

export function detectPromptLanguage(title = '', taskPrompt = '') {
  const sample = `${String(title || '')}\n${String(taskPrompt || '')}`;
  if (HAN_CHAR_RE.test(sample) && !KANA_OR_HANGUL_RE.test(sample)) {
    return 'zh';
  }
  return 'en';
}

const WORKER_STEPS_GUIDANCE = {
  zh: [
    '## 进度清单与首轮并行调用',
    '- **首轮并行**: 若可用工具列表包含 `update_steps` 且任务含 3 个及以上独立步骤，请在首轮即与首个读/查工具并行调用 `update_steps`（3-6 步），并在阶段切换及收尾时更新状态，方便总控与右侧看板实时跟踪进度。',
    '- **工具存在性护栏**: 若当前会话工具列表中没有 `update_steps` 则忽略，切勿凭空臆造调用。',
    '',
  ],
  en: [
    '## Progress Checklist & Initial-Turn Parallelism',
    '- **Initial-Turn Parallel Call**: If `update_steps` is available in your tool list and the task involves 3 or more distinct steps, invoke it in parallel with your first read/search tool call on the initial turn (3-6 steps), and update step statuses on stage transitions and completion so the Coordinator and sidebar board can track progress live.',
    '- **Tool-Availability Guard**: If `update_steps` is not present in your tool list, ignore this instruction and never fabricate or hallucinate a call.',
    '',
  ],
};

export function buildWorkerPrompt({
  threadId,
  localId = '',
  title,
  taskPrompt,
  worktreePath,
  repoRoot,
  branch,
  baseRef,
  memoryText,
  recommendedTopics = [],
  taskContext = null,
}) {
  const displayId =
    parseUnifiedLocalThreadSeq(localId) > 0
      ? formatLocalThreadId(parseUnifiedLocalThreadSeq(localId))
      : String(localId || threadId || '').trim();
  const lang = detectPromptLanguage(title, taskPrompt);
  const cleanSingleLineMeta = (val) =>
    String(val ?? '')
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/`+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const taskCtxLabel =
    taskContext && (taskContext.localId || taskContext.taskKey)
      ? cleanSingleLineMeta(taskContext.localId || taskContext.taskKey)
      : '';
  const taskCtxTitle = taskContext?.title ? cleanSingleLineMeta(taskContext.title) : '';
  const taskCtxIssue = taskContext?.issueRef ? cleanSingleLineMeta(taskContext.issueRef) : '';
  const taskMetaLine =
    taskCtxLabel || taskCtxTitle
      ? lang === 'zh'
        ? `- **所属任务**: \`[${taskCtxLabel || 'task'}]\`${taskCtxTitle ? ` ${taskCtxTitle}` : ''}${taskCtxIssue ? ` (${taskCtxIssue})` : ''}`
        : `- **Parent Task**: \`[${taskCtxLabel || 'task'}]\`${taskCtxTitle ? ` ${taskCtxTitle}` : ''}${taskCtxIssue ? ` (${taskCtxIssue})` : ''}`
      : '';
  const taskCtxBriefPath = taskContext?.briefPath ? normalizeTaskBriefPath(taskContext.briefPath) : '';
  const taskCtxDocs = Array.isArray(taskContext?.docs) ? normalizeTaskDocs(taskContext.docs) : [];
  const taskCtxRoadmap = taskContext?.roadmapSummary
    ? normalizeTaskRoadmapSummary(taskContext.roadmapSummary)
    : null;
  const hasDossierOrDocs = Boolean(taskCtxBriefPath || taskCtxDocs.length > 0);
  const buildDossierPromptLines = (isZh) => {
    if (!hasDossierOrDocs) return [];
    const lines = [isZh ? '## 关联任务档案与文档' : '## Linked Task Dossier & Docs'];
    if (taskCtxBriefPath) {
      const baseForBrief = worktreePath || repoRoot;
      const absBrief = baseForBrief ? join(baseForBrief, taskCtxBriefPath) : taskCtxBriefPath;
      const cleanAbs = cleanSingleLineMeta(absBrief);
      const cleanRel = cleanSingleLineMeta(taskCtxBriefPath);
      lines.push(
        isZh
          ? `- **任务档案**: \`${cleanAbs}\` (\`${cleanRel}\`)`
          : `- **Task Dossier**: \`${cleanAbs}\` (\`${cleanRel}\`)`,
      );
    }
    if (taskCtxRoadmap && taskCtxRoadmap.total > 0) {
      const nextPart = taskCtxRoadmap.nextTodo
        ? isZh
          ? `（下一步: ${cleanSingleLineMeta(taskCtxRoadmap.nextTodo)}）`
          : ` (next: ${cleanSingleLineMeta(taskCtxRoadmap.nextTodo)})`
        : '';
      lines.push(
        isZh
          ? `- **路线图进度**: ${taskCtxRoadmap.done}/${taskCtxRoadmap.total}${nextPart}`
          : `- **Roadmap Progress**: ${taskCtxRoadmap.done}/${taskCtxRoadmap.total}${nextPart}`,
      );
    }
    for (const d of taskCtxDocs) {
      const cleanLabel = cleanSingleLineMeta(d.label || d.target);
      const cleanKind = cleanSingleLineMeta(d.kind || 'file');
      const cleanTarget = cleanSingleLineMeta(d.target);
      if (d.kind === 'url') {
        lines.push(`- **${cleanLabel}** (\`url\`): ${cleanTarget}`);
      } else {
        const absDoc = worktreePath
          ? join(worktreePath, d.target)
          : repoRoot
            ? join(repoRoot, d.target)
            : d.target;
        lines.push(`- **${cleanLabel}** (\`${cleanKind}\`): \`${cleanSingleLineMeta(absDoc)}\` (\`${cleanTarget}\`)`);
      }
    }
    lines.push('');
    return lines;
  };
  const recList = Array.isArray(recommendedTopics) ? recommendedTopics.filter(Boolean) : [];
  const formatTopicRef = (topic) => {
    const rel = String(topic.relativePath || `.agents/memory/${topic.id}.md`);
    const absInTarget =
      worktreePath && rel.startsWith('.agents/')
        ? join(worktreePath, rel)
        : repoRoot && rel.startsWith('.agents/')
          ? join(repoRoot, rel)
          : topic.path || rel;
    const summaryPart = topic.summary ? ` — ${topic.summary}` : '';
    const kwPart =
      Array.isArray(topic.matchedKeywords) && topic.matchedKeywords.length > 0
        ? lang === 'zh'
          ? `（匹配: ${topic.matchedKeywords.slice(0, 4).join(', ')}）`
          : ` (matched: ${topic.matchedKeywords.slice(0, 4).join(', ')})`
        : '';
    return `- **${topic.title || topic.id}** (\`${topic.id}\`): \`${absInTarget}\` (\`${rel}\`)${summaryPart}${kwPart}`;
  };

  if (lang === 'zh') {
    const sections = [
      `# 子线程任务分配: [${displayId}] ${title}`,
      ...(taskMetaLine ? [taskMetaLine] : []),
      '',
    ];

    if (worktreePath) {
      sections.push(
        '## 隔离工作区与 Git 分支',
        `- **分配的 Worktree 路径**: \`${worktreePath}\``,
        `- **分配的 Git 分支**: \`${branch}\`（基于 \`${baseRef}\`）`,
        repoRoot ? `- **主仓库根目录（禁止直接修改）**: \`${repoRoot}\`` : '',
        '- **关键约束**: 所有 Shell 命令（请先 `cd` 进入该 Worktree 路径）以及全部 `read_file`、`edit_file`、`write_file` 操作必须严格在上方 **分配的 Worktree 路径** 内执行。',
        '',
      );
    } else if (repoRoot) {
      sections.push(
        '## 工作区上下文（只读 / 共享检出）',
        `- **仓库路径**: \`${repoRoot}\``,
        '- **重要提示**: 本线程未创建隔离 Git Worktree（只读 / 共享检出）。默认请在上方仓库路径内进行只读代码排查与分析，不要修改或覆盖受跟踪的文件——除非用户在本线程中明确要求，或下方总控任务指令明确授权执行主仓集成、验证或发版操作。',
        '',
      );
    }

    sections.push(...WORKER_STEPS_GUIDANCE.zh);

    if (memoryText && memoryText.trim()) {
      sections.push(
        '## 继承的项目共享记忆',
        memoryText.trim(),
        '',
      );
    }

    if (recList.length > 0) {
      sections.push(
        '## 推荐按需查阅的专题知识',
        worktreePath
          ? '以下专题与本次任务高度相关（已同步至你的隔离 Worktree 内），请按需使用 `read_file` 查阅详情；未命中的专题无需加载：'
          : '以下专题与本次任务高度相关，请按需使用 `read_file` 查阅详情；未命中的专题无需加载：',
        ...recList.map(formatTopicRef),
        '',
      );
    }

    if (hasDossierOrDocs) {
      sections.push(...buildDossierPromptLines(true));
    }

    sections.push(
      '## 任务指令',
      String(taskPrompt || '').trim(),
      '',
      '## 完成与汇报规范',
      '执行与汇报本次任务（或遇到需要总控决策的阻塞问题）时：',
      '1. 请全程使用与上方任务指令相同的语言撰写分析过程、说明与最终总结。',
      '2. 若分配了隔离 Worktree，请确保改动整洁、结构清晰（如任务要求提交，请在分配分支上干净提交）。',
      '3. 在最终回复末尾使用 `### 线程总结`（或 `### Thread Summary`）输出简洁的结构化总结，列出：关键改动/排查结论、修改的文件或提交哈希，以及可沉淀到项目共享记忆的通用架构约定。',
    );

    return sections.filter((s) => s !== undefined).join('\n');
  }

  const sections = [
    `# Worker Thread Assignment: [${displayId}] ${title}`,
    ...(taskMetaLine ? [taskMetaLine] : []),
    '',
  ];

  if (worktreePath) {
    sections.push(
      '## Isolated Workspace & Git Branch',
      `- **Assigned Worktree Path**: \`${worktreePath}\``,
      `- **Assigned Git Branch**: \`${branch}\` (based on \`${baseRef}\`)`,
      repoRoot ? `- **Main Repo Root (DO NOT MODIFY DIRECTLY)**: \`${repoRoot}\`` : '',
      '- **CRITICAL**: Execute all shell commands (`cd` into the worktree path) and perform all `read_file`, `edit_file`, and `write_file` operations strictly inside the **Assigned Worktree Path** above.',
      '',
    );
  } else if (repoRoot) {
    sections.push(
      '## Workspace Context (Read-Only / Shared Checkout)',
      `- **Repository Path**: \`${repoRoot}\``,
      '- **IMPORTANT**: No isolated Git worktree was created for this thread (read-only / shared checkout). By default, perform read-only code inspection and analysis inside the Repository Path above and do NOT edit or overwrite tracked files — unless explicitly instructed by the user in this thread or explicitly authorized in the Coordinator Task Instructions below for main-repo integration, verification, or release execution.',
      '',
    );
  }

  sections.push(...WORKER_STEPS_GUIDANCE.en);

  if (memoryText && memoryText.trim()) {
    sections.push(
      '## Inherited Project Memory',
      memoryText.trim(),
      '',
    );
  }

  if (recList.length > 0) {
    sections.push(
      '## Recommended On-Demand Topic Files',
      worktreePath
        ? 'The following topic files match this task (synced into your isolated worktree). Read them on demand with `read_file` if needed; unrelated topics are omitted:'
        : 'The following topic files match this task. Read them on demand with `read_file` if needed; unrelated topics are omitted:',
      ...recList.map(formatTopicRef),
      '',
    );
  }

  if (hasDossierOrDocs) {
    sections.push(...buildDossierPromptLines(false));
  }

  sections.push(
    '## Task Instructions',
    String(taskPrompt || '').trim(),
    '',
    '## Completion & Handback Protocol',
    'While executing and handing back this task (or if you hit a blocker needing Coordinator decision):',
    '1. Write your analysis, explanations, and final summary in the same language as the Task Instructions above.',
    '2. Ensure your changes in the worktree are clean and well-structured (commit to your assigned branch if requested in the task).',
    '3. End your final message with a concise structured summary (`### Thread Summary`) listing: key changes/findings, modified files or commit hash, and any new project-wide learnings for Shared Memory.',
  );

  return sections.filter((s) => s !== undefined).join('\n');
}

/**
 * Creates a Worker Thread conversation using empty-prompt `CreateConversation` so the initial
 * prompt can be delivered via `SendUserCascadeMessage` with `customAgentSpec`, falling back
 * cleanly on model rejection or legacy empty-prompt rejection without orphan creation.
 */
async function createWorkerConversationWithFallback({
  baseCreateArgs,
  createModelArg,
  fullPrompt,
  canFallbackToCascade,
}) {
  const retryWithFullPrompt = async () => ({
    conv: await createConversation({
      ...baseCreateArgs,
      model: createModelArg,
      promptText: fullPrompt,
    }),
    usedCascadePromptFallback: false,
    usedCreateWithPromptFallback: true,
  });

  try {
    const conv = await createConversation({
      ...baseCreateArgs,
      model: createModelArg,
      promptText: '',
    });
    return {
      conv,
      usedCascadePromptFallback: false,
      usedCreateWithPromptFallback: false,
    };
  } catch (createErr) {
    if (isExplicitEmptyPromptRejectionError(createErr)) {
      return retryWithFullPrompt();
    }
    if (canFallbackToCascade && isModelRejectionError(createErr)) {
      try {
        const conv = await createConversation({
          ...baseCreateArgs,
          model: 'pro',
          promptText: '',
        });
        return {
          conv,
          usedCascadePromptFallback: true,
          usedCreateWithPromptFallback: false,
        };
      } catch (fallbackCreateErr) {
        if (isEmptyPromptRejectionError(fallbackCreateErr)) {
          return retryWithFullPrompt();
        }
        throw fallbackCreateErr;
      }
    }
    if (isEmptyPromptRejectionError(createErr)) {
      return retryWithFullPrompt();
    }
    throw createErr;
  }
}

function getAgyModelFieldForType(threadType) {
  if (threadType === 'review') return 'reviewModel';
  if (threadType === 'readonly') return 'readOnlyModel';
  return 'worktreeModel';
}

function hasExplicitRawGlobalAgySlot(rawSettings, threadType) {
  const field = getAgyModelFieldForType(threadType);
  return Boolean(
    rawSettings?.defaults &&
      Object.prototype.hasOwnProperty.call(rawSettings.defaults, field) &&
      String(rawSettings.defaults[field] || '').trim() !== '',
  );
}

function isSameResolvedAgyModel(a, b) {
  if (!a || !b) return false;
  const aIds = [a.canonical, a.createModelArg, a.modelEnum]
    .map((x) => String(x || '').trim().toLowerCase())
    .filter(Boolean);
  const bIds = new Set(
    [b.canonical, b.createModelArg, b.modelEnum]
      .map((x) => String(x || '').trim().toLowerCase())
      .filter(Boolean),
  );
  return aIds.some((id) => bIds.has(id));
}

function resolveCodexBaselineFallbackInfo(effectiveCodexCfg, resolvedThreadType) {
  const projResolved = resolveCodexLayerMode(effectiveCodexCfg?.project, resolvedThreadType);
  if (projResolved.model) {
    return {
      model: projResolved.model,
      reasoningEffort: projResolved.reasoningEffort || '',
      source: 'settings_project',
    };
  }
  const globalResolved = resolveCodexLayerMode(effectiveCodexCfg?.global, resolvedThreadType);
  if (globalResolved.model) {
    return {
      model: globalResolved.model,
      reasoningEffort: globalResolved.reasoningEffort || '',
      source: 'settings_global',
    };
  }
  try {
    const cfg = readCodexConfigSummary({ codexHome: getCodexHome(process.env) });
    const cfgModel = cfg?.model ? validateCodexModelSlug(cfg.model) : '';
    if (cfgModel) {
      return {
        model: cfgModel,
        reasoningEffort: CODEX_EFFORT_SET.has(cfg.model_reasoning_effort)
          ? cfg.model_reasoning_effort
          : '',
        source: 'codex_config',
      };
    }
  } catch {
    // Non-fatal fallback
  }
  return { model: '', reasoningEffort: '', source: 'default_fallback' };
}

function resolveClaudeBaselineFallbackInfo(effectiveClaudeCfg, resolvedThreadType) {
  const projResolved = resolveClaudeLayerMode(effectiveClaudeCfg?.project, resolvedThreadType);
  if (projResolved.model) {
    return {
      model: projResolved.model,
      effort: projResolved.effort || '',
      source: 'settings_project',
    };
  }
  const globalResolved = resolveClaudeLayerMode(effectiveClaudeCfg?.global, resolvedThreadType);
  if (globalResolved.model) {
    return {
      model: globalResolved.model,
      effort: globalResolved.effort || '',
      source: 'settings_global',
    };
  }
  try {
    const cfg = readClaudeSettingsSummary({ env: process.env });
    const cfgModel = cfg?.model ? validateClaudeModelSlug(cfg.model) : '';
    if (cfgModel) {
      return {
        model: cfgModel,
        effort: '',
        source: 'claude_settings',
      };
    }
  } catch {
    // Non-fatal fallback
  }
  return { model: '', effort: '', source: 'default_fallback' };
}

function mergeExternalEngineTurnState(
  freshT,
  syncedT,
  engine,
  { liveAct = null, includeLiveFields = false, preserveBlockers = false } = {},
) {
  if (engine !== 'codex' && engine !== 'claude') return;
  const fieldKey = engine === 'claude' ? 'claude' : 'codex';
  freshT.engine = engine;
  const syncedState =
    syncedT && syncedT[fieldKey] && typeof syncedT[fieldKey] === 'object' ? syncedT[fieldKey] : null;
  if (syncedState) {
    const freshState =
      freshT[fieldKey] && typeof freshT[fieldKey] === 'object' ? freshT[fieldKey] : {};
    const syncedTurn = Number(syncedState.turnSeq) || 1;
    const freshTurn = Number(freshState.turnSeq) || 1;
    if (freshTurn > syncedTurn) {
      if (syncedState.sessionId && !freshState.sessionId) {
        freshState.sessionId = syncedState.sessionId;
      }
      freshT[fieldKey] = freshState;
    } else {
      freshT[fieldKey] = {
        ...freshState,
        ...syncedState,
        sessionId: syncedState.sessionId || freshState.sessionId || '',
      };
    }
  }
  if (includeLiveFields && liveAct && !preserveBlockers) {
    if (syncedT.lastSummary && (!freshT.lastSummary || syncedT.lastSyncedStepIndex !== liveAct.lastStepIndex)) {
      freshT.lastSummary = syncedT.lastSummary;
    }
    freshT.stepsProgress = liveAct.stepsProgress || null;
    freshT.stepsList = liveAct.stepsList || null;
    freshT.toolStepCount = liveAct.toolStepCount || 0;
  }
}

function buildClaudeSshSerialLockKey(sshCfg = {}) {
  return normalizeClaudeSshHostKey(sshCfg?.host, sshCfg?.port);
}

function shouldAcquireClaudeSshSerialLock({ transport = 'local', ssh = {} } = {}) {
  if (String(transport || '').trim().toLowerCase() !== 'ssh') return false;
  const mode = String(ssh?.mode || 'stdin_review').trim().toLowerCase();
  if (mode === 'stdin_review') return true;
  return ssh?.serialOnly !== false;
}

function acquireClaudeSshSerialLock({
  sshCfg = {},
  threadId = '',
  purpose = 'dispatch',
  isPidAliveFn = isProcessAlive,
}) {
  const hostKey = buildClaudeSshSerialLockKey(sshCfg);
  if (!hostKey) {
    const err = new Error('Claude Code SSH host is required to acquire the serial host lock.');
    err.code = 'invalid_settings';
    err.statusCode = 400;
    throw err;
  }
  const db = openStoreDb();
  const claimToken = randomUUID();
  const nowMs = Date.now();
  const claimRes = claimInFlightLockInDb(db, {
    lockKind: 'claude_ssh_serial',
    lockKey: hostKey,
    ownerPid: process.pid,
    claimToken,
    state: 'active',
    meta: {
      threadId: String(threadId || ''),
      hostKey,
      mode: String(sshCfg?.mode || 'stdin_review'),
      purpose: String(purpose || 'dispatch'),
    },
    nowMs,
    ttlMs: CLAUDE_SSH_SERIAL_LOCK_TTL_MS,
    pidGraceMs: 0,
    isPidAliveFn: typeof isPidAliveFn === 'function' ? isPidAliveFn : isProcessAlive,
  });
  if (!claimRes.claimed) {
    let activeThreadId = '';
    try {
      const meta = JSON.parse(String(claimRes.existing?.meta_json || '{}'));
      activeThreadId = String(meta?.threadId || '').trim();
    } catch {
      activeThreadId = '';
    }
    const holderNote = activeThreadId ? ` (active thread ${activeThreadId})` : '';
    const err = new Error(
      `Claude Code SSH transport is busy on host "${hostKey}"${holderNote}; concurrent SSH turns on this host are disabled by serialOnly/stdin_review. Wait for the active turn to finish or cancel it first.`,
    );
    err.code = 'claude_ssh_serial_busy';
    err.statusCode = 409;
    err.lockKey = hostKey;
    if (activeThreadId) err.activeThreadId = activeThreadId;
    throw err;
  }
  return { hostKey, claimToken };
}

function upgradeClaudeSshSerialLockPid({
  hostKey,
  claimToken,
  ownerPid,
  threadId = '',
  mode = 'stdin_review',
  isPidAliveFn = isProcessAlive,
}) {
  const cleanHostKey = String(hostKey || '').trim();
  const cleanToken = String(claimToken || '').trim();
  const pidNum = Math.max(0, Math.floor(Number(ownerPid) || 0));
  if (!cleanHostKey || !cleanToken || pidNum <= 0) return false;
  try {
    const res = claimInFlightLockInDb(openStoreDb(), {
      lockKind: 'claude_ssh_serial',
      lockKey: cleanHostKey,
      ownerPid: pidNum,
      claimToken: cleanToken,
      state: 'active',
      meta: {
        threadId: String(threadId || ''),
        hostKey: cleanHostKey,
        mode: String(mode || 'stdin_review'),
        pid: pidNum,
      },
      nowMs: Date.now(),
      ttlMs: CLAUDE_SSH_SERIAL_LOCK_TTL_MS,
      pidGraceMs: 0,
      isPidAliveFn: typeof isPidAliveFn === 'function' ? isPidAliveFn : isProcessAlive,
      allowSameClaimToken: 'existing_only',
    });
    return Boolean(res?.claimed);
  } catch {
    return false;
  }
}

export function releaseClaudeSshSerialLock({ hostKey, claimToken = '' } = {}) {
  const cleanHostKey = String(hostKey || '').trim();
  const cleanToken = String(claimToken || '').trim();
  if (!cleanHostKey || !cleanToken) return false;
  try {
    return releaseInFlightLockInDb(openStoreDb(), {
      lockKind: 'claude_ssh_serial',
      lockKey: cleanHostKey,
      claimToken: cleanToken,
    });
  } catch {
    return false;
  }
}

function buildStdinReviewWorkerPrompt({ title, taskPrompt, displayId = '' }) {
  const lang = detectPromptLanguage(taskPrompt, title);
  if (lang === 'zh') {
    return [
      displayId ? `# 子线程任务: [${displayId}] ${title}` : `# 子线程任务: ${title}`,
      '',
      '## 运行模式说明',
      '- 当前处于 Claude Code SSH 隔离无盘只读审查模式（`stdin_review`，已禁用所有本地/远端文件与命令工具 `--tools ""`）。',
      '- 请仅依据下方任务指令及随附的内联上下文进行分析与审查，切勿尝试访问或修改本地磁盘路径、Git 仓库或 Worktree。',
      '',
      '## 任务指令',
      String(taskPrompt || '').trim(),
      '',
      '## 输出要求',
      '- 请使用与任务指令相同的语言撰写分析与结论。',
      '- 请在回复末尾以 `### 线程总结`（或 `### Thread Summary`）总结核心发现、风险点与建议。',
    ].join('\n');
  }
  return [
    displayId ? `# Worker Task: [${displayId}] ${title}` : `# Worker Task: ${title}`,
    '',
    '## Execution Environment',
    '- Running in isolated diskless Claude Code SSH read-only review mode (`stdin_review`, `--tools ""` active).',
    '- Analyze strictly from the instructions and inline payload below; do not attempt to inspect local filesystem paths, Git repos, or worktrees.',
    '',
    '## Instructions',
    String(taskPrompt || '').trim(),
    '',
    '## Response Format',
    '- Write your analysis and conclusions in the same language as the task instructions.',
    '- Conclude with a `### Thread Summary` section summarizing findings, risks, and recommendations.',
  ].join('\n');
}

export async function dispatchThread({
  workspacePath = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  title,
  taskPrompt,
  branch = '',
  baseRef = '',
  worktreePath = '',
  model = '',
  threadType = '',
  createWorktree,
  engine = '',
  reasoningEffort = '',
  effort = '',
  sandboxMode = '',
  permissionMode = '',
  ephemeral = false,
  reviewContext = null,
  taskId = '',
  purpose = '',
  extraMeta = null,
  skipTaskLink = false,
  rawPromptMode = false,
  codexDeps = null,
  claudeDeps = null,
}) {
  if (!title || !taskPrompt) {
    throw new Error('Both `title` and `taskPrompt` are required to dispatch a thread.');
  }

  const cleanPurpose = String(purpose || '').trim();
  const safeExtraMeta = {};
  const reservedExtraKeys = new Set([
    '__proto__',
    'constructor',
    'prototype',
    'threadId',
    'workspaceKey',
    'conversationId',
    'archived',
    'taskId',
    'engine',
    'threadType',
  ]);
  if (extraMeta && typeof extraMeta === 'object' && !Array.isArray(extraMeta)) {
    for (const [mk, mv] of Object.entries(extraMeta)) {
      if (!reservedExtraKeys.has(mk) && mv !== undefined) {
        safeExtraMeta[mk] = mv;
      }
    }
  }
  if (cleanPurpose) {
    safeExtraMeta.purpose = cleanPurpose;
  }

  const rawTaskId = String(taskId || '').trim();
  const rawWsPath = String(workspacePath || '').trim();
  const rawWsKey = String(workspaceKey || '').trim();
  if (rawTaskId && rawWsPath && !parseStrictWorkspaceInput(rawWsPath)) {
    throw new Error(
      `Invalid workspacePath "${rawWsPath}" for task-bound dispatch: expected an absolute path or valid file:// URI without query/fragment (fail-closed).`,
    );
  }
  const normExplicitWsKey = rawWsKey ? normalizeTaskScopeKey(rawWsKey) : '';
  if (rawWsKey && !normExplicitWsKey) {
    throw new Error(`Invalid workspaceKey "${rawWsKey}" for dispatch (fail-closed).`);
  }

  const rawThreadType = String(threadType || '').trim();
  const hasExplicitCreateWorktree =
    createWorktree !== undefined && createWorktree !== null && createWorktree !== '';
  const inferredCreateWorktree =
    rawThreadType &&
    ['review', 'readonly'].includes(normalizeThreadType(rawThreadType, true))
      ? false
      : true;
  const effectiveCreateWorktree = hasExplicitCreateWorktree
    ? Boolean(createWorktree)
    : inferredCreateWorktree;
  const resolvedThreadType = normalizeThreadType(rawThreadType, effectiveCreateWorktree);

  const reg = loadRegistry();
  assertNotRetiredCoordinator(reg, { coordinatorId, conversationId });
  const callerConvId = String(coordinatorId || conversationId || '').trim();
  const scope = await resolveProjectScope({
    workspacePath,
    conversationId: callerConvId,
    coordinatorId,
    projectId,
    reg,
  });
  if (!scope.scopeKey) {
    throw new Error('Provide workspacePath or conversationId/coordinatorId to dispatch a thread.');
  }

  const key = scope.scopeKey;
  if (normExplicitWsKey && !isSameScopeKey(normExplicitWsKey, key)) {
    throw new Error(
      `Cross-project access denied: workspaceKey "${rawWsKey}" belongs to a different project scope than "${key}".`,
    );
  }
  const coord = reg.coordinators[key] || null;
  const hasScopeThreadsOrTasks = Boolean(
    Object.values(reg.threads || {}).some((t) => t?.workspaceKey && isSameScopeKey(t.workspaceKey, key)) ||
      Object.values(reg.tasks || {}).some((tk) => tk?.workspaceKey && isSameScopeKey(tk.workspaceKey, key)),
  );
  assertStrictCallerScopeMatchesTarget(reg, key, {
    coordinator: coord,
    coordinatorId,
    conversationId,
    projectId,
    allowUnboundProjectCoordAdoption: Boolean(!coord && !rawTaskId && !hasScopeThreadsOrTasks),
  });
  if (coord?.conversationId) {
    const coordMeta = await getConversationMetaCached(coord.conversationId);
    if (coordMeta.projectId && coordMeta.projectId !== coord.projectId) {
      coord.projectId = coordMeta.projectId;
    }
    if (coordMeta.environmentId && coordMeta.environmentId !== coord.environmentId) {
      coord.environmentId = coordMeta.environmentId;
    }
  }

  const resolvedProjId =
    scope.projectId ||
    (coord?.projectId && coord.projectId !== 'outside-of-project' ? coord.projectId : '') ||
    '';
  const resolvedCoordId =
    resolveTargetCoordinatorId({
      coordinatorId,
      conversationId,
      scopeKey: key,
      workspacePath,
      projectId: resolvedProjId,
      reg,
    }) || String(coordinatorId || coord?.conversationId || conversationId || '').trim();
  const resolvedEnvId = scope.environmentId || coord?.environmentId || '';
  const groupId = coord?.groupId || `proj-grp-${randomUUID().slice(0, 8)}`;

  let validatedTask = null;
  if (rawTaskId && !skipTaskLink) {
    const latestTaskReg = loadRegistry({ bypassCache: true });
    assertStrictCallerScopeMatchesTarget(latestTaskReg, key, {
      coordinator: latestTaskReg.coordinators?.[key] || coord,
      coordinatorId,
      conversationId,
      projectId,
    });
    const matchedTask = resolveScopedTaskTarget(latestTaskReg, key, rawTaskId, {
      expectedProjectId: resolvedProjId,
    });
    if (matchedTask.status === 'archived') {
      throw new Error(
        `Cannot dispatch a new thread to archived task "${getTaskDisplayId(matchedTask) || matchedTask.taskKey}". Reopen the task first.`,
      );
    }
    const taskLocalId = getTaskDisplayId(matchedTask);
    let taskBriefPath = normalizeTaskBriefPath(matchedTask.briefPath);
    const baseForDossier = scope.baseDir || coord?.repoRoot || coord?.workspacePath || '';
    if (!taskBriefPath && taskLocalId && baseForDossier && existsSync(baseForDossier)) {
      try {
        const defaultCheck = resolveSafeWorkspaceFilePath(
          baseForDossier,
          `.agents/tasks/${taskLocalId}.md`,
          { maxBytes: 0 },
        );
        if (defaultCheck.exists) {
          taskBriefPath = defaultCheck.relPath;
        }
      } catch {
        // Non-fatal fallback
      }
    }
    validatedTask = {
      taskKey: matchedTask.taskKey,
      localId: taskLocalId,
      title: matchedTask.title || '',
      issueRef: matchedTask.issueRef || '',
      briefPath: taskBriefPath,
      docs: normalizeTaskDocs(matchedTask.docs),
      roadmapSummary: normalizeTaskRoadmapSummary(matchedTask.roadmapSummary),
    };
  }

  const rawSettingsSnapshot = readRawSettingsDoc();
  const currentSettingsSnapshot = rawSettingsSnapshot
    ? normalizeSettingsDoc(rawSettingsSnapshot)
    : emptySettings();
  const effectiveDefaultEngines = resolveEffectiveDefaultEngines(
    currentSettingsSnapshot,
    key,
    workspacePath,
  );
  const effectiveCodexCfg = {
    ...resolveEffectiveCodexSettings(currentSettingsSnapshot, key, workspacePath),
    defaultEngines: effectiveDefaultEngines.effective,
  };
  const effectiveClaudeCfg = resolveEffectiveClaudeSettings(
    currentSettingsSnapshot,
    key,
    workspacePath,
  );
  const rawRequestedEngine = String(engine || '').trim();
  const projectDefaultEngine = normalizeStoredEngineVal(
    effectiveDefaultEngines.project?.[resolvedThreadType],
    true,
  );
  const rawGlobalEngine =
    normalizeStoredEngineVal(rawSettingsSnapshot?.defaultEngines?.[resolvedThreadType], true) ||
    normalizeStoredEngineVal(rawSettingsSnapshot?.codex?.defaultEngines?.[resolvedThreadType], true);
  const settingsDefaultEngineSource = projectDefaultEngine
    ? 'settings_project'
    : rawGlobalEngine
      ? 'settings_global'
      : 'default_fallback';
  const defaultEngineForType =
    projectDefaultEngine ||
    effectiveDefaultEngines.global?.[resolvedThreadType] ||
    'antigravity';
  const settingsDefaultEngine = normalizeEngineType(defaultEngineForType);
  const resolvedEngine = normalizeEngineType(
    rawRequestedEngine || defaultEngineForType || 'antigravity',
  );
  const engineSource = rawRequestedEngine ? 'caller_override' : settingsDefaultEngineSource;
  const engineOverrodeSettings = Boolean(
    engineSource === 'caller_override' && resolvedEngine !== settingsDefaultEngine,
  );
  const engineOverrideDetail = engineOverrodeSettings
    ? {
        overrideValue: resolvedEngine,
        settingsValue: settingsDefaultEngine,
        settingsSource: settingsDefaultEngineSource,
      }
    : null;
  const rawCallerModel = String(model || '').trim();
  const rawRequestedPermissionMode = String(permissionMode || '').trim();
  if (
    resolvedEngine === 'antigravity' &&
    !isOmittedOrDefaultModel(rawCallerModel) &&
    isInvalidStoredAgyToken(rawCallerModel)
  ) {
    throw new Error(
      `Invalid Antigravity model "${rawCallerModel}": expected a concrete model ID/enum, tier alias ("pro"/"flash"/"flash_lite"), or "inherit".`,
    );
  }

  let effectiveRepoRoot = scope.info.mainRepoRoot || scope.info.repoRoot || '';
  const rawRequestedWt = uriToPath(worktreePath);
  const requestedWorktreePath = rawRequestedWt
    ? effectiveRepoRoot
      ? resolve(effectiveRepoRoot, rawRequestedWt)
      : resolve(rawRequestedWt)
    : '';
  if (
    requestedWorktreePath &&
    effectiveRepoRoot &&
    normalizeKey(requestedWorktreePath) === normalizeKey(effectiveRepoRoot)
  ) {
    throw new Error('worktreePath must point to an isolated Git worktree, not the main repository root.');
  }

  const isClaudeSshDispatch = resolvedEngine === 'claude' && effectiveClaudeCfg.transport === 'ssh';
  const claudeSshMode = effectiveClaudeCfg.ssh?.mode || 'stdin_review';
  const isClaudeSshStdinReview = isClaudeSshDispatch && claudeSshMode === 'stdin_review';
  let normalizedReviewContext = null;
  let sshSerialLock = null;
  const dispatchIsPidAliveFn =
    claudeDeps && typeof claudeDeps.isPidAlive === 'function' ? claudeDeps.isPidAlive : isProcessAlive;

  if (isClaudeSshDispatch) {
    const isTaskDossierRefreshDispatch =
      cleanPurpose === 'task_dossier_refresh' || safeExtraMeta.purpose === 'task_dossier_refresh';
    if (isTaskDossierRefreshDispatch) {
      const err = new Error(
        'Background task dossier auto-refresh is forbidden when Claude Code SSH transport is active (fail-closed).',
      );
      err.code = 'claude_ssh_auto_refresh_forbidden';
      err.statusCode = 400;
      throw err;
    }
    validateClaudeSshHost(effectiveClaudeCfg.ssh?.host, { required: true });

    if (isClaudeSshStdinReview) {
      if (effectiveCreateWorktree || Boolean(rawRequestedWt)) {
        const err = new Error(
          'Claude Code SSH mode "stdin_review" is isolated & diskless and forbids Worktree creation or binding; pass createWorktree: false with threadType "review"/"readonly", or switch SSH mode to "remote_workspace".',
        );
        err.code = 'claude_ssh_stdin_review_worktree_forbidden';
        err.statusCode = 400;
        throw err;
      }
      normalizedReviewContext = validateReviewContextInput(reviewContext, {
        defaultMode: 'prompt_only',
      });
    } else {
      const precheckLocalDir =
        requestedWorktreePath ||
        (effectiveCreateWorktree && effectiveRepoRoot
          ? join(dirname(effectiveRepoRoot), '.worktrees', basename(effectiveRepoRoot), '__probe__')
          : '') ||
        effectiveRepoRoot ||
        scope.baseDir ||
        workspacePath ||
        process.cwd();
      mapLocalPathToRemotePosix(precheckLocalDir, effectiveClaudeCfg.ssh?.pathMappings || []);
    }

    if (shouldAcquireClaudeSshSerialLock(effectiveClaudeCfg)) {
      sshSerialLock = acquireClaudeSshSerialLock({
        sshCfg: effectiveClaudeCfg.ssh,
        purpose: cleanPurpose || 'dispatch',
        isPidAliveFn: dispatchIsPidAliveFn,
      });
    }
  }

  let reservedSeq = 0;
  let reservedProjectSeq = 0;
  let reservedLocalId = '';
  let reservedThreadId = '';
  let finalWorktreePath = '';
  let resolvedBranch = branch || '';
  let createdFreshWorktree = false;
  let createdFreshBranch = false;
  let threadId = '';
  let projectSeq = 0;
  let localId = '';
  let displayId = '';
  let fullPrompt = '';
  const coordDefaultBranch =
    coord?.defaultBranch && coord.defaultBranch !== 'HEAD' ? String(coord.defaultBranch).trim() : '';
  const infoBranch =
    scope.info.currentBranch && scope.info.currentBranch !== 'HEAD' ? scope.info.currentBranch : '';
  const startRef = baseRef || infoBranch || coordDefaultBranch || 'HEAD';
  let initialGit = null;

  try {
    const seqRes = mutateRegistry((freshReg) => {
      freshReg.seq = (Number(freshReg.seq) || 0) + 1;
      const nextProjectSeq = allocateNextProjectSeqInReg(freshReg, key);
      const nextLocalId = formatLocalThreadId(nextProjectSeq);
      const nextThreadId = allocateInternalThreadKeyInReg(freshReg, key, nextLocalId, freshReg.seq);
      return {
        reservedSeq: freshReg.seq,
        reservedProjectSeq: nextProjectSeq,
        reservedLocalId: nextLocalId,
        reservedThreadId: nextThreadId,
      };
    });
    reservedSeq = seqRes.reservedSeq;
    reservedProjectSeq = seqRes.reservedProjectSeq;
    reservedLocalId = seqRes.reservedLocalId;
    reservedThreadId = seqRes.reservedThreadId;
    threadId = reservedThreadId;
    projectSeq = reservedProjectSeq;
    localId = reservedLocalId || formatLocalThreadId(projectSeq);
    displayId = localId || threadId;

    const projectLabel = scope.label || (scope.baseDir ? basename(scope.baseDir) : 'Project');
    let memoryText = '';
    let recommendedTopics = [];
    if (!rawPromptMode && !isClaudeSshStdinReview) {
      ensureProjectMemoryFile(scope.baseDir, projectLabel, key);
      const memorySnap = readProjectMemory(scope.baseDir, key);
      memoryText = memorySnap.content;
      recommendedTopics = recommendTopicsForTask({
        title,
        taskPrompt,
        topics: memorySnap.topics,
        indexMarkdown: memoryText,
        maxTopics: 2,
      });
    }

    if (effectiveCreateWorktree && effectiveRepoRoot && !requestedWorktreePath) {
      const wt = await createGitWorktree({
        repoRoot: effectiveRepoRoot,
        threadId,
        localId: displayId,
        title,
        requestedBranch: branch,
        baseRef: startRef,
      });
      finalWorktreePath = wt.worktreePath;
      resolvedBranch = wt.branch;
      createdFreshWorktree = Boolean(wt.createdWorktree);
      createdFreshBranch = Boolean(wt.createdBranch);
      invalidateWorktreeGitCache(finalWorktreePath);
      initialGit = {
        exists: true,
        branch: resolvedBranch,
        dirtyCount: 0,
        aheadCount: 0,
        merged: true,
        mergeMethod: '',
        lastCommit: '',
      };
    } else if (requestedWorktreePath) {
      finalWorktreePath = requestedWorktreePath;
      if (existsSync(finalWorktreePath)) {
        if (!effectiveRepoRoot) {
          const wtRepoInfo = await resolveRepoInfo(finalWorktreePath);
          if (wtRepoInfo.mainRepoRoot || wtRepoInfo.repoRoot) {
            effectiveRepoRoot = wtRepoInfo.mainRepoRoot || wtRepoInfo.repoRoot;
          }
        }
        if (
          effectiveRepoRoot &&
          normalizeKey(finalWorktreePath) === normalizeKey(effectiveRepoRoot)
        ) {
          throw new Error('worktreePath must point to an isolated Git worktree, not the main repository root.');
        }
        await appendWorktreeExclude(finalWorktreePath, WORKTREE_MEMORY_EXCLUDE_PATTERNS);
        invalidateWorktreeGitCache(finalWorktreePath);
        initialGit = await inspectWorktreeGit(finalWorktreePath, {
          baseRef: startRef,
          defaultBranch: coordDefaultBranch,
          repoRoot: effectiveRepoRoot,
        });
        if (!resolvedBranch && initialGit?.branch && initialGit.branch !== 'HEAD') {
          resolvedBranch = initialGit.branch;
        }
      }
      if (!initialGit) {
        initialGit = {
          exists: existsSync(finalWorktreePath),
          branch: resolvedBranch,
          dirtyCount: 0,
          aheadCount: 0,
          merged: true,
          mergeMethod: '',
          lastCommit: '',
        };
      }
    }

    fullPrompt = rawPromptMode
      ? String(taskPrompt || '')
      : isClaudeSshStdinReview
        ? buildStdinReviewWorkerPrompt({ title, taskPrompt, displayId })
        : buildWorkerPrompt({
            threadId,
            localId: displayId,
            title,
            taskPrompt,
            worktreePath: finalWorktreePath,
            repoRoot: effectiveRepoRoot || scope.baseDir,
            branch: resolvedBranch,
            baseRef: startRef,
            memoryText,
            recommendedTopics,
            taskContext: validatedTask,
          });
  } catch (prepErr) {
    if (sshSerialLock) {
      releaseClaudeSshSerialLock(sshSerialLock);
    }
    throw prepErr;
  }

  const rollbackFreshWorktree = async () => {
    if ((!createdFreshWorktree && !createdFreshBranch) || !finalWorktreePath || !effectiveRepoRoot) return;
    if (createdFreshWorktree) {
      await runGitResult(['worktree', 'remove', '--force', finalWorktreePath], effectiveRepoRoot, 15000).catch(
        () => {},
      );
      await runGitResult(['worktree', 'prune'], effectiveRepoRoot, 10000).catch(() => {});
    }
    if (createdFreshBranch && resolvedBranch) {
      await runGitResult(['branch', '-D', resolvedBranch], effectiveRepoRoot, 10000).catch(() => {});
    }
    invalidateWorktreeGitCache(finalWorktreePath);
    invalidateWorktreeGitCache(effectiveRepoRoot);
  };

  const displayTitle = `[${displayId}] ${title}`;

  if (resolvedEngine === 'codex' || resolvedEngine === 'claude') {
    const isClaudeEngine = resolvedEngine === 'claude';
    const now = new Date().toISOString();
    const draftThread = {
      ...safeExtraMeta,
      threadId,
      ...(projectSeq > 0 ? { projectSeq, localId } : {}),
      displayId,
      conversationId: `${resolvedEngine}:${threadId}`,
      coordinatorId: resolvedCoordId,
      workspaceKey: key,
      projectId: resolvedProjId,
      environmentId: resolvedEnvId,
      groupId,
      workspacePath: scope.info.workspacePath || scope.baseDir || '',
      repoRoot: effectiveRepoRoot,
      worktreePath: finalWorktreePath,
      branch: resolvedBranch,
      baseRef: startRef,
      threadType: resolvedThreadType,
      engine: resolvedEngine,
      title,
      displayTitle,
      taskPrompt,
      git: initialGit,
      lastSummary: '',
      lastCompletedAt: '',
      notifiedCoordinatorAt: '',
      createdAt: now,
      updatedAt: now,
    };

    if (finalWorktreePath && existsSync(finalWorktreePath)) {
      syncRulesIntoWorktree({
        repoRoot: effectiveRepoRoot,
        scopeKey: key,
        worktreePath: finalWorktreePath,
        thread: draftThread,
        taskContext: validatedTask,
      });
    }

    const hasRealWorktree = isLinkedGitWorktreePathPureFs(finalWorktreePath, effectiveRepoRoot);
    const cliWorkDir =
      (hasRealWorktree ? finalWorktreePath : '') ||
      effectiveRepoRoot ||
      scope.baseDir ||
      workspacePath ||
      process.cwd();
    const callerCliModel = isOmittedOrDefaultModel(rawCallerModel) ? '' : rawCallerModel;
    let dispatchOut = null;
    try {
      if (isClaudeEngine) {
        const claudeAdapter =
          claudeDeps && typeof claudeDeps === 'object'
            ? createClaudeEngineAdapter(claudeDeps)
            : getDefaultClaudeAdapter();
        dispatchOut = await claudeAdapter.dispatch({
          threadId,
          threadType: resolvedThreadType,
          createWorktree: effectiveCreateWorktree,
          isWorktree: hasRealWorktree,
          workDir: cliWorkDir,
          repoRoot: effectiveRepoRoot || scope.baseDir || '',
          worktreePath: finalWorktreePath || '',
          fullPrompt,
          model: callerCliModel,
          reasoningEffort: effort || reasoningEffort,
          effort: effort || reasoningEffort,
          permissionMode: hasRealWorktree ? rawRequestedPermissionMode : '',
          ephemeral: Boolean(ephemeral),
          reviewContext: isClaudeSshStdinReview ? normalizedReviewContext : null,
          settingsClaude: effectiveClaudeCfg,
          onTurnExit: handleClaudeTurnExit,
        });
      } else {
        const codexAdapter =
          codexDeps && typeof codexDeps === 'object'
            ? createCodexEngineAdapter(codexDeps)
            : getDefaultCodexAdapter();
        dispatchOut = await codexAdapter.dispatch({
          threadId,
          threadType: resolvedThreadType,
          createWorktree: effectiveCreateWorktree,
          workDir: cliWorkDir,
          isGitRepo: Boolean(scope.info?.isGitRepo || effectiveRepoRoot),
          fullPrompt,
          model: callerCliModel,
          reasoningEffort: reasoningEffort || effort,
          sandboxMode,
          settingsCodex: effectiveCodexCfg,
          onTurnExit: handleCodexTurnExit,
        });
      }
    } catch (cliErr) {
      if (sshSerialLock) {
        releaseClaudeSshSerialLock(sshSerialLock);
      }
      await rollbackFreshWorktree();
      throw cliErr;
    }

    const { _modelSourceMeta, ...dispatchFields } = dispatchOut;
    if (sshSerialLock && isClaudeEngine && dispatchFields.claude && typeof dispatchFields.claude === 'object') {
      dispatchFields.claude = {
        ...dispatchFields.claude,
        ssh: {
          ...(dispatchFields.claude.ssh || {}),
          serialLockKey: sshSerialLock.hostKey,
          serialLockToken: sshSerialLock.claimToken,
        },
      };
      upgradeClaudeSshSerialLockPid({
        hostKey: sshSerialLock.hostKey,
        claimToken: sshSerialLock.claimToken,
        ownerPid: dispatchFields.claude.pid,
        threadId,
        mode: claudeSshMode,
        isPidAliveFn: dispatchIsPidAliveFn,
      });
    }
    const cliModelSource =
      dispatchFields.modelSource || (callerCliModel ? 'caller_override' : 'default_fallback');
    let modelOverrideDetail = null;
    if (cliModelSource === 'caller_override') {
      if (settingsDefaultEngine === 'antigravity') {
        const fbAgy = buildFallbackEffectiveSettings(currentSettingsSnapshot, {
          scopeKey: key,
          workspacePath,
          reg,
        });
        const agySlotVal =
          resolvedThreadType === 'review'
            ? fbAgy.reviewModel
            : resolvedThreadType === 'readonly'
              ? fbAgy.readOnlyModel
              : fbAgy.worktreeModel;
        const agySlotScope =
          resolvedThreadType === 'review'
            ? fbAgy.reviewSource
            : resolvedThreadType === 'readonly'
              ? fbAgy.readOnlySource
              : fbAgy.worktreeSource;
        const agySlotLabel =
          resolvedThreadType === 'review'
            ? fbAgy.reviewModelLabel
            : resolvedThreadType === 'readonly'
              ? fbAgy.readOnlyModelLabel
              : fbAgy.worktreeModelLabel;
        const agyBaselineSource =
          agySlotScope === 'project'
            ? 'settings_project'
            : !isInheritModel(agySlotVal)
              ? 'settings_global'
              : hasExplicitRawGlobalAgySlot(rawSettingsSnapshot, resolvedThreadType)
                ? 'settings_global'
                : 'default_fallback';
        modelOverrideDetail = {
          overrideValue: dispatchFields.model,
          overrideDisplay: dispatchFields.modelDisplayName,
          settingsValue: agySlotVal || 'inherit',
          settingsDisplay: agySlotLabel || formatModelDisplay(agySlotVal || 'inherit'),
          settingsSource: agyBaselineSource,
          settingsEngine: 'antigravity',
        };
      } else if (settingsDefaultEngine !== resolvedEngine) {
        const otherIsClaude = settingsDefaultEngine === 'claude';
        const otherBase = otherIsClaude
          ? resolveClaudeBaselineFallbackInfo(effectiveClaudeCfg, resolvedThreadType)
          : resolveCodexBaselineFallbackInfo(effectiveCodexCfg, resolvedThreadType);
        const otherEffort = otherIsClaude ? otherBase.effort : otherBase.reasoningEffort;
        modelOverrideDetail = {
          overrideValue: dispatchFields.model,
          overrideDisplay: dispatchFields.modelDisplayName,
          settingsValue: otherBase.model || '(default)',
          settingsDisplay: otherBase.model
            ? otherIsClaude
              ? formatClaudeModelDisplay(otherBase.model, otherEffort)
              : formatCodexModelDisplay(otherBase.model, otherEffort)
            : otherIsClaude
              ? '(Claude Code default)'
              : '(Codex CLI default)',
          settingsSource: otherBase.source,
          settingsEngine: settingsDefaultEngine,
        };
      } else if (_modelSourceMeta) {
        const formatFn = isClaudeEngine ? formatClaudeModelDisplay : formatCodexModelDisplay;
        const defaultLabel = isClaudeEngine ? '(Claude Code default)' : '(Codex CLI default)';
        const callerSlug = _modelSourceMeta.callerModel || '';
        const baseSlug = _modelSourceMeta.baselineModel || '';
        const callerEff = _modelSourceMeta.callerEffort || '';
        const baseEff = _modelSourceMeta.baselineEffort || '';
        if (callerSlug && callerSlug !== baseSlug) {
          modelOverrideDetail = {
            overrideValue: dispatchFields.model,
            overrideDisplay: dispatchFields.modelDisplayName,
            settingsValue: baseSlug || '(default)',
            settingsDisplay: baseSlug
              ? formatFn(baseSlug, baseEff, _modelSourceMeta.catalogModels)
              : defaultLabel,
            settingsSource: _modelSourceMeta.baselineSource || 'default_fallback',
            settingsEngine: resolvedEngine,
          };
        } else if (callerEff && baseEff && callerEff !== baseEff) {
          modelOverrideDetail = {
            overrideValue: `${dispatchFields.model}@${callerEff}`,
            overrideDisplay: dispatchFields.modelDisplayName,
            settingsValue: `${baseSlug}@${baseEff}`,
            settingsDisplay: formatFn(baseSlug, baseEff, _modelSourceMeta.catalogModels),
            settingsSource: _modelSourceMeta.baselineSource || 'default_fallback',
            settingsEngine: resolvedEngine,
          };
        }
      }
    }
    const settingsOverride =
      engineOverrideDetail || modelOverrideDetail
        ? {
            engineOverridden: Boolean(engineOverrideDetail),
            modelOverridden: Boolean(modelOverrideDetail),
            ...(engineOverrideDetail ? { engine: engineOverrideDetail } : {}),
            ...(modelOverrideDetail ? { model: modelOverrideDetail } : {}),
          }
        : null;

    const threadRecord = {
      ...draftThread,
      ...dispatchFields,
      engine: resolvedEngine,
      engineSource,
      modelSource: cliModelSource,
      duration: startActiveDurationTurn(null, now),
      archived: false,
      bucket: 'working',
      waitingReason: '',
    };

    seenRunningThreadIds.add(threadId);
    try {
      mutateRegistry((freshReg) => {
        if (reservedSeq > (Number(freshReg.seq) || 0)) {
          freshReg.seq = reservedSeq;
        }
        const normProjectKey = normalizeScopeKeyForMatch(key);
        if (normProjectKey && projectSeq > 0) {
          freshReg.projectSeqs = normalizeProjectSeqsMap(freshReg.projectSeqs);
          if (!freshReg.projectSeqs[normProjectKey] || projectSeq > freshReg.projectSeqs[normProjectKey]) {
            freshReg.projectSeqs[normProjectKey] = projectSeq;
          }
        }
        const freshCoord = freshReg.coordinators?.[key];
        if (freshCoord && coord?.conversationId && freshCoord.conversationId === coord.conversationId) {
          if (coord.projectId && coord.projectId !== freshCoord.projectId) {
            freshCoord.projectId = coord.projectId;
          }
          if (coord.environmentId && coord.environmentId !== freshCoord.environmentId) {
            freshCoord.environmentId = coord.environmentId;
          }
        }
        freshReg.threads[threadId] = threadRecord;
        if (validatedTask && !skipTaskLink) {
          const linkedRes = linkDispatchedThreadInReg(freshReg, validatedTask.taskKey, threadRecord, now);
          if (!linkedRes) {
            threadRecord.taskId = '';
          }
        }
      });
    } catch (saveErr) {
      if (sshSerialLock) {
        releaseClaudeSshSerialLock(sshSerialLock);
      }
      throw saveErr;
    }
    if (sshSerialLock) {
      const savedSnap = queryThreadById(openStoreDb(), threadId);
      if (savedSnap?.claude?.exitedAt || savedSnap?.runState === 'RUN_STATE_IDLE') {
        releaseClaudeSshSerialLock(sshSerialLock);
      }
    }
    const cliPermissionModeNotice = rawRequestedPermissionMode
      ? !isClaudeEngine
        ? `Requested permissionMode "${rawRequestedPermissionMode}" applies only to Claude Code Worktree threads and was ignored on engine "${resolvedEngine}".`
        : !hasRealWorktree ||
            resolvedThreadType !== 'worktree' ||
            !effectiveCreateWorktree ||
            dispatchFields.claude?.isWorktree === false
          ? `Requested permissionMode "${rawRequestedPermissionMode}" was ignored because ${!hasRealWorktree ? 'this Claude thread has no isolated Git worktree directory' : `threadType="${resolvedThreadType}"`}; forced strict readonly mode (dontAsk + Read,Grep,Glob).`
          : ''
      : '';
    const decoratedCli = decorateThreadRecord(threadRecord, loadRegistry());
    return {
      ...decoratedCli,
      engineSource,
      modelSource: cliModelSource,
      ...(settingsOverride ? { settingsOverride } : {}),
      ...(cliPermissionModeNotice ? { permissionModeNotice: cliPermissionModeNotice } : {}),
    };
  }

  let catalogModels = [];
  try {
    catalogModels = await getSelectableModels({ timeoutMs: 2500 });
  } catch {
    catalogModels = [];
  }
  const settingsLabels = currentSettingsSnapshot.labels || {};

  const callerOmittedModel = isOmittedOrDefaultModel(rawCallerModel);
  const explicitRawGlobalAgySlot = hasExplicitRawGlobalAgySlot(
    rawSettingsSnapshot,
    resolvedThreadType,
  );
  let selectedModelInput = isInheritModel(rawCallerModel) ? 'inherit' : rawCallerModel;
  let inheritedInfo = null;
  let configuredAgySlotRaw = 'inherit';
  let configuredAgySlotScope = 'global';
  let slotDroppedToFallback = false;
  if (callerOmittedModel) {
    const effective = await getEffectiveSettings({
      workspacePath,
      workspaceKey: key,
      coordinatorId: resolvedCoordId,
      conversationId: callerConvId,
      projectId: resolvedProjId,
    });
    configuredAgySlotRaw =
      (resolvedThreadType === 'review'
        ? effective.reviewModel
        : resolvedThreadType === 'readonly'
          ? effective.readOnlyModel
          : effective.worktreeModel) || 'inherit';
    configuredAgySlotScope =
      (resolvedThreadType === 'review'
        ? effective.reviewSource
        : resolvedThreadType === 'readonly'
          ? effective.readOnlySource
          : effective.worktreeSource) || 'global';
    selectedModelInput = configuredAgySlotRaw;

    if (isInheritModel(selectedModelInput)) {
      selectedModelInput = 'inherit';
    } else if (
      isOmittedOrDefaultModel(selectedModelInput) ||
      isInvalidStoredAgyToken(selectedModelInput) ||
      (/^MODEL_/i.test(selectedModelInput) && !isConcreteModelEnum(selectedModelInput))
    ) {
      selectedModelInput = 'inherit';
      slotDroppedToFallback = true;
    } else if (!isTierAlias(selectedModelInput)) {
      const slotProbe = resolveModelEntryFromCatalog(
        selectedModelInput,
        catalogModels,
        settingsLabels,
      );
      const isCrossEngineOverride = Boolean(
        rawRequestedEngine && defaultEngineForType !== 'antigravity',
      );
      if (isCrossEngineOverride) {
        const okCrossEngineModel =
          catalogModels.length > 0
            ? Boolean(slotProbe.matched)
            : isConcreteModelEnum(selectedModelInput);
        if (!okCrossEngineModel) {
          selectedModelInput = 'inherit';
          slotDroppedToFallback = true;
        }
      } else if (
        catalogModels.length > 0 &&
        !slotProbe.matched &&
        !isConcreteModelEnum(slotProbe.modelEnum)
      ) {
        selectedModelInput = 'inherit';
        slotDroppedToFallback = true;
      }
    }
  }

  if (isInheritModel(selectedModelInput)) {
    inheritedInfo = await resolveInheritedCoordinatorModel({
      coordinatorId: resolvedCoordId,
      conversationId: callerConvId,
      workspacePath,
      workspaceKey: key,
      projectId: resolvedProjId,
      reg,
      catalogModels,
      settingsLabels,
    });
    selectedModelInput = inheritedInfo.model || 'pro';
  }

  let agyModelSource = 'caller_override';
  if (callerOmittedModel) {
    if (slotDroppedToFallback) {
      agyModelSource = 'default_fallback';
    } else if (isInheritModel(configuredAgySlotRaw)) {
      if (inheritedInfo?.source && inheritedInfo.source !== 'fallback') {
        agyModelSource =
          configuredAgySlotScope === 'project'
            ? 'settings_project'
            : explicitRawGlobalAgySlot
              ? 'settings_global'
              : 'default_fallback';
      } else {
        agyModelSource = 'default_fallback';
      }
    } else {
      agyModelSource = configuredAgySlotScope === 'project' ? 'settings_project' : 'settings_global';
    }
  }

  const resolvedDispatchModel = resolveModelEntryFromCatalog(
    selectedModelInput,
    catalogModels,
    settingsLabels,
  );
  const rawNormalizedModel = resolvedDispatchModel.canonical || 'pro';
  const rawCreateModelArg = resolvedDispatchModel.createModelArg || 'pro';
  const normalizedModel =
    isInheritModel(rawNormalizedModel) || isOmittedOrDefaultModel(rawNormalizedModel)
      ? 'pro'
      : rawNormalizedModel;
  const createModelArg =
    isInheritModel(rawCreateModelArg) || isOmittedOrDefaultModel(rawCreateModelArg)
      ? 'pro'
      : rawCreateModelArg;
  const matchedCatalogModel = resolvedDispatchModel.matched || inheritedInfo?.matched || null;
  const resolvedFallbackEnum =
    (isConcreteModelEnum(matchedCatalogModel?.modelEnum) ? matchedCatalogModel.modelEnum : '') ||
    (isConcreteModelEnum(inheritedInfo?.modelEnum) ? inheritedInfo.modelEnum : '') ||
    (isConcreteModelEnum(normalizedModel) ? normalizedModel : '');
  const tierConcreteModel = isTierAlias(normalizedModel)
    ? resolveConcreteCatalogModelForTier(normalizedModel, catalogModels)
    : null;
  const tierConcreteEnum = getConcreteCatalogModelEnum(tierConcreteModel);
  const hasInvalidModelArg =
    isInvalidStoredAgyToken(createModelArg) ||
    (/^MODEL_/i.test(createModelArg) && !isConcreteModelEnum(createModelArg));
  const canSendInitialWithCustomAgentSpec =
    !isHumanDisplayLabel(createModelArg) &&
    !hasInvalidModelArg &&
    (!isTierAlias(normalizedModel) || Boolean(tierConcreteEnum));

  const tags = ['project-thread', `thread:${threadId}`, `local:${displayId}`, `group:${groupId}`];
  if (resolvedCoordId) tags.push(`coord:${resolvedCoordId}`);

  const baseCreateArgs = {
    projectId: resolvedProjId,
    environmentId: resolvedEnvId,
    title: displayTitle,
    tags,
  };
  const canFallbackToCascade =
    !isTierAlias(normalizedModel) &&
    !isHumanDisplayLabel(createModelArg) &&
    Boolean(
      matchedCatalogModel?.modelOrAlias ||
        resolvedFallbackEnum ||
        matchedCatalogModel?.modelId ||
        createModelArg,
    );

  let conv = null;
  let usedCascadePromptFallback = false;
  let usedCreateWithPromptFallback = false;
  try {
    if (!canSendInitialWithCustomAgentSpec) {
      // No safe concrete planner model available (e.g., offline/ambiguous tier): dispatch directly
      // via CreateConversation(promptText: fullPrompt) without SendUserCascadeMessage/customAgentSpec.
      conv = await createConversation({
        ...baseCreateArgs,
        model: createModelArg,
        promptText: fullPrompt,
      });
      usedCreateWithPromptFallback = true;
    } else {
      ({ conv, usedCascadePromptFallback, usedCreateWithPromptFallback } =
        await createWorkerConversationWithFallback({
          baseCreateArgs,
          createModelArg,
          fullPrompt,
          canFallbackToCascade,
        }));
    }
  } catch (createErr) {
    await rollbackFreshWorktree();
    throw createErr;
  }

  const spawnedId = conv?.id || '';
  if (!spawnedId) {
    await rollbackFreshWorktree();
    throw new Error('ConversationService/CreateConversation returned no conversation ID.');
  }

  if (!usedCreateWithPromptFallback) {
    const initialSendModelOpts = !isTierAlias(normalizedModel)
      ? !isHumanDisplayLabel(createModelArg)
        ? {
            modelOrAlias: matchedCatalogModel?.modelOrAlias,
            modelEnum: resolvedFallbackEnum,
            model: matchedCatalogModel?.modelId || createModelArg || normalizedModel,
          }
        : null
      : tierConcreteModel && tierConcreteEnum
        ? {
            modelOrAlias: tierConcreteModel.modelOrAlias || { model: tierConcreteEnum },
            modelEnum: tierConcreteEnum,
            model: tierConcreteModel.modelId || '',
          }
        : null;
    try {
      await sendUserCascadeMessage(spawnedId, fullPrompt, {
        ...(initialSendModelOpts || {}),
        ...(initialSendModelOpts ? { customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC } : {}),
      });
    } catch (sendErr) {
      try {
        await deleteConversation(spawnedId);
      } catch {
        await updateConversation(spawnedId, { archived: true }).catch(() => {});
      }
      await rollbackFreshWorktree();
      throw sendErr;
    }
  }

  try {
    await updateConversation(spawnedId, {
      title: displayTitle,
      tags,
      conversationGroupId: groupId,
    });
  } catch {
    // Optional group annotation
  }

  const now = new Date().toISOString();
  const inheritedDisplayName =
    inheritedInfo && inheritedInfo.model === normalizedModel ? inheritedInfo.displayName : '';
  const initialDisplayName = isTierAlias(normalizedModel)
    ? ''
    : sanitizeModelDisplayText(
        matchedCatalogModel?.label ||
          settingsLabels[normalizedModel] ||
          inheritedDisplayName ||
          (await resolveNonTierModelDisplay(normalizedModel, { settingsLabels })),
      );
  const initialResolvedModel =
    initialDisplayName && !isTierAlias(normalizedModel)
      ? matchedCatalogModel?.modelId || createModelArg || normalizedModel
      : '';
  const initialModelEnum =
    resolvedFallbackEnum || (!usedCreateWithPromptFallback ? tierConcreteEnum : '');
  const initialRunState = fullPrompt
    ? 'RUN_STATE_RUNNING'
    : conv?.state?.runState || 'RUN_STATE_RUNNING';
  const threadRecord = {
    ...safeExtraMeta,
    threadId,
    ...(projectSeq > 0 ? { projectSeq, localId } : {}),
    displayId,
    conversationId: spawnedId,
    coordinatorId: resolvedCoordId,
    workspaceKey: key,
    projectId: resolvedProjId,
    environmentId: resolvedEnvId,
    groupId,
    workspacePath: scope.info.workspacePath || scope.baseDir || '',
    repoRoot: effectiveRepoRoot,
    worktreePath: finalWorktreePath,
    branch: resolvedBranch,
    baseRef: startRef,
    threadType: resolvedThreadType,
    engine: 'antigravity',
    engineSource,
    modelSource: agyModelSource,
    title,
    displayTitle,
    taskPrompt,
    model: normalizedModel,
    modelDisplayName: initialDisplayName,
    resolvedModel: initialResolvedModel,
    ...(initialModelEnum ? { modelEnum: initialModelEnum } : {}),
    runState: initialRunState,
    archived: false,
    git: initialGit,
    duration:
      initialRunState === 'RUN_STATE_RUNNING'
        ? startActiveDurationTurn(null, now)
        : freezeDurationSnapshot({ totalMs: 0, currentTurnMs: 0, turns: 0, source: 'fallback' }),
    lastSummary: '',
    lastCompletedAt: '',
    notifiedCoordinatorAt: '',
    createdAt: now,
    updatedAt: now,
  };

  if (finalWorktreePath && existsSync(finalWorktreePath)) {
    syncRulesIntoWorktree({
      repoRoot: effectiveRepoRoot,
      scopeKey: key,
      worktreePath: finalWorktreePath,
      thread: threadRecord,
      taskContext: validatedTask,
    });
  }

  if (initialRunState === 'RUN_STATE_RUNNING') {
    seenRunningThreadIds.add(threadId);
  }

  mutateRegistry((freshReg) => {
    if (reservedSeq > (Number(freshReg.seq) || 0)) {
      freshReg.seq = reservedSeq;
    }
    const normProjectKey = normalizeScopeKeyForMatch(key);
    if (normProjectKey && projectSeq > 0) {
      freshReg.projectSeqs = normalizeProjectSeqsMap(freshReg.projectSeqs);
      if (!freshReg.projectSeqs[normProjectKey] || projectSeq > freshReg.projectSeqs[normProjectKey]) {
        freshReg.projectSeqs[normProjectKey] = projectSeq;
      }
    }
    const freshCoord = freshReg.coordinators?.[key];
    if (freshCoord && coord?.conversationId && freshCoord.conversationId === coord.conversationId) {
      if (coord.projectId && coord.projectId !== freshCoord.projectId) {
        freshCoord.projectId = coord.projectId;
      }
      if (coord.environmentId && coord.environmentId !== freshCoord.environmentId) {
        freshCoord.environmentId = coord.environmentId;
      }
    }
    freshReg.threads[threadId] = threadRecord;
    if (validatedTask && !skipTaskLink) {
      const linkedRes = linkDispatchedThreadInReg(freshReg, validatedTask.taskKey, threadRecord, now);
      if (!linkedRes) {
        threadRecord.taskId = '';
      }
    }
  });
  let agyModelOverrideDetail = null;
  if (agyModelSource === 'caller_override') {
    const overrideDisplayText = isInheritModel(rawCallerModel)
      ? `inherit -> ${initialDisplayName || formatModelDisplay(normalizedModel)}`
      : initialDisplayName || formatModelDisplay(normalizedModel);
    const overrideValueText = isInheritModel(rawCallerModel) ? 'inherit' : normalizedModel;
    if (settingsDefaultEngine === 'codex' || settingsDefaultEngine === 'claude') {
      const baseIsClaude = settingsDefaultEngine === 'claude';
      const cliBase = baseIsClaude
        ? resolveClaudeBaselineFallbackInfo(effectiveClaudeCfg, resolvedThreadType)
        : resolveCodexBaselineFallbackInfo(effectiveCodexCfg, resolvedThreadType);
      const cliEffort = baseIsClaude ? cliBase.effort : cliBase.reasoningEffort;
      agyModelOverrideDetail = {
        overrideValue: overrideValueText,
        overrideDisplay: overrideDisplayText,
        settingsValue: cliBase.model || '(default)',
        settingsDisplay: cliBase.model
          ? baseIsClaude
            ? formatClaudeModelDisplay(cliBase.model, cliEffort)
            : formatCodexModelDisplay(cliBase.model, cliEffort)
          : baseIsClaude
            ? '(Claude Code default)'
            : '(Codex CLI default)',
        settingsSource: cliBase.source,
        settingsEngine: settingsDefaultEngine,
      };
    } else {
      const fbEffective = buildFallbackEffectiveSettings(currentSettingsSnapshot, {
        scopeKey: key,
        workspacePath,
        reg,
        catalogModels,
      });
      const fbSlotRaw =
        (resolvedThreadType === 'review'
          ? fbEffective.reviewModel
          : resolvedThreadType === 'readonly'
            ? fbEffective.readOnlyModel
            : fbEffective.worktreeModel) || 'inherit';
      const fbSlotScope =
        (resolvedThreadType === 'review'
          ? fbEffective.reviewSource
          : resolvedThreadType === 'readonly'
            ? fbEffective.readOnlySource
            : fbEffective.worktreeSource) || 'global';
      const callerIsInherit = isInheritModel(rawCallerModel);
      const settingsIsInherit = isInheritModel(fbSlotRaw);
      if (settingsIsInherit) {
        const baselineCoordInfo =
          inheritedInfo ||
          (await resolveInheritedCoordinatorModel({
            coordinatorId: resolvedCoordId,
            conversationId: callerConvId,
            workspacePath,
            workspaceKey: key,
            projectId: resolvedProjId,
            reg,
            catalogModels,
            settingsLabels,
          }));
        const hasLiveCoord = Boolean(baselineCoordInfo?.source && baselineCoordInfo.source !== 'fallback');
        const settingsSlotSource =
          fbSlotScope === 'project'
            ? hasLiveCoord
              ? 'settings_project'
              : 'default_fallback'
            : hasLiveCoord && explicitRawGlobalAgySlot
              ? 'settings_global'
              : 'default_fallback';
        const cmpModel = baselineCoordInfo?.model || 'pro';
        const cmpEnum = baselineCoordInfo?.modelEnum || '';
        if (!callerIsInherit) {
          const sameAsInherited = isSameResolvedAgyModel(
            {
              canonical: normalizedModel,
              createModelArg,
              modelEnum: resolvedFallbackEnum || tierConcreteEnum,
            },
            {
              canonical: cmpModel,
              createModelArg: cmpModel,
              modelEnum: cmpEnum,
            },
          );
          if (!sameAsInherited) {
            agyModelOverrideDetail = {
              overrideValue: overrideValueText,
              overrideDisplay: overrideDisplayText,
              settingsValue: hasLiveCoord ? `inherit (${cmpModel})` : 'inherit (pro)',
              settingsDisplay: hasLiveCoord
                ? `Follow Coordinator (${baselineCoordInfo.displayName || formatModelDisplay(cmpModel)})`
                : 'Follow Coordinator (fallback: Gemini Pro)',
              settingsSource: settingsSlotSource,
              settingsEngine: 'antigravity',
            };
          }
        }
      } else {
        const settingsSlotSource =
          fbSlotScope === 'project' ? 'settings_project' : 'settings_global';
        const settingsEntry = resolveModelEntryFromCatalog(
          fbSlotRaw,
          catalogModels,
          settingsLabels,
        );
        const callerMatchesSettings =
          !callerIsInherit &&
          (isTierAlias(normalizedModel) === isTierAlias(settingsEntry.canonical)
            ? isSameResolvedAgyModel(
                {
                  canonical: normalizedModel,
                  createModelArg,
                  modelEnum: resolvedFallbackEnum || (isTierAlias(normalizedModel) ? '' : tierConcreteEnum),
                },
                {
                  canonical: settingsEntry.canonical,
                  createModelArg: settingsEntry.createModelArg,
                  modelEnum: settingsEntry.modelEnum,
                },
              )
            : false);
        if (!callerMatchesSettings) {
          agyModelOverrideDetail = {
            overrideValue: overrideValueText,
            overrideDisplay: overrideDisplayText,
            settingsValue: fbSlotRaw,
            settingsDisplay: settingsEntry.label || formatModelDisplay(fbSlotRaw),
            settingsSource: settingsSlotSource,
            settingsEngine: 'antigravity',
          };
        }
      }
    }
  }
  const agySettingsOverride =
    engineOverrideDetail || agyModelOverrideDetail
      ? {
          engineOverridden: Boolean(engineOverrideDetail),
          modelOverridden: Boolean(agyModelOverrideDetail),
          ...(engineOverrideDetail ? { engine: engineOverrideDetail } : {}),
          ...(agyModelOverrideDetail ? { model: agyModelOverrideDetail } : {}),
        }
      : null;

  const agyPermissionModeNotice = rawRequestedPermissionMode
    ? `Requested permissionMode "${rawRequestedPermissionMode}" applies only to Claude Code Worktree threads and was ignored on engine "antigravity".`
    : '';
  const decoratedAgy = decorateThreadRecord(threadRecord, loadRegistry());
  return {
    ...decoratedAgy,
    engineSource,
    modelSource: agyModelSource,
    ...(agySettingsOverride ? { settingsOverride: agySettingsOverride } : {}),
    ...(agyPermissionModeNotice ? { permissionModeNotice: agyPermissionModeNotice } : {}),
  };
}

export function parseLocalThreadSeqRef(raw) {
  const s = String(raw || '').trim();
  const m = /^#(\d+)$/.exec(s);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function findThreadByLocalSeqInScope(reg, scopeKey, targetSeq) {
  const seq = parsePositiveSeq(targetSeq);
  const normScope = normalizeScopeKeyForMatch(scopeKey);
  if (!seq || !normScope) return null;
  if (!reg || reg.__isDbScopeContext) {
    const db = reg?.__db || openStoreDb();
    const direct = queryThreadByProjectSeqInScope(db, normScope, seq, { includeTaskPrompt: true });
    if (direct) return direct;
    const slots = queryThreadProjectSeqSlotsInScope(db, normScope);
    const { seqByThreadId } = computeScopeProjectSeqMapFromSlots(slots);
    for (const [tid, assignedSeq] of seqByThreadId.entries()) {
      if (assignedSeq === seq) return queryThreadById(db, tid, { includeTaskPrompt: true });
    }
    return null;
  }
  if (!reg?.threads) return null;
  const { seqByThreadId } = computeScopeProjectSeqMap(reg, normScope);
  for (const [tid, assignedSeq] of seqByThreadId.entries()) {
    if (assignedSeq === seq && reg.threads[tid]) {
      return reg.threads[tid];
    }
  }
  return null;
}

function findThreadByLocalIdInScope(reg, scopeKey, rawRef) {
  const normScope = normalizeScopeKeyForMatch(scopeKey);
  const targetSeq = parseUnifiedLocalThreadSeq(rawRef);
  if (!normScope || !targetSeq) return null;
  const targetLocalId = formatLocalThreadId(targetSeq).toLowerCase();
  if (!reg || reg.__isDbScopeContext) {
    const db = reg?.__db || openStoreDb();
    const direct = queryThreadByLocalIdInScope(db, normScope, formatLocalThreadId(targetSeq), {
      includeTaskPrompt: true,
    });
    if (direct && parseUnifiedLocalThreadSeq(direct.localId) === targetSeq) {
      return direct;
    }
    const slots = queryThreadProjectSeqSlotsInScope(db, normScope);
    // 1. Prefer exact unified thr-NNN localId match (including unpadded thr-1) inside current scope
    for (const slot of slots) {
      if (parseUnifiedLocalThreadSeq(slot.local_id) === targetSeq) {
        return queryThreadById(db, slot.thread_id, { includeTaskPrompt: true });
      }
    }
    // 2. Fallback matching getThreadDisplayId / legacy global thr-NNN inside current scope
    const { seqByThreadId } = computeScopeProjectSeqMapFromSlots(slots);
    for (const slot of slots) {
      const assignedSeq = seqByThreadId.get(slot.thread_id) || parsePositiveSeq(slot.project_seq) || 0;
      const isInternal = INTERNAL_SCOPED_THREAD_ID_RE.test(slot.thread_id);
      if (isInternal) {
        const displayId = getThreadDisplayId({
          threadId: slot.thread_id,
          localId: slot.local_id,
          projectSeq: assignedSeq,
        });
        if (displayId && displayId.toLowerCase() === targetLocalId) {
          return queryThreadById(db, slot.thread_id, { includeTaskPrompt: true });
        }
      } else if (
        parseUnifiedLocalThreadSeq(slot.thread_id) === targetSeq &&
        !isUnifiedLocalThreadId(slot.local_id)
      ) {
        return queryThreadById(db, slot.thread_id, { includeTaskPrompt: true });
      }
    }
    return null;
  }
  if (!reg?.threads) return null;
  const scopeThreads = Object.values(reg.threads).filter(
    (t) => t && typeof t === 'object' && t.threadId && isSameScopeKey(t.workspaceKey, normScope),
  );
  // 1. Prefer exact unified thr-NNN localId match inside the current project scope
  for (const t of scopeThreads) {
    const tLocalSeq = parseUnifiedLocalThreadSeq(t.localId);
    if (tLocalSeq > 0 && tLocalSeq === targetSeq) {
      return t;
    }
  }
  // 2. Fallback to historical global thr-NNN threads belonging to this same project scope
  for (const t of scopeThreads) {
    const displayId = getThreadDisplayId(t);
    if (displayId && displayId.toLowerCase() === targetLocalId) {
      return t;
    }
    if (parseUnifiedLocalThreadSeq(t.threadId) === targetSeq && !isUnifiedLocalThreadId(t.localId)) {
      return t;
    }
  }
  return null;
}

function doesThreadMatchResolvedScope(
  t,
  scope,
  { explicitProjectId = '', hasExplicitPathOrKey = false } = {},
) {
  if (!t || !scope?.scopeKey) return false;
  const threadProjId =
    t.projectId && t.projectId !== 'outside-of-project' ? String(t.projectId).trim() : '';
  if (explicitProjectId && threadProjId && threadProjId !== explicitProjectId) {
    return false;
  }
  if (t.workspaceKey && isSameScopeKey(t.workspaceKey, scope.scopeKey)) {
    return true;
  }
  if (
    !hasExplicitPathOrKey &&
    scope.scopeKind === 'project' &&
    scope.projectId &&
    threadProjId &&
    threadProjId === scope.projectId
  ) {
    return true;
  }
  return false;
}

function tryFastResolveKnownScopeFromKey({
  cleanWsKey = '',
  cleanWsPath = '',
  cleanCoordId = '',
  cleanConvId = '',
  cleanProjId = '',
  reg = null,
} = {}) {
  if (!cleanWsKey || !reg) return null;
  const normKey = normalizeScopeKeyForMatch(cleanWsKey);
  if (!normKey) return null;

  const isDbCtx = Boolean(reg.__isDbScopeContext);
  const db = isDbCtx ? reg.__db || openStoreDb() : null;
  const knownCoord = lookupCoordinatorForScope(reg, { scopeKey: normKey });
  let scopeThreads = isDbCtx
    ? queryActiveThreadsByScope(db, normKey, { includeTaskPrompt: false })
    : Object.values(reg.threads || {}).filter(
        (t) => t && t.workspaceKey && isSameScopeKey(t.workspaceKey, normKey),
      );
  if (isDbCtx && !knownCoord && scopeThreads.length === 0) {
    const existence = hasAnyThreadOrDecisionInScope(db, normKey);
    if (!existence.hasThreads) return null;
    scopeThreads = queryArchivedThreadsPage(db, normKey, { limit: 10, includeTaskPrompt: false });
  }
  if (!knownCoord && scopeThreads.length === 0) {
    return null;
  }

  // If workspacePath is supplied, require it to unambiguously match the same known scope physically without spawning git
  let parsedWsPath = '';
  if (cleanWsPath) {
    parsedWsPath = parseStrictWorkspaceInput(cleanWsPath);
    if (!parsedWsPath) return null;
    const normWs = normalizeKey(parsedWsPath);
    if (!normWs || normWs === '__global__') return null;
    if (isDbCtx && scopeThreads.length === 0) {
      scopeThreads = queryArchivedThreadsPage(db, normKey, { limit: 10, includeTaskPrompt: false });
    }
    const knownPaths = new Set();
    if (isFilesystemPathKey(normKey)) knownPaths.add(normKey);
    for (const p of [knownCoord?.repoRoot, knownCoord?.workspacePath]) {
      if (p) knownPaths.add(normalizeKey(p));
    }
    for (const t of scopeThreads) {
      if (t.repoRoot) knownPaths.add(normalizeKey(t.repoRoot));
      if (t.workspacePath) knownPaths.add(normalizeKey(t.workspacePath));
      if (t.worktreePath) knownPaths.add(normalizeKey(t.worktreePath));
    }
    const matchedKnownPaths = [...knownPaths]
      .filter((kp) => kp && (isSameScopeKey(normWs, kp) || isNormalizedPathEqualOrDescendant(normWs, kp)))
      .sort((a, b) => b.length - a.length);
    if (matchedKnownPaths.length === 0) return null;
    const deepestMatchedRoot = matchedKnownPaths[0];

    // Fail-closed: require physical realpath containment and zero nested .git boundary along physical path
    if (!verifyPhysicalRootAndNoNestedGit(parsedWsPath, deepestMatchedRoot)) {
      return null;
    }

    const realWsPath = resolveRealpathOrNearestAncestor(parsedWsPath);
    const normRealWs = realWsPath ? normalizeKey(realWsPath) : '';

    // Fail-closed: if any other distinct project scope claims this lexical or physical path, fall back to full resolve
    if (hasOtherScopePathClaim(reg, normKey, normWs, normRealWs)) {
      return null;
    }
  } else if (cleanCoordId || cleanConvId) {
    const inferredConvScope = inferScopeKeyFromRegistry(
      { conversationId: cleanConvId || cleanCoordId, coordinatorId: cleanCoordId },
      reg,
    );
    if (!inferredConvScope || !isSameScopeKey(inferredConvScope, normKey)) {
      return null;
    }
  }

  if (cleanProjId) {
    if (
      normKey.startsWith('project:') &&
      normKey !== normalizeScopeKeyForMatch(`project:${cleanProjId}`)
    ) {
      return null;
    }
    if (
      knownCoord?.projectId &&
      knownCoord.projectId !== 'outside-of-project' &&
      String(knownCoord.projectId).trim() !== cleanProjId
    ) {
      return null;
    }
    const hasConflictingThreadProj = isDbCtx
      ? hasScopeProjectIdConflictInDb(db, normKey, cleanProjId)
      : scopeThreads.some(
          (t) =>
            t.projectId &&
            t.projectId !== 'outside-of-project' &&
            String(t.projectId).trim() !== cleanProjId,
        );
    if (hasConflictingThreadProj) {
      return null;
    }
  }

  const baseDir =
    knownCoord?.repoRoot ||
    knownCoord?.workspacePath ||
    scopeThreads.find((t) => t.repoRoot || t.workspacePath)?.repoRoot ||
    scopeThreads.find((t) => t.workspacePath)?.workspacePath ||
    (isFilesystemPathKey(normKey) ? uriToPath(cleanWsKey) : '');

  return {
    scopeKey: normKey,
    scopeKind: normKey.startsWith('project:')
      ? 'project'
      : normKey.startsWith('conv:')
        ? 'conversation'
        : 'workspace',
    baseDir,
    projectId:
      cleanProjId ||
      (knownCoord?.projectId && knownCoord.projectId !== 'outside-of-project'
        ? String(knownCoord.projectId).trim()
        : ''),
    projectName: knownCoord?.projectName || '',
    workspaceName: baseDir ? basename(baseDir) : '',
    scopeTitle: knownCoord?.projectName || (baseDir ? basename(baseDir) : ''),
    environmentId: knownCoord?.environmentId || '',
    label: knownCoord?.projectName || (baseDir ? basename(baseDir) : ''),
    info: {
      workspacePath: parsedWsPath || baseDir,
      repoRoot: knownCoord?.repoRoot || '',
      mainRepoRoot: knownCoord?.repoRoot || '',
      currentBranch: knownCoord?.defaultBranch || '',
    },
  };
}

/**
 * Resolves a single thread by global threadId ("thr-001"), conversationId UUID, or project-local
 * sequence ("#1"), enforcing fail-closed project scope isolation whenever scope parameters
 * are provided (or when requireScope is true / for local #N lookup).
 */
export async function resolveScopedThreadTarget({
  threadId = '',
  workspacePath = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  requireScope = false,
  reg = null,
} = {}) {
  const rawRef = String(threadId || '').trim();
  if (!rawRef) {
    throw new Error('`threadId` is required.');
  }

  const isDbCtx = !reg || Boolean(reg.__isDbScopeContext);
  const db = isDbCtx ? reg?.__db || openStoreDb() : null;
  const activeReg = reg || { __isDbScopeContext: true, __db: db, coordinators: {} };
  const cleanWsKey = String(workspaceKey || '').trim();
  const cleanWsPath = String(workspacePath || '').trim();
  const cleanCoordId = String(coordinatorId || '').trim();
  const cleanConvId = String(conversationId || '').trim();
  const rawProjId = String(projectId || '').trim();
  const cleanProjId = rawProjId && rawProjId !== 'outside-of-project' ? rawProjId : '';
  const hasScope = Boolean(
    cleanWsKey || cleanWsPath || cleanCoordId || cleanConvId || rawProjId,
  );

  if (requireScope && !hasScope) {
    throw new Error(
      `Project scope is required (fail-closed) for thread "${rawRef}": provide workspacePath, coordinatorId, conversationId, or projectId (or explicitly pass scope: "*" for unscoped global threadId access).`,
    );
  }

  let scope = null;
  if (hasScope) {
    if (cleanWsKey) {
      scope = tryFastResolveKnownScopeFromKey({
        cleanWsKey,
        cleanWsPath,
        cleanCoordId,
        cleanConvId,
        cleanProjId,
        reg: activeReg,
      });
    }
    if (!scope && (cleanWsPath || cleanCoordId || cleanConvId || cleanProjId)) {
      scope = await resolveProjectScope({
        workspacePath: cleanWsPath,
        conversationId: cleanConvId || cleanCoordId,
        coordinatorId: cleanCoordId,
        projectId: cleanProjId,
        reg: activeReg,
      });
    }
    if ((!scope || !scope.scopeKey) && cleanWsKey) {
      const normKey = normalizeScopeKeyForMatch(cleanWsKey);
      scope = {
        scopeKey: normKey,
        scopeKind: normKey.startsWith('project:')
          ? 'project'
          : normKey.startsWith('conv:')
            ? 'conversation'
            : 'workspace',
        baseDir: isFilesystemPathKey(normKey) ? cleanWsKey : '',
        projectId: cleanProjId,
        projectName: '',
        workspaceName: '',
        scopeTitle: '',
        environmentId: '',
        label: '',
        info: { workspacePath: '', repoRoot: '', mainRepoRoot: '', currentBranch: '' },
      };
    }
    if (!scope?.scopeKey) {
      throw new Error(
        `Unable to resolve project scope for thread "${rawRef}" (fail-closed).`,
      );
    }
  }

  const localSeq = parseLocalThreadSeqRef(rawRef);
  if (localSeq > 0) {
    if (!hasScope || !scope?.scopeKey) {
      throw new Error(
        `Project scope (workspacePath, coordinatorId, projectId, or conversationId) is required when referencing a thread by project-local sequence "${rawRef}".`,
      );
    }
    let matched = findThreadByLocalSeqInScope(activeReg, scope.scopeKey, localSeq);
    if (!matched && scope.scopeKind === 'project' && scope.projectId && !cleanWsPath && !cleanWsKey) {
      const projScopeKeys = isDbCtx
        ? new Set(
            queryDistinctScopesByProjectIdInDb(db, scope.projectId)
              .map((wk) => normalizeScopeKeyForMatch(wk))
              .filter(Boolean),
          )
        : new Set(
            Object.values(activeReg.threads || {})
              .filter((x) => x && x.projectId === scope.projectId && x.workspaceKey)
              .map((x) => normalizeScopeKeyForMatch(x.workspaceKey))
              .filter(Boolean),
          );
      if (projScopeKeys.size === 1) {
        matched = findThreadByLocalSeqInScope(activeReg, [...projScopeKeys][0], localSeq);
      }
    }
    if (!matched) {
      throw new Error(`Thread not found in project scope "${scope.scopeKey}": ${rawRef}`);
    }
    if (
      !doesThreadMatchResolvedScope(matched, scope, {
        explicitProjectId: cleanProjId,
        hasExplicitPathOrKey: Boolean(cleanWsPath || cleanWsKey),
      })
    ) {
      throw new Error(
        `Cross-project access denied: thread "${matched.threadId}" belongs to a different project scope than "${scope.scopeKey}".`,
      );
    }
    return { thread: matched, scope, reg: activeReg, resolvedBy: 'localSeq' };
  }

  // Project-local thr-NNN lookup (prioritizes current scope's localId/displayId before global fallback)
  if (hasScope && scope?.scopeKey && isUnifiedLocalThreadId(rawRef)) {
    let matchedLocal = findThreadByLocalIdInScope(activeReg, scope.scopeKey, rawRef);
    if (
      !matchedLocal &&
      scope.scopeKind === 'project' &&
      scope.projectId &&
      !cleanWsPath &&
      !cleanWsKey
    ) {
      const projScopeKeys = isDbCtx
        ? new Set(
            queryDistinctScopesByProjectIdInDb(db, scope.projectId)
              .map((wk) => normalizeScopeKeyForMatch(wk))
              .filter(Boolean),
          )
        : new Set(
            Object.values(activeReg.threads || {})
              .filter((x) => x && x.projectId === scope.projectId && x.workspaceKey)
              .map((x) => normalizeScopeKeyForMatch(x.workspaceKey))
              .filter(Boolean),
          );
      if (projScopeKeys.size === 1) {
        matchedLocal = findThreadByLocalIdInScope(activeReg, [...projScopeKeys][0], rawRef);
      }
    }
    if (matchedLocal) {
      if (
        !doesThreadMatchResolvedScope(matchedLocal, scope, {
          explicitProjectId: cleanProjId,
          hasExplicitPathOrKey: Boolean(cleanWsPath || cleanWsKey),
        })
      ) {
        throw new Error(
          `Cross-project access denied: thread "${matchedLocal.threadId}" belongs to a different project scope than "${scope.scopeKey}".`,
        );
      }
      return { thread: matchedLocal, scope, reg: activeReg, resolvedBy: 'localId' };
    }
  }

  const t = findThreadInRegistry(activeReg, rawRef);
  if (!t) {
    if (!hasScope && isUnifiedLocalThreadId(rawRef)) {
      const targetSeq = parseUnifiedLocalThreadSeq(rawRef);
      const existsAsScopedLocal = isDbCtx
        ? hasThreadWithLocalSeqGloballyInDb(db, targetSeq)
        : Object.values(activeReg.threads || {}).some(
            (x) => x && parseUnifiedLocalThreadSeq(x.localId) === targetSeq,
          );
      if (existsAsScopedLocal) {
        throw new Error(
          `Project scope (workspacePath, coordinatorId, projectId, or conversationId) is required when referencing a thread by project-local ID "${rawRef}".`,
        );
      }
    }
    if (hasScope && scope?.scopeKey && isUnifiedLocalThreadId(rawRef)) {
      throw new Error(`Thread not found in project scope "${scope.scopeKey}": ${rawRef}`);
    }
    throw new Error(`Thread not found: ${rawRef}`);
  }

  if (hasScope) {
    if (
      !doesThreadMatchResolvedScope(t, scope, {
        explicitProjectId: cleanProjId,
        hasExplicitPathOrKey: Boolean(cleanWsPath || cleanWsKey),
      })
    ) {
      throw new Error(
        `Cross-project access denied: thread "${t.threadId}" belongs to a different project scope than "${scope.scopeKey}".`,
      );
    }
  }

  return {
    thread: t,
    scope,
    reg: activeReg,
    resolvedBy: activeReg.threads?.[rawRef] ? 'threadId' : 'conversationId',
  };
}

function isLsConversationNotFoundError(err) {
  const msg = String(err?.message || err || '');
  if (!msg) return false;
  if (
    /404\s+page\s+not\s+found|unimplemented|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|not\s+available\s+yet|\bHTTP\s+(?:401|403|5\d\d)\b/i.test(
      msg,
    )
  ) {
    return false;
  }
  return /\bHTTP\s+404\b|conversation(?:_id)?\s+not\s+found|cascade(?:_id)?\s+not\s+found|\bnot_found\b/i.test(
    msg,
  );
}

async function syncSingleThreadRecord(
  t,
  reg,
  {
    coordinator = null,
    becameArchivedIds = null,
    pendingAutoSyncIds = null,
    finalizeDossierRefreshIds = null,
    skipGitInspect = false,
  } = {},
) {
  let dirty = false;
  const isDossierRefresh = isTaskDossierRefreshThread(t);
  const prevArchived = Boolean(t.archived);
  const wasRunning = t.runState === 'RUN_STATE_RUNNING' || seenRunningThreadIds.has(t.threadId);
  if (t.runState === 'RUN_STATE_RUNNING') {
    seenRunningThreadIds.add(t.threadId);
  }

  const syncEngine = getThreadEngineType(t);
  if (syncEngine === 'codex' || syncEngine === 'claude') {
    const isClaudeEngine = syncEngine === 'claude';
    const stateKey = isClaudeEngine ? 'claude' : 'codex';
    const cliAdapter = isClaudeEngine ? getDefaultClaudeAdapter() : getDefaultCodexAdapter();
    let syncOut = cliAdapter.syncStatus(t);
    if (syncOut.dirty) dirty = true;
    let clearedCancelByNewTurn = false;
    if (
      t.canceledAt &&
      (hasNewUserTurnAfterCancel(t, syncOut.liveAct) || hasPendingUserAfterCancel(t))
    ) {
      clearManualCancelFieldsInRecord(
        t,
        syncOut.liveAct?.latestUserStepAt || new Date().toISOString(),
      );
      clearedCancelByNewTurn = true;
      dirty = true;
      syncOut = cliAdapter.syncStatus(t);
    }

    const cliJustTransitionedToIdle = Boolean(wasRunning && t.runState === 'RUN_STATE_IDLE');
    const cliJustArchived = Boolean(!prevArchived && t.archived === true);
    const cliForceGitRefresh = cliJustTransitionedToIdle || cliJustArchived;
    if (t.worktreePath && (!skipGitInspect || cliForceGitRefresh)) {
      const cliGitMaxAgeMs = cliForceGitRefresh
        ? 0
        : t.runState === 'RUN_STATE_RUNNING' || Boolean(t.hasPendingBgTask)
          ? 6000
          : 25_000;
      const gitInfo = await inspectWorktreeGit(t.worktreePath, {
        baseRef: t.baseRef,
        defaultBranch: resolveThreadCoordDefaultBranch(t, reg),
        repoRoot: t.repoRoot || coordinator?.repoRoot || '',
        maxAgeMs: cliGitMaxAgeMs,
      });
      if (JSON.stringify(gitInfo) !== JSON.stringify(t.git)) {
        t.git = gitInfo;
        dirty = true;
      }
    }

    const liveAct = syncOut.liveAct;
    const prevBucket = t.bucket || '';
    const prevStepsKey = JSON.stringify([t.stepsProgress || null, t.stepsList || null]);
    const isActivelyWorking = !t.archived && t.runState === 'RUN_STATE_RUNNING';
    if (isActivelyWorking) {
      seenRunningThreadIds.add(t.threadId);
    }
    t.hasPendingBgTask = false;
    t.activeTool = isActivelyWorking ? liveAct.activeTool || '' : '';
    t.activeToolObj = isActivelyWorking ? liveAct.activeToolObj || null : null;
    t.stepsProgress = liveAct.stepsProgress || null;
    t.stepsList = liveAct.stepsList || null;
    t.toolStepCount = liveAct.toolStepCount || 0;
    const nextStepsKey = JSON.stringify([t.stepsProgress, t.stepsList]);

    if (!t.archived) {
      const nextDuration = computeThreadDuration(t, { isRunning: isActivelyWorking });
      if (nextDuration) {
        if (!isSameDurationForPersist(t.duration || null, nextDuration)) {
          dirty = true;
        }
        t.duration = nextDuration;
      }
    } else if (!prevArchived && t.archived === true) {
      const archivedNow = t.updatedAt || new Date().toISOString();
      const frozenCliDur = freezeDurationSnapshot(
        computeThreadDuration(
          { ...t, archived: false },
          { isRunning: false, nowMs: Date.parse(archivedNow) || Date.now() },
        ) || t.duration || null,
      );
      if (frozenCliDur) {
        t.duration = frozenCliDur;
        dirty = true;
      }
    }

    const { bucket, waitingReason } = computeThreadBucket(t, liveAct);
    t.bucket = bucket;
    t.waitingReason = waitingReason;
    if (prevBucket !== t.bucket || prevStepsKey !== nextStepsKey) {
      dirty = true;
    }

    const cliStateObj = t[stateKey];
    const cliProcessRunning = isClaudeEngine
      ? isClaudeThreadProcessRunning(t)
      : isCodexThreadProcessRunning(t);
    if (isDossierRefresh) {
      const cliFinished =
        (!t.archived || (!prevArchived && t.dossierRefreshStatus === 'running')) &&
        (t.runState === 'RUN_STATE_IDLE' ||
          Boolean(cliStateObj?.abnormalExit) ||
          !cliProcessRunning);
      if (cliFinished) {
        if (finalizeDossierRefreshIds) {
          finalizeDossierRefreshIds.push(t.threadId);
        } else if (pendingAutoSyncIds) {
          pendingAutoSyncIds.push(t.threadId);
        } else {
          if (dirty) {
            const dbForFlush = reg?.__db || openStoreDb();
            updateThreadFieldsOptimistic(
              dbForFlush,
              t.threadId,
              (freshT) => {
                applySyncedThreadFieldsToFresh(freshT, t, '', t.canceledAt || '', '', t.updatedAt || '');
                if (t[stateKey]) freshT[stateKey] = { ...(freshT[stateKey] || {}), ...t[stateKey] };
                return freshT;
              },
              { nowIso: new Date().toISOString() },
            );
            dirty = false;
          }
          await finalizeTaskDossierRefreshThread({
            threadId: t.threadId,
            exitCode: cliStateObj?.exitCode ?? null,
            exitSignal: cliStateObj?.exitSignal || '',
            canceled: Boolean(t.canceledAt),
          }).catch(() => {});
        }
      }
      seenRunningThreadIds.delete(t.threadId);
      return dirty;
    }

    const suppressedByRebindBaseline = isSuppressedByRebindBaseline(t, {
      stepIndex: liveAct.lastStepIndex,
    });
    const suppressedByManualCancel = isSuppressedByManualCancel(t, liveAct);
    if (
      pendingAutoSyncIds &&
      !t.archived &&
      t.runState === 'RUN_STATE_IDLE' &&
      !cliStateObj?.abnormalExit &&
      !liveAct.hasTurnError &&
      liveAct.lastStepIndex >= 0 &&
      !suppressedByRebindBaseline &&
      !suppressedByManualCancel &&
      t.lastSyncedStepIndex !== liveAct.lastStepIndex &&
      (wasRunning ||
        clearedCancelByNewTurn ||
        Boolean(cliStateObj?.exitedAt) ||
        (t.createdAt && t.createdAt >= PROCESS_BOOT_ISO))
    ) {
      pendingAutoSyncIds.push(t.threadId);
    } else if (
      t.runState === 'RUN_STATE_IDLE' &&
      (t.lastSyncedStepIndex === liveAct.lastStepIndex || suppressedByManualCancel)
    ) {
      seenRunningThreadIds.delete(t.threadId);
    }

    if (
      isClaudeEngine &&
      t.runState === 'RUN_STATE_IDLE' &&
      !cliProcessRunning &&
      t.claude?.transport === 'ssh' &&
      t.claude?.ssh?.serialLockKey
    ) {
      releaseClaudeSshSerialLock({
        hostKey: t.claude.ssh.serialLockKey,
        claimToken: t.claude.ssh.serialLockToken || '',
      });
    }

    return dirty;
  }

  let clearedCancelByNewTurn = false;
  let lsConversationMissing = false;
  try {
    const live = await getConversation(t.conversationId);
    const conv = live?.conversation || live;
    if (t.canceledAt) {
      const preAct = peekLiveActivity(t.conversationId, {
        runState: conv?.state?.runState || t.runState,
        canceledAt: t.canceledAt,
        bgTasksKilledAt: t.bgTasksKilledAt || '',
      });
      const clearViaLiveRunning = Boolean(
        conv?.state?.runState === 'RUN_STATE_RUNNING' &&
          shouldClearManualCancelOnLiveRunning(t, conv, preAct),
      );
      const clearViaNewUserTurn = Boolean(
        hasNewUserTurnAfterCancel(t, preAct) || hasPendingUserAfterCancel(t),
      );
      if (clearViaLiveRunning || clearViaNewUserTurn) {
        clearManualCancelFieldsInRecord(
          t,
          preAct?.latestUserStepAt || conv?.state?.updateTime || new Date().toISOString(),
        );
        clearedCancelByNewTurn = clearViaNewUserTurn;
        dirty = true;
      }
    }
    const suppressStaleRunningAfterCancel = Boolean(
      t.canceledAt && conv?.state?.runState === 'RUN_STATE_RUNNING',
    );
    if (
      conv?.state?.runState &&
      conv.state.runState !== t.runState &&
      !suppressStaleRunningAfterCancel
    ) {
      if (conv.state.runState === 'RUN_STATE_RUNNING') {
        seenRunningThreadIds.add(t.threadId);
      }
      t.runState = conv.state.runState;
      if (conv.state.runState === 'RUN_STATE_IDLE' && !t.canceledAt) {
        t.lastCompletedAt = new Date().toISOString();
      }
      dirty = true;
    }
    if (clearedCancelByNewTurn && t.runState === 'RUN_STATE_IDLE') {
      const resumedCompletedAt = conv?.state?.updateTime || new Date().toISOString();
      if (!t.lastCompletedAt || resumedCompletedAt > t.lastCompletedAt) {
        t.lastCompletedAt = resumedCompletedAt;
        dirty = true;
      }
    }
    if (conv?.state?.summary && !t.lastSummary) {
      t.lastSummary = conv.state.summary;
      dirty = true;
    }
    if (typeof conv?.annotations?.archived === 'boolean' && conv.annotations.archived !== t.archived) {
      t.archived = conv.annotations.archived;
      if (!t.archived) {
        t.archivedAt = '';
      } else if (!t.archivedAt) {
        t.archivedAt = conv?.state?.updateTime || new Date().toISOString();
      }
      dirty = true;
      if (!prevArchived && t.archived === true && t.worktreePath && becameArchivedIds) {
        becameArchivedIds.add(t.threadId);
      }
    }
    if (!t.projectId && conv?.metadata?.projectId && conv.metadata.projectId !== 'outside-of-project') {
      t.projectId = conv.metadata.projectId;
      dirty = true;
    }
    if (conv?.state?.updateTime) {
      t.updatedAt = conv.state.updateTime;
    }
  } catch (getConvErr) {
    if (isDossierRefresh && isLsConversationNotFoundError(getConvErr)) {
      lsConversationMissing = true;
      t.runState = 'RUN_STATE_IDLE';
      t.hasPendingBgTask = false;
      t.activeTool = '';
      t.activeToolObj = null;
      t.bucket = 'idle';
      t.waitingReason = '';
      t.dossierErrorCode = 'conversation_not_found';
      t.dossierError =
        'Background dossier refresh conversation no longer exists in Language Server (HTTP 404).';
      dirty = true;
    }
    if (t.canceledAt) {
      const offlineAct = peekLiveActivity(t.conversationId, {
        runState: t.runState,
        canceledAt: t.canceledAt,
        bgTasksKilledAt: t.bgTasksKilledAt || '',
      });
      if (hasNewUserTurnAfterCancel(t, offlineAct) || hasPendingUserAfterCancel(t)) {
        clearManualCancelFieldsInRecord(
          t,
          offlineAct?.latestUserStepAt || new Date().toISOString(),
        );
        clearedCancelByNewTurn = true;
        dirty = true;
      }
    }
  }

  const liveAct = peekLiveActivity(t.conversationId, {
    runState: t.runState,
    canceledAt: t.canceledAt || '',
    bgTasksKilledAt: t.bgTasksKilledAt || '',
  });
  const justTransitionedToIdle = Boolean(
    (wasRunning || Boolean(t.hasPendingBgTask)) &&
      t.runState === 'RUN_STATE_IDLE' &&
      !liveAct.hasPendingBgTask,
  );
  const justArchived = Boolean(!prevArchived && t.archived === true);
  const forceGitRefresh = justTransitionedToIdle || justArchived;
  if (t.worktreePath && (!skipGitInspect || forceGitRefresh)) {
    const gitMaxAgeMs = forceGitRefresh
      ? 0
      : t.runState === 'RUN_STATE_RUNNING' ||
          Boolean(t.hasPendingBgTask) ||
          Boolean(liveAct.hasPendingBgTask)
        ? 6000
        : 25_000;
    const gitInfo = await inspectWorktreeGit(t.worktreePath, {
      baseRef: t.baseRef,
      defaultBranch: resolveThreadCoordDefaultBranch(t, reg),
      repoRoot: t.repoRoot || coordinator?.repoRoot || '',
      maxAgeMs: gitMaxAgeMs,
    });
    if (JSON.stringify(gitInfo) !== JSON.stringify(t.git)) {
      t.git = gitInfo;
      dirty = true;
    }
  }
  const prevHasPendingBgTask = Boolean(t.hasPendingBgTask);
  const prevActiveTool = t.activeTool || '';
  const prevBucket = t.bucket || '';
  const prevStepsKey = JSON.stringify([t.stepsProgress || null, t.stepsList || null]);
  const wasWorking =
    wasRunning || prevHasPendingBgTask || prevBucket === 'working' || clearedCancelByNewTurn;
  const isActivelyWorking =
    !t.archived && (t.runState === 'RUN_STATE_RUNNING' || Boolean(liveAct.hasPendingBgTask));
  if (isActivelyWorking) {
    seenRunningThreadIds.add(t.threadId);
  }
  t.hasPendingBgTask = Boolean(liveAct.hasPendingBgTask);
  t.activeTool = isActivelyWorking ? liveAct.activeTool || '' : '';
  t.activeToolObj = isActivelyWorking ? liveAct.activeToolObj || null : null;
  t.stepsProgress = liveAct.stepsProgress || null;
  t.stepsList = liveAct.stepsList || null;
  t.toolStepCount = liveAct.toolStepCount || 0;
  const nextStepsKey = JSON.stringify([t.stepsProgress, t.stepsList]);

  if (!t.archived) {
    const nextDuration = computeThreadDuration(t, { isRunning: isActivelyWorking });
    if (nextDuration) {
      if (!isSameDurationForPersist(t.duration || null, nextDuration)) {
        dirty = true;
      }
      t.duration = nextDuration;
    }
  } else if (!prevArchived && t.archived === true) {
    const nativeArchivedNow = t.updatedAt || new Date().toISOString();
    if (!t.archivedAt) t.archivedAt = nativeArchivedNow;
    const wasRunningOnNativeArchive =
      t.runState === 'RUN_STATE_RUNNING' || Boolean(liveAct.hasPendingBgTask);
    if (t.runState === 'RUN_STATE_RUNNING') {
      t.runState = 'RUN_STATE_IDLE';
      if (!t.lastCompletedAt) t.lastCompletedAt = nativeArchivedNow;
    }
    let frozenNativeDur = null;
    try {
      frozenNativeDur = freezeDurationSnapshot(
        extractTranscriptDuration(t.conversationId, {
          fallbackCreatedAt: t.createdAt || '',
          fallbackCompletedAt: t.lastCompletedAt || t.updatedAt || nativeArchivedNow,
          isRunning: wasRunningOnNativeArchive,
          nowMs: Date.parse(nativeArchivedNow) || Date.now(),
          pendingTurnStartedAt: getLatestPendingTurnStartedAt(t),
        }),
      );
    } catch {
      frozenNativeDur = null;
    }
    if (!frozenNativeDur && t.duration) {
      frozenNativeDur = freezeDurationSnapshot(t.duration);
    }
    if (frozenNativeDur) {
      t.duration = frozenNativeDur;
    }
    seenRunningThreadIds.delete(t.threadId);
    dirty = true;
  }

  if (liveAct.lastSummary && !isActivelyWorking) {
    if (
      (!t.lastSummary || t.lastSyncedStepIndex !== liveAct.lastStepIndex) &&
      t.lastSummary !== liveAct.lastSummary
    ) {
      t.lastSummary = liveAct.lastSummary;
      dirty = true;
    }
  }

  // Compute attention-first 3-state triage bucket: 'working' | 'waiting' | 'idle'
  const { bucket, waitingReason } = computeThreadBucket(t, liveAct);
  t.bucket = bucket;
  t.waitingReason = waitingReason;

  if (
    prevHasPendingBgTask !== t.hasPendingBgTask ||
    prevActiveTool !== t.activeTool ||
    prevBucket !== t.bucket ||
    prevStepsKey !== nextStepsKey
  ) {
    dirty = true;
  }

  // 0ms immediate finalization for internal background task dossier refresh threads
  if (isDossierRefresh) {
    const agyFinished =
      (!t.archived || (!prevArchived && t.dossierRefreshStatus === 'running')) &&
      (lsConversationMissing || (t.runState === 'RUN_STATE_IDLE' && !liveAct.hasPendingBgTask));
    if (agyFinished) {
      if (finalizeDossierRefreshIds) {
        finalizeDossierRefreshIds.push(t.threadId);
      } else if (pendingAutoSyncIds) {
        pendingAutoSyncIds.push(t.threadId);
      } else {
        if (dirty) {
          const dbForFlush = reg?.__db || openStoreDb();
          updateThreadFieldsOptimistic(
            dbForFlush,
            t.threadId,
            (freshT) => {
              applySyncedThreadFieldsToFresh(freshT, t, '', t.canceledAt || '', '', t.updatedAt || '');
              return freshT;
            },
            { nowIso: new Date().toISOString() },
          );
          dirty = false;
        }
        await finalizeTaskDossierRefreshThread({
          threadId: t.threadId,
          canceled: Boolean(t.canceledAt),
          forcedErrorCode:
            t.dossierErrorCode === 'conversation_not_found' ? 'conversation_not_found' : '',
          forcedError: t.dossierError || '',
        }).catch(() => {});
      }
    }
    if (t.runState === 'RUN_STATE_IDLE' && !liveAct.hasPendingBgTask) {
      seenRunningThreadIds.delete(t.threadId);
    }
    return dirty;
  }

  // Backup auto-sync reconciler if a running thread finished after boot and Stop hook hasn't pushed yet
  const suppressedByRebindBaseline =
    Number.isInteger(t.reboundBaselineStepIndex) &&
    liveAct.lastStepIndex <= t.reboundBaselineStepIndex;
  const suppressedByManualCancel = isSuppressedByManualCancel(t, liveAct);
  if (
    pendingAutoSyncIds &&
    !t.archived &&
    t.runState === 'RUN_STATE_IDLE' &&
    !liveAct.hasPendingBgTask &&
    liveAct.lastStepIndex >= 0 &&
    !suppressedByRebindBaseline &&
    !suppressedByManualCancel &&
    t.lastSyncedStepIndex !== liveAct.lastStepIndex &&
    (wasWorking || (t.createdAt && t.createdAt >= PROCESS_BOOT_ISO))
  ) {
    const finishedMs = Date.parse(t.lastCompletedAt || t.updatedAt || '') || Date.now();
    if (Date.now() - finishedMs >= 8000) {
      pendingAutoSyncIds.push(t.threadId);
    }
  } else if (
    t.runState === 'RUN_STATE_IDLE' &&
    !liveAct.hasPendingBgTask &&
    (t.lastSyncedStepIndex === liveAct.lastStepIndex || suppressedByManualCancel)
  ) {
    seenRunningThreadIds.delete(t.threadId);
  }

  return dirty;
}

const MANUAL_CANCEL_FALLBACK_GRACE_MS = 10_000;

export function clearManualCancelFieldsInRecord(t, clearedAt = new Date().toISOString()) {
  if (!t || typeof t !== 'object') return '';
  const prevCleared = String(t.cancelClearedAt || '');
  const prevCanceled = String(t.canceledAt || '');
  let nextCleared = String(clearedAt || new Date().toISOString());
  if (prevCanceled && nextCleared <= prevCanceled) {
    const baseMs = Date.parse(prevCanceled);
    nextCleared = Number.isFinite(baseMs)
      ? new Date(baseMs + 1).toISOString()
      : `${prevCanceled}!`;
  }
  if (prevCleared && prevCleared > nextCleared) {
    nextCleared = prevCleared;
  }
  delete t.canceledAt;
  delete t.canceledStepIndex;
  t.cancelClearedAt = nextCleared;
  if (!t.updatedAt || nextCleared > t.updatedAt) {
    t.updatedAt = nextCleared;
  }
  return nextCleared;
}

function hasPendingUserAfterCancel(t) {
  if (!t?.canceledAt || !Array.isArray(t.pendingUserMessages)) return false;
  const canceledMs = Date.parse(t.canceledAt);
  return t.pendingUserMessages.some((pm) => {
    if (!pm?.createdAt) return false;
    const pmMs = Date.parse(pm.createdAt);
    return Number.isFinite(pmMs) && Number.isFinite(canceledMs)
      ? pmMs > canceledMs
      : String(pm.createdAt) > String(t.canceledAt);
  });
}

export function hasNewUserTurnAfterCancel(t, signal = null) {
  if (!t?.canceledAt) return false;
  const eng = getThreadEngineType(t);
  const sig =
    signal ||
    (eng === 'codex'
      ? extractCodexThreadCompletion(t, { overrideEventsPath: getCodexEventsPath(t) })
      : eng === 'claude'
        ? extractClaudeThreadCompletion(t, { overrideEventsPath: getClaudeEventsPath(t) })
        : extractThreadCompletion(t.conversationId, '', {
            canceledAt: t.canceledAt,
            bgTasksKilledAt: t.bgTasksKilledAt || '',
          }));
  const latestUserIdx = Number.isInteger(sig?.latestUserStepIndex) ? sig.latestUserStepIndex : -1;
  const latestUserAt = String(sig?.latestUserStepAt || '').trim();
  const canceledMs = Date.parse(t.canceledAt);
  const userMs = latestUserAt ? Date.parse(latestUserAt) : NaN;
  if (Number.isFinite(userMs) && Number.isFinite(canceledMs) && userMs > canceledMs) {
    return true;
  }
  if (
    Number.isInteger(t.canceledStepIndex) &&
    t.canceledStepIndex >= 0 &&
    latestUserIdx > t.canceledStepIndex
  ) {
    if (Number.isFinite(userMs) && Number.isFinite(canceledMs) && userMs <= canceledMs) {
      return false;
    }
    return true;
  }
  return false;
}

function shouldClearManualCancelOnLiveRunning(t, conv, liveAct = null) {
  if (!t?.canceledAt) return false;
  if (conv?.state?.runState !== 'RUN_STATE_RUNNING') return false;
  if (hasPendingUserAfterCancel(t) || hasNewUserTurnAfterCancel(t, liveAct)) {
    return true;
  }
  const canceledMs = Date.parse(t.canceledAt);
  const convUpdateMs = Date.parse(conv?.state?.updateTime || '');
  if (
    Number.isFinite(convUpdateMs) &&
    Number.isFinite(canceledMs) &&
    convUpdateMs > canceledMs + MANUAL_CANCEL_FALLBACK_GRACE_MS
  ) {
    return true;
  }
  return Number.isFinite(canceledMs) && Date.now() - canceledMs > MANUAL_CANCEL_FALLBACK_GRACE_MS;
}

function applySyncedThreadFieldsToFresh(
  freshT,
  syncedT,
  initialPendingAt,
  initialCanceledAt = '',
  initialRunState = '',
  initialUpdatedAt = '',
) {
  const wasArchivedOnDisk = Boolean(freshT.archived);
  const freshPendingAt = freshT.pendingModelSwitch?.requestedAt || '';
  const hasConcurrentNewSwitch = Boolean(freshPendingAt && freshPendingAt !== initialPendingAt);
  const freshCanceledAt = String(freshT.canceledAt || '');
  const concurrentlyCanceled = Boolean(
    freshCanceledAt &&
      freshCanceledAt !== String(initialCanceledAt || '') &&
      (!syncedT.canceledAt || freshCanceledAt > String(syncedT.canceledAt || '')),
  );
  const concurrentlyRestartedFromCancel = Boolean(
    initialCanceledAt && !freshCanceledAt && freshT.runState === 'RUN_STATE_RUNNING',
  );
  const hasInitialSnapshot = Boolean(initialRunState || initialUpdatedAt);
  const concurrentlyRestarted = Boolean(
    !wasArchivedOnDisk &&
      freshT.runState === 'RUN_STATE_RUNNING' &&
      syncedT.runState !== 'RUN_STATE_RUNNING' &&
      (hasInitialSnapshot
        ? initialRunState !== 'RUN_STATE_RUNNING' ||
          (freshT.updatedAt && initialUpdatedAt && freshT.updatedAt > initialUpdatedAt)
        : freshT.updatedAt && (!syncedT.updatedAt || freshT.updatedAt > syncedT.updatedAt)),
  );
  const concurrentlyArchived = Boolean(wasArchivedOnDisk && !syncedT.archived);

  if (initialPendingAt && !syncedT.pendingModelSwitch && freshPendingAt === initialPendingAt) {
    delete freshT.pendingModelSwitch;
  }
  if (
    syncedT.cancelClearedAt &&
    (!freshT.cancelClearedAt || syncedT.cancelClearedAt > freshT.cancelClearedAt)
  ) {
    freshT.cancelClearedAt = syncedT.cancelClearedAt;
  }
  if (
    syncedT.bgTasksKilledAt &&
    (!freshT.bgTasksKilledAt || syncedT.bgTasksKilledAt > freshT.bgTasksKilledAt)
  ) {
    freshT.bgTasksKilledAt = syncedT.bgTasksKilledAt;
  }
  if (initialCanceledAt && !syncedT.canceledAt && freshCanceledAt === initialCanceledAt) {
    clearManualCancelFieldsInRecord(freshT, syncedT.cancelClearedAt || new Date().toISOString());
  }
  if (
    !concurrentlyArchived &&
    !hasConcurrentNewSwitch &&
    !concurrentlyCanceled &&
    !concurrentlyRestartedFromCancel &&
    !concurrentlyRestarted
  ) {
    freshT.runState = syncedT.runState;
  }
  if (
    syncedT.lastCompletedAt &&
    (!freshT.lastCompletedAt || syncedT.lastCompletedAt > freshT.lastCompletedAt)
  ) {
    freshT.lastCompletedAt = syncedT.lastCompletedAt;
  }
  if (syncedT.lastSummary) {
    freshT.lastSummary = syncedT.lastSummary;
  } else if (
    String(freshT.lastSummary || '').startsWith('[Codex 异常退出]') &&
    !syncedT.codex?.abnormalExit
  ) {
    freshT.lastSummary = '';
  }
  if (concurrentlyArchived) {
    freshT.archived = true;
    if (!freshT.archivedAt) {
      freshT.archivedAt = syncedT.archivedAt || new Date().toISOString();
    }
  } else if (syncedT.archived && concurrentlyRestarted) {
    freshT.archived = false;
    freshT.archivedAt = '';
  } else {
    freshT.archived = syncedT.archived;
    if (!syncedT.archived) {
      freshT.archivedAt = '';
    } else if (syncedT.archivedAt && !freshT.archivedAt) {
      freshT.archivedAt = syncedT.archivedAt;
    }
  }
  if (syncedT.projectId && !freshT.projectId) freshT.projectId = syncedT.projectId;
  if (syncedT.updatedAt && (!freshT.updatedAt || syncedT.updatedAt > freshT.updatedAt)) {
    freshT.updatedAt = syncedT.updatedAt;
  }
  if (freshT.worktreePath && freshT.worktreePath === syncedT.worktreePath) {
    freshT.git = syncedT.git;
  }
  if (
    !concurrentlyArchived &&
    !concurrentlyCanceled &&
    !concurrentlyRestartedFromCancel &&
    !concurrentlyRestarted
  ) {
    freshT.hasPendingBgTask = syncedT.hasPendingBgTask;
    freshT.activeTool = syncedT.activeTool;
    freshT.activeToolObj = syncedT.activeToolObj;
    freshT.bucket = syncedT.bucket;
    freshT.waitingReason = syncedT.waitingReason;
  }
  if (!concurrentlyArchived && !concurrentlyRestarted) {
    freshT.stepsProgress = syncedT.stepsProgress;
    freshT.stepsList = syncedT.stepsList;
    freshT.toolStepCount = syncedT.toolStepCount;
  }
  if (!hasConcurrentNewSwitch) {
    applyModelIdentityFields(freshT, syncedT);
  }
  if (
    syncedT.dossierErrorCode === 'conversation_not_found' &&
    !freshT.dossierRefreshFinishedAt
  ) {
    freshT.dossierErrorCode = syncedT.dossierErrorCode;
    if (syncedT.dossierError) freshT.dossierError = syncedT.dossierError;
  }
  if (syncedT.usage) {
    freshT.usage = syncedT.usage;
  }
  if (concurrentlyArchived) {
    if (freshT.duration?.activeRunStartedAt) {
      freshT.duration = freezeDurationSnapshot(freshT.duration);
    }
  } else if (syncedT.archived === true && freshT.archived === true) {
    const frozenDur = freezeDurationSnapshot(syncedT.duration || freshT.duration || null);
    if (frozenDur) {
      freshT.duration = frozenDur;
    }
  } else if (
    syncedT.duration &&
    !freshT.archived &&
    !hasConcurrentNewSwitch &&
    !concurrentlyCanceled &&
    !concurrentlyRestartedFromCancel &&
    !concurrentlyRestarted
  ) {
    freshT.duration = syncedT.duration;
  }
  const syncedEng = getThreadEngineType(syncedT);
  const freshEng = getThreadEngineType(freshT);
  const targetEng =
    syncedEng === 'codex' || syncedEng === 'claude'
      ? syncedEng
      : freshEng === 'codex' || freshEng === 'claude'
        ? freshEng
        : '';
  if (targetEng) {
    mergeExternalEngineTurnState(freshT, syncedT, targetEng);
  }
}

/**
 * Targeted single-thread detail lookup with fail-closed project scope validation and localized
 * refresh (only inspects the target thread without triggering a machine-wide syncThreads scan).
 */
export async function getThreadDetail(threadIdOrOpts, optsArg = {}) {
  let opts = {};
  if (threadIdOrOpts && typeof threadIdOrOpts === 'object') {
    opts = { ...threadIdOrOpts, ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };
  } else {
    opts = {
      threadId: threadIdOrOpts,
      ...(optsArg && typeof optsArg === 'object' ? optsArg : {}),
    };
  }

  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  const { thread: t } = await resolveScopedThreadTarget({
    threadId: opts.threadId || '',
    workspacePath: opts.workspacePath || opts.workspace || '',
    workspaceKey: opts.workspaceKey || '',
    coordinatorId: opts.coordinatorId || '',
    conversationId: opts.conversationId || '',
    projectId: opts.projectId || '',
    requireScope: Boolean(opts.requireScope),
    reg: dbCtx,
  });

  const coordinator = t.workspaceKey ? queryCoordinatorByScope(db, t.workspaceKey) : null;
  const initialPendingAt = t.pendingModelSwitch?.requestedAt || '';
  const initialCanceledAt = t.canceledAt || '';
  const initialRunState = t.runState || '';
  const initialUpdatedAt = t.updatedAt || '';
  const becameArchivedIds = new Set();
  const finalizeDossierRefreshIds = [];

  let dirty = await syncSingleThreadRecord(t, dbCtx, {
    coordinator,
    becameArchivedIds,
    finalizeDossierRefreshIds,
    ...(isTaskDossierRefreshThread(t) ? { skipGitInspect: true } : {}),
  });
  const modelChanged = await resolveThreadModelInfo(t, {
    convUpdatedAt: t.updatedAt || '',
    convRunState: t.runState || '',
  });
  if (modelChanged) dirty = true;

  let shouldAutoCleanup = false;
  if (dirty) {
    await runInWriteTransactionAsync(db, (txDb) => {
      updateThreadFieldsOptimistic(
        txDb,
        t.threadId,
        (freshT) => {
          const wasArchivedOnDisk = Boolean(freshT.archived);
          applySyncedThreadFieldsToFresh(
            freshT,
            t,
            initialPendingAt,
            initialCanceledAt,
            initialRunState,
            initialUpdatedAt,
          );
          if (
            becameArchivedIds.has(t.threadId) &&
            !wasArchivedOnDisk &&
            t.archived === true &&
            freshT.worktreePath &&
            !autoCleanupInFlight.has(t.threadId)
          ) {
            shouldAutoCleanup = true;
          }
          return freshT;
        },
        { nowIso: new Date().toISOString() },
      );
    });
  }

  if (finalizeDossierRefreshIds.includes(t.threadId)) {
    await finalizeTaskDossierRefreshThread({
      threadId: t.threadId,
      exitCode: t.codex?.exitCode ?? null,
      exitSignal: t.codex?.exitSignal || '',
      canceled: Boolean(t.canceledAt),
    }).catch(() => {});
  }

  if (shouldAutoCleanup && !autoCleanupInFlight.has(t.threadId)) {
    autoCleanupInFlight.add(t.threadId);
    try {
      const cleanRes = await cleanupThreadWorktree(t.threadId, {
        forceWorktree: false,
        deleteBranch: true,
      });
      if (cleanRes?.thread) {
        t.worktreePath = cleanRes.thread.worktreePath;
        t.git = cleanRes.thread.git;
        if (cleanRes.thread.updatedAt) t.updatedAt = cleanRes.thread.updatedAt;
      }
    } catch {
      // Non-fatal: cleanup errors must not break detail inspection
    } finally {
      autoCleanupInFlight.delete(t.threadId);
    }
  }

  const finalRecord = queryThreadById(db, t.threadId, { includeTaskPrompt: true }) || t;
  const decorateCtx = finalRecord.workspaceKey
    ? loadScopeContextFromDb(finalRecord.workspaceKey, {
        db,
        includeActiveThreads: false,
        includeTasks: true,
        includeTaskPrompt: false,
      })
    : dbCtx;
  return decorateThreadRecord({ ...t, ...finalRecord }, decorateCtx);
}

export function syncThreads({
  workspacePath = '',
  conversationId = '',
  coordinatorId = '',
  projectId = '',
  taskId = '',
  includeArchived = false,
  archivedOnly = false,
  includeInternal = false,
  compact = false,
  allWorkspaces = false,
  backgroundSideEffects = false,
  strictScopeChecks = false,
  skipGitInspect = false,
  inflightStaleMs = SYNC_THREADS_INFLIGHT_STALE_MS,
} = {}) {
  const syncSig = JSON.stringify([
    getStateDir(),
    Boolean(allWorkspaces),
    Boolean(includeArchived),
    Boolean(archivedOnly),
    Boolean(includeInternal),
    Boolean(compact),
    workspacePath ? normalizeKey(workspacePath) : '',
    String(conversationId || '').trim(),
    String(coordinatorId || '').trim(),
    String(projectId || '').trim(),
    String(taskId || '').trim(),
    Boolean(strictScopeChecks),
    Boolean(backgroundSideEffects),
    Boolean(skipGitInspect),
  ]);
  const nowMs = Date.now();
  const staleThreshold =
    Number.isFinite(Number(inflightStaleMs)) && Number(inflightStaleMs) > 0
      ? Number(inflightStaleMs)
      : SYNC_THREADS_INFLIGHT_STALE_MS;
  const existingEntry = syncThreadsInFlight.get(syncSig);
  if (existingEntry) {
    if (nowMs - existingEntry.startedAt < staleThreshold) {
      return existingEntry.promise;
    }
    syncThreadsInFlight.delete(syncSig);
  }

  let entry = null;
  const flight = syncThreadsImpl({
    workspacePath,
    conversationId,
    coordinatorId,
    projectId,
    taskId,
    includeArchived,
    archivedOnly,
    includeInternal,
    compact,
    allWorkspaces,
    strictScopeChecks,
    backgroundSideEffects,
    skipGitInspect,
  }).finally(() => {
    if (syncThreadsInFlight.get(syncSig) === entry) {
      syncThreadsInFlight.delete(syncSig);
    }
  });
  // Guard against UnhandledPromiseRejection if an evicted flight rejects later
  flight.catch(() => {});
  entry = { promise: flight, startedAt: nowMs };
  syncThreadsInFlight.set(syncSig, entry);
  return flight;
}

function filterScopeThreads(reg, scope, coordinator, allWorkspaces) {
  if (allWorkspaces) {
    return Object.values(reg.threads || {});
  }
  if (!scope?.scopeKey) {
    return [];
  }
  return Object.values(reg.threads || {}).filter((t) => {
    if (!t || typeof t !== 'object') return false;
    if (t.workspaceKey === scope.scopeKey) return true;
    if (
      coordinator?.conversationId &&
      t.coordinatorId === coordinator.conversationId &&
      t.workspaceKey === scope.scopeKey
    ) {
      return true;
    }
    return false;
  });
}

async function syncThreadsImpl({
  workspacePath = '',
  conversationId = '',
  coordinatorId = '',
  projectId = '',
  taskId = '',
  includeArchived = false,
  archivedOnly = false,
  includeInternal = false,
  compact = false,
  allWorkspaces = false,
  strictScopeChecks = false,
  backgroundSideEffects = false,
  skipGitInspect = false,
} = {}) {
  const stateDir = getStateDir();
  const db = openStoreDb(stateDir);
  const initDbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  const rawTaskFilter = String(taskId || '').trim();
  const cleanCoordArg = String(coordinatorId || '').trim();
  const cleanConvArg = String(conversationId || '').trim();
  const cleanProjArg =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';
  const enforceStrictScope = Boolean(strictScopeChecks || rawTaskFilter || cleanCoordArg);

  if (enforceStrictScope) {
    assertNotRetiredCoordinator(initDbCtx, {
      coordinatorId: cleanCoordArg,
      conversationId: cleanConvArg,
    });
  }
  if (rawTaskFilter && rawTaskFilter.toLowerCase() !== 'ungrouped' && allWorkspaces) {
    throw new Error(
      `Cannot filter by taskId "${rawTaskFilter}" across allWorkspaces=true; provide a single project scope (fail-closed).`,
    );
  }

  let dirty = false;
  let coordDirty = false;
  const dirtyThreadIds = new Set();
  let scope = null;
  let coordinator = null;
  let effectiveProjectId = '';
  let resolvedProjectName = '';
  let activeScopeThreads = [];
  let initialProbedCoordId = '';
  let coordLivePromise = null;

  if (allWorkspaces) {
    activeScopeThreads = archivedOnly
      ? []
      : queryActiveThreadsByScope(db, '', { includeTaskPrompt: !compact });
  } else {
    scope = await resolveProjectScope({
      workspacePath,
      conversationId,
      coordinatorId,
      projectId,
      reg: initDbCtx,
    });
    coordinator = scope.scopeKey ? queryCoordinatorByScope(db, scope.scopeKey) : null;

    if (enforceStrictScope && scope?.scopeKey) {
      assertStrictCallerScopeMatchesTarget(initDbCtx, scope.scopeKey, {
        coordinator,
        coordinatorId: cleanCoordArg,
        conversationId: cleanConvArg,
        projectId: cleanProjArg,
      });
    }

    if (!archivedOnly) {
      initialProbedCoordId = String(coordinator?.conversationId || '').trim();
      coordLivePromise = initialProbedCoordId
        ? probeCoordinatorLiveState(initialProbedCoordId).catch(() => null)
        : Promise.resolve(null);
      if (coordinator?.conversationId) {
        const coordMeta = await getConversationMetaCached(coordinator.conversationId);
        if (coordMeta.projectId && coordMeta.projectId !== coordinator.projectId) {
          coordinator.projectId = coordMeta.projectId;
          dirty = true;
          coordDirty = true;
        }
        if (coordMeta.environmentId && coordMeta.environmentId !== coordinator.environmentId) {
          coordinator.environmentId = coordMeta.environmentId;
          dirty = true;
          coordDirty = true;
        }
      }

      effectiveProjectId = scope.projectId || coordinator?.projectId || '';
      resolvedProjectName = effectiveProjectId
        ? effectiveProjectId === scope.projectId
          ? scope.projectName || ''
          : await resolveProjectName(effectiveProjectId)
        : '';
      if (coordinator) {
        if (resolvedProjectName && coordinator.projectName !== resolvedProjectName) {
          coordinator.projectName = resolvedProjectName;
          dirty = true;
          coordDirty = true;
        } else if (!resolvedProjectName && coordinator.projectName) {
          coordinator.projectName = '';
          dirty = true;
          coordDirty = true;
        }
      }
      if (scope?.scopeKey) {
        activeScopeThreads = queryActiveThreadsByScope(db, scope.scopeKey, {
          includeTaskPrompt: !compact,
        });
      }
    }
  }

  let matchesTaskFilter = () => true;
  let targetFilterTaskKey = '';
  if (rawTaskFilter) {
    if (rawTaskFilter.toLowerCase() === 'ungrouped') {
      matchesTaskFilter = (t) => !String(t?.taskId || '').trim();
    } else {
      if (!scope?.scopeKey) {
        throw new Error(
          `Project scope is required when filtering by taskId "${rawTaskFilter}" (fail-closed).`,
        );
      }
      const filterProjId = cleanProjArg || effectiveProjectId || scope.projectId || '';
      const taskCtx = loadScopeContextFromDb(scope.scopeKey, {
        db,
        includeActiveThreads: false,
        includeTasks: true,
        includeArchivedTasks: true,
      });
      const targetTask = resolveScopedTaskTarget(taskCtx, scope.scopeKey, rawTaskFilter, {
        expectedProjectId: filterProjId,
      });
      targetFilterTaskKey = targetTask.taskKey;
      matchesTaskFilter = (t) => t?.taskId === targetFilterTaskKey;
    }
  }

  if (archivedOnly) {
    const rawArchived = allWorkspaces
      ? queryArchivedThreadsPage(db, '', {
          limit: 0,
          includeTaskPrompt: !compact,
          includeInternal: Boolean(includeInternal),
        })
      : scope?.scopeKey
        ? queryArchivedThreadsPage(db, scope.scopeKey, {
            limit: 0,
            includeTaskPrompt: !compact,
            includeInternal: Boolean(includeInternal),
          })
        : [];
    const archivedRecords = rawArchived.filter(
      (t) =>
        Boolean(t?.archived) &&
        (includeInternal || !isTaskDossierRefreshThread(t)) &&
        matchesTaskFilter(t),
    );
    archivedRecords.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    let archivedCount = archivedRecords.length;
    let archivedDigest = computeArchivedDigest(archivedRecords);
    if (!rawTaskFilter && !includeInternal) {
      const cachedSum = getScopeArchivedSummaryFromDb(db, stateDir, allWorkspaces ? '' : scope?.scopeKey || '');
      archivedCount = cachedSum.archivedCount;
      archivedDigest = cachedSum.archivedDigest;
    }
    const decCtx = allWorkspaces
      ? {
          __isDbScopeContext: true,
          __db: db,
          coordinators: queryAllCoordinators(db),
          tasks: Object.fromEntries(queryTasksByScope(db, '', { includeArchived: true }).map((x) => [x.taskKey, x])),
          threads: {},
        }
      : loadScopeContextFromDb(scope?.scopeKey || '', {
          db,
          includeActiveThreads: false,
          includeTasks: true,
          includeArchivedTasks: true,
        });
    const scopeSeqCache = new Map();
    const decoratedArchived = archivedRecords.map((item) => {
      const decorated = decorateThreadRecord(item, decCtx, scopeSeqCache);
      return compact ? toCompactThreadRecord(decorated) : decorated;
    });
    return {
      locale: resolveAppLocale(),
      scopeKey: allWorkspaces ? '*' : scope.scopeKey,
      scopeKind: allWorkspaces ? 'all' : scope.scopeKind,
      archivedCount,
      archivedDigest,
      archivedThreads: decoratedArchived,
      threads: decoratedArchived,
      updatedAt: new Date().toISOString(),
    };
  }

  const archivedListAdditions = includeArchived
    ? (allWorkspaces
        ? queryArchivedThreadsPage(db, '', {
            limit: 0,
            includeTaskPrompt: !compact,
            includeInternal: Boolean(includeInternal),
          })
        : scope?.scopeKey
          ? queryArchivedThreadsPage(db, scope.scopeKey, {
              limit: 0,
              includeTaskPrompt: !compact,
              includeInternal: Boolean(includeInternal),
            })
          : []
      ).filter((t) => (includeInternal || !isTaskDossierRefreshThread(t)) && matchesTaskFilter(t))
    : [];

  const activeList = activeScopeThreads.filter((t) => !t.archived && matchesTaskFilter(t));
  let list = [...activeList, ...archivedListAdditions];
  const pendingAutoSyncIds = [];
  const pendingDossierFinalizeIds = [];
  const initialPendingSwitchAtById = new Map(
    activeList.map((t) => [t.threadId, t.pendingModelSwitch?.requestedAt || '']),
  );
  const initialCanceledAtById = new Map(activeList.map((t) => [t.threadId, t.canceledAt || '']));
  const initialRunStateById = new Map(activeList.map((t) => [t.threadId, t.runState || '']));
  const initialUpdatedAtById = new Map(activeList.map((t) => [t.threadId, t.updatedAt || '']));
  const becameArchivedIds = new Set();

  const syncCtx = {
    __isDbScopeContext: true,
    __db: db,
    coordinators: coordinator ? { [coordinator.key]: coordinator } : {},
  };
  await mapWithConcurrency(activeList, 6, async (t) => {
    const threadDirty = await syncSingleThreadRecord(t, syncCtx, {
      coordinator,
      becameArchivedIds,
      pendingAutoSyncIds,
      finalizeDossierRefreshIds: pendingDossierFinalizeIds,
      skipGitInspect,
    });
    if (threadDirty) {
      dirty = true;
      dirtyThreadIds.add(t.threadId);
    }
  });

  // Resolve concrete model display names for active threads only (bounded concurrency & LRU cache)
  await mapWithConcurrency(activeList, 5, async (t) => {
    const modelChanged = await resolveThreadModelInfo(t, {
      convUpdatedAt: t.updatedAt || '',
      convRunState: t.runState || '',
    });
    if (modelChanged) {
      dirty = true;
      dirtyThreadIds.add(t.threadId);
    }
  });

  const pendingAutoCleanupIds = [];
  if (dirty) {
    const commitNowIso = new Date().toISOString();
    await runInWriteTransactionAsync(db, (txDb) => {
      if (coordDirty && coordinator && scope?.scopeKey) {
        const freshCoord = queryCoordinatorByScope(txDb, scope.scopeKey);
        if (freshCoord && freshCoord.conversationId === coordinator.conversationId) {
          let changedCoord = false;
          if (coordinator.projectId && coordinator.projectId !== freshCoord.projectId) {
            freshCoord.projectId = coordinator.projectId;
            changedCoord = true;
          }
          if (coordinator.projectName !== undefined && coordinator.projectName !== freshCoord.projectName) {
            freshCoord.projectName = coordinator.projectName;
            changedCoord = true;
          }
          if (coordinator.environmentId && coordinator.environmentId !== freshCoord.environmentId) {
            freshCoord.environmentId = coordinator.environmentId;
            changedCoord = true;
          }
          if (changedCoord) {
            freshCoord.updatedAt = commitNowIso;
            upsertCoordinator(txDb, freshCoord.key || scope.scopeKey, freshCoord);
          }
        }
      }
      for (const t of activeList) {
        if (!dirtyThreadIds.has(t.threadId)) continue;
        updateThreadFieldsOptimistic(
          txDb,
          t.threadId,
          (freshT) => {
            const wasArchivedOnDisk = Boolean(freshT.archived);
            const initialPendingAt = initialPendingSwitchAtById.get(t.threadId) || '';
            const initialCanceledAt = initialCanceledAtById.get(t.threadId) || '';
            const initialRunState = initialRunStateById.get(t.threadId) || '';
            const initialUpdatedAt = initialUpdatedAtById.get(t.threadId) || '';
            applySyncedThreadFieldsToFresh(
              freshT,
              t,
              initialPendingAt,
              initialCanceledAt,
              initialRunState,
              initialUpdatedAt,
            );
            if (
              becameArchivedIds.has(t.threadId) &&
              !wasArchivedOnDisk &&
              t.archived === true &&
              freshT.archived === true &&
              freshT.worktreePath &&
              !autoCleanupInFlight.has(t.threadId)
            ) {
              pendingAutoCleanupIds.push(t.threadId);
            }
            return freshT;
          },
          { nowIso: commitNowIso },
        );
      }
    });
  }

  const runSideEffects = async () => {
    for (const tid of pendingAutoCleanupIds) {
      if (autoCleanupInFlight.has(tid)) continue;
      autoCleanupInFlight.add(tid);
      try {
        const cleanRes = await cleanupThreadWorktree(tid, {
          forceWorktree: false,
          deleteBranch: true,
        });
        const listItem = list.find((x) => x.threadId === tid);
        if (listItem && cleanRes?.thread) {
          listItem.worktreePath = cleanRes.thread.worktreePath;
          listItem.git = cleanRes.thread.git;
          if (cleanRes.thread.updatedAt) listItem.updatedAt = cleanRes.thread.updatedAt;
        }
      } catch {
        // Non-fatal: safe auto-cleanup failure must never block syncThreads
      } finally {
        autoCleanupInFlight.delete(tid);
      }
    }

    for (const tid of pendingAutoSyncIds) {
      if (autoSyncInFlight.has(tid)) continue;
      autoSyncInFlight.add(tid);
      try {
        const syncRes = await syncCompletionToCoordinator({ threadId: tid, force: false });
        if (syncRes?.ok) {
          seenRunningThreadIds.delete(tid);
        }
      } catch {
        // Non-fatal; next poll or PreInvocation can retry
      } finally {
        autoSyncInFlight.delete(tid);
      }
    }

    for (const tid of pendingDossierFinalizeIds) {
      if (autoSyncInFlight.has(tid)) continue;
      autoSyncInFlight.add(tid);
      try {
        const thr = list.find((x) => x.threadId === tid) || null;
        await finalizeTaskDossierRefreshThread({
          threadId: tid,
          exitCode: thr?.codex?.exitCode ?? null,
          exitSignal: thr?.codex?.exitSignal || '',
          canceled: Boolean(thr?.canceledAt),
          forcedErrorCode:
            thr?.dossierErrorCode === 'conversation_not_found' ? 'conversation_not_found' : '',
          forcedError: thr?.dossierError || '',
        });
        seenRunningThreadIds.delete(tid);
      } catch {
        // Non-fatal; GET /api/task_dossier probe can recover
      } finally {
        autoSyncInFlight.delete(tid);
      }
    }
  };

  if (
    pendingAutoCleanupIds.length > 0 ||
    pendingAutoSyncIds.length > 0 ||
    pendingDossierFinalizeIds.length > 0
  ) {
    if (backgroundSideEffects) {
      runSideEffects().catch(() => {});
    } else {
      await runSideEffects();
    }
  }

  list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const latestCtx = allWorkspaces
    ? {
        __isDbScopeContext: true,
        __db: db,
        coordinators: queryAllCoordinators(db),
        tasks: Object.fromEntries(queryTasksByScope(db, '', { includeArchived: true }).map((x) => [x.taskKey, x])),
        threads: Object.fromEntries(
          queryActiveThreadsByScope(db, '', { includeTaskPrompt: !compact }).map((x) => [x.threadId, x]),
        ),
        decisions: {},
        dismissedAutoDecisions: {},
        inFlightAutoDecisions: {},
        watchdogState: {},
      }
    : loadScopeContextFromDb(scope?.scopeKey || '', {
        db,
        includeActiveThreads: true,
        includeArchivedLinkedThreads: true,
        includeTasks: true,
        includeArchivedTasks: false,
        includePendingDecisions: true,
        includeDismissedAuto: true,
        includeWatchdog: true,
        includeInFlightAuto: true,
        includeTaskPrompt: !compact,
      });

  const latestCoord =
    !allWorkspaces && scope?.scopeKey
      ? latestCtx.coordinators?.[scope.scopeKey] || queryCoordinatorByScope(db, scope.scopeKey) || coordinator
      : coordinator;
  const { archivedCount, archivedDigest } = getScopeArchivedSummaryFromDb(
    db,
    stateDir,
    allWorkspaces ? '' : scope?.scopeKey || '',
  );

  if (backgroundSideEffects) {
    pruneSyncClaims({ force: false });
  }

  for (const item of list) {
    const freshItem = latestCtx.threads?.[item.threadId];
    if (!freshItem) continue;
    if ('taskId' in freshItem) {
      item.taskId = String(freshItem.taskId || '').trim();
    } else if (item.taskId) {
      item.taskId = '';
    }
    if (freshItem.taskLinkUpdatedAt) {
      item.taskLinkUpdatedAt = freshItem.taskLinkUpdatedAt;
    }
  }

  const effectiveList = list.filter(
    (item) =>
      (includeArchived || !item.archived) &&
      (includeInternal || !isTaskDossierRefreshThread(item)) &&
      matchesTaskFilter(item),
  );
  const scopeSeqCache = new Map();
  const decoratedList = effectiveList.map((item) => {
    const decorated = decorateThreadRecord(item, latestCtx, scopeSeqCache);
    if (!decorated.archived && decorated.workspaceKey) {
      const wd = getThreadWatchdogSummary(latestCtx, decorated.workspaceKey, decorated.threadId);
      if (wd) decorated.watchdog = wd;
    }
    return compact ? toCompactThreadRecord(decorated) : decorated;
  });

  if (allWorkspaces) {
    return {
      locale: resolveAppLocale(),
      scopeKey: '*',
      scopeKind: 'all',
      projectId: '',
      projectName: '',
      workspaceName: '',
      workspacePath: '',
      scopeTitle: 'All Projects',
      hasWorkspace: false,
      hasGitRepo: false,
      currentBranch: '',
      projectLabel: 'All Projects',
      coordinator: null,
      coordinatorLive: null,
      threads: decoratedList,
      tasks: [],
      tasksDigest: '0:0:empty',
      archivedTasksCount: 0,
      archivedCount,
      archivedDigest,
      decisions: [],
      memory: compact ? { path: '', topicsCount: 0 } : { path: '', content: '' },
      updatedAt: new Date().toISOString(),
    };
  }

  if (scope.scopeKey) {
    const hygiene = refreshExistingProjectMemoryHygiene(scope.baseDir, scope.scopeKey);
    if (hygiene.upgraded || hygiene.excluded) {
      const broadcastRepoRoot =
        scope.info?.mainRepoRoot || scope.info?.repoRoot || latestCoord?.repoRoot || scope.baseDir;
      for (const t of Object.values(latestCtx.threads || {})) {
        if (!t.archived && isSameScopeKey(t.workspaceKey, scope.scopeKey) && t.worktreePath) {
          syncRulesIntoWorktree({
            repoRoot: broadcastRepoRoot,
            scopeKey: scope.scopeKey,
            worktreePath: t.worktreePath,
            thread: t,
          });
        }
      }
    }
  }
  const fullMemory = scope.scopeKey
    ? readProjectMemory(scope.baseDir, scope.scopeKey)
    : { path: '', content: '', topics: [], budget: evaluateIndexBudget(''), migration: null };
  const memory = compact
    ? {
        path: fullMemory.path || '',
        topicsCount: Array.isArray(fullMemory.topics) ? fullMemory.topics.length : 0,
      }
    : fullMemory;
  const hasGitRepo = Boolean(
    scope.info?.mainRepoRoot || scope.info?.repoRoot || latestCoord?.repoRoot,
  );
  const workspacePathResolved =
    scope.baseDir || latestCoord?.repoRoot || latestCoord?.workspacePath || '';
  const workspaceName =
    scope.workspaceName || (workspacePathResolved ? basename(workspacePathResolved) : '');
  const fallbackLabel =
    workspaceName ||
    scope.label ||
    (latestCoord?.title ? stripCoordinatorTitlePrefix(latestCoord.title) : '');
  const display = resolveScopeDisplayNames({
    projectName: resolvedProjectName,
    workspaceName,
    fallbackLabel,
  });
  const scopeTitle = display.scopeTitle;
  const projectLabel = scopeTitle;
  const appLocale = resolveAppLocale();
  const decisions = scope.scopeKey
    ? buildBoardDecisions(
        {
          scopeKey: scope.scopeKey,
          projectId: effectiveProjectId,
          coordinatorId: latestCoord?.conversationId || '',
        },
        decoratedList,
        { reg: latestCtx, locale: appLocale },
      )
    : [];

  let coordinatorTurnStamp = '';
  if (latestCoord?.conversationId) {
    const txModel = extractTranscriptModel(latestCoord.conversationId);
    coordinatorTurnStamp = [
      latestCoord.conversationId,
      Number(latestCoord.lastStepCount) || 0,
      txModel.displayName || '',
      txModel.modelSlug || '',
    ].join('|');
  }

  const watchdogSummary = scope.scopeKey
    ? buildWatchdogBoardSummary(latestCtx, loadSettings(), scope.scopeKey, workspacePathResolved)
    : null;

  const tasksPayload = scope.scopeKey
    ? buildStateTasksPayload(latestCtx, scope.scopeKey, decoratedList)
    : { tasks: [], tasksDigest: '0:0:empty', archivedTasksCount: 0 };

  const liveCurrentBranch =
    scope.info?.currentBranch && scope.info.currentBranch !== 'HEAD'
      ? String(scope.info.currentBranch).trim()
      : '';

  let coordinatorLive = coordLivePromise ? await coordLivePromise : null;
  const finalCoordId = String(latestCoord?.conversationId || '').trim();
  if (!finalCoordId) {
    coordinatorLive = null;
  } else if (finalCoordId !== initialProbedCoordId) {
    coordinatorLive = await probeCoordinatorLiveState(finalCoordId).catch(() => null);
  }

  return {
    locale: appLocale,
    scopeKey: scope.scopeKey,
    scopeKind: scope.scopeKind,
    projectId: effectiveProjectId,
    projectName: display.projectName,
    workspaceName: display.workspaceName,
    workspacePath: workspacePathResolved,
    scopeTitle,
    hasWorkspace: Boolean(scope.baseDir),
    hasGitRepo,
    currentBranch: liveCurrentBranch,
    projectLabel,
    coordinator: latestCoord,
    coordinatorTurnStamp,
    coordinatorLive,
    threads: decoratedList,
    tasks: tasksPayload.tasks,
    tasksDigest: tasksPayload.tasksDigest,
    archivedTasksCount: tasksPayload.archivedTasksCount,
    archivedCount,
    archivedDigest,
    decisions,
    watchdog: watchdogSummary,
    memory,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Pure synchronous state snapshot built exclusively from local `registry.json` and
 * on-disk memory/settings without spawning Git or calling LS RPCs. Used by Sidecar
 * `/api/state` when live `syncThreads()` exceeds its time budget.
 */
export function buildCachedStateSnapshot({
  workspacePath = '',
  conversationId = '',
  coordinatorId = '',
  projectId = '',
  includeArchived = false,
  archivedOnly = false,
  includeInternal = false,
  compact = false,
  allWorkspaces = false,
  degradedReason = 'sync_timeout',
} = {}) {
  const stateDir = getStateDir();
  const db = openStoreDb(stateDir);
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  const appLocale = resolveAppLocale();
  const cleanProjArg =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';

  if (allWorkspaces) {
    const allCtx = {
      __isDbScopeContext: true,
      __db: db,
      coordinators: queryAllCoordinators(db),
      tasks: Object.fromEntries(queryTasksByScope(db, '', { includeArchived: true }).map((x) => [x.taskKey, x])),
      threads: {},
      watchdogState: {},
    };
    const { archivedCount, archivedDigest } = getScopeArchivedSummaryFromDb(db, stateDir, '');
    const scopeSeqCache = new Map();

    if (archivedOnly) {
      const archivedRecords = queryArchivedThreadsPage(db, '', {
        limit: 0,
        includeTaskPrompt: !compact,
        includeInternal: Boolean(includeInternal),
      });
      archivedRecords.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const effectiveArchivedCount = includeInternal ? archivedRecords.length : archivedCount;
      const effectiveArchivedDigest = includeInternal
        ? computeArchivedDigest(archivedRecords)
        : archivedDigest;
      const decoratedArchived = archivedRecords.map((item) => {
        const decorated = decorateThreadRecord(item, allCtx, scopeSeqCache);
        return compact ? toCompactThreadRecord(decorated) : decorated;
      });
      return {
        locale: appLocale,
        scopeKey: '*',
        scopeKind: 'all',
        archivedCount: effectiveArchivedCount,
        archivedDigest: effectiveArchivedDigest,
        archivedThreads: decoratedArchived,
        threads: decoratedArchived,
        degraded: true,
        degradedReason: String(degradedReason || 'sync_timeout'),
        updatedAt: new Date().toISOString(),
      };
    }

    const activeRows = queryActiveThreadsByScope(db, '', { includeTaskPrompt: !compact }).filter(
      (t) => includeInternal || !isTaskDossierRefreshThread(t),
    );
    const archivedRows = includeArchived
      ? queryArchivedThreadsPage(db, '', {
          limit: 0,
          includeTaskPrompt: !compact,
          includeInternal: Boolean(includeInternal),
        })
      : [];
    const list = [...activeRows, ...archivedRows].sort((a, b) =>
      String(b.createdAt).localeCompare(String(a.createdAt)),
    );
    const decoratedList = list.map((item) => {
      const decorated = decorateThreadRecord(item, allCtx, scopeSeqCache);
      if (!decorated.archived && decorated.workspaceKey) {
        if (!allCtx.watchdogState[decorated.workspaceKey]) {
          allCtx.watchdogState[decorated.workspaceKey] =
            queryWatchdogStateByScope(db, decorated.workspaceKey) || { scopeKey: decorated.workspaceKey, threads: {} };
        }
        const wd = getThreadWatchdogSummary(allCtx, decorated.workspaceKey, decorated.threadId);
        if (wd) decorated.watchdog = wd;
      }
      return compact ? toCompactThreadRecord(decorated) : decorated;
    });
    return {
      locale: appLocale,
      scopeKey: '*',
      scopeKind: 'all',
      projectId: '',
      projectName: '',
      workspaceName: '',
      workspacePath: '',
      scopeTitle: 'All Projects',
      hasWorkspace: false,
      hasGitRepo: false,
      currentBranch: '',
      projectLabel: 'All Projects',
      coordinator: null,
      coordinatorLive: null,
      threads: decoratedList,
      tasks: [],
      tasksDigest: '0:0:empty',
      archivedTasksCount: 0,
      archivedCount,
      archivedDigest,
      decisions: [],
      memory: compact ? { path: '', topicsCount: 0 } : { path: '', content: '' },
      degraded: true,
      degradedReason: String(degradedReason || 'sync_timeout'),
      updatedAt: new Date().toISOString(),
    };
  }

  const rawWsInput = String(workspacePath || '').trim();
  const cleanWs = rawWsInput ? parseStrictWorkspaceInput(rawWsInput) : '';
  const invalidWsInput = Boolean(rawWsInput && !cleanWs);
  const cleanCoordArg = String(coordinatorId || '').trim();
  const cleanConvArg = String(conversationId || '').trim();

  const isRetiredCaller = [cleanCoordArg, cleanConvArg].some((cid) =>
    cid ? Boolean(findRetiredCoordinatorOwner(dbCtx, cid)) : false,
  );

  let fastScope = null;
  if (!isRetiredCaller && !invalidWsInput) {
    try {
      fastScope = resolveFastKnownDecisionScopeSync({
        workspacePath: rawWsInput,
        conversationId: cleanConvArg,
        coordinatorId: cleanCoordArg,
        projectId: cleanProjArg,
        reg: dbCtx,
      });
    } catch {
      fastScope = null;
    }
  }

  let scopeKey = '';
  let scopeKind = 'unscoped';
  let pureResolvedGitRoot = '';
  let pureResolvedMainRepoRoot = '';
  let pureHasGitRepo = false;

  if (fastScope?.scopeKey) {
    scopeKey = String(fastScope.scopeKey || '').trim();
    scopeKind =
      fastScope.scopeKind ||
      (scopeKey.startsWith('project:')
        ? 'project'
        : scopeKey.startsWith('conv:')
          ? 'conversation'
          : 'workspace');
  } else if (!isRetiredCaller && !invalidWsInput) {
    const convOwnerKey = cleanConvArg
      ? inferScopeKeyFromRegistry({ conversationId: cleanConvArg }, dbCtx)
      : '';
    const coordOwnerKey = cleanCoordArg
      ? inferScopeKeyFromRegistry({ coordinatorId: cleanCoordArg }, dbCtx)
      : '';
    const hasConvCoordConflict = Boolean(
      convOwnerKey && coordOwnerKey && !isSameScopeKey(convOwnerKey, coordOwnerKey),
    );
    const convOrCoordOwner = hasConvCoordConflict ? '' : convOwnerKey || coordOwnerKey;

    if (!hasConvCoordConflict) {
      if (cleanWs) {
        const realWsTarget = resolveRealpathOrNearestAncestor(cleanWs);
        const normWs = normalizeKey(cleanWs);
        const normRealWs = realWsTarget ? normalizeKey(realWsTarget) : '';
        if (realWsTarget) {
          const pureGitInput = existsSync(cleanWs) ? cleanWs : realWsTarget;
          const gitPure = resolveGitRepoRootPureFs(pureGitInput);
          const candidateRoot = gitPure.mainRepoRoot || gitPure.repoRoot || '';
          const gitContainOk = gitPure.repoRoot
            ? verifyPhysicalRootAndNoNestedGit(cleanWs, gitPure.repoRoot)
            : true;
          let candScopeKey = '';
          if (gitPure.repoRoot && gitContainOk && candidateRoot) {
            candScopeKey = normalizeKey(candidateRoot);
            pureResolvedGitRoot = gitPure.repoRoot;
            pureResolvedMainRepoRoot = candidateRoot;
            pureHasGitRepo = true;
          } else if (!gitPure.repoRoot) {
            const nonGitCand = normalizeKey(realWsTarget);
            const hasLexNestedGit = hasNestedDotGitBeforeRoot(cleanWs, nonGitCand);
            if (!hasLexNestedGit && !hasOtherScopePathClaim(dbCtx, nonGitCand, normWs, normRealWs)) {
              candScopeKey = nonGitCand;
            }
          }

          if (candScopeKey) {
            const convMismatch = Boolean(
              convOrCoordOwner && !isSameScopeKey(convOrCoordOwner, candScopeKey),
            );
            const projConflict =
              Boolean(cleanProjArg) && hasScopeProjectIdConflict(dbCtx, candScopeKey, cleanProjArg);
            if (!convMismatch && !projConflict) {
              scopeKey = candScopeKey;
              scopeKind = 'workspace';
            }
          }
        }
      } else {
        const candKey =
          convOrCoordOwner ||
          (cleanProjArg && !cleanConvArg && !cleanCoordArg ? `project:${cleanProjArg}` : '');
        if (candKey) {
          const normCand = normalizeScopeKeyForMatch(candKey);
          const projConflict =
            Boolean(cleanProjArg) && hasScopeProjectIdConflict(dbCtx, normCand, cleanProjArg);
          if (!projConflict) {
            scopeKey = normCand;
            scopeKind = scopeKey.startsWith('project:')
              ? 'project'
              : scopeKey.startsWith('conv:')
                ? 'conversation'
                : 'workspace';
          }
        }
      }
    }
  }

  const scopeCtx = scopeKey
    ? loadScopeContextFromDb(scopeKey, {
        db,
        includeActiveThreads: !archivedOnly,
        includeArchivedLinkedThreads: !archivedOnly,
        includeTasks: true,
        includeArchivedTasks: false,
        includePendingDecisions: !archivedOnly,
        includeDismissedAuto: !archivedOnly,
        includeWatchdog: !archivedOnly,
        includeInFlightAuto: !archivedOnly,
        includeTaskPrompt: !compact,
      })
    : dbCtx;

  const coordinator = scopeKey
    ? scopeCtx.coordinators?.[scopeKey] ||
      lookupCoordinatorForScope(dbCtx, { scopeKey, projectId: scopeKey.startsWith('project:') ? scopeKey.slice('project:'.length) : '' }) ||
      null
    : null;
  if (coordinator && scopeKey && !scopeCtx.coordinators[scopeKey]) {
    scopeCtx.coordinators[coordinator.key || scopeKey] = coordinator;
  }

  const { archivedCount, archivedDigest } = scopeKey
    ? getScopeArchivedSummaryFromDb(db, stateDir, scopeKey)
    : { archivedCount: 0, archivedDigest: '0:empty' };
  const scopeSeqCache = new Map();

  if (archivedOnly) {
    const archivedRecords = scopeKey
      ? queryArchivedThreadsPage(db, scopeKey, {
          limit: 0,
          includeTaskPrompt: !compact,
          includeInternal: Boolean(includeInternal),
        })
      : [];
    archivedRecords.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const effectiveArchivedCount = includeInternal ? archivedRecords.length : archivedCount;
    const effectiveArchivedDigest = includeInternal
      ? computeArchivedDigest(archivedRecords)
      : archivedDigest;
    const decoratedArchived = archivedRecords.map((item) => {
      const decorated = decorateThreadRecord(item, scopeCtx, scopeSeqCache);
      return compact ? toCompactThreadRecord(decorated) : decorated;
    });
    return {
      locale: appLocale,
      scopeKey,
      scopeKind,
      archivedCount: effectiveArchivedCount,
      archivedDigest: effectiveArchivedDigest,
      archivedThreads: decoratedArchived,
      threads: decoratedArchived,
      degraded: true,
      degradedReason: String(degradedReason || 'sync_timeout'),
      updatedAt: new Date().toISOString(),
    };
  }

  const activeRows = scopeKey
    ? Object.values(scopeCtx.threads || {}).filter(
        (t) => t && !t.archived && (includeInternal || !isTaskDossierRefreshThread(t)),
      )
    : [];
  const archivedAdditions =
    scopeKey && includeArchived
      ? queryArchivedThreadsPage(db, scopeKey, {
          limit: 0,
          includeTaskPrompt: !compact,
          includeInternal: Boolean(includeInternal),
        })
      : [];
  const list = [...activeRows, ...archivedAdditions].sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt)),
  );
  const decoratedList = list.map((item) => {
    const decorated = decorateThreadRecord(item, scopeCtx, scopeSeqCache);
    if (!decorated.archived && decorated.workspaceKey) {
      const wd = getThreadWatchdogSummary(scopeCtx, decorated.workspaceKey, decorated.threadId);
      if (wd) decorated.watchdog = wd;
    }
    return compact ? toCompactThreadRecord(decorated) : decorated;
  });

  const baseDir = !scopeKey
    ? ''
    : fastScope?.baseDir ||
      coordinator?.repoRoot ||
      coordinator?.workspacePath ||
      pureResolvedMainRepoRoot ||
      pureResolvedGitRoot ||
      (isFilesystemPathKey(scopeKey) ? scopeKey : '') ||
      cleanWs;
  const effectiveProjectId = !scopeKey
    ? ''
    : cleanProjArg ||
      (coordinator?.projectId && coordinator.projectId !== 'outside-of-project'
        ? String(coordinator.projectId).trim()
        : '') ||
      fastScope?.projectId ||
      '';
  const resolvedProjectName = !scopeKey
    ? ''
    : String(coordinator?.projectName || fastScope?.projectName || '').trim();
  const hasGitRepo = Boolean(
    scopeKey &&
      (fastScope?.info?.mainRepoRoot ||
        fastScope?.info?.repoRoot ||
        coordinator?.repoRoot ||
        pureHasGitRepo),
  );
  const workspacePathResolved = !scopeKey
    ? ''
    : baseDir || coordinator?.repoRoot || coordinator?.workspacePath || '';
  const workspaceName =
    fastScope?.workspaceName || (workspacePathResolved ? basename(workspacePathResolved) : '');
  const fallbackLabel =
    workspaceName ||
    fastScope?.label ||
    (coordinator?.title ? stripCoordinatorTitlePrefix(coordinator.title) : '');
  const display = resolveScopeDisplayNames({
    projectName: resolvedProjectName,
    workspaceName,
    fallbackLabel,
  });
  const scopeTitle = display.scopeTitle;
  const fullMemory = scopeKey
    ? readProjectMemory(workspacePathResolved, scopeKey)
    : { path: '', content: '', topics: [], budget: evaluateIndexBudget(''), migration: null };
  const memory = compact
    ? {
        path: fullMemory.path || '',
        topicsCount: Array.isArray(fullMemory.topics) ? fullMemory.topics.length : 0,
      }
    : fullMemory;
  const decisions = scopeKey
    ? buildBoardDecisions(
        {
          scopeKey,
          projectId: effectiveProjectId,
          coordinatorId: coordinator?.conversationId || '',
        },
        decoratedList,
        { reg: scopeCtx, locale: appLocale },
      )
    : [];

  let coordinatorTurnStamp = '';
  if (coordinator?.conversationId) {
    const txModel = extractTranscriptModel(coordinator.conversationId, '', { cacheOnly: true });
    coordinatorTurnStamp = [
      coordinator.conversationId,
      Number(coordinator.lastStepCount) || 0,
      txModel.displayName || '',
      txModel.modelSlug || '',
    ].join('|');
  }

  const watchdogSummary = scopeKey
    ? buildWatchdogBoardSummary(scopeCtx, loadSettings(), scopeKey, workspacePathResolved)
    : null;

  const tasksPayload = scopeKey
    ? buildStateTasksPayload(scopeCtx, scopeKey, decoratedList)
    : { tasks: [], tasksDigest: '0:0:empty', archivedTasksCount: 0 };

  let cachedCurrentBranch = '';
  if (scopeKey && hasGitRepo) {
    const headProbe = readCurrentBranchPureFs(
      pureResolvedMainRepoRoot ||
        pureResolvedGitRoot ||
        fastScope?.info?.mainRepoRoot ||
        fastScope?.info?.repoRoot ||
        baseDir ||
        coordinator?.repoRoot ||
        coordinator?.workspacePath ||
        '',
    );
    if (headProbe.foundHead) {
      cachedCurrentBranch = headProbe.currentBranch;
    } else if (fastScope?.info?.currentBranch && fastScope.info.currentBranch !== 'HEAD') {
      cachedCurrentBranch = String(fastScope.info.currentBranch).trim();
    }
  }

  const coordinatorLive = coordinator?.conversationId
    ? getCachedCoordinatorLiveState(coordinator.conversationId)
    : null;

  return {
    locale: appLocale,
    scopeKey,
    scopeKind,
    projectId: effectiveProjectId,
    projectName: display.projectName,
    workspaceName: display.workspaceName,
    workspacePath: workspacePathResolved,
    scopeTitle,
    hasWorkspace: Boolean(baseDir),
    hasGitRepo,
    currentBranch: cachedCurrentBranch,
    projectLabel: scopeTitle,
    coordinator,
    coordinatorTurnStamp,
    coordinatorLive,
    threads: decoratedList,
    tasks: tasksPayload.tasks,
    tasksDigest: tasksPayload.tasksDigest,
    archivedTasksCount: tasksPayload.archivedTasksCount,
    archivedCount,
    archivedDigest,
    decisions,
    watchdog: watchdogSummary,
    memory,
    degraded: true,
    degradedReason: String(degradedReason || 'sync_timeout'),
    updatedAt: new Date().toISOString(),
  };
}

function assertCoordinatorScopeForMemoryWrite(reg, scopeKey, { coordinatorId = '', conversationId = '' } = {}) {
  assertNotRetiredCoordinator(reg, { coordinatorId, conversationId });
  const callerIds = [coordinatorId, conversationId]
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  if (!callerIds.length || !scopeKey) return;
  const coordsObj =
    !reg || reg.__isDbScopeContext
      ? queryAllCoordinators(reg?.__db || openStoreDb())
      : reg.coordinators || {};
  for (const c of Object.values(coordsObj)) {
    if (!c || !c.conversationId) continue;
    if (callerIds.includes(c.conversationId)) {
      if (c.key && !isSameScopeKey(c.key, scopeKey)) {
        throw new Error(
          `Cross-project access denied: coordinator "${c.conversationId}" belongs to a different project scope than "${scopeKey}".`,
        );
      }
    }
  }
}

function assertStrictCallerScopeMatchesTarget(
  reg,
  scopeKey,
  {
    coordinator = null,
    coordinatorId = '',
    conversationId = '',
    projectId = '',
    allowUnboundProjectCoordAdoption = false,
  } = {},
) {
  assertNotRetiredCoordinator(reg, { coordinatorId, conversationId });
  const callerIds = [coordinatorId, conversationId]
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  const cleanProjId =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';
  const isDbCtx = !reg || Boolean(reg.__isDbScopeContext);
  const db = isDbCtx ? reg?.__db || openStoreDb() : null;
  if (scopeKey && callerIds.length > 0) {
    for (const cid of callerIds) {
      const matchedCoords = isDbCtx
        ? [queryCoordinatorByConversationId(db, cid)?.coordinator].filter(Boolean)
        : Object.values(reg.coordinators || {}).filter((c) => c && c.conversationId === cid);
      for (const c of matchedCoords) {
        if (c.key && !isSameScopeKey(c.key, scopeKey)) {
          const canAdoptProjectCoord = Boolean(
            allowUnboundProjectCoordAdoption &&
              !coordinator &&
              c.key.startsWith('project:') &&
              !c.workspacePath &&
              !c.repoRoot &&
              (!cleanProjId || !c.projectId || c.projectId === cleanProjId),
          );
          if (!canAdoptProjectCoord) {
            throw new Error(
              `Cross-project access denied: coordinator "${c.conversationId}" belongs to a different project scope than "${scopeKey}".`,
            );
          }
        }
      }
      const thr = isDbCtx
        ? queryThreadByConversationId(db, cid, { includeTaskPrompt: false })
        : Object.values(reg.threads || {}).find((t) => t?.conversationId === cid);
      if (thr && thr.workspaceKey && !isSameScopeKey(thr.workspaceKey, scopeKey)) {
        throw new Error(
          `Cross-project access denied: conversation "${cid}" belongs to a different project scope than "${scopeKey}".`,
        );
      }
    }
  }
  if (cleanProjId && scopeKey) {
    if (
      coordinator?.projectId &&
      coordinator.projectId !== 'outside-of-project' &&
      coordinator.projectId !== cleanProjId
    ) {
      throw new Error(
        `Cross-project access denied: project "${cleanProjId}" does not match coordinator project "${coordinator.projectId}".`,
      );
    }
    const foreignProjCoord = isDbCtx
      ? queryCoordinatorByProjectId(db, cleanProjId)?.coordinator || null
      : Object.values(reg.coordinators || {}).find(
          (c) => c?.projectId === cleanProjId && c?.key && !isSameScopeKey(c.key, scopeKey),
        );
    if (foreignProjCoord && foreignProjCoord.key && !isSameScopeKey(foreignProjCoord.key, scopeKey)) {
      throw new Error(
        `Cross-project access denied: project "${cleanProjId}" belongs to a different scope than "${scopeKey}".`,
      );
    }
  }
}

function broadcastMemoryToActiveWorktrees(reg, scope) {
  const repoRoot = scope.info?.mainRepoRoot || scope.info?.repoRoot || scope.baseDir || '';
  const activeThreads =
    !reg || reg.__isDbScopeContext
      ? queryActiveThreadsByScope(reg?.__db || openStoreDb(), scope.scopeKey, { includeTaskPrompt: false })
      : Object.values(reg.threads || {}).filter((t) => !t.archived && t.workspaceKey === scope.scopeKey);
  for (const t of activeThreads) {
    if (!t.archived && isSameScopeKey(t.workspaceKey, scope.scopeKey) && t.worktreePath) {
      try {
        syncRulesIntoWorktree({
          repoRoot,
          scopeKey: scope.scopeKey,
          worktreePath: t.worktreePath,
          thread: t,
        });
      } catch {
        // Isolate per-worktree transient lock/permission errors so other worktrees still sync
      }
    }
  }
}

export async function updateProjectMemory({
  workspacePath = '',
  workspaceKey = '',
  conversationId = '',
  coordinatorId = '',
  projectId = '',
  content = '',
  mode = 'append',
  section = 'Active Decisions & Constraints',
  topic = '',
  title = '',
  summary = '',
  keywords,
  createOnly = false,
} = {}) {
  const reg = loadRegistry();
  const rawTopic = String(topic || '').trim();
  const rawMode = String(mode || 'append').trim().toLowerCase();
  const effectiveCreateOnly = Boolean(createOnly) || rawMode === 'create';
  const normalizedMode =
    rawMode === 'write' || rawMode === 'upsert' || rawMode === 'create'
      ? 'replace'
      : rawMode === 'remove'
        ? 'delete'
        : rawMode;

  if (!['read', 'list', 'append', 'replace', 'delete'].includes(normalizedMode)) {
    throw new Error(
      `Unsupported memory mode "${mode}". Expected one of: read, list, append, replace, delete.`,
    );
  }

  let scope = await resolveProjectScope({
    workspacePath,
    conversationId: conversationId || coordinatorId,
    coordinatorId,
    projectId,
    reg,
  });
  if (!scope.scopeKey && workspaceKey) {
    const matchedCoord =
      reg.coordinators?.[workspaceKey] ||
      Object.values(reg.coordinators || {}).find((c) => isSameScopeKey(c?.key, workspaceKey)) ||
      null;
    if (matchedCoord) {
      scope = await resolveProjectScope({
        workspacePath: matchedCoord.repoRoot || matchedCoord.workspacePath || '',
        coordinatorId: matchedCoord.conversationId || '',
        projectId: matchedCoord.projectId || '',
        reg,
      });
    }
  }

  if (!scope.scopeKey) {
    if (normalizedMode === 'read' || normalizedMode === 'list') {
      return {
        path: '',
        content: '',
        topics: [],
        budget: evaluateIndexBudget(''),
        budgetWarning: '',
        migration: null,
      };
    }
    throw new Error('Provide workspacePath or conversationId to update project memory.');
  }

  if (normalizedMode === 'read' || normalizedMode === 'list') {
    refreshExistingProjectMemoryHygiene(scope.baseDir, scope.scopeKey);
    if (normalizedMode === 'list') {
      const mem = readProjectMemory(scope.baseDir, scope.scopeKey);
      return { ...mem, action: 'list' };
    }
    if (rawTopic) {
      const topicRec = readMemoryTopic(scope.baseDir, scope.scopeKey, rawTopic);
      const mem = readProjectMemory(scope.baseDir, scope.scopeKey);
      return {
        action: 'read_topic',
        topic: topicRec,
        path: topicRec.path,
        content: topicRec.content,
        topics: mem.topics,
        budget: mem.budget,
        budgetWarning: mem.budgetWarning,
        migration: mem.migration,
      };
    }
    return readProjectMemory(scope.baseDir, scope.scopeKey);
  }

  assertCoordinatorScopeForMemoryWrite(reg, scope.scopeKey, { coordinatorId, conversationId });
  const projectLabel = scope.label || (scope.baseDir ? basename(scope.baseDir) : 'Project');

  if (normalizedMode === 'delete') {
    if (!rawTopic) {
      throw new Error('`topic` is required when mode="delete".');
    }
    const delRes = deleteMemoryTopic({
      baseDir: scope.baseDir,
      scopeKey: scope.scopeKey,
      projectName: projectLabel,
      topic: rawTopic,
    });
    broadcastMemoryToActiveWorktrees(reg, scope);
    return {
      action: 'delete_topic',
      ...delRes,
    };
  }

  if (rawTopic) {
    const saved = writeMemoryTopic({
      baseDir: scope.baseDir,
      scopeKey: scope.scopeKey,
      projectName: projectLabel,
      topic: rawTopic,
      title,
      summary,
      keywords,
      content,
      mode: normalizedMode,
      section: section === 'Active Decisions & Constraints' ? '' : section,
      createOnly: effectiveCreateOnly,
    });
    broadcastMemoryToActiveWorktrees(reg, scope);
    return {
      action: 'save_topic',
      ...saved,
    };
  }

  const memPath = ensureProjectMemoryFile(scope.baseDir, projectLabel, scope.scopeKey);

  withMemoryLock(memPath, () => {
    if (normalizedMode === 'replace') {
      writeMemoryFileAtomic(memPath, content);
      // If topic files exist on disk and the caller omitted the topic table, keep existing topics synced
      const diskTopics = listMemoryTopics(scope.baseDir, scope.scopeKey, { indexMarkdown: content });
      if (diskTopics.length > 0 && !parseTopicIndexTable(content).hasTable) {
        syncTopicIndexInThinMemory(scope.baseDir, scope.scopeKey, projectLabel);
      }
    } else if (content && content.trim()) {
      const current = readFileSync(memPath, 'utf8');
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const bullet = content.trim().startsWith('-') ? content.trim() : `- [${stamp}] ${content.trim()}`;
      const header = `## ${section}`;
      let next;
      if (current.includes(header)) {
        next = current.replace(header, `${header}\n${bullet}`);
      } else {
        next = `${current.trimEnd()}\n\n${header}\n${bullet}\n`;
      }
      writeMemoryFileAtomic(memPath, next);
    }
  });

  if (scope.baseDir) {
    ensureGitExcludeSync(scope.baseDir, REPO_MEMORY_EXCLUDE_PATTERNS);
  }
  broadcastMemoryToActiveWorktrees(reg, scope);

  const finalMem = readProjectMemory(scope.baseDir, scope.scopeKey);
  return {
    action: 'save_index',
    ...finalMem,
  };
}

function resolveCoordinatorForMemorySplit(
  reg,
  scope,
  { workspacePath = '', projectId = '', coordinatorId = '', conversationId = '' } = {},
) {
  // Strict scope-bound lookup: NEVER fall back to an unregistered caller conversationId.
  const coordRecord = lookupCoordinatorForScope(reg, {
    scopeKey: scope.scopeKey,
    workspacePath: workspacePath || scope.baseDir || '',
    projectId: projectId || scope.projectId || '',
  });
  const registeredCoordId = String(coordRecord?.conversationId || '').trim();
  if (
    !coordRecord ||
    !registeredCoordId ||
    (coordRecord.key && !isSameScopeKey(coordRecord.key, scope.scopeKey))
  ) {
    throw new Error(
      'No registered active Coordinator conversation found for this project scope. Bind a Coordinator first.',
    );
  }
  const explicitCallerCoordId = String(coordinatorId || '').trim();
  if (explicitCallerCoordId && explicitCallerCoordId !== registeredCoordId) {
    throw new Error(
      `Target coordinator "${explicitCallerCoordId}" does not match the active Coordinator for this project scope.`,
    );
  }
  const rawCallerProjId = String(projectId || '').trim();
  const callerProjId =
    rawCallerProjId && rawCallerProjId !== 'outside-of-project' ? rawCallerProjId : '';
  if (callerProjId) {
    const coordProjId =
      coordRecord?.projectId && coordRecord.projectId !== 'outside-of-project'
        ? String(coordRecord.projectId).trim()
        : '';
    if (coordProjId && coordProjId !== callerProjId) {
      throw new Error(
        `Cross-project access denied: coordinator "${registeredCoordId}" belongs to a different project than "${callerProjId}".`,
      );
    }
    const foreignProjectCoord = Object.values(reg.coordinators || {}).find(
      (c) =>
        c &&
        c.projectId &&
        c.projectId !== 'outside-of-project' &&
        String(c.projectId).trim() === callerProjId &&
        c.key &&
        !isSameScopeKey(c.key, scope.scopeKey),
    );
    if (foreignProjectCoord) {
      throw new Error(
        `Cross-project access denied: projectId "${callerProjId}" belongs to a different project scope than "${scope.scopeKey}".`,
      );
    }
  }
  assertScopedCallerIdentity(reg, scope.scopeKey, { coordinatorId, conversationId });
  const isWorkerTarget = Object.values(reg.threads || {}).some(
    (t) => t?.conversationId === registeredCoordId,
  );
  if (isWorkerTarget) {
    throw new Error('Cannot send memory split request to a Worker Thread conversation.');
  }
  assertNotRetiredCoordinator(reg, { coordinatorId: registeredCoordId });

  return {
    coordRecord,
    targetCoordId: registeredCoordId,
    targetProjectId: coordRecord?.projectId || scope.projectId || '',
  };
}

function reverifyMemorySplitScope({
  scope,
  workspacePath = '',
  projectId = '',
  coordinatorId = '',
  conversationId = '',
  expectedCoordId = '',
}) {
  const latestReg = loadRegistry({ bypassCache: true });
  const effectiveCoordId = expectedCoordId || coordinatorId;
  assertNotRetiredCoordinator(latestReg, {
    coordinatorId: effectiveCoordId,
    conversationId,
  });
  assertCoordinatorScopeForMemoryWrite(latestReg, scope.scopeKey, {
    coordinatorId: effectiveCoordId,
    conversationId,
  });
  const resolved = resolveCoordinatorForMemorySplit(latestReg, scope, {
    workspacePath,
    projectId,
    coordinatorId: effectiveCoordId,
    conversationId,
  });
  if (expectedCoordId && resolved.targetCoordId !== expectedCoordId) {
    throw new Error(
      `Target coordinator changed from "${expectedCoordId}" to "${resolved.targetCoordId}" during operation (fail-closed).`,
    );
  }
  return { latestReg, ...resolved };
}

async function deliverCoordinatorMemoryPrompt({
  targetCoordId,
  targetProjectId = '',
  fullMessage,
  sendTitle,
  onBeforeFallbackRetry = null,
}) {
  try {
    await invokeAgentApiSend({
      conversationId: targetCoordId,
      message: fullMessage,
      title: sendTitle,
      projectId: targetProjectId,
      timeoutMs: 12000,
    });
  } catch (err) {
    if (targetProjectId && !err.isTimeout && err.code !== 'ENOENT') {
      if (typeof onBeforeFallbackRetry === 'function') {
        onBeforeFallbackRetry();
      }
      await invokeAgentApiSend({
        conversationId: targetCoordId,
        message: fullMessage,
        title: sendTitle,
        projectId: '',
        timeoutMs: 10000,
      });
    } else {
      throw err;
    }
  }
}

function buildLegacyTopicSplitPrompt({
  locale = 'en',
  repoDisplay = '',
  targetCoordId = '',
  topicId = 'legacy',
  topicRec = null,
}) {
  const relPath = topicRec?.relativePath || `.agents/memory/${topicId}.md`;
  const lineCount = Number(topicRec?.lineCount) || 0;
  const byteSize = Number(topicRec?.byteSize) || 0;

  if (locale === 'en') {
    const lines = [
      `[LEGACY_TOPIC_SPLIT_REQUEST] The user clicked "Split with AI" on the archived legacy topic \`${topicId}\` in the knowledge base panel. Please decompose it into the two-tier "thin index + on-demand topic knowledge" architecture without losing any facts:`,
      repoDisplay ? `- Workspace: \`${repoDisplay}\`` : '',
      `- Coordinator ID: \`${targetCoordId}\``,
      `- Target Legacy Topic: \`${topicId}\` (\`${relPath}\`, ${lineCount} lines, ${byteSize} bytes)`,
      '- Instructions:',
      `  1. Call \`update_project_memory(mode="read", topic="${topicId}")\` (and \`update_project_memory(mode="read")\` if needed) to inspect the full content of \`${relPath}\` and \`.agents/rules/project-memory.md\`.`,
      '  2. Group module-specific rules, contracts, and troubleshooting notes into focused semantic topics via `update_project_memory(topic="<kebab-id>", title="...", keywords=[...], summary="...", mode="replace", content="...")` (creating `.agents/memory/<topic>.md`).',
      '  3. Refine `.agents/rules/project-memory.md` via `update_project_memory(mode="replace", content="...")` into a concise always-loaded thin index (`<= 60` lines / `~4KB`), keeping only global hard guardrails, Worktree merge conventions, and the auto-maintained Topic Knowledge Index.',
      `  4. Verify zero omission of important invariants or decisions from \`${relPath}\`, then automatically call \`update_project_memory(mode="delete", topic="${topicId}")\` to remove the old legacy archive topic.`,
      `  5. Report the created topics, thin-index refinement summary, and confirmation that \`${topicId}\` was cleaned up.`,
    ].filter(Boolean);
    return {
      sendTitle: `[Memory] Split legacy topic "${topicId}" into semantic topics`,
      fullMessage: lines.join('\n'),
    };
  }

  if (locale === 'zh-TW') {
    const lines = [
      `[LEGACY_TOPIC_SPLIT_REQUEST] 使用者在右側知識庫面板點擊了歸檔專題 \`${topicId}\` 的「智慧拆分」入口，請將該舊歸檔無損拆分為「常駐薄索引 + 按需專題知識庫」雙層架構：`,
      repoDisplay ? `- 專案工作區: \`${repoDisplay}\`` : '',
      `- 總控會話 ID: \`${targetCoordId}\``,
      `- 待拆分歸檔專題: \`${topicId}\`（\`${relPath}\`，共 ${lineCount} 行 / ${byteSize} 位元組）`,
      '- 執行步驟：',
      `  1. 先呼叫 \`update_project_memory(mode="read", topic="${topicId}")\` 閱讀完整 \`${relPath}\`（必要時同時 \`update_project_memory(mode="read")\` 查看 \`.agents/rules/project-memory.md\`）。`,
      '  2. 按業務模組與領域語意將其中規則、架構契約與除錯經驗拆分為多個按需專題，逐篇呼叫 `update_project_memory(topic="<kebab-id>", title="...", keywords=[...], summary="...", mode="replace", content="...")` 寫入 `.agents/memory/<topic>.md`。',
      '  3. 呼叫 `update_project_memory(mode="replace", content="...")` 精煉 `.agents/rules/project-memory.md` 常駐薄索引（控制在 <= 60 行 / ~4KB，僅保留全域硬紅線、Worktree 合併規範與自動維護的專題索引表）。',
      `  4. 逐條核驗 \`${relPath}\` 中的關鍵約定無任何遺漏後，自動呼叫 \`update_project_memory(mode="delete", topic="${topicId}")\` 清理舊歸檔專題。`,
      `  5. 完成後向使用者回報新增專題清單、薄索引精簡情況及 \`${topicId}\` 清理結果。`,
    ].filter(Boolean);
    return {
      sendTitle: `[記憶整理] 智慧拆分歸檔專題 ${topicId}`,
      fullMessage: lines.join('\n'),
    };
  }

  const lines = [
    `[LEGACY_TOPIC_SPLIT_REQUEST] 用户在右侧知识库面板点击了归档专题 \`${topicId}\` 的「智能拆分」入口，请将该旧归档无损拆分为「常驻薄索引 + 按需专题知识库」双层结构：`,
    repoDisplay ? `- 项目工作区: \`${repoDisplay}\`` : '',
    `- 总控会话 ID: \`${targetCoordId}\``,
    `- 待拆分归档专题: \`${topicId}\`（\`${relPath}\`，共 ${lineCount} 行 / ${byteSize} 字节）`,
    '- 执行步骤：',
    `  1. 先调用 \`update_project_memory(mode="read", topic="${topicId}")\` 阅读完整 \`${relPath}\`（必要时同时 \`update_project_memory(mode="read")\` 查看 \`.agents/rules/project-memory.md\`）。`,
    '  2. 按业务模块与领域语义将其中规则、架构契约与排错经验拆分为多个按需专题，逐篇调用 `update_project_memory(topic="<kebab-id>", title="...", keywords=[...], summary="...", mode="replace", content="...")` 写入 `.agents/memory/<topic>.md`。',
    '  3. 调用 `update_project_memory(mode="replace", content="...")` 精炼 `.agents/rules/project-memory.md` 常驻薄索引（控制在 <= 60 行 / ~4KB，仅保留全局硬红线、Worktree 合入规范与自动维护的专题索引表）。',
    `  4. 逐条核验 \`${relPath}\` 中的关键约定无任何遗漏后，自动调用 \`update_project_memory(mode="delete", topic="${topicId}")\` 清理旧归档专题。`,
    `  5. 完成后向用户汇报新建专题清单、薄索引精简情况及 \`${topicId}\` 清理结果。`,
  ].filter(Boolean);
  return {
    sendTitle: `[记忆整理] 智能拆分归档专题 ${topicId}`,
    fullMessage: lines.join('\n'),
  };
}

export async function migrateProjectMemory({
  workspacePath = '',
  workspaceKey = '',
  conversationId = '',
  coordinatorId = '',
  projectId = '',
  action = '',
  topicId = '',
  topic = '',
} = {}) {
  const normAction = String(action || '').trim().toLowerCase();
  if (!['archive_legacy', 'request_coordinator_split', 'split_legacy_topic'].includes(normAction)) {
    throw new Error(
      `Unsupported memory migration action "${action}". Expected "archive_legacy", "request_coordinator_split", or "split_legacy_topic".`,
    );
  }

  const reg = loadRegistry({ bypassCache: true });
  assertNotRetiredCoordinator(reg, { coordinatorId, conversationId });

  let scope = await resolveProjectScope({
    workspacePath,
    conversationId: conversationId || coordinatorId,
    coordinatorId,
    projectId,
    reg,
  });
  if (!scope.scopeKey && workspaceKey) {
    const matchedCoord =
      reg.coordinators?.[workspaceKey] ||
      Object.values(reg.coordinators || {}).find((c) => isSameScopeKey(c?.key, workspaceKey)) ||
      null;
    if (matchedCoord) {
      scope = await resolveProjectScope({
        workspacePath: matchedCoord.repoRoot || matchedCoord.workspacePath || '',
        coordinatorId: matchedCoord.conversationId || '',
        projectId: matchedCoord.projectId || '',
        reg,
      });
    }
  }
  if (!scope.scopeKey) {
    throw new Error('Unable to resolve project scope for memory migration (fail-closed).');
  }
  if (workspaceKey && !isSameScopeKey(workspaceKey, scope.scopeKey)) {
    throw new Error(
      `Cross-project access denied: workspaceKey "${workspaceKey}" does not match resolved scope "${scope.scopeKey}".`,
    );
  }

  // Re-read registry after async scope resolution to eliminate stale TOCTOU window
  const freshReg = loadRegistry({ bypassCache: true });
  assertNotRetiredCoordinator(freshReg, { coordinatorId, conversationId });
  assertCoordinatorScopeForMemoryWrite(freshReg, scope.scopeKey, { coordinatorId, conversationId });
  const projectLabel = scope.label || (scope.baseDir ? basename(scope.baseDir) : 'Project');

  if (normAction === 'archive_legacy') {
    const res = archiveMemoryToLegacyTopic({
      baseDir: scope.baseDir,
      scopeKey: scope.scopeKey,
      projectName: projectLabel,
    });
    broadcastMemoryToActiveWorktrees(freshReg, scope);
    return {
      ok: true,
      action: 'archive_legacy',
      scopeKey: scope.scopeKey,
      ...res,
    };
  }

  if (normAction === 'split_legacy_topic') {
    const rawTopic = String(topicId || topic || '').trim();
    if (!rawTopic || !LEGACY_TOPIC_ID_RE.test(rawTopic)) {
      throw new Error(
        `Invalid legacy topic ID "${rawTopic}": only "legacy" or "legacy-*" topic IDs are allowed for legacy topic splitting.`,
      );
    }
    const cleanTopicId = validateTopicId(rawTopic);
    if (!LEGACY_TOPIC_ID_RE.test(cleanTopicId)) {
      throw new Error(
        `Invalid legacy topic ID "${rawTopic}": only "legacy" or "legacy-*" topic IDs are allowed for legacy topic splitting.`,
      );
    }

    const { coordRecord, targetCoordId, targetProjectId } = reverifyMemorySplitScope({
      scope,
      workspacePath,
      projectId,
      coordinatorId,
      conversationId,
    });

    const safeTopic = assertSafeTopicFileWithinScope(scope.baseDir, scope.scopeKey, cleanTopicId);
    if (!safeTopic.exists) {
      throw new Error(
        `Legacy topic "${cleanTopicId}" does not exist in this project scope (${getTopicRelativePath(cleanTopicId, scope.baseDir)}).`,
      );
    }
    const topicRec = readMemoryTopic(scope.baseDir, scope.scopeKey, cleanTopicId);
    if (!topicRec?.exists) {
      throw new Error(
        `Legacy topic "${cleanTopicId}" does not exist in this project scope (${topicRec?.relativePath || `.agents/memory/${cleanTopicId}.md`}).`,
      );
    }

    const nowMs = Date.now();
    for (const [k, ts] of splitLegacyRecentSent.entries()) {
      if (nowMs - ts >= SPLIT_LEGACY_DEDUP_WINDOW_MS) {
        splitLegacyRecentSent.delete(k);
      }
    }
    const dedupKey = `${normalizeScopeKeyForMatch(scope.scopeKey)}|${targetCoordId}|${cleanTopicId}`;
    if (splitLegacyInFlight.has(dedupKey)) {
      const err = new Error(
        `Legacy topic split for "${cleanTopicId}" is already in progress. Please wait a moment.`,
      );
      err.code = 'SPLIT_IN_PROGRESS';
      throw err;
    }
    const lastSentAt = splitLegacyRecentSent.get(dedupKey);
    if (lastSentAt && nowMs - lastSentAt < SPLIT_LEGACY_DEDUP_WINDOW_MS) {
      const err = new Error(
        `Split request for "${cleanTopicId}" was already sent to the Coordinator moments ago. Please wait before sending again.`,
      );
      err.code = 'SPLIT_DUPLICATE_RECENT';
      throw err;
    }

    const locale = resolveAppLocale();
    const repoDisplay = scope.baseDir || coordRecord?.repoRoot || coordRecord?.workspacePath || '';
    const { fullMessage, sendTitle } = buildLegacyTopicSplitPrompt({
      locale,
      repoDisplay,
      targetCoordId,
      topicId: cleanTopicId,
      topicRec,
    });

    splitLegacyInFlight.add(dedupKey);
    try {
      await deliverCoordinatorMemoryPrompt({
        targetCoordId,
        targetProjectId,
        fullMessage,
        sendTitle,
        onBeforeFallbackRetry: () =>
          reverifyMemorySplitScope({
            scope,
            workspacePath,
            projectId,
            coordinatorId,
            conversationId,
            expectedCoordId: targetCoordId,
          }),
      });
      splitLegacyRecentSent.set(dedupKey, Date.now());
    } finally {
      splitLegacyInFlight.delete(dedupKey);
    }

    return {
      ok: true,
      action: 'split_legacy_topic',
      topicId: cleanTopicId,
      scopeKey: scope.scopeKey,
      coordinatorId: targetCoordId,
      sentAt: new Date().toISOString(),
    };
  }

  // normAction === 'request_coordinator_split'
  const { coordRecord, targetCoordId, targetProjectId } = reverifyMemorySplitScope({
    scope,
    workspacePath,
    projectId,
    coordinatorId,
    conversationId,
  });

  const mem = readProjectMemory(scope.baseDir, scope.scopeKey);
  const locale = resolveAppLocale();
  const repoDisplay = scope.baseDir || coordRecord?.repoRoot || coordRecord?.workspacePath || '';
  const lines =
    locale === 'en'
      ? [
          '[MEMORY_MIGRATION_REQUEST] The user requested semantic refactoring of the oversized flat project-memory.md into the two-tier "thin index + on-demand topic knowledge" layout:',
          repoDisplay ? `- Workspace: \`${repoDisplay}\`` : '',
          `- Coordinator ID: \`${targetCoordId}\``,
          mem.path ? `- Source Memory File: \`${mem.path}\` (${mem.budget.lineCount} lines, ${mem.budget.byteSize} bytes)` : '',
          '- Instructions:',
          '  1. Call `update_project_memory(mode="read")` to inspect the full current `project-memory.md`.',
          '  2. Group module-specific contracts, invariants, and notes into semantic topics (e.g. `ls-rpc`, `sidecar-ui`, `registry-concurrency`) and write each via `update_project_memory(topic="<id>", title="...", keywords=[...], summary="...", mode="replace", content="...")` without losing important rules.',
          '  3. Rewrite `.agents/rules/project-memory.md` via `update_project_memory(mode="replace", content="...")` into a concise thin index (`<= 60` lines) keeping global hard guardrails, Worktree merge conventions, and the auto-maintained Topic Knowledge Index.',
          '  4. Report the created topics and thin-index reduction summary back to the user.',
        ].filter(Boolean)
      : [
          '[MEMORY_MIGRATION_REQUEST] 用户在右侧知识库看板触发了「智能拆分共享记忆」请求，请将当前超长的扁平 `project-memory.md` 无损重构为「薄索引 + 按需专题知识库」双层架构：',
          repoDisplay ? `- 项目工作区: \`${repoDisplay}\`` : '',
          `- 总控会话 ID: \`${targetCoordId}\``,
          mem.path ? `- 当前记忆文件: \`${mem.path}\`（共 ${mem.budget.lineCount} 行 / ${mem.budget.byteSize} 字节）` : '',
          '- 执行步骤：',
          '  1. 先调用 `update_project_memory(mode="read")` 读取当前完整 `project-memory.md`。',
          '  2. 按模块与领域语义将详细契约、并发不变量与排错笔记拆分为若干专题，逐篇调用 `update_project_memory(topic="<kebab-id>", title="...", keywords=[...], summary="...", mode="replace", content="...")` 无损沉淀至 `.agents/memory/<topic>.md`。',
          '  3. 调用 `update_project_memory(mode="replace", content="...")` 将 `.agents/rules/project-memory.md` 精简为 ≤ 60 行的常驻薄索引（仅保留全局硬红线、Worktree 合入规范与自动维护的专题索引表）。',
          '  4. 完成后向用户简洁汇报新建专题清单与薄索引精简前后的行数变化。',
        ].filter(Boolean);

  const fullMessage = lines.join('\n');
  const sendTitle =
    locale === 'en' ? '[Memory] Split project-memory into topics' : '[记忆升级] 语义拆分共享项目记忆';

  await deliverCoordinatorMemoryPrompt({
    targetCoordId,
    targetProjectId,
    fullMessage,
    sendTitle,
    onBeforeFallbackRetry: () =>
      reverifyMemorySplitScope({
        scope,
        workspacePath,
        projectId,
        coordinatorId,
        conversationId,
        expectedCoordId: targetCoordId,
      }),
  });

  return {
    ok: true,
    action: 'request_coordinator_split',
    scopeKey: scope.scopeKey,
    coordinatorId: targetCoordId,
    sentAt: new Date().toISOString(),
  };
}

async function resolveThreadRepoRoot(t, reg) {
  const candidates = [
    t.repoRoot,
    t.workspaceKey ? reg?.coordinators?.[t.workspaceKey]?.repoRoot : '',
    t.workspacePath,
  ].filter(Boolean);
  for (const c of candidates) {
    if (!existsSync(c)) continue;
    const info = await resolveRepoInfo(c);
    if (info.mainRepoRoot || info.repoRoot) {
      return info.mainRepoRoot || info.repoRoot;
    }
  }
  if (t.worktreePath && existsSync(t.worktreePath)) {
    const info = await resolveRepoInfo(t.worktreePath);
    if (info.mainRepoRoot || info.repoRoot) {
      return info.mainRepoRoot || info.repoRoot;
    }
  }
  return '';
}

async function resolveCleanupBaseRef(repoRoot, preferredRefOrOpts = '') {
  const opts =
    preferredRefOrOpts && typeof preferredRefOrOpts === 'object'
      ? { ...preferredRefOrOpts, force: true }
      : { preferredRef: preferredRefOrOpts, force: true };
  const resolved = await resolveBaseBranchRef(repoRoot, opts);
  return resolved?.ref || '';
}

async function getCheckedOutWorktreeBranches(repoRoot) {
  const branches = new Set();
  const res = await runGitResult(['worktree', 'list', '--porcelain'], repoRoot, 8000);
  if (res.ok) {
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.match(/^branch\s+refs\/heads\/(.+)$/);
      if (m) branches.add(m[1].trim());
    }
  }
  const headRes = await runGitResult(['symbolic-ref', '--quiet', 'HEAD'], repoRoot, 5000);
  if (headRes.ok) {
    const m = headRes.stdout.trim().match(/^refs\/heads\/(.+)$/);
    if (m) branches.add(m[1].trim());
  }
  return branches;
}

async function checkBranchMerged(repoRoot, { targetBranch, headSha, baseRef }) {
  if (!baseRef) {
    return {
      ok: false,
      merged: false,
      mergeMethod: '',
      error: 'Could not resolve base branch or HEAD for merge check.',
    };
  }
  const refsToCheck = [];
  if (targetBranch) {
    const existsRes = await runGitResult(
      ['show-ref', '--verify', `refs/heads/${targetBranch}`],
      repoRoot,
      5000,
    );
    if (existsRes.ok) {
      refsToCheck.push({ label: targetBranch, ref: `refs/heads/${targetBranch}`, sha: existsRes.stdout.trim() });
    }
  }
  if (headSha && !refsToCheck.some((r) => r.sha === headSha)) {
    refsToCheck.push({ label: headSha.slice(0, 7), ref: headSha, sha: headSha });
  }
  let usedCherryPick = false;
  for (const item of refsToCheck) {
    const ancRes = await runGitResult(
      ['merge-base', '--is-ancestor', item.ref, baseRef],
      repoRoot,
      8000,
    );
    if (ancRes.ok) continue;
    if (ancRes.code === 1) {
      const cherryCheck = await checkCherryPickMerged(repoRoot, baseRef, item.ref);
      if (cherryCheck.ok && cherryCheck.cherryMerged) {
        usedCherryPick = true;
        continue;
      }
      if (!cherryCheck.ok && cherryCheck.error) {
        return {
          ok: false,
          merged: false,
          mergeMethod: '',
          error: cherryCheck.error,
        };
      }
      return {
        ok: true,
        merged: false,
        mergeMethod: '',
        error: `Branch "${item.label}" has unmerged commit(s) not in "${baseRef}".`,
      };
    }
    return {
      ok: false,
      merged: false,
      mergeMethod: '',
      error: ancRes.error || `Failed to verify merge status of "${item.label}" against "${baseRef}".`,
    };
  }
  return {
    ok: true,
    merged: true,
    mergeMethod: usedCherryPick ? 'cherry-pick' : 'merge',
    error: '',
  };
}

async function tryDeleteThreadBranch({
  repoRoot,
  branch,
  baseRef,
  forceWorktree,
  forceDeleteBranch = false,
}) {
  if (!repoRoot || !branch || !existsSync(repoRoot)) {
    return { deleted: false, error: '' };
  }
  if (branch === baseRef || branch === 'HEAD') {
    return { deleted: false, error: '' };
  }
  const existsRes = await runGitResult(
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    repoRoot,
    5000,
  );
  if (!existsRes.ok) {
    return { deleted: false, error: '' };
  }
  const checkedOut = await getCheckedOutWorktreeBranches(repoRoot);
  if (checkedOut.has(branch)) {
    return { deleted: false, error: '' };
  }
  const delFlag = forceWorktree || forceDeleteBranch ? '-D' : '-d';
  const delRes = await runGitResult(['branch', delFlag, branch], repoRoot, 8000);
  if (delRes.ok) {
    return { deleted: true, error: '' };
  }
  return { deleted: false, error: delRes.error || `Failed to delete branch ${branch}` };
}

function clearThreadWorktreeFields(threadId, convId) {
  const db = openStoreDb();
  const nowIso = new Date().toISOString();
  return runInWriteTransaction(db, (txDb) => {
    let target = threadId
      ? queryThreadById(txDb, threadId, { includeTaskPrompt: false })
      : null;
    if (!target && convId) {
      target = queryThreadByConversationId(txDb, convId, { includeTaskPrompt: false });
    }
    if (!target?.threadId) return null;
    const res = updateThreadFieldsOptimistic(
      txDb,
      target.threadId,
      (freshT) => {
        freshT.worktreePath = '';
        freshT.git = null;
        freshT.updatedAt = nowIso;
        return freshT;
      },
      { nowIso },
    );
    return res?.thread || null;
  });
}

function makeCleanupResult(t, overrides = {}) {
  return {
    ok: true,
    threadId: t.threadId,
    worktreeRemoved: false,
    branchDeleted: false,
    pruned: false,
    skippedReason: '',
    worktreeError: '',
    removedWorktreePath: '',
    deletedBranch: '',
    thread: t,
    ...overrides,
  };
}

function makeRemoveFailureResult(t, rawError) {
  const errText = rawError || 'git worktree remove failed';
  const isLock = WORKTREE_LOCK_ERR_RE.test(errText);
  return makeCleanupResult(t, {
    ok: false,
    skippedReason: isLock ? 'file_locked' : 'remove_failed',
    worktreeError: isLock
      ? `Worktree directory is locked or in use by another process (close terminals or editors inside it and retry): ${errText}`
      : errText,
  });
}

async function finalizeWorktreeRemoval({
  t,
  repoRoot,
  branch,
  baseRef,
  forceWorktree,
  forceDeleteBranch = false,
  deleteBranch,
  worktreePath,
}) {
  await runGitResult(['worktree', 'prune'], repoRoot, 10000);
  let branchDeleted = false;
  let branchError = '';
  if (deleteBranch && branch) {
    const brRes = await tryDeleteThreadBranch({
      repoRoot,
      branch,
      baseRef,
      forceWorktree,
      forceDeleteBranch,
    });
    branchDeleted = brRes.deleted;
    branchError = brRes.error;
  }
  const updated = clearThreadWorktreeFields(t.threadId, t.conversationId) || {
    ...t,
    worktreePath: '',
    git: null,
  };
  invalidateWorktreeGitCache(worktreePath);
  if (repoRoot) invalidateWorktreeGitCache(repoRoot);
  return makeCleanupResult(updated, {
    worktreeRemoved: true,
    branchDeleted,
    worktreeError: branchError,
    removedWorktreePath: worktreePath,
    deletedBranch: branchDeleted ? branch : '',
  });
}

export async function cleanupThreadWorktree(threadIdOrOpts, optsArg = {}) {
  let threadId = threadIdOrOpts;
  let opts = optsArg;
  if (threadIdOrOpts && typeof threadIdOrOpts === 'object') {
    threadId = threadIdOrOpts.threadId;
    opts = { ...threadIdOrOpts, ...optsArg };
  }
  const {
    forceWorktree = false,
    deleteBranch = true,
    workspacePath = '',
    workspace = '',
    workspaceKey = '',
    coordinatorId = '',
    conversationId = '',
    projectId = '',
    requireScope = false,
  } = opts || {};

  if (!threadId) {
    throw new Error('`threadId` is required.');
  }

  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  assertNotRetiredCoordinator(dbCtx, {
    coordinatorId: coordinatorId || opts?.coordinatorId || '',
    conversationId: conversationId || opts?.conversationId || '',
  });
  const { thread: t } = await resolveScopedThreadTarget({
    threadId,
    workspacePath: workspacePath || workspace,
    workspaceKey,
    coordinatorId,
    conversationId,
    projectId,
    requireScope: Boolean(requireScope),
    reg: dbCtx,
  });

  const worktreePath = t.worktreePath || '';
  const storedBranch = t.branch || t.git?.branch || '';

  if (!worktreePath) {
    const updated = t.git !== null ? clearThreadWorktreeFields(t.threadId, t.conversationId) || t : t;
    return makeCleanupResult(updated);
  }

  const repoRoot = await resolveThreadRepoRoot(t, dbCtx);
  const coordDefaultBranch = resolveThreadCoordDefaultBranch(t, dbCtx);

  // Already-missing directory: prune stale Git worktree metadata and clear registry
  if (!existsSync(worktreePath)) {
    let branchDeleted = false;
    let branchError = '';
    if (repoRoot && existsSync(repoRoot)) {
      await runGitResult(['worktree', 'prune'], repoRoot, 10000);
      if (deleteBranch && storedBranch) {
        const resolvedBase = await resolveCleanupBaseRef(repoRoot, {
          preferredRef: t.baseRef,
          defaultBranch: coordDefaultBranch,
          excludeBranch: storedBranch,
        });
        const mergeCheck = forceWorktree
          ? { ok: true, merged: true, mergeMethod: '' }
          : await checkBranchMerged(repoRoot, {
              targetBranch: storedBranch,
              headSha: '',
              baseRef: resolvedBase,
            });
        if (mergeCheck.ok && mergeCheck.merged) {
          const brRes = await tryDeleteThreadBranch({
            repoRoot,
            branch: storedBranch,
            baseRef: resolvedBase,
            forceWorktree,
            forceDeleteBranch: mergeCheck.mergeMethod === 'cherry-pick',
          });
          branchDeleted = brRes.deleted;
          branchError = brRes.error;
        }
      }
    }
    const updated = clearThreadWorktreeFields(t.threadId, t.conversationId) || {
      ...t,
      worktreePath: '',
      git: null,
    };
    invalidateWorktreeGitCache(worktreePath);
    if (repoRoot) invalidateWorktreeGitCache(repoRoot);
    return makeCleanupResult(updated, {
      branchDeleted,
      pruned: true,
      skippedReason: 'already_missing',
      worktreeError: branchError,
      removedWorktreePath: worktreePath,
      deletedBranch: branchDeleted ? storedBranch : '',
    });
  }

  if (!repoRoot || !existsSync(repoRoot)) {
    return makeCleanupResult(t, {
      ok: false,
      skippedReason: 'missing_repo_root',
      worktreeError: 'Could not locate Git repository root for worktree.',
    });
  }

  // If a prior interrupted/locked removal already removed .git inside worktreePath, clean up the leftover folder safely
  if (!existsSync(join(worktreePath, '.git'))) {
    const resolvedBase = await resolveCleanupBaseRef(repoRoot, {
      preferredRef: t.baseRef,
      defaultBranch: coordDefaultBranch,
      excludeBranch: storedBranch,
    });
    let entries = [];
    try {
      entries = readdirSync(worktreePath);
    } catch {
      entries = [];
    }
    if (entries.length > 0 && !forceWorktree) {
      return makeCleanupResult(t, {
        ok: false,
        skippedReason: 'not_a_worktree',
        worktreeError:
          'Worktree directory is missing .git metadata and is not empty (use forceWorktree=true to delete).',
      });
    }
    let mergeMethod = '';
    if (!forceWorktree && storedBranch) {
      const mergeCheck = await checkBranchMerged(repoRoot, {
        targetBranch: storedBranch,
        headSha: '',
        baseRef: resolvedBase,
      });
      if (!mergeCheck.ok) {
        return makeCleanupResult(t, {
          ok: false,
          skippedReason: 'merge_check_failed',
          worktreeError: mergeCheck.error,
        });
      }
      if (!mergeCheck.merged) {
        return makeCleanupResult(t, {
          skippedReason: 'unmerged_commits',
          worktreeError: mergeCheck.error,
        });
      }
      mergeMethod = mergeCheck.mergeMethod || '';
    }
    try {
      rmSync(worktreePath, { recursive: true, force: true });
    } catch (rmErr) {
      return makeRemoveFailureResult(t, rmErr?.message || 'Failed to remove leftover worktree directory');
    }
    return finalizeWorktreeRemoval({
      t,
      repoRoot,
      branch: storedBranch,
      baseRef: resolvedBase,
      forceWorktree,
      forceDeleteBranch: mergeMethod === 'cherry-pick',
      deleteBranch,
      worktreePath,
    });
  }

  const headBranchRes = await runGitResult(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath, 5000);
  const headShaRes = await runGitResult(['rev-parse', 'HEAD'], worktreePath, 5000);
  const checkedBranch = headBranchRes.ok ? headBranchRes.stdout.trim() : '';
  const targetBranch = checkedBranch && checkedBranch !== 'HEAD' ? checkedBranch : storedBranch;
  const wtHeadSha = headShaRes.ok ? headShaRes.stdout.trim() : '';
  const resolvedBase = await resolveCleanupBaseRef(repoRoot, {
    preferredRef: t.baseRef,
    defaultBranch: coordDefaultBranch,
    excludeBranch: targetBranch,
  });

  let hadOnlyInjectedUntracked = false;
  let mergeMethod = '';
  if (!forceWorktree) {
    const statusRes = await runGitResult(['status', '--porcelain', '-uall'], worktreePath, 8000);
    if (!statusRes.ok) {
      return makeCleanupResult(t, {
        ok: false,
        skippedReason: 'status_failed',
        worktreeError: statusRes.error || 'Failed to inspect worktree cleanliness.',
      });
    }
    const rawLines = statusRes.stdout.split(/\r?\n/).filter((l) => l.trim());
    const dirtyLines = rawLines.filter((l) => !INJECTED_RULE_UNTRACKED_RE.test(l));
    if (dirtyLines.length > 0) {
      return makeCleanupResult(t, {
        skippedReason: 'uncommitted_changes',
        worktreeError: `Worktree has ${dirtyLines.length} uncommitted change(s).`,
      });
    }
    hadOnlyInjectedUntracked = rawLines.length > 0;

    const mergeCheck = await checkBranchMerged(repoRoot, {
      targetBranch,
      headSha: wtHeadSha,
      baseRef: resolvedBase,
    });
    if (!mergeCheck.ok) {
      return makeCleanupResult(t, {
        ok: false,
        skippedReason: 'merge_check_failed',
        worktreeError: mergeCheck.error,
      });
    }
    if (!mergeCheck.merged) {
      return makeCleanupResult(t, {
        skippedReason: 'unmerged_commits',
        worktreeError: mergeCheck.error,
      });
    }
    mergeMethod = mergeCheck.mergeMethod || '';
  }

  if (hadOnlyInjectedUntracked) {
    await appendWorktreeExclude(worktreePath, WORKTREE_MEMORY_EXCLUDE_PATTERNS);
  }

  const removeArgs = forceWorktree
    ? ['worktree', 'remove', '--force', worktreePath]
    : ['worktree', 'remove', worktreePath];
  const removeRes = await runGitResult(removeArgs, repoRoot, 20000);

  if (!removeRes.ok && existsSync(worktreePath)) {
    return makeRemoveFailureResult(t, removeRes.error);
  }

  return finalizeWorktreeRemoval({
    t,
    repoRoot,
    branch: targetBranch,
    baseRef: resolvedBase,
    forceWorktree,
    forceDeleteBranch: mergeMethod === 'cherry-pick',
    deleteBranch,
    worktreePath,
  });
}

export async function archiveThread(threadIdOrOpts, optsArg = {}) {
  let threadId = threadIdOrOpts;
  let opts = optsArg;
  if (threadIdOrOpts && typeof threadIdOrOpts === 'object') {
    threadId = threadIdOrOpts.threadId;
    opts = { ...threadIdOrOpts, ...optsArg };
  }
  const {
    removeWorktree = true,
    forceWorktree = false,
    deleteBranch = true,
    workspacePath = '',
    workspace = '',
    workspaceKey = '',
    coordinatorId = '',
    conversationId = '',
    projectId = '',
    requireScope = false,
    claudeDeps = null,
  } = opts || {};

  if (!threadId) {
    throw new Error('`threadId` is required.');
  }

  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  assertNotRetiredCoordinator(dbCtx, {
    coordinatorId: coordinatorId || opts?.coordinatorId || '',
    conversationId: conversationId || opts?.conversationId || '',
  });
  const { thread: t } = await resolveScopedThreadTarget({
    threadId,
    workspacePath: workspacePath || workspace,
    workspaceKey,
    coordinatorId,
    conversationId,
    projectId,
    requireScope: Boolean(requireScope),
    reg: dbCtx,
  });

  const archiveEngine = getThreadEngineType(t);
  const isClaude = archiveEngine === 'claude';
  const isCodex = archiveEngine === 'codex';
  const isExternalCli = isCodex || isClaude;
  const cliStateKey = isClaude ? 'claude' : 'codex';
  const cliAdapter = isClaude
    ? claudeDeps && typeof claudeDeps === 'object'
      ? createClaudeEngineAdapter(claudeDeps)
      : getDefaultClaudeAdapter()
    : isCodex
      ? getDefaultCodexAdapter()
      : null;
  if (isExternalCli && cliAdapter) {
    try {
      await cliAdapter.archiveCleanup(t);
    } catch {
      // Ignore cleanup errors on archive
    }
    if (isClaude && t.claude?.transport === 'ssh' && t.claude?.ssh?.serialLockKey) {
      releaseClaudeSshSerialLock({
        hostKey: t.claude.ssh.serialLockKey,
        claimToken: t.claude.ssh.serialLockToken || '',
      });
    }
  } else {
    try {
      await updateConversation(t.conversationId, { archived: true });
    } catch {
      // Ignore if already archived/deleted
    }
  }

  const archivedAt = new Date().toISOString();
  const wasRunningAtArchive =
    t.runState === 'RUN_STATE_RUNNING' || Boolean(t.hasPendingBgTask);
  t.archived = true;
  t.archivedAt = archivedAt;
  t.updatedAt = archivedAt;
  if (t.runState === 'RUN_STATE_RUNNING') {
    t.runState = 'RUN_STATE_IDLE';
    if (!t.lastCompletedAt) t.lastCompletedAt = archivedAt;
  }
  if (isExternalCli) {
    if (!t[cliStateKey] || typeof t[cliStateKey] !== 'object') t[cliStateKey] = {};
    if (!t[cliStateKey].exitedAt) {
      t[cliStateKey].exitedAt = archivedAt;
      t[cliStateKey].exitedTurnSeq = Number(t[cliStateKey].turnSeq) || 1;
    }
  }
  // Seal terminal snapshot locally (zero LS RPC, zero Git, zero transcript_full reads)
  // because syncThreads() skips archived threads during hot polling.
  const archivedLiveAct =
    isExternalCli && cliAdapter
      ? cliAdapter.peekActivity(t, { runState: 'RUN_STATE_IDLE' })
      : peekLiveActivity(t.conversationId, {
          runState: 'RUN_STATE_IDLE',
          canceledAt: t.canceledAt || '',
          bgTasksKilledAt: t.bgTasksKilledAt || '',
        });
  let frozenDuration = null;
  try {
    const computedForArchive = computeThreadDuration(
      {
        ...t,
        archived: false,
        lastCompletedAt: t.lastCompletedAt || archivedAt,
      },
      {
        isRunning: wasRunningAtArchive,
        nowMs: Date.parse(archivedAt) || Date.now(),
      },
    );
    frozenDuration = freezeDurationSnapshot(computedForArchive || t.duration || null);
  } catch {
    frozenDuration = freezeDurationSnapshot(t.duration || null);
  }
  if (frozenDuration) {
    t.duration = frozenDuration;
  }
  if (isExternalCli && cliAdapter) {
    try {
      const cliUsage = cliAdapter.extractUsage(t);
      if (cliUsage && !t.usage) {
        t.usage = cliUsage;
      }
    } catch {
      // Non-fatal
    }
  } else {
    try {
      await resolveThreadModelInfo(t, {
        forceLsCheck: false,
        convUpdatedAt: archivedAt,
        convRunState: t.runState || 'RUN_STATE_IDLE',
      });
    } catch {
      // Non-fatal: archiving must succeed even if offline transcript metadata is unreadable
    }
  }

  seenRunningThreadIds.delete(t.threadId);
  await runInWriteTransactionAsync(db, (txDb) => {
    const res = updateThreadFieldsOptimistic(
      txDb,
      t.threadId,
      (freshT) => {
        freshT.archived = true;
        freshT.archivedAt = archivedAt;
        freshT.updatedAt = archivedAt;
        if (freshT.runState === 'RUN_STATE_RUNNING') {
          freshT.runState = 'RUN_STATE_IDLE';
          if (!freshT.lastCompletedAt) freshT.lastCompletedAt = archivedAt;
        }
        if (isExternalCli && t[cliStateKey]) {
          freshT[cliStateKey] = { ...(freshT[cliStateKey] || {}), ...t[cliStateKey] };
        }
        freshT.hasPendingBgTask = false;
        freshT.activeTool = '';
        freshT.activeToolObj = null;
        freshT.bucket = 'archived';
        freshT.waitingReason = '';
        if (archivedLiveAct.lastSummary && !freshT.lastSummary) {
          freshT.lastSummary = archivedLiveAct.lastSummary;
        }
        if (archivedLiveAct.toolStepCount > 0 && !(Number(freshT.toolStepCount) > 0)) {
          freshT.toolStepCount = archivedLiveAct.toolStepCount;
        }
        if (archivedLiveAct.stepsProgress && !freshT.stepsProgress) {
          freshT.stepsProgress = archivedLiveAct.stepsProgress;
        }
        if (archivedLiveAct.stepsList && !freshT.stepsList) {
          freshT.stepsList = archivedLiveAct.stepsList;
        }
        if (t.modelDisplayName && !freshT.modelDisplayName) {
          freshT.modelDisplayName = t.modelDisplayName;
        }
        if (t.resolvedModel && !freshT.resolvedModel) {
          freshT.resolvedModel = t.resolvedModel;
        }
        if (t.modelEnum && !freshT.modelEnum) {
          freshT.modelEnum = t.modelEnum;
        }
        if (t.usage && !freshT.usage) {
          freshT.usage = t.usage;
        }
        if (frozenDuration) {
          freshT.duration = frozenDuration;
        } else if (freshT.duration?.activeRunStartedAt) {
          freshT.duration = freezeDurationSnapshot(freshT.duration);
        }
        return freshT;
      },
      { nowIso: archivedAt },
    );
    const archivedScopeKey = res?.thread?.workspaceKey || t.workspaceKey || '';
    if (archivedScopeKey) {
      mutateWatchdogThreadInDb(
        txDb,
        archivedScopeKey,
        res?.thread?.threadId || t.threadId,
        (cur) => {
          if (!cur) return null;
          return {
            ...cur,
            state: 'cleared',
            stalled: false,
            stallReason: '',
            stallFingerprint: '',
            stalledSinceAt: '',
            stalledDurationMs: 0,
            mismatchSinceAt: '',
            pendingDelivery: false,
            pendingDeliveryReason: '',
            pendingDeliveryPayload: null,
            deliveryState: '',
            deliveryClaimToken: '',
            deliveryClaimedAt: '',
            deliveryClaimOwner: '',
            snoozedUntil: '',
            snoozedFingerprint: '',
            updatedAt: archivedAt,
          };
        },
        { createScopeIfMissing: false, nowIso: archivedAt },
      );
    }
  });
  t.hasPendingBgTask = false;
  t.activeTool = '';
  t.activeToolObj = null;
  t.bucket = 'archived';
  t.waitingReason = '';
  if (archivedLiveAct.lastSummary && !t.lastSummary) t.lastSummary = archivedLiveAct.lastSummary;
  if (archivedLiveAct.toolStepCount > 0 && !(Number(t.toolStepCount) > 0)) {
    t.toolStepCount = archivedLiveAct.toolStepCount;
  }

  let cleanup = {
    ok: true,
    threadId: t.threadId,
    worktreeRemoved: false,
    branchDeleted: false,
    pruned: false,
    skippedReason: '',
    worktreeError: '',
    removedWorktreePath: '',
    deletedBranch: '',
    thread: t,
  };

  if (removeWorktree && t.worktreePath) {
    cleanup = await cleanupThreadWorktree(t.threadId, { forceWorktree, deleteBranch });
  }
  if (t.worktreePath) {
    invalidateWorktreeGitCache(t.worktreePath);
  }

  const finalThread =
    (await runInWriteTransactionAsync(db, (txDb) =>
      updateThreadFieldsOptimistic(
        txDb,
        t.threadId,
        (rec) => {
          if (!rec.archived || !rec.archivedAt) {
            rec.archived = true;
            rec.archivedAt = rec.archivedAt || archivedAt;
            rec.updatedAt = archivedAt;
            return rec;
          }
          return null;
        },
        { nowIso: new Date().toISOString() },
      ),
    ))?.thread ||
    queryThreadById(db, t.threadId, { includeTaskPrompt: true }) ||
    cleanup.thread ||
    t;

  const decCtx = finalThread.workspaceKey
    ? loadScopeContextFromDb(finalThread.workspaceKey, {
        db,
        includeActiveThreads: false,
        includeTasks: true,
        includeArchivedTasks: true,
      })
    : dbCtx;
  const decoratedThread = decorateThreadRecord(finalThread, decCtx);
  pruneSyncClaimsForThread(decoratedThread.threadId);
  const archTaskId = String(finalThread.taskId || '').trim();
  if (!isTaskDossierRefreshThread(finalThread) && archTaskId) {
    const archTask = queryTasksByKeys(db, [archTaskId])[archTaskId] || null;
    if (
      archTask &&
      (!finalThread.workspaceKey ||
        !archTask.workspaceKey ||
        isSameScopeKey(finalThread.workspaceKey, archTask.workspaceKey))
    ) {
      await handleLifecycleDossierAutoSync({
        db,
        scopeKey: archTask.workspaceKey || finalThread.workspaceKey || '',
        task: archTask,
        taskKey: archTask.taskKey,
        thread: decoratedThread || finalThread,
        eventKind: 'thread_archived',
        eventKey: `thread_archived:${finalThread.threadId}:${finalThread.archivedAt || archivedAt}:${cleanup.worktreeRemoved ? '1' : '0'}`,
        worktreeRemoved: Boolean(cleanup.worktreeRemoved),
        nowIso: finalThread.archivedAt || archivedAt,
      }).catch(() => {});
    }
  }
  return {
    ok: true,
    threadId: decoratedThread.threadId,
    ...(decoratedThread.projectSeq ? { projectSeq: decoratedThread.projectSeq } : {}),
    ...(decoratedThread.localId ? { localId: decoratedThread.localId } : {}),
    archived: true,
    worktreeRemoved: Boolean(cleanup.worktreeRemoved),
    branchDeleted: Boolean(cleanup.branchDeleted),
    pruned: Boolean(cleanup.pruned),
    skippedReason: cleanup.skippedReason || '',
    worktreeError: cleanup.worktreeError || '',
    removedWorktreePath: cleanup.removedWorktreePath || '',
    deletedBranch: cleanup.deletedBranch || '',
    thread: decoratedThread,
  };
}

function sanitizeWindowsCmdArg(val) {
  return String(val ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r?\n/g, ' ')
    .replace(/"/g, '＂')
    .replace(/%/g, '％')
    .replace(/!/g, '！')
    .replace(/\^/g, '＾');
}

function quoteWindowsCmdExePath(exePath) {
  const s = String(exePath ?? '').replace(/[\r\n\u0000"]/g, '');
  return `"${s}"`;
}

export function quoteWindowsCmdArg(val) {
  return `"${sanitizeWindowsCmdArg(val)}"`;
}

export function invokeAgentApiSend({
  conversationId,
  message,
  title,
  projectId,
  timeoutMs = 12000,
}) {
  let exe = resolveAgentApiExe();
  const ep = resolveLsEndpoint();
  let isWinBatch = process.platform === 'win32' && /\.(?:bat|cmd)$/i.test(exe);
  if (isWinBatch) {
    // Prefer invoking the underlying real language_server binary directly to bypass cmd.exe completely
    const directTarget = resolveAgentApiShimTargetFile(exe);
    if (directTarget) {
      exe = directTarget;
      isWinBatch = /\.(?:bat|cmd)$/i.test(exe);
    }
  }
  const exeBase = basename(exe).toLowerCase();
  const isDirectAgentApi =
    exeBase === 'agentapi' ||
    exeBase === 'agentapi.exe' ||
    exeBase === 'agentapi.cmd' ||
    exeBase === 'agentapi.bat';
  const args = isDirectAgentApi ? ['send-message'] : ['agentapi', 'send-message'];
  if (title) args.push(`--title=${title}`);
  args.push(conversationId, message);

  // Sanitize child env so agentapi never inherits static daemon project/conversation env vars
  const env = { ...process.env };
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  if (ep?.address && !env.ANTIGRAVITY_LS_ADDRESS) env.ANTIGRAVITY_LS_ADDRESS = ep.address;
  if (ep?.csrfToken && !env.ANTIGRAVITY_CSRF_TOKEN) env.ANTIGRAVITY_CSRF_TOKEN = ep.csrfToken;
  if (projectId && projectId !== 'outside-of-project') {
    env.ANTIGRAVITY_PROJECT_ID = projectId;
  } else {
    delete env.ANTIGRAVITY_PROJECT_ID;
  }

  const spawnExe = isWinBatch ? process.env.ComSpec || 'cmd.exe' : exe;
  const spawnArgs = isWinBatch
    ? ['/d', '/s', '/c', `"${quoteWindowsCmdExePath(exe)} ${args.map(quoteWindowsCmdArg).join(' ')}"`]
    : args;
  const execOpts = {
    env,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
  };

  return new Promise((resolveSend, rejectSend) => {
    let settled = false;
    let child = null;

    const fail = (errObj) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      rejectSend(errObj);
    };

    const hardTimer = setTimeout(() => {
      if (settled) return;
      try {
        child?.kill?.('SIGKILL');
      } catch {
        // Ignore kill error
      }
      const timeoutErr = new Error(`agentapi send-message timed out after ${timeoutMs}ms`);
      timeoutErr.code = 'ETIMEDOUT';
      timeoutErr.killed = true;
      timeoutErr.isTimeout = true;
      fail(timeoutErr);
    }, timeoutMs + 250);
    hardTimer.unref?.();

    child = execFile(spawnExe, spawnArgs, execOpts, (err, stdout, stderr) => {
      if (settled) return;
      const out = String(stdout || '').trim();
      const errText = String(stderr || '').trim();
      if (err) {
        const msg = errText || out || err.message || 'agentapi send-message failed';
        const sendErr = new Error(msg);
        sendErr.code = err.code;
        sendErr.killed = Boolean(err.killed);
        sendErr.isTimeout = Boolean(err.killed && err.signal);
        fail(sendErr);
        return;
      }
      if (out.startsWith('{')) {
        try {
          const parsed = JSON.parse(out);
          if (parsed?.error) {
            fail(new Error(String(parsed.error)));
            return;
          }
        } catch {
          // Non-JSON stdout; treat exit 0 as success
        }
      }
      settled = true;
      clearTimeout(hardTimer);
      resolveSend({ queued: true, output: out });
    });
  });
}

function formatModelAliasDisplay(rawAlias) {
  const clean = String(rawAlias || '').trim();
  if (!clean) return '';
  const stripped = clean.replace(/^MODEL_ALIAS_/i, '');
  if (/^auto$/i.test(stripped)) return 'Auto';
  const formatted = stripped ? formatModelDisplay(stripped) : clean;
  return sanitizeModelDisplayText(formatted || clean);
}

async function resolveModelOverrideForSend({
  model = '',
  modelEnum = '',
  modelOrAlias = null,
  modelDisplayName = '',
} = {}) {
  const rawModel = String(model || '').trim();
  const rawOrAlias = modelOrAlias && typeof modelOrAlias === 'object' ? modelOrAlias : null;
  const rawEnum = String(modelEnum || rawOrAlias?.model || '').trim();
  const rawAlias = String(rawOrAlias?.alias || '').trim();
  const rawDisplay = String(modelDisplayName || '').trim();

  const hasOverride = Boolean(rawModel || rawEnum || rawAlias);
  if (!hasOverride) {
    return { hasOverride: false };
  }

  if (rawModel && isTierAlias(rawModel) && !rawEnum && !rawAlias) {
    throw new Error(
      `Model tier alias "${rawModel}" cannot switch an existing thread; select a concrete model.`,
    );
  }

  const catalogMatch =
    (rawEnum ? await findSelectableModelMatch(rawEnum) : null) ||
    (rawModel ? await findSelectableModelMatch(rawModel) : null) ||
    (rawAlias ? await findSelectableModelMatch(rawAlias) : null);

  const effectiveEnum =
    (isConcreteModelEnum(catalogMatch?.modelEnum) ? catalogMatch.modelEnum : '') ||
    (isConcreteModelEnum(rawEnum) ? rawEnum : '') ||
    (isConcreteModelEnum(rawModel) ? rawModel : '');
  const effectiveAlias =
    catalogMatch?.modelAlias ||
    rawAlias ||
    (/^MODEL_ALIAS_/i.test(rawModel) ? rawModel : '');
  const effectiveOrAlias =
    catalogMatch?.modelOrAlias ||
    (effectiveEnum ? { model: effectiveEnum } : effectiveAlias ? { alias: effectiveAlias } : null);

  const rawCandidateId = String(catalogMatch?.modelId || catalogMatch?.id || '').trim();
  const cleanCatalogModelId =
    rawCandidateId &&
    (!/^MODEL_/i.test(rawCandidateId) || isConcreteModelEnum(rawCandidateId)) &&
    !isHumanDisplayLabel(rawCandidateId) &&
    !isTierAlias(rawCandidateId)
      ? rawCandidateId
      : '';
  const cleanRawModelId =
    rawModel &&
    !/^MODEL_/i.test(rawModel) &&
    !isHumanDisplayLabel(rawModel) &&
    !isTierAlias(rawModel)
      ? rawModel
      : '';
  const effectiveModelId = cleanCatalogModelId || cleanRawModelId || effectiveEnum;

  const hasConcreteSlug = Boolean(
    effectiveModelId && !isTierAlias(effectiveModelId) && !isHumanDisplayLabel(effectiveModelId),
  );

  if (!effectiveEnum && !effectiveOrAlias && !hasConcreteSlug) {
    throw new Error(`Could not resolve concrete model identifier for "${rawModel || rawEnum}".`);
  }

  const fallbackTarget = effectiveModelId || effectiveEnum;
  const effectiveDisplayName = sanitizeModelDisplayText(
    rawDisplay ||
      catalogMatch?.label ||
      (fallbackTarget
        ? (await resolveNonTierModelDisplay(fallbackTarget, { allowCachedOnly: true })) ||
          formatModelDisplay(fallbackTarget)
        : formatModelAliasDisplay(effectiveAlias)),
  );

  return {
    hasOverride: true,
    modelId: effectiveModelId,
    modelEnum: effectiveEnum,
    modelOrAlias: effectiveOrAlias,
    modelDisplayName: effectiveDisplayName,
    catalogMatch: catalogMatch || null,
  };
}

function assertScopedCallerIdentity(
  reg,
  targetScopeKey,
  { coordinatorId = '', conversationId = '', thread = null } = {},
) {
  const cleanCoordId = String(coordinatorId || '').trim();
  const cleanConvId = String(conversationId || '').trim();

  if (cleanCoordId) {
    const scopeCoord =
      (targetScopeKey && lookupCoordinatorForScope(reg, { scopeKey: targetScopeKey })) || null;
    const matchesScopeCoord = Boolean(
      scopeCoord?.conversationId && scopeCoord.conversationId === cleanCoordId,
    );
    const matchesThreadCoord = Boolean(
      thread?.coordinatorId && thread.coordinatorId === cleanCoordId,
    );
    const matchesScopeThread = Boolean(
      !thread &&
        targetScopeKey &&
        (reg?.__isDbScopeContext
          ? hasScopeThreadMatchingCallerInDb(reg.__db || openStoreDb(), targetScopeKey, cleanCoordId)
          : Object.values(reg.threads || {}).some(
              (x) =>
                x &&
                x.workspaceKey &&
                isSameScopeKey(x.workspaceKey, targetScopeKey) &&
                (x.coordinatorId === cleanCoordId || x.conversationId === cleanCoordId),
            )),
    );
    if (!matchesScopeCoord && !matchesThreadCoord && !matchesScopeThread) {
      const subject = thread?.threadId
        ? `thread "${thread.threadId}"`
        : `scope "${targetScopeKey}"`;
      throw new Error(
        `Unrecognized or out-of-scope coordinatorId "${cleanCoordId}" for ${subject} (fail-closed).`,
      );
    }
  }

  if (cleanConvId && (!thread || cleanConvId !== thread.conversationId)) {
    const foreignOwnerScope = inferScopeKeyFromRegistry({ conversationId: cleanConvId }, reg);
    if (foreignOwnerScope && targetScopeKey && !isSameScopeKey(foreignOwnerScope, targetScopeKey)) {
      throw new Error(
        `Cross-project access denied: conversationId "${cleanConvId}" belongs to a different project scope.`,
      );
    }
  }
}

export async function listScopedSlashCommands({
  threadId = '',
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  forceRefresh = false,
} = {}) {
  const reg = loadRegistry();
  const cleanCoordId = String(coordinatorId || '').trim();
  const cleanConvId = String(conversationId || '').trim();
  assertNotRetiredCoordinator(reg, {
    coordinatorId: cleanCoordId,
    conversationId: cleanConvId,
  });

  const cleanThreadId = String(threadId || '').trim();
  const cleanWsPath = String(workspacePath || workspace || '').trim();
  const cleanWsKey = String(workspaceKey || '').trim();
  const cleanProjId =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';

  let scope = null;
  let thread = null;
  if (cleanThreadId) {
    const resolved = await resolveScopedThreadTarget({
      threadId: cleanThreadId,
      workspacePath: cleanWsPath,
      workspaceKey: cleanWsKey,
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
      projectId: cleanProjId,
      requireScope: true,
      reg,
    });
    thread = resolved.thread;
    scope = resolved.scope;
    const targetScopeKey = thread?.workspaceKey || scope?.scopeKey || '';
    if (!targetScopeKey) {
      throw new Error(`Unable to resolve project scope for thread "${cleanThreadId}" (fail-closed).`);
    }
    assertScopedCallerIdentity(reg, targetScopeKey, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
      thread,
    });
  } else {
    const hasScope = Boolean(
      cleanWsKey || cleanWsPath || cleanCoordId || cleanConvId || cleanProjId,
    );
    if (!hasScope) {
      throw new Error(
        'Project scope is required (fail-closed): provide workspacePath, workspaceKey, coordinatorId, conversationId, or projectId.',
      );
    }
    if (cleanWsKey) {
      scope = tryFastResolveKnownScopeFromKey({
        cleanWsKey,
        cleanWsPath,
        cleanCoordId,
        cleanConvId,
        cleanProjId,
        reg,
      });
    }
    if (!scope) {
      scope = await resolveProjectScope({
        workspacePath: cleanWsPath,
        conversationId: cleanConvId || cleanCoordId,
        coordinatorId: cleanCoordId,
        projectId: cleanProjId,
        reg,
      });
    }
    if (!scope?.scopeKey) {
      throw new Error('Unable to resolve project scope (fail-closed).');
    }
    if (cleanWsKey && !isSameScopeKey(cleanWsKey, scope.scopeKey)) {
      throw new Error(
        `Cross-project access denied: workspaceKey "${cleanWsKey}" does not match resolved scope "${scope.scopeKey}".`,
      );
    }
    assertScopedCallerIdentity(reg, scope.scopeKey, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
    });
  }

  const verifiedScopeSubdir =
    !thread && scope?.baseDir && scope?.info?.repoRoot && scope?.info?.workspacePath
      ? scope.info.workspacePath
      : '';
  const effectiveWorkDir = thread
    ? (thread.worktreePath && existsSync(thread.worktreePath) ? thread.worktreePath : '') ||
      thread.repoRoot ||
      thread.workspacePath ||
      scope?.baseDir ||
      ''
    : verifiedScopeSubdir || scope?.baseDir || '';

  const locale = resolveAppLocale();
  const catalog = discoverSlashCatalog({
    scopeKey: thread?.workspaceKey || scope?.scopeKey || '',
    baseDir: scope?.baseDir || thread?.repoRoot || thread?.workspacePath || '',
    effectiveWorkDir,
    worktreePath: thread?.worktreePath || '',
    repoRoot: thread?.repoRoot || scope?.baseDir || '',
    workspacePath: thread?.workspacePath || scope?.baseDir || '',
    locale,
    forceRefresh: Boolean(forceRefresh),
  });

  return {
    ok: true,
    skills: catalog.skills,
    hostCommands: catalog.hostCommands,
    commands: catalog.commands,
    scopeKey: catalog.scopeKey,
    effectiveWorkDir: catalog.effectiveWorkDir,
    locale: catalog.locale,
  };
}

function resolveWorkerAgentSpecForConversation(conversationId, db = null) {
  const cid = String(conversationId || '').trim();
  if (!cid) return WORKER_UPDATE_STEPS_AGENT_SPEC;
  const activeDb = db || openStoreDb();
  const isCoordinatorTarget = Boolean(
    queryCoordinatorByConversationId(activeDb, cid) ||
      queryRetiredCoordinator(activeDb, cid).length > 0,
  );
  return isCoordinatorTarget ? undefined : WORKER_UPDATE_STEPS_AGENT_SPEC;
}

/**
 * Resolves a concrete `MODEL_*` enum for plain follow-up turns (`!override.hasOverride`) so
 * `SendUserCascadeMessage` can safely carry both `cascadeConfig.plannerConfig` and `customAgentSpec`.
 * Honors `pendingModelSwitch`, cross-checks saved `modelEnum` against `resolvedModel` to prevent
 * stale-enum rollback, and falls back through LS metadata -> zero-RPC local transcript.
 */
async function resolveConcreteFollowUpModelForThread(thread) {
  if (!thread || typeof thread !== 'object') return null;

  const pickConcreteEnum = (val) => {
    const s = String(val || '').trim();
    return isConcreteModelEnum(s) ? s : '';
  };
  const wrapEnum = (enumVal) => ({
    modelEnum: enumVal,
    modelOrAlias: { model: enumVal },
  });

  let catalogModels = null;
  const loadCatalogSafe = async () => {
    if (catalogModels !== null) return catalogModels;
    catalogModels = await withSoftTimeout(
      getSelectableModels({ timeoutMs: 1200 }).catch(() => []),
      1300,
      [],
    );
    if (!Array.isArray(catalogModels)) catalogModels = [];
    return catalogModels;
  };

  const cleanModelRefs = (vals) =>
    vals
      .map((v) => String(v || '').trim())
      .filter(
        (v) =>
          v &&
          !isTierAlias(v) &&
          !isInheritModel(v) &&
          !isOmittedOrDefaultModel(v) &&
          !(/^MODEL_/i.test(v) && !isConcreteModelEnum(v)),
      );

  const resolveRefsViaCatalog = async (refs) => {
    const candidates = cleanModelRefs(refs);
    for (const cand of candidates) {
      const direct = pickConcreteEnum(cand);
      if (direct) return { resolved: wrapEnum(direct), matchedEnumLess: false };
    }
    if (candidates.length === 0) return { resolved: null, matchedEnumLess: false };
    const models = await loadCatalogSafe();
    for (const cand of candidates) {
      const hit = matchSelectableModelInList(cand, models);
      if (!hit) continue;
      const hitEnum = getConcreteCatalogModelEnum(hit);
      return hitEnum
        ? { resolved: wrapEnum(hitEnum), matchedEnumLess: false }
        : { resolved: null, matchedEnumLess: true };
    }
    return { resolved: null, matchedEnumLess: false };
  };

  // 1. Active pendingModelSwitch takes top precedence so plain follow-ups never revert a switch.
  if (thread.pendingModelSwitch && typeof thread.pendingModelSwitch === 'object') {
    const pendingEnum = pickConcreteEnum(thread.pendingModelSwitch.modelEnum);
    if (pendingEnum) return wrapEnum(pendingEnum);
    if (String(thread.pendingModelSwitch.modelAlias || '').trim()) {
      return null;
    }
    const { resolved } = await resolveRefsViaCatalog([
      thread.pendingModelSwitch.resolvedModel,
      thread.pendingModelSwitch.modelDisplayName,
    ]);
    return resolved;
  }

  // 2. Verify saved modelEnum against resolvedModel & modelDisplayName (and respect pure modelAlias).
  const savedEnum = pickConcreteEnum(thread.modelEnum);
  const resolvedRef = String(thread.resolvedModel || '').trim();
  const displayRef = sanitizeModelDisplayText(thread.modelDisplayName || '');
  const savedAlias = String(thread.modelAlias || '').trim();
  const resolvedIsNonTier = Boolean(
    resolvedRef &&
      !isTierAlias(resolvedRef) &&
      !canonicalizeTierAlias(resolvedRef) &&
      !isInheritModel(resolvedRef) &&
      !isOmittedOrDefaultModel(resolvedRef),
  );
  const displayIsNonTier = Boolean(
    displayRef &&
      !isTierAlias(displayRef) &&
      !canonicalizeTierAlias(displayRef) &&
      !isInheritModel(displayRef) &&
      !isOmittedOrDefaultModel(displayRef),
  );

  // Pure MODEL_ALIAS_* state after pendingModelSwitch expires: never fall back to initial thread.model / old cache / old metadata.
  if (!savedEnum && !resolvedIsNonTier && savedAlias) {
    if (displayIsNonTier) {
      const { resolved } = await resolveRefsViaCatalog([displayRef]);
      return resolved;
    }
    return null;
  }

  // When BOTH resolvedModel and modelDisplayName are non-tier concrete identifiers, modelDisplayName
  // wins on any conflict (enum-less entry, different catalog entry, or mismatched MODEL_PLACEHOLDER_*).
  if (resolvedIsNonTier && displayIsNonTier) {
    const models = await loadCatalogSafe();
    const displayHit = matchSelectableModelInList(displayRef, models);
    const resolvedHit = matchSelectableModelInList(resolvedRef, models);
    if (displayHit) {
      const displayEnum = getConcreteCatalogModelEnum(displayHit);
      if (!displayEnum) return null;
      if (
        !resolvedHit ||
        displayEnum !== getConcreteCatalogModelEnum(resolvedHit) ||
        displayHit !== resolvedHit
      ) {
        return wrapEnum(displayEnum);
      }
    } else if (
      (/^MODEL_/i.test(resolvedRef) &&
        (!resolvedHit || !matchSelectableModelInList(displayRef, [resolvedHit]))) ||
      (resolvedHit && !matchSelectableModelInList(displayRef, [resolvedHit])) ||
      !isSameModelFamily(displayRef, resolvedRef)
    ) {
      return null;
    }
  }

  const identityRefToVerify = displayIsNonTier
    ? displayRef
    : resolvedIsNonTier
      ? resolvedRef
      : '';
  let enumConflictsWithResolved = false;

  if (savedEnum) {
    if (!identityRefToVerify || resolvedRef === savedEnum) {
      return wrapEnum(savedEnum);
    }
    const models = await loadCatalogSafe();
    const enumEntry = models.find((m) => getConcreteCatalogModelEnum(m) === savedEnum) || null;
    if (enumEntry && matchSelectableModelInList(identityRefToVerify, [enumEntry])) {
      return wrapEnum(savedEnum);
    }
    enumConflictsWithResolved = true;
  }

  const savedLookup = await resolveRefsViaCatalog(
    resolvedIsNonTier
      ? displayIsNonTier
        ? [thread.modelDisplayName, thread.resolvedModel]
        : [thread.resolvedModel, thread.modelDisplayName]
      : displayIsNonTier
        ? [thread.modelDisplayName]
        : [thread.model, thread.modelDisplayName],
  );
  if (savedLookup.resolved) return savedLookup.resolved;
  if (enumConflictsWithResolved || savedLookup.matchedEnumLess) return null;

  const sourceMatchesPinnedResolved = (srcSlug, srcDisplay) => {
    if (!resolvedIsNonTier && !displayIsNonTier) return true;
    const cleanSrcSlug = String(srcSlug || '').trim();
    const cleanSrcDisp = sanitizeModelDisplayText(srcDisplay || '');
    const cleanThreadDisp = displayRef;
    if (resolvedIsNonTier && cleanSrcSlug) {
      const a = cleanSrcSlug.toLowerCase().replace(/-tiered-/g, '-');
      const b = resolvedRef.toLowerCase().replace(/-tiered-/g, '-');
      if (a !== b && !isSameModelVariant(cleanSrcSlug, resolvedRef)) {
        return false;
      }
    }
    if (cleanSrcDisp && cleanThreadDisp && cleanSrcDisp.toLowerCase() !== cleanThreadDisp.toLowerCase()) {
      return false;
    }
    if (cleanThreadDisp && cleanSrcSlug && !isResolvedModelConsistentWithDisplay(cleanThreadDisp, cleanSrcSlug)) {
      return false;
    }
    return true;
  };

  // 3. Cached LS metadata (only if consistent with pinned resolvedModel)
  const cachedEntry = thread.conversationId ? threadModelCache.get(thread.conversationId) : null;
  const cachedEnum = pickConcreteEnum(cachedEntry?.modelEnum);
  if (cachedEnum && sourceMatchesPinnedResolved(cachedEntry?.resolvedModel, cachedEntry?.modelDisplayName)) {
    return wrapEnum(cachedEnum);
  }

  // 4. Bounded live LS generator metadata query -> local zero-RPC extractTranscriptModel fallback
  if (thread.conversationId) {
    const genRes = await withSoftTimeout(
      getThreadGeneratorModel(thread.conversationId, 1200).catch(() => ({ ok: false, info: null })),
      1300,
      { ok: false, info: null },
    );
    const info = genRes?.ok ? genRes.info : null;
    if (genRes?.ok && info && (info.displayName || info.responseModel || info.modelEnum)) {
      if (sourceMatchesPinnedResolved(info.responseModel, info.displayName)) {
        const genEnum = pickConcreteEnum(info.modelEnum);
        if (genEnum) return wrapEnum(genEnum);
        const { resolved } = await resolveRefsViaCatalog([info.responseModel, info.displayName]);
        if (resolved) return resolved;
      }
      return null;
    }

    const txModel = extractTranscriptModel(thread.conversationId);
    if (txModel && (txModel.modelSlug || txModel.displayName)) {
      const txHasConflict = Boolean(
        txModel.displayName &&
          txModel.modelSlug &&
          !isResolvedModelConsistentWithDisplay(txModel.displayName, txModel.modelSlug),
      );
      const txSlug = txHasConflict ? '' : txModel.modelSlug;
      if (sourceMatchesPinnedResolved(txSlug, txModel.displayName)) {
        const txRefs = txHasConflict
          ? [txModel.displayName]
          : [txModel.modelSlug, txModel.displayName];
        const { resolved } = await resolveRefsViaCatalog(txRefs);
        if (resolved) return resolved;
      }
    }
  }

  return null;
}

function buildDecorateCtxForThread(db, thread, fallbackDbCtx = null) {
  const scopeKey = String(thread?.workspaceKey || '').trim();
  if (!scopeKey) {
    return (
      fallbackDbCtx || {
        __isDbScopeContext: true,
        __db: db,
        coordinators: {},
        threads: {},
        tasks: {},
      }
    );
  }
  const hasExplicitSeq = parsePositiveSeq(thread?.projectSeq) > 0;
  return loadScopeContextFromDb(scopeKey, {
    db,
    includeActiveThreads: !hasExplicitSeq,
    includeTasks: Boolean(thread?.taskId),
    includeTaskPrompt: false,
  });
}

function applyCommonFollowUpSendFields(
  freshT,
  text,
  nowIso,
  quotes = [],
  attachments = [],
  segments = [],
) {
  const normalizedSegments = normalizeMessageSegments(segments);
  const hasSegQuotes = normalizedSegments.some((s) => s.type === 'quote');
  const normalizedQuotes =
    normalizedSegments.length > 0
      ? normalizeMessageQuotes(normalizedSegments.filter((s) => s.type === 'quote'))
      : normalizeMessageQuotes(quotes);
  const hasAnyQuotes = normalizedQuotes.length > 0 || hasSegQuotes;
  const persistedSegments = hasAnyQuotes
    ? hasSegQuotes
      ? normalizedSegments
      : [
          ...normalizedQuotes.map((q) => ({ type: 'quote', label: q.label, text: q.text })),
          ...(String(text ?? '').trim() ? [{ type: 'text', text: String(text ?? '').trim() }] : []),
        ]
    : [];
  const normalizedAttachments = normalizeThreadAttachmentMetadata(attachments);
  const pending = Array.isArray(freshT.pendingUserMessages) ? freshT.pendingUserMessages : [];
  pending.push({
    id: `pm-${Date.now()}`,
    text,
    createdAt: nowIso,
    ...(normalizedQuotes.length > 0 ? { quotes: normalizedQuotes } : {}),
    ...(persistedSegments.length > 0 ? { segments: persistedSegments } : {}),
    ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
  });
  freshT.pendingUserMessages = pending.slice(-8);
  if (freshT.archived || freshT.archivedAt) {
    freshT.archived = false;
    freshT.archivedAt = '';
  }
  clearManualCancelFieldsInRecord(freshT, nowIso);
  freshT.stepsProgress = null;
  freshT.stepsList = null;
  freshT.activeTool = '';
  freshT.activeToolObj = null;
  freshT.toolStepCount = 0;
  freshT.runState = 'RUN_STATE_RUNNING';
  freshT.bucket = 'working';
  freshT.waitingReason = '';
  freshT.updatedAt = nowIso;
  if (!freshT.duration || !freshT.duration.activeRunStartedAt) {
    freshT.duration = startActiveDurationTurn(freshT.duration, nowIso);
  }
}

function persistFollowUpSendInDb(
  db,
  targetThread,
  text,
  nowIso,
  applyBranchFields = null,
  quotes = [],
  attachments = [],
  segments = [],
) {
  return runInWriteTransactionAsync(db, (txDb) => {
    const freshT =
      queryThreadById(txDb, targetThread.threadId, { includeTaskPrompt: true }) ||
      (targetThread.conversationId
        ? queryThreadByConversationId(txDb, targetThread.conversationId, {
            includeTaskPrompt: true,
          })
        : null);
    if (!freshT) return targetThread;
    if (typeof applyBranchFields === 'function') {
      applyBranchFields(freshT);
    }
    applyCommonFollowUpSendFields(freshT, text, nowIso, quotes, attachments, segments);
    const upRes = upsertThreadInDb(txDb, freshT, { nowIso });
    const savedT = upRes?.thread || freshT;
    if (savedT.workspaceKey) {
      mutateWatchdogThreadInDb(
        txDb,
        savedT.workspaceKey,
        savedT.threadId,
        (wdCur) => {
          if (!wdCur) return null;
          return {
            ...buildClearedWatchdogEntry(nowIso),
            state: 'watching',
            lastProgressAt: nowIso,
            lastObservedUpdatedAt: nowIso,
            updatedAt: nowIso,
          };
        },
        { createScopeIfMissing: false, nowIso },
      );
    }
    return savedT;
  });
}

async function resolveAntigravityAttachmentModelInfo(thread, override = null) {
  let catalog = null;
  const loadCatalogSafe = async () => {
    if (catalog !== null) return catalog;
    catalog = await withSoftTimeout(
      getCascadeModelCatalog({ timeoutMs: 1200, allowCachedOnly: false }).catch(() => ({
        ok: false,
        models: [],
        defaultModel: null,
      })),
      1300,
      { ok: false, models: [], defaultModel: null },
    );
    return catalog;
  };

  if (override?.hasOverride) {
    if (override.catalogMatch && typeof override.catalogMatch === 'object') {
      return override.catalogMatch;
    }
    const cat = await loadCatalogSafe();
    const models = Array.isArray(cat?.models) ? cat.models : [];
    for (const ref of [
      override.modelEnum,
      override.modelId,
      override.modelOrAlias?.alias,
      override.modelDisplayName,
    ]) {
      const hit = matchSelectableModelInList(ref, models);
      if (hit) return hit;
    }
    return null;
  }

  const cat = await loadCatalogSafe();
  const models = Array.isArray(cat?.models) ? cat.models : [];
  const candidateRefs = [];
  if (thread?.pendingModelSwitch && typeof thread.pendingModelSwitch === 'object') {
    candidateRefs.push(
      thread.pendingModelSwitch.modelEnum,
      thread.pendingModelSwitch.resolvedModel,
      thread.pendingModelSwitch.modelAlias,
      thread.pendingModelSwitch.modelDisplayName,
    );
  }
  candidateRefs.push(
    thread?.modelEnum,
    thread?.resolvedModel,
    thread?.modelAlias,
    thread?.modelDisplayName,
    thread?.model,
  );
  for (const ref of candidateRefs) {
    const hit = matchSelectableModelInList(ref, models);
    if (hit) return hit;
  }

  if (thread) {
    const concrete = await resolveConcreteFollowUpModelForThread(thread).catch(() => null);
    const concreteRef = concrete?.modelEnum || concrete?.modelOrAlias?.model || '';
    if (concreteRef) {
      const hit = matchSelectableModelInList(concreteRef, models);
      if (hit) return hit;
    }
  }

  return cat?.defaultModel || null;
}

export async function sendThreadMessage({
  threadId,
  message = '',
  quotes = [],
  segments = undefined,
  attachments = [],
  skillName = '',
  title = '',
  model = '',
  modelEnum = '',
  modelOrAlias = null,
  modelDisplayName = '',
  reasoningEffort = '',
  effort = '',
  codexDeps = null,
  claudeDeps = null,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  requireScope = false,
}) {
  const validatedSegments = validateMessageSegmentsInput(segments);
  const hasExplicitSegments = Array.isArray(segments) && segments.length > 0;
  let text = String(message ?? '').trim();
  let normalizedQuotes = normalizeMessageQuotes(quotes);
  let normalizedSegments = [];
  if (hasExplicitSegments) {
    const derived = deriveTextAndQuotesFromSegments(validatedSegments);
    normalizedSegments = derived.segments;
    normalizedQuotes = derived.quotes;
    text = derived.text;
  }
  const hasSegmentQuotes = normalizedSegments.some((s) => s.type === 'quote');
  const hasAnyQuotes = normalizedQuotes.length > 0 || hasSegmentQuotes;
  const persistedSegments = hasAnyQuotes
    ? hasExplicitSegments && normalizedSegments.length > 0
      ? normalizedSegments
      : [
          ...normalizedQuotes.map((q) => ({ type: 'quote', label: q.label, text: q.text })),
          ...(text ? [{ type: 'text', text }] : []),
        ]
    : [];

  if (attachments !== undefined && attachments !== null && !Array.isArray(attachments)) {
    const err = new Error('`attachments` must be an array.');
    err.code = 'invalid_request';
    err.statusCode = 400;
    throw err;
  }
  const rawAttachments = Array.isArray(attachments) ? attachments : [];
  if (
    !threadId ||
    (!text &&
      normalizedQuotes.length === 0 &&
      normalizedSegments.length === 0 &&
      rawAttachments.length === 0)
  ) {
    const err = new Error(
      '`threadId` and either `message`, non-empty `quotes`, non-empty `segments`, or non-empty `attachments` are required.',
    );
    err.code = 'invalid_request';
    err.statusCode = 400;
    throw err;
  }
  if (rawAttachments.length > THREAD_ATTACHMENT_MAX_COUNT) {
    const err = new Error(
      `Too many attachments: maximum ${THREAD_ATTACHMENT_MAX_COUNT} per message.`,
    );
    err.code = 'attachment_limit_exceeded';
    err.statusCode = 400;
    throw err;
  }

  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db };
  assertNotRetiredCoordinator(dbCtx, { coordinatorId, conversationId });
  const { thread: t, scope } = await resolveScopedThreadTarget({
    threadId,
    workspacePath: workspacePath || workspace,
    workspaceKey,
    coordinatorId,
    conversationId,
    projectId,
    requireScope: Boolean(requireScope),
    reg: dbCtx,
  });
  const targetScopeKey = t.workspaceKey || scope?.scopeKey || '';
  assertScopedCallerIdentity(dbCtx, targetScopeKey, {
    coordinatorId,
    conversationId,
    thread: t,
  });

  if (isTaskDossierRefreshThread(t)) {
    const err = new Error(
      `Thread "${getThreadDisplayId(t) || t.threadId}" is an internal background task dossier refresh session and cannot receive follow-up messages (fail-closed).`,
    );
    err.code = 'internal_thread_forbidden';
    err.statusCode = 403;
    throw err;
  }

  const engineType = getThreadEngineType(t);
  const resolveAttachmentWorkspaceFile = (rawPath) => {
    let attachmentRoot = '';
    if (t.worktreePath) {
      if (!existsSync(t.worktreePath)) {
        const err = new Error(
          `Worktree path "${t.worktreePath}" is missing or removed; refusing workspace_file attachment outside isolated worktree.`,
        );
        err.code = 'worktree_removed';
        err.statusCode = 400;
        throw err;
      }
      attachmentRoot = t.worktreePath;
    } else {
      attachmentRoot = t.workspacePath || t.repoRoot || scope?.baseDir || '';
    }
    if (!attachmentRoot) {
      const err = new Error('No workspace directory is bound to this thread.');
      err.code = 'invalid_request';
      err.statusCode = 400;
      throw err;
    }
    return resolveSafeWorkspaceFilePath(attachmentRoot, rawPath, {
      requireExists: true,
      maxBytes: 0,
    });
  };
  const validatedAttachments = validateThreadAttachments(rawAttachments, {
    engine: engineType,
    deferModelMimeCheck: engineType === 'antigravity',
    resolveWorkspaceFileFn: resolveAttachmentWorkspaceFile,
  });
  if (
    engineType === 'claude' &&
    t.claude?.transport === 'ssh' &&
    t.claude?.ssh?.mode === 'stdin_review' &&
    validatedAttachments.binaryAttachments.length > 0
  ) {
    const err = new Error(
      'Claude Code SSH mode "stdin_review" is isolated & text-only and forbids image attachments; switch to "remote_workspace" to send images.',
    );
    err.code = 'claude_ssh_stdin_review_images_forbidden';
    err.statusCode = 400;
    throw err;
  }
  const workspaceFilesBlock = formatWorkspaceFileAttachmentsBlock(
    validatedAttachments.workspaceFiles,
  );
  const baseDeliveredText = workspaceFilesBlock
    ? text
      ? `${workspaceFilesBlock}\n\n${text}`
      : workspaceFilesBlock
    : text;

  const effectiveWorkDir =
    (t.worktreePath && existsSync(t.worktreePath) ? t.worktreePath : '') ||
    t.repoRoot ||
    t.workspacePath ||
    scope?.baseDir ||
    '';
  const resolvedSkill = resolveAuthorizedSkill({
    skillName,
    messageText: text,
    scopeKey: t.workspaceKey || scope?.scopeKey || '',
    baseDir: scope?.baseDir || t.repoRoot || t.workspacePath || '',
    effectiveWorkDir,
    worktreePath: t.worktreePath && existsSync(t.worktreePath) ? t.worktreePath : '',
    repoRoot: t.repoRoot || scope?.baseDir || '',
    workspacePath: t.workspacePath || '',
  });
  const deliveredText = resolvedSkill
    ? baseDeliveredText
      ? `${baseDeliveredText}${formatSkillTriggerBlock(resolvedSkill)}`
      : formatSkillTriggerBlock(resolvedSkill).trimStart()
    : baseDeliveredText;
  const deliverySegments =
    hasExplicitSegments && normalizedSegments.length > 0
      ? normalizeMessageSegments([
          ...(workspaceFilesBlock
            ? normalizedSegments[0]?.type === 'text'
              ? [
                  {
                    type: 'text',
                    text: `${workspaceFilesBlock}\n\n${normalizedSegments[0].text}`,
                  },
                  ...normalizedSegments.slice(1),
                ]
              : [{ type: 'text', text: workspaceFilesBlock }, ...normalizedSegments]
            : normalizedSegments),
          ...(resolvedSkill
            ? [{ type: 'text', text: formatSkillTriggerBlock(resolvedSkill).trimStart() }]
            : []),
        ])
      : [];

  if (engineType === 'codex' || engineType === 'claude') {
    const isClaudeEngine = engineType === 'claude';
    const stateKey = isClaudeEngine ? 'claude' : 'codex';
    const engineLabel = isClaudeEngine ? 'Claude Code' : 'Codex CLI';
    const abnormalPrefix = isClaudeEngine ? '[Claude 异常退出]' : '[Codex 异常退出]';
    const inFlightSet = isClaudeEngine ? claudeSendInFlightThreads : codexSendInFlightThreads;
    const assertWorktreeFn = isClaudeEngine
      ? assertClaudeWorktreeAvailableForFollowUp
      : assertCodexWorktreeAvailableForFollowUp;
    const isRunningFn = isClaudeEngine
      ? isClaudeThreadProcessRunning
      : isCodexThreadProcessRunning;
    const customDeps = isClaudeEngine ? claudeDeps : codexDeps;

    assertWorktreeFn(t, effectiveWorkDir);
    if (inFlightSet.has(t.threadId)) {
      throw new Error(
        `${engineLabel} thread already has a follow-up turn starting. Stop it or wait for the current turn to finish before sending another follow-up.`,
      );
    }
    inFlightSet.add(t.threadId);
    try {
      const latestThread =
        queryThreadById(db, t.threadId, { includeTaskPrompt: true }) ||
        (t.conversationId &&
          queryThreadByConversationId(db, t.conversationId, { includeTaskPrompt: true })) ||
        t;
      const latestWtCheck = assertWorktreeFn(
        latestThread,
        (latestThread.worktreePath && existsSync(latestThread.worktreePath)
          ? latestThread.worktreePath
          : '') ||
          latestThread.repoRoot ||
          latestThread.workspacePath ||
          scope?.baseDir ||
          effectiveWorkDir,
      );
      const latestWorkDir = latestWtCheck.workDir;
      const isPidAliveFn =
        customDeps && typeof customDeps.isPidAlive === 'function' ? customDeps.isPidAlive : undefined;
      if (
        latestThread.runState === 'RUN_STATE_RUNNING' ||
        isRunningFn(latestThread, isPidAliveFn ? { isPidAliveFn } : {})
      ) {
        throw new Error(
          `${engineLabel} thread is currently running. Stop it or wait for the current turn to finish before sending a follow-up.`,
        );
      }

      const settingsSnapshot = loadSettings();
      let resumeOut = null;
      let followUpSshLock = null;
      try {
        if (isClaudeEngine) {
          const effectiveClaudeCfg = resolveEffectiveClaudeSettings(
            settingsSnapshot,
            targetScopeKey,
            latestWorkDir,
          );
          const threadSshSnap = latestThread.claude?.transport === 'ssh' ? latestThread.claude.ssh || {} : null;
          if (
            threadSshSnap &&
            shouldAcquireClaudeSshSerialLock({ transport: 'ssh', ssh: threadSshSnap })
          ) {
            followUpSshLock = acquireClaudeSshSerialLock({
              sshCfg: threadSshSnap,
              threadId: latestThread.threadId,
              purpose: 'follow_up',
              isPidAliveFn: isPidAliveFn || isProcessAlive,
            });
          }
          const claudeAdapter =
            claudeDeps && typeof claudeDeps === 'object'
              ? createClaudeEngineAdapter(claudeDeps)
              : getDefaultClaudeAdapter();
          resumeOut = await claudeAdapter.sendMessage({
            thread: latestThread,
            deliveredText,
            userDisplayText: text,
            quotes: normalizedQuotes,
            segments: hasExplicitSegments ? normalizedSegments : [],
            ...(deliverySegments.length > 0 ? { deliverySegments } : {}),
            attachments: validatedAttachments.items,
            model: model || '',
            reasoningEffort: effort || reasoningEffort || '',
            effort: effort || reasoningEffort || '',
            workDir: latestWorkDir,
            settingsClaude: effectiveClaudeCfg,
            onTurnExit: handleClaudeTurnExit,
          });
          if (followUpSshLock) {
            upgradeClaudeSshSerialLockPid({
              hostKey: followUpSshLock.hostKey,
              claimToken: followUpSshLock.claimToken,
              ownerPid: resumeOut?.pid,
              threadId: latestThread.threadId,
              mode: threadSshSnap?.mode || 'stdin_review',
              isPidAliveFn: isPidAliveFn || isProcessAlive,
            });
          }
        } else {
          const effectiveCodexCfg = resolveEffectiveCodexSettings(
            settingsSnapshot,
            targetScopeKey,
            latestWorkDir,
          );
          const codexAdapter =
            codexDeps && typeof codexDeps === 'object'
              ? createCodexEngineAdapter(codexDeps)
              : getDefaultCodexAdapter();
          resumeOut = await codexAdapter.sendMessage({
            thread: latestThread,
            deliveredText,
            userDisplayText: text,
            quotes: normalizedQuotes,
            segments: hasExplicitSegments ? normalizedSegments : [],
            ...(deliverySegments.length > 0 ? { deliverySegments } : {}),
            attachments: validatedAttachments.items,
            model: model || '',
            reasoningEffort: reasoningEffort || effort || '',
            workDir: latestWorkDir,
            settingsCodex: effectiveCodexCfg,
            onTurnExit: handleCodexTurnExit,
          });
        }
        const persistedAttachments = normalizeThreadAttachmentMetadata(
          resumeOut?.attachments || validatedAttachments.metadata,
        );
        const now = new Date().toISOString();
        seenRunningThreadIds.add(latestThread.threadId);
        const updatedThread = await persistFollowUpSendInDb(
          db,
          latestThread,
          text,
          now,
          (freshT) => {
            freshT.engine = engineType;
            const prevSsh =
              freshT[stateKey]?.ssh && typeof freshT[stateKey].ssh === 'object'
                ? freshT[stateKey].ssh
                : {};
            freshT[stateKey] = {
              ...(freshT[stateKey] || {}),
              sessionId: resumeOut.sessionId || freshT[stateKey]?.sessionId || '',
              pid: resumeOut.pid,
              pidStartedAt: resumeOut.pidStartedAt,
              spawnCommand: resumeOut.spawnCommand,
              turnSeq: resumeOut.turnSeq,
              binaryPath: resumeOut.binaryPath || freshT[stateKey]?.binaryPath || '',
              model: resumeOut.model,
              ...(isClaudeEngine
                ? {
                    effort: resumeOut.effort,
                    permissionMode: resumeOut.permissionMode,
                    ...(resumeOut.transport ? { transport: resumeOut.transport } : {}),
                    ...(resumeOut.ssh || followUpSshLock
                      ? {
                          ssh: {
                            ...prevSsh,
                            ...(resumeOut.ssh || {}),
                            ...(followUpSshLock
                              ? {
                                  serialLockKey: followUpSshLock.hostKey,
                                  serialLockToken: followUpSshLock.claimToken,
                                }
                              : {}),
                          },
                        }
                      : {}),
                  }
                : {
                    reasoningEffort: resumeOut.reasoningEffort,
                    sandboxMode: resumeOut.sandboxMode,
                  }),
              exitedTurnSeq: 0,
              exitedAt: '',
              exitCode: null,
              exitSignal: '',
              lastError: '',
              abnormalExit: false,
              abnormalAlerted: false,
            };
            if (resumeOut.modelDisplayName) freshT.modelDisplayName = resumeOut.modelDisplayName;
            if (resumeOut.resolvedModel) freshT.resolvedModel = resumeOut.resolvedModel;
            delete freshT.pendingModelSwitch;
            if (String(freshT.lastSummary || '').startsWith(abnormalPrefix)) {
              freshT.lastSummary = '';
            }
          },
          normalizedQuotes,
          persistedAttachments,
          persistedSegments,
        );
        if (
          followUpSshLock &&
          (updatedThread?.claude?.exitedAt || updatedThread?.runState === 'RUN_STATE_IDLE')
        ) {
          releaseClaudeSshSerialLock(followUpSshLock);
        }
        return {
          ok: true,
          ...(resolvedSkill ? { triggeredSkill: resolvedSkill.command } : {}),
          thread: decorateThreadRecord(
            updatedThread,
            buildDecorateCtxForThread(db, updatedThread, dbCtx),
          ),
        };
      } catch (followErr) {
        if (followUpSshLock) {
          releaseClaudeSshSerialLock(followUpSshLock);
        }
        throw followErr;
      }
    } finally {
      inFlightSet.delete(t.threadId);
    }
  }

  const hasBinaryAttachments = validatedAttachments.binaryAttachments.length > 0;
  if (hasBinaryAttachments && !resolveLsEndpoint()) {
    const err = new Error(
      'Binary media attachments require an active Antigravity Language Server connection (fail-closed; agentapi fallback cannot carry media).',
    );
    err.code = 'media_requires_ls';
    err.statusCode = 503;
    throw err;
  }

  const override = await resolveModelOverrideForSend({
    model,
    modelEnum,
    modelOrAlias,
    modelDisplayName,
  });

  if (hasBinaryAttachments) {
    const targetModelInfo = await resolveAntigravityAttachmentModelInfo(t, override);
    assertAttachmentsSupportedByEngineAndModel(validatedAttachments.binaryAttachments, {
      engine: 'antigravity',
      modelInfo: targetModelInfo,
    });
  }

  const lsMediaItems = hasBinaryAttachments
    ? validatedAttachments.binaryAttachments.map((att) => ({
        mimeType: att.mimeType,
        description: att.name || '',
        inlineData: att.dataBase64,
      }))
    : [];
  const persistedAttachments = validatedAttachments.metadata;

  if (override.hasOverride) {
    const cachedGenCount = threadModelCache.get(t.conversationId)?.genMetaCount;
    const preGen = await getThreadGeneratorModel(t.conversationId, 1500);
    const baselineGenMetaCount =
      preGen.ok && Number.isInteger(preGen.count)
        ? preGen.count
        : Number.isInteger(cachedGenCount)
          ? cachedGenCount
          : -1;

    const workerAgentSpec = resolveWorkerAgentSpecForConversation(t.conversationId, db);
    try {
      await sendUserCascadeMessage(t.conversationId, deliveredText, {
        ...(hasExplicitSegments && deliverySegments.length > 0
          ? { segments: deliverySegments }
          : normalizedQuotes.length > 0
            ? { quotes: normalizedQuotes }
            : {}),
        ...(lsMediaItems.length > 0 ? { media: lsMediaItems } : {}),
        model: override.modelId,
        modelEnum: override.modelEnum,
        modelOrAlias: override.modelOrAlias,
        ...(workerAgentSpec ? { customAgentSpec: workerAgentSpec } : {}),
      });
    } catch (sendErr) {
      if (!override.modelEnum && !override.modelOrAlias?.alias && isModelRejectionError(sendErr)) {
        throw new Error(
          `Language Server rejected custom model "${override.modelId}" (no MODEL_* enum): ${sendErr.message}`,
        );
      }
      throw sendErr;
    }

    const now = new Date().toISOString();
    const wasArchivedBefore = Boolean(t.archived);
    if (wasArchivedBefore) {
      await withSoftTimeout(
        updateConversation(t.conversationId, { archived: false }).catch(() => null),
        800,
        null,
      );
    }
    let unarchivedInMutate = false;
    seenRunningThreadIds.add(t.threadId);
    const updatedThread = await persistFollowUpSendInDb(
      db,
      t,
      text,
      now,
      (freshT) => {
        if (freshT.archived || freshT.archivedAt) {
          unarchivedInMutate = Boolean(freshT.archived);
        }
        const overrideAlias = String(override.modelOrAlias?.alias || '').trim();
        const isPureAliasOverride = Boolean(
          overrideAlias && !override.modelEnum && !override.modelId,
        );
        if (override.modelDisplayName) freshT.modelDisplayName = override.modelDisplayName;
        if (override.modelId || override.modelEnum) {
          freshT.resolvedModel = override.modelId || override.modelEnum;
        } else {
          freshT.resolvedModel = '';
        }
        freshT.modelEnum = override.modelEnum || '';
        freshT.modelAlias = isPureAliasOverride ? overrideAlias : '';
        freshT.modelSwitchBaselineGenCount = baselineGenMetaCount >= 0 ? baselineGenMetaCount : -1;
        freshT.pendingModelSwitch = {
          modelDisplayName: freshT.modelDisplayName || override.modelDisplayName,
          resolvedModel:
            override.modelId || override.modelEnum ? freshT.resolvedModel : '',
          modelEnum: override.modelEnum || '',
          ...(overrideAlias && !override.modelEnum ? { modelAlias: overrideAlias } : {}),
          baselineGenMetaCount,
          requestedAt: now,
        };
      },
      normalizedQuotes,
      persistedAttachments,
      persistedSegments,
    );
    if (unarchivedInMutate && !wasArchivedBefore) {
      await withSoftTimeout(
        updateConversation(t.conversationId, { archived: false }).catch(() => null),
        800,
        null,
      );
    }
    seenRunningThreadIds.add(updatedThread.threadId);
    storeLruSet(
      threadModelCache,
      updatedThread.conversationId,
      {
        checkedAt: Date.now(),
        updatedAt: now,
        runState: 'RUN_STATE_RUNNING',
        modelDisplayName: updatedThread.modelDisplayName || '',
        resolvedModel: updatedThread.resolvedModel || '',
        modelEnum: updatedThread.modelEnum || '',
        modelAlias: updatedThread.modelAlias || '',
        usage: updatedThread.usage || null,
        genMetaCount: baselineGenMetaCount,
        fromLs: true,
        archivedResolved: false,
      },
      THREAD_MODEL_CACHE_MAX,
    );
    return {
      ok: true,
      ...(resolvedSkill ? { triggeredSkill: resolvedSkill.command } : {}),
      thread: decorateThreadRecord(
        updatedThread,
        buildDecorateCtxForThread(db, updatedThread, dbCtx),
      ),
    };
  }

  let delivered = false;
  let resolvedFollowUpModel = null;
  if (resolveLsEndpoint()) {
    if (resolveWorkerAgentSpecForConversation(t.conversationId, db)) {
      resolvedFollowUpModel = await resolveConcreteFollowUpModelForThread(t);
    }
    // Re-check live indexed coordinator table after await to block mid-flight coordinator bind races
    const workerAgentSpec = resolvedFollowUpModel
      ? resolveWorkerAgentSpecForConversation(t.conversationId, db)
      : undefined;
    const followUpSendOpts = {
      ...(hasExplicitSegments && deliverySegments.length > 0
        ? { segments: deliverySegments }
        : normalizedQuotes.length > 0
          ? { quotes: normalizedQuotes }
          : {}),
      ...(lsMediaItems.length > 0 ? { media: lsMediaItems } : {}),
      ...(workerAgentSpec && resolvedFollowUpModel
        ? {
            modelEnum: resolvedFollowUpModel.modelEnum,
            modelOrAlias: resolvedFollowUpModel.modelOrAlias,
            customAgentSpec: workerAgentSpec,
          }
        : {}),
    };
    try {
      await sendUserCascadeMessage(t.conversationId, deliveredText, followUpSendOpts);
      delivered = true;
    } catch (sendErr) {
      if (hasBinaryAttachments) {
        throw sendErr;
      }
      // Fall back to agentapi send-message when LS ConnectRPC send is unavailable/rejected
    }
  }

  if (!delivered) {
    const displayId = getThreadDisplayId(t);
    const agentApiMessage =
      hasExplicitSegments && deliverySegments.length > 0 && hasSegmentQuotes
        ? formatSegmentsAsMarkdown(deliverySegments)
        : normalizedQuotes.length > 0
          ? formatQuotesAsMarkdown(normalizedQuotes, deliveredText)
          : deliveredText;
    try {
      await invokeAgentApiSend({
        conversationId: t.conversationId,
        message: agentApiMessage,
        title: title || `Follow-up [${displayId}]`,
        projectId: t.projectId,
      });
    } catch (err) {
      if (t.projectId) {
        await invokeAgentApiSend({
          conversationId: t.conversationId,
          message: agentApiMessage,
          title: title || `Follow-up [${displayId}]`,
          projectId: '',
        });
      } else {
        throw err;
      }
    }
  }

  const now = new Date().toISOString();
  const wasArchivedBefore = Boolean(t.archived);
  if (wasArchivedBefore) {
    await withSoftTimeout(
      updateConversation(t.conversationId, { archived: false }).catch(() => null),
      800,
      null,
    );
  }
  let unarchivedInMutate = false;
  seenRunningThreadIds.add(t.threadId);
  const updatedThread = await persistFollowUpSendInDb(
    db,
    t,
    text,
    now,
    (freshT) => {
      if (freshT.archived || freshT.archivedAt) {
        unarchivedInMutate = Boolean(freshT.archived);
      }
      if (
        delivered &&
        !freshT.modelEnum &&
        !freshT.pendingModelSwitch &&
        (freshT.resolvedModel || '') === (t.resolvedModel || '') &&
        resolvedFollowUpModel?.modelEnum
      ) {
        freshT.modelEnum = resolvedFollowUpModel.modelEnum;
      }
    },
    normalizedQuotes,
    persistedAttachments,
    persistedSegments,
  );
  if (wasArchivedBefore || unarchivedInMutate) {
    threadModelCache.delete(updatedThread.conversationId);
    if (unarchivedInMutate && !wasArchivedBefore) {
      await withSoftTimeout(
        updateConversation(t.conversationId, { archived: false }).catch(() => null),
        800,
        null,
      );
    }
  }

  return {
    ok: true,
    ...(resolvedSkill ? { triggeredSkill: resolvedSkill.command } : {}),
    thread: decorateThreadRecord(
      updatedThread,
      buildDecorateCtxForThread(db, updatedThread, dbCtx),
    ),
  };
}

function resolveCancelThreadArgs(threadIdOrParams = {}, optsOrDeps = {}, maybeDeps = {}) {
  if (typeof threadIdOrParams === 'string') {
    const opts = optsOrDeps && typeof optsOrDeps === 'object' ? optsOrDeps : {};
    const deps = maybeDeps && typeof maybeDeps === 'object' ? maybeDeps : {};
    return { params: { ...opts, threadId: threadIdOrParams }, deps };
  }
  const params = threadIdOrParams && typeof threadIdOrParams === 'object' ? threadIdOrParams : {};
  const deps = optsOrDeps && typeof optsOrDeps === 'object' ? optsOrDeps : {};
  return { params, deps };
}

export async function cancelThread(threadIdOrParams = {}, optsOrDeps = {}, maybeDeps = {}) {
  const { params, deps } = resolveCancelThreadArgs(threadIdOrParams, optsOrDeps, maybeDeps);
  const {
    threadId = '',
    workspacePath = '',
    workspace = '',
    workspaceKey = '',
    coordinatorId = '',
    conversationId = '',
    projectId = '',
    killBackgroundTasks = true,
    notifyParent,
    timeoutMs,
  } = params;

  const cleanTid = String(threadId || '').trim();
  if (!cleanTid) {
    throw new Error('`threadId` is required.');
  }

  const cleanWsPath = String(workspacePath || workspace || '').trim();
  const cleanWsKey = String(workspaceKey || '').trim();
  const cleanCoordId = String(coordinatorId || '').trim();
  const cleanConvId = String(conversationId || '').trim();
  const cleanProjId = String(projectId || '').trim();

  const cancelCascadeInvocationFn = deps.cancelCascadeInvocation || cancelCascadeInvocation;
  const forceStopCascadeTreeFn = deps.forceStopCascadeTree || forceStopCascadeTree;
  const getConversationFn = deps.getConversation || getConversation;
  const resolveLsEndpointFn = deps.resolveLsEndpoint || resolveLsEndpoint;
  const extractThreadCompletionFn = deps.extractThreadCompletion || extractThreadCompletion;
  const peekLiveActivityFn = deps.peekLiveActivity || peekLiveActivity;
  const invalidateTranscriptActivityFn =
    deps.invalidateTranscriptActivity || invalidateTranscriptActivity;
  const nowFn =
    typeof deps.now === 'function' ? deps.now : () => new Date().toISOString();

  const db = openStoreDb();
  const reg = { __isDbScopeContext: true, __db: db };
  assertNotRetiredCoordinator(reg, {
    coordinatorId: cleanCoordId,
    conversationId: cleanConvId,
  });

  const { thread: t, scope } = await resolveScopedThreadTarget({
    threadId: cleanTid,
    workspacePath: cleanWsPath,
    workspaceKey: cleanWsKey,
    coordinatorId: cleanCoordId,
    conversationId: cleanConvId,
    projectId: cleanProjId,
    requireScope: true,
    reg,
  });

  const targetScopeKey = t.workspaceKey || scope?.scopeKey || '';
  if (cleanCoordId) {
    const scopeCoord =
      (targetScopeKey && lookupCoordinatorForScope(reg, { scopeKey: targetScopeKey })) || null;
    const matchesScopeCoord = Boolean(
      scopeCoord?.conversationId && scopeCoord.conversationId === cleanCoordId,
    );
    const matchesThreadCoord = Boolean(t.coordinatorId && t.coordinatorId === cleanCoordId);
    if (!matchesScopeCoord && !matchesThreadCoord) {
      throw new Error(
        `Unrecognized or out-of-scope coordinatorId "${cleanCoordId}" for thread "${t.threadId}" (fail-closed).`,
      );
    }
  }

  if (cleanConvId && cleanConvId !== t.conversationId) {
    const foreignOwnerScope = inferScopeKeyFromRegistry({ conversationId: cleanConvId }, reg);
    if (foreignOwnerScope && targetScopeKey && !isSameScopeKey(foreignOwnerScope, targetScopeKey)) {
      throw new Error(
        `Cross-project access denied: conversationId "${cleanConvId}" belongs to a different project scope.`,
      );
    }
  }

  const displayId = getThreadDisplayId(t) || t.threadId;
  if (t.archived) {
    throw new Error(`Cannot cancel archived thread "${displayId}".`);
  }

  const initialUpdatedAt = String(t.updatedAt || '');
  const initialPending = Array.isArray(t.pendingUserMessages) ? t.pendingUserMessages : [];
  const initialPendingCount = initialPending.length;
  const initialLastPendingId =
    initialPendingCount > 0 ? String(initialPending[initialPendingCount - 1]?.id || '') : '';
  const cancelStartedAt = String(nowFn());

  const lsOpts = {
    killBackgroundTasks: Boolean(killBackgroundTasks),
  };
  if (notifyParent !== undefined && notifyParent !== null) {
    lsOpts.notifyParent = Boolean(notifyParent);
  }
  if (timeoutMs !== undefined && timeoutMs !== null) {
    lsOpts.timeoutMs = timeoutMs;
  }

  let canceled = false;
  let alreadyIdle = false;
  let suppressedStepIndex = -1;
  let cancelRemoteVerificationFailed = false;
  let cancelRemoteKillReason = '';
  let cancelRemoteKillError = '';
  const cancelEngine = getThreadEngineType(t);
  const isClaude = cancelEngine === 'claude';
  const isCodex = cancelEngine === 'codex';
  const isExternalCli = isCodex || isClaude;
  const cliStateKey = isClaude ? 'claude' : 'codex';

  if (isExternalCli) {
    const cliAdapter = isClaude
      ? deps.claudeAdapter ||
        (deps.claudeDeps && typeof deps.claudeDeps === 'object'
          ? createClaudeEngineAdapter(deps.claudeDeps)
          : getDefaultClaudeAdapter())
      : deps.codexAdapter ||
        (deps.codexDeps && typeof deps.codexDeps === 'object'
          ? createCodexEngineAdapter(deps.codexDeps)
          : getDefaultCodexAdapter());
    const killFn = isClaude
      ? deps.killClaudeProcessTree || null
      : deps.killCodexProcessTree || null;
    const cancelErrLabel = isClaude ? 'Claude Code' : 'Codex CLI';
    try {
      const cancelOut = await cliAdapter.cancel(t, {
        killTreeFn: killFn,
      });
      canceled = Boolean(cancelOut.canceled);
      alreadyIdle = !canceled;
      suppressedStepIndex = Number.isInteger(cancelOut.suppressedStepIndex)
        ? cancelOut.suppressedStepIndex
        : -1;
      cancelRemoteVerificationFailed = Boolean(cancelOut.remoteVerificationFailed);
      cancelRemoteKillReason = String(cancelOut.remoteKillReason || '').trim();
      cancelRemoteKillError = String(cancelOut.remoteKillError || '').trim();
    } catch (err) {
      return {
        ok: false,
        action: 'cancel',
        error: err?.message || `Failed to cancel ${cancelErrLabel} process.`,
        threadId: t.threadId,
        displayId,
      };
    }
  } else {
    try {
      const rpcRes = params.forceTree
        ? await forceStopCascadeTreeFn(t.conversationId, lsOpts)
        : await cancelCascadeInvocationFn(t.conversationId, lsOpts);
      if (rpcRes && (rpcRes.alreadyIdle === true || rpcRes.canceled === false)) {
        alreadyIdle = true;
        canceled = false;
      } else {
        canceled = true;
        alreadyIdle = false;
      }
    } catch (err) {
      if (!isCascadeNotRunningError(err)) {
        return {
          ok: false,
          action: 'cancel',
          error: err?.message || 'Failed to cancel cascade invocation.',
          threadId: t.threadId,
          displayId,
        };
      }

      let liveRunState = '';
      const hasCustomGetConv = Boolean(deps.getConversation);
      if (hasCustomGetConv || resolveLsEndpointFn()) {
        try {
          const live = await getConversationFn(t.conversationId);
          const conv = live?.conversation || live;
          liveRunState = String(conv?.state?.runState || '');
        } catch {
          // Ignore secondary probe failure when endpoint is unavailable in isolated unit tests
        }
      }
      if (liveRunState === 'RUN_STATE_RUNNING') {
        return {
          ok: false,
          action: 'cancel',
          error: err?.message || 'Cascade invocation is still running.',
          threadId: t.threadId,
          displayId,
        };
      }
      canceled = false;
      alreadyIdle = true;
    }

    const preAct = peekLiveActivityFn(t.conversationId, {
      runState: 'RUN_STATE_IDLE',
      canceledAt: cancelStartedAt,
      bgTasksKilledAt: killBackgroundTasks ? cancelStartedAt : t.bgTasksKilledAt || '',
    });
    const preComp = extractThreadCompletionFn(t.conversationId, '', {
      canceledAt: cancelStartedAt,
      bgTasksKilledAt: killBackgroundTasks ? cancelStartedAt : t.bgTasksKilledAt || '',
    });
    suppressedStepIndex = Math.max(
      Number.isInteger(preAct?.lastStepIndex) ? preAct.lastStepIndex : -1,
      Number.isInteger(preAct?.latestUserStepIndex) ? preAct.latestUserStepIndex : -1,
      Number.isInteger(preAct?.maxStepIndex) ? preAct.maxStepIndex : -1,
      Number.isInteger(preComp?.stepIndex) ? preComp.stepIndex : -1,
      Number.isInteger(preComp?.latestUserStepIndex) ? preComp.latestUserStepIndex : -1,
      Number.isInteger(preComp?.maxStepIndex) ? preComp.maxStepIndex : -1,
    );

    invalidateTranscriptActivityFn(t.conversationId);
  }
  seenRunningThreadIds.delete(t.threadId);

  const cancelCompletedAtRaw = String(nowFn());
  const cancelCompletedAt =
    cancelCompletedAtRaw > cancelStartedAt ? cancelCompletedAtRaw : cancelStartedAt;
  const wasRunningBeforeCancel =
    t.runState === 'RUN_STATE_RUNNING' || Boolean(t.hasPendingBgTask);
  const canceledDuration = freezeDurationSnapshot(
    computeThreadDuration(
      {
        ...t,
        archived: false,
        lastCompletedAt: t.lastCompletedAt || cancelCompletedAt,
      },
      {
        isRunning: isExternalCli && wasRunningBeforeCancel,
        nowMs: Date.parse(cancelCompletedAt) || Date.now(),
      },
    ) || t.duration || null,
  );

  const mutateOutcome = await runInWriteTransactionAsync(db, (txDb) => {
    const freshT =
      queryThreadById(txDb, t.threadId, { includeTaskPrompt: true }) ||
      (t.conversationId
        ? queryThreadByConversationId(txDb, t.conversationId, { includeTaskPrompt: true })
        : null);
    if (!freshT) return { missing: true };
    if (freshT.archived) {
      return { concurrentlyArchived: true, thread: { ...freshT } };
    }

    const freshPending = Array.isArray(freshT.pendingUserMessages)
      ? freshT.pendingUserMessages
      : [];
    const freshLastPending =
      freshPending.length > 0 ? freshPending[freshPending.length - 1] : null;
    const freshLastPendingId = freshLastPending ? String(freshLastPending.id || '') : '';
    const freshLastPendingAt = freshLastPending ? String(freshLastPending.createdAt || '') : '';
    const concurrentlyRestartedByFollowUp = Boolean(
      (freshPending.length > initialPendingCount &&
        freshLastPendingId !== initialLastPendingId &&
        (!initialUpdatedAt || freshLastPendingAt >= initialUpdatedAt)) ||
        (freshT.runState === 'RUN_STATE_RUNNING' &&
          !freshT.canceledAt &&
          freshT.updatedAt &&
          initialUpdatedAt &&
          freshT.updatedAt > initialUpdatedAt &&
          freshLastPendingId !== initialLastPendingId),
    );
    if (concurrentlyRestartedByFollowUp) {
      return { concurrentlyRestarted: true, thread: { ...freshT } };
    }

    const prevClearedAt = String(freshT.cancelClearedAt || '');
    let effectiveCanceledAt = cancelCompletedAt;
    if (prevClearedAt && effectiveCanceledAt <= prevClearedAt) {
      const prevMs = Date.parse(prevClearedAt);
      effectiveCanceledAt = Number.isFinite(prevMs)
        ? new Date(prevMs + 1).toISOString()
        : `${prevClearedAt}!`;
    }

    freshT.runState = 'RUN_STATE_IDLE';
    freshT.hasPendingBgTask = false;
    freshT.activeTool = '';
    freshT.activeToolObj = null;
    freshT.bucket = 'idle';
    freshT.waitingReason = '';
    if (canceledDuration) {
      freshT.duration = canceledDuration;
    } else if (freshT.duration?.activeRunStartedAt) {
      freshT.duration = freezeDurationSnapshot(freshT.duration);
    }
    freshT.updatedAt =
      freshT.updatedAt && freshT.updatedAt > effectiveCanceledAt
        ? freshT.updatedAt
        : effectiveCanceledAt;
    freshT.canceledAt = effectiveCanceledAt;
    if (isExternalCli && freshT[cliStateKey] && typeof freshT[cliStateKey] === 'object') {
      if (!freshT[cliStateKey].exitedAt) freshT[cliStateKey].exitedAt = effectiveCanceledAt;
      freshT[cliStateKey].exitedTurnSeq = Number(freshT[cliStateKey].turnSeq) || 1;
      if (!freshT[cliStateKey].exitSignal) freshT[cliStateKey].exitSignal = 'SIGTERM';
      freshT[cliStateKey].abnormalExit = false;
      if (cancelRemoteVerificationFailed && cancelRemoteKillError) {
        freshT[cliStateKey].lastError = cancelRemoteKillError;
      }
    }
    if (killBackgroundTasks) {
      const prevKilledAt = String(freshT.bgTasksKilledAt || '');
      if (!prevKilledAt || effectiveCanceledAt > prevKilledAt) {
        freshT.bgTasksKilledAt = effectiveCanceledAt;
      }
    }
    if (suppressedStepIndex >= 0) {
      freshT.canceledStepIndex = Math.max(
        Number.isInteger(freshT.canceledStepIndex) ? freshT.canceledStepIndex : -1,
        suppressedStepIndex,
      );
    }
    if (!freshT.viewedAt || effectiveCanceledAt > freshT.viewedAt) {
      freshT.viewedAt = effectiveCanceledAt;
    }
    if (freshT.lastCompletedAt && freshT.lastCompletedAt > freshT.viewedAt) {
      freshT.viewedAt = freshT.lastCompletedAt;
    }
    if (suppressedStepIndex >= 0) {
      freshT.acknowledgedStepIndex = Math.max(
        Number.isInteger(freshT.acknowledgedStepIndex) ? freshT.acknowledgedStepIndex : -2,
        suppressedStepIndex,
      );
    }

    const upRes = upsertThreadInDb(txDb, freshT, { nowIso: effectiveCanceledAt });
    const savedT = upRes?.thread || { ...freshT };
    if (savedT.workspaceKey) {
      mutateWatchdogThreadInDb(
        txDb,
        savedT.workspaceKey,
        savedT.threadId,
        (cur) => {
          if (!cur || cur.state === 'cleared') return null;
          return buildClearedWatchdogEntry(effectiveCanceledAt);
        },
        { createScopeIfMissing: false, nowIso: effectiveCanceledAt },
      );
    }
    return { updated: true, thread: savedT };
  });

  if (mutateOutcome?.concurrentlyArchived) {
    throw new Error(`Cannot cancel archived thread "${displayId}".`);
  }

  if (isClaude && !mutateOutcome?.concurrentlyRestarted && !cancelRemoteVerificationFailed) {
    const cancelLockKey = mutateOutcome?.thread?.claude?.ssh?.serialLockKey || t.claude?.ssh?.serialLockKey || '';
    const cancelLockToken =
      mutateOutcome?.thread?.claude?.ssh?.serialLockToken || t.claude?.ssh?.serialLockToken || '';
    if (
      cancelLockKey &&
      (mutateOutcome?.thread?.claude?.transport === 'ssh' || t.claude?.transport === 'ssh')
    ) {
      releaseClaudeSshSerialLock({ hostKey: cancelLockKey, claimToken: cancelLockToken });
    }
  }

  const finalThread =
    mutateOutcome?.thread ||
    queryThreadById(db, t.threadId, { includeTaskPrompt: true }) ||
    t;
  const canceledWtPath = finalThread?.worktreePath || t.worktreePath || '';
  if (!mutateOutcome?.missing && canceledWtPath) {
    invalidateWorktreeGitCache(canceledWtPath);
  }
  const decoratedThread = decorateThreadRecord(
    finalThread,
    buildDecorateCtxForThread(db, finalThread, reg),
  );
  return {
    ok: true,
    action: 'cancel',
    threadId: decoratedThread.threadId,
    displayId: decoratedThread.displayId || displayId,
    canceled,
    alreadyIdle,
    ...(cancelRemoteVerificationFailed
      ? {
          remoteVerificationFailed: true,
          remoteKillReason: cancelRemoteKillReason || 'token_mismatch',
          warning:
            cancelRemoteKillError ||
            'Remote SSH process token verification failed; serial lock retained to prevent orphan execution.',
        }
      : {}),
    thread: decoratedThread,
  };
}

function isSuppressedByManualCancel(t, completion = null) {
  if (!t || !t.canceledAt) return false;
  return !hasNewUserTurnAfterCancel(t, completion);
}

function isSuppressedByRebindBaseline(t, completion) {
  if (!t) return false;
  if (
    Number.isInteger(t.reboundBaselineStepIndex) &&
    completion &&
    Number.isInteger(completion.stepIndex) &&
    completion.stepIndex >= 0 &&
    completion.stepIndex <= t.reboundBaselineStepIndex
  ) {
    return true;
  }
  if (
    t.reboundBaselineAt &&
    (!completion || !Number.isInteger(completion.stepIndex) || completion.stepIndex < 0) &&
    t.lastCompletedAt &&
    t.lastCompletedAt <= t.reboundBaselineAt
  ) {
    return true;
  }
  return false;
}

async function handleCodexTurnExit(params) {
  return handleExternalCliTurnExit('codex', params);
}

async function handleClaudeTurnExit(params) {
  return handleExternalCliTurnExit('claude', params);
}

async function handleExternalCliTurnExit(
  engine,
  { threadId, turnSeq = 0, code = null, signal = '', endedAt = '' },
) {
  const isClaude = engine === 'claude';
  const stateKey = isClaude ? 'claude' : 'codex';
  const cliLabel = isClaude ? 'Claude Code' : 'Codex CLI';
  const abnormalPrefix = isClaude ? '[Claude 异常退出]' : '[Codex 异常退出]';
  const db = openStoreDb();
  const exitIso = endedAt || new Date().toISOString();
  const applyExitUpdate = () => {
    let foundThread = null;
    updateThreadFieldsOptimistic(
      db,
      threadId,
      (freshT) => {
        if (!freshT || getThreadEngineType(freshT) !== engine) return null;
        foundThread = freshT;
        const curTurn = Number(freshT[stateKey]?.turnSeq) || 1;
        if (turnSeq && Number(turnSeq) < curTurn) return null;
        if (!freshT[stateKey] || typeof freshT[stateKey] !== 'object') {
          freshT[stateKey] = {};
        }
        freshT[stateKey].exitedAt = exitIso;
        freshT[stateKey].exitedTurnSeq = Number(turnSeq) || curTurn;
        freshT[stateKey].exitCode = code === null || code === undefined ? null : Number(code);
        freshT[stateKey].exitSignal = String(signal || '');

        const eventsPath = isClaude ? getClaudeEventsPath(freshT) : getCodexEventsPath(freshT);
        const act = isClaude
          ? peekClaudeLiveActivity(freshT, {
              overrideEventsPath: eventsPath,
              runState: 'RUN_STATE_IDLE',
            })
          : peekCodexLiveActivity(freshT, {
              overrideEventsPath: eventsPath,
              runState: 'RUN_STATE_IDLE',
            });
        const liveSessionId = isClaude ? act.claudeSessionId : act.codexSessionId;
        if (liveSessionId) {
          freshT[stateKey].sessionId = liveSessionId;
        }
        if (act.resolvedModel) {
          freshT.resolvedModel = act.resolvedModel;
          if (!freshT[stateKey].model) {
            freshT[stateKey].model = act.resolvedModel;
          }
        }
        if (act.modelDisplayName && (!freshT.modelDisplayName || freshT.modelDisplayName === 'Claude Code' || freshT.modelDisplayName === 'Codex')) {
          freshT.modelDisplayName = act.modelDisplayName;
        }
        if (act.usage) {
          freshT.usage = act.usage;
        }
        freshT.stepsProgress = act.stepsProgress || null;
        freshT.stepsList = act.stepsList || null;
        freshT.toolStepCount = act.toolStepCount || 0;
        freshT.activeTool = '';
        freshT.activeToolObj = null;
        freshT.hasPendingBgTask = false;
        if (!freshT.canceledAt) {
          freshT.runState = 'RUN_STATE_IDLE';
        }
        const hasCompletedInTurn = Boolean(act.turnCompletedInCurrentTurn);
        const failed =
          !freshT.canceledAt &&
          (Boolean(act.hasTurnError) ||
            (code !== null && code !== undefined && Number(code) !== 0) ||
            Boolean(signal) ||
            ((code === null || code === undefined) && !hasCompletedInTurn));
        if (failed) {
          freshT[stateKey].abnormalExit = true;
          const stderrTail = isClaude
            ? readClaudeTurnStderrTail(freshT, Number(turnSeq || freshT[stateKey]?.turnSeq || 1), {
                overrideEventsPath: eventsPath,
              })
            : readCodexTurnStderrTail(freshT, Number(turnSeq || freshT[stateKey]?.turnSeq || 1), {
                overrideEventsPath: eventsPath,
              });
          const baseErr =
            act.lastError ||
            (signal
              ? `${cliLabel} terminated by signal ${signal}`
              : code !== null && code !== undefined
                ? `${cliLabel} exited with code ${code}`
                : `${cliLabel} process exited unexpectedly without completing.`);
          const compactTail =
            stderrTail.length > 480 ? `...${stderrTail.slice(-480)}` : stderrTail;
          freshT[stateKey].lastError =
            compactTail && !baseErr.includes(compactTail.slice(-48))
              ? `${baseErr}: ${compactTail}`.slice(0, 600)
              : baseErr;
          if (!freshT.lastSummary) {
            freshT.lastSummary = `${abnormalPrefix} ${freshT[stateKey].lastError}`.slice(0, 320);
          }
        } else if (!freshT.canceledAt) {
          freshT[stateKey].abnormalExit = false;
          freshT[stateKey].lastError = '';
          freshT.lastCompletedAt = act.turnCompletedAtInCurrentTurn || exitIso;
          if (act.lastSummary) {
            freshT.lastSummary = act.lastSummary;
          } else if (String(freshT.lastSummary || '').startsWith(abnormalPrefix)) {
            freshT.lastSummary = '';
          }
        }
        if (!freshT.updatedAt || exitIso > freshT.updatedAt) {
          freshT.updatedAt = exitIso;
        }
        const nextState = computeThreadBucket(freshT, {
          ...act,
          hasPendingBgTask: false,
        });
        const exitMs = Date.parse(exitIso) || Date.now();
        const computedDur = computeThreadDuration(
          { ...freshT, archived: false },
          { isRunning: false, nowMs: exitMs },
        );
        if (freshT.archived) {
          const frozen = freezeDurationSnapshot(computedDur || freshT.duration || null);
          if (frozen) freshT.duration = frozen;
        } else if (computedDur) {
          freshT.duration = computedDur;
        } else if (freshT.duration?.activeRunStartedAt) {
          freshT.duration = freezeDurationSnapshot(freshT.duration);
        }
        freshT.bucket = freshT.archived ? 'archived' : nextState.bucket;
        freshT.waitingReason = freshT.archived ? '' : nextState.waitingReason;
        seenRunningThreadIds.delete(threadId);
        return freshT;
      },
      { nowIso: exitIso },
    );
    return foundThread;
  };

  let found = applyExitUpdate();
  if (!found) {
    // Handle ultra-fast mock exits occurring before initial dispatch transaction commits
    await new Promise((r) => setTimeout(r, 40));
    found = applyExitUpdate();
  }
  if (!found) return;

  const latestT = queryThreadById(db, threadId, { includeTaskPrompt: true });
  const latestCurTurn = Number(latestT?.[stateKey]?.turnSeq) || 1;
  if (
    isClaude &&
    latestT?.claude?.transport === 'ssh' &&
    latestT?.claude?.ssh?.serialLockKey &&
    (!turnSeq || Number(turnSeq) >= latestCurTurn)
  ) {
    releaseClaudeSshSerialLock({
      hostKey: latestT.claude.ssh.serialLockKey,
      claimToken: latestT.claude.ssh.serialLockToken || '',
    });
  }
  if (!latestT || latestT.archived) return;
  const curTurn = latestCurTurn;
  if (turnSeq && Number(turnSeq) < curTurn) return;
  if (isTaskDossierRefreshThread(latestT)) {
    await finalizeTaskDossierRefreshThread({
      threadId: latestT.threadId,
      exitCode: code,
      exitSignal: signal,
      canceled: Boolean(latestT.canceledAt || latestT.dossierCancelRequestedAt),
    }).catch(() => {});
    return;
  }
  if (latestT.canceledAt) return;
  if (latestT[stateKey]?.abnormalExit) {
    if (latestT.worktreePath) {
      invalidateWorktreeGitCache(latestT.worktreePath);
    }
    return;
  }
  if ((code !== null && code !== undefined && Number(code) === 0) || latestT.lastCompletedAt) {
    const adapter = isClaude ? getDefaultClaudeAdapter() : getDefaultCodexAdapter();
    const comp = adapter.extractCompletion(latestT);
    if (comp.fullReport || latestT.lastSummary) {
      await syncCompletionToCoordinator({ threadId, force: false }).catch(() => {});
    }
  }
}

export function extractSideThreadRawOutput(thread, transcriptPath = '') {
  if (!thread || typeof thread !== 'object') {
    return { rawText: '', waitingOnBackgroundTask: false, hasTurnError: false, lastError: '' };
  }
  const eng = getThreadEngineType(thread);
  if (eng === 'codex' || eng === 'claude') {
    const adapter = eng === 'claude' ? getDefaultClaudeAdapter() : getDefaultCodexAdapter();
    const stateObj = eng === 'claude' ? thread.claude : thread.codex;
    const comp = adapter.extractCompletion(thread);
    return {
      rawText: String(comp.rawText || '').trim(),
      waitingOnBackgroundTask: false,
      hasTurnError: Boolean(comp.hasTurnError || stateObj?.abnormalExit),
      lastError: String(comp.lastError || stateObj?.lastError || '').trim(),
    };
  }
  const comp = extractLatestRawAssistantText(thread.conversationId, transcriptPath, {
    canceledAt: thread.canceledAt || '',
    bgTasksKilledAt: thread.bgTasksKilledAt || '',
  });
  return {
    rawText: String(comp.rawText || '').trim(),
    waitingOnBackgroundTask: Boolean(comp.waitingOnBackgroundTask),
    hasTurnError: false,
    lastError: '',
  };
}

/**
 * Non-blocking lifecycle coordinator hook for task dossiers:
 * 1) Layer 1 zero-token deterministic event timeline sync (only when dossier already exists)
 * 2) Layer 2 throttled background AI auto-refresh scheduler (with anti-recursion + mode/cooldown/concurrency guards)
 */
async function handleLifecycleDossierAutoSync({
  db = null,
  scopeKey = '',
  task = null,
  taskKey = '',
  thread = null,
  eventKind = '',
  eventKey = '',
  summaryText = '',
  worktreeRemoved = false,
  nowIso = new Date().toISOString(),
} = {}) {
  try {
    if (thread && isTaskDossierRefreshThread(thread)) {
      return { ok: true, skipped: true, reason: 'internal_refresh_thread' };
    }
    const activeDb = db || openStoreDb();
    const resolvedTaskKey = String(taskKey || task?.taskKey || thread?.taskId || '').trim();
    if (!resolvedTaskKey) {
      return { ok: true, skipped: true, reason: 'no_linked_task' };
    }
    const resolvedTask =
      (task && task.taskKey === resolvedTaskKey ? task : null) ||
      queryTasksByKeys(activeDb, [resolvedTaskKey])[resolvedTaskKey] ||
      null;
    if (!resolvedTask) {
      return { ok: true, skipped: true, reason: 'task_not_found' };
    }
    const effScopeKey = normalizeTaskScopeKey(
      scopeKey || resolvedTask.workspaceKey || thread?.workspaceKey || '',
    );
    if (!effScopeKey) {
      return { ok: true, skipped: true, reason: 'unbound_scope' };
    }
    if (resolvedTask.workspaceKey && !isSameScopeKey(resolvedTask.workspaceKey, effScopeKey)) {
      return { ok: true, skipped: true, reason: 'scope_mismatch' };
    }

    const coord = queryCoordinatorByScope(activeDb, effScopeKey);
    const baseDir =
      coord?.repoRoot ||
      coord?.workspacePath ||
      thread?.repoRoot ||
      thread?.workspacePath ||
      (isFilesystemPathKey(effScopeKey) ? effScopeKey : '') ||
      '';
    const repoRoot = coord?.repoRoot || thread?.repoRoot || baseDir;

    let layer1 = null;
    try {
      layer1 = appendDeterministicDossierTimelineEvent({
        db: activeDb,
        task: resolvedTask,
        taskKey: resolvedTaskKey,
        thread,
        eventKind,
        eventKey,
        summaryText,
        worktreeRemoved: Boolean(worktreeRemoved),
        baseDir,
        repoRoot,
        scopeKey: effScopeKey,
        autoScaffold: false,
        nowIso,
      });
    } catch {
      layer1 = null;
    }

    let layer2 = null;
    try {
      if (typeof taskService?.maybeScheduleAutoDossierRefresh === 'function') {
        layer2 = await taskService.maybeScheduleAutoDossierRefresh({
          scopeKey: effScopeKey,
          taskKey: resolvedTaskKey,
          reason: eventKind,
          thread,
          worktreeRemoved: Boolean(worktreeRemoved),
          nowMs: Date.parse(nowIso) || Date.now(),
        });
      }
    } catch {
      layer2 = null;
    }

    return { ok: true, layer1, layer2 };
  } catch {
    return { ok: false };
  }
}

/**
 * Idempotently finalize a background read-only task dossier refresh side thread:
 * - Cross-process guarded by `in_flight_locks` (`lockKind = 'dossier_refresh_finalize'`, 30s TTL)
 * - Extracts full untruncated assistant output, parses `<!-- APT_DOSSIER_BEGIN/END -->`
 * - Enforces optimistic concurrency (`expectedBaseSha256`) inside `withMemoryLock`
 * - Updates `tasks.extra_json.lastDossierRefresh` via lightweight single-row SQL
 * - Silently archives the side thread on ALL terminal outcomes (`applied | conflict | failed | canceled`)
 * - Releases the `task_dossier_refresh` task lock without ever messaging the Coordinator
 */
export async function finalizeTaskDossierRefreshThread({
  threadId,
  transcriptPath = '',
  exitCode = null,
  exitSignal = '',
  canceled = false,
  forcedErrorCode = '',
  forcedError = '',
} = {}) {
  const cleanTid = String(threadId || '').trim();
  if (!cleanTid) {
    return { ok: false, skipped: true, reason: 'missing_thread_id' };
  }
  const db = openStoreDb();
  const initialT = queryThreadById(db, cleanTid, { includeTaskPrompt: false });
  if (!initialT) {
    return { ok: false, skipped: true, reason: 'thread_not_found' };
  }
  if (!isTaskDossierRefreshThread(initialT)) {
    return { ok: false, skipped: true, reason: 'not_dossier_refresh_thread' };
  }
  if (
    initialT.archived &&
    initialT.dossierRefreshStatus &&
    initialT.dossierRefreshStatus !== 'running'
  ) {
    const existingTaskKey = String(initialT.dossierRefreshTaskKey || '').trim();
    const existingTask = existingTaskKey
      ? queryTasksByKeys(db, [existingTaskKey])[existingTaskKey] || null
      : null;
    return {
      ok: true,
      alreadyFinalized: true,
      status: initialT.dossierRefreshStatus,
      threadId: initialT.threadId,
      thread: initialT,
      task: existingTask,
    };
  }

  const finalizeClaimToken = randomUUID();
  const claimRes = claimInFlightLockInDb(db, {
    lockKind: 'dossier_refresh_finalize',
    lockKey: initialT.threadId,
    ownerPid: process.pid,
    claimToken: finalizeClaimToken,
    state: 'sending',
    meta: {
      threadId: initialT.threadId,
      taskKey: String(initialT.dossierRefreshTaskKey || ''),
    },
    nowMs: Date.now(),
    ttlMs: 30_000,
    pidGraceMs: CLAIM_DEAD_PID_MIN_AGE_MS,
    isPidAliveFn: isProcessAlive,
  });
  if (!claimRes.claimed) {
    const latestT = queryThreadById(db, initialT.threadId, { includeTaskPrompt: false }) || initialT;
    const latestTaskKey = String(latestT.dossierRefreshTaskKey || '').trim();
    const latestTask = latestTaskKey
      ? queryTasksByKeys(db, [latestTaskKey])[latestTaskKey] || null
      : null;
    return {
      ok: true,
      alreadyFinalized: true,
      inFlight: claimRes.reason === 'already_claimed',
      status: latestTask?.lastDossierRefresh?.status || latestT.dossierRefreshStatus || 'running',
      threadId: latestT.threadId,
      thread: latestT,
      task: latestTask,
    };
  }

  let keepTaskLock = false;
  let taskKey = String(initialT.dossierRefreshTaskKey || '').trim();
  let lockToken = String(initialT.dossierRefreshLockToken || '').trim();
  try {
    const freshT = queryThreadById(db, initialT.threadId, { includeTaskPrompt: false });
    if (!freshT) {
      return { ok: false, skipped: true, reason: 'thread_not_found' };
    }
    taskKey = String(freshT.dossierRefreshTaskKey || '').trim();
    lockToken = String(freshT.dossierRefreshLockToken || '').trim();
    if (freshT.archived && freshT.dossierRefreshStatus && freshT.dossierRefreshStatus !== 'running') {
      const existingTask = taskKey ? queryTasksByKeys(db, [taskKey])[taskKey] || null : null;
      return {
        ok: true,
        alreadyFinalized: true,
        status: freshT.dossierRefreshStatus,
        threadId: freshT.threadId,
        thread: freshT,
        task: existingTask,
      };
    }

    const targetTask = taskKey ? queryTasksByKeys(db, [taskKey])[taskKey] || null : null;
    const scopeKey = String(freshT.workspaceKey || targetTask?.workspaceKey || '').trim();
    const coord = scopeKey ? queryCoordinatorByScope(db, scopeKey) : null;
    const baseDir =
      freshT.repoRoot ||
      freshT.workspacePath ||
      coord?.repoRoot ||
      coord?.workspacePath ||
      (isFilesystemPathKey(scopeKey) ? scopeKey : '') ||
      '';
    const repoRoot = freshT.repoRoot || coord?.repoRoot || baseDir;
    const briefPath = String(freshT.dossierRefreshBriefPath || targetTask?.briefPath || '').trim();
    const refreshEngine = getThreadEngineType(freshT);
    const isExternalCli = refreshEngine === 'codex' || refreshEngine === 'claude';
    const isCodex = refreshEngine === 'codex';
    const nowIso = new Date().toISOString();
    const isCanceled = Boolean(canceled || freshT.canceledAt || freshT.dossierCancelRequestedAt);

    const readCurrentDiskSha = () => {
      if (!targetTask) return '';
      try {
        const loc = resolveTaskDossierLocation({
          task: targetTask,
          baseDir,
          scopeKey,
          briefPathOverride: briefPath,
        });
        if (!loc.exists || loc.byteSize > TASK_DOSSIER_MAX_BYTES) return '';
        return computeDossierContentSha256(readFileSync(loc.absPath, 'utf8'));
      } catch {
        return '';
      }
    };

    let finalStatus = 'failed';
    let currentSha256 = '';
    let appliedAt = '';
    let errorCode = '';
    let errorMessage = '';
    let candidateSha256 = '';
    let candidateBytes = 0;
    let candidatePreview = '';
    let reviewSummary = '';
    let updatedTaskAfterWrite = targetTask;

    const effCfg = getEffectiveDossierAutoRefreshSettings(scopeKey, baseDir);
    const requireReview = Boolean(effCfg?.requireReview);
    const triggerSource = normalizeDossierTriggerSource(freshT.dossierRefreshTriggerSource);
    const refreshMode =
      triggerSource === 'auto'
        ? String(effCfg?.mode || DOSSIER_AUTO_REFRESH_DEFAULTS.mode)
        : 'manual';
    const cachedModel = freshT.conversationId ? threadModelCache.get(freshT.conversationId) : null;
    const refreshModel = sanitizeModelDisplayText(
      freshT.modelDisplayName ||
        cachedModel?.modelDisplayName ||
        freshT.codex?.model ||
        freshT.claude?.model ||
        freshT.resolvedModel ||
        cachedModel?.resolvedModel ||
        freshT.modelEnum ||
        freshT.model ||
        (isExternalCli ? refreshEngine : ''),
    ).replace(/\u00b7+/g, '-');

    const effectiveForcedCode = String(forcedErrorCode || freshT.dossierErrorCode || '').trim();
    const effectiveForcedError = String(forcedError || freshT.dossierError || '').trim();

    if (isCanceled) {
      finalStatus = 'canceled';
      errorCode = 'canceled';
      errorMessage = 'Background dossier refresh was canceled.';
      currentSha256 = readCurrentDiskSha();
    } else if (effectiveForcedCode === 'conversation_not_found') {
      finalStatus = 'failed';
      errorCode = 'conversation_not_found';
      errorMessage =
        effectiveForcedError ||
        'Background dossier refresh conversation no longer exists in Language Server (HTTP 404).';
      currentSha256 = readCurrentDiskSha();
    } else {
      const rawOut = extractSideThreadRawOutput(freshT, transcriptPath);
      if (!isExternalCli && rawOut.waitingOnBackgroundTask) {
        keepTaskLock = true;
        return {
          ok: false,
          skipped: true,
          waitingOnBackgroundTask: true,
          reason: 'waiting_on_background_task',
          threadId: freshT.threadId,
        };
      }
      const cliExitedNonZero =
        isExternalCli && exitCode !== null && exitCode !== undefined && Number(exitCode) !== 0;
      const cliAbnormal =
        isExternalCli &&
        (Boolean(rawOut.hasTurnError) ||
          cliExitedNonZero ||
          Boolean(exitSignal));
      if (cliAbnormal) {
        const cliLabel = refreshEngine === 'claude' ? 'Claude Code' : 'Codex CLI';
        finalStatus = 'failed';
        errorCode = `${refreshEngine}_abnormal_exit`;
        errorMessage =
          rawOut.lastError ||
          (exitSignal
            ? `${cliLabel} terminated by signal ${exitSignal}`
            : cliExitedNonZero
              ? `${cliLabel} exited with code ${exitCode}`
              : `${cliLabel} exited abnormally.`);
        currentSha256 = readCurrentDiskSha();
      } else if (!rawOut.rawText) {
        finalStatus = 'failed';
        errorCode = 'no_output';
        errorMessage = 'Background dossier refresh produced no assistant output.';
        currentSha256 = readCurrentDiskSha();
      } else {
        const extracted = extractDossierBlockFromText(rawOut.rawText);
        if (!extracted.ok) {
          finalStatus = 'failed';
          errorCode = extracted.errorCode || 'dossier_markers_missing';
          errorMessage = extracted.error || 'Failed to parse dossier block.';
          currentSha256 = readCurrentDiskSha();
        } else if (!targetTask) {
          finalStatus = 'failed';
          errorCode = 'task_not_found';
          errorMessage = 'Target task no longer exists.';
        } else {
          candidateSha256 = extracted.sha256;
          candidateBytes = extracted.byteSize;
          candidatePreview = buildDossierCandidatePreview(extracted.content);
          reviewSummary = buildDossierReviewSummary(
            rawOut.rawText,
            extracted.content,
            freshT.lastSummary || '',
          );
          const expectedBaseSha256 =
            freshT.dossierBaseSha256 !== undefined
              ? String(freshT.dossierBaseSha256).trim().toLowerCase()
              : '';
          const diskShaNow = readCurrentDiskSha();

          if (requireReview) {
            if (
              (diskShaNow && candidateSha256 === diskShaNow) ||
              (expectedBaseSha256 && candidateSha256 === expectedBaseSha256)
            ) {
              finalStatus = 'ok';
              currentSha256 = diskShaNow;
              cleanupTaskDossierDraftFiles({
                stateDir: getStateDir(),
                scopeKey,
                task: targetTask,
              });
            } else {
              try {
                writeTaskDossierPendingDraft({
                  stateDir: getStateDir(),
                  scopeKey,
                  task: targetTask,
                  content: extracted.content,
                  candidateSha256,
                });
                finalStatus = 'pending_review';
                currentSha256 = diskShaNow;
              } catch (draftErr) {
                finalStatus = 'failed';
                errorCode = draftErr?.code || 'draft_write_failed';
                errorMessage = draftErr?.message || 'Failed to stage pending review draft.';
                currentSha256 = diskShaNow;
              }
            }
          } else {
            try {
              const writeRes = updateTaskDossierSection({
                db,
                task: targetTask,
                baseDir,
                repoRoot,
                scopeKey,
                briefPath,
                section: 'full',
                mode: 'replace',
                content: extracted.content,
                expectedBaseSha256,
                nowIso,
              });
              if (writeRes.conflict) {
                finalStatus = 'conflict';
                currentSha256 = writeRes.currentSha256;
                errorCode = 'dossier_conflict';
                errorMessage = 'Task dossier changed on disk while background refresh was running.';
              } else {
                finalStatus = 'applied';
                currentSha256 = writeRes.dossier.contentSha256;
                appliedAt = nowIso;
                updatedTaskAfterWrite = writeRes.task || targetTask;
                cleanupTaskDossierDraftFiles({
                  stateDir: getStateDir(),
                  scopeKey,
                  task: targetTask,
                });
              }
            } catch (writeErr) {
              finalStatus = 'failed';
              errorCode = writeErr?.code || 'dossier_write_failed';
              errorMessage = writeErr?.message || 'Failed to write updated dossier.';
              currentSha256 = readCurrentDiskSha();
            }
          }
        }
      }
    }

    const statusSummaryMap = {
      applied: '[任务档案刷新] 已完成并自动写入',
      ok: '[任务档案刷新] 内容无差异，无需更新',
      pending_review: '[任务档案刷新] 已生成候选草稿，等待人工审核',
      conflict: '[任务档案刷新] 检测到盘面冲突，待确认覆盖',
      failed: `[任务档案刷新失败] ${errorMessage || errorCode || 'unknown'}`,
      canceled: '[任务档案刷新] 已取消',
    };
    const nextThreadOut = updateThreadFieldsOptimistic(
      db,
      freshT.threadId,
      (rec) => {
        rec.runState = 'RUN_STATE_IDLE';
        rec.hasPendingBgTask = false;
        rec.activeTool = '';
        rec.activeToolObj = null;
        rec.dossierRefreshStatus = finalStatus;
        rec.dossierRefreshFinishedAt = nowIso;
        rec.dossierAppliedAt = appliedAt;
        rec.dossierCandidateSha256 = candidateSha256;
        rec.dossierErrorCode = errorCode;
        rec.dossierError = errorMessage;
        if (!rec.lastCompletedAt) rec.lastCompletedAt = nowIso;
        if (!rec.lastSummary) {
          rec.lastSummary = (statusSummaryMap[finalStatus] || statusSummaryMap.failed).slice(0, 320);
        }
        rec.updatedAt = nowIso;
        return rec;
      },
      { nowIso },
    );

    const keepsCandidate = Boolean(
      candidateSha256 &&
        (finalStatus === 'applied' ||
          finalStatus === 'conflict' ||
          finalStatus === 'pending_review'),
    );
    const nextRefreshRecord = {
      status: finalStatus,
      mode: refreshMode,
      threadId: freshT.threadId,
      localId: getThreadDisplayId(freshT) || freshT.localId || freshT.threadId,
      conversationId: freshT.conversationId || '',
      engine: refreshEngine,
      model: refreshModel,
      summary: reviewSummary,
      triggerSource,
      autoReason: String(freshT.dossierRefreshAutoReason || ''),
      startedAt: String(freshT.dossierRefreshStartedAt || freshT.createdAt || nowIso),
      finishedAt: nowIso,
      generatedAt: nowIso,
      updatedAt: nowIso,
      baseSha256: String(freshT.dossierBaseSha256 || ''),
      currentSha256,
      appliedAt,
      errorCode,
      error: errorMessage,
      activeTool: '',
      toolStepCount: Number(nextThreadOut?.thread?.toolStepCount ?? freshT.toolStepCount) || 0,
      hasCandidate: keepsCandidate,
      candidateBytes: keepsCandidate ? candidateBytes : 0,
      candidatePreview: keepsCandidate ? candidatePreview : '',
      candidateSha256: candidateSha256 || '',
      requireReview,
      dismissedAt: '',
    };

    if (taskKey) {
      updatedTaskAfterWrite =
        updateTaskLastDossierRefreshInDb(db, taskKey, (current) => {
          if (
            current &&
            current.threadId &&
            current.threadId !== freshT.threadId &&
            current.status === 'running'
          ) {
            return undefined;
          }
          return nextRefreshRecord;
        }) || updatedTaskAfterWrite;
    }

    await archiveThread(freshT.threadId, {
      removeWorktree: false,
      deleteBranch: false,
    }).catch(() => {});

    return {
      ok: true,
      finalized: true,
      status: finalStatus,
      threadId: freshT.threadId,
      backgroundRefresh: nextRefreshRecord,
      task: updatedTaskAfterWrite,
    };
  } finally {
    if (!keepTaskLock && taskKey) {
      try {
        releaseInFlightLockInDb(db, {
          lockKind: 'task_dossier_refresh',
          lockKey: taskKey,
          claimToken: lockToken,
          preserveTombstone: false,
        });
      } catch {
        // Ignore lock cleanup failure
      }
    }
    try {
      releaseInFlightLockInDb(db, {
        lockKind: 'dossier_refresh_finalize',
        lockKey: initialT.threadId,
        claimToken: finalizeClaimToken,
        preserveTombstone: false,
      });
    } catch {
      // Ignore lock cleanup failure
    }
  }
}

/**
 * Lightweight targeted single-thread state probe used by `GET /api/task_dossier` when a
 * background dossier refresh is `running` (zero `syncThreads`, zero `git`, zero full-snapshot I/O).
 */
export async function probeTaskDossierRefreshThread(threadId) {
  const cleanTid = String(threadId || '').trim();
  if (!cleanTid) return { exists: false, finalized: false };
  const db = openStoreDb();
  const t = queryThreadById(db, cleanTid, { includeTaskPrompt: false });
  if (!t) {
    return { exists: false, finalized: false };
  }
  if (!isTaskDossierRefreshThread(t)) {
    return { exists: true, ignored: true, finalized: false, thread: t };
  }
  if (t.archived) {
    if (!t.dossierRefreshStatus || t.dossierRefreshStatus === 'running') {
      const cliState = getThreadEngineType(t) === 'claude' ? t.claude : t.codex;
      const fin = await finalizeTaskDossierRefreshThread({
        threadId: t.threadId,
        exitCode: cliState?.exitCode ?? null,
        exitSignal: cliState?.exitSignal || '',
        canceled: Boolean(t.canceledAt || t.dossierCancelRequestedAt),
        forcedErrorCode:
          t.dossierErrorCode === 'conversation_not_found' ? 'conversation_not_found' : '',
        forcedError: t.dossierError || '',
      });
      return { exists: true, finalized: true, result: fin };
    }
    const taskKey = String(t.dossierRefreshTaskKey || '').trim();
    let healed = false;
    if (taskKey) {
      const targetTask = queryTasksByKeys(db, [taskKey])[taskKey] || null;
      if (
        targetTask?.lastDossierRefresh?.status === 'running' &&
        targetTask.lastDossierRefresh.threadId === t.threadId
      ) {
        const origStatus = String(t.dossierRefreshStatus || 'failed').trim();
        let healedStatus = origStatus;
        const effScope = t.workspaceKey || targetTask.workspaceKey || '';
        const coord = effScope ? queryCoordinatorByScope(db, effScope) : null;
        const baseDir =
          t.repoRoot ||
          t.workspacePath ||
          coord?.repoRoot ||
          coord?.workspacePath ||
          (isFilesystemPathKey(effScope) ? effScope : '') ||
          '';
        let diskSha = '';
        try {
          const loc = resolveTaskDossierLocation({
            task: targetTask,
            baseDir,
            scopeKey: effScope,
            briefPathOverride: t.dossierRefreshBriefPath || targetTask.briefPath || '',
          });
          if (loc.exists && loc.byteSize <= TASK_DOSSIER_MAX_BYTES) {
            diskSha = computeDossierContentSha256(readFileSync(loc.absPath, 'utf8'));
          }
        } catch {
          diskSha = String(targetTask.lastDossierRefresh.currentSha256 || '');
        }
        const effCfg = getEffectiveDossierAutoRefreshSettings(effScope, baseDir);
        const requireReview = Boolean(effCfg?.requireReview);
        const finishedAt = String(
          t.dossierRefreshFinishedAt || t.archivedAt || t.updatedAt || new Date().toISOString(),
        );
        let candSha = String(t.dossierCandidateSha256 || '').trim().toLowerCase();
        let candBytes = 0;
        let candPreview = '';
        let reviewSummary = '';
        let extractedCand = null;
        if (
          healedStatus === 'pending_review' ||
          healedStatus === 'applied' ||
          healedStatus === 'conflict' ||
          healedStatus === 'ok'
        ) {
          try {
            const rawOut = extractSideThreadRawOutput(t);
            const ext = extractDossierBlockFromText(rawOut?.rawText || '');
            if (ext.ok) {
              extractedCand = ext;
              if (!candSha) candSha = ext.sha256;
              candBytes = ext.byteSize;
              candPreview = buildDossierCandidatePreview(ext.content);
              reviewSummary = buildDossierReviewSummary(
                rawOut?.rawText || '',
                ext.content,
                t.lastSummary || '',
              );
            }
          } catch {
            // Non-fatal candidate fallback
          }
        }
        const effStateDir = getStateDir();
        const baseSha = String(t.dossierBaseSha256 ?? targetTask.lastDossierRefresh?.baseSha256 ?? '')
          .trim()
          .toLowerCase();
        // P3-2: Preserve historical `applied` status even if requireReview was later enabled.
        // P2-2: Only `pending_review` undergoes no-op dedup (`candidate === disk || candidate === base`) or draft healing.
        if (healedStatus === 'pending_review') {
          if (
            requireReview &&
            ((diskSha && candSha && diskSha === candSha) ||
              (baseSha && candSha && baseSha === candSha))
          ) {
            healedStatus = 'ok';
            cleanupTaskDossierDraftFiles({ stateDir: effStateDir, scopeKey: effScope, task: targetTask });
          } else if (extractedCand?.ok && effStateDir) {
            try {
              const existingDraft = readTaskDossierPendingDraft({
                stateDir: effStateDir,
                scopeKey: effScope,
                task: targetTask,
                expectedCandidateSha256: extractedCand.sha256,
              });
              if (!existingDraft.valid) {
                writeTaskDossierPendingDraft({
                  stateDir: effStateDir,
                  scopeKey: effScope,
                  task: targetTask,
                  content: extractedCand.content,
                  candidateSha256: extractedCand.sha256,
                });
              }
              candSha = extractedCand.sha256;
            } catch {
              // Best-effort draft heal
            }
          }
        }
        if (healedStatus !== origStatus) {
          try {
            updateThreadFieldsOptimistic(
              db,
              t.threadId,
              { dossierRefreshStatus: healedStatus },
              { nowIso: finishedAt },
            );
          } catch {
            // Ignore non-fatal thread status alignment error
          }
        }
        const hasCand = Boolean(
          candSha &&
            (healedStatus === 'applied' ||
              healedStatus === 'conflict' ||
              healedStatus === 'pending_review'),
        );
        const triggerSource = normalizeDossierTriggerSource(
          t.dossierRefreshTriggerSource || targetTask.lastDossierRefresh?.triggerSource,
        );
        const healedModel = sanitizeModelDisplayText(
          t.modelDisplayName ||
            t.codex?.model ||
            t.resolvedModel ||
            t.modelEnum ||
            targetTask.lastDossierRefresh?.model ||
            '',
        ).replace(/\u00b7+/g, '-');
        const healedRec = {
          status: healedStatus,
          mode: String(
            targetTask.lastDossierRefresh?.mode ||
              (triggerSource === 'auto' ? effCfg?.mode || 'milestone' : 'manual'),
          ),
          threadId: t.threadId,
          localId: getThreadDisplayId(t) || t.localId || t.threadId,
          conversationId: t.conversationId || '',
          engine: getThreadEngineType(t),
          model: healedModel,
          summary: reviewSummary,
          triggerSource,
          autoReason: String(t.dossierRefreshAutoReason || ''),
          startedAt: String(t.dossierRefreshStartedAt || t.createdAt || finishedAt),
          finishedAt,
          generatedAt: finishedAt,
          updatedAt: finishedAt,
          baseSha256: String(t.dossierBaseSha256 || ''),
          currentSha256: diskSha,
          appliedAt:
            healedStatus === 'applied' || healedStatus === 'ok'
              ? String(t.dossierAppliedAt || '')
              : '',
          errorCode:
            healedStatus === 'pending_review' || healedStatus === 'ok'
              ? ''
              : String(t.dossierErrorCode || ''),
          error:
            healedStatus === 'pending_review' || healedStatus === 'ok'
              ? ''
              : String(t.dossierError || ''),
          activeTool: '',
          toolStepCount: Number(t.toolStepCount) || 0,
          hasCandidate: hasCand,
          candidateBytes: hasCand ? candBytes : 0,
          candidatePreview: hasCand ? candPreview : '',
          ...(candSha ? { candidateSha256: candSha } : {}),
          requireReview: Boolean(requireReview || healedStatus === 'pending_review'),
          dismissedAt: '',
        };
        updateTaskLastDossierRefreshInDb(db, taskKey, (cur) => {
          if (!cur || cur.status !== 'running' || cur.threadId !== t.threadId) return undefined;
          return healedRec;
        });
        try {
          releaseInFlightLockInDb(db, {
            lockKind: 'task_dossier_refresh',
            lockKey: taskKey,
            claimToken: String(t.dossierRefreshLockToken || ''),
            preserveTombstone: false,
          });
        } catch {
          // Best-effort lock cleanup
        }
        healed = true;
      }
    }
    return { exists: true, alreadyArchived: true, healed, finalized: false, thread: t };
  }

  const coordinator = t.workspaceKey ? queryCoordinatorByScope(db, t.workspaceKey) : null;
  const dbCtx = {
    __isDbScopeContext: true,
    __db: db,
    coordinators: coordinator ? { [coordinator.key]: coordinator } : {},
  };
  const initialPendingAt = t.pendingModelSwitch?.requestedAt || '';
  const initialCanceledAt = t.canceledAt || '';
  const initialRunState = t.runState || '';
  const initialUpdatedAt = t.updatedAt || '';
  const finalizeIds = [];

  const dirty = await syncSingleThreadRecord(t, dbCtx, {
    coordinator,
    finalizeDossierRefreshIds: finalizeIds,
    skipGitInspect: true,
  });

  if (dirty) {
    await runInWriteTransactionAsync(db, (txDb) => {
      updateThreadFieldsOptimistic(
        txDb,
        t.threadId,
        (freshT) => {
          applySyncedThreadFieldsToFresh(
            freshT,
            t,
            initialPendingAt,
            initialCanceledAt,
            initialRunState,
            initialUpdatedAt,
          );
          return freshT;
        },
        { nowIso: new Date().toISOString() },
      );
    });
  }

  if (finalizeIds.includes(t.threadId)) {
    const fin = await finalizeTaskDossierRefreshThread({
      threadId: t.threadId,
      exitCode: t.codex?.exitCode ?? null,
      exitSignal: t.codex?.exitSignal || '',
      canceled: Boolean(t.canceledAt || t.dossierCancelRequestedAt),
      forcedErrorCode:
        t.dossierErrorCode === 'conversation_not_found' ? 'conversation_not_found' : '',
      forcedError: t.dossierError || '',
    });
    return { exists: true, finalized: true, result: fin };
  }

  return {
    exists: true,
    finalized: false,
    thread: queryThreadById(db, t.threadId, { includeTaskPrompt: false }) || t,
  };
}

export async function syncCompletionToCoordinator({
  threadId,
  transcriptPath = '',
  force = false,
  timeoutMs = 12000,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
}) {
  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {}, threads: {} };
  assertNotRetiredCoordinator(dbCtx, { coordinatorId, conversationId });
  const cleanWsPath = String(workspacePath || workspace || '').trim();
  const cleanWsKey = String(workspaceKey || '').trim();
  const cleanCoordId = String(coordinatorId || '').trim();
  const cleanConvId = String(conversationId || '').trim();
  const cleanProjId = String(projectId || '').trim();
  const hasScopeParams = Boolean(
    cleanWsPath || cleanWsKey || cleanCoordId || cleanConvId || cleanProjId,
  );
  let t = null;
  if (hasScopeParams) {
    const resolved = await resolveScopedThreadTarget({
      threadId,
      workspacePath: cleanWsPath,
      workspaceKey: cleanWsKey,
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
      projectId: cleanProjId,
      requireScope: false,
      reg: dbCtx,
    });
    t = resolved.thread;
  } else {
    t = findThreadInRegistry(dbCtx, threadId);
  }
  if (!t) throw new Error(`Thread not found: ${threadId}`);
  if (isTaskDossierRefreshThread(t)) {
    const fin = await finalizeTaskDossierRefreshThread({
      threadId: t.threadId,
      transcriptPath,
      canceled: Boolean(t.canceledAt),
    });
    return {
      ok: Boolean(fin?.ok),
      synced: false,
      intercepted: true,
      purpose: THREAD_PURPOSE_TASK_DOSSIER_REFRESH,
      reason: 'task_dossier_refresh_intercepted',
      threadId: t.threadId,
      result: fin,
    };
  }
  const displayId = getThreadDisplayId(t);

  const coord =
    (t.workspaceKey && queryCoordinatorByScope(db, t.workspaceKey)) ||
    (t.coordinatorId && queryCoordinatorByConversationId(db, t.coordinatorId)?.coordinator) ||
    null;
  const targetCoordId = t.coordinatorId || coord?.conversationId || '';
  if (!targetCoordId || targetCoordId === t.conversationId) {
    return { ok: false, synced: false, reason: 'no_coordinator_bound' };
  }

  const syncCompEngine = getThreadEngineType(t);
  const isClaudeSync = syncCompEngine === 'claude';
  const isCodexSync = syncCompEngine === 'codex';
  const isExternalSync = isCodexSync || isClaudeSync;
  let completion = isClaudeSync
    ? getDefaultClaudeAdapter().extractCompletion(t)
    : isCodexSync
      ? getDefaultCodexAdapter().extractCompletion(t)
      : extractThreadCompletion(t.conversationId, transcriptPath, {
          canceledAt: t.canceledAt || '',
          bgTasksKilledAt: t.bgTasksKilledAt || '',
        });
  if (completion.waitingOnBackgroundTask && !force) {
    return {
      ok: false,
      synced: false,
      reason: 'waiting_on_background_task',
      pendingTaskIds: completion.pendingTaskIds || [],
    };
  }
  if (!isExternalSync && force && !completion.fullReport && completion.waitingOnBackgroundTask) {
    completion = extractLatestAssistantText(t.conversationId, transcriptPath);
  }

  if (!completion.fullReport && !t.lastSummary) {
    return { ok: false, synced: false, reason: 'no_completion_content' };
  }

  if (
    !force &&
    completion.stepIndex >= 0 &&
    t.lastSyncedStepIndex === completion.stepIndex
  ) {
    return { ok: true, synced: false, reason: 'already_synced', stepIndex: completion.stepIndex };
  }
  if (!force && isSuppressedByRebindBaseline(t, completion)) {
    return {
      ok: true,
      synced: false,
      reason: 'suppressed_by_rebind_baseline',
      stepIndex: completion.stepIndex,
    };
  }
  if (!force && isSuppressedByManualCancel(t, completion)) {
    return {
      ok: true,
      synced: false,
      reason: 'suppressed_by_manual_cancel',
      stepIndex: completion.stepIndex,
    };
  }

  const reportBody = completion.fullReport || t.lastSummary || '(无正文)';
  const bodyHash = createHash('sha1')
    .update(String(reportBody || '').trim())
    .digest('hex')
    .slice(0, 12);
  const now = new Date().toISOString();

  // Atomic SQLite `in_flight_locks` (`lock_kind = 'sync_claim'`) prevents concurrent Stop hook + background watcher double-sends
  let acquiredClaimKeys = [];
  const claimToken = randomUUID();
  if (!force) {
    if (completion.stepIndex >= 0) {
      const preLatest = queryThreadById(db, t.threadId, { includeTaskPrompt: false });
      if (preLatest?.lastSyncedStepIndex === completion.stepIndex) {
        return {
          ok: true,
          synced: false,
          reason: 'already_synced',
          stepIndex: completion.stepIndex,
        };
      }
    }
    const lockKeys = [];
    if (completion.stepIndex >= 0) {
      lockKeys.push(`${t.threadId}:step:${completion.stepIndex}`);
    }
    lockKeys.push(`${t.threadId}:hash:${bodyHash}`);

    const claimRes = claimCompletionSyncLocksInDb(db, {
      keys: lockKeys,
      threadId: t.threadId,
      stepIndex: completion.stepIndex,
      bodyHash,
      ownerPid: process.pid,
      claimToken,
      nowMs: Date.now(),
      ttlMs: CLAIM_STALE_MS,
      pidGraceMs: CLAIM_DEAD_PID_MIN_AGE_MS,
      isPidAliveFn: isProcessAlive,
    });
    if (claimRes.claimed) {
      acquiredClaimKeys = claimRes.keys;
    } else {
      return {
        ok: true,
        synced: false,
        reason: claimRes.reason === 'already_synced' ? 'already_synced' : 'already_claimed',
        stepIndex: completion.stepIndex,
      };
    }
  }

  const releaseClaimLocks = () => {
    if (acquiredClaimKeys.length === 0) return;
    try {
      releaseCompletionSyncLocksInDb(db, {
        keys: acquiredClaimKeys,
        claimToken,
        states: ['active'],
      });
    } catch {
      // Ignore cleanup errors
    }
  };

  if (t.worktreePath) {
    invalidateWorktreeGitCache(t.worktreePath);
  }
  const nextGit = t.worktreePath
    ? await inspectWorktreeGit(t.worktreePath, {
        baseRef: t.baseRef,
        defaultBranch: coord?.defaultBranch || '',
        repoRoot: t.repoRoot || coord?.repoRoot || '',
      })
    : t.git;

  const gitMeta = t.branch
    ? `Isolated branch \`${t.branch}\`` +
      (nextGit?.lastCommit ? ` | Latest commit: \`${nextGit.lastCommit}\`` : '') +
      (nextGit?.dirtyCount ? ` | Uncommitted files: ${nextGit.dirtyCount}` : '')
    : 'Read-only shared workspace inspection';

  // Live re-read of latest SQLite row right before delivery so mid-flight coordinator rebinds & task link changes take effect immediately
  const latestT =
    queryThreadById(db, t.threadId, { includeTaskPrompt: false }) ||
    queryThreadByConversationId(db, t.conversationId, { includeTaskPrompt: false }) ||
    t;
  if (!force && completion.stepIndex >= 0 && latestT.lastSyncedStepIndex === completion.stepIndex) {
    releaseClaimLocks();
    return { ok: true, synced: false, reason: 'already_synced', stepIndex: completion.stepIndex };
  }
  if (!force && isSuppressedByRebindBaseline(latestT, completion)) {
    releaseClaimLocks();
    return {
      ok: true,
      synced: false,
      reason: 'suppressed_by_rebind_baseline',
      stepIndex: completion.stepIndex,
    };
  }
  if (!force && isSuppressedByManualCancel(latestT, completion)) {
    releaseClaimLocks();
    return {
      ok: true,
      synced: false,
      reason: 'suppressed_by_manual_cancel',
      stepIndex: completion.stepIndex,
    };
  }
  const latestScopeCoord =
    (latestT.workspaceKey && queryCoordinatorByScope(db, latestT.workspaceKey)) ||
    (latestT.coordinatorId && queryCoordinatorByConversationId(db, latestT.coordinatorId)?.coordinator) ||
    null;
  const threadCoordRetired = Boolean(
    !latestT.archived &&
      latestScopeCoord?.conversationId &&
      latestT.coordinatorId &&
      latestT.coordinatorId !== latestScopeCoord.conversationId &&
      Array.isArray(latestScopeCoord.retiredCoordinatorIds) &&
      latestScopeCoord.retiredCoordinatorIds.includes(latestT.coordinatorId),
  );
  const liveTargetCoordId = String(
    threadCoordRetired
      ? latestScopeCoord.conversationId
      : latestT.coordinatorId || latestScopeCoord?.conversationId || targetCoordId || '',
  ).trim();
  if (!liveTargetCoordId || liveTargetCoordId === t.conversationId) {
    releaseClaimLocks();
    return { ok: false, synced: false, reason: 'no_coordinator_bound' };
  }

  const coordProjId = latestScopeCoord?.projectId || latestT.projectId || coord?.projectId || t.projectId || '';
  const effectiveTitle = latestT.title || t.title;
  const latestTaskId = String(latestT?.taskId || '').trim();
  const candidateTask = latestTaskId ? queryTasksByKeys(db, [latestTaskId])[latestTaskId] || null : null;
  const latestTask =
    candidateTask &&
    (!latestT.workspaceKey ||
      !candidateTask.workspaceKey ||
      isSameScopeKey(latestT.workspaceKey, candidateTask.workspaceKey))
      ? candidateTask
      : null;
  const latestTaskLocalId = latestTask ? getTaskDisplayId(latestTask) : '';
  const latestTaskTag = latestTaskLocalId ? ` [${latestTaskLocalId}]` : '';
  const cliDisplayLabel = isClaudeSync ? 'Claude Code' : 'Codex CLI';
  const cliModelSlug = isClaudeSync ? t.claude?.model : t.codex?.model;
  const threadLinkLine = isExternalSync
    ? `- **Thread ID**: \`${displayId}\` (\`${cliDisplayLabel}\`${cliModelSlug ? ` | Model: \`${cliModelSlug}\`` : ''})`
    : `- **Thread ID**: \`${displayId}\` ([View Full Thread](conversation://${t.conversationId}))`;
  const bannerInstruction = isExternalSync
    ? `1. Start with a blockquote banner: \`> **✅ [${displayId}]${latestTaskTag} ${effectiveTitle} — Completed** (${cliDisplayLabel})\` (localize "Completed" to match the user's conversation language).`
    : `1. Start with a blockquote banner: \`> **✅ [${displayId}]${latestTaskTag} ${effectiveTitle} — Completed** ([View Thread](conversation://${t.conversationId}))\` (localize "Completed" / "View Thread" to match the user's conversation language).`;

  const callbackMsg = [
    `[THREAD_COMPLETION_SYNC] Worker thread \`${displayId}\`${latestTaskLocalId ? ` (Task \`[${latestTaskLocalId}]\`)` : ''} has finished execution (automated plugin callback — do NOT call dispatch_thread to spawn a duplicate thread for this callback):`,
    '',
    threadLinkLine,
    ...(latestTask ? [`- **Parent Task**: \`[${latestTaskLocalId}]\` ${latestTask.title}`] : []),
    `- **Task Title**: ${effectiveTitle}`,
    `- **Mode / Branch**: ${gitMeta}`,
    '',
    '### Worker Thread Final Report',
    reportBody,
    '',
    '---',
    '### Coordinator Segmented Card Output Format (Required)',
    'To keep consecutive worker callbacks visually separated like distinct conversation segments, reply in the user\'s language using this exact card structure (if this conclusion duplicates an already-reported result, give only a one-line acknowledgment without exposing internal dedup metadata):',
    bannerInstruction,
    '2. Below the banner, list **only 3–5 concise takeaway bullets** (root cause / key findings or changes / any decision needed from the user; leave verbose logs and large tables inside the worker thread).',
    '3. End with a horizontal rule `---` so adjacent thread callbacks have a clean visual boundary (and call `update_project_memory` if reusable project-wide constraints emerged).',
  ].join('\n');

  const msgTitle = latestTaskLocalId
    ? `[${displayId} Completed] [${latestTaskLocalId}] ${effectiveTitle}`
    : `[${displayId} Completed] ${effectiveTitle}`;
  const deadlineMs = Date.now() + timeoutMs;

  try {
    try {
      await invokeAgentApiSend({
        conversationId: liveTargetCoordId,
        message: callbackMsg,
        title: msgTitle,
        projectId: coordProjId,
        timeoutMs: Math.max(1000, deadlineMs - Date.now()),
      });
    } catch (err) {
      const remainingMs = deadlineMs - Date.now();
      if (coordProjId && !err.isTimeout && err.code !== 'ENOENT' && remainingMs >= 1500) {
        await invokeAgentApiSend({
          conversationId: liveTargetCoordId,
          message: callbackMsg,
          title: msgTitle,
          projectId: '',
          timeoutMs: Math.max(1000, remainingMs),
        });
      } else {
        throw err;
      }
    }
  } catch (sendErr) {
    releaseClaimLocks();
    throw sendErr;
  }

  // Persist completion & sync deduplication markers atomically ONLY AFTER delivery actually succeeded
  // AND ONLY IF the target Coordinator was not retired while delivery was in flight (P1-1).
  const completedAt = new Date().toISOString();
  const completionToolSteps =
    !isExternalSync && !(Number(completion.toolStepCount) > 0) && t.conversationId
      ? Number(peekLiveActivity(t.conversationId, { runState: 'RUN_STATE_IDLE' })?.toolStepCount) || 0
      : Number(completion.toolStepCount) || 0;
  const persistOut = await runInWriteTransactionAsync(db, (txDb) => {
    const freshT =
      queryThreadById(txDb, t.threadId, { includeTaskPrompt: true }) ||
      queryThreadByConversationId(txDb, t.conversationId, { includeTaskPrompt: true });
    if (!freshT) {
      return { targetRetiredDuringSend: false, currentCoordId: liveTargetCoordId, persistedThread: null };
    }
    if (nextGit) freshT.git = nextGit;
    if (completion.cardSummary) freshT.lastSummary = completion.cardSummary;
    if (completionToolSteps > (Number(freshT.toolStepCount) || 0)) {
      freshT.toolStepCount = completionToolSteps;
    }
    freshT.runState = 'RUN_STATE_IDLE';
    freshT.hasPendingBgTask = false;
    freshT.activeTool = '';
    freshT.activeToolObj = null;
    freshT.lastCompletedAt = completedAt;
    freshT.updatedAt = completedAt;
    if (freshT.canceledAt && hasNewUserTurnAfterCancel(freshT, completion)) {
      clearManualCancelFieldsInRecord(
        freshT,
        completion?.latestUserStepAt || completedAt,
      );
    }

    const freshScopeCoord =
      (freshT.workspaceKey && queryCoordinatorByScope(txDb, freshT.workspaceKey)) || null;
    const targetRetiredDuringSend = Boolean(
      !freshT.archived &&
        ((freshT.coordinatorId && freshT.coordinatorId !== liveTargetCoordId) ||
          (freshScopeCoord?.conversationId &&
            freshScopeCoord.conversationId !== liveTargetCoordId &&
            Array.isArray(freshScopeCoord.retiredCoordinatorIds) &&
            freshScopeCoord.retiredCoordinatorIds.includes(liveTargetCoordId))),
    );
    const currentCoordId = String(
      freshT.coordinatorId || freshScopeCoord?.conversationId || liveTargetCoordId,
    ).trim();

    if (!targetRetiredDuringSend) {
      freshT.notifiedCoordinatorAt = completedAt;
      freshT.pushedToCoordinatorAt = completedAt;
      if (completion.stepIndex >= 0) {
        freshT.lastSyncedStepIndex = completion.stepIndex;
      }
    }
    const { bucket, waitingReason } = computeThreadBucket(freshT, {
      lastStepIndex: completion.stepIndex,
      hasPendingBgTask: false,
    });
    freshT.bucket = bucket;
    freshT.waitingReason = waitingReason;
    upsertThreadInDb(txDb, freshT, { nowIso: completedAt });

    if (targetRetiredDuringSend) {
      if (acquiredClaimKeys.length > 0) {
        releaseCompletionSyncLocksInDb(txDb, {
          keys: acquiredClaimKeys,
          claimToken,
          states: ['active'],
        });
      }
    } else if (acquiredClaimKeys.length > 0) {
      markCompletionSyncLocksSyncedInDb(txDb, {
        keys: acquiredClaimKeys,
        claimToken,
        threadId: t.threadId,
        stepIndex: completion.stepIndex,
        bodyHash,
        nowMs: Date.now(),
        ttlMs: CLAIM_STALE_MS,
      });
    }
    return { targetRetiredDuringSend, currentCoordId, persistedThread: freshT };
  });

  if (persistOut?.targetRetiredDuringSend) {
    return {
      ok: false,
      synced: false,
      reason: 'coordinator_rebound_during_delivery',
      threadId: t.threadId,
      localId: displayId,
      deliveredCoordinatorId: liveTargetCoordId,
      coordinatorId: persistOut.currentCoordId,
    };
  }

  const syncedThreadRaw = persistOut?.persistedThread || latestT;
  const syncedThread = syncedThreadRaw
    ? {
        ...syncedThreadRaw,
        localId: syncedThreadRaw.localId || getThreadDisplayId(syncedThreadRaw) || displayId,
      }
    : null;
  const syncedTaskId = String(syncedThread?.taskId || '').trim();
  if (
    syncedThread &&
    !isTaskDossierRefreshThread(latestT) &&
    !isTaskDossierRefreshThread(syncedThread) &&
    syncedTaskId
  ) {
    const syncedTaskCandidate = queryTasksByKeys(db, [syncedTaskId])[syncedTaskId] || null;
    const syncedTask =
      syncedTaskCandidate &&
      (!syncedThread.workspaceKey ||
        !syncedTaskCandidate.workspaceKey ||
        isSameScopeKey(syncedThread.workspaceKey, syncedTaskCandidate.workspaceKey))
        ? syncedTaskCandidate
        : null;
    if (syncedTask) {
      const compKeyPart =
        completion.stepIndex >= 0 ? `step:${completion.stepIndex}` : `hash:${bodyHash}`;
      const cliTurnState = isClaudeSync ? syncedThread.claude : isCodexSync ? syncedThread.codex : null;
      const cliTurnPart =
        isExternalSync && (cliTurnState?.exitedTurnSeq || cliTurnState?.turnSeq)
          ? `:turn:${cliTurnState?.exitedTurnSeq || cliTurnState?.turnSeq}`
          : '';
      await handleLifecycleDossierAutoSync({
        db,
        scopeKey: syncedTask.workspaceKey || syncedThread.workspaceKey || '',
        task: syncedTask,
        taskKey: syncedTask.taskKey,
        thread: syncedThread,
        eventKind: 'thread_completed',
        eventKey: `thread_completed:${syncedThread.threadId}:${compKeyPart}${cliTurnPart}`,
        summaryText: syncedThread.lastSummary || completion.cardSummary || '',
        worktreeRemoved: false,
        nowIso: completedAt,
      }).catch(() => {});
    }
  }

  return { ok: true, synced: true, threadId: t.threadId, localId: displayId, coordinatorId: liveTargetCoordId };
}

function computeThreadBucket(t, liveAct = {}) {
  if (t.archived) {
    return { bucket: 'archived', waitingReason: '' };
  }
  if (t.runState === 'RUN_STATE_RUNNING' || Boolean(liveAct.hasPendingBgTask)) {
    return { bucket: 'working', waitingReason: '' };
  }
  if ((Boolean(t.codex?.abnormalExit) || Boolean(t.claude?.abnormalExit)) && !t.canceledAt) {
    return { bucket: 'waiting', waitingReason: 'error' };
  }
  const hasUnreviewedPrompt =
    (Boolean(liveAct.needsUserAction) ||
      /^\[待确认/.test(t.lastSummary || '') ||
      /^\[待查/.test(t.lastSummary || '')) &&
    t.acknowledgedStepIndex !== liveAct.lastStepIndex;
  const hasUnreadNewRun =
    Boolean(t.lastCompletedAt) &&
    (!t.viewedAt || t.lastCompletedAt > t.viewedAt);
  const bucket = hasUnreviewedPrompt || hasUnreadNewRun ? 'waiting' : 'idle';
  const waitingReason = hasUnreviewedPrompt ? 'confirm' : hasUnreadNewRun ? 'review' : '';
  return { bucket, waitingReason };
}

function applyMarkThreadReadOnRecord(t, liveAct) {
  const now = new Date().toISOString();
  const effectiveViewedAt = t.lastCompletedAt && t.lastCompletedAt > now ? t.lastCompletedAt : now;
  let changed = false;
  if (t.viewedAt !== effectiveViewedAt) {
    t.viewedAt = effectiveViewedAt;
    changed = true;
  }
  if (t.acknowledgedStepIndex !== liveAct.lastStepIndex) {
    t.acknowledgedStepIndex = liveAct.lastStepIndex;
    changed = true;
  }
  const { bucket, waitingReason } = computeThreadBucket(t, liveAct);
  t.bucket = bucket;
  t.waitingReason = waitingReason;
  return changed;
}

export async function markThreadRead({
  threadId,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  requireScope = false,
}) {
  if (!threadId) {
    throw new Error('`threadId` is required.');
  }

  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  const { thread: t } = await resolveScopedThreadTarget({
    threadId,
    workspacePath: workspacePath || workspace,
    workspaceKey,
    coordinatorId,
    conversationId,
    projectId,
    requireScope: Boolean(requireScope),
    reg: dbCtx,
  });

  const initialRunState = t.runState || '';
  const initialUpdatedAt = t.updatedAt || '';
  const initialCanceledAt = t.canceledAt || '';
  let liveRunStateUpdated = false;
  let dirty = false;
  if (t.runState === 'RUN_STATE_RUNNING') {
    try {
      const live = await getConversation(t.conversationId);
      const conv = live?.conversation || live;
      if (t.canceledAt) {
        const preAct = peekLiveActivity(t.conversationId, {
          runState: conv?.state?.runState || t.runState,
          canceledAt: t.canceledAt,
          bgTasksKilledAt: t.bgTasksKilledAt || '',
        });
        const clearViaLiveRunning = Boolean(
          conv?.state?.runState === 'RUN_STATE_RUNNING' &&
            shouldClearManualCancelOnLiveRunning(t, conv, preAct),
        );
        const clearViaNewUserTurn = Boolean(
          hasNewUserTurnAfterCancel(t, preAct) || hasPendingUserAfterCancel(t),
        );
        if (clearViaLiveRunning || clearViaNewUserTurn) {
          clearManualCancelFieldsInRecord(
            t,
            preAct?.latestUserStepAt || conv?.state?.updateTime || new Date().toISOString(),
          );
          dirty = true;
        }
      }
      const suppressStaleRunningAfterCancel = Boolean(
        t.canceledAt && conv?.state?.runState === 'RUN_STATE_RUNNING',
      );
      if (
        conv?.state?.runState &&
        conv.state.runState !== t.runState &&
        !suppressStaleRunningAfterCancel
      ) {
        t.runState = conv.state.runState;
        liveRunStateUpdated = true;
        if (conv.state.runState === 'RUN_STATE_IDLE' && !t.lastCompletedAt && !t.canceledAt) {
          t.lastCompletedAt = new Date().toISOString();
        }
        dirty = true;
      }
    } catch {
      // Ignore transient LS errors
    }
  }

  const liveAct = peekLiveActivity(t.conversationId, {
    runState: t.runState,
    canceledAt: t.canceledAt || '',
    bgTasksKilledAt: t.bgTasksKilledAt || '',
  });
  if (
    !t.archived &&
    t.canceledAt &&
    (hasNewUserTurnAfterCancel(t, liveAct) || hasPendingUserAfterCancel(t))
  ) {
    clearManualCancelFieldsInRecord(t, liveAct?.latestUserStepAt || new Date().toISOString());
    dirty = true;
  }
  const isActivelyWorking =
    !t.archived && (t.runState === 'RUN_STATE_RUNNING' || Boolean(liveAct.hasPendingBgTask));
  if (Boolean(t.hasPendingBgTask) !== Boolean(liveAct.hasPendingBgTask)) {
    t.hasPendingBgTask = Boolean(liveAct.hasPendingBgTask);
    dirty = true;
  }
  if (!isActivelyWorking && (t.activeTool || t.activeToolObj)) {
    t.activeTool = '';
    t.activeToolObj = null;
    dirty = true;
  }
  if (!isActivelyWorking) {
    if (applyMarkThreadReadOnRecord(t, liveAct)) {
      dirty = true;
    }
  } else {
    const { bucket, waitingReason } = computeThreadBucket(t, liveAct);
    t.bucket = bucket;
    t.waitingReason = waitingReason;
  }

  let finalThread = t;
  if (dirty) {
    finalThread =
      (await runInWriteTransactionAsync(db, (txDb) =>
        updateThreadFieldsOptimistic(
          txDb,
          t.threadId,
          (freshT) => {
            const freshCanceledAt = String(freshT.canceledAt || '');
            const concurrentlyCanceled = Boolean(
              freshCanceledAt &&
                freshCanceledAt !== String(initialCanceledAt || '') &&
                (!t.canceledAt || freshCanceledAt > String(t.canceledAt || '')),
            );
            const concurrentlyRestarted = Boolean(
              freshT.runState === 'RUN_STATE_RUNNING' &&
                (initialRunState !== 'RUN_STATE_RUNNING' ||
                  (freshT.updatedAt && initialUpdatedAt && freshT.updatedAt > initialUpdatedAt)),
            );
            const concurrentlyRestartedFromCancel = Boolean(
              initialCanceledAt && !freshCanceledAt && freshT.runState === 'RUN_STATE_RUNNING',
            );
            if (
              t.cancelClearedAt &&
              (!freshT.cancelClearedAt || t.cancelClearedAt > freshT.cancelClearedAt)
            ) {
              freshT.cancelClearedAt = t.cancelClearedAt;
            }
            if (
              t.bgTasksKilledAt &&
              (!freshT.bgTasksKilledAt || t.bgTasksKilledAt > freshT.bgTasksKilledAt)
            ) {
              freshT.bgTasksKilledAt = t.bgTasksKilledAt;
            }
            if (initialCanceledAt && !t.canceledAt && freshCanceledAt === initialCanceledAt) {
              clearManualCancelFieldsInRecord(freshT, t.cancelClearedAt || new Date().toISOString());
            }
            if (
              liveRunStateUpdated &&
              !concurrentlyRestarted &&
              !concurrentlyRestartedFromCancel &&
              !concurrentlyCanceled &&
              !freshT.pendingModelSwitch &&
              freshT.runState === initialRunState
            ) {
              freshT.runState = t.runState;
            }
            if (t.updatedAt && (!freshT.updatedAt || t.updatedAt > freshT.updatedAt)) {
              freshT.updatedAt = t.updatedAt;
            }
            if (t.lastCompletedAt && (!freshT.lastCompletedAt || t.lastCompletedAt > freshT.lastCompletedAt)) {
              freshT.lastCompletedAt = t.lastCompletedAt;
            }
            if (!concurrentlyRestarted && !concurrentlyRestartedFromCancel && !concurrentlyCanceled) {
              freshT.hasPendingBgTask = t.hasPendingBgTask;
              if (!isActivelyWorking) {
                freshT.activeTool = '';
                freshT.activeToolObj = null;
              }
            }
            if (!isActivelyWorking && !concurrentlyCanceled) {
              if (t.viewedAt && (!freshT.viewedAt || t.viewedAt > freshT.viewedAt)) {
                freshT.viewedAt = t.viewedAt;
              }
              if (
                Number.isInteger(t.acknowledgedStepIndex) &&
                (!Number.isInteger(freshT.acknowledgedStepIndex) ||
                  t.acknowledgedStepIndex > freshT.acknowledgedStepIndex)
              ) {
                freshT.acknowledgedStepIndex = t.acknowledgedStepIndex;
              }
            }
            const nextState = computeThreadBucket(
              freshT,
              concurrentlyCanceled ? { hasPendingBgTask: false, lastStepIndex: -1 } : liveAct,
            );
            freshT.bucket = nextState.bucket;
            freshT.waitingReason = nextState.waitingReason;
            return { ...freshT };
          },
          { nowIso: new Date().toISOString() },
        ),
      ))?.thread || t;
  }

  const decCtx = finalThread.workspaceKey
    ? loadScopeContextFromDb(finalThread.workspaceKey, {
        db,
        includeActiveThreads: false,
        includeTasks: true,
        includeArchivedTasks: true,
      })
    : dbCtx;
  const decoratedThread = decorateThreadRecord(finalThread, decCtx);
  return {
    ok: true,
    locale: resolveAppLocale(),
    threadId: decoratedThread.threadId,
    bucket: decoratedThread.bucket,
    waitingReason: decoratedThread.waitingReason,
    viewedAt: decoratedThread.viewedAt || '',
    thread: decoratedThread,
  };
}

export async function getThreadMessages({
  threadId,
  clientStamp = '',
  markRead = false,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  requireScope = false,
  lsSoftTimeoutMs = 0,
}) {
  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  const { thread: t } = await resolveScopedThreadTarget({
    threadId,
    workspacePath: workspacePath || workspace,
    workspaceKey,
    coordinatorId,
    conversationId,
    projectId,
    requireScope: Boolean(requireScope),
    reg: dbCtx,
  });

  const initialPendingAt = t.pendingModelSwitch?.requestedAt || '';
  const initialPendingIds = new Set((t.pendingUserMessages || []).map((p) => p.id));
  const initialRunState = t.runState || '';
  const initialUpdatedAt = t.updatedAt || '';
  const initialCanceledAt = t.canceledAt || '';
  let dirty = false;
  let liveRunStateUpdated = false;
  let convUpdatedAt = t.updatedAt || '';
  const msgEngine = getThreadEngineType(t);
  const isClaudeMsg = msgEngine === 'claude';
  const isCodexMsg = msgEngine === 'codex';
  const isExternalMsg = isCodexMsg || isClaudeMsg;
  const cliAdapter = isClaudeMsg
    ? getDefaultClaudeAdapter()
    : isCodexMsg
      ? getDefaultCodexAdapter()
      : null;
  let cliLiveAct = null;

  if (isExternalMsg && cliAdapter) {
    if (t.archived) {
      if (t.runState === 'RUN_STATE_RUNNING') {
        t.runState = 'RUN_STATE_IDLE';
        liveRunStateUpdated = true;
        if (!t.lastCompletedAt) {
          t.lastCompletedAt = t.updatedAt || new Date().toISOString();
        }
        dirty = true;
      }
      const cliUsage = cliAdapter.extractUsage(t);
      if (cliUsage && !isSameUsage(cliUsage, t.usage || null)) {
        t.usage = cliUsage;
        dirty = true;
      }
      if (!t.duration) {
        const healedDur = freezeDurationSnapshot(
          computeThreadDuration({ ...t, archived: false }, { isRunning: false }),
        );
        if (healedDur) {
          t.duration = healedDur;
          dirty = true;
        }
      } else if (t.duration.activeRunStartedAt) {
        t.duration = freezeDurationSnapshot(t.duration);
        dirty = true;
      }
    } else {
      const cliSync = cliAdapter.syncStatus(t);
      cliLiveAct = cliSync.liveAct;
      if (cliSync.dirty) dirty = true;
      if (t.runState !== initialRunState) {
        liveRunStateUpdated = true;
      }
      if (
        t.canceledAt &&
        (hasNewUserTurnAfterCancel(t, cliSync.liveAct) || hasPendingUserAfterCancel(t))
      ) {
        const resumedAt = cliSync.liveAct?.latestUserStepAt || new Date().toISOString();
        clearManualCancelFieldsInRecord(t, resumedAt);
        if (t.runState === 'RUN_STATE_IDLE' && (!t.lastCompletedAt || resumedAt > t.lastCompletedAt)) {
          t.lastCompletedAt = resumedAt;
        }
        dirty = true;
      }
    }
  } else if (t.archived) {
    // Zero-LS-RPC fast path for archived threads: serve directly from local transcript + persisted metadata,
    // while healing legacy/incomplete archived snapshots (missing usage, summary, or stale RUN_STATE_RUNNING).
    if (t.runState === 'RUN_STATE_RUNNING') {
      t.runState = 'RUN_STATE_IDLE';
      liveRunStateUpdated = true;
      if (!t.lastCompletedAt) {
        t.lastCompletedAt = t.updatedAt || new Date().toISOString();
      }
      dirty = true;
    }
    if (!t.modelDisplayName || String(t.modelDisplayName).includes('\u00b7') || !t.usage) {
      const modelChanged = await resolveThreadModelInfo(t, {
        forceLsCheck: false,
        convUpdatedAt,
        convRunState: t.runState || 'RUN_STATE_IDLE',
      });
      if (modelChanged) dirty = true;
    }
    if (!t.duration) {
      const healedDur = freezeDurationSnapshot(
        extractTranscriptDuration(t.conversationId, {
          fallbackCreatedAt: t.createdAt || '',
          fallbackCompletedAt: t.lastCompletedAt || t.updatedAt || '',
          isRunning: false,
        }),
      );
      if (healedDur) {
        t.duration = healedDur;
        dirty = true;
      }
    }
  } else {
    // Active threads: race GetConversation & resolveThreadModelInfo in parallel under a tight soft timeout
    // so slow/busy LS never stalls first-paint rendering (falls back seamlessly to persisted/cached values).
    const isFirstPaint = !String(clientStamp || '').trim();
    const explicitSoftMs = Number(lsSoftTimeoutMs);
    const effectiveLsTimeoutMs =
      Number.isFinite(explicitSoftMs) && explicitSoftMs > 0
        ? Math.max(50, explicitSoftMs)
        : isFirstPaint
          ? 350
          : 1200;

    const modelSnapshot = {
      ...t,
      ...(t.pendingModelSwitch ? { pendingModelSwitch: { ...t.pendingModelSwitch } } : {}),
    };
    const [liveRes, modelRes] = await Promise.all([
      withSoftTimeout(
        getConversation(t.conversationId, effectiveLsTimeoutMs),
        effectiveLsTimeoutMs,
        null,
      ),
      withSoftTimeout(
        resolveThreadModelInfo(modelSnapshot, {
          forceLsCheck: true,
          bypassDebounce: isFirstPaint,
          convUpdatedAt,
          convRunState: t.runState || '',
          lsTimeoutMs: effectiveLsTimeoutMs,
        }).then((changed) => ({ changed, snapshot: modelSnapshot })),
        effectiveLsTimeoutMs,
        null,
      ),
    ]);

    let clearedCancelByNewTurn = false;
    if (liveRes) {
      const conv = liveRes?.conversation || liveRes;
      if (conv?.state?.updateTime) {
        convUpdatedAt = conv.state.updateTime;
        t.updatedAt = convUpdatedAt;
      }
      if (t.canceledAt) {
        const preAct = peekLiveActivity(t.conversationId, {
          runState: conv?.state?.runState || t.runState,
          canceledAt: t.canceledAt,
          bgTasksKilledAt: t.bgTasksKilledAt || '',
        });
        const clearViaLiveRunning = Boolean(
          conv?.state?.runState === 'RUN_STATE_RUNNING' &&
            shouldClearManualCancelOnLiveRunning(t, conv, preAct),
        );
        const clearViaNewUserTurn = Boolean(
          hasNewUserTurnAfterCancel(t, preAct) || hasPendingUserAfterCancel(t),
        );
        if (clearViaLiveRunning || clearViaNewUserTurn) {
          clearManualCancelFieldsInRecord(
            t,
            preAct?.latestUserStepAt || conv?.state?.updateTime || new Date().toISOString(),
          );
          clearedCancelByNewTurn = clearViaNewUserTurn;
          dirty = true;
        }
      }
      const suppressStaleRunningAfterCancel = Boolean(
        t.canceledAt && conv?.state?.runState === 'RUN_STATE_RUNNING',
      );
      if (
        conv?.state?.runState &&
        conv.state.runState !== t.runState &&
        !suppressStaleRunningAfterCancel
      ) {
        t.runState = conv.state.runState;
        liveRunStateUpdated = true;
        if (conv.state.runState === 'RUN_STATE_IDLE' && !t.lastCompletedAt && !t.canceledAt) {
          t.lastCompletedAt = new Date().toISOString();
        }
        dirty = true;
      }
      if (clearedCancelByNewTurn && t.runState === 'RUN_STATE_IDLE') {
        const resumedCompletedAt = conv?.state?.updateTime || new Date().toISOString();
        if (!t.lastCompletedAt || resumedCompletedAt > t.lastCompletedAt) {
          t.lastCompletedAt = resumedCompletedAt;
          dirty = true;
        }
      }
    }

    if (modelRes && modelRes.snapshot) {
      const snap = modelRes.snapshot;
      if (t.pendingModelSwitch && !snap.pendingModelSwitch) {
        delete t.pendingModelSwitch;
        dirty = true;
      }
      if (applyModelIdentityFields(t, snap)) {
        dirty = true;
      }
      if (snap.usage && !isSameUsage(snap.usage, t.usage || null)) {
        t.usage = snap.usage;
        dirty = true;
      }
      if (modelRes.changed) dirty = true;
    }
  }

  const parsed =
    isExternalMsg && cliAdapter
      ? cliAdapter.getMessages(t, { pendingUserMessages: t.pendingUserMessages || [] })
      : parseThreadTranscript(t.conversationId, t.pendingUserMessages || [], {
          bgTasksKilledAt: t.bgTasksKilledAt || '',
        });
  let pendingMsgsUpdated = false;
  if (Array.isArray(t.pendingUserMessages) && t.pendingUserMessages.length > 0) {
    const stillPending = parsed.items
      .filter((it) => it.pending)
      .map((it) => {
        const q = normalizeMessageQuotes(it.quotes);
        const segs = normalizeMessageSegments(it.segments);
        const hasSegQuotes = q.length > 0 || segs.some((s) => s.type === 'quote');
        const atts = normalizeThreadAttachmentMetadata(it.attachments);
        return {
          id: it.id,
          text: it.text,
          createdAt: it.createdAt,
          ...(q.length > 0 ? { quotes: q } : {}),
          ...(hasSegQuotes && segs.length > 0 ? { segments: segs } : {}),
          ...(atts.length > 0 ? { attachments: atts } : {}),
        };
      });
    if (stillPending.length !== t.pendingUserMessages.length) {
      t.pendingUserMessages = stillPending;
      pendingMsgsUpdated = true;
      dirty = true;
    }
  }

  const liveAct =
    isExternalMsg && cliAdapter
      ? cliLiveAct || cliAdapter.peekActivity(t, { runState: t.runState })
      : peekLiveActivity(t.conversationId, {
          runState: t.runState,
          canceledAt: t.canceledAt || '',
          bgTasksKilledAt: t.bgTasksKilledAt || '',
        });
  if (
    !t.archived &&
    t.canceledAt &&
    (hasNewUserTurnAfterCancel(t, liveAct) || hasPendingUserAfterCancel(t))
  ) {
    const resumedAt = liveAct?.latestUserStepAt || new Date().toISOString();
    clearManualCancelFieldsInRecord(t, resumedAt);
    if (t.runState === 'RUN_STATE_IDLE' && (!t.lastCompletedAt || resumedAt > t.lastCompletedAt)) {
      t.lastCompletedAt = resumedAt;
    }
    dirty = true;
  }
  const isActivelyWorking =
    !t.archived && (t.runState === 'RUN_STATE_RUNNING' || Boolean(liveAct.hasPendingBgTask));
  const effectiveHasPendingBgTask = t.archived ? false : Boolean(liveAct.hasPendingBgTask);
  if (!t.archived) {
    const nextDuration = computeThreadDuration(t, { isRunning: isActivelyWorking });
    if (nextDuration) {
      if (!isSameDurationForPersist(t.duration || null, nextDuration)) {
        dirty = true;
      }
      t.duration = nextDuration;
    }
  }
  if (Boolean(t.hasPendingBgTask) !== effectiveHasPendingBgTask) {
    t.hasPendingBgTask = effectiveHasPendingBgTask;
    dirty = true;
  }
  if (!isActivelyWorking && (t.activeTool || t.activeToolObj)) {
    t.activeTool = '';
    t.activeToolObj = null;
    dirty = true;
  }
  if (t.archived) {
    if (liveAct.lastSummary && !t.lastSummary) {
      t.lastSummary = liveAct.lastSummary;
      dirty = true;
    }
    if (liveAct.toolStepCount > 0 && !(Number(t.toolStepCount) > 0)) {
      t.toolStepCount = liveAct.toolStepCount;
      dirty = true;
    }
    if (t.bucket !== 'archived' || t.waitingReason) {
      t.bucket = 'archived';
      t.waitingReason = '';
      dirty = true;
    }
  }
  if (markRead && !isActivelyWorking) {
    if (applyMarkThreadReadOnRecord(t, liveAct)) {
      dirty = true;
    }
  } else {
    const { bucket, waitingReason } = computeThreadBucket(t, liveAct);
    t.bucket = bucket;
    t.waitingReason = waitingReason;
  }

  let persistedT = t;
  if (dirty) {
    persistedT =
      (await runInWriteTransactionAsync(db, (txDb) =>
        updateThreadFieldsOptimistic(
          txDb,
          t.threadId,
          (freshT) => {
            const freshPendingAt = freshT.pendingModelSwitch?.requestedAt || '';
            const hasConcurrentNewSwitch = Boolean(freshPendingAt && freshPendingAt !== initialPendingAt);
            const freshCanceledAt = String(freshT.canceledAt || '');
            const concurrentlyCanceled = Boolean(
              freshCanceledAt &&
                freshCanceledAt !== String(initialCanceledAt || '') &&
                (!t.canceledAt || freshCanceledAt > String(t.canceledAt || '')),
            );
            const concurrentlyRestarted = Boolean(
              !freshT.archived &&
                freshT.runState === 'RUN_STATE_RUNNING' &&
                (initialRunState !== 'RUN_STATE_RUNNING' ||
                  (freshT.updatedAt && initialUpdatedAt && freshT.updatedAt > initialUpdatedAt)),
            );
            const concurrentlyRestartedFromCancel = Boolean(
              initialCanceledAt && !freshCanceledAt && freshT.runState === 'RUN_STATE_RUNNING',
            );
            if (initialPendingAt && !t.pendingModelSwitch && freshPendingAt === initialPendingAt) {
              delete freshT.pendingModelSwitch;
            }
            if (
              t.cancelClearedAt &&
              (!freshT.cancelClearedAt || t.cancelClearedAt > freshT.cancelClearedAt)
            ) {
              freshT.cancelClearedAt = t.cancelClearedAt;
            }
            if (
              t.bgTasksKilledAt &&
              (!freshT.bgTasksKilledAt || t.bgTasksKilledAt > freshT.bgTasksKilledAt)
            ) {
              freshT.bgTasksKilledAt = t.bgTasksKilledAt;
            }
            if (initialCanceledAt && !t.canceledAt && freshCanceledAt === initialCanceledAt) {
              clearManualCancelFieldsInRecord(freshT, t.cancelClearedAt || new Date().toISOString());
            }
            if (!hasConcurrentNewSwitch && !concurrentlyCanceled) {
              if (
                liveRunStateUpdated &&
                !concurrentlyRestarted &&
                !concurrentlyRestartedFromCancel &&
                freshT.runState === initialRunState
              ) {
                freshT.runState = t.runState;
              }
              applyModelIdentityFields(freshT, t);
            }
            if (t.usage) freshT.usage = t.usage;
            if (!freshT.archived) {
              if (
                t.duration &&
                !hasConcurrentNewSwitch &&
                !concurrentlyCanceled &&
                !concurrentlyRestarted &&
                !concurrentlyRestartedFromCancel
              ) {
                freshT.duration = t.duration;
              }
            } else {
              if (!freshT.duration && t.duration) {
                freshT.duration = freezeDurationSnapshot(t.duration);
              } else if (freshT.duration?.activeRunStartedAt) {
                freshT.duration = freezeDurationSnapshot(freshT.duration);
              }
            }
            if (isExternalMsg) {
              mergeExternalEngineTurnState(freshT, t, msgEngine, {
                liveAct,
                includeLiveFields: true,
                preserveBlockers: Boolean(
                  concurrentlyRestarted || concurrentlyRestartedFromCancel || concurrentlyCanceled,
                ),
              });
            }
            if (freshT.archived) {
              if (freshT.runState === 'RUN_STATE_RUNNING') {
                freshT.runState = 'RUN_STATE_IDLE';
              }
              if (t.lastSummary && !freshT.lastSummary) {
                freshT.lastSummary = t.lastSummary;
              }
              if (Number(t.toolStepCount) > 0 && !(Number(freshT.toolStepCount) > 0)) {
                freshT.toolStepCount = t.toolStepCount;
              }
            }
            if (t.updatedAt && (!freshT.updatedAt || t.updatedAt > freshT.updatedAt)) {
              freshT.updatedAt = t.updatedAt;
            }
            if (t.lastCompletedAt && (!freshT.lastCompletedAt || t.lastCompletedAt > freshT.lastCompletedAt)) {
              freshT.lastCompletedAt = t.lastCompletedAt;
            }
            if (pendingMsgsUpdated) {
              const currentPending = Array.isArray(freshT.pendingUserMessages)
                ? freshT.pendingUserMessages
                : [];
              const stillIds = new Set((t.pendingUserMessages || []).map((p) => p.id));
              const newestRemovedAt = t.updatedAt || '';
              freshT.pendingUserMessages = currentPending.filter(
                (p) =>
                  stillIds.has(p.id) ||
                  !initialPendingIds.has(p.id) ||
                  (p.createdAt && newestRemovedAt && p.createdAt > newestRemovedAt),
              );
            }
            if (!concurrentlyRestarted && !concurrentlyRestartedFromCancel && !concurrentlyCanceled) {
              freshT.hasPendingBgTask = freshT.archived ? false : t.hasPendingBgTask;
              if (!isActivelyWorking) {
                freshT.activeTool = '';
                freshT.activeToolObj = null;
              }
            }
            if (!isActivelyWorking && !concurrentlyCanceled && markRead) {
              if (t.viewedAt && (!freshT.viewedAt || t.viewedAt > freshT.viewedAt)) {
                freshT.viewedAt = t.viewedAt;
              }
              if (
                Number.isInteger(t.acknowledgedStepIndex) &&
                (!Number.isInteger(freshT.acknowledgedStepIndex) ||
                  t.acknowledgedStepIndex > freshT.acknowledgedStepIndex)
              ) {
                freshT.acknowledgedStepIndex = t.acknowledgedStepIndex;
              }
            }
            const nextState = computeThreadBucket(
              freshT,
              concurrentlyCanceled ? { hasPendingBgTask: false, lastStepIndex: -1 } : liveAct,
            );
            freshT.bucket = nextState.bucket;
            freshT.waitingReason = nextState.waitingReason;
            return { ...freshT };
          },
          { nowIso: new Date().toISOString() },
        ),
      ))?.thread || t;
  }

  const locale = resolveAppLocale();
  const decCtx = persistedT.workspaceKey
    ? loadScopeContextFromDb(persistedT.workspaceKey, {
        db,
        includeActiveThreads: false,
        includeTasks: true,
        includeArchivedTasks: true,
      })
    : dbCtx;
  const decoratedThread = decorateThreadRecord(persistedT, decCtx);
  const modelStamp = decoratedThread.modelDisplayName || decoratedThread.resolvedModel || decoratedThread.model || '';
  const canceledDuringCall = Boolean(
    decoratedThread.canceledAt &&
      decoratedThread.canceledAt !== initialCanceledAt &&
      decoratedThread.runState !== 'RUN_STATE_RUNNING',
  );
  const viewHasPendingBgTask =
    !decoratedThread.archived && !canceledDuringCall && Boolean(liveAct.hasPendingBgTask);
  const viewActivelyWorking =
    !decoratedThread.archived &&
    (decoratedThread.runState === 'RUN_STATE_RUNNING' || viewHasPendingBgTask);
  const fullStamp = `${parsed.stamp}|rs:${decoratedThread.runState}|bg:${viewHasPendingBgTask ? 1 : 0}|b:${decoratedThread.bucket}|m:${modelStamp}|loc:${locale}`;
  const hasUnflushedPendingUser = Boolean(
    viewActivelyWorking && Array.isArray(t.pendingUserMessages) && t.pendingUserMessages.length > 0,
  );
  const threadView = {
    ...decoratedThread,
    hasPendingBgTask: viewHasPendingBgTask,
    activeTool: hasUnflushedPendingUser
      ? ''
      : viewActivelyWorking
        ? liveAct.activeTool || parsed.activeActivity || ''
        : '',
    activeToolObj: hasUnflushedPendingUser
      ? null
      : viewActivelyWorking
        ? liveAct.activeToolObj || null
        : null,
    stepsProgress: hasUnflushedPendingUser ? null : liveAct.stepsProgress || null,
    stepsList: hasUnflushedPendingUser ? null : liveAct.stepsList || null,
    toolStepCount: hasUnflushedPendingUser ? 0 : liveAct.toolStepCount || 0,
  };

  if (clientStamp && clientStamp === fullStamp) {
    return {
      ok: true,
      unchanged: true,
      locale,
      stamp: fullStamp,
      thread: threadView,
    };
  }

  return {
    ok: true,
    unchanged: false,
    locale,
    stamp: fullStamp,
    thread: threadView,
    items: parsed.items,
  };
}

const UNSAFE_CONTEXT_DETAIL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function toNonNegContextInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function round1Context(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

function buildContextDetailError(statusCode, errorCode, error) {
  return {
    ok: false,
    statusCode,
    errorCode,
    error,
    locale: resolveAppLocale(),
  };
}

function buildContextDetailFromUsage({
  engine,
  modelName = '',
  usage = null,
  basis = '',
  truncationReason = '',
  updatedAt = '',
} = {}) {
  const u = usage && typeof usage === 'object' ? usage : null;
  const usedTokens = toNonNegContextInt(u?.contextTokens);
  const estimatedTokensUsed = toNonNegContextInt(u?.estimatedTokensUsed);
  const maxTokens = toNonNegContextInt(u?.compactLimit);
  const percent =
    maxTokens > 0 ? Math.min(100, Math.max(0, round1Context((usedTokens / maxTokens) * 100))) : null;
  const remainingTokens = maxTokens > 0 ? Math.max(0, maxTokens - usedTokens) : 0;
  const remainingPercent = percent !== null ? Math.max(0, round1Context(100 - percent)) : null;
  const compactCount = toNonNegContextInt(u?.compactCount);

  const hasTurnCache = u?.lastCacheReadTokens !== undefined && u?.lastCacheReadTokens !== null;
  const hasTurnInput = u?.lastInputTokens !== undefined && u?.lastInputTokens !== null;
  const turnCache = hasTurnCache ? toNonNegContextInt(u.lastCacheReadTokens) : 0;
  const turnNew = hasTurnInput ? toNonNegContextInt(u.lastInputTokens) : 0;
  const turnInTotal = turnCache + turnNew;
  const cacheReadPercent =
    turnInTotal > 0 ? round1Context((turnCache / turnInTotal) * 100) : null;
  const newInputPercent =
    cacheReadPercent !== null ? Math.max(0, round1Context(100 - cacheReadPercent)) : null;

  const lastOutputTokens = toNonNegContextInt(u?.lastOutputTokens);
  const thinkingOutputTokens = toNonNegContextInt(
    u?.thinkingOutputTokens ?? u?.lastReasoningOutputTokens,
  );
  const responseOutputTokens =
    u?.responseOutputTokens !== undefined && u?.responseOutputTokens !== null
      ? toNonNegContextInt(u.responseOutputTokens)
      : engine !== 'antigravity' && lastOutputTokens > 0
        ? Math.max(0, lastOutputTokens - thinkingOutputTokens)
        : 0;

  const totalInputTokens = toNonNegContextInt(u?.totalInputTokens ?? u?.inputTokens);
  const totalCacheReadTokens = toNonNegContextInt(u?.totalCacheReadTokens ?? u?.cacheReadTokens);
  const totalOutputTokens = toNonNegContextInt(u?.totalOutputTokens ?? u?.outputTokens);
  const totalTokens = toNonNegContextInt(u?.totalTokens);
  const reasoningOutputTokens = toNonNegContextInt(
    u?.reasoningOutputTokens ?? u?.totalThinkingOutputTokens,
  );

  const speedSampleCount = toNonNegContextInt(u?.speedSampleCount);
  const speedSupported = engine === 'antigravity' && speedSampleCount > 0;

  let resolvedBasis = String(basis || u?.usageBasis || '').trim();
  if (!resolvedBasis) {
    if (engine === 'antigravity') {
      if (turnInTotal > 0) resolvedBasis = 'reported';
      else if (u?.source === 'transcript' && usedTokens > 0) resolvedBasis = 'transcript';
      else if (estimatedTokensUsed > 0) resolvedBasis = 'estimated';
      else if (usedTokens > 0) resolvedBasis = 'reported';
      else resolvedBasis = 'none';
    } else if (usedTokens > 0) {
      resolvedBasis = hasTurnCache || hasTurnInput ? 'last_turn' : 'turn_cumulative';
    } else {
      resolvedBasis = 'none';
    }
  }

  return {
    ok: true,
    engine,
    modelName: sanitizeModelDisplayText(modelName || ''),
    context: {
      usedTokens,
      estimatedTokensUsed,
      maxTokens,
      percent,
      remainingTokens,
      remainingPercent,
      compactCount,
      truncationReason: sanitizeModelDisplayText(truncationReason || ''),
      basis: resolvedBasis,
    },
    turnSplit: {
      cacheReadTokens: turnCache,
      cacheReadPercent,
      newInputTokens: turnNew,
      newInputPercent,
      outputTokens: lastOutputTokens,
      thinkingOutputTokens,
      responseOutputTokens,
    },
    totals: {
      totalTokens,
      inputTokens: totalInputTokens,
      cacheReadTokens: totalCacheReadTokens,
      outputTokens: totalOutputTokens,
      reasoningOutputTokens,
      ...(toNonNegContextInt(u?.cacheWriteTokens) > 0
        ? { cacheWriteTokens: toNonNegContextInt(u.cacheWriteTokens) }
        : {}),
      ...(Number(u?.costUsd) > 0 ? { costUsd: Number(u.costUsd) } : {}),
    },
    speed: {
      supported: speedSupported,
      latestTokPerSec: speedSupported ? Number(u?.latestTokPerSec) || 0 : 0,
      avgTokPerSec: speedSupported ? Number(u?.avgTokPerSec) || 0 : 0,
      windowTokPerSec: speedSupported ? Number(u?.windowTokPerSec) || 0 : 0,
      latestTtftMs: speedSupported ? toNonNegContextInt(u?.latestTtftMs) : 0,
      latestStreamingMs: speedSupported ? toNonNegContextInt(u?.latestStreamingMs) : 0,
      sampleCount: speedSupported ? speedSampleCount : 0,
    },
    breakdown: {
      supported: false,
      totalTokens: 0,
      groups: [],
    },
    updatedAt: updatedAt || new Date().toISOString(),
  };
}

function extractManagedCodexTurnDetails(threadOrId) {
  const { events } = loadCodexEvents(threadOrId, {
    overrideEventsPath: getCodexEventsPath(threadOrId),
  });
  if (!Array.isArray(events) || events.length === 0) {
    return null;
  }
  let lastTurnUsage = null;
  let totalReasoningOutputTokens = 0;
  let dropCompacts = 0;
  let prevCtx = 0;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object' || ev.type !== 'turn.completed') continue;
    const u = ev.usage && typeof ev.usage === 'object' ? ev.usage : null;
    if (!u) continue;
    const rawInp = toNonNegContextInt(u.input_tokens);
    const cache = toNonNegContextInt(u.cached_input_tokens ?? u.cache_read_tokens);
    const out = toNonNegContextInt(u.output_tokens);
    const reasoningOut = toNonNegContextInt(u.reasoning_output_tokens ?? u.reasoningOutputTokens);
    totalReasoningOutputTokens += reasoningOut;
    const ctxTok = Math.max(rawInp, cache);
    if (ctxTok > 0) {
      if (prevCtx > 0 && ctxTok < prevCtx * 0.72 && prevCtx - ctxTok > 30000) {
        dropCompacts++;
      }
      prevCtx = ctxTok;
    }
    if (rawInp > 0 || cache > 0 || out > 0) {
      lastTurnUsage = {
        lastInputTokens: Math.max(0, rawInp - cache),
        lastCacheReadTokens: cache,
        lastOutputTokens: out,
        lastReasoningOutputTokens: reasoningOut,
        responseOutputTokens: Math.max(0, out - reasoningOut),
      };
    }
  }
  return {
    lastTurnUsage,
    totalReasoningOutputTokens,
    dropCompacts,
  };
}

/**
 * On-demand read-only context window detail resolver for managed Antigravity threads,
 * managed Codex/Claude CLI threads, and external native Codex/Claude CLI sessions (fail-closed scope).
 */
export async function getThreadContextDetailForScope({
  threadId = '',
  externalCodexSessionId = '',
  externalSessionId = '',
  externalEngine = '',
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  projectsDir = '',
  claudeConfigDir = '',
  stateDir = '',
  forceRefresh = false,
} = {}) {
  if (
    (threadId !== undefined && threadId !== null && typeof threadId !== 'string') ||
    (externalCodexSessionId !== undefined &&
      externalCodexSessionId !== null &&
      typeof externalCodexSessionId !== 'string') ||
    (externalSessionId !== undefined &&
      externalSessionId !== null &&
      typeof externalSessionId !== 'string') ||
    (externalEngine !== undefined &&
      externalEngine !== null &&
      typeof externalEngine !== 'string')
  ) {
    return buildContextDetailError(400, 'invalid_request', 'Invalid thread or session identifier.');
  }

  const cleanThreadId = String(threadId || '').trim();
  const cleanLegacyExtSid = String(externalCodexSessionId || '').trim();
  const cleanGenericExtSid = String(externalSessionId || '').trim();
  const rawExtEngine = String(externalEngine || '').trim();
  if (cleanLegacyExtSid && cleanGenericExtSid && cleanLegacyExtSid !== cleanGenericExtSid) {
    return buildContextDetailError(
      400,
      'invalid_request',
      'Conflicting externalCodexSessionId and externalSessionId parameters.',
    );
  }
  const cleanExtSid = cleanGenericExtSid || cleanLegacyExtSid;
  if (!cleanThreadId && !cleanExtSid) {
    return buildContextDetailError(
      400,
      'invalid_request',
      'Either threadId or externalSessionId/externalCodexSessionId is required.',
    );
  }
  if (cleanThreadId && cleanExtSid) {
    return buildContextDetailError(
      400,
      'invalid_request',
      'Provide either threadId or external session identifier, not both.',
    );
  }

  let resolvedExtEngine = 'codex';
  if (cleanExtSid) {
    if (cleanLegacyExtSid && rawExtEngine && rawExtEngine.toLowerCase() !== 'codex') {
      return buildContextDetailError(
        400,
        'invalid_request',
        'externalCodexSessionId only supports externalEngine="codex".',
      );
    }
    if (rawExtEngine) {
      try {
        resolvedExtEngine = normalizeExternalSessionEngine(rawExtEngine);
      } catch (err) {
        return buildContextDetailError(400, 'invalid_engine', err.message);
      }
    }
    if (resolvedExtEngine === 'claude') {
      if (!isValidExternalClaudeSessionId(cleanExtSid)) {
        return buildContextDetailError(400, 'invalid_session_id', 'Invalid Claude session ID format.');
      }
    } else if (!CODEX_SESSION_ID_RE.test(cleanExtSid)) {
      return buildContextDetailError(400, 'invalid_session_id', 'Invalid Codex session ID format.');
    }
  }
  if (
    cleanThreadId &&
    (/[\u0000-\u001f\x7f]/.test(cleanThreadId) ||
      cleanThreadId.length > 256 ||
      UNSAFE_CONTEXT_DETAIL_KEYS.has(cleanThreadId))
  ) {
    return buildContextDetailError(400, 'invalid_thread_id', 'Invalid threadId format.');
  }

  const rawWsKey = String(workspaceKey || scopeKey || '').trim();
  if (rawWsKey === '*' || UNSAFE_CONTEXT_DETAIL_KEYS.has(rawWsKey)) {
    return buildContextDetailError(
      403,
      'scope_required',
      'Project scope is required (fail-closed) for context detail.',
    );
  }

  if (cleanExtSid) {
    const detail =
      resolvedExtEngine === 'claude'
        ? await getExternalSessionDetailAsync({
            engine: 'claude',
            sessionId: cleanExtSid,
            workspacePath,
            workspace,
            workspaceKey: rawWsKey,
            scopeKey,
            coordinatorId,
            conversationId,
            projectId,
            projectsDir,
            claudeConfigDir,
            stateDir,
          })
        : await getExternalCodexSessionDetailAsync({
            sessionId: cleanExtSid,
            workspacePath,
            workspace,
            workspaceKey: rawWsKey,
            scopeKey,
            coordinatorId,
            conversationId,
            projectId,
            sessionsDir,
            codexHome,
            stateDir,
          });
    if (!detail.ok) {
      return buildContextDetailError(
        detail.statusCode || 403,
        detail.errorCode || `external_${resolvedExtEngine}_error`,
        detail.error || `Failed to load external ${resolvedExtEngine} session context.`,
      );
    }
    const sess = detail.session || {};
    const extModelName = sess.model
      ? resolvedExtEngine === 'claude'
        ? formatClaudeModelDisplay(sess.model, sess.reasoningEffort || '')
        : formatCodexModelDisplay(sess.model, sess.reasoningEffort || '')
      : '';
    return {
      ...buildContextDetailFromUsage({
        engine: resolvedExtEngine === 'claude' ? 'external_claude' : 'external_codex',
        modelName: extModelName,
        usage: sess.usage || null,
        updatedAt: sess.updatedAt || sess.createdAt || new Date().toISOString(),
      }),
      locale: resolveAppLocale(),
    };
  }

  const cleanWsPath = String(workspacePath || workspace || '').trim();
  const cleanCoordId = String(coordinatorId || '').trim();
  const cleanConvId = String(conversationId || '').trim();
  const rawProjId = String(projectId || '').trim();
  const cleanProjId = rawProjId && rawProjId !== 'outside-of-project' ? rawProjId : '';

  if (!rawWsKey && !cleanWsPath && !cleanCoordId && !cleanConvId && !cleanProjId) {
    return buildContextDetailError(
      403,
      'scope_required',
      'Project scope is required (fail-closed) for thread context detail.',
    );
  }

  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  try {
    assertNotRetiredCoordinator(dbCtx, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
    });
  } catch (err) {
    return buildContextDetailError(403, 'coordinator_retired', err.message);
  }

  let resolved;
  try {
    resolved = await resolveScopedThreadTarget({
      threadId: cleanThreadId,
      workspacePath: cleanWsPath,
      workspaceKey: rawWsKey,
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
      projectId: cleanProjId,
      requireScope: true,
      reg: dbCtx,
    });
  } catch (err) {
    const msg = String(err?.message || 'Failed to resolve thread.');
    if (/Cross-project access denied/i.test(msg)) {
      return buildContextDetailError(403, 'forbidden_cross_project', msg);
    }
    if (/not found/i.test(msg)) {
      return buildContextDetailError(404, 'thread_not_found', msg);
    }
    return buildContextDetailError(403, 'scope_required', msg);
  }

  const t = resolved.thread;
  const scope = resolved.scope;
  const targetScopeKey = t?.workspaceKey || scope?.scopeKey || '';
  if (!targetScopeKey) {
    return buildContextDetailError(
      403,
      'scope_required',
      `Unable to resolve project scope for thread "${cleanThreadId}" (fail-closed).`,
    );
  }
  try {
    assertScopedCallerIdentity(dbCtx, targetScopeKey, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
      thread: t,
    });
  } catch (err) {
    return buildContextDetailError(403, 'forbidden_cross_project', err.message);
  }

  const engine = getThreadEngineType(t);
  if (engine === 'codex') {
    const codexAdapter = getDefaultCodexAdapter();
    let effectiveUsage =
      (!t.archived ? codexAdapter.extractUsage(t) : null) ||
      t.usage ||
      codexAdapter.extractUsage(t) ||
      null;
    if (effectiveUsage) {
      effectiveUsage = {
        ...effectiveUsage,
        compactLimit:
          toNonNegContextInt(effectiveUsage.compactLimit) ||
          toNonNegContextInt(t.usage?.compactLimit),
      };
    }

    const turnDetails = extractManagedCodexTurnDetails(t);
    if (turnDetails?.lastTurnUsage) {
      effectiveUsage = {
        ...(effectiveUsage || {}),
        ...turnDetails.lastTurnUsage,
        reasoningOutputTokens: Math.max(
          toNonNegContextInt(effectiveUsage?.reasoningOutputTokens),
          turnDetails.totalReasoningOutputTokens,
        ),
        compactCount: Math.max(
          toNonNegContextInt(effectiveUsage?.compactCount),
          turnDetails.dropCompacts,
        ),
        usageBasis: effectiveUsage?.usageBasis || 'last_turn',
      };
    }

    const codexSessionId = String(t.codex?.sessionId || '').trim();
    const canProbeCodexRollout =
      Boolean(codexSessionId && CODEX_SESSION_ID_RE.test(codexSessionId)) &&
      Boolean(
        sessionsDir ||
          codexHome ||
          String(process.env.CODEX_HOME || '').trim() ||
          !isForbiddenHostStateDirGuardActive(),
      );
    if (canProbeCodexRollout) {
      const repoRootCand = uriToPath(t.repoRoot || scope?.info?.mainRepoRoot || scope?.baseDir || t.workspacePath || '');
      const wtSet = new Set();
      const worktreePaths = [];
      const pushWt = (p) => {
        const clean = uriToPath(p);
        if (!clean) return;
        const norm = normalizeKey(clean);
        if (wtSet.has(norm)) return;
        wtSet.add(norm);
        worktreePaths.push(clean);
      };
      if (t.worktreePath) pushWt(t.worktreePath);
      if (repoRootCand) {
        for (const wt of collectGitWorktreePathsFromDotGit(repoRootCand)) {
          pushWt(wt);
        }
      }
      try {
        const rollout = await loadCodexRolloutUsageBySessionIdAsync({
          sessionId: codexSessionId,
          sessionsDir,
          codexHome,
          repoRoot: repoRootCand,
          worktreePaths,
        });
        if (rollout.ok && rollout.usage) {
          const ru = rollout.usage;
          const baseTotal = toNonNegContextInt(effectiveUsage?.totalTokens);
          const rolloutTotal = toNonNegContextInt(ru.totalTokens);
          if (!effectiveUsage || rolloutTotal >= baseTotal) {
            effectiveUsage = {
              ...ru,
              compactLimit:
                toNonNegContextInt(ru.compactLimit) ||
                toNonNegContextInt(effectiveUsage?.compactLimit),
              source: effectiveUsage?.source || 'codex',
            };
          } else {
            effectiveUsage = {
              ...effectiveUsage,
              compactLimit:
                toNonNegContextInt(ru.compactLimit) ||
                toNonNegContextInt(effectiveUsage.compactLimit),
              reasoningOutputTokens: Math.max(
                toNonNegContextInt(effectiveUsage.reasoningOutputTokens),
                toNonNegContextInt(ru.reasoningOutputTokens),
              ),
              compactCount: Math.max(
                toNonNegContextInt(effectiveUsage.compactCount),
                toNonNegContextInt(ru.compactCount),
              ),
            };
          }
        }
      } catch {
        // Optional rollout enrichment is non-fatal; keep codex-events / persisted usage
      }
    }

    const codexModelName =
      sanitizeModelDisplayText(t.modelDisplayName || '') ||
      (t.codex?.model || t.resolvedModel
        ? formatCodexModelDisplay(
            t.codex?.model || t.resolvedModel,
            t.codex?.reasoningEffort || '',
          )
        : '');
    return {
      ...buildContextDetailFromUsage({
        engine: 'codex',
        modelName: codexModelName,
        usage: effectiveUsage,
        updatedAt: t.updatedAt || t.lastCompletedAt || t.createdAt || new Date().toISOString(),
      }),
      locale: resolveAppLocale(),
    };
  }

  if (engine === 'claude') {
    const claudeAdapter = getDefaultClaudeAdapter();
    let effectiveUsage =
      (!t.archived ? claudeAdapter.extractUsage(t) : null) ||
      t.usage ||
      claudeAdapter.extractUsage(t) ||
      null;
    if (effectiveUsage) {
      const compactLimit =
        toNonNegContextInt(effectiveUsage.compactLimit) ||
        toNonNegContextInt(t.usage?.compactLimit) ||
        resolveClaudeCompactLimit(t.claude?.model || t.resolvedModel || '');
      effectiveUsage = {
        ...effectiveUsage,
        compactLimit,
      };
    }
    const claudeModelName =
      sanitizeModelDisplayText(t.modelDisplayName || '') ||
      (t.claude?.model || t.resolvedModel
        ? formatClaudeModelDisplay(
            t.claude?.model || t.resolvedModel,
            t.claude?.effort || '',
          )
        : '');
    return {
      ...buildContextDetailFromUsage({
        engine: 'claude',
        modelName: claudeModelName,
        usage: effectiveUsage,
        updatedAt: t.updatedAt || t.lastCompletedAt || t.createdAt || new Date().toISOString(),
      }),
      locale: resolveAppLocale(),
    };
  }

  // Managed Antigravity thread
  const fallbackModelName =
    sanitizeModelDisplayText(t.modelDisplayName || '') ||
    (t.resolvedModel ? formatModelDisplay(t.resolvedModel) : '') ||
    (t.model && !isTierAlias(t.model) ? formatModelDisplay(t.model) : '');

  const lsRes = t.conversationId
    ? await getThreadContextDetail(t.conversationId, {
        scopeKey: targetScopeKey,
        timeoutMs: t.archived ? 1500 : 4000,
        forceRefresh,
      })
    : { ok: false, hasMetadata: false, detail: null };

  if (lsRes?.ok && lsRes.hasMetadata && lsRes.detail) {
    const lsDisp = sanitizeModelDisplayText(lsRes.info?.displayName || '');
    const lsModelId = lsRes.info?.responseModel || lsRes.info?.modelEnum || '';
    let resolvedModelName = lsDisp;
    if (!resolvedModelName) {
      if (
        fallbackModelName &&
        lsModelId &&
        isResolvedModelConsistentWithDisplay(fallbackModelName, lsModelId, getCachedModelConfigLookup())
      ) {
        resolvedModelName = fallbackModelName;
      } else if (lsModelId) {
        resolvedModelName = !/^MODEL_PLACEHOLDER_/i.test(lsModelId)
          ? formatModelDisplay(lsModelId)
          : fallbackModelName || lsModelId;
      } else {
        resolvedModelName = fallbackModelName || lsRes.detail.modelName || '';
      }
    }

    let detailContext = lsRes.detail.context;
    const persistedMax = toNonNegContextInt(t.usage?.compactLimit);
    if (detailContext.maxTokens <= 0 && persistedMax > 0) {
      const pct = Math.min(100, Math.max(0, round1Context((detailContext.usedTokens / persistedMax) * 100)));
      detailContext = {
        ...detailContext,
        maxTokens: persistedMax,
        percent: pct,
        remainingTokens: Math.max(0, persistedMax - detailContext.usedTokens),
        remainingPercent: Math.max(0, round1Context(100 - pct)),
      };
    }

    return {
      ok: true,
      engine: 'antigravity',
      modelName: sanitizeModelDisplayText(resolvedModelName),
      context: detailContext,
      turnSplit: lsRes.detail.turnSplit,
      totals: lsRes.detail.totals,
      speed: lsRes.detail.speed,
      breakdown: lsRes.detail.breakdown,
      updatedAt: t.updatedAt || lsRes.updatedAt || new Date().toISOString(),
      locale: resolveAppLocale(),
    };
  }

  const fallbackUsage =
    t.usage || (t.conversationId ? extractTranscriptUsage(t.conversationId) : null) || null;
  return {
    ...buildContextDetailFromUsage({
      engine: 'antigravity',
      modelName: fallbackModelName,
      usage: fallbackUsage,
      updatedAt: t.updatedAt || t.lastCompletedAt || t.createdAt || new Date().toISOString(),
    }),
    locale: resolveAppLocale(),
  };
}

// ==================== Pending Decisions & Auto Worktree Hints ====================

const VALID_DECISION_ACTIONS = new Set(['send_coordinator', 'archive_thread', 'dismiss']);
const VALID_EXECUTE_DECISION_ACTIONS = new Set([
  'send_coordinator',
  'custom_reply',
  'archive_thread',
  'dismiss',
]);
const VALID_DECISION_STYLES = new Set(['primary', 'secondary', 'danger']);
const VALID_AUTO_KINDS = new Set([
  'worktree_merge_ready',
  'worktree_archive_ready',
  'watchdog_stalled',
]);
const DECISION_CLAIM_STALE_MS = 60_000;
const MAX_DECISION_CUSTOM_MESSAGE_LENGTH = 2000;

function isActiveDecisionStatus(status) {
  return status === 'pending' || status === 'sending';
}

function isDecisionClaimFresh(claimedAtIso) {
  if (!claimedAtIso) return false;
  const ts = Date.parse(String(claimedAtIso));
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts < DECISION_CLAIM_STALE_MS;
}

function cloneDecisionRecord(record) {
  if (!record || typeof record !== 'object') return null;
  return {
    ...record,
    source: 'explicit',
    options: Array.isArray(record.options) ? record.options.map((o) => ({ ...o })) : [],
  };
}

function sanitizeSingleLineProtocolField(val, maxLen = 400) {
  return String(val ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function formatQuotedCustomInstruction(text) {
  const cleaned = String(text ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!cleaned) return '';
  return cleaned
    .split('\n')
    .map((line) => `  > ${line}`)
    .join('\n');
}

function findThreadInRegistry(reg, threadId) {
  const tid = String(threadId || '').trim();
  if (!tid) return null;
  if (reg?.threads && typeof reg.threads === 'object') {
    const cachedHit =
      reg.threads[tid] ||
      Object.values(reg.threads).find((x) => x && x.conversationId === tid) ||
      null;
    if (cachedHit) return cachedHit;
  }
  if (!reg || reg.__isDbScopeContext) {
    const db = reg?.__db || openStoreDb();
    return (
      queryThreadById(db, tid, { includeTaskPrompt: true }) ||
      queryThreadByConversationId(db, tid, { includeTaskPrompt: true }) ||
      null
    );
  }
  return null;
}

export function resolveDecisionScopeSync(scopeInput = {}, existingReg = null) {
  const isDbCtx = !existingReg || Boolean(existingReg.__isDbScopeContext);
  const db = isDbCtx ? existingReg?.__db || openStoreDb() : null;
  const reg = existingReg || { __isDbScopeContext: true, __db: db, coordinators: {} };
  const input =
    typeof scopeInput === 'string'
      ? { workspaceKey: scopeInput }
      : scopeInput && typeof scopeInput === 'object'
        ? scopeInput
        : {};

  const rawScopeKey = String(input.scopeKey || input.workspaceKey || '').trim();
  const rawWorkspacePath = String(input.workspacePath || input.workspace || '').trim();
  const rawProjectId =
    input.projectId && input.projectId !== 'outside-of-project'
      ? String(input.projectId).trim()
      : '';
  const rawCoordId = String(input.coordinatorId || '').trim();
  const rawConvId = String(input.conversationId || '').trim();
  const rawThreadId = String(input.threadId || '').trim();

  const hasExplicitScope = Boolean(
    (rawScopeKey && rawScopeKey !== '*') ||
      rawWorkspacePath ||
      rawCoordId ||
      rawConvId ||
      rawProjectId,
  );
  const matchedThread = rawThreadId ? findThreadInRegistry(reg, rawThreadId) : null;
  let scopeKey = '';
  let projectId = rawProjectId || '';
  let coordinatorId = rawCoordId || '';

  if (rawScopeKey && rawScopeKey !== '*') {
    scopeKey = normalizeScopeKeyForMatch(rawScopeKey);
  }

  if (!scopeKey && rawWorkspacePath) {
    const cleanWs = uriToPath(rawWorkspacePath);
    const inferredWsScope = cleanWs
      ? inferScopeKeyFromRegistry({ workspacePath: cleanWs }, reg)
      : '';
    if (inferredWsScope) {
      scopeKey = normalizeScopeKeyForMatch(inferredWsScope);
    } else if (cleanWs) {
      scopeKey = normalizeKey(cleanWs);
    }
    if (scopeKey) {
      const matchedCoord = lookupCoordinatorForScope(reg, {
        scopeKey,
        workspacePath: cleanWs,
      });
      if (matchedCoord) {
        if (!projectId && matchedCoord.projectId && matchedCoord.projectId !== 'outside-of-project') {
          projectId = matchedCoord.projectId;
        }
        if (!coordinatorId && matchedCoord.conversationId) {
          coordinatorId = matchedCoord.conversationId;
        }
      }
    }
  }

  if (!scopeKey && (rawConvId || rawCoordId)) {
    // Align precedence with resolveProjectScope(): check conversationId first, then coordinatorId
    const convCandidates = [...new Set([rawConvId, rawCoordId].filter(Boolean))];
    for (const cid of convCandidates) {
      const byThread = isDbCtx
        ? queryThreadByConversationId(db, cid, { includeTaskPrompt: false })
        : Object.values(reg.threads || {}).find((t) => t?.conversationId === cid);
      if (byThread?.workspaceKey) {
        scopeKey = normalizeScopeKeyForMatch(byThread.workspaceKey);
        if (!projectId && byThread.projectId && byThread.projectId !== 'outside-of-project') {
          projectId = byThread.projectId;
        }
        if (!coordinatorId && byThread.coordinatorId) {
          coordinatorId = byThread.coordinatorId;
        }
        break;
      }
      const byCoord = isDbCtx
        ? queryCoordinatorByConversationId(db, cid)?.coordinator || null
        : Object.values(reg.coordinators || {}).find((c) => c?.conversationId === cid);
      if (byCoord?.key) {
        scopeKey = normalizeScopeKeyForMatch(byCoord.key);
        if (!projectId && byCoord.projectId && byCoord.projectId !== 'outside-of-project') {
          projectId = byCoord.projectId;
        }
        if (!coordinatorId) coordinatorId = byCoord.conversationId || '';
        break;
      }
    }
  }

  if (!scopeKey && projectId) {
    const byProj = isDbCtx
      ? queryCoordinatorByProjectId(db, projectId)?.coordinator || null
      : Object.values(reg.coordinators || {}).find((c) => c?.projectId === projectId);
    if (byProj?.key) {
      scopeKey = normalizeScopeKeyForMatch(byProj.key);
      if (!coordinatorId && byProj.conversationId) coordinatorId = byProj.conversationId;
    } else {
      scopeKey = `project:${projectId}`;
    }
  }

  // Only infer scope from threadId when the caller did NOT specify an explicit project scope
  if (!scopeKey && !hasExplicitScope && matchedThread?.workspaceKey) {
    scopeKey = normalizeScopeKeyForMatch(matchedThread.workspaceKey);
    if (!projectId && matchedThread.projectId && matchedThread.projectId !== 'outside-of-project') {
      projectId = matchedThread.projectId;
    }
    if (!coordinatorId && matchedThread.coordinatorId) {
      coordinatorId = matchedThread.coordinatorId;
    }
  }

  if (scopeKey) {
    const coord = lookupCoordinatorForScope(reg, {
      scopeKey,
      workspacePath: rawWorkspacePath,
      projectId,
      conversationId: coordinatorId || rawConvId,
    });
    if (coord) {
      if (!projectId && coord.projectId && coord.projectId !== 'outside-of-project') {
        projectId = coord.projectId;
      }
      if (!coordinatorId && coord.conversationId) {
        coordinatorId = coord.conversationId;
      }
    }
  }

  let resolvedThread = null;
  let crossProjectThreadId = '';
  let unresolvedLocalSeqRef = '';
  if (rawThreadId) {
    const localSeq = parseLocalThreadSeqRef(rawThreadId);
    if (localSeq > 0) {
      if (scopeKey) {
        resolvedThread = findThreadByLocalSeqInScope(reg, scopeKey, localSeq);
        if (!resolvedThread) {
          unresolvedLocalSeqRef = rawThreadId;
        }
      } else {
        unresolvedLocalSeqRef = rawThreadId;
      }
    } else if (scopeKey && isUnifiedLocalThreadId(rawThreadId)) {
      const localMatched = findThreadByLocalIdInScope(reg, scopeKey, rawThreadId);
      if (localMatched) {
        resolvedThread = localMatched;
      } else if (matchedThread) {
        if (matchedThread.workspaceKey && !isSameScopeKey(matchedThread.workspaceKey, scopeKey)) {
          crossProjectThreadId = matchedThread.threadId;
        } else {
          resolvedThread = matchedThread;
        }
      }
    } else if (matchedThread) {
      if (scopeKey && matchedThread.workspaceKey && !isSameScopeKey(matchedThread.workspaceKey, scopeKey)) {
        crossProjectThreadId = matchedThread.threadId;
      } else {
        resolvedThread = matchedThread;
      }
    }
    if (resolvedThread) {
      if (!projectId && resolvedThread.projectId && resolvedThread.projectId !== 'outside-of-project') {
        projectId = resolvedThread.projectId;
      }
      if (!coordinatorId && resolvedThread.coordinatorId) {
        coordinatorId = resolvedThread.coordinatorId;
      }
    }
  }

  return {
    scopeKey,
    projectId: projectId && projectId !== 'outside-of-project' ? projectId : '',
    coordinatorId,
    threadId: crossProjectThreadId ? '' : resolvedThread?.threadId || rawThreadId,
    crossProjectThreadId,
    unresolvedLocalSeqRef,
  };
}

function hasOtherScopePathClaim(activeReg, normKey, normWs, normRealWs = '') {
  const matchesTargetPath = (candidatePath) =>
    Boolean(
      candidatePath &&
        (isNormalizedPathEqualOrDescendant(normWs, candidatePath) ||
          (normRealWs && isNormalizedPathEqualOrDescendant(normRealWs, candidatePath))),
    );

  if (!activeReg || activeReg.__isDbScopeContext) {
    const db = activeReg?.__db || openStoreDb();
    for (const c of Object.values(queryAllCoordinators(db))) {
      if (!c?.key || isSameScopeKey(c.key, normKey)) continue;
      const otherNormKey = normalizeScopeKeyForMatch(c.key);
      for (const p of [
        isFilesystemPathKey(otherNormKey) ? otherNormKey : '',
        c.repoRoot ? normalizeKey(c.repoRoot) : '',
        c.workspacePath ? normalizeKey(c.workspacePath) : '',
      ]) {
        if (matchesTargetPath(p)) return true;
      }
    }
    for (const otherT of queryAllThreadPathDescriptors(db)) {
      if (!otherT?.workspace_key || isSameScopeKey(otherT.workspace_key, normKey)) continue;
      const otherNormKey = normalizeScopeKeyForMatch(otherT.workspace_key);
      for (const p of [
        isFilesystemPathKey(otherNormKey) ? otherNormKey : '',
        otherT.repo_root ? normalizeKey(otherT.repo_root) : '',
        otherT.workspace_path ? normalizeKey(otherT.workspace_path) : '',
        otherT.worktree_path ? normalizeKey(otherT.worktree_path) : '',
      ]) {
        if (matchesTargetPath(p)) return true;
      }
    }
    for (const otherD of queryDecisionsByScope(db, '')) {
      if (!otherD?.workspaceKey || isSameScopeKey(otherD.workspaceKey, normKey)) continue;
      const otherNormKey = normalizeScopeKeyForMatch(otherD.workspaceKey);
      if (isFilesystemPathKey(otherNormKey) && matchesTargetPath(otherNormKey)) {
        return true;
      }
    }
    return false;
  }

  for (const c of Object.values(activeReg?.coordinators || {})) {
    if (!c?.key || isSameScopeKey(c.key, normKey)) continue;
    const otherNormKey = normalizeScopeKeyForMatch(c.key);
    for (const p of [
      isFilesystemPathKey(otherNormKey) ? otherNormKey : '',
      c.repoRoot ? normalizeKey(c.repoRoot) : '',
      c.workspacePath ? normalizeKey(c.workspacePath) : '',
    ]) {
      if (matchesTargetPath(p)) return true;
    }
  }
  for (const otherT of Object.values(activeReg?.threads || {})) {
    if (!otherT?.workspaceKey || isSameScopeKey(otherT.workspaceKey, normKey)) continue;
    const otherNormKey = normalizeScopeKeyForMatch(otherT.workspaceKey);
    for (const p of [
      isFilesystemPathKey(otherNormKey) ? otherNormKey : '',
      otherT.repoRoot ? normalizeKey(otherT.repoRoot) : '',
      otherT.workspacePath ? normalizeKey(otherT.workspacePath) : '',
      otherT.worktreePath ? normalizeKey(otherT.worktreePath) : '',
    ]) {
      if (matchesTargetPath(p)) return true;
    }
  }
  for (const otherD of Object.values(activeReg?.decisions || {})) {
    if (!otherD?.workspaceKey || isSameScopeKey(otherD.workspaceKey, normKey)) continue;
    const otherNormKey = normalizeScopeKeyForMatch(otherD.workspaceKey);
    if (isFilesystemPathKey(otherNormKey) && matchesTargetPath(otherNormKey)) {
      return true;
    }
  }
  return false;
}

function hasScopeProjectIdConflict(activeReg, normKey, cleanProjId) {
  if (!normKey || !cleanProjId) return false;
  if (
    normKey.startsWith('project:') &&
    normKey !== normalizeScopeKeyForMatch(`project:${cleanProjId}`)
  ) {
    return true;
  }
  if (!activeReg || activeReg.__isDbScopeContext) {
    return hasScopeProjectIdConflictInDb(activeReg?.__db || openStoreDb(), normKey, cleanProjId);
  }
  for (const c of Object.values(activeReg.coordinators || {})) {
    if (!c?.key || !isSameScopeKey(c.key, normKey)) continue;
    const cp = c.projectId && c.projectId !== 'outside-of-project' ? String(c.projectId).trim() : '';
    if (cp && cp !== cleanProjId) return true;
  }
  for (const t of Object.values(activeReg.threads || {})) {
    if (!t?.workspaceKey || !isSameScopeKey(t.workspaceKey, normKey)) continue;
    const tp = t.projectId && t.projectId !== 'outside-of-project' ? String(t.projectId).trim() : '';
    if (tp && tp !== cleanProjId) return true;
  }
  for (const d of Object.values(activeReg.decisions || {})) {
    if (!d?.workspaceKey || !isSameScopeKey(d.workspaceKey, normKey)) continue;
    const dp = d.projectId && d.projectId !== 'outside-of-project' ? String(d.projectId).trim() : '';
    if (dp && dp !== cleanProjId) return true;
  }
  return false;
}

/**
 * Synchronous fast-path scope resolver for lightweight decision reads (`manage_decisions(action="list")`).
 * Hits SQLite indexed tables via `resolveDecisionScopeSync()` without spawning `git` or calling LS RPCs,
 * enforcing fail-closed `retiredCoordinatorIds`, strict URI/path syntax, physical `realpathSync` containment,
 * nested-`.git`, and cross-project conflict guards.
 * Returns `null` when scope is unknown or ambiguous so callers safely fall back to `resolveProjectScope()`.
 */
export function resolveFastKnownDecisionScopeSync({
  workspacePath = '',
  workspaceKey = '',
  conversationId = '',
  coordinatorId = '',
  projectId = '',
  reg = null,
} = {}) {
  const isDbCtx = !reg || Boolean(reg.__isDbScopeContext);
  const db = isDbCtx ? reg?.__db || openStoreDb() : null;
  const activeReg = reg || { __isDbScopeContext: true, __db: db, coordinators: {} };
  const rawWsPath = String(workspacePath || '').trim();
  const rawWsKey = String(workspaceKey || '').trim();
  const rawCoordId = String(coordinatorId || '').trim();
  const rawConvId = String(conversationId || '').trim();
  const rawProjId =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';

  assertNotRetiredCoordinator(activeReg, {
    coordinatorId: rawCoordId,
    conversationId: rawConvId,
  });

  if (!rawWsPath && !rawWsKey && !rawCoordId && !rawConvId && !rawProjId) {
    return null;
  }

  const cleanWsPath = rawWsPath ? parseStrictWorkspaceInput(rawWsPath) : '';
  if (rawWsPath && !cleanWsPath) {
    return null;
  }

  const syncScope = resolveDecisionScopeSync(
    {
      workspaceKey: rawWsKey,
      workspacePath: cleanWsPath,
      coordinatorId: rawCoordId,
      conversationId: rawConvId || rawCoordId,
      projectId: rawProjId,
    },
    activeReg,
  );
  const normKey = normalizeScopeKeyForMatch(syncScope.scopeKey);
  if (!normKey) {
    return null;
  }

  const knownCoord = lookupCoordinatorForScope(activeReg, { scopeKey: normKey });
  const { hasThreads, hasDecisions } = isDbCtx
    ? hasAnyThreadOrDecisionInScope(db, normKey)
    : {
        hasThreads: Object.values(activeReg.threads || {}).some(
          (t) => t && t.workspaceKey && isSameScopeKey(t.workspaceKey, normKey),
        ),
        hasDecisions: Object.values(activeReg.decisions || {}).some(
          (d) => d && d.workspaceKey && isSameScopeKey(d.workspaceKey, normKey),
        ),
      };
  if (!knownCoord && !hasThreads && !hasDecisions) {
    return null;
  }

  // Fail-closed: cross-project conversation/coordinator or unregistered conv-only input falls back
  for (const cid of [rawConvId, rawCoordId].filter(Boolean)) {
    const ownerKey = inferScopeKeyFromRegistry({ conversationId: cid }, activeReg);
    if (ownerKey && !isSameScopeKey(ownerKey, normKey)) {
      return null;
    }
    if (!cleanWsPath && !rawWsKey && !rawProjId && !ownerKey) {
      return null;
    }
  }

  if (rawProjId && hasScopeProjectIdConflict(activeReg, normKey, rawProjId)) {
    return null;
  }

  if (knownCoord || hasThreads) {
    return tryFastResolveKnownScopeFromKey({
      cleanWsKey: normKey,
      cleanWsPath,
      cleanCoordId: rawCoordId,
      cleanConvId: rawConvId,
      cleanProjId: rawProjId,
      reg: activeReg,
    });
  }

  if (cleanWsPath) {
    const normWs = normalizeKey(cleanWsPath);
    if (!normWs || normWs === '__global__') return null;
    if (!isSameScopeKey(normWs, normKey) && !isNormalizedPathEqualOrDescendant(normWs, normKey)) {
      return null;
    }
    if (!verifyPhysicalRootAndNoNestedGit(cleanWsPath, normKey)) {
      return null;
    }
    const realWsPath = resolveRealpathOrNearestAncestor(cleanWsPath);
    const normRealWs = realWsPath ? normalizeKey(realWsPath) : '';
    if (hasOtherScopePathClaim(activeReg, normKey, normWs, normRealWs)) {
      return null;
    }
  }

  const baseDir = isFilesystemPathKey(normKey) ? normKey || cleanWsPath : '';
  const firstDec = isDbCtx
    ? queryDecisionsByScope(db, normKey)[0] || null
    : Object.values(activeReg.decisions || {}).find(
        (d) => d && d.workspaceKey && isSameScopeKey(d.workspaceKey, normKey),
      ) || null;
  return {
    scopeKey: normKey,
    scopeKind: normKey.startsWith('project:')
      ? 'project'
      : normKey.startsWith('conv:')
        ? 'conversation'
        : 'workspace',
    baseDir,
    projectId:
      rawProjId ||
      (firstDec?.projectId && firstDec.projectId !== 'outside-of-project'
        ? String(firstDec.projectId).trim()
        : ''),
    projectName: '',
    workspaceName: baseDir ? basename(baseDir) : '',
    scopeTitle: baseDir ? basename(baseDir) : '',
    environmentId: '',
    label: baseDir ? basename(baseDir) : '',
    info: {
      workspacePath: cleanWsPath || baseDir,
      repoRoot: '',
      mainRepoRoot: '',
      currentBranch: '',
    },
  };
}

function normalizeDecisionOptions(rawOptions, { threadId = '', title = '', summary = '' } = {}) {
  const isZh = detectPromptLanguage(title, summary) === 'zh';
  const inputList = Array.isArray(rawOptions) ? rawOptions : [];
  const normalized = [];
  const usedIds = new Set();

  for (let i = 0; i < inputList.length && normalized.length < 3; i++) {
    const item = inputList[i];
    if (!item || typeof item !== 'object') continue;
    const label = String(item.label || item.title || '').trim().slice(0, 60);
    if (!label) continue;

    let action = String(item.action || 'send_coordinator').trim();
    if (!VALID_DECISION_ACTIONS.has(action)) action = 'send_coordinator';

    let style = String(item.style || '').trim().toLowerCase();
    if (!VALID_DECISION_STYLES.has(style)) {
      style = action === 'dismiss' ? 'secondary' : normalized.length === 0 ? 'primary' : 'secondary';
    }

    let id = String(item.id || `opt-${normalized.length + 1}`).trim().slice(0, 48);
    if (!id || usedIds.has(id)) {
      id = `opt-${normalized.length + 1}`;
    }
    usedIds.add(id);

    const rawMsg = String(item.message || '').trim();
    const message =
      action === 'send_coordinator'
        ? rawMsg ||
          (isZh
            ? `请按「${label}」处理${threadId ? `（关联线程 ${threadId}）` : ''}：${title}`
            : `Proceed with "${label}"${threadId ? ` (thread ${threadId})` : ''}: ${title}`)
        : rawMsg;

    normalized.push({ id, label, action, message, style });
  }

  if (normalized.length === 0) {
    normalized.push(
      {
        id: 'opt-1',
        label: isZh ? '确认执行' : 'Confirm',
        action: 'send_coordinator',
        message: isZh
          ? `用户已确认处理决策「${title}」${threadId ? `（关联线程 ${threadId}）` : ''}，请继续执行。`
          : `User confirmed decision "${title}"${threadId ? ` (thread ${threadId})` : ''}. Please proceed.`,
        style: 'primary',
      },
      {
        id: 'opt-2',
        label: isZh ? '忽略' : 'Dismiss',
        action: 'dismiss',
        message: '',
        style: 'secondary',
      },
    );
  }

  return normalized;
}

export function listDecisions(scope = {}, existingReg = null) {
  const isDbCtx = !existingReg || Boolean(existingReg.__isDbScopeContext);
  const db = isDbCtx ? existingReg?.__db || openStoreDb() : null;
  const reg = existingReg || { __isDbScopeContext: true, __db: db, coordinators: {} };
  const opts =
    typeof scope === 'string'
      ? { workspaceKey: scope }
      : scope && typeof scope === 'object'
        ? scope
        : {};
  const includeResolved = Boolean(opts.includeResolved);
  const allWorkspaces = Boolean(opts.allWorkspaces);

  let filtered;
  if (isDbCtx) {
    const statuses = includeResolved ? null : ['pending', 'sending'];
    if (allWorkspaces) {
      filtered = queryDecisionsByScope(db, '', { statuses });
    } else {
      const resolved = resolveDecisionScopeSync(opts, reg);
      if (!resolved.scopeKey) return [];
      filtered = queryDecisionsByScope(db, resolved.scopeKey, { statuses });
    }
  } else {
    const decisions = Object.values(reg.decisions || {}).filter(
      (d) => d && typeof d === 'object' && d.id,
    );
    if (allWorkspaces) {
      filtered = decisions.filter((d) => includeResolved || isActiveDecisionStatus(d.status));
    } else {
      const resolved = resolveDecisionScopeSync(opts, reg);
      if (!resolved.scopeKey) return [];
      filtered = decisions.filter((d) => {
        if (!includeResolved && !isActiveDecisionStatus(d.status)) return false;
        return isSameScopeKey(d.workspaceKey, resolved.scopeKey);
      });
    }
  }

  filtered.sort((a, b) => {
    const cmp = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    return cmp !== 0 ? cmp : String(b.id || '').localeCompare(String(a.id || ''));
  });

  const scopeSeqCache = new Map();
  return filtered.map((d) => {
    const linkedThread = d.threadId ? findThreadInRegistry(reg, d.threadId) : null;
    const threadProjectSeq = linkedThread
      ? getEffectiveThreadProjectSeq(linkedThread, reg, scopeSeqCache)
      : 0;
    const threadLocalId = linkedThread
      ? getThreadDisplayId(
          threadProjectSeq > 0 && !parsePositiveSeq(linkedThread.projectSeq)
            ? { ...linkedThread, projectSeq: threadProjectSeq }
            : linkedThread,
        )
      : '';
    return {
      ...d,
      ...(threadProjectSeq > 0 ? { threadProjectSeq } : {}),
      ...(threadLocalId ? { threadLocalId } : {}),
      source: 'explicit',
      options: Array.isArray(d.options) ? d.options.map((o) => ({ ...o })) : [],
    };
  });
}

export function addDecision(params = {}) {
  const title = String(params?.title || '').trim();
  if (!title) {
    throw new Error('`title` is required to add a decision.');
  }
  const summary = String(params?.summary || '').trim().slice(0, 400);
  const db = openStoreDb();

  return runInWriteTransaction(db, (txDb) => {
    const txCtx = { __isDbScopeContext: true, __db: txDb, coordinators: {} };
    assertNotRetiredCoordinator(txCtx, {
      coordinatorId: params?.coordinatorId || '',
      conversationId: params?.conversationId || '',
    });
    const resolved = resolveDecisionScopeSync(params, txCtx);
    if (resolved.crossProjectThreadId) {
      throw new Error(
        `Cross-project access denied: thread "${resolved.crossProjectThreadId}" belongs to a different project scope than "${resolved.scopeKey}".`,
      );
    }
    if (resolved.unresolvedLocalSeqRef) {
      throw new Error(
        resolved.scopeKey
          ? `Thread not found in project scope "${resolved.scopeKey}": ${resolved.unresolvedLocalSeqRef}`
          : `Project scope is required when referencing a thread by project-local sequence "${resolved.unresolvedLocalSeqRef}".`,
      );
    }
    if (!resolved.scopeKey) {
      throw new Error(
        'Unable to resolve project scope for decision; provide workspacePath, workspaceKey, coordinatorId, projectId, or threadId.',
      );
    }

    const now = new Date().toISOString();
    const threadId = resolved.threadId || '';
    const linkedThread = threadId ? findThreadInRegistry(txCtx, threadId) : null;
    const threadProjectSeq = linkedThread ? getEffectiveThreadProjectSeq(linkedThread, txCtx) : 0;
    const threadLocalId = linkedThread
      ? getThreadDisplayId(
          threadProjectSeq > 0 && !parsePositiveSeq(linkedThread.projectSeq)
            ? { ...linkedThread, projectSeq: threadProjectSeq }
            : linkedThread,
        )
      : '';
    const threadLastCommit = String(linkedThread?.git?.lastCommit || '').trim();
    const options = normalizeDecisionOptions(params?.options, {
      threadId: threadLocalId || threadId,
      title,
      summary,
    });

    const saved = createDecisionInDb(
      txDb,
      ({ id }) => ({
        id,
        source: 'explicit',
        workspaceKey: resolved.scopeKey,
        projectId: resolved.projectId || '',
        coordinatorId: resolved.coordinatorId || '',
        threadId,
        threadLastCommit,
        resolvedThreadLastCommit: '',
        title: title.slice(0, 140),
        summary,
        options,
        status: 'pending',
        sendingClaimToken: '',
        sendingClaimedAt: '',
        createdAt: now,
        updatedAt: now,
        resolvedAt: '',
        resolvedOptionId: '',
        resolvedOptionLabel: '',
        resolvedCustomMessage: '',
        dismissedBy: '',
      }),
      { nowIso: now },
    );

    return {
      ...saved,
      ...(threadProjectSeq > 0 ? { threadProjectSeq } : {}),
      ...(threadLocalId ? { threadLocalId } : {}),
      options: (saved.options || []).map((o) => ({ ...o })),
    };
  });
}

function claimExplicitDecision(
  decisionId,
  claimToken,
  { coordinatorId = '', conversationId = '', expectedScopeKey = '' } = {},
) {
  const db = openStoreDb();
  return runInWriteTransaction(db, (txDb) => {
    assertNotRetiredCoordinator(
      { __isDbScopeContext: true, __db: txDb },
      { coordinatorId, conversationId },
    );
    const existing = queryDecisionById(txDb, decisionId);
    if (!existing) {
      throw new Error(`Decision not found: ${decisionId}`);
    }
    if (
      expectedScopeKey &&
      existing.workspaceKey &&
      !isSameScopeKey(existing.workspaceKey, expectedScopeKey)
    ) {
      throw new Error(
        `Cross-project access denied: decision "${existing.id}" belongs to a different project scope than "${expectedScopeKey}".`,
      );
    }
    const now = new Date().toISOString();
    const claimRes = claimExplicitDecisionInDb(txDb, decisionId, {
      token: claimToken,
      nowIso: now,
      staleMs: DECISION_CLAIM_STALE_MS,
    });
    if (!claimRes.ok) {
      return {
        claimed: false,
        reason: claimRes.terminal ? 'already_resolved' : 'in_progress',
        decision: cloneDecisionRecord(claimRes.decision || existing),
      };
    }
    return {
      claimed: true,
      decision: cloneDecisionRecord(claimRes.decision),
    };
  });
}

function releaseExplicitDecisionClaim(decisionId, claimToken) {
  if (!decisionId || !claimToken) return;
  try {
    releaseExplicitDecisionClaimInDb(openStoreDb(), decisionId, { token: claimToken });
  } catch {
    // Non-fatal rollback error
  }
}

function claimAutoDecision(
  autoClaimKey,
  claimToken,
  { threadId = '', autoKind = '', lastCommit = '', coordinatorId = '', conversationId = '' } = {},
) {
  const db = openStoreDb();
  return runInWriteTransaction(db, (txDb) => {
    const txCtx = { __isDbScopeContext: true, __db: txDb };
    assertNotRetiredCoordinator(txCtx, { coordinatorId, conversationId });
    if (
      threadId &&
      isAutoDecisionDismissed(txCtx, {
        threadId,
        autoKind,
        lastCommit,
      })
    ) {
      return { claimed: false, reason: 'already_resolved' };
    }
    const nowMs = Date.now();
    const res = claimInFlightLockInDb(txDb, {
      lockKind: 'auto_decision',
      lockKey: autoClaimKey,
      ownerPid: process.pid,
      claimToken,
      state: 'sending',
      meta: { updatedAt: new Date(nowMs).toISOString() },
      nowMs,
      ttlMs: DECISION_CLAIM_STALE_MS,
      pidGraceMs: 0,
      isPidAliveFn: () => true, // Match in-process timestamp lease semantics (isDecisionClaimFresh = 60s)
    });
    if (!res.claimed) {
      return { claimed: false, reason: 'in_progress' };
    }
    return { claimed: true };
  });
}

function releaseAutoDecisionClaim(autoClaimKey, claimToken) {
  if (!autoClaimKey || !claimToken) return;
  try {
    releaseInFlightLockInDb(openStoreDb(), {
      lockKind: 'auto_decision',
      lockKey: autoClaimKey,
      claimToken,
      preserveTombstone: true,
    });
  } catch {
    // Non-fatal rollback error
  }
}

export function resolveDecision(idOrParams, extra = {}) {
  const opts =
    typeof idOrParams === 'string'
      ? { decisionId: idOrParams, ...(extra && typeof extra === 'object' ? extra : {}) }
      : idOrParams && typeof idOrParams === 'object'
        ? { ...idOrParams, ...(extra && typeof extra === 'object' ? extra : {}) }
        : {};
  const decisionId = String(opts.decisionId || opts.id || '').trim();
  if (!decisionId) {
    throw new Error('`decisionId` is required to resolve a decision.');
  }

  const db = openStoreDb();
  return runInWriteTransaction(db, (txDb) => {
    const txCtx = { __isDbScopeContext: true, __db: txDb, coordinators: {} };
    assertNotRetiredCoordinator(txCtx, {
      coordinatorId: opts.coordinatorId || '',
      conversationId: opts.conversationId || '',
    });
    const existing = queryDecisionById(txDb, decisionId);
    if (!existing) {
      throw new Error(`Decision not found: ${decisionId}`);
    }
    const rawExpectedScope = String(opts.expectedScopeKey || opts.workspaceKey || '').trim();
    const rawResolveWsPath = String(opts.workspacePath || opts.workspace || '').trim();
    const rawResolveProjId =
      opts.projectId && opts.projectId !== 'outside-of-project'
        ? String(opts.projectId).trim()
        : '';
    const hasResolveScope = Boolean(
      (rawExpectedScope && rawExpectedScope !== '*') ||
        rawResolveWsPath ||
        String(opts.coordinatorId || '').trim() ||
        String(opts.conversationId || '').trim() ||
        rawResolveProjId,
    );
    if (hasResolveScope) {
      const resolvedScope = resolveDecisionScopeSync(
        {
          workspaceKey: rawExpectedScope,
          workspacePath: rawResolveWsPath,
          coordinatorId: opts.coordinatorId || '',
          conversationId: opts.conversationId || '',
          projectId: rawResolveProjId,
        },
        txCtx,
      );
      const effectiveScopeKey = normalizeScopeKeyForMatch(
        (rawExpectedScope && rawExpectedScope !== '*' ? rawExpectedScope : '') ||
          resolvedScope.scopeKey,
      );
      if (!effectiveScopeKey && !rawResolveProjId) {
        throw new Error('Unable to resolve project scope for decision (fail-closed).');
      }
      if (
        effectiveScopeKey &&
        existing.workspaceKey &&
        !isSameScopeKey(existing.workspaceKey, effectiveScopeKey)
      ) {
        throw new Error(
          `Cross-project access denied: decision "${existing.id}" belongs to a different project scope than "${effectiveScopeKey}".`,
        );
      }
      const existingProjId =
        existing.projectId && existing.projectId !== 'outside-of-project'
          ? String(existing.projectId).trim()
          : '';
      if (rawResolveProjId && existingProjId && rawResolveProjId !== existingProjId) {
        throw new Error(
          `Cross-project access denied: decision "${existing.id}" belongs to a different project than "${rawResolveProjId}".`,
        );
      }
    }
    const claimToken = String(opts.claimToken || '').trim();
    if (existing.status === 'resolved' || existing.status === 'dismissed') {
      const err = new Error(`Decision "${decisionId}" is already ${existing.status}.`);
      err.code = 'already_resolved';
      throw err;
    }
    if (existing.status === 'sending') {
      if (
        existing.sendingClaimToken &&
        existing.sendingClaimToken !== claimToken &&
        isDecisionClaimFresh(existing.sendingClaimedAt)
      ) {
        const err = new Error(`Decision "${decisionId}" is currently in progress.`);
        err.code = 'in_progress';
        throw err;
      }
    }

    const now = new Date().toISOString();
    const optionId = String(opts.optionId || '').trim();
    const matchedOpt = optionId
      ? (existing.options || []).find((o) => o && o.id === optionId)
      : null;
    const optionLabel = String(opts.optionLabel || matchedOpt?.label || '').trim();
    const customMessage = String(opts.customMessage ?? opts.customReply ?? '')
      .trim()
      .slice(0, MAX_DECISION_CUSTOM_MESSAGE_LENGTH);

    const nextStatus = opts.status === 'dismissed' ? 'dismissed' : 'resolved';
    existing.status = nextStatus;
    existing.sendingClaimToken = '';
    existing.sendingClaimedAt = '';
    existing.resolvedAt = now;
    existing.updatedAt = now;
    if (optionId) existing.resolvedOptionId = optionId;
    if (optionLabel) existing.resolvedOptionLabel = optionLabel;
    if (customMessage) existing.resolvedCustomMessage = customMessage;
    if (nextStatus === 'resolved' && existing.threadId) {
      const linkedThread = findThreadInRegistry(txCtx, existing.threadId);
      const effectiveCommit = String(
        opts.threadLastCommit ||
          linkedThread?.git?.lastCommit ||
          existing.threadLastCommit ||
          '',
      ).trim();
      if (effectiveCommit) {
        existing.resolvedThreadLastCommit = effectiveCommit;
        if (!existing.threadLastCommit) existing.threadLastCommit = effectiveCommit;
      }
    }

    const saved = upsertDecisionInDb(txDb, existing);
    return cloneDecisionRecord(saved || existing);
  });
}

function parseAutoDismissTarget(decisionIdOrAutoKey, opts = {}, reg = null) {
  const extra = opts && typeof opts === 'object' ? opts : {};
  const objInput =
    decisionIdOrAutoKey && typeof decisionIdOrAutoKey === 'object' ? decisionIdOrAutoKey : null;
  let rawKey = '';
  let threadId = String(extra.threadId || '').trim();
  let autoKind = String(extra.autoKind || '').trim();
  let lastCommit = String(extra.lastCommit || '').trim();
  let workspaceKey = String(extra.expectedScopeKey || extra.workspaceKey || '').trim();
  const workspacePath = String(
    extra.workspacePath ||
      extra.workspace ||
      objInput?.workspacePath ||
      objInput?.workspace ||
      '',
  ).trim();
  const coordinatorId = String(extra.coordinatorId || objInput?.coordinatorId || '').trim();
  const conversationId = String(extra.conversationId || objInput?.conversationId || '').trim();
  const rawProjectId = String(extra.projectId || objInput?.projectId || '').trim();
  const projectId =
    rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : '';

  if (objInput) {
    rawKey = String(objInput.decisionId || objInput.autoKey || objInput.id || '').trim();
    if (!threadId) threadId = String(objInput.threadId || '').trim();
    if (!autoKind) autoKind = String(objInput.autoKind || '').trim();
    if (!lastCommit) lastCommit = String(objInput.lastCommit || '').trim();
    if (!workspaceKey) workspaceKey = String(objInput.expectedScopeKey || objInput.workspaceKey || '').trim();
  } else {
    rawKey = String(decisionIdOrAutoKey || '').trim();
  }

  if (rawKey.startsWith('auto:')) {
    const parts = rawKey.split(':');
    // auto:<autoKind>:<threadId>[:<lastCommit...>]
    if (parts.length >= 3) {
      if (!autoKind && VALID_AUTO_KINDS.has(parts[1])) autoKind = parts[1];
      if (!threadId) threadId = parts[2];
      if (!lastCommit && parts.length >= 4) lastCommit = parts.slice(3).join(':');
    }
  } else if (rawKey && !threadId && rawKey.includes(':')) {
    const firstColon = rawKey.indexOf(':');
    const candThread = rawKey.slice(0, firstColon).trim();
    const rest = rawKey.slice(firstColon + 1).trim();
    if (candThread) {
      threadId = candThread;
      const secondColon = rest.indexOf(':');
      if (secondColon !== -1 && VALID_AUTO_KINDS.has(rest.slice(0, secondColon))) {
        if (!autoKind) autoKind = rest.slice(0, secondColon);
        if (!lastCommit) lastCommit = rest.slice(secondColon + 1).trim();
      } else if (!lastCommit) {
        lastCommit = rest;
      }
    }
  }

  const hasExplicitCallerScope = Boolean(
    (workspaceKey && workspaceKey !== '*') ||
      workspacePath ||
      coordinatorId ||
      conversationId ||
      projectId,
  );
  let callerScopeKey = normalizeScopeKeyForMatch(workspaceKey);
  if (!callerScopeKey && hasExplicitCallerScope && reg) {
    const resolvedScope = resolveDecisionScopeSync(
      {
        workspaceKey,
        workspacePath,
        coordinatorId,
        conversationId,
        projectId,
      },
      reg,
    );
    callerScopeKey = normalizeScopeKeyForMatch(resolvedScope.scopeKey);
  }
  if (callerScopeKey && !workspaceKey) {
    workspaceKey = callerScopeKey;
  }

  let threadRec = null;
  let crossProjectThreadId = '';
  let crossProjectDisplayId = '';
  let unresolvedLocalRef = '';
  const unresolvedCallerScope = Boolean(hasExplicitCallerScope && !callerScopeKey && !projectId);
  if (threadId && reg) {
    const localSeq = parseLocalThreadSeqRef(threadId);
    if (unresolvedCallerScope) {
      unresolvedLocalRef = threadId;
    } else if (localSeq > 0) {
      if (callerScopeKey) {
        threadRec = findThreadByLocalSeqInScope(reg, callerScopeKey, localSeq);
        if (!threadRec) unresolvedLocalRef = threadId;
      } else {
        unresolvedLocalRef = threadId;
      }
    } else if (callerScopeKey && isUnifiedLocalThreadId(threadId)) {
      // Strictly resolve project-local thr-NNN inside caller's scope FIRST before inspecting global keys
      threadRec = findThreadByLocalIdInScope(reg, callerScopeKey, threadId);
      if (!threadRec) {
        const globalHit = findThreadInRegistry(reg, threadId);
        if (globalHit && globalHit.workspaceKey && !isSameScopeKey(globalHit.workspaceKey, callerScopeKey)) {
          crossProjectThreadId = globalHit.threadId;
          crossProjectDisplayId = getThreadDisplayId(globalHit) || globalHit.threadId;
        } else {
          unresolvedLocalRef = threadId;
        }
      }
    } else {
      const found = findThreadInRegistry(reg, threadId);
      if (found) {
        if (callerScopeKey && found.workspaceKey && !isSameScopeKey(found.workspaceKey, callerScopeKey)) {
          crossProjectThreadId = found.threadId;
          crossProjectDisplayId = getThreadDisplayId(found) || found.threadId;
        } else {
          threadRec = found;
        }
      }
    }
  }
  if (threadRec) {
    threadId = threadRec.threadId;
    if (!lastCommit && threadRec.git?.lastCommit) {
      lastCommit = String(threadRec.git.lastCommit).trim();
    }
    if (!workspaceKey && threadRec.workspaceKey) {
      workspaceKey = threadRec.workspaceKey;
    }
  }

  const normalizedKind = VALID_AUTO_KINDS.has(autoKind) ? autoKind : '*';
  const commitStamp = lastCommit || '__no_commit__';
  return {
    rawKey,
    threadId,
    threadLocalId: threadRec ? getThreadDisplayId(threadRec) : '',
    autoKind: normalizedKind,
    lastCommit: commitStamp,
    workspaceKey: normalizeScopeKeyForMatch(workspaceKey),
    callerScopeKey,
    crossProjectThreadId,
    crossProjectDisplayId,
    unresolvedLocalRef,
  };
}

export function dismissDecision(decisionIdOrAutoKey, opts = {}) {
  const objInput =
    decisionIdOrAutoKey && typeof decisionIdOrAutoKey === 'object' ? decisionIdOrAutoKey : null;
  const explicitCandidateId =
    typeof decisionIdOrAutoKey === 'string'
      ? decisionIdOrAutoKey.trim()
      : String(objInput?.decisionId || objInput?.id || '').trim();

  const callerCoordId = String(objInput?.coordinatorId || opts?.coordinatorId || '').trim();
  const callerConvId = String(objInput?.conversationId || opts?.conversationId || '').trim();
  const callerWsKey = String(
    objInput?.expectedScopeKey ||
      objInput?.workspaceKey ||
      opts?.expectedScopeKey ||
      opts?.workspaceKey ||
      '',
  ).trim();
  const callerWsPath = String(
    objInput?.workspacePath ||
      objInput?.workspace ||
      opts?.workspacePath ||
      opts?.workspace ||
      '',
  ).trim();
  const rawCallerProjId = String(objInput?.projectId || opts?.projectId || '').trim();
  const callerProjId =
    rawCallerProjId && rawCallerProjId !== 'outside-of-project' ? rawCallerProjId : '';
  const auditDismissedBy = String(objInput?.dismissedBy || opts?.dismissedBy || '')
    .trim()
    .slice(0, 64);
  const auditOptionId = String(
    objInput?.optionId ??
      objInput?.resolvedOptionId ??
      opts?.optionId ??
      opts?.resolvedOptionId ??
      '',
  )
    .trim()
    .slice(0, 64);
  const rawAuditOptionLabel = String(
    objInput?.optionLabel ??
      objInput?.resolvedOptionLabel ??
      opts?.optionLabel ??
      opts?.resolvedOptionLabel ??
      '',
  )
    .trim()
    .slice(0, 120);

  const db = openStoreDb();
  return runInWriteTransaction(db, (txDb) => {
    const reg = { __isDbScopeContext: true, __db: txDb, coordinators: {} };
    assertNotRetiredCoordinator(reg, {
      coordinatorId: callerCoordId,
      conversationId: callerConvId,
    });

    const hasExplicitScope = Boolean(
      (callerWsKey && callerWsKey !== '*') ||
        callerWsPath ||
        callerCoordId ||
        callerConvId ||
        callerProjId,
    );
    let callerScopeKey = normalizeScopeKeyForMatch(callerWsKey);
    if (!callerScopeKey && hasExplicitScope) {
      const resolvedScope = resolveDecisionScopeSync(
        {
          workspaceKey: callerWsKey,
          workspacePath: callerWsPath,
          coordinatorId: callerCoordId,
          conversationId: callerConvId,
          projectId: callerProjId,
        },
        reg,
      );
      callerScopeKey = normalizeScopeKeyForMatch(resolvedScope.scopeKey);
    }
    if (hasExplicitScope && !callerScopeKey && !callerProjId) {
      throw new Error('Unable to resolve project scope for decision (fail-closed).');
    }

    const explicitCandidate = explicitCandidateId ? queryDecisionById(txDb, explicitCandidateId) : null;
    if (explicitCandidateId && explicitCandidate) {
      const existing = explicitCandidate;
      if (
        callerScopeKey &&
        existing.workspaceKey &&
        !isSameScopeKey(existing.workspaceKey, callerScopeKey)
      ) {
        throw new Error(
          `Cross-project access denied: decision "${existing.id}" belongs to a different project scope than "${callerScopeKey}".`,
        );
      }
      const existingProjId =
        existing.projectId && existing.projectId !== 'outside-of-project'
          ? String(existing.projectId).trim()
          : '';
      if (callerProjId && existingProjId && callerProjId !== existingProjId) {
        throw new Error(
          `Cross-project access denied: decision "${existing.id}" belongs to a different project than "${callerProjId}".`,
        );
      }
      if (existing.status === 'resolved' || existing.status === 'dismissed') {
        return {
          ok: true,
          alreadyResolved: true,
          reason: 'already_resolved',
          source: 'explicit',
          decisionId: explicitCandidateId,
          decision: cloneDecisionRecord(existing),
        };
      }
      if (existing.status === 'sending' && isDecisionClaimFresh(existing.sendingClaimedAt)) {
        const err = new Error(`Decision "${explicitCandidateId}" is currently in progress.`);
        err.code = 'in_progress';
        throw err;
      }
      const matchedOpt = auditOptionId
        ? (existing.options || []).find((o) => o && o.id === auditOptionId)
        : null;
      const auditOptionLabel = rawAuditOptionLabel || String(matchedOpt?.label || '').trim();
      const now = new Date().toISOString();
      existing.status = 'dismissed';
      existing.sendingClaimToken = '';
      existing.sendingClaimedAt = '';
      existing.resolvedAt = now;
      existing.updatedAt = now;
      existing.dismissedBy = auditDismissedBy || existing.dismissedBy || 'direct_dismiss';
      if (auditOptionId) existing.resolvedOptionId = auditOptionId;
      if (auditOptionLabel) existing.resolvedOptionLabel = auditOptionLabel;
      const saved = upsertDecisionInDb(txDb, existing);
      return {
        ok: true,
        source: 'explicit',
        decisionId: explicitCandidateId,
        decision: cloneDecisionRecord(saved || existing),
      };
    }

    if (explicitCandidateId && /^dec-\d+$/i.test(explicitCandidateId)) {
      throw new Error(`Decision not found: ${explicitCandidateId}`);
    }

    const parsed = parseAutoDismissTarget(
      decisionIdOrAutoKey,
      {
        ...(opts && typeof opts === 'object' ? opts : {}),
        ...(callerScopeKey ? { workspaceKey: callerScopeKey } : {}),
        ...(callerWsPath ? { workspacePath: callerWsPath } : {}),
        ...(callerCoordId ? { coordinatorId: callerCoordId } : {}),
        ...(callerConvId ? { conversationId: callerConvId } : {}),
        ...(callerProjId ? { projectId: callerProjId } : {}),
      },
      reg,
    );
    if (parsed.crossProjectThreadId) {
      throw new Error(
        `Cross-project access denied: thread "${parsed.crossProjectDisplayId || parsed.crossProjectThreadId}" belongs to a different project scope than "${callerScopeKey || parsed.callerScopeKey}".`,
      );
    }
    if (parsed.unresolvedLocalRef) {
      throw new Error(
        callerScopeKey || parsed.callerScopeKey
          ? `Thread not found in project scope "${callerScopeKey || parsed.callerScopeKey}": ${parsed.unresolvedLocalRef}`
          : `Project scope is required when referencing a thread by project-local ID "${parsed.unresolvedLocalRef}".`,
      );
    }
    if (
      callerScopeKey &&
      parsed.workspaceKey &&
      !isSameScopeKey(parsed.workspaceKey, callerScopeKey)
    ) {
      throw new Error(
        `Cross-project access denied: auto decision "${explicitCandidateId || parsed.threadLocalId || parsed.threadId}" belongs to a different project scope than "${callerScopeKey}".`,
      );
    }
    if (!parsed.threadId) {
      throw new Error('`decisionId` or valid auto-decision key (`threadId:lastCommit`) is required.');
    }

    const storeKey = `${parsed.threadId}:${parsed.autoKind}`;
    const now = new Date().toISOString();
    const resolution = String(
      (objInput ? objInput.resolution : '') ||
        opts?.resolution ||
        '',
    ).trim();
    const customMessage = String(
      (objInput ? objInput.customMessage ?? objInput.customReply : '') ||
        opts?.customMessage ||
        opts?.customReply ||
        '',
    )
      .trim()
      .slice(0, 2000);
    const effectiveDismissedBy =
      auditDismissedBy || (resolution ? 'auto_dismiss' : 'direct_dismiss');
    const entry = {
      key: storeKey,
      workspaceKey: parsed.workspaceKey,
      threadId: parsed.threadId,
      autoKind: parsed.autoKind,
      lastCommit: parsed.lastCommit,
      dismissedAt: now,
      dismissedBy: effectiveDismissedBy,
      ...(auditOptionId ? { resolvedOptionId: auditOptionId } : {}),
      ...(rawAuditOptionLabel ? { resolvedOptionLabel: rawAuditOptionLabel } : {}),
      ...(resolution ? { resolution } : {}),
      ...(customMessage ? { customMessage } : {}),
    };
    upsertDismissedAutoDecisionInDb(txDb, storeKey, entry);
    if (!resolution && parsed.autoKind === 'watchdog_stalled' && parsed.workspaceKey && parsed.threadId) {
      mutateWatchdogThreadInDb(
        txDb,
        parsed.workspaceKey,
        parsed.threadId,
        (cur) => {
          const base = cur || {
            state: 'snoozed',
            stalled: false,
            stallReason: '',
            stallFingerprint: '',
            stalledSinceAt: '',
            stalledDurationMs: 0,
            mismatchSinceAt: '',
            lastProgressAt: '',
            lastObservedUpdatedAt: '',
            lastObservedStepCount: 0,
            lastObservedTranscriptSize: 0,
            lastObservedTranscriptMtimeMs: 0,
            alertCount: 0,
            lastAlertFingerprint: '',
            lastAlertAt: '',
            lastAlertCoordinatorId: '',
            nextAlertEligibleAt: '',
            pendingDelivery: false,
            pendingDeliveryReason: '',
            pendingDeliveryPayload: null,
            deliveryState: '',
            deliveryClaimToken: '',
            deliveryClaimedAt: '',
            deliveryClaimOwner: '',
            snoozedUntil: '',
            snoozedFingerprint: '',
            updatedAt: now,
          };
          const regShim = {
            watchdogState: {
              [parsed.workspaceKey]: {
                scopeKey: parsed.workspaceKey,
                threads: cur ? { [parsed.threadId]: base } : {},
              },
            },
          };
          snoozeThreadWatchdogInReg(regShim, {
            workspaceKey: parsed.workspaceKey,
            threadId: parsed.threadId,
          });
          return regShim.watchdogState[parsed.workspaceKey]?.threads?.[parsed.threadId] || null;
        },
        { createScopeIfMissing: true, nowIso: now },
      );
    }
    return {
      ok: true,
      source: 'auto',
      ...entry,
      ...(parsed.threadLocalId ? { threadLocalId: parsed.threadLocalId } : {}),
    };
  });
}

function isAutoDecisionDismissed(reg, { threadId, autoKind, lastCommit }) {
  if (!threadId) return false;
  const commitStamp = String(lastCommit || '').trim() || '__no_commit__';
  if (
    !reg ||
    (reg.__isDbScopeContext &&
      (!reg.dismissedAutoDecisions || Object.keys(reg.dismissedAutoDecisions).length === 0))
  ) {
    const db = reg?.__db || openStoreDb();
    const rows = queryDismissedAutoDecisionsByThreadKind(db, threadId);
    const keysToCheck = new Set([
      `${threadId}:${autoKind}`,
      `${threadId}:*`,
      `${threadId}:${commitStamp}`,
    ]);
    return rows.some(
      (entry) =>
        entry &&
        keysToCheck.has(entry.key) &&
        String(entry.lastCommit || '__no_commit__') === commitStamp,
    );
  }
  const map = reg?.dismissedAutoDecisions;
  if (!map || typeof map !== 'object') return false;
  const keysToCheck = [
    `${threadId}:${autoKind}`,
    `${threadId}:*`,
    `${threadId}:${commitStamp}`,
  ];
  for (const k of keysToCheck) {
    const entry = map[k];
    if (entry && String(entry.lastCommit || '__no_commit__') === commitStamp) {
      return true;
    }
  }
  return false;
}

function buildAutoWatchdogDecisionItem(t, wd, { scopeKey, projectId, locale }) {
  const loc = locale === 'zh-CN' || locale === 'zh-TW' ? locale : 'en';
  const threadProjectSeq = parsePositiveSeq(t.projectSeq);
  const threadLocalId = getThreadDisplayId(t) || formatLocalThreadId(threadProjectSeq);
  const displayTid = threadLocalId || t.threadId;
  const fp = String(wd?.stallFingerprint || '').trim() || '__no_commit__';
  const durText = formatWatchdogDuration(wd?.stalledDurationMs || 0, loc);
  const reasonText = describeStallReason(wd?.stallReason || 'no_progress_running', loc);

  const title =
    loc === 'zh-CN'
      ? '线程疑似停滞，待核查'
      : loc === 'zh-TW'
        ? '執行緒疑似停滯，待核查'
        : 'Thread appears stalled';
  const summary =
    loc === 'zh-CN'
      ? `${t.title}（已停滞约 ${durText}，${reasonText}）`
      : loc === 'zh-TW'
        ? `${t.title}（已停滯約 ${durText}，${reasonText}）`
        : `${t.title} (stalled ~${durText} - ${reasonText})`;
  const inspectLabel =
    loc === 'zh-CN' ? '唤醒总控核查' : loc === 'zh-TW' ? '喚醒總控核查' : 'Ask Coordinator to Inspect';
  const dismissLabel = loc === 'en' ? 'Snooze' : loc === 'zh-TW' ? '暫緩' : '暂缓';
  const inspectMessage =
    loc === 'zh-CN'
      ? `后台看门狗检测到工作线程 \`${displayTid}\`（${t.title}）疑似停滞约 ${durText}（原因：${reasonText}）。请调用 \`get_thread_detail\` 核实状态，并按需通过 \`send_thread_message\` 唤醒跟进或汇报处理建议。`
      : loc === 'zh-TW'
        ? `背景看門狗偵測到工作執行緒 \`${displayTid}\`（${t.title}）疑似停滯約 ${durText}（原因：${reasonText}）。請呼叫 \`get_thread_detail\` 核實狀態，並按需透過 \`send_thread_message\` 喚醒跟進或回報處理建議。`
        : `Background Watchdog detected that worker thread \`${displayTid}\` (${t.title}) appears stalled for ~${durText} (${reasonText}). Please call \`get_thread_detail\` to inspect its live state and follow up via \`send_thread_message\` or advise next steps.`;

  return {
    id: `auto:watchdog_stalled:${t.threadId}`,
    source: 'auto',
    autoKind: 'watchdog_stalled',
    autoKey: `${t.threadId}:watchdog_stalled:${fp}`,
    lastCommit: fp,
    workspaceKey: t.workspaceKey || scopeKey || '',
    projectId: t.projectId || projectId || '',
    coordinatorId: t.coordinatorId || '',
    threadId: t.threadId,
    ...(threadProjectSeq > 0 ? { threadProjectSeq } : {}),
    ...(threadLocalId ? { threadLocalId } : {}),
    threadTitle: t.title || '',
    stallReason: String(wd?.stallReason || ''),
    stalledDurationMs: Number(wd?.stalledDurationMs) || 0,
    pendingDelivery: Boolean(wd?.pendingDelivery),
    title,
    summary,
    options: [
      {
        id: 'inspect_stalled',
        label: inspectLabel,
        action: 'send_coordinator',
        message: inspectMessage,
        style: 'primary',
      },
      {
        id: 'dismiss',
        label: dismissLabel,
        action: 'dismiss',
        message: '',
        style: 'secondary',
      },
    ],
    status: 'pending',
    createdAt: wd?.stalledSinceAt || t.updatedAt || t.createdAt || '',
  };
}

function buildAutoWorktreeDecisionItem(t, { autoKind, scopeKey, projectId, locale }) {
  const branch = String(t.git?.branch || t.branch || '').trim();
  const baseRef = String(t.baseRef || '').trim();
  const aheadCount = Number(t.git?.aheadCount) || 0;
  const mergeMethod = String(t.git?.mergeMethod || '').trim();
  const isCherry = mergeMethod === 'cherry-pick';
  const commitStamp = String(t.git?.lastCommit || '').trim() || '__no_commit__';
  const loc = locale === 'zh-CN' || locale === 'zh-TW' ? locale : 'en';

  const threadProjectSeq = parsePositiveSeq(t.projectSeq);
  const threadLocalId = getThreadDisplayId(t) || formatLocalThreadId(threadProjectSeq);
  const displayTid = threadLocalId || t.threadId;

  if (autoKind === 'worktree_merge_ready') {
    const title =
      loc === 'zh-CN'
        ? '分支已就绪，待合入'
        : loc === 'zh-TW'
          ? '分支已就緒，待合併'
          : 'Worktree ready to merge';
    const summary =
      loc === 'zh-CN'
        ? `${t.title}${branch ? `（${branch}，+${aheadCount} 次提交）` : `（+${aheadCount} 次提交）`}`
        : loc === 'zh-TW'
          ? `${t.title}${branch ? `（${branch}，+${aheadCount} 次提交）` : `（+${aheadCount} 次提交）`}`
          : `${t.title}${branch ? ` (${branch}, +${aheadCount} commit${aheadCount === 1 ? '' : 's'})` : ` (+${aheadCount} commit${aheadCount === 1 ? '' : 's'})`}`;
    const mergeLabel =
      loc === 'zh-CN' ? '合入目标分支' : loc === 'zh-TW' ? '合併至目標分支' : 'Merge to target';
    const dismissLabel = loc === 'en' ? 'Dismiss' : '忽略';
    const mergeMessage =
      loc === 'zh-CN'
        ? `请将工作线程 \`${displayTid}\`（${t.title}${branch ? `，分支 \`${branch}\`` : ''}${baseRef ? `，目标基准 \`${baseRef}\`` : ''}）的已提交改动安全合入目标分支，并在完成后汇报。`
        : loc === 'zh-TW'
          ? `請將工作執行緒 \`${displayTid}\`（${t.title}${branch ? `，分支 \`${branch}\`` : ''}${baseRef ? `，目標基準 \`${baseRef}\`` : ''}）的已提交改動安全合併至目標分支，並在完成後回報。`
          : `Please merge the committed changes from worker thread \`${displayTid}\` (${t.title}${branch ? `, branch \`${branch}\`` : ''}${baseRef ? `, base \`${baseRef}\`` : ''}) into the target branch and report back.`;

    return {
      id: `auto:${autoKind}:${t.threadId}`,
      source: 'auto',
      autoKind,
      autoKey: `${t.threadId}:${autoKind}:${commitStamp}`,
      lastCommit: commitStamp,
      workspaceKey: t.workspaceKey || scopeKey || '',
      projectId: t.projectId || projectId || '',
      coordinatorId: t.coordinatorId || '',
      threadId: t.threadId,
      ...(threadProjectSeq > 0 ? { threadProjectSeq } : {}),
      ...(threadLocalId ? { threadLocalId } : {}),
      threadTitle: t.title || '',
      branch,
      baseRef,
      aheadCount,
      mergeMethod,
      title,
      summary,
      options: [
        {
          id: 'merge_to_target',
          label: mergeLabel,
          action: 'send_coordinator',
          message: mergeMessage,
          style: 'primary',
        },
        {
          id: 'dismiss',
          label: dismissLabel,
          action: 'dismiss',
          message: '',
          style: 'secondary',
        },
      ],
      status: 'pending',
      createdAt: t.lastCompletedAt || t.updatedAt || t.createdAt || '',
    };
  }

  // worktree_archive_ready
  const title =
    loc === 'zh-CN'
      ? isCherry
        ? '已 cherry-pick 合入，待验收归档'
        : '已合入，待验收归档'
      : loc === 'zh-TW'
        ? isCherry
          ? '已 cherry-pick 合併，待驗收封存'
          : '已合併，待驗收封存'
        : isCherry
          ? 'Cherry-picked, ready to archive'
          : 'Merged, ready to archive';
  const summary =
    loc === 'zh-CN'
      ? `${t.title}${branch ? `（${branch}）` : ''}`
      : loc === 'zh-TW'
        ? `${t.title}${branch ? `（${branch}）` : ''}`
        : `${t.title}${branch ? ` (${branch})` : ''}`;
  const archiveLabel =
    loc === 'zh-CN' ? '验收归档' : loc === 'zh-TW' ? '驗收封存' : 'Accept & Archive';
  const dismissLabel = loc === 'en' ? 'Dismiss' : '忽略';

  return {
    id: `auto:${autoKind}:${t.threadId}`,
    source: 'auto',
    autoKind,
    autoKey: `${t.threadId}:${autoKind}:${commitStamp}`,
    lastCommit: commitStamp,
    workspaceKey: t.workspaceKey || scopeKey || '',
    projectId: t.projectId || projectId || '',
    coordinatorId: t.coordinatorId || '',
    threadId: t.threadId,
    ...(threadProjectSeq > 0 ? { threadProjectSeq } : {}),
    ...(threadLocalId ? { threadLocalId } : {}),
    threadTitle: t.title || '',
    branch,
    baseRef,
    aheadCount,
    mergeMethod,
    title,
    summary,
    options: [
      {
        id: 'accept_archive',
        label: archiveLabel,
        action: 'archive_thread',
        message: '',
        style: 'primary',
      },
      {
        id: 'dismiss',
        label: dismissLabel,
        action: 'dismiss',
        message: '',
        style: 'secondary',
      },
    ],
    status: 'pending',
    createdAt: t.lastCompletedAt || t.updatedAt || t.createdAt || '',
  };
}

function hasResolvedExplicitDecisionForCommit(reg, { scopeKey = '', threadId = '', lastCommit = '' }) {
  const tid = String(threadId || '').trim();
  const commitStamp = String(lastCommit || '').trim();
  if (!tid || !commitStamp || commitStamp === '__no_commit__') return false;
  if (!reg || reg.__isDbScopeContext) {
    const matched = queryResolvedExplicitDecisionForCommit(reg?.__db || openStoreDb(), {
      threadId: tid,
      commit: commitStamp,
    });
    if (!matched) return false;
    return !scopeKey || !matched.workspaceKey || isSameScopeKey(matched.workspaceKey, scopeKey);
  }
  for (const d of Object.values(reg?.decisions || {})) {
    if (!d || typeof d !== 'object') continue;
    if (d.status !== 'resolved') continue;
    if (String(d.threadId || '').trim() !== tid) continue;
    if (scopeKey && d.workspaceKey && !isSameScopeKey(d.workspaceKey, scopeKey)) continue;
    const decCommit = String(d.resolvedThreadLastCommit || d.threadLastCommit || '').trim();
    if (decCommit && decCommit === commitStamp) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if a thread represents an idle, unarchived, clean, and merged
 * isolated Git worktree that can be safely archived without losing local work.
 */
export function isArchivableWorktreeThread(t) {
  if (!t || typeof t !== 'object') return false;
  if (t.archived) return false;
  if (!t.worktreePath) return false;
  if (!t.git || t.git.exists === false) return false;
  if (Boolean(t.canceledAt)) return false;
  if (
    t.waitingReason === 'confirm' ||
    t.waitingReason === 'error' ||
    Boolean(t.needsUserAction) ||
    (Boolean(t.codex?.abnormalExit) && !t.canceledAt) ||
    (Boolean(t.claude?.abnormalExit) && !t.canceledAt)
  ) {
    return false;
  }
  if (t.watchdog?.stalled === true) return false;
  if (t.runState !== 'RUN_STATE_IDLE' || Boolean(t.hasPendingBgTask) || t.bucket === 'working') {
    return false;
  }
  const dirtyCount = Number(t.git.dirtyCount) || 0;
  if (dirtyCount !== 0) return false;
  const mergeMethod = String(t.git.mergeMethod || '').trim();
  return t.git.merged === true || (t.git.merged !== false && mergeMethod === 'cherry-pick');
}

/**
 * Lists all archivable worktree threads strictly within the resolved project scope,
 * excluding threads with pending explicit decisions or stalled watchdog alerts to stay
 * aligned with buildBoardDecisions(). Fails closed when scope cannot be resolved or is '*'.
 */
export function listArchivableWorktreeThreads(scope = {}, threads = null, opts = {}) {
  const db = opts?.reg?.__db || openStoreDb();
  const baseCtx = opts?.reg || { __isDbScopeContext: true, __db: db, coordinators: {} };
  const scopeObj =
    typeof scope === 'string'
      ? { workspaceKey: scope }
      : scope && typeof scope === 'object'
        ? scope
        : {};
  const resolved = resolveDecisionScopeSync(scopeObj, baseCtx);
  if (!resolved.scopeKey) {
    return [];
  }
  const reg = opts?.reg
    ? opts.reg
    : loadScopeContextFromDb(resolved.scopeKey, {
        db,
        includeActiveThreads: !Array.isArray(threads),
        includeTasks: true,
        includePendingDecisions: true,
        includeWatchdog: true,
        includeTaskPrompt: false,
      });

  const explicitList = listDecisions(
    { ...scopeObj, scopeKey: resolved.scopeKey, includeResolved: false },
    reg,
  );
  const explicitThreadIds = new Set(
    explicitList
      .filter((d) => d && d.source !== 'auto' && (!d.status || d.status === 'pending'))
      .map((d) => String(d.threadId || '').trim())
      .filter(Boolean),
  );

  const scopeSeqCache = new Map();
  const threadList = Array.isArray(threads)
    ? threads.map((t) => decorateThreadRecord(t, reg, scopeSeqCache))
    : Object.values(reg.threads || {})
        .filter((t) => t && !t.archived && isSameScopeKey(t.workspaceKey, resolved.scopeKey))
        .map((t) => decorateThreadRecord(t, reg, scopeSeqCache));

  return threadList
    .filter((t) => {
      if (!t || t.archived) return false;
      if (t.workspaceKey && !isSameScopeKey(t.workspaceKey, resolved.scopeKey)) return false;
      if (explicitThreadIds.has(String(t.threadId || '').trim())) return false;
      const wdSum = getThreadWatchdogSummary(reg, resolved.scopeKey || t.workspaceKey || '', t.threadId);
      if (wdSum && wdSum.stalled) return false;
      return isArchivableWorktreeThread(t);
    })
    .sort((a, b) => {
      const seqDiff = (Number(a.projectSeq) || 0) - (Number(b.projectSeq) || 0);
      if (seqDiff !== 0) return seqDiff;
      return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    });
}

export function buildBoardDecisions(scope = {}, threads = null, opts = {}) {
  const db = opts?.reg?.__db || openStoreDb();
  const baseCtx = opts?.reg || { __isDbScopeContext: true, __db: db, coordinators: {} };
  const locale = opts?.locale || resolveAppLocale();
  const scopeObj =
    typeof scope === 'string'
      ? { workspaceKey: scope }
      : scope && typeof scope === 'object'
        ? scope
        : {};
  const resolved = resolveDecisionScopeSync(scopeObj, baseCtx);
  const reg = opts?.reg
    ? opts.reg
    : resolved.scopeKey
      ? loadScopeContextFromDb(resolved.scopeKey, {
          db,
          includeActiveThreads: !Array.isArray(threads),
          includeTasks: true,
          includePendingDecisions: true,
          includeDismissedAuto: true,
          includeWatchdog: true,
          includeInFlightAuto: true,
          includeTaskPrompt: false,
        })
      : baseCtx;

  const explicitList = listDecisions(
    { ...scopeObj, scopeKey: resolved.scopeKey, includeResolved: false },
    reg,
  );
  const explicitThreadIds = new Set(
    explicitList.map((d) => String(d.threadId || '').trim()).filter(Boolean),
  );

  let threadList;
  if (Array.isArray(threads)) {
    threadList = threads;
  } else if (resolved.scopeKey) {
    const scopeSeqCache = new Map();
    threadList = Object.values(reg.threads || {})
      .filter((t) => t && !t.archived && isSameScopeKey(t.workspaceKey, resolved.scopeKey))
      .map((t) => decorateThreadRecord(t, reg, scopeSeqCache));
  } else {
    threadList = [];
  }

  const autoList = [];
  for (const t of threadList) {
    if (!t || t.archived || isTaskDossierRefreshThread(t)) continue;
    if (resolved.scopeKey && t.workspaceKey && !isSameScopeKey(t.workspaceKey, resolved.scopeKey)) {
      continue;
    }
    if (explicitThreadIds.has(t.threadId)) continue;

    // Auto watchdog stalled alert card (immediate board visibility even while Coordinator is busy)
    const wdSum = getThreadWatchdogSummary(reg, resolved.scopeKey || t.workspaceKey || '', t.threadId);
    if (wdSum && wdSum.stalled) {
      const fpStamp = String(wdSum.stallFingerprint || '').trim() || '__no_commit__';
      if (
        !isAutoDecisionDismissed(reg, {
          threadId: t.threadId,
          autoKind: 'watchdog_stalled',
          lastCommit: fpStamp,
        })
      ) {
        autoList.push(
          buildAutoWatchdogDecisionItem(t, wdSum, {
            scopeKey: resolved.scopeKey,
            projectId: resolved.projectId,
            locale,
          }),
        );
      }
      continue;
    }

    if (!t.worktreePath) continue;
    if (!t.git || t.git.exists === false) continue;
    if (t.runState !== 'RUN_STATE_IDLE' || Boolean(t.hasPendingBgTask) || t.bucket === 'working') {
      continue;
    }

    const aheadCount = Number(t.git.aheadCount) || 0;
    const dirtyCount = Number(t.git.dirtyCount) || 0;
    const merged = Boolean(t.git.merged);

    let autoKind = '';
    if (aheadCount > 0 && !merged && dirtyCount === 0) {
      autoKind = 'worktree_merge_ready';
    } else if (isArchivableWorktreeThread(t)) {
      autoKind = 'worktree_archive_ready';
    }
    if (!autoKind) continue;

    const commitStamp = String(t.git.lastCommit || '').trim() || '__no_commit__';
    if (isAutoDecisionDismissed(reg, { threadId: t.threadId, autoKind, lastCommit: commitStamp })) {
      continue;
    }
    if (
      autoKind === 'worktree_merge_ready' &&
      hasResolvedExplicitDecisionForCommit(reg, {
        scopeKey: resolved.scopeKey || t.workspaceKey || '',
        threadId: t.threadId,
        lastCommit: commitStamp,
      })
    ) {
      continue;
    }

    autoList.push(
      buildAutoWorktreeDecisionItem(t, {
        autoKind,
        scopeKey: resolved.scopeKey,
        projectId: resolved.projectId,
        locale,
      }),
    );
  }

  autoList.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return [...explicitList, ...autoList];
}

export async function executeDecisionAction(params = {}) {
  const decisionId = String(params.decisionId || '').trim();
  const optionId = String(params.optionId || '').trim();
  const requestedAction = String(params.action || '').trim();
  const requestedThreadId = String(params.threadId || '').trim();
  const requestedAutoKind = String(params.autoKind || '').trim();
  const requestedLastCommit = String(params.lastCommit || '').trim();
  const requestedMessage = String(params.message || '').trim();
  const requestedCustomMessage = String(params.customMessage ?? params.customReply ?? '').trim();
  const requestedLabel = String(params.label || '').trim();
  const requestedSummary = String(params.summary || '').trim();

  const callerWsPath = String(params.workspacePath || params.workspace || '').trim();
  const callerWsKey = String(params.workspaceKey || '').trim();
  const callerCoordId = String(params.coordinatorId || '').trim();
  const callerConvId = String(params.conversationId || '').trim();
  const rawCallerProjId = String(params.projectId || '').trim();
  const callerProjId =
    rawCallerProjId && rawCallerProjId !== 'outside-of-project' ? rawCallerProjId : '';
  const hasCallerScope = Boolean(
    callerWsPath || callerWsKey || callerCoordId || callerConvId || rawCallerProjId,
  );

  const db = openStoreDb();
  const reg = { __isDbScopeContext: true, __db: db, coordinators: {} };
  assertNotRetiredCoordinator(reg, {
    coordinatorId: callerCoordId,
    conversationId: callerConvId,
  });

  const explicitDec = decisionId ? queryDecisionById(db, decisionId) : null;
  if (decisionId && /^dec-\d+$/i.test(decisionId) && !explicitDec) {
    throw new Error(`Decision not found: ${decisionId}`);
  }
  const matchedOption =
    explicitDec && optionId
      ? (explicitDec.options || []).find((o) => o && o.id === optionId) || null
      : null;

  const effectiveAction =
    VALID_EXECUTE_DECISION_ACTIONS.has(requestedAction)
      ? requestedAction
      : requestedCustomMessage
        ? 'custom_reply'
        : matchedOption?.action || (decisionId && !explicitDec && !optionId ? 'dismiss' : '');

  if (!VALID_EXECUTE_DECISION_ACTIONS.has(effectiveAction)) {
    throw new Error(`Unsupported or missing decision action: ${effectiveAction || '(empty)'}`);
  }

  const isCustomReply =
    effectiveAction === 'custom_reply' ||
    (effectiveAction === 'send_coordinator' && Boolean(requestedCustomMessage));
  const customInstructionText = isCustomReply ? requestedCustomMessage || requestedMessage : '';
  if (effectiveAction === 'custom_reply' && !customInstructionText) {
    throw new Error('`customMessage` is required for custom_reply decision action.');
  }
  if (isCustomReply && customInstructionText.length > MAX_DECISION_CUSTOM_MESSAGE_LENGTH) {
    throw new Error(
      `\`customMessage\` must not exceed ${MAX_DECISION_CUSTOM_MESSAGE_LENGTH} characters.`,
    );
  }

  // P1-1: Resolve canonical caller project scope FIRST (handling file:// URIs, worktrees,
  // and repo subdirs) before parsing threadId or auto-decision keys so project-local
  // `thr-NNN` / `#N` targets always bind inside the caller's scope before global lookup.
  let syncScope = null;
  let callerScope = null;
  if (hasCallerScope) {
    if (callerWsPath || callerCoordId || callerConvId || callerProjId) {
      callerScope = await resolveProjectScope({
        workspacePath: callerWsPath,
        conversationId: callerConvId || callerCoordId,
        coordinatorId: callerCoordId,
        projectId: callerProjId,
        reg,
      });
    }
    syncScope = resolveDecisionScopeSync(
      {
        workspacePath: callerWsPath,
        workspaceKey: callerScope?.scopeKey || callerWsKey,
        coordinatorId: callerCoordId,
        conversationId: callerConvId,
        projectId: callerProjId,
        threadId: requestedThreadId,
      },
      reg,
    );
    if (syncScope.crossProjectThreadId) {
      throw new Error(
        `Cross-project access denied: thread "${syncScope.crossProjectThreadId}" belongs to a different project scope than "${syncScope.scopeKey}".`,
      );
    }
    if (syncScope.unresolvedLocalSeqRef) {
      throw new Error(
        syncScope.scopeKey
          ? `Thread not found in project scope "${syncScope.scopeKey}": ${syncScope.unresolvedLocalSeqRef}`
          : `Project scope is required when referencing a thread by project-local sequence "${syncScope.unresolvedLocalSeqRef}".`,
      );
    }
    if ((!callerScope || !callerScope.scopeKey) && (callerWsKey || syncScope?.scopeKey)) {
      const normCallerKey = normalizeScopeKeyForMatch(callerWsKey || syncScope?.scopeKey);
      callerScope = { scopeKey: normCallerKey, projectId: callerProjId || syncScope?.projectId || '' };
    }
    if (!callerScope?.scopeKey) {
      throw new Error('Unable to resolve project scope for decision action (fail-closed).');
    }
  }

  const resolvedCallerScopeKey = callerScope?.scopeKey || callerWsKey || syncScope?.scopeKey || '';
  const parsedAuto = !explicitDec
    ? parseAutoDismissTarget(
        {
          decisionId,
          threadId: requestedThreadId,
          autoKind: requestedAutoKind,
          lastCommit: requestedLastCommit,
          workspaceKey: resolvedCallerScopeKey,
          workspacePath: callerWsPath,
          coordinatorId: callerCoordId,
          conversationId: callerConvId,
          projectId: callerProjId,
        },
        {},
        reg,
      )
    : null;
  if (parsedAuto?.crossProjectThreadId) {
    throw new Error(
      `Cross-project access denied: thread "${parsedAuto.crossProjectDisplayId || parsedAuto.crossProjectThreadId}" belongs to a different project scope than "${resolvedCallerScopeKey || parsedAuto.callerScopeKey}".`,
    );
  }
  if (parsedAuto?.unresolvedLocalRef) {
    throw new Error(
      resolvedCallerScopeKey
        ? `Thread not found in project scope "${resolvedCallerScopeKey}": ${parsedAuto.unresolvedLocalRef}`
        : `Project scope is required when referencing a thread by project-local ID "${parsedAuto.unresolvedLocalRef}".`,
    );
  }

  const targetThreadId =
    explicitDec?.threadId || syncScope?.threadId || parsedAuto?.threadId || requestedThreadId || '';
  const effectiveLabel = requestedLabel || matchedOption?.label || '';
  const targetThreadRec = targetThreadId ? findThreadInRegistry(reg, targetThreadId) : null;

  if (hasCallerScope) {
    if (explicitDec?.workspaceKey && !isSameScopeKey(explicitDec.workspaceKey, callerScope.scopeKey)) {
      throw new Error(
        `Cross-project access denied: decision "${explicitDec.id}" belongs to a different project scope than "${callerScope.scopeKey}".`,
      );
    }
    if (
      targetThreadRec?.workspaceKey &&
      !isSameScopeKey(targetThreadRec.workspaceKey, callerScope.scopeKey)
    ) {
      throw new Error(
        `Cross-project access denied: thread "${getThreadDisplayId(targetThreadRec) || targetThreadRec.threadId}" belongs to a different project scope than "${callerScope.scopeKey}".`,
      );
    }
    if (
      !explicitDec &&
      parsedAuto?.workspaceKey &&
      !isSameScopeKey(parsedAuto.workspaceKey, callerScope.scopeKey)
    ) {
      throw new Error(
        `Cross-project access denied: auto decision "${decisionId || parsedAuto.threadLocalId || parsedAuto.threadId}" belongs to a different project scope than "${callerScope.scopeKey}".`,
      );
    }
    // Fail-closed on explicit conflicting projectId even when workspacePath matches
    if (callerProjId) {
      const decProjId =
        explicitDec?.projectId && explicitDec.projectId !== 'outside-of-project'
          ? String(explicitDec.projectId).trim()
          : '';
      if (decProjId && decProjId !== callerProjId) {
        throw new Error(
          `Cross-project access denied: decision "${explicitDec.id}" belongs to a different project than "${callerProjId}".`,
        );
      }
      const thrProjId =
        targetThreadRec?.projectId && targetThreadRec.projectId !== 'outside-of-project'
          ? String(targetThreadRec.projectId).trim()
          : '';
      if (thrProjId && thrProjId !== callerProjId) {
        throw new Error(
          `Cross-project access denied: thread "${getThreadDisplayId(targetThreadRec) || targetThreadRec.threadId}" belongs to a different project than "${callerProjId}".`,
        );
      }
      const targetScopeKey =
        explicitDec?.workspaceKey || targetThreadRec?.workspaceKey || parsedAuto?.workspaceKey || '';
      const targetScopeCoord = targetScopeKey
        ? lookupCoordinatorForScope(reg, { scopeKey: targetScopeKey })
        : null;
      const coordProjId =
        targetScopeCoord?.projectId && targetScopeCoord.projectId !== 'outside-of-project'
          ? String(targetScopeCoord.projectId).trim()
          : '';
      if (coordProjId && coordProjId !== callerProjId) {
        throw new Error(
          `Cross-project access denied: decision "${explicitDec?.id || decisionId || targetThreadId}" belongs to a different project than "${callerProjId}".`,
        );
      }
    }
  }

  if (effectiveAction === 'dismiss') {
    if (explicitDec && (explicitDec.status === 'resolved' || explicitDec.status === 'dismissed')) {
      return {
        ok: false,
        alreadyResolved: true,
        reason: 'already_resolved',
        error: `Decision "${explicitDec.id}" has already been ${explicitDec.status}.`,
        action: 'dismiss',
        decisionId: explicitDec.id,
        decision: cloneDecisionRecord(explicitDec),
      };
    }
    const dismissTarget = explicitDec
      ? explicitDec.id
      : {
          decisionId,
          threadId: targetThreadId,
          autoKind: requestedAutoKind || parsedAuto?.autoKind || '*',
          lastCommit: requestedLastCommit || parsedAuto?.lastCommit || '',
          workspaceKey: explicitDec?.workspaceKey || resolvedCallerScopeKey || parsedAuto?.workspaceKey || '',
        };
    const dismissSource =
      String(params.dismissedBy || '').trim() ||
      (optionId || matchedOption ? 'board_option' : 'board_dismiss_btn');
    const res = dismissDecision(dismissTarget, {
      ...(resolvedCallerScopeKey ? { expectedScopeKey: resolvedCallerScopeKey } : {}),
      ...(callerCoordId ? { coordinatorId: callerCoordId } : {}),
      ...(callerConvId ? { conversationId: callerConvId } : {}),
      ...(callerProjId ? { projectId: callerProjId } : {}),
      dismissedBy: dismissSource,
      ...(optionId || matchedOption?.id ? { optionId: optionId || matchedOption.id } : {}),
      ...(effectiveLabel ? { optionLabel: effectiveLabel } : {}),
    });
    if (res?.alreadyResolved) {
      return {
        ok: false,
        alreadyResolved: true,
        reason: 'already_resolved',
        error: `Decision "${explicitDec?.id || decisionId}" has already been handled.`,
        action: 'dismiss',
        decisionId: explicitDec?.id || decisionId,
        decision: res.decision || null,
      };
    }
    return {
      ok: true,
      action: 'dismiss',
      decisionId: decisionId || res.key || '',
      dismissed: true,
      result: res,
    };
  }

  if (effectiveAction === 'archive_thread') {
    if (!targetThreadId) {
      throw new Error('`threadId` is required for archive_thread decision action.');
    }
    const claimToken = randomUUID();
    let explicitClaimed = false;
    if (explicitDec) {
      const claimRes = claimExplicitDecision(explicitDec.id, claimToken, {
        coordinatorId: callerCoordId,
        conversationId: callerConvId,
        expectedScopeKey: callerScope?.scopeKey || '',
      });
      if (!claimRes.claimed) {
        return {
          ok: false,
          ...(claimRes.reason === 'already_resolved' ? { alreadyResolved: true } : { inProgress: true }),
          reason: claimRes.reason,
          error:
            claimRes.reason === 'already_resolved'
              ? `Decision "${explicitDec.id}" has already been handled.`
              : `Decision "${explicitDec.id}" is already in progress.`,
          action: 'archive_thread',
          decisionId: explicitDec.id,
          decision: claimRes.decision,
        };
      }
      explicitClaimed = true;
    }

    const archiveScopeOpts = hasCallerScope
      ? {
          workspacePath: callerWsPath,
          workspaceKey: callerWsKey || callerScope?.scopeKey || '',
          coordinatorId: callerCoordId,
          conversationId: callerConvId,
          projectId: rawCallerProjId,
        }
      : explicitDec?.workspaceKey || parsedAuto?.workspaceKey
        ? { workspaceKey: explicitDec?.workspaceKey || parsedAuto?.workspaceKey }
        : {};
    let archiveResult;
    try {
      archiveResult = await archiveThread(targetThreadId, {
        removeWorktree: true,
        forceWorktree: false,
        deleteBranch: true,
        ...archiveScopeOpts,
      });
    } catch (err) {
      if (explicitClaimed) releaseExplicitDecisionClaim(explicitDec.id, claimToken);
      throw err;
    }
    let resolvedDecision = null;
    if (explicitDec) {
      resolvedDecision = resolveDecision({
        decisionId: explicitDec.id,
        optionId: optionId || matchedOption?.id || '',
        optionLabel: effectiveLabel,
        claimToken,
        threadLastCommit: targetThreadRec?.git?.lastCommit || '',
      });
    }
    return {
      ok: true,
      action: 'archive_thread',
      decisionId: explicitDec?.id || decisionId,
      threadId: archiveResult.threadId || targetThreadId,
      archiveResult,
      decision: resolvedDecision,
    };
  }

  // effectiveAction === 'send_coordinator' || effectiveAction === 'custom_reply'
  const threadRec = targetThreadRec;
  const scope = await resolveProjectScope({
    workspacePath: callerWsPath,
    conversationId: callerConvId,
    coordinatorId: callerCoordId || explicitDec?.coordinatorId || threadRec?.coordinatorId || '',
    projectId: callerProjId || explicitDec?.projectId || threadRec?.projectId || '',
    reg,
  });

  const effectiveScopeKey =
    explicitDec?.workspaceKey ||
    threadRec?.workspaceKey ||
    parsedAuto?.workspaceKey ||
    callerScope?.scopeKey ||
    scope.scopeKey ||
    '';
  if (isCustomReply && !effectiveScopeKey) {
    throw new Error('Unable to resolve project scope for custom_reply decision action (fail-closed).');
  }
  const targetCoordId = resolveTargetCoordinatorId({
    coordinatorId:
      callerCoordId ||
      explicitDec?.coordinatorId ||
      threadRec?.coordinatorId ||
      '',
    conversationId: callerConvId,
    scopeKey: effectiveScopeKey,
    workspacePath: callerWsPath || scope.baseDir || '',
    projectId: callerProjId || explicitDec?.projectId || threadRec?.projectId || scope.projectId || '',
    reg,
  });

  if (!targetCoordId) {
    throw new Error('No active Coordinator conversation found for this project.');
  }

  const locale = resolveAppLocale();
  const coordRecord = lookupCoordinatorForScope(reg, {
    scopeKey: effectiveScopeKey,
    workspacePath: callerWsPath || scope.baseDir || '',
    projectId: callerProjId || explicitDec?.projectId || scope.projectId || '',
    conversationId: targetCoordId,
  });
  const targetProjectId =
    coordRecord?.projectId ||
    explicitDec?.projectId ||
    threadRec?.projectId ||
    scope.projectId ||
    '';

  const resolvedAutoKind =
    requestedAutoKind ||
    (parsedAuto?.autoKind && parsedAuto.autoKind !== '*' ? parsedAuto.autoKind : '') ||
    (threadRec?.git?.merged === true ? 'worktree_archive_ready' : 'worktree_merge_ready');
  const effectiveAutoCommit = String(
    requestedLastCommit || parsedAuto?.lastCommit || threadRec?.git?.lastCommit || '',
  ).trim();
  const wdScopeForDecision =
    !explicitDec && threadRec && resolvedAutoKind === 'watchdog_stalled'
      ? queryWatchdogStateByScope(db, effectiveScopeKey || threadRec.workspaceKey || '')
      : null;
  const wdCtx = wdScopeForDecision
    ? { watchdogState: { [wdScopeForDecision.scopeKey]: wdScopeForDecision } }
    : reg;
  const autoFallback =
    !explicitDec && threadRec && VALID_AUTO_KINDS.has(resolvedAutoKind)
      ? resolvedAutoKind === 'watchdog_stalled'
        ? buildAutoWatchdogDecisionItem(
            threadRec,
            getThreadWatchdogSummary(wdCtx, effectiveScopeKey || threadRec.workspaceKey || '', threadRec.threadId) || {
              stallFingerprint: effectiveAutoCommit,
              stallReason: 'no_progress_running',
              stalledDurationMs: 0,
            },
            {
              scopeKey: effectiveScopeKey,
              projectId: targetProjectId,
              locale,
            },
          )
        : buildAutoWorktreeDecisionItem(threadRec, {
            autoKind: resolvedAutoKind,
            scopeKey: effectiveScopeKey,
            projectId: targetProjectId,
            locale,
          })
      : null;

  const decisionTitle = sanitizeSingleLineProtocolField(
    explicitDec?.title || autoFallback?.title || String(params.title || '').trim() || '',
    180,
  );
  const decisionSummary = sanitizeSingleLineProtocolField(
    explicitDec?.summary || autoFallback?.summary || requestedSummary || '',
    400,
  );
  const safeEffectiveLabel = sanitizeSingleLineProtocolField(effectiveLabel, 80);
  const actionInstruction = isCustomReply
    ? customInstructionText
    : requestedMessage ||
      matchedOption?.message ||
      (locale === 'en'
        ? `User selected "${safeEffectiveLabel || 'Confirm'}"${decisionTitle ? ` for "${decisionTitle}"` : ''}.`
        : `用户选择了「${safeEffectiveLabel || '确认'}」${decisionTitle ? `（${decisionTitle}）` : ''}，请按此执行。`);

  const headerLine = isCustomReply
    ? locale === 'en'
      ? `[BOARD_DECISION_CUSTOM_REPLY] User submitted a custom instruction for a pending decision on the APT board:`
      : locale === 'zh-TW'
        ? `[BOARD_DECISION_CUSTOM_REPLY] 使用者在右側 APT 看板「待決策」區針對該決策提交了自訂指令：`
        : `[BOARD_DECISION_CUSTOM_REPLY] 用户在右侧 APT 看板「待决策」区针对该决策提交了自定义指令：`
    : locale === 'en'
      ? `[BOARD_DECISION] User acted on a pending decision from the APT board:`
      : `[BOARD_DECISION] 用户在右侧 APT 看板「待决策」区触发了快捷决策：`;
  const lines = [headerLine];
  if (explicitDec?.id) {
    lines.push(`- Decision ID: \`${explicitDec.id}\``);
  } else if (isCustomReply && (decisionId || autoFallback?.id)) {
    lines.push(`- Decision ID: \`${sanitizeSingleLineProtocolField(decisionId || autoFallback.id, 120)}\``);
  }
  const displayTargetTid = targetThreadRec ? getThreadDisplayId(targetThreadRec) : targetThreadId;
  if (targetThreadId) {
    const safeThreadTitle = sanitizeSingleLineProtocolField(threadRec?.title || '', 120);
    const safeThreadBranch = sanitizeSingleLineProtocolField(threadRec?.branch || '', 120);
    lines.push(
      `- Thread: \`${displayTargetTid}\`${safeThreadTitle ? ` (${safeThreadTitle})` : ''}${safeThreadBranch ? ` | Branch: \`${safeThreadBranch}\`` : ''}`,
    );
  }
  if (decisionTitle) lines.push(`- Topic: ${decisionTitle}`);
  if (decisionSummary && isCustomReply) lines.push(`- Summary: ${decisionSummary}`);
  if (!isCustomReply && safeEffectiveLabel) lines.push(`- Selected Option: **${safeEffectiveLabel}**`);
  if (isCustomReply) {
    lines.push('- Custom Instruction:');
    lines.push(formatQuotedCustomInstruction(actionInstruction));
  } else {
    lines.push(`- Instruction: ${actionInstruction}`);
  }
  const fullMessage = lines.join('\n');
  const customLabel =
    locale === 'en' ? 'Custom Instruction' : locale === 'zh-TW' ? '自訂指令' : '自定义指令';
  const sendTitle = isCustomReply
    ? displayTargetTid
      ? `[Decision ${displayTargetTid}] ${customLabel}`
      : `[Decision] ${customLabel}`
    : displayTargetTid
      ? `[Decision ${displayTargetTid}] ${safeEffectiveLabel || decisionTitle || 'Action'}`
      : `[Decision] ${safeEffectiveLabel || decisionTitle || 'Action'}`;

  // Atomic idempotent claim BEFORE sending to Coordinator (prevents double-click / concurrent duplicate delivery)
  const claimToken = randomUUID();
  let explicitClaimed = false;
  let autoClaimKey = '';
  if (explicitDec) {
    const claimRes = claimExplicitDecision(explicitDec.id, claimToken, {
      coordinatorId: callerCoordId,
      conversationId: callerConvId,
      expectedScopeKey: callerScope?.scopeKey || '',
    });
    if (!claimRes.claimed) {
      return {
        ok: false,
        ...(claimRes.reason === 'already_resolved' ? { alreadyResolved: true } : { inProgress: true }),
        reason: claimRes.reason,
        error:
          claimRes.reason === 'already_resolved'
            ? `Decision "${explicitDec.id}" has already been handled.`
            : `Decision "${explicitDec.id}" is already in progress.`,
        action: isCustomReply ? 'custom_reply' : 'send_coordinator',
        decisionId: explicitDec.id,
        decision: claimRes.decision,
      };
    }
    explicitClaimed = true;
  } else if (targetThreadId) {
    const commitKey = effectiveAutoCommit || '__no_commit__';
    autoClaimKey = `${targetThreadId}:${resolvedAutoKind}:${commitKey}`;
    const autoClaimRes = claimAutoDecision(autoClaimKey, claimToken, {
      threadId: targetThreadId,
      autoKind: resolvedAutoKind,
      lastCommit: commitKey,
      coordinatorId: callerCoordId,
      conversationId: callerConvId,
    });
    if (!autoClaimRes.claimed) {
      return {
        ok: false,
        ...(autoClaimRes.reason === 'already_resolved'
          ? { alreadyResolved: true }
          : { inProgress: true }),
        reason: autoClaimRes.reason,
        error:
          autoClaimRes.reason === 'already_resolved'
            ? `Auto decision hint for "${displayTargetTid || targetThreadId}" has already been handled.`
            : `Auto decision hint for "${displayTargetTid || targetThreadId}" is already in progress.`,
        action: isCustomReply ? 'custom_reply' : 'send_coordinator',
        decisionId: decisionId || autoFallback?.id || '',
        threadId: targetThreadId,
      };
    }
  }

  try {
    await invokeAgentApiSend({
      conversationId: targetCoordId,
      message: fullMessage,
      title: sendTitle,
      projectId: targetProjectId,
      timeoutMs: 12000,
    });
  } catch (err) {
    if (targetProjectId && !err.isTimeout && err.code !== 'ENOENT') {
      try {
        await invokeAgentApiSend({
          conversationId: targetCoordId,
          message: fullMessage,
          title: sendTitle,
          projectId: '',
          timeoutMs: 10000,
        });
      } catch (retryErr) {
        if (explicitClaimed) releaseExplicitDecisionClaim(explicitDec.id, claimToken);
        if (autoClaimKey) releaseAutoDecisionClaim(autoClaimKey, claimToken);
        throw retryErr;
      }
    } else {
      if (explicitClaimed) releaseExplicitDecisionClaim(explicitDec.id, claimToken);
      if (autoClaimKey) releaseAutoDecisionClaim(autoClaimKey, claimToken);
      throw err;
    }
  }

  let resolvedDecision = null;
  let autoResult = null;
  if (explicitDec) {
    resolvedDecision = resolveDecision({
      decisionId: explicitDec.id,
      optionId: isCustomReply ? 'custom_reply' : optionId || matchedOption?.id || '',
      optionLabel: isCustomReply ? customLabel : safeEffectiveLabel,
      claimToken,
      threadLastCommit: threadRec?.git?.lastCommit || '',
      ...(isCustomReply ? { customMessage: customInstructionText } : {}),
    });
  } else if (targetThreadId) {
    autoResult = dismissDecision({
      threadId: targetThreadId,
      autoKind: resolvedAutoKind,
      lastCommit: effectiveAutoCommit,
      workspaceKey: effectiveScopeKey,
      resolution: isCustomReply ? 'custom_reply' : 'send_coordinator',
      dismissedBy: String(params.dismissedBy || '').trim() || 'auto_dismiss',
      ...(optionId ? { optionId } : {}),
      ...(safeEffectiveLabel ? { optionLabel: safeEffectiveLabel } : {}),
      ...(isCustomReply ? { customMessage: customInstructionText } : {}),
    });
    if (autoClaimKey) releaseAutoDecisionClaim(autoClaimKey, claimToken);
  }

  return {
    ok: true,
    action: isCustomReply ? 'custom_reply' : 'send_coordinator',
    decisionId: explicitDec?.id || decisionId,
    coordinatorId: targetCoordId,
    threadId: targetThreadId,
    ...(isCustomReply ? { customMessage: customInstructionText } : {}),
    decision: resolvedDecision,
    ...(autoResult ? { autoResult } : {}),
  };
}

const batchArchiveInFlight = new Set(); // `${stateDir}|${scopeKey}`
const batchArchiveRecent = new Map(); // `${stateDir}|${scopeKey}` -> { at, sig }
const BATCH_ARCHIVE_COOLDOWN_MS = 3500;

function parseBatchArchiveThreadIds(rawThreadIds) {
  if (rawThreadIds === undefined || rawThreadIds === null || rawThreadIds === '') {
    return { hasSubset: false, ids: [] };
  }
  if (Array.isArray(rawThreadIds)) {
    return {
      hasSubset: true,
      ids: rawThreadIds.map((x) => String(x || '').trim()).filter(Boolean),
    };
  }
  if (typeof rawThreadIds === 'string') {
    const trimmed = rawThreadIds.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return {
            hasSubset: true,
            ids: parsed.map((x) => String(x || '').trim()).filter(Boolean),
          };
        }
      } catch {
        // Fall back to comma-separated parsing
      }
    }
    return {
      hasSubset: true,
      ids: trimmed.split(',').map((s) => s.trim()).filter(Boolean),
    };
  }
  throw new Error('Invalid threadIds parameter.');
}

async function refreshArchivableCandidateState(
  t,
  { reg, coordRecord, scope, hasLiveLs = false } = {},
) {
  const candEngine = getThreadEngineType(t);
  const isCandExternal = candEngine === 'codex' || candEngine === 'claude';
  const cliAdapter =
    candEngine === 'claude'
      ? getDefaultClaudeAdapter()
      : candEngine === 'codex'
        ? getDefaultCodexAdapter()
        : null;
  let liveArchived = Boolean(t.archived);
  let liveRunState = String(t.runState || '').trim();
  if (isCandExternal) {
    // External CLI threads run outside Antigravity LS; never probe LS with "codex:"/"claude:" IDs.
    const inFlightRunning =
      candEngine === 'claude'
        ? claudeSendInFlightThreads.has(t.threadId) || isClaudeThreadProcessRunning(t)
        : codexSendInFlightThreads.has(t.threadId) || isCodexThreadProcessRunning(t);
    const cliRunning = !liveArchived && !t.canceledAt && inFlightRunning;
    liveRunState = cliRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE';
  } else if (hasLiveLs && t.conversationId) {
    const liveRes = await getConversation(t.conversationId, 1500).catch(() => null);
    const conv = liveRes?.conversation || liveRes;
    if (conv?.annotations?.archived === true) {
      liveArchived = true;
    }
    if (conv?.state?.runState) {
      liveRunState = String(conv.state.runState).trim();
    } else {
      // Fail-closed: never fall back to cached RUN_STATE_IDLE when live LS fails or omits state.runState
      liveRunState = 'RUN_STATE_UNSPECIFIED';
    }
  }
  const liveAct =
    isCandExternal && cliAdapter
      ? cliAdapter.peekActivity(t, { runState: liveRunState })
      : peekLiveActivity(t.conversationId, {
          runState: liveRunState,
          canceledAt: t.canceledAt || '',
          bgTasksKilledAt: t.bgTasksKilledAt || '',
        });
  const hasTranscript = Number.isInteger(liveAct?.lastStepIndex) && liveAct.lastStepIndex >= 0;
  const effectivePendingBg = hasTranscript
    ? Boolean(liveAct.hasPendingBgTask)
    : Boolean(t.hasPendingBgTask);
  const rawNeedsUserAction = Boolean(liveAct?.needsUserAction);
  const effectiveNeedsUserAction = hasTranscript
    ? rawNeedsUserAction && t.acknowledgedStepIndex !== liveAct.lastStepIndex
    : Boolean(t.needsUserAction);
  const bucketState = computeThreadBucket(
    { ...t, archived: liveArchived, runState: liveRunState },
    { ...liveAct, hasPendingBgTask: effectivePendingBg, needsUserAction: rawNeedsUserAction },
  );
  const effectiveBucket =
    !hasTranscript && t.bucket === 'working' ? 'working' : bucketState.bucket;
  const effectiveWaitingReason =
    !hasTranscript && t.waitingReason === 'confirm' ? 'confirm' : bucketState.waitingReason;
  let liveGit = t.git || null;
  if (t.worktreePath && existsSync(join(t.worktreePath, '.git'))) {
    liveGit = await inspectWorktreeGit(t.worktreePath, {
      baseRef: t.baseRef,
      defaultBranch: resolveThreadCoordDefaultBranch(t, reg),
      repoRoot: t.repoRoot || coordRecord?.repoRoot || scope?.baseDir || '',
    });
  } else if (
    t.worktreePath &&
    t.repoRoot &&
    existsSync(join(t.repoRoot, '.git')) &&
    !existsSync(t.worktreePath)
  ) {
    liveGit = { ...(t.git || {}), exists: false };
  }
  return {
    ...t,
    archived: liveArchived,
    runState: liveRunState,
    hasPendingBgTask: effectivePendingBg,
    needsUserAction: effectiveNeedsUserAction,
    bucket: effectiveBucket,
    waitingReason: effectiveWaitingReason,
    git: liveGit,
  };
}

function buildBatchArchiveCoordinatorPrompt({ items, repoDisplay, coordinatorId, locale }) {
  const loc = locale === 'zh-CN' || locale === 'zh-TW' ? locale : 'en';
  const safeRepo = sanitizeSingleLineProtocolField(repoDisplay || '', 260);
  const safeCoordId = sanitizeSingleLineProtocolField(coordinatorId || '', 120);
  const count = items.length;
  const itemLines = items.map((item, idx) => {
    const num = idx + 1;
    const safeId = sanitizeSingleLineProtocolField(item.displayId || item.threadId, 80);
    const safeTitle = sanitizeSingleLineProtocolField(item.title || safeId, 120);
    const safeBranch = sanitizeSingleLineProtocolField(item.branch || '', 120);
    const isCherry = item.mergeMethod === 'cherry-pick';
    if (loc === 'zh-CN') {
      const statusText = isCherry ? '干净且已 cherry-pick 合入' : '干净且已合入';
      return `  ${num}. \`${safeId}\`（${safeTitle}）${safeBranch ? ` | 分支: \`${safeBranch}\`` : ''} | 状态: ${statusText}`;
    }
    if (loc === 'zh-TW') {
      const statusText = isCherry ? '乾淨且已 cherry-pick 合併' : '乾淨且已合併';
      return `  ${num}. \`${safeId}\`（${safeTitle}）${safeBranch ? ` | 分支: \`${safeBranch}\`` : ''} | 狀態: ${statusText}`;
    }
    const statusText = isCherry ? 'clean & cherry-picked' : 'clean & merged';
    return `  ${num}. \`${safeId}\` (${safeTitle})${safeBranch ? ` | Branch: \`${safeBranch}\`` : ''} | Status: ${statusText}`;
  });

  const wsArg = safeRepo ? `, workspacePath="${safeRepo}"` : '';
  const coordArg = safeCoordId ? `, coordinatorId="${safeCoordId}"` : '';
  if (loc === 'zh-CN') {
    return {
      sendTitle: `[看板操作] 批量归档 ${count} 个可归档 Worktree`,
      message: [
        '[BOARD_ACTION] 用户已在 APT 看板点击并确认「一键归档」以下已通过服务端实时校验的干净且已合入 Worktree：',
        safeRepo ? `- 项目工作区: \`${safeRepo}\`` : '',
        `- 待归档工作线程（共 ${count} 个）：`,
        ...itemLines,
        '- 执行要求：',
        '  1. 用户已在看板明确确认归档以上已完成合入且干净的 Worktree 线程。',
        `  2. 请直接逐一调用 \`archive_thread(threadId="<id>", removeWorktree: true, deleteBranch: true${coordArg}${wsArg})\` 清理上述线程及其隔离 Worktree 和分支（切勿归档未列入清单、脏目录或未合入的线程）。`,
        '  3. 全部处理完成后向用户简洁汇报已归档线程编号与清理结果。',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }
  if (loc === 'zh-TW') {
    return {
      sendTitle: `[看板操作] 批次封存 ${count} 個可封存 Worktree`,
      message: [
        '[BOARD_ACTION] 使用者已在 APT 看板點擊並確認「一鍵歸檔」以下已通過後端即時校驗的乾淨且已合併 Worktree：',
        safeRepo ? `- 專案工作區: \`${safeRepo}\`` : '',
        `- 待封存工作執行緒（共 ${count} 個）：`,
        ...itemLines,
        '- 執行要求：',
        '  1. 使用者已在看板明確確認封存以上已完成合併且乾淨的 Worktree 執行緒。',
        `  2. 請直接逐一呼叫 \`archive_thread(threadId="<id>", removeWorktree: true, deleteBranch: true${coordArg}${wsArg})\` 清理上述執行緒與隔離 Worktree 及分支（切勿封存未列入清單、髒目錄或未合併的執行緒）。`,
        '  3. 全部處理完成後向使用者簡潔回報已封存執行緒編號與清理結果。',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }
  return {
    sendTitle: `[Board] Archive ${count} ready worktree${count === 1 ? '' : 's'}`,
    message: [
      '[BOARD_ACTION] The user confirmed one-click batch archiving of clean, merged Worktrees on the APT board:',
      safeRepo ? `- Project Workspace: \`${safeRepo}\`` : '',
      `- Verified Archivable Worktrees (${count}):`,
      ...itemLines,
      '- Instructions:',
      '  1. The user has already confirmed archiving these clean, merged Worktree threads on the board.',
      `  2. Call \`archive_thread(threadId="<id>", removeWorktree: true, deleteBranch: true${coordArg}${wsArg})\` one by one for each verified thread listed above (do NOT archive any unlisted, dirty, or unmerged thread).`,
      '  3. Summarize the archived thread IDs and cleanup results back to the user.',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/**
 * Normalize and fail-closed validate raw scope parameters for board/coordinator write routes.
 */
export function parseAndValidateRawScopeInputs(input = {}, actionLabel = 'this operation') {
  const rawWsPath = String(input.workspacePath || input.workspace || '').trim();
  const rawWsKey = String(input.scopeKey || input.workspaceKey || '').trim();
  const rawCoordId = String(input.coordinatorId || '').trim();
  const rawConvId = String(input.conversationId || '').trim();
  const rawProjId =
    input.projectId && input.projectId !== 'outside-of-project'
      ? String(input.projectId).trim()
      : '';

  if (
    rawWsKey === '*' ||
    rawWsKey === '__proto__' ||
    rawWsKey === 'constructor' ||
    rawWsKey === 'prototype' ||
    (!rawWsPath && !rawWsKey && !rawCoordId && !rawConvId && !rawProjId)
  ) {
    throw new Error(`Project scope is required for ${actionLabel} (fail-closed).`);
  }

  return { rawWsPath, rawWsKey, rawCoordId, rawConvId, rawProjId };
}

/**
 * Authorize a resolved (or candidate) project scope and active Coordinator against
 * retired sessions, cross-project mismatches, and missing Coordinator bindings.
 */
export async function finalizeAuthorizedCoordinatorScope({
  reg = null,
  scope = null,
  rawWsPath = '',
  rawWsKey = '',
  rawCoordId = '',
  rawConvId = '',
  rawProjId = '',
  rejectWorkerTarget = false,
  actionLabel = 'this operation',
} = {}) {
  const activeReg =
    reg || {
      __isDbScopeContext: true,
      __db: openStoreDb(),
      coordinators: {},
      threads: {},
      tasks: {},
    };
  const isDbCtx = Boolean(activeReg?.__isDbScopeContext);
  const db = isDbCtx ? activeReg.__db || openStoreDb() : null;
  assertNotRetiredCoordinator(activeReg, {
    coordinatorId: rawCoordId,
    conversationId: rawConvId,
  });

  let resolvedScope =
    scope ||
    (await resolveProjectScope({
      workspacePath: rawWsPath,
      conversationId: rawConvId || rawCoordId,
      coordinatorId: rawCoordId,
      projectId: rawProjId,
      reg: activeReg,
    }));

  if (!resolvedScope.scopeKey && rawWsKey) {
    const matchedCoord = lookupCoordinatorForScope(activeReg, { scopeKey: rawWsKey });
    if (matchedCoord) {
      resolvedScope = await resolveProjectScope({
        workspacePath: matchedCoord.repoRoot || matchedCoord.workspacePath || '',
        coordinatorId: matchedCoord.conversationId || '',
        projectId: matchedCoord.projectId || '',
        reg: activeReg,
      });
    } else {
      const normKey = normalizeScopeKeyForMatch(rawWsKey);
      if (normKey) {
        resolvedScope = { ...resolvedScope, scopeKey: normKey };
      }
    }
  }
  if (rawWsKey && resolvedScope.scopeKey && !isSameScopeKey(rawWsKey, resolvedScope.scopeKey)) {
    throw new Error(
      `Cross-project access denied: workspaceKey "${rawWsKey}" belongs to a different project scope than "${resolvedScope.scopeKey}".`,
    );
  }
  if (!resolvedScope.scopeKey) {
    throw new Error(`Unable to resolve project scope for ${actionLabel} (fail-closed).`);
  }

  assertCoordinatorScopeForMemoryWrite(activeReg, resolvedScope.scopeKey, {
    coordinatorId: rawCoordId,
    conversationId: rawConvId,
  });
  if (rawConvId) {
    const convThread = isDbCtx
      ? queryThreadByConversationId(db, rawConvId, { includeTaskPrompt: false })
      : Object.values(activeReg.threads || {}).find((t) => t?.conversationId === rawConvId);
    if (convThread?.workspaceKey && !isSameScopeKey(convThread.workspaceKey, resolvedScope.scopeKey)) {
      throw new Error(
        `Cross-project access denied: conversation "${rawConvId}" belongs to a different project scope than "${resolvedScope.scopeKey}".`,
      );
    }
  }
  if (rawProjId) {
    const projCoord = isDbCtx
      ? queryCoordinatorByProjectId(db, rawProjId)?.coordinator || null
      : Object.values(activeReg.coordinators || {}).find(
          (c) => c?.projectId === rawProjId && c?.key,
        );
    if (projCoord?.key && !isSameScopeKey(projCoord.key, resolvedScope.scopeKey)) {
      throw new Error(
        `Cross-project access denied: project "${rawProjId}" belongs to a different scope than "${resolvedScope.scopeKey}".`,
      );
    }
    if (!projCoord) {
      const hasForeignScope = isDbCtx
        ? queryDistinctScopesByProjectIdInDb(db, rawProjId).some(
            (wk) => wk && !isSameScopeKey(wk, resolvedScope.scopeKey),
          )
        : Boolean(
            Object.values(activeReg.threads || {}).find(
              (t) =>
                t?.projectId === rawProjId &&
                t.workspaceKey &&
                !isSameScopeKey(t.workspaceKey, resolvedScope.scopeKey),
            ) ||
              Object.values(activeReg.tasks || {}).find(
                (tk) =>
                  tk?.projectId === rawProjId &&
                  tk.workspaceKey &&
                  !isSameScopeKey(tk.workspaceKey, resolvedScope.scopeKey),
              ),
          );
      if (hasForeignScope) {
        throw new Error(
          `Cross-project access denied: project "${rawProjId}" belongs to a different scope than "${resolvedScope.scopeKey}".`,
        );
      }
    }
  }

  const coordRecord = lookupCoordinatorForScope(activeReg, {
    scopeKey: resolvedScope.scopeKey,
    workspacePath: rawWsPath || resolvedScope.baseDir || '',
    projectId: rawProjId || resolvedScope.projectId || '',
  });
  const registeredCoordId = String(coordRecord?.conversationId || '').trim();
  if (
    !coordRecord ||
    !registeredCoordId ||
    (coordRecord.key && !isSameScopeKey(coordRecord.key, resolvedScope.scopeKey))
  ) {
    throw new Error(
      'No active Coordinator conversation found for this project scope. Bind a Coordinator first.',
    );
  }
  if (rawCoordId && rawCoordId !== registeredCoordId) {
    throw new Error(
      `Target coordinator "${rawCoordId}" does not match the active Coordinator for this project scope.`,
    );
  }
  if (
    rawProjId &&
    coordRecord.projectId &&
    coordRecord.projectId !== 'outside-of-project' &&
    coordRecord.projectId !== rawProjId
  ) {
    throw new Error(
      `Cross-project access denied: project "${rawProjId}" does not match coordinator project "${coordRecord.projectId}".`,
    );
  }
  if (
    rejectWorkerTarget &&
    (isDbCtx
      ? Boolean(queryThreadByConversationId(db, registeredCoordId, { includeTaskPrompt: false }))
      : Object.values(activeReg.threads || {}).some((t) => t?.conversationId === registeredCoordId))
  ) {
    throw new Error(
      actionLabel === 'batch worktree archiving'
        ? 'Cannot send batch archive request to a Worker Thread conversation.'
        : `Cannot authorize ${actionLabel} from a Worker Thread conversation.`,
    );
  }
  assertNotRetiredCoordinator(activeReg, { coordinatorId: registeredCoordId });

  return {
    reg: activeReg,
    scope: resolvedScope,
    scopeKey: resolvedScope.scopeKey,
    coordRecord,
    registeredCoordId,
  };
}

/**
 * Validates scope/coordinator authority, re-verifies clean/merged/idle archivable worktrees,
 * enforces anti-reentrancy deduplication, and sends a structured [BOARD_ACTION] instruction
 * to the active Coordinator conversation.
 */
export async function requestBatchArchiveWorktreesToCoordinator({
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  projectId = '',
  coordinatorId = '',
  conversationId = '',
  threadIds = undefined,
  locale = '',
} = {}) {
  const { hasSubset, ids: requestedIds } = parseBatchArchiveThreadIds(threadIds);
  const rawInputs = parseAndValidateRawScopeInputs(
    { workspacePath, workspace, workspaceKey, projectId, coordinatorId, conversationId },
    'batch worktree archiving',
  );
  const { rawWsPath, rawCoordId, rawConvId, rawProjId } = rawInputs;

  const reg = loadRegistry({ bypassCache: true });
  assertNotRetiredCoordinator(reg, {
    coordinatorId: rawCoordId,
    conversationId: rawConvId,
  });

  const initialScope = await resolveProjectScope({
    workspacePath: rawWsPath,
    conversationId: rawConvId || rawCoordId,
    coordinatorId: rawCoordId,
    projectId: rawProjId,
    reg,
  });

  const { scope, coordRecord, registeredCoordId } = await finalizeAuthorizedCoordinatorScope({
    reg,
    scope: initialScope,
    ...rawInputs,
    rejectWorkerTarget: true,
    actionLabel: 'batch worktree archiving',
  });

  const locRaw = String(locale || resolveAppLocale() || 'en').trim();
  const loc = locRaw === 'zh-CN' || locRaw === 'zh-TW' ? locRaw : 'en';
  const lockKey = `${getStateDir()}|${scope.scopeKey}`;

  if (batchArchiveInFlight.has(lockKey)) {
    return {
      ok: false,
      deduplicated: true,
      inProgress: true,
      reason: 'in_progress',
      action: 'coordinator_archive_worktrees',
      scopeKey: scope.scopeKey,
      coordinatorId: registeredCoordId,
      count: 0,
      threadIds: [],
      displayIds: [],
      items: [],
      error:
        loc === 'zh-CN'
          ? '批量归档请求正在发送中，请勿重复点击。'
          : loc === 'zh-TW'
            ? '批次封存請求正在傳送中，請勿重複點擊。'
            : 'A batch worktree archive request is already in progress for this project.',
    };
  }

  batchArchiveInFlight.add(lockKey);
  try {
    const freshReg = loadRegistry({ bypassCache: true });
    const scopeSeqCache = new Map();
    const requestedSet = hasSubset ? new Set(requestedIds) : null;
    const scopeCandidates =
      hasSubset && requestedSet.size === 0
        ? []
        : Object.values(freshReg.threads || {})
            .filter((t) => t && !t.archived && isSameScopeKey(t.workspaceKey, scope.scopeKey))
            .map((t) => decorateThreadRecord(t, freshReg, scopeSeqCache))
            .filter((t) => {
              if (!t.worktreePath) return false;
              if (!requestedSet) return true;
              return (
                requestedSet.has(t.threadId) ||
                (t.localId && requestedSet.has(t.localId)) ||
                (t.displayId && requestedSet.has(t.displayId))
              );
            });

    const hasLiveLs = Boolean(resolveLsEndpoint());
    const refreshedCandidates = new Array(scopeCandidates.length);
    await mapWithConcurrency(scopeCandidates, 6, async (t, idx) => {
      refreshedCandidates[idx] = await refreshArchivableCandidateState(t, {
        reg: freshReg,
        coordRecord,
        scope,
        hasLiveLs,
      });
    });

    const latestReg = loadRegistry({ bypassCache: true });
    const mergedCandidates = refreshedCandidates
      .map((cand) => {
        if (!cand) return null;
        const latestThread = latestReg.threads?.[cand.threadId];
        if (!latestThread) return null;
        const nextCand = { ...cand };
        if (latestThread.archived) {
          nextCand.archived = true;
        }
        if (latestThread.canceledAt) {
          nextCand.canceledAt = latestThread.canceledAt;
        }
        if (
          !latestThread.canceledAt &&
          latestThread.runState === 'RUN_STATE_RUNNING' &&
          latestThread.updatedAt &&
          (!cand.updatedAt || latestThread.updatedAt > cand.updatedAt)
        ) {
          nextCand.runState = 'RUN_STATE_RUNNING';
          nextCand.bucket = 'working';
        }
        return nextCand;
      })
      .filter(Boolean);
    const selected = listArchivableWorktreeThreads(
      { scopeKey: scope.scopeKey },
      mergedCandidates,
      { reg: latestReg },
    );

    if (selected.length === 0) {
      return {
        ok: false,
        action: 'coordinator_archive_worktrees',
        scopeKey: scope.scopeKey,
        coordinatorId: registeredCoordId,
        count: 0,
        threadIds: [],
        displayIds: [],
        items: [],
        error:
          loc === 'zh-CN'
            ? '当前没有可安全归档的干净已合入 Worktree。'
            : loc === 'zh-TW'
              ? '目前沒有可安全封存的乾淨已合併 Worktree。'
              : 'No clean, merged Worktrees are currently ready to archive.',
      };
    }

    // Re-verify active Coordinator right after async git/LS probing to prevent sending to a retired/rebound session
    assertNotRetiredCoordinator(latestReg, { coordinatorId: registeredCoordId });
    const latestCoordRecord = lookupCoordinatorForScope(latestReg, {
      scopeKey: scope.scopeKey,
      workspacePath: rawWsPath || scope.baseDir || '',
      projectId: rawProjId || scope.projectId || '',
    });
    const latestCoordId = String(latestCoordRecord?.conversationId || '').trim();
    if (
      !latestCoordRecord ||
      !latestCoordId ||
      (latestCoordRecord.key && !isSameScopeKey(latestCoordRecord.key, scope.scopeKey))
    ) {
      throw new Error(
        'No active Coordinator conversation found for this project scope. Bind a Coordinator first.',
      );
    }
    if (latestCoordId !== registeredCoordId) {
      throw new Error(
        `Project Coordinator changed during verification (from "${registeredCoordId}" to "${latestCoordId}"). Please retry.`,
      );
    }
    if (Object.values(latestReg.threads || {}).some((t) => t?.conversationId === latestCoordId)) {
      throw new Error('Cannot send batch archive request to a Worker Thread conversation.');
    }

    const sig = selected
      .map((t) => t.threadId)
      .sort()
      .join(',');
    const prevSent = batchArchiveRecent.get(lockKey);
    if (prevSent && prevSent.sig === sig && Date.now() - prevSent.at < BATCH_ARCHIVE_COOLDOWN_MS) {
      return {
        ok: false,
        deduplicated: true,
        reason: 'recently_requested',
        action: 'coordinator_archive_worktrees',
        scopeKey: scope.scopeKey,
        coordinatorId: registeredCoordId,
        count: 0,
        threadIds: [],
        displayIds: [],
        items: [],
        error:
          loc === 'zh-CN'
            ? '刚刚已向总控发送过相同批次的归档指令，请勿重复提交。'
            : loc === 'zh-TW'
              ? '剛剛已向總控傳送過相同批次的封存指令，請勿重複送出。'
              : 'An identical batch archive request was just sent to Coordinator.',
      };
    }

    const selectedItems = selected.map((t) => ({
      threadId: t.threadId,
      displayId: getThreadDisplayId(t) || formatLocalThreadId(t.projectSeq) || t.threadId,
      title: String(t.title || '').trim(),
      branch: String(t.git?.branch || t.branch || '').trim(),
      mergeMethod: String(t.git?.mergeMethod || '').trim(),
    }));

    const repoDisplay =
      scope.baseDir ||
      latestCoordRecord?.repoRoot ||
      latestCoordRecord?.workspacePath ||
      rawWsPath ||
      '';
    const { sendTitle, message } = buildBatchArchiveCoordinatorPrompt({
      items: selectedItems,
      repoDisplay,
      coordinatorId: latestCoordId,
      locale: loc,
    });

    const targetProjectId =
      latestCoordRecord?.projectId && latestCoordRecord.projectId !== 'outside-of-project'
        ? latestCoordRecord.projectId
        : scope.projectId && scope.projectId !== 'outside-of-project'
          ? scope.projectId
          : '';

    try {
      await invokeAgentApiSend({
        conversationId: registeredCoordId,
        message,
        title: sendTitle,
        projectId: targetProjectId,
        timeoutMs: 12000,
      });
    } catch (err) {
      if (targetProjectId && !err.isTimeout && err.code !== 'ENOENT') {
        await invokeAgentApiSend({
          conversationId: registeredCoordId,
          message,
          title: sendTitle,
          projectId: '',
          timeoutMs: 10000,
        });
      } else {
        throw err;
      }
    }

    batchArchiveRecent.set(lockKey, { at: Date.now(), sig });

    return {
      ok: true,
      action: 'coordinator_archive_worktrees',
      scopeKey: scope.scopeKey,
      coordinatorId: registeredCoordId,
      count: selectedItems.length,
      threadIds: selectedItems.map((x) => x.threadId),
      displayIds: selectedItems.map((x) => x.displayId),
      items: selectedItems,
      sentAt: new Date().toISOString(),
    };
  } finally {
    batchArchiveInFlight.delete(lockKey);
  }
}

const WORKTREE_MERGE_COOLDOWN_MS = 3500;
const WORKTREE_MERGE_RECENT_MAX = 256;
const worktreeMergeInFlight = new Set(); // `${stateDir}|${scopeKey}|${threadId}`
const worktreeMergeRecent = new Map(); // `${stateDir}|${scopeKey}|${threadId}` -> { at, sig }
const VALID_MERGE_STRATEGIES = new Set(['auto', 'merge', 'cherry-pick']);
const MERGE_TARGET_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const MAX_MERGE_NOTE_LENGTH = 300;

function pruneWorktreeMergeRecent(nowMs = Date.now()) {
  for (const [key, entry] of worktreeMergeRecent.entries()) {
    if (!entry || nowMs - Number(entry.at || 0) >= WORKTREE_MERGE_COOLDOWN_MS) {
      worktreeMergeRecent.delete(key);
    }
  }
  while (worktreeMergeRecent.size > WORKTREE_MERGE_RECENT_MAX) {
    const oldestKey = worktreeMergeRecent.keys().next().value;
    if (oldestKey === undefined) break;
    worktreeMergeRecent.delete(oldestKey);
  }
}

function buildWorktreeMergeError(statusCode, errorCode, error, extra = {}) {
  const loc = normalizeLocaleTag(extra.locale) || normalizeLocaleTag(resolveAppLocale()) || 'en';
  return {
    ok: false,
    action: 'thread_worktree_merge_request',
    statusCode,
    errorCode,
    error,
    ...extra,
    locale: loc,
  };
}

/**
 * Strictly validates a merge target branch name against Git ref semantics and command/shell
 * injection vectors, and rejects merging a branch into itself.
 */
export function validateMergeTargetBranchName(rawBranch, sourceBranch = '', { locale = '' } = {}) {
  const loc = normalizeLocaleTag(locale) || normalizeLocaleTag(resolveAppLocale()) || 'en';
  const invalidMsg = (detailZhCn, detailZhTw, detailEn) => ({
    ok: false,
    errorCode: 'invalid_target_branch',
    error: loc === 'zh-CN' ? detailZhCn : loc === 'zh-TW' ? detailZhTw : detailEn,
  });

  if (typeof rawBranch !== 'string' || /[\u0000-\u001f\x7f]/.test(rawBranch)) {
    return invalidMsg(
      '目标分支名称格式无效（含非法控制字符或非字符串）。',
      '目標分支名稱格式無效（含非法控制字元或非字串）。',
      'Invalid target branch name (must be a clean single-line branch name).',
    );
  }

  const branch = rawBranch.trim();
  if (!branch || branch.length > 120) {
    return invalidMsg(
      '目标分支名称不能为空且长度不能超过 120 个字符。',
      '目標分支名稱不可為空且長度不可超過 120 個字元。',
      'Target branch name must be 1 to 120 characters long.',
    );
  }

  if (branch.startsWith('-') || !MERGE_TARGET_BRANCH_RE.test(branch)) {
    return invalidMsg(
      '目标分支名称包含非法字符或以 "-" 开头，仅允许字母、数字及 . _ / -。',
      '目標分支名稱包含非法字元或以 "-" 開頭，僅允許字母、數字與 . _ / -。',
      'Target branch name contains disallowed characters or starts with "-".',
    );
  }

  if (branch.includes('..') || branch.includes('//') || branch.includes('/.')) {
    return invalidMsg(
      '目标分支名称不能包含 ".."、"//" 或 "/."。',
      '目標分支名稱不可包含 ".."、"//" 或 "/."。',
      'Target branch name must not contain "..", "//", or "/.".',
    );
  }

  const segs = branch.split('/');
  if (segs.some((s) => !s || s.startsWith('.') || s.endsWith('.') || s.endsWith('.lock'))) {
    return invalidMsg(
      '目标分支名称不符合 Git 分支命名规范（不能以 "/"、"." 或 ".lock" 结尾）。',
      '目標分支名稱不符合 Git 分支命名規範（不可為 "/"、"." 或 ".lock" 結尾）。',
      'Target branch name violates Git ref rules (cannot end with "/", ".", or ".lock").',
    );
  }

  if (branch.toUpperCase() === 'HEAD' || /^refs\//i.test(branch)) {
    return invalidMsg(
      '目标分支名称不能为 "HEAD" 或以 "refs/" 开头。',
      '目標分支名稱不可為 "HEAD" 或以 "refs/" 開頭。',
      'Target branch name cannot be "HEAD" or start with "refs/".',
    );
  }

  const cleanSource = typeof sourceBranch === 'string' ? sourceBranch.trim() : '';
  if (cleanSource && cleanSource !== 'HEAD' && branch === cleanSource) {
    return {
      ok: false,
      errorCode: 'same_branch',
      error:
        loc === 'zh-CN'
          ? `目标分支 "${branch}" 不能与当前源分支相同。`
          : loc === 'zh-TW'
            ? `目標分支 "${branch}" 不可與目前源分支相同。`
            : `Target branch "${branch}" cannot be the same as the source branch.`,
    };
  }

  return { ok: true, branch };
}

function mapWorktreeMergeScopeError(err, db, rawInputs, loc) {
  const msg = String(err?.message || 'Unauthorized worktree merge request.');
  if (/retired/i.test(msg)) {
    return buildWorktreeMergeError(403, 'coordinator_retired', msg, { locale: loc });
  }
  if (/No active Coordinator/i.test(msg)) {
    return buildWorktreeMergeError(403, 'no_coordinator', msg, { locale: loc });
  }
  if (/worker thread|Worker Thread/i.test(msg)) {
    return buildWorktreeMergeError(403, 'worker_session_forbidden', msg, { locale: loc });
  }
  if (/Target coordinator .* does not match/i.test(msg)) {
    const rawCoord = String(rawInputs?.rawCoordId || '').trim();
    if (
      rawCoord &&
      queryThreadByConversationId(db, rawCoord, { includeTaskPrompt: false }) &&
      !queryCoordinatorByConversationId(db, rawCoord)
    ) {
      return buildWorktreeMergeError(403, 'worker_session_forbidden', msg, { locale: loc });
    }
    if (rawCoord && queryCoordinatorByConversationId(db, rawCoord)) {
      return buildWorktreeMergeError(403, 'forbidden_cross_project', msg, { locale: loc });
    }
    return buildWorktreeMergeError(403, 'coordinator_mismatch', msg, { locale: loc });
  }
  if (/Cross-project access denied|Unrecognized or out-of-scope/i.test(msg)) {
    return buildWorktreeMergeError(403, 'forbidden_cross_project', msg, { locale: loc });
  }
  if (/Project scope is required|Unable to resolve project scope/i.test(msg)) {
    return buildWorktreeMergeError(403, 'scope_required', msg, { locale: loc });
  }
  if (/not found/i.test(msg)) {
    return buildWorktreeMergeError(404, 'thread_not_found', msg, { locale: loc });
  }
  return buildWorktreeMergeError(403, 'scope_required', msg, { locale: loc });
}

function buildWorktreeMergeCoordinatorPrompt({
  displayId,
  title,
  sourceBranch,
  worktreePath,
  lastCommit,
  aheadCount,
  dirtyCount,
  targetBranch,
  repoRoot,
  mainBranch,
  mainDirtyCount,
  mergeStrategy,
  note,
  locale,
}) {
  const loc = locale === 'zh-CN' || locale === 'zh-TW' ? locale : 'en';
  const safeDisplayId = sanitizeSingleLineProtocolField(displayId || '', 80);
  const safeTitle = sanitizeSingleLineProtocolField(title || safeDisplayId, 120);
  const safeSourceBranch = sanitizeSingleLineProtocolField(sourceBranch || '', 120);
  const safeWorktreePath = sanitizeSingleLineProtocolField(worktreePath || '', 260);
  const safeLastCommit = sanitizeSingleLineProtocolField(lastCommit || '', 180);
  const safeTargetBranch = sanitizeSingleLineProtocolField(targetBranch || '', 120);
  const safeRepoRoot = sanitizeSingleLineProtocolField(repoRoot || '', 260);
  const safeMainBranch = sanitizeSingleLineProtocolField(mainBranch || '', 120);
  const safeStrategy = sanitizeSingleLineProtocolField(mergeStrategy || 'auto', 32);
  const quotedNote = note ? formatQuotedCustomInstruction(note) : '';
  const nAhead = Number(aheadCount) || 0;
  const nDirty = Number(dirtyCount) || 0;
  const nMainDirty = Number(mainDirtyCount) || 0;

  if (loc === 'zh-CN') {
    const strategyDesc =
      safeStrategy === 'cherry-pick'
        ? '使用 git cherry-pick 线性摘取提交'
        : safeStrategy === 'merge'
          ? '使用 git merge 合入源分支'
          : '优先线性合入（cherry-pick 或 --ff-only / --no-ff）';
    const mainCleanText =
      nMainDirty > 0 ? `存在 ${nMainDirty} 处未提交改动（请勿覆盖）` : '工作区干净';
    const step1 =
      nDirty > 0
        ? `  1. 先在隔离 Worktree 内用 \`git status\` / \`git diff\` 审查全部 ${nDirty} 处未提交改动，确认无误后在源分支 \`${safeSourceBranch || 'HEAD'}\` 提交，严禁丢弃未提交改动。`
        : `  1. 隔离 Worktree 已确认干净（0 处未提交改动），准备将源分支 \`${safeSourceBranch || 'HEAD'}\` 的 +${nAhead} 个待合入提交合入目标分支 \`${safeTargetBranch}\`。`;
    const step2 = `  2. 操作主仓前核查当前分支与工作区状态，确保不覆盖或丢失主仓未提交修改${nMainDirty > 0 ? `（主仓当前有 ${nMainDirty} 处未提交改动，切分支或合入前务必妥善保护）` : ''}。`;
    const step3 = `  3. 按策略 \`${safeStrategy}\`（${strategyDesc}）将改动合入目标分支 \`${safeTargetBranch}\`；如遇代码或业务逻辑冲突，立即暂停并请示用户，切勿强行覆盖。`;
    const step4 = '  4. 合入完成后在目标分支运行必要的语法检查、单测与 `git diff --check` 校验。';
    const step5 =
      '  5. 严禁自动执行 `git push`；合入后保留 Worktree 与分支待用户验收（切勿提前调用 `archive_thread`），也切勿调用 `dispatch_thread` 重复派发任务；完成后向用户简洁汇报合入提交与校验结果。';
    return {
      sendTitle: sanitizeSingleLineProtocolField(
        `[看板合入] ${safeDisplayId} (${safeSourceBranch || 'HEAD'} -> ${safeTargetBranch})`,
        160,
      ),
      message: [
        '[BOARD_MERGE_REQUEST] 用户已在 APT 看板点击 Worktree 线程「合入」，请求安全集成以下隔离分支：',
        `- 工作线程: \`${safeDisplayId}\`（${safeTitle}）`,
        `- 源分支: \`${safeSourceBranch || '(detached HEAD)'}\` | 隔离 Worktree: \`${safeWorktreePath}\``,
        `- 实时 Git 状态: \`+${nAhead}\` 个待合入提交，\`${nDirty}\` 处未提交改动${safeLastCommit ? ` | 最新提交: \`${safeLastCommit}\`` : ''}`,
        `- 目标分支: \`${safeTargetBranch}\` | 合入策略: \`${safeStrategy}\``,
        `- 主仓路径: \`${safeRepoRoot}\` | 主仓当前分支: \`${safeMainBranch || '(detached HEAD)'}\`（${mainCleanText}）`,
        quotedNote ? `- 用户备注:\n${quotedNote}` : '',
        '- 执行步骤与安全红线：',
        step1,
        step2,
        step3,
        step4,
        step5,
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  if (loc === 'zh-TW') {
    const strategyDesc =
      safeStrategy === 'cherry-pick'
        ? '使用 git cherry-pick 線性摘取提交'
        : safeStrategy === 'merge'
          ? '使用 git merge 合併源分支'
          : '優先線性合併（cherry-pick 或 --ff-only / --no-ff）';
    const mainCleanText =
      nMainDirty > 0 ? `存在 ${nMainDirty} 處未提交改動（請勿覆蓋）` : '工作區乾淨';
    const step1 =
      nDirty > 0
        ? `  1. 先在隔離 Worktree 內用 \`git status\` / \`git diff\` 審查全部 ${nDirty} 處未提交改動，確認無誤後在源分支 \`${safeSourceBranch || 'HEAD'}\` 提交，嚴禁丟棄未提交改動。`
        : `  1. 隔離 Worktree 已確認乾淨（0 處未提交改動），準備將源分支 \`${safeSourceBranch || 'HEAD'}\` 的 +${nAhead} 個待合併提交合併至目標分支 \`${safeTargetBranch}\`。`;
    const step2 = `  2. 操作主倉前核查目前分支與工作區狀態，確保不覆蓋或遺失主倉未提交修改${nMainDirty > 0 ? `（主倉目前有 ${nMainDirty} 處未提交改動，切換分支或合併前務必妥善保護）` : ''}。`;
    const step3 = `  3. 依策略 \`${safeStrategy}\`（${strategyDesc}）將改動合併至目標分支 \`${safeTargetBranch}\`；如遇程式碼或業務邏輯衝突，立即暫停並請示使用者，切勿強行覆蓋。`;
    const step4 = '  4. 合併完成後在目標分支執行必要的語法檢查、單元測試與 `git diff --check` 校驗。';
    const step5 =
      '  5. 嚴禁自動執行 `git push`；合併後保留 Worktree 與分支待使用者驗收（切勿提前呼叫 `archive_thread`），也切勿呼叫 `dispatch_thread` 重複派發任務；完成後向使用者簡潔回報合併提交與校驗結果。';
    return {
      sendTitle: sanitizeSingleLineProtocolField(
        `[看板合併] ${safeDisplayId} (${safeSourceBranch || 'HEAD'} -> ${safeTargetBranch})`,
        160,
      ),
      message: [
        '[BOARD_MERGE_REQUEST] 使用者已在 APT 看板點擊 Worktree 執行緒「合併」，請求安全整合以下隔離分支：',
        `- 工作執行緒: \`${safeDisplayId}\`（${safeTitle}）`,
        `- 源分支: \`${safeSourceBranch || '(detached HEAD)'}\` | 隔離 Worktree: \`${safeWorktreePath}\``,
        `- 即時 Git 狀態: \`+${nAhead}\` 個待合併提交，\`${nDirty}\` 處未提交改動${safeLastCommit ? ` | 最新提交: \`${safeLastCommit}\`` : ''}`,
        `- 目標分支: \`${safeTargetBranch}\` | 合併策略: \`${safeStrategy}\``,
        `- 主倉路徑: \`${safeRepoRoot}\` | 主倉目前分支: \`${safeMainBranch || '(detached HEAD)'}\`（${mainCleanText}）`,
        quotedNote ? `- 使用者備註:\n${quotedNote}` : '',
        '- 執行步驟與安全紅線：',
        step1,
        step2,
        step3,
        step4,
        step5,
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  const strategyDesc =
    safeStrategy === 'cherry-pick'
      ? 'integrate commits linearly via git cherry-pick'
      : safeStrategy === 'merge'
        ? 'integrate source branch via git merge'
        : 'integrate linearly (git cherry-pick or --ff-only / --no-ff)';
  const mainCleanText =
    nMainDirty > 0 ? `${nMainDirty} uncommitted change(s) (do NOT overwrite)` : 'clean';
  const step1 =
    nDirty > 0
      ? `  1. First inspect all ${nDirty} uncommitted change(s) inside the isolated Worktree with \`git status\` / \`git diff\`, and commit them on source branch \`${safeSourceBranch || 'HEAD'}\` once verified; NEVER discard uncommitted changes.`
      : `  1. The isolated Worktree is verified clean (0 uncommitted changes); prepare to integrate +${nAhead} pending commit(s) from source branch \`${safeSourceBranch || 'HEAD'}\` into target branch \`${safeTargetBranch}\`.`;
  const step2 = `  2. Before modifying the main checkout, inspect its branch and working tree so uncommitted changes in the main repo are NEVER overwritten or lost${nMainDirty > 0 ? ` (${nMainDirty} uncommitted change(s) currently present in main repo; protect them before switching or merging)` : ''}.`;
  const step3 = `  3. Integrate into target branch \`${safeTargetBranch}\` using strategy \`${safeStrategy}\` (${strategyDesc}); if any merge or business-logic conflict occurs, pause immediately and ask the user instead of forcing.`;
  const step4 =
    '  4. After merging into the target branch, run necessary verification checks (syntax checks, unit tests, and `git diff --check`).';
  const step5 =
    '  5. NEVER run `git push` automatically; keep the Worktree and source branch intact after merging for user acceptance (do NOT call `archive_thread` prematurely), and do NOT call `dispatch_thread` to re-dispatch; summarize the merged commit and verification results back to the user.';
  return {
    sendTitle: sanitizeSingleLineProtocolField(
      `[Board Merge] ${safeDisplayId} (${safeSourceBranch || 'HEAD'} -> ${safeTargetBranch})`,
      160,
    ),
    message: [
      '[BOARD_MERGE_REQUEST] The user clicked "Merge" for a Worktree thread on the APT board and requested safely integrating this isolated branch:',
      `- Worker Thread: \`${safeDisplayId}\` (${safeTitle})`,
      `- Source Branch: \`${safeSourceBranch || '(detached HEAD)'}\` | Isolated Worktree: \`${safeWorktreePath}\``,
      `- Live Git Status: \`+${nAhead}\` commit(s) ahead, \`${nDirty}\` uncommitted change(s)${safeLastCommit ? ` | Latest Commit: \`${safeLastCommit}\`` : ''}`,
      `- Target Branch: \`${safeTargetBranch}\` | Merge Strategy: \`${safeStrategy}\``,
      `- Main Repo: \`${safeRepoRoot}\` | Current Main Branch: \`${safeMainBranch || '(detached HEAD)'}\` (${mainCleanText})`,
      quotedNote ? `- User Note:\n${quotedNote}` : '',
      '- Execution Steps & Guardrails:',
      step1,
      step2,
      step3,
      step4,
      step5,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/**
 * Validates scope/coordinator authority, target branch whitelist & existence, live idle & git state,
 * prevents reentrancy/TOCTOU races, and delivers a self-contained [BOARD_MERGE_REQUEST] instruction
 * to the active Coordinator conversation.
 */
export async function requestWorktreeMergeToCoordinator(input = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const loc = normalizeLocaleTag(safeInput.locale) || normalizeLocaleTag(resolveAppLocale()) || 'en';

  // Guardrail 1: Fail-closed raw scope validation
  if (
    safeInput.scopeKey &&
    safeInput.workspaceKey &&
    !isSameScopeKey(String(safeInput.scopeKey), String(safeInput.workspaceKey))
  ) {
    return buildWorktreeMergeError(
      403,
      'forbidden_cross_project',
      'Cross-project access denied: scopeKey and workspaceKey refer to different scopes.',
      { locale: loc },
    );
  }
  let rawInputs;
  try {
    rawInputs = parseAndValidateRawScopeInputs(safeInput, 'worktree merge request');
  } catch (err) {
    return buildWorktreeMergeError(
      403,
      'scope_required',
      err?.message || 'Project scope is required for worktree merge request (fail-closed).',
      { locale: loc },
    );
  }
  const { rawWsPath, rawWsKey, rawCoordId, rawConvId, rawProjId } = rawInputs;
  if (rawWsPath && !parseStrictWorkspaceInput(rawWsPath)) {
    return buildWorktreeMergeError(
      400,
      'invalid_workspace',
      `Invalid workspacePath "${rawWsPath}" for worktree merge request (fail-closed).`,
      { locale: loc },
    );
  }
  if (rawWsKey && !normalizeScopeKeyForMatch(rawWsKey)) {
    return buildWorktreeMergeError(
      400,
      'invalid_workspace_key',
      `Invalid workspaceKey "${rawWsKey}" for worktree merge request (fail-closed).`,
      { locale: loc },
    );
  }
  try {
    if (rawCoordId) assertValidConversationIdFormat(rawCoordId, 'coordinatorId');
    if (rawConvId) assertValidConversationIdFormat(rawConvId, 'conversationId');
  } catch (err) {
    return buildWorktreeMergeError(400, 'invalid_request', err?.message || 'Invalid conversation ID format.', {
      locale: loc,
    });
  }

  // Guardrail 2: Coordinator authority, retirement, cross-project, and worker impersonation checks
  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {}, threads: {}, tasks: {} };
  if (
    rawCoordId &&
    queryThreadByConversationId(db, rawCoordId, { includeTaskPrompt: false }) &&
    !queryCoordinatorByConversationId(db, rawCoordId)
  ) {
    return buildWorktreeMergeError(
      403,
      'worker_session_forbidden',
      `Conversation "${rawCoordId}" is a Worker Thread session and cannot act as Coordinator.`,
      { locale: loc },
    );
  }
  if (
    !rawWsPath &&
    !rawWsKey &&
    !rawCoordId &&
    !rawProjId &&
    rawConvId &&
    queryThreadByConversationId(db, rawConvId, { includeTaskPrompt: false }) &&
    !queryCoordinatorByConversationId(db, rawConvId)
  ) {
    return buildWorktreeMergeError(
      403,
      'worker_session_forbidden',
      `Worker Thread conversation "${rawConvId}" cannot authorize worktree merge request without project scope.`,
      { locale: loc },
    );
  }

  let auth;
  try {
    assertNotRetiredCoordinator(dbCtx, {
      coordinatorId: rawCoordId,
      conversationId: rawConvId,
    });
    const initialScope = await resolveProjectScope({
      workspacePath: rawWsPath,
      conversationId: rawConvId || rawCoordId,
      coordinatorId: rawCoordId,
      projectId: rawProjId,
      reg: dbCtx,
    });
    auth = await finalizeAuthorizedCoordinatorScope({
      reg: dbCtx,
      scope: initialScope,
      ...rawInputs,
      rejectWorkerTarget: true,
      actionLabel: 'worktree merge request',
    });
  } catch (err) {
    return mapWorktreeMergeScopeError(err, db, rawInputs, loc);
  }
  const { scope, coordRecord, registeredCoordId } = auth;

  // Guardrail 3: Scoped single-thread resolution and thread type guards
  if (
    safeInput.threadId !== undefined &&
    safeInput.threadId !== null &&
    typeof safeInput.threadId !== 'string'
  ) {
    return buildWorktreeMergeError(400, 'invalid_thread_id', 'Invalid threadId format.', {
      locale: loc,
    });
  }
  const cleanThreadId = String(safeInput.threadId || '').trim();
  if (!cleanThreadId) {
    return buildWorktreeMergeError(400, 'invalid_request', '`threadId` is required.', {
      locale: loc,
    });
  }
  if (
    /[\u0000-\u001f\x7f]/.test(cleanThreadId) ||
    cleanThreadId.length > 256 ||
    UNSAFE_CONTEXT_DETAIL_KEYS.has(cleanThreadId)
  ) {
    return buildWorktreeMergeError(400, 'invalid_thread_id', 'Invalid threadId format.', {
      locale: loc,
    });
  }

  let resolved;
  try {
    resolved = await resolveScopedThreadTarget({
      threadId: cleanThreadId,
      workspacePath: rawWsPath,
      workspaceKey: rawWsKey,
      coordinatorId: rawCoordId,
      conversationId: rawConvId,
      projectId: rawProjId,
      requireScope: true,
      reg: dbCtx,
    });
  } catch (err) {
    return mapWorktreeMergeScopeError(err, db, rawInputs, loc);
  }
  if (resolved.scope?.scopeKey && !isSameScopeKey(resolved.scope.scopeKey, scope.scopeKey)) {
    return buildWorktreeMergeError(
      403,
      'forbidden_cross_project',
      `Cross-project access denied: thread belongs to "${resolved.scope.scopeKey}" instead of "${scope.scopeKey}".`,
      { locale: loc },
    );
  }
  const t = decorateThreadRecord(resolved.thread, dbCtx, new Map());
  if (t.archived) {
    return buildWorktreeMergeError(
      400,
      'thread_archived',
      `Thread "${getThreadDisplayId(t) || t.threadId}" is already archived.`,
      { locale: loc },
    );
  }
  if (isTaskDossierRefreshThread(t)) {
    return buildWorktreeMergeError(
      403,
      'internal_thread',
      `Internal background thread "${t.threadId}" cannot be merged.`,
      { locale: loc },
    );
  }

  const rawWtPath = String(t.worktreePath || '').trim();
  const baseRepoRoot =
    scope.info?.mainRepoRoot || scope.info?.repoRoot || coordRecord?.repoRoot || t.repoRoot || scope.baseDir || '';
  if (!rawWtPath || (baseRepoRoot && normalizeKey(rawWtPath) === normalizeKey(baseRepoRoot))) {
    return buildWorktreeMergeError(
      400,
      'not_worktree_thread',
      `Thread "${getThreadDisplayId(t) || t.threadId}" is not an isolated Worktree thread.`,
      { locale: loc },
    );
  }

  // Guardrail 4: In-flight concurrency guard
  const lockKey = `${getStateDir()}|${scope.scopeKey}|${t.threadId}`;
  if (worktreeMergeInFlight.has(lockKey)) {
    return buildWorktreeMergeError(
      409,
      'in_progress',
      loc === 'zh-CN'
        ? '该 Worktree 的合入请求正在发送中，请勿重复点击。'
        : loc === 'zh-TW'
          ? '該 Worktree 的合併請求正在傳送中，請勿重複點擊。'
          : 'A merge request is already in progress for this Worktree thread.',
      { deduplicated: true, inProgress: true, locale: loc },
    );
  }

  worktreeMergeInFlight.add(lockKey);
  try {
    // Guardrail 5: Parameter whitelist + live runtime & Git double-checks inside lock
    if (
      safeInput.mergeStrategy !== undefined &&
      safeInput.mergeStrategy !== null &&
      typeof safeInput.mergeStrategy !== 'string'
    ) {
      return buildWorktreeMergeError(
        400,
        'invalid_merge_strategy',
        'Invalid mergeStrategy: expected auto, merge, or cherry-pick.',
        { locale: loc },
      );
    }
    const rawStrategy = typeof safeInput.mergeStrategy === 'string' ? safeInput.mergeStrategy.trim() : '';
    const normalizedStrategy = rawStrategy === '' ? 'auto' : rawStrategy;
    if (!VALID_MERGE_STRATEGIES.has(normalizedStrategy)) {
      return buildWorktreeMergeError(
        400,
        'invalid_merge_strategy',
        `Unsupported mergeStrategy "${normalizedStrategy}": expected auto, merge, or cherry-pick.`,
        { locale: loc },
      );
    }

    if (safeInput.note !== undefined && safeInput.note !== null && typeof safeInput.note !== 'string') {
      return buildWorktreeMergeError(400, 'invalid_note', 'Invalid note: expected a string.', {
        locale: loc,
      });
    }
    const rawNote = typeof safeInput.note === 'string' ? safeInput.note : '';
    if (rawNote.length > 2000) {
      return buildWorktreeMergeError(
        400,
        'invalid_note',
        `Merge note must not exceed ${MAX_MERGE_NOTE_LENGTH} characters.`,
        { locale: loc },
      );
    }
    const cleanNote = rawNote.replace(/\u0000/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (cleanNote.length > MAX_MERGE_NOTE_LENGTH) {
      return buildWorktreeMergeError(
        400,
        'invalid_note',
        loc === 'zh-CN'
          ? `合入备注长度不能超过 ${MAX_MERGE_NOTE_LENGTH} 个字符。`
          : loc === 'zh-TW'
            ? `合併備註長度不可超過 ${MAX_MERGE_NOTE_LENGTH} 個字元。`
            : `Merge note must not exceed ${MAX_MERGE_NOTE_LENGTH} characters.`,
        { locale: loc },
      );
    }

    const initialBranchCheck = validateMergeTargetBranchName(
      safeInput.targetBranch,
      t.branch && t.branch !== 'HEAD' ? t.branch : '',
      { locale: loc },
    );
    if (!initialBranchCheck.ok) {
      return buildWorktreeMergeError(400, initialBranchCheck.errorCode, initialBranchCheck.error, {
        locale: loc,
      });
    }
    const targetBranch = initialBranchCheck.branch;

    // Live runtime probe (fail-closed via refreshArchivableCandidateState)
    const freshDb = openStoreDb();
    const freshDbCtx = { __isDbScopeContext: true, __db: freshDb, coordinators: {}, threads: {}, tasks: {} };
    const freshThread = queryThreadById(freshDb, t.threadId, { includeTaskPrompt: false });
    if (!freshThread) {
      return buildWorktreeMergeError(404, 'thread_not_found', `Thread not found: ${cleanThreadId}`, {
        locale: loc,
      });
    }
    if (freshThread.archived) {
      return buildWorktreeMergeError(
        400,
        'thread_archived',
        `Thread "${getThreadDisplayId(t) || t.threadId}" is already archived.`,
        { locale: loc },
      );
    }

    const hasLiveLs = Boolean(resolveLsEndpoint());
    const refreshed = await refreshArchivableCandidateState(
      decorateThreadRecord(freshThread, freshDbCtx, new Map()),
      { reg: freshDbCtx, coordRecord, scope, hasLiveLs },
    );
    if (refreshed.archived) {
      return buildWorktreeMergeError(
        400,
        'thread_archived',
        `Thread "${getThreadDisplayId(t) || t.threadId}" is already archived.`,
        { locale: loc },
      );
    }
    if (
      refreshed.runState !== 'RUN_STATE_IDLE' ||
      Boolean(refreshed.hasPendingBgTask) ||
      refreshed.bucket === 'working'
    ) {
      return buildWorktreeMergeError(
        409,
        'thread_running',
        loc === 'zh-CN'
          ? '工作线程仍在运行或存在后台任务，请等待其空闲后再合入。'
          : loc === 'zh-TW'
            ? '工作執行緒仍在執行或存在背景任務，請等待其閒置後再合併。'
            : 'Worker thread is still running or has pending background tasks; wait until it is idle before merging.',
        { locale: loc },
      );
    }

    // Resolve main repository root and verify targetBranch with zero-shell Git args
    const wtPure = existsSync(rawWtPath) ? resolveGitRepoRootPureFs(rawWtPath) : null;
    const repoRoot = baseRepoRoot || wtPure?.mainRepoRoot || wtPure?.repoRoot || '';
    if (!repoRoot || !existsSync(repoRoot)) {
      if (!existsSync(rawWtPath) || !existsSync(join(rawWtPath, '.git'))) {
        return buildWorktreeMergeError(
          400,
          'worktree_missing',
          `Worktree directory "${rawWtPath}" is missing on disk.`,
          { locale: loc },
        );
      }
      return buildWorktreeMergeError(
        400,
        'target_branch_not_found',
        `Main Git repository for target branch "${targetBranch}" could not be located.`,
        { locale: loc },
      );
    }

    const checkRefRes = await runGitResult(
      ['check-ref-format', '--branch', targetBranch],
      repoRoot,
      5000,
    );
    if (!checkRefRes.ok) {
      return buildWorktreeMergeError(
        400,
        'invalid_target_branch',
        `Target branch "${targetBranch}" failed git check-ref-format validation.`,
        { locale: loc },
      );
    }

    const showRefRes = await runGitResult(
      ['show-ref', '--verify', '--quiet', `refs/heads/${targetBranch}`],
      repoRoot,
      5000,
    );
    if (!showRefRes.ok) {
      return buildWorktreeMergeError(
        400,
        'target_branch_not_found',
        loc === 'zh-CN'
          ? `本地目标分支 "${targetBranch}" 不存在，无法执行合入。`
          : loc === 'zh-TW'
            ? `本地目標分支 "${targetBranch}" 不存在，無法執行合併。`
            : `Local target branch "${targetBranch}" does not exist.`,
        { locale: loc },
      );
    }

    // Force-inspect live worktree Git state against targetBranch
    invalidateWorktreeGitCache(rawWtPath);
    let liveGit = null;
    if (existsSync(rawWtPath) && existsSync(join(rawWtPath, '.git'))) {
      liveGit = await inspectWorktreeGit(rawWtPath, {
        baseRef: targetBranch,
        defaultBranch: coordRecord?.defaultBranch || '',
        repoRoot,
        force: true,
      });
    }
    if (!liveGit || liveGit.exists === false) {
      return buildWorktreeMergeError(
        400,
        'worktree_missing',
        loc === 'zh-CN'
          ? `隔离 Worktree 目录不存在或已被移除: ${rawWtPath}`
          : loc === 'zh-TW'
            ? `隔離 Worktree 目錄不存在或已被移除: ${rawWtPath}`
            : `Isolated Worktree directory is missing or removed: ${rawWtPath}`,
        { locale: loc },
      );
    }

    const resolvedSourceBranch =
      (liveGit.branch && liveGit.branch !== 'HEAD' ? liveGit.branch : '') ||
      (t.branch && t.branch !== 'HEAD' ? t.branch : '') ||
      '';
    const liveBranchCheck = validateMergeTargetBranchName(targetBranch, resolvedSourceBranch, {
      locale: loc,
    });
    if (!liveBranchCheck.ok) {
      return buildWorktreeMergeError(400, liveBranchCheck.errorCode, liveBranchCheck.error, {
        locale: loc,
      });
    }

    const dirtyCount = Number(liveGit.dirtyCount) || 0;
    const aheadCount = Number(liveGit.aheadCount) || 0;
    const hasUnmergedWork = dirtyCount > 0 || (!liveGit.merged && aheadCount > 0);
    if (!hasUnmergedWork) {
      return buildWorktreeMergeError(
        400,
        'nothing_to_merge',
        loc === 'zh-CN'
          ? `该 Worktree 相对目标分支 "${targetBranch}" 已全部合入且工作区干净，无需重复合入。`
          : loc === 'zh-TW'
            ? `該 Worktree 相對目標分支 "${targetBranch}" 已全部合併且工作區乾淨，無需重複合併。`
            : `Worktree is clean and already merged into "${targetBranch}"; nothing to merge.`,
        { git: liveGit, locale: loc },
      );
    }

    // Lightweight async main repo working tree inspection
    const mainStatusRes = await runGitResult(
      ['--no-optional-locks', 'status', '--porcelain=v2', '--branch'],
      repoRoot,
      5000,
    );
    const mainParsed = mainStatusRes.ok
      ? parsePorcelainV2Status(mainStatusRes.stdout)
      : { branch: '', dirtyCount: 0 };
    const mainBranch =
      mainParsed.branch && mainParsed.branch !== 'HEAD' ? String(mainParsed.branch).trim() : '';
    const mainDirtyCount = Number(mainParsed.dirtyCount) || 0;

    // Guardrail 6: Re-verify active Coordinator & thread state right before delivery (anti-TOCTOU)
    const latestDb = openStoreDb();
    const latestCtx = {
      __isDbScopeContext: true,
      __db: latestDb,
      coordinators: {},
      threads: {},
      tasks: {},
    };
    const latestThread = queryThreadById(latestDb, t.threadId, { includeTaskPrompt: false });
    if (!latestThread) {
      return buildWorktreeMergeError(404, 'thread_not_found', `Thread not found: ${cleanThreadId}`, {
        locale: loc,
      });
    }
    if (latestThread.archived) {
      return buildWorktreeMergeError(
        400,
        'thread_archived',
        `Thread "${getThreadDisplayId(t) || t.threadId}" was archived during verification.`,
        { locale: loc },
      );
    }
    if (
      !latestThread.canceledAt &&
      latestThread.runState === 'RUN_STATE_RUNNING' &&
      latestThread.updatedAt &&
      (!refreshed.updatedAt || latestThread.updatedAt > refreshed.updatedAt)
    ) {
      return buildWorktreeMergeError(
        409,
        'thread_running',
        loc === 'zh-CN'
          ? '工作线程已重新开始运行，请等待其空闲后再合入。'
          : loc === 'zh-TW'
            ? '工作執行緒已重新開始執行，請等待其閒置後再合併。'
            : 'Worker thread resumed running during verification; wait until idle.',
        { locale: loc },
      );
    }

    let coordValid = true;
    let latestCoordRecord = null;
    try {
      assertNotRetiredCoordinator(latestCtx, { coordinatorId: registeredCoordId });
      latestCoordRecord = lookupCoordinatorForScope(latestCtx, {
        scopeKey: scope.scopeKey,
        workspacePath: rawWsPath || scope.baseDir || '',
        projectId: rawProjId || scope.projectId || '',
      });
      const latestCoordId = String(latestCoordRecord?.conversationId || '').trim();
      if (
        !latestCoordRecord ||
        !latestCoordId ||
        (latestCoordRecord.key && !isSameScopeKey(latestCoordRecord.key, scope.scopeKey)) ||
        latestCoordId !== registeredCoordId ||
        Boolean(queryThreadByConversationId(latestDb, latestCoordId, { includeTaskPrompt: false }))
      ) {
        coordValid = false;
      }
    } catch {
      coordValid = false;
    }
    if (!coordValid) {
      return buildWorktreeMergeError(
        409,
        'coordinator_changed',
        loc === 'zh-CN'
          ? '校验期间项目总控已更换或退役，请刷新看板后重试。'
          : loc === 'zh-TW'
            ? '校驗期間專案總控已更換或退役，請重新整理看板後再試。'
            : 'Project Coordinator changed or retired during verification. Please refresh and retry.',
        { locale: loc },
      );
    }

    // Guardrail 4 (cooldown): Deduplicate rapid identical resend requests
    const nowMs = Date.now();
    pruneWorktreeMergeRecent(nowMs);
    const sig = `${targetBranch}|${liveGit.lastCommit || ''}|${dirtyCount}|${aheadCount}|${normalizedStrategy}`;
    const prevSent = worktreeMergeRecent.get(lockKey);
    if (prevSent && prevSent.sig === sig && nowMs - prevSent.at < WORKTREE_MERGE_COOLDOWN_MS) {
      return buildWorktreeMergeError(
        409,
        'recently_requested',
        loc === 'zh-CN'
          ? '刚刚已向总控发送过相同的合入指令，请勿重复提交。'
          : loc === 'zh-TW'
            ? '剛剛已向總控傳送過相同的合併指令，請勿重複送出。'
            : 'An identical merge request was just sent to Coordinator.',
        { deduplicated: true, locale: loc },
      );
    }

    // Guardrail 7: Build self-contained 3-locale [BOARD_MERGE_REQUEST], deliver, record cooldown, dismiss redundant auto card
    const displayId = getThreadDisplayId(t) || formatLocalThreadId(t.projectSeq) || t.threadId;
    const { sendTitle, message } = buildWorktreeMergeCoordinatorPrompt({
      displayId,
      title: String(t.title || '').trim(),
      sourceBranch: resolvedSourceBranch,
      worktreePath: rawWtPath,
      lastCommit: String(liveGit.lastCommit || '').trim(),
      aheadCount,
      dirtyCount,
      targetBranch,
      repoRoot,
      mainBranch,
      mainDirtyCount,
      mergeStrategy: normalizedStrategy,
      note: cleanNote,
      locale: loc,
    });

    const targetProjectId =
      latestCoordRecord?.projectId && latestCoordRecord.projectId !== 'outside-of-project'
        ? latestCoordRecord.projectId
        : scope.projectId && scope.projectId !== 'outside-of-project'
          ? scope.projectId
          : '';

    try {
      await invokeAgentApiSend({
        conversationId: registeredCoordId,
        message,
        title: sendTitle,
        projectId: targetProjectId,
        timeoutMs: 12000,
      });
    } catch (err) {
      if (targetProjectId && !err.isTimeout && err.code !== 'ENOENT') {
        try {
          await invokeAgentApiSend({
            conversationId: registeredCoordId,
            message,
            title: sendTitle,
            projectId: '',
            timeoutMs: 10000,
          });
        } catch (retryErr) {
          return buildWorktreeMergeError(
            500,
            retryErr?.code ? String(retryErr.code) : 'send_failed',
            retryErr?.message || 'Failed to deliver merge request to Coordinator.',
            { locale: loc },
          );
        }
      } else {
        return buildWorktreeMergeError(
          500,
          err?.code ? String(err.code) : 'send_failed',
          err?.message || 'Failed to deliver merge request to Coordinator.',
          { locale: loc },
        );
      }
    }

    worktreeMergeRecent.set(lockKey, { at: Date.now(), sig });
    pruneWorktreeMergeRecent();

    const commitStamp = String(liveGit.lastCommit || t.git?.lastCommit || '').trim();
    const shouldDismissMergeReady =
      (dirtyCount === 0 && !liveGit.merged && aheadCount > 0) ||
      Boolean(
        t.git &&
          Number(t.git.dirtyCount || 0) === 0 &&
          !t.git.merged &&
          Number(t.git.aheadCount || 0) > 0,
      );
    if (shouldDismissMergeReady) {
      try {
        dismissDecision({
          threadId: t.threadId,
          autoKind: 'worktree_merge_ready',
          lastCommit: commitStamp || '__no_commit__',
          workspaceKey: scope.scopeKey,
          resolution: 'send_coordinator',
          dismissedBy: 'board_merge_request',
        });
      } catch {
        // Non-fatal: auto-decision dismissal failure must not fail a delivered merge request
      }
    }

    return {
      ok: true,
      action: 'thread_worktree_merge_request',
      scopeKey: scope.scopeKey,
      coordinatorId: registeredCoordId,
      threadId: t.threadId,
      displayId,
      sourceBranch: resolvedSourceBranch,
      targetBranch,
      mergeStrategy: normalizedStrategy,
      dirtyCount,
      aheadCount,
      sentAt: new Date().toISOString(),
      locale: loc,
    };
  } finally {
    worktreeMergeInFlight.delete(lockKey);
  }
}

/**
 * Installs `@openai/codex` under strict fail-closed project scope validation and hardcoded command args.
 */
export async function installCodexFromScope(data = {}, deps = {}) {
  const wsPath = String(data.workspacePath || data.workspace || '').trim();
  const wsKey = String(data.workspaceKey || '').trim();
  const coordId = String(data.coordinatorId || '').trim();
  const convId = String(data.conversationId || '').trim();
  const projId = String(data.projectId || '').trim();

  if (wsKey === '*' || data.scope === '*') {
    throw new Error('Wildcard scope "*" is not permitted for codex_install (fail-closed).');
  }

  if (!wsPath && !wsKey && !coordId && !convId && !projId) {
    throw new Error(
      'Missing required project scope parameters (workspacePath / coordinatorId / conversationId / projectId) for codex_install.',
    );
  }

  const reg = loadRegistry({ bypassCache: true });
  assertNotRetiredCoordinator(reg, { coordinatorId: coordId, conversationId: convId });

  const scope = await resolveProjectScope({
    workspacePath: wsPath,
    conversationId: convId || coordId,
    coordinatorId: coordId,
    projectId: projId,
    reg,
  });

  const resolvedScopeKey = String(scope?.scopeKey || wsKey || '').trim();
  if (!resolvedScopeKey || resolvedScopeKey === '*') {
    throw new Error('Could not resolve a valid project scope for codex_install (fail-closed).');
  }

  if (wsKey && !isSameScopeKey(wsKey, resolvedScopeKey)) {
    throw new Error(
      `Cross-project access denied: workspaceKey "${wsKey}" does not match target scope "${resolvedScopeKey}".`,
    );
  }

  if (coordId) {
    const scopeCoord =
      reg.coordinators?.[resolvedScopeKey] ||
      Object.values(reg.coordinators || {}).find((c) => c?.conversationId === coordId) ||
      null;
    const coordOwnerScope = inferScopeKeyFromRegistry({ coordinatorId: coordId }, reg);
    if (coordOwnerScope && !isSameScopeKey(coordOwnerScope, resolvedScopeKey)) {
      throw new Error(
        `Cross-project access denied: coordinatorId "${coordId}" belongs to a different project scope than "${resolvedScopeKey}".`,
      );
    }
    if (scopeCoord?.key && !isSameScopeKey(scopeCoord.key, resolvedScopeKey)) {
      throw new Error(
        `Cross-project access denied: coordinator "${coordId}" belongs to "${scopeCoord.key}", not "${resolvedScopeKey}".`,
      );
    }
  }

  if (convId && convId !== coordId) {
    const convOwnerScope = inferScopeKeyFromRegistry({ conversationId: convId }, reg);
    if (convOwnerScope && !isSameScopeKey(convOwnerScope, resolvedScopeKey)) {
      throw new Error(
        `Cross-project access denied: conversationId "${convId}" belongs to a different project scope than "${resolvedScopeKey}".`,
      );
    }
  }

  const settingsSnap = loadSettings();
  const configuredPath = String(settingsSnap?.codex?.binaryPath || '').trim();

  // Strictly ignore any client-supplied package, args, command, or shell options; pass only configuredPath & fixed installer deps
  const installFn = typeof deps.installCodexCli === 'function' ? deps.installCodexCli : installCodexCli;
  const res = await installFn({
    configuredPath,
    ...(typeof deps.probeFn === 'function' ? { probeFn: deps.probeFn } : {}),
    ...(typeof deps.execFileFn === 'function' ? { execFileFn: deps.execFileFn } : {}),
    ...(typeof deps.execFileSyncFn === 'function' ? { execFileSyncFn: deps.execFileSyncFn } : {}),
    ...(deps.npmTargetOverride ? { npmTargetOverride: deps.npmTargetOverride } : {}),
  });

  return {
    ...res,
    action: 'codex_install',
    scopeKey: resolvedScopeKey,
  };
}

function resolveRegisteredProjectDirForScopeKey(reg, inferredKey) {
  if (!inferredKey || inferredKey.startsWith('project:') || inferredKey.startsWith('conv:')) {
    return { bound: false, baseDir: '', hasGitRepo: false };
  }
  const inferredCoord = lookupCoordinatorForScope(reg, { scopeKey: inferredKey });
  const inferredThread = !inferredCoord
    ? Object.values(reg.threads || {}).find(
        (t) =>
          t?.workspaceKey &&
          isSameScopeKey(t.workspaceKey, inferredKey) &&
          (t.repoRoot || t.workspacePath),
      )
    : null;
  const bound = Boolean(inferredCoord || inferredThread);
  const cand =
    inferredCoord?.repoRoot ||
    inferredCoord?.workspacePath ||
    inferredThread?.repoRoot ||
    inferredThread?.workspacePath ||
    (isFilesystemPathKey(inferredKey) ? inferredKey : '');
  if (!cand) {
    return { bound, baseDir: '', hasGitRepo: false };
  }
  const candGit = resolveGitRepoRootPureFs(cand);
  if (candGit.exists && candGit.repoRoot) {
    return {
      bound,
      baseDir: candGit.mainRepoRoot || candGit.repoRoot,
      hasGitRepo: true,
    };
  }
  return { bound, baseDir: cand, hasGitRepo: false };
}

const CLAUDE_MANAGED_RACE_FALLBACK_WINDOW_MS = 15 * 60 * 1000;

function isActiveOrRecentClaudeFallbackThread(thread, scopeKey = '', nowMs = Date.now()) {
  if (!thread || typeof thread !== 'object') return false;
  if (getThreadEngineType(thread) !== 'claude') return false;
  if (thread.archived || thread.claude?.ephemeral) return false;
  if (String(thread.claude?.transport || 'local').trim().toLowerCase() !== 'local') return false;
  if (scopeKey && (!thread.workspaceKey || !isSameScopeKey(thread.workspaceKey, scopeKey))) {
    return false;
  }
  if (thread.runState === 'RUN_STATE_RUNNING' || Boolean(thread.hasPendingBgTask)) {
    return true;
  }
  const createdMs = Date.parse(thread.createdAt || '');
  return (
    Number.isFinite(createdMs) &&
    createdMs <= nowMs + 60_000 &&
    nowMs - createdMs <= CLAUDE_MANAGED_RACE_FALLBACK_WINDOW_MS
  );
}

function extractManagedClaudeSessionIds(
  reg,
  { scopeKey = '', includeEventsFallback = true, nowMs = Date.now() } = {},
) {
  const seen = new Set();
  const out = [];
  const pushSid = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return;
    const low = s.toLowerCase();
    if (seen.has(low)) return;
    seen.add(low);
    out.push(s);
  };

  const cleanScopeKey = String(scopeKey || '').trim();
  for (const t of Object.values(reg?.threads || {})) {
    if (!t || typeof t !== 'object') continue;
    const persisted = String(t.claude?.sessionId || '').trim();
    if (persisted) {
      pushSid(persisted);
      continue;
    }
    if (includeEventsFallback && isActiveOrRecentClaudeFallbackThread(t, cleanScopeKey, nowMs)) {
      try {
        const { events } = loadClaudeEvents(t);
        if (Array.isArray(events) && events.length > 0) {
          for (const ev of events) {
            if (!ev || typeof ev !== 'object') continue;
            if (ev.parent_tool_use_id || ev.parentToolUseId) continue;
            const evSid = String(ev.session_id || ev.sessionId || '').trim();
            if (evSid && isValidExternalClaudeSessionId(evSid)) {
              pushSid(evSid);
              break;
            }
          }
        }
      } catch {
        // Ignore missing/unreadable thread events cache during discovery dedup
      }
    }
  }
  return out;
}

function resolveExternalCodexScopeContext({
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey: explicitScopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  includeManagedClaude = false,
} = {}) {
  const wsInput = uriToPath(workspacePath || workspace || '');
  const wsKey = String(workspaceKey || explicitScopeKey || '').trim();
  const coordId = String(coordinatorId || '').trim();
  const convId = String(conversationId || '').trim();
  const projId =
    projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';

  if (
    wsKey === '*' ||
    wsKey === '__proto__' ||
    wsKey === 'constructor' ||
    wsKey === 'prototype'
  ) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'wildcard_scope_forbidden',
      error: `Scope key "${wsKey}" is not permitted for external Codex session operations.`,
    };
  }

  const reg = loadRegistry();

  // Fail-closed: reject retired coordinator or conversation IDs before any resolution
  if (coordId || convId) {
    try {
      assertNotRetiredCoordinator(reg, { coordinatorId: coordId, conversationId: convId });
    } catch (err) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'coordinator_retired',
        error: err.message,
      };
    }
  }

  let baseDir = '';
  let scopeKey = '';
  let hasGitRepo = false;
  let hasRegistryBinding = false;

  if (wsInput) {
    const gitInfo = resolveGitRepoRootPureFs(wsInput);
    if (gitInfo.exists && gitInfo.repoRoot) {
      baseDir = gitInfo.mainRepoRoot || gitInfo.repoRoot;
      hasGitRepo = true;
      const inferredKey = inferScopeKeyFromRegistry({ workspacePath: wsInput }, reg);
      if (inferredKey) {
        const regBound = resolveRegisteredProjectDirForScopeKey(reg, inferredKey);
        hasRegistryBinding = regBound.bound;
      }
    } else {
      const inferredKey = inferScopeKeyFromRegistry({ workspacePath: wsInput }, reg);
      const regBound = resolveRegisteredProjectDirForScopeKey(reg, inferredKey);
      if (!regBound.bound) {
        // Non-existent path or un-bound non-Git directory: refuse bare fallback to wsInput
        const wsExists = existsSync(wsInput);
        return {
          ok: false,
          statusCode: 403,
          errorCode: wsExists ? 'git_repo_required' : 'scope_required',
          error: wsExists
            ? 'External Codex session discovery requires a valid Git repository or registered project workspace.'
            : 'Workspace path does not exist and is not bound to a registered project.',
        };
      }
      baseDir = regBound.baseDir || wsInput;
      hasGitRepo = regBound.hasGitRepo;
      hasRegistryBinding = true;
    }
    scopeKey = baseDir ? normalizeKey(baseDir) : '';
  } else if (wsKey && !wsKey.startsWith('project:') && !wsKey.startsWith('conv:')) {
    const regBound = resolveRegisteredProjectDirForScopeKey(reg, wsKey);
    if (regBound.baseDir && (regBound.hasGitRepo || regBound.bound)) {
      baseDir = regBound.baseDir;
      hasGitRepo = regBound.hasGitRepo;
      hasRegistryBinding = regBound.bound;
      scopeKey = normalizeKey(baseDir);
    }
  } else if (coordId || convId || projId) {
    const inferredKey = inferScopeKeyFromRegistry(
      { conversationId: convId, coordinatorId: coordId, projectId: projId },
      reg,
    );
    const regBound = resolveRegisteredProjectDirForScopeKey(reg, inferredKey);
    if (regBound.baseDir && (regBound.hasGitRepo || regBound.bound)) {
      baseDir = regBound.baseDir;
      hasGitRepo = regBound.hasGitRepo;
      hasRegistryBinding = regBound.bound;
      scopeKey = normalizeKey(baseDir);
    }
  }

  if (!baseDir || !scopeKey || scopeKey === '__global__' || (!hasGitRepo && !hasRegistryBinding)) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'scope_required',
      error: 'A valid project workspace scope is required to inspect external Codex sessions.',
    };
  }

  if (wsKey && !isSameScopeKey(wsKey, scopeKey)) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_cross_project',
      error: `Cross-project access denied: workspaceKey "${wsKey}" does not match "${scopeKey}".`,
    };
  }

  if (coordId || convId) {
    try {
      assertScopedCallerIdentity(reg, scopeKey, {
        coordinatorId: coordId,
        conversationId: convId,
      });
    } catch (err) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: err.message,
      };
    }
  }

  if (projId) {
    const projOwnerScope = inferScopeKeyFromRegistry({ projectId: projId }, reg);
    if (
      projOwnerScope &&
      !projOwnerScope.startsWith('project:') &&
      !isSameScopeKey(projOwnerScope, scopeKey)
    ) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: `Cross-project access denied: projectId "${projId}" belongs to a different project scope.`,
      };
    }

    const crossProjCoord = Object.values(reg.coordinators || {}).some(
      (c) =>
        c &&
        c.projectId &&
        c.projectId !== 'outside-of-project' &&
        String(c.projectId).trim() === projId &&
        c.key &&
        !isSameScopeKey(c.key, scopeKey),
    );
    const crossProjThread = Object.values(reg.threads || {}).some(
      (t) =>
        t &&
        t.workspaceKey &&
        !isSameScopeKey(t.workspaceKey, scopeKey) &&
        t.projectId &&
        t.projectId !== 'outside-of-project' &&
        String(t.projectId).trim() === projId,
    );
    if (crossProjCoord || crossProjThread) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: `Cross-project access denied: projectId "${projId}" is bound to another project scope.`,
      };
    }

    const scopeCoord = lookupCoordinatorForScope(reg, { scopeKey });
    const rawCoordProj = String(scopeCoord?.projectId || '').trim();
    const boundProjId =
      rawCoordProj && rawCoordProj !== 'outside-of-project' ? rawCoordProj : '';
    if (boundProjId && boundProjId !== projId) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: `Cross-project access denied: projectId "${projId}" does not match registered scope project.`,
      };
    }

    const conflictingScopeThreadProj = Object.values(reg.threads || {}).some(
      (t) =>
        t &&
        t.workspaceKey &&
        isSameScopeKey(t.workspaceKey, scopeKey) &&
        t.projectId &&
        t.projectId !== 'outside-of-project' &&
        String(t.projectId).trim() !== projId,
    );
    if (conflictingScopeThreadProj) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: `Cross-project access denied: projectId "${projId}" conflicts with scope thread project binding.`,
      };
    }
  }

  const worktreeSet = new Set();
  const worktreePaths = [];
  const pushWt = (p) => {
    const clean = uriToPath(p);
    if (!clean) return;
    const k = normalizeKey(clean);
    if (worktreeSet.has(k)) return;
    worktreeSet.add(k);
    worktreePaths.push(clean);
  };

  for (const t of Object.values(reg.threads || {})) {
    if (!t || typeof t !== 'object') continue;
    if (t.worktreePath && t.workspaceKey && isSameScopeKey(t.workspaceKey, scopeKey)) {
      pushWt(t.worktreePath);
    }
  }
  if (hasGitRepo) {
    for (const wt of collectGitWorktreePathsFromDotGit(baseDir)) {
      pushWt(wt);
    }
  }

  const managedCodexSessionIds = [];
  const codexSeen = new Set();
  for (const t of Object.values(reg.threads || {})) {
    const sid = String(t?.codex?.sessionId || '').trim();
    if (sid && !codexSeen.has(sid.toLowerCase())) {
      codexSeen.add(sid.toLowerCase());
      managedCodexSessionIds.push(sid);
    }
  }
  const managedClaudeSessionIds = includeManagedClaude
    ? extractManagedClaudeSessionIds(reg, { scopeKey, includeEventsFallback: true })
    : [];

  return {
    ok: true,
    scopeKey,
    repoRoot: baseDir,
    hasGitRepo,
    hasRegistryBinding,
    worktreePaths,
    managedSessionIds: managedCodexSessionIds,
    managedCodexSessionIds,
    managedClaudeSessionIds,
    reg,
  };
}

/**
 * Builds an eligibility predicate for entries persisted under `ctx.scopeKey` in APT's
 * external Codex archive store. Matches active repo/worktree paths immediately, and preserves
 * historical `matchedVia === 'worktree'` snapshots after out-of-repo Git worktrees are cleaned up
 * so long as their `cwd` is not owned by another registered project in `reg`.
 */
function buildExternalArchiveEntryEligibilityChecker(ctx, regOverride = null) {
  const activeReg = regOverride || ctx?.reg || loadRegistry();
  const matcher = buildProjectPathMatcher({
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
  });

  let cachedOtherState = null;
  const getOtherState = () => {
    if (cachedOtherState) return cachedOtherState;
    const otherBuckets = new Map();
    const ensureBucket = (rawKey) => {
      const norm = normalizeScopeKeyForMatch(rawKey);
      if (!norm || norm === '__global__' || isSameScopeKey(norm, ctx.scopeKey)) {
        return null;
      }
      let bucket = otherBuckets.get(norm);
      if (!bucket) {
        bucket = { repoRoot: '', extraTargets: [] };
        otherBuckets.set(norm, bucket);
      }
      return bucket;
    };

    for (const [ck, c] of Object.entries(activeReg?.coordinators || {})) {
      if (!c || typeof c !== 'object') continue;
      const key = c.scopeKey || c.key || ck;
      const bucket = ensureBucket(key);
      if (!bucket) continue;
      const root = uriToPath(c.repoRoot || c.workspacePath || (isFilesystemPathKey(key) ? key : ''));
      if (root && !bucket.repoRoot) bucket.repoRoot = root;
      if (c.repoRoot) {
        const rr = uriToPath(c.repoRoot);
        if (rr) bucket.extraTargets.push(rr);
      }
      if (c.workspacePath) {
        const ws = uriToPath(c.workspacePath);
        if (ws) bucket.extraTargets.push(ws);
      }
    }

    for (const t of Object.values(activeReg?.threads || {})) {
      if (!t || typeof t !== 'object') continue;
      const key = t.scopeKey || t.workspaceKey || '';
      const bucket = ensureBucket(key);
      if (!bucket) continue;
      if (t.repoRoot) {
        const rr = uriToPath(t.repoRoot);
        if (rr && !bucket.repoRoot) bucket.repoRoot = rr;
        if (rr) bucket.extraTargets.push(rr);
      }
      if (t.workspacePath) {
        const ws = uriToPath(t.workspacePath);
        if (ws) bucket.extraTargets.push(ws);
      }
      if (t.worktreePath) {
        const wt = uriToPath(t.worktreePath);
        if (wt) bucket.extraTargets.push(wt);
      }
    }

    const otherMatchers = [];
    for (const bucket of otherBuckets.values()) {
      const m = buildProjectPathMatcher({
        repoRoot: bucket.repoRoot || bucket.extraTargets[0] || '',
        worktreePaths: bucket.extraTargets,
        autoCollectWorktrees: true,
      });
      if (m.hasTargets) otherMatchers.push(m);
    }

    cachedOtherState = {
      otherMatchers,
      otherScopeKeys: new Set(otherBuckets.keys()),
    };
    return cachedOtherState;
  };

  const isOwnedByOtherRegisteredProject = (rawCwd) => {
    const cleanCwd = uriToPath(rawCwd);
    if (!cleanCwd) return false;
    const { otherMatchers, otherScopeKeys } = getOtherState();
    if (otherMatchers.some((m) => m.match(cleanCwd).matched)) {
      return true;
    }
    const gitInfo = resolveGitRepoRootPureFs(cleanCwd);
    if (gitInfo.exists && (gitInfo.mainRepoRoot || gitInfo.repoRoot)) {
      const ownerNorm = normalizeKey(gitInfo.mainRepoRoot || gitInfo.repoRoot);
      if (ownerNorm && !isSameScopeKey(ownerNorm, ctx.scopeKey) && otherScopeKeys.has(ownerNorm)) {
        return true;
      }
    }
    return false;
  };

  return (archEntry) => {
    if (!archEntry || !archEntry.cwd) return false;
    if (matcher.match(archEntry.cwd).matched) return true;
    if (archEntry.matchedVia !== 'worktree') return false;
    return !isOwnedByOtherRegisteredProject(archEntry.cwd);
  };
}

const MAX_EXTERNAL_ARCHIVE_BATCH = 500;

function parseExternalCodexArchiveSessionIds({ sessionId = '', sessionIds = undefined } = {}) {
  if (sessionId !== undefined && sessionId !== null && sessionId !== '' && typeof sessionId !== 'string') {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_session_id',
      error: 'Invalid Codex session ID format.',
      ids: [],
    };
  }

  let batchList = [];
  if (sessionIds !== undefined && sessionIds !== null && sessionIds !== '') {
    if (Array.isArray(sessionIds)) {
      batchList = sessionIds;
    } else if (typeof sessionIds === 'string') {
      const trimmed = sessionIds.trim();
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (!Array.isArray(parsed)) {
            return {
              ok: false,
              statusCode: 400,
              errorCode: 'invalid_session_id',
              error: 'sessionIds must be an array of valid Codex session IDs.',
              ids: [],
            };
          }
          batchList = parsed;
        } catch {
          return {
            ok: false,
            statusCode: 400,
            errorCode: 'invalid_session_id',
            error: 'Malformed sessionIds array.',
            ids: [],
          };
        }
      } else {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_session_id',
          error: 'sessionIds must be an array of valid Codex session IDs.',
          ids: [],
        };
      }
    } else {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_session_id',
        error: 'sessionIds must be an array of valid Codex session IDs.',
        ids: [],
      };
    }
  }

  const rawList = [];
  if (typeof sessionId === 'string' && sessionId.trim()) {
    rawList.push(sessionId);
  }
  rawList.push(...batchList);

  if (rawList.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_session_id',
      error: 'At least one valid Codex session ID is required.',
      ids: [],
    };
  }
  if (rawList.length > MAX_EXTERNAL_ARCHIVE_BATCH) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'batch_limit_exceeded',
      error: `Batch limit exceeded (max ${MAX_EXTERNAL_ARCHIVE_BATCH} session IDs).`,
      ids: [],
    };
  }

  const ids = [];
  const seen = new Set();
  for (const item of rawList) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (!clean || !CODEX_SESSION_ID_RE.test(clean)) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_session_id',
        error: 'Invalid Codex session ID format.',
        ids: [],
      };
    }
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    ids.push(clean);
  }

  return { ok: true, ids };
}

function buildSummaryFromExternalArchiveSnapshot(entry) {
  return {
    sessionId: entry.sessionId,
    title: entry.title || `Codex ${entry.sessionId.slice(0, 8)}`,
    cwd: entry.cwd || '',
    branch: entry.branch || '',
    gitCommit: '',
    model: entry.model || '',
    reasoningEffort: '',
    cliVersion: '',
    modelProvider: '',
    originator: '',
    source: '',
    createdAt: entry.createdAt || entry.archivedAt || '',
    updatedAt: entry.updatedAt || entry.createdAt || entry.archivedAt || '',
    fileSize: Number(entry.fileSize) || 0,
    matchedVia: entry.matchedVia === 'worktree' ? 'worktree' : 'repo',
    readOnly: true,
    external: true,
    archived: true,
    archivedAt: entry.archivedAt || '',
    missingOnDisk: true,
    resumeCommand: entry.resumeCommand || `codex resume ${entry.sessionId}`,
  };
}

function prepareExternalCodexListParams({
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  view = 'active',
  includeArchived = false,
  limit = undefined,
  offset = 0,
} = {}) {
  const rawView = String(view || 'active').trim().toLowerCase();
  const normalizedView =
    rawView === 'archived' || rawView === 'all' ? rawView : 'active';
  const parsedOffset = Math.max(0, Number.parseInt(offset, 10) || 0);
  const hasExplicitLimit = limit !== undefined && limit !== null && limit !== '';
  const parsedLimit = hasExplicitLimit
    ? Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 50))
    : 0;
  const wantArchivedPayload = Boolean(includeArchived);

  const ctx = resolveExternalCodexScopeContext({
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  if (!ctx.ok) {
    if (ctx.errorCode === 'scope_required' || ctx.errorCode === 'git_repo_required') {
      return {
        ok: false,
        result: {
          ok: true,
          scoped: false,
          hasGitRepo: ctx.errorCode !== 'git_repo_required',
          errorCode: ctx.errorCode,
          scopeKey: '',
          view: normalizedView,
          sessions: [],
          ...(wantArchivedPayload ? { archivedSessions: [] } : {}),
          activeCount: 0,
          archivedCount: 0,
          totalCount: 0,
          offset: parsedOffset,
          ...(parsedLimit > 0 ? { limit: parsedLimit } : {}),
          hasMore: false,
          locale: resolveAppLocale(),
        },
      };
    }
    return {
      ok: false,
      result: {
        ok: false,
        statusCode: ctx.statusCode || 403,
        errorCode: ctx.errorCode || 'forbidden_cross_project',
        error: ctx.error,
        view: normalizedView,
        sessions: [],
        ...(wantArchivedPayload ? { archivedSessions: [] } : {}),
        activeCount: 0,
        archivedCount: 0,
        totalCount: 0,
        offset: parsedOffset,
        ...(parsedLimit > 0 ? { limit: parsedLimit } : {}),
        hasMore: false,
        locale: resolveAppLocale(),
      },
    };
  }

  return { ok: true, ctx, normalizedView, parsedOffset, parsedLimit, wantArchivedPayload };
}

function finalizeExternalCodexListResult({
  ctx,
  res,
  normalizedView,
  wantArchivedPayload,
  parsedOffset,
  parsedLimit,
  stateDir = '',
}) {
  const archivedMap = listArchivedExternalCodexSessions(ctx.scopeKey, {
    stateDir,
    excludeSessionIds: ctx.managedSessionIds,
  });
  const isEligibleArchiveEntry =
    archivedMap.size > 0 ? buildExternalArchiveEntryEligibilityChecker(ctx) : null;

  const activeSessions = [];
  const archivedSessions = [];
  const seenArchivedLower = new Set();

  for (const sess of res.sessions || []) {
    const sidLower = String(sess?.sessionId || '').trim().toLowerCase();
    const archEntry = sidLower ? archivedMap.get(sidLower) : null;
    if (archEntry) {
      seenArchivedLower.add(sidLower);
      archivedSessions.push({
        ...sess,
        archived: true,
        archivedAt: archEntry.archivedAt || '',
        missingOnDisk: false,
      });
    } else {
      activeSessions.push({
        ...sess,
        archived: false,
        archivedAt: '',
      });
    }
  }

  if (archivedMap.size > seenArchivedLower.size) {
    for (const [sidLower, archEntry] of archivedMap.entries()) {
      if (seenArchivedLower.has(sidLower)) continue;
      if (!isEligibleArchiveEntry?.(archEntry)) continue;
      archivedSessions.push(buildSummaryFromExternalArchiveSnapshot(archEntry));
    }
  }

  archivedSessions.sort((a, b) => {
    const ab = Date.parse(b.archivedAt || '') || 0;
    const aa = Date.parse(a.archivedAt || '') || 0;
    if (ab !== aa) return ab - aa;
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    if (tb !== ta) return tb - ta;
    return String(b.sessionId || '').localeCompare(String(a.sessionId || ''));
  });

  let viewPool;
  if (normalizedView === 'archived') {
    viewPool = archivedSessions;
  } else if (normalizedView === 'all') {
    viewPool = [...activeSessions, ...archivedSessions].sort((a, b) => {
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      if (tb !== ta) return tb - ta;
      return String(b.sessionId || '').localeCompare(String(a.sessionId || ''));
    });
  } else {
    viewPool = activeSessions;
  }

  const totalViewCount = viewPool.length;
  const sliced =
    parsedLimit > 0
      ? viewPool.slice(parsedOffset, parsedOffset + parsedLimit)
      : parsedOffset > 0
        ? viewPool.slice(parsedOffset)
        : viewPool;
  const hasMore = parsedOffset + sliced.length < totalViewCount;

  return {
    ok: true,
    scoped: true,
    hasGitRepo: ctx.hasGitRepo,
    scopeKey: ctx.scopeKey,
    repoRoot: ctx.repoRoot,
    view: normalizedView,
    sessions: sliced,
    ...(wantArchivedPayload ? { archivedSessions } : {}),
    activeCount: activeSessions.length,
    archivedCount: archivedSessions.length,
    totalCount: activeSessions.length + archivedSessions.length,
    offset: parsedOffset,
    ...(parsedLimit > 0 ? { limit: parsedLimit } : {}),
    hasMore,
    cacheHit: res.cacheHit,
    locale: resolveAppLocale(),
  };
}

/**
 * Lists read-only external native Codex CLI sessions (`~/.codex/sessions`) scoped strictly
 * to the resolved project (`repoRoot` + its managed/Git worktrees), excluding managed `thr-NNN` sessions,
 * and applying APT-local per-scope soft-archive state (`view=active|archived|all`).
 */
export function listExternalCodexSessions(params = {}) {
  const prep = prepareExternalCodexListParams(params);
  if (!prep.ok) return prep.result;

  const { ctx, normalizedView, parsedOffset, parsedLimit, wantArchivedPayload } = prep;
  const { refresh = false, sessionsDir = '', codexHome = '', stateDir = '' } = params;
  const res = discoverExternalCodexSessions({
    sessionsDir,
    codexHome,
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
    managedSessionIds: ctx.managedSessionIds,
    forceRefresh: Boolean(refresh),
  });

  return finalizeExternalCodexListResult({
    ctx,
    res,
    normalizedView,
    wantArchivedPayload,
    parsedOffset,
    parsedLimit,
    stateDir,
  });
}

/**
 * Asynchronous counterpart to `listExternalCodexSessions`.
 */
export async function listExternalCodexSessionsAsync(params = {}) {
  const prep = prepareExternalCodexListParams(params);
  if (!prep.ok) return prep.result;

  const { ctx, normalizedView, parsedOffset, parsedLimit, wantArchivedPayload } = prep;
  const { refresh = false, sessionsDir = '', codexHome = '', stateDir = '' } = params;
  const res = await discoverExternalCodexSessionsAsync({
    sessionsDir,
    codexHome,
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
    managedSessionIds: ctx.managedSessionIds,
    forceRefresh: Boolean(refresh),
  });

  return finalizeExternalCodexListResult({
    ctx,
    res,
    normalizedView,
    wantArchivedPayload,
    parsedOffset,
    parsedLimit,
    stateDir,
  });
}

function finalizeExternalCodexDetailResult({ ctx, detail, sessionId, stateDir = '' }) {
  if (!detail.ok) {
    return {
      ...detail,
      scopeKey: ctx.scopeKey,
      locale: resolveAppLocale(),
    };
  }

  const sidLower = String(sessionId || '').trim().toLowerCase();
  const archivedMap = listArchivedExternalCodexSessions(ctx.scopeKey, {
    stateDir,
    excludeSessionIds: ctx.managedSessionIds,
  });
  const archEntry = sidLower ? archivedMap.get(sidLower) || null : null;
  const archived = Boolean(archEntry);
  const archivedAt = archEntry?.archivedAt || '';

  return {
    ...detail,
    ...(detail.session
      ? {
          session: {
            ...detail.session,
            archived,
            archivedAt,
          },
        }
      : {}),
    archived,
    archivedAt,
    scopeKey: ctx.scopeKey,
    locale: resolveAppLocale(),
  };
}

/**
 * Loads the read-only timeline detail for a single external native Codex session ID,
 * enforcing fail-closed `CODEX_SESSION_ID_RE` validation, `stamp` short-circuit,
 * archive state decoration, and cross-project `cwd` isolation.
 */
export function getExternalCodexSessionDetail({
  sessionId = '',
  clientStamp = '',
  stamp = '',
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  stateDir = '',
} = {}) {
  const ctx = resolveExternalCodexScopeContext({
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  if (!ctx.ok) {
    return {
      ok: false,
      statusCode: ctx.statusCode || 403,
      errorCode: ctx.errorCode || 'scope_required',
      error: ctx.error,
      locale: resolveAppLocale(),
    };
  }

  const detail = loadExternalCodexSessionDetail({
    sessionId,
    clientStamp: clientStamp || stamp || '',
    sessionsDir,
    codexHome,
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
    managedSessionIds: ctx.managedSessionIds,
  });

  return finalizeExternalCodexDetailResult({ ctx, detail, sessionId, stateDir });
}

/**
 * Asynchronous counterpart to `getExternalCodexSessionDetail`.
 */
export async function getExternalCodexSessionDetailAsync({
  sessionId = '',
  clientStamp = '',
  stamp = '',
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  stateDir = '',
} = {}) {
  const ctx = resolveExternalCodexScopeContext({
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  if (!ctx.ok) {
    return {
      ok: false,
      statusCode: ctx.statusCode || 403,
      errorCode: ctx.errorCode || 'scope_required',
      error: ctx.error,
      locale: resolveAppLocale(),
    };
  }

  const detail = await loadExternalCodexSessionDetailAsync({
    sessionId,
    clientStamp: clientStamp || stamp || '',
    sessionsDir,
    codexHome,
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
    managedSessionIds: ctx.managedSessionIds,
  });

  return finalizeExternalCodexDetailResult({ ctx, detail, sessionId, stateDir });
}

function prepareExternalCodexMutationInputs({
  action,
  idsField,
  sessionId = '',
  sessionIds = undefined,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
}) {
  const ctx = resolveExternalCodexScopeContext({
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  if (!ctx.ok) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        action,
        statusCode: ctx.statusCode || 403,
        errorCode: ctx.errorCode || 'scope_required',
        error: ctx.error,
        [idsField]: [],
        archivedCount: 0,
        locale: resolveAppLocale(),
      },
    };
  }

  const parsed = parseExternalCodexArchiveSessionIds({ sessionId, sessionIds });
  if (!parsed.ok) {
    return {
      ok: false,
      errorResult: {
        ok: false,
        action,
        statusCode: parsed.statusCode,
        errorCode: parsed.errorCode,
        error: parsed.error,
        [idsField]: [],
        archivedCount: 0,
        scopeKey: ctx.scopeKey,
        locale: resolveAppLocale(),
      },
    };
  }

  return { ok: true, ctx, parsed };
}

function finalizeExternalCodexArchiveWrite({ ctx, verified, stateDir = '' }) {
  if (!verified.ok) {
    return {
      ok: false,
      action: 'external_codex_archive',
      statusCode: verified.statusCode || 403,
      errorCode: verified.errorCode || 'scope_required',
      error: verified.error,
      archivedIds: [],
      archivedCount: 0,
      scopeKey: ctx.scopeKey,
      locale: resolveAppLocale(),
    };
  }

  const matchedSummaries = [];
  for (const item of verified.results) {
    if (item.status === 'managed') {
      return {
        ok: false,
        action: 'external_codex_archive',
        statusCode: 403,
        errorCode: 'managed_thread_session',
        error: 'Access denied: Codex session is already managed by APT.',
        archivedIds: [],
        archivedCount: 0,
        scopeKey: ctx.scopeKey,
        locale: resolveAppLocale(),
      };
    }
    if (item.status === 'forbidden_cross_project') {
      return {
        ok: false,
        action: 'external_codex_archive',
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: 'Access denied: external Codex session belongs to a different project.',
        archivedIds: [],
        archivedCount: 0,
        scopeKey: ctx.scopeKey,
        locale: resolveAppLocale(),
      };
    }
    if (item.status !== 'matched' || !item.summary) {
      return {
        ok: false,
        action: 'external_codex_archive',
        statusCode: 404,
        errorCode: 'session_not_found',
        error: `External Codex session "${item.sessionId}" not found.`,
        archivedIds: [],
        archivedCount: 0,
        scopeKey: ctx.scopeKey,
        locale: resolveAppLocale(),
      };
    }
    matchedSummaries.push(item.summary);
  }

  const isEligibleArchiveEntry = buildExternalArchiveEntryEligibilityChecker(ctx);
  const writeRes = archiveExternalCodexSessionsInStore({
    scopeKey: ctx.scopeKey,
    entries: matchedSummaries,
    excludeSessionIds: ctx.managedSessionIds,
    countFilter: isEligibleArchiveEntry,
    stateDir,
  });

  return {
    ok: true,
    action: 'external_codex_archive',
    scopeKey: ctx.scopeKey,
    archivedIds: writeRes.archivedIds,
    newlyArchivedIds: writeRes.newlyArchivedIds,
    alreadyArchivedIds: writeRes.alreadyArchivedIds,
    archivedCount: writeRes.archivedCount,
    archivedAt: writeRes.archivedAt,
    locale: resolveAppLocale(),
  };
}

/**
 * Soft-archives one or more external native Codex sessions for the resolved project scope
 * inside APT's own atomic state store (never modifying `~/.codex/`).
 */
export function archiveExternalCodexSessions({
  sessionId = '',
  sessionIds = undefined,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  stateDir = '',
} = {}) {
  const prep = prepareExternalCodexMutationInputs({
    action: 'external_codex_archive',
    idsField: 'archivedIds',
    sessionId,
    sessionIds,
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  if (!prep.ok) return prep.errorResult;

  const { ctx, parsed } = prep;
  const verified = resolveExternalCodexSessionSummariesByIds({
    sessionIds: parsed.ids,
    sessionsDir,
    codexHome,
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
    managedSessionIds: ctx.managedSessionIds,
  });

  return finalizeExternalCodexArchiveWrite({ ctx, verified, stateDir });
}

/**
 * Asynchronous counterpart to `archiveExternalCodexSessions`.
 */
export async function archiveExternalCodexSessionsAsync({
  sessionId = '',
  sessionIds = undefined,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  stateDir = '',
} = {}) {
  const prep = prepareExternalCodexMutationInputs({
    action: 'external_codex_archive',
    idsField: 'archivedIds',
    sessionId,
    sessionIds,
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  if (!prep.ok) return prep.errorResult;

  const { ctx, parsed } = prep;
  const verified = await resolveExternalCodexSessionSummariesByIdsAsync({
    sessionIds: parsed.ids,
    sessionsDir,
    codexHome,
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
    managedSessionIds: ctx.managedSessionIds,
  });

  return finalizeExternalCodexArchiveWrite({ ctx, verified, stateDir });
}

function finalizeExternalCodexUnarchiveWrite({ ctx, verified, parsed, stateDir = '' }) {
  if (!verified.ok) {
    return {
      ok: false,
      action: 'external_codex_unarchive',
      statusCode: verified.statusCode || 403,
      errorCode: verified.errorCode || 'scope_required',
      error: verified.error,
      unarchivedIds: [],
      archivedCount: 0,
      scopeKey: ctx.scopeKey,
      locale: resolveAppLocale(),
    };
  }

  const archivedMap = listArchivedExternalCodexSessions(ctx.scopeKey, {
    stateDir,
    excludeSessionIds: ctx.managedSessionIds,
  });
  const isEligibleArchiveEntry = buildExternalArchiveEntryEligibilityChecker(ctx);

  for (const item of verified.results) {
    if (item.status === 'managed') {
      return {
        ok: false,
        action: 'external_codex_unarchive',
        statusCode: 403,
        errorCode: 'managed_thread_session',
        error: 'Access denied: Codex session is already managed by APT.',
        unarchivedIds: [],
        archivedCount: 0,
        scopeKey: ctx.scopeKey,
        locale: resolveAppLocale(),
      };
    }
    if (item.status === 'matched') continue;

    const storedEntry = archivedMap.get(item.sessionId.toLowerCase()) || null;
    if (item.status === 'forbidden_cross_project') {
      if (storedEntry && isEligibleArchiveEntry(storedEntry)) {
        continue;
      }
      return {
        ok: false,
        action: 'external_codex_unarchive',
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: 'Access denied: external Codex session belongs to a different project.',
        unarchivedIds: [],
        archivedCount: 0,
        scopeKey: ctx.scopeKey,
        locale: resolveAppLocale(),
      };
    }
    if (item.status === 'not_found') {
      if (!storedEntry) {
        return {
          ok: false,
          action: 'external_codex_unarchive',
          statusCode: 404,
          errorCode: 'session_not_found',
          error: `External Codex session "${item.sessionId}" not found.`,
          unarchivedIds: [],
          archivedCount: 0,
          scopeKey: ctx.scopeKey,
          locale: resolveAppLocale(),
        };
      }
      if (!isEligibleArchiveEntry(storedEntry)) {
        return {
          ok: false,
          action: 'external_codex_unarchive',
          statusCode: 403,
          errorCode: 'forbidden_cross_project',
          error: 'Access denied: archived session record does not match the current project scope.',
          unarchivedIds: [],
          archivedCount: 0,
          scopeKey: ctx.scopeKey,
          locale: resolveAppLocale(),
        };
      }
    }
  }

  const writeRes = unarchiveExternalCodexSessionsInStore({
    scopeKey: ctx.scopeKey,
    sessionIds: parsed.ids,
    excludeSessionIds: ctx.managedSessionIds,
    countFilter: isEligibleArchiveEntry,
    stateDir,
  });

  return {
    ok: true,
    action: 'external_codex_unarchive',
    scopeKey: ctx.scopeKey,
    unarchivedIds: writeRes.unarchivedIds,
    newlyUnarchivedIds: writeRes.newlyUnarchivedIds,
    alreadyUnarchivedIds: writeRes.alreadyUnarchivedIds,
    archivedCount: writeRes.archivedCount,
    locale: resolveAppLocale(),
  };
}

/**
 * Losslessly restores (unarchives) one or more soft-archived external native Codex sessions
 * for the resolved project scope, enforcing fail-closed scope and ownership verification.
 */
export function unarchiveExternalCodexSessions({
  sessionId = '',
  sessionIds = undefined,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  stateDir = '',
} = {}) {
  const prep = prepareExternalCodexMutationInputs({
    action: 'external_codex_unarchive',
    idsField: 'unarchivedIds',
    sessionId,
    sessionIds,
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  if (!prep.ok) return prep.errorResult;

  const { ctx, parsed } = prep;
  const verified = resolveExternalCodexSessionSummariesByIds({
    sessionIds: parsed.ids,
    sessionsDir,
    codexHome,
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
    managedSessionIds: ctx.managedSessionIds,
  });

  return finalizeExternalCodexUnarchiveWrite({ ctx, verified, parsed, stateDir });
}

/**
 * Asynchronous counterpart to `unarchiveExternalCodexSessions`.
 */
export async function unarchiveExternalCodexSessionsAsync({
  sessionId = '',
  sessionIds = undefined,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  stateDir = '',
} = {}) {
  const prep = prepareExternalCodexMutationInputs({
    action: 'external_codex_unarchive',
    idsField: 'unarchivedIds',
    sessionId,
    sessionIds,
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
  });
  if (!prep.ok) return prep.errorResult;

  const { ctx, parsed } = prep;
  const verified = await resolveExternalCodexSessionSummariesByIdsAsync({
    sessionIds: parsed.ids,
    sessionsDir,
    codexHome,
    repoRoot: ctx.repoRoot,
    worktreePaths: ctx.worktreePaths,
    autoCollectWorktrees: false,
    managedSessionIds: ctx.managedSessionIds,
  });

  return finalizeExternalCodexUnarchiveWrite({ ctx, verified, parsed, stateDir });
}

function resolveClaudeExternalTransportFlag(scopeKey = '', workspacePath = '') {
  try {
    const settings = loadSettings();
    const eff = resolveEffectiveClaudeSettings(settings, scopeKey, workspacePath);
    return eff?.transport === 'ssh' ? 'ssh' : 'local';
  } catch {
    return 'local';
  }
}

function normalizeExternalListEngineFilter(rawEngine = 'all') {
  if (rawEngine === undefined || rawEngine === null || rawEngine === '') {
    return { ok: true, engine: 'all' };
  }
  if (typeof rawEngine !== 'string') {
    return { ok: false, error: 'Engine filter must be "all", "codex", or "claude".' };
  }
  const s = rawEngine.trim().toLowerCase();
  if (!s || s === 'all') return { ok: true, engine: 'all' };
  if (s === 'codex' || s === 'claude') return { ok: true, engine: s };
  return {
    ok: false,
    error: `Unsupported engine filter "${rawEngine}". Expected "all", "codex", or "claude".`,
  };
}

function buildUnifiedSummaryFromExternalArchiveSnapshot(entry) {
  const engine = entry.engine === 'claude' ? 'claude' : 'codex';
  const sidLower = String(entry.sessionId || '').trim().toLowerCase();
  const defaultTitle =
    engine === 'claude'
      ? `Claude ${entry.sessionId.slice(0, 8)}`
      : `Codex ${entry.sessionId.slice(0, 8)}`;
  const defaultResume =
    engine === 'claude'
      ? `claude --resume ${entry.sessionId}`
      : `codex resume ${entry.sessionId}`;
  return {
    engine,
    sessionId: entry.sessionId,
    compositeKey: `${engine}:${sidLower}`,
    title: entry.title || defaultTitle,
    cwd: entry.cwd || '',
    branch: entry.branch || '',
    gitCommit: '',
    model: entry.model || '',
    reasoningEffort: '',
    cliVersion: '',
    modelProvider: engine === 'claude' ? 'anthropic' : '',
    originator: engine === 'claude' ? 'claude-code' : '',
    source: engine === 'claude' ? 'cli' : '',
    createdAt: entry.createdAt || entry.archivedAt || '',
    updatedAt: entry.updatedAt || entry.createdAt || entry.archivedAt || '',
    fileSize: Number(entry.fileSize) || 0,
    matchedVia: entry.matchedVia === 'worktree' ? 'worktree' : 'repo',
    readOnly: true,
    external: true,
    archived: true,
    archivedAt: entry.archivedAt || '',
    missingOnDisk: true,
    resumeCommand: entry.resumeCommand || defaultResume,
  };
}

function decorateDiscoveredSummary(sess, engine) {
  const sid = String(sess?.sessionId || '').trim();
  const sidLower = sid.toLowerCase();
  const defaultResume =
    engine === 'claude' ? (sid ? `claude --resume ${sid}` : '') : sid ? `codex resume ${sid}` : '';
  return {
    ...sess,
    engine,
    compositeKey: sidLower ? `${engine}:${sidLower}` : '',
    resumeCommand: sess?.resumeCommand || defaultResume,
  };
}

/**
 * Unified multi-engine external CLI session discovery (`codex` + `claude`),
 * enforcing fail-closed project scope, two-layer APT managed session deduplication,
 * zero implicit SSH dialing, partial engine failure isolation, and zero-schema soft-archive merge.
 */
export async function listExternalSessionsAsync({
  engine = 'all',
  view = 'active',
  includeArchived = false,
  refresh = false,
  limit = undefined,
  offset = 0,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  projectsDir = '',
  claudeConfigDir = '',
  stateDir = '',
  deps = {},
} = {}) {
  const engCheck = normalizeExternalListEngineFilter(engine);
  const rawView = String(view || 'active').trim().toLowerCase();
  const normalizedView =
    rawView === 'archived' || rawView === 'all' ? rawView : 'active';
  const parsedOffset = Math.max(0, Number.parseInt(offset, 10) || 0);
  const hasExplicitLimit = limit !== undefined && limit !== null && limit !== '';
  const parsedLimit = hasExplicitLimit
    ? Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 50))
    : 0;
  const wantArchivedPayload = Boolean(includeArchived);

  if (!engCheck.ok) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_engine',
      error: engCheck.error,
      engine: String(engine ?? ''),
      view: normalizedView,
      sessions: [],
      ...(wantArchivedPayload ? { archivedSessions: [] } : {}),
      activeCount: 0,
      archivedCount: 0,
      totalCount: 0,
      engineCounts: { codex: 0, claude: 0 },
      sources: {
        codex: { ok: false, count: 0, cacheHit: false },
        claude: { ok: false, count: 0, cacheHit: false },
      },
      claudeTransport: 'local',
      offset: parsedOffset,
      ...(parsedLimit > 0 ? { limit: parsedLimit } : {}),
      hasMore: false,
      locale: resolveAppLocale(),
    };
  }

  const engineFilter = engCheck.engine;
  const ctx = resolveExternalCodexScopeContext({
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
    includeManagedClaude: true,
  });

  if (!ctx.ok) {
    if (ctx.errorCode === 'scope_required' || ctx.errorCode === 'git_repo_required') {
      return {
        ok: true,
        scoped: false,
        hasGitRepo: ctx.errorCode !== 'git_repo_required',
        errorCode: ctx.errorCode,
        scopeKey: '',
        engine: engineFilter,
        view: normalizedView,
        sessions: [],
        ...(wantArchivedPayload ? { archivedSessions: [] } : {}),
        activeCount: 0,
        archivedCount: 0,
        totalCount: 0,
        engineCounts: { codex: 0, claude: 0 },
        sources: {
          codex: { ok: true, count: 0, cacheHit: false },
          claude: { ok: true, count: 0, cacheHit: false },
        },
        claudeTransport: 'local',
        offset: parsedOffset,
        ...(parsedLimit > 0 ? { limit: parsedLimit } : {}),
        hasMore: false,
        locale: resolveAppLocale(),
      };
    }
    return {
      ok: false,
      statusCode: ctx.statusCode || 403,
      errorCode: ctx.errorCode || 'forbidden_cross_project',
      error: ctx.error,
      engine: engineFilter,
      view: normalizedView,
      sessions: [],
      ...(wantArchivedPayload ? { archivedSessions: [] } : {}),
      activeCount: 0,
      archivedCount: 0,
      totalCount: 0,
      engineCounts: { codex: 0, claude: 0 },
      sources: {
        codex: { ok: false, count: 0, cacheHit: false },
        claude: { ok: false, count: 0, cacheHit: false },
      },
      claudeTransport: 'local',
      offset: parsedOffset,
      ...(parsedLimit > 0 ? { limit: parsedLimit } : {}),
      hasMore: false,
      locale: resolveAppLocale(),
    };
  }

  // Strictly read local transport flag without any SSH dialing or subprocess execution
  const claudeTransport = resolveClaudeExternalTransportFlag(ctx.scopeKey, ctx.repoRoot);

  const runCodex = engineFilter === 'all' || engineFilter === 'codex';
  const runClaude = engineFilter === 'all' || engineFilter === 'claude';
  const discoverCodexFn =
    typeof deps?.discoverCodexFn === 'function'
      ? deps.discoverCodexFn
      : discoverExternalCodexSessionsAsync;
  const discoverClaudeFn =
    typeof deps?.discoverClaudeFn === 'function'
      ? deps.discoverClaudeFn
      : discoverExternalClaudeSessionsAsync;

  const runSingleEngineDiscovery = async (targetEng) => {
    try {
      const res =
        targetEng === 'codex'
          ? await discoverCodexFn({
              sessionsDir,
              codexHome,
              repoRoot: ctx.repoRoot,
              worktreePaths: ctx.worktreePaths,
              autoCollectWorktrees: false,
              managedSessionIds: ctx.managedCodexSessionIds,
              forceRefresh: Boolean(refresh),
            })
          : await discoverClaudeFn({
              projectsDir,
              claudeConfigDir,
              repoRoot: ctx.repoRoot,
              worktreePaths: ctx.worktreePaths,
              autoCollectWorktrees: false,
              managedSessionIds: ctx.managedClaudeSessionIds,
              forceRefresh: Boolean(refresh),
            });
      if (!res || res.ok === false) {
        return {
          sessions: [],
          source: {
            ok: false,
            error: sanitizeModelDisplayText(res?.error || `Failed to discover ${targetEng} sessions.`),
            count: 0,
            cacheHit: false,
          },
        };
      }
      const list = Array.isArray(res.sessions)
        ? res.sessions.map((s) => decorateDiscoveredSummary(s, targetEng))
        : [];
      return {
        sessions: list,
        source: {
          ok: true,
          count: list.length,
          cacheHit: Boolean(res.cacheHit),
        },
      };
    } catch (err) {
      return {
        sessions: [],
        source: {
          ok: false,
          error: sanitizeModelDisplayText(err?.message || `Failed to discover ${targetEng} sessions.`),
          count: 0,
          cacheHit: false,
        },
      };
    }
  };

  const [codexRes, claudeRes] = await Promise.all([
    runCodex
      ? runSingleEngineDiscovery('codex')
      : Promise.resolve({
          sessions: [],
          source: { ok: true, skipped: true, count: 0, cacheHit: false },
        }),
    runClaude
      ? runSingleEngineDiscovery('claude')
      : Promise.resolve({
          sessions: [],
          source: { ok: true, skipped: true, count: 0, cacheHit: false },
        }),
  ]);

  const discoveredAll = [...codexRes.sessions, ...claudeRes.sessions];
  const archivedMap = listArchivedExternalSessions(ctx.scopeKey, {
    stateDir,
    engine: engineFilter,
    excludeCodexSessionIds: ctx.managedCodexSessionIds,
    excludeClaudeSessionIds: ctx.managedClaudeSessionIds,
  });
  const isEligibleArchiveEntry =
    archivedMap.size > 0 ? buildExternalArchiveEntryEligibilityChecker(ctx) : null;

  const activeSessions = [];
  const archivedSessions = [];
  const seenCompKeys = new Set();

  for (const sess of discoveredAll) {
    const compKey = sess.compositeKey;
    const archEntry = compKey ? archivedMap.get(compKey) : null;
    if (archEntry) {
      seenCompKeys.add(compKey);
      archivedSessions.push({
        ...sess,
        archived: true,
        archivedAt: archEntry.archivedAt || '',
        missingOnDisk: false,
      });
    } else {
      activeSessions.push({
        ...sess,
        archived: false,
        archivedAt: '',
      });
    }
  }

  if (archivedMap.size > seenCompKeys.size) {
    for (const [compKey, archEntry] of archivedMap.entries()) {
      if (seenCompKeys.has(compKey)) continue;
      if (!isEligibleArchiveEntry?.(archEntry)) continue;
      archivedSessions.push(buildUnifiedSummaryFromExternalArchiveSnapshot(archEntry));
    }
  }

  const compareUpdatedDesc = (a, b) => {
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    if (tb !== ta) return tb - ta;
    const sidCmp = String(b.sessionId || '').localeCompare(String(a.sessionId || ''));
    if (sidCmp !== 0) return sidCmp;
    return String(a.engine || '').localeCompare(String(b.engine || ''));
  };

  activeSessions.sort(compareUpdatedDesc);
  archivedSessions.sort((a, b) => {
    const ab = Date.parse(b.archivedAt || '') || 0;
    const aa = Date.parse(a.archivedAt || '') || 0;
    if (ab !== aa) return ab - aa;
    return compareUpdatedDesc(a, b);
  });

  let viewPool;
  if (normalizedView === 'archived') {
    viewPool = archivedSessions;
  } else if (normalizedView === 'all') {
    viewPool = [...activeSessions, ...archivedSessions].sort(compareUpdatedDesc);
  } else {
    viewPool = activeSessions;
  }

  const engineCounts = { codex: 0, claude: 0 };
  for (const item of viewPool) {
    if (item.engine === 'codex' || item.engine === 'claude') {
      engineCounts[item.engine] += 1;
    }
  }

  const totalViewCount = viewPool.length;
  const sliced =
    parsedLimit > 0
      ? viewPool.slice(parsedOffset, parsedOffset + parsedLimit)
      : parsedOffset > 0
        ? viewPool.slice(parsedOffset)
        : viewPool;
  const hasMore = parsedOffset + sliced.length < totalViewCount;

  return {
    ok: true,
    scoped: true,
    hasGitRepo: ctx.hasGitRepo,
    scopeKey: ctx.scopeKey,
    repoRoot: ctx.repoRoot,
    engine: engineFilter,
    view: normalizedView,
    sessions: sliced,
    ...(wantArchivedPayload ? { archivedSessions } : {}),
    activeCount: activeSessions.length,
    archivedCount: archivedSessions.length,
    totalCount: activeSessions.length + archivedSessions.length,
    engineCounts,
    sources: {
      codex: codexRes.source,
      claude: claudeRes.source,
    },
    claudeTransport,
    offset: parsedOffset,
    ...(parsedLimit > 0 ? { limit: parsedLimit } : {}),
    hasMore,
    cacheHit: Boolean(
      (runCodex ? codexRes.source.cacheHit : true) &&
        (runClaude ? claudeRes.source.cacheHit : true),
    ),
    locale: resolveAppLocale(),
  };
}

/**
 * Loads the read-only timeline detail for a single external Codex or Claude Code session ID,
 * enforcing required `engine`, managed session exclusion, `stamp` short-circuit, archive state,
 * and cross-project `cwd` isolation.
 */
export async function getExternalSessionDetailAsync({
  engine = '',
  sessionId = '',
  clientStamp = '',
  stamp = '',
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  projectsDir = '',
  claudeConfigDir = '',
  stateDir = '',
} = {}) {
  let eng = '';
  try {
    eng = normalizeExternalSessionEngine(engine);
  } catch (err) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_engine',
      error: err.message,
      locale: resolveAppLocale(),
    };
  }

  const ctx = resolveExternalCodexScopeContext({
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
    includeManagedClaude: true,
  });
  if (!ctx.ok) {
    return {
      ok: false,
      statusCode: ctx.statusCode || 403,
      errorCode: ctx.errorCode || 'scope_required',
      error: ctx.error,
      engine: eng,
      locale: resolveAppLocale(),
    };
  }

  const detail =
    eng === 'claude'
      ? await loadExternalClaudeSessionDetailAsync({
          sessionId,
          clientStamp: clientStamp || stamp || '',
          projectsDir,
          claudeConfigDir,
          repoRoot: ctx.repoRoot,
          worktreePaths: ctx.worktreePaths,
          autoCollectWorktrees: false,
          managedSessionIds: ctx.managedClaudeSessionIds,
        })
      : await loadExternalCodexSessionDetailAsync({
          sessionId,
          clientStamp: clientStamp || stamp || '',
          sessionsDir,
          codexHome,
          repoRoot: ctx.repoRoot,
          worktreePaths: ctx.worktreePaths,
          autoCollectWorktrees: false,
          managedSessionIds: ctx.managedCodexSessionIds,
        });

  if (!detail.ok) {
    return {
      ...detail,
      engine: eng,
      scopeKey: ctx.scopeKey,
      locale: resolveAppLocale(),
    };
  }

  const sidLower = String(sessionId || '').trim().toLowerCase();
  const compositeKey = sidLower ? `${eng}:${sidLower}` : '';
  const archivedMap = listArchivedExternalSessions(ctx.scopeKey, {
    stateDir,
    engine: eng,
    excludeCodexSessionIds: ctx.managedCodexSessionIds,
    excludeClaudeSessionIds: ctx.managedClaudeSessionIds,
  });
  const archEntry = compositeKey ? archivedMap.get(compositeKey) || null : null;
  const archived = Boolean(archEntry);
  const archivedAt = archEntry?.archivedAt || '';
  const claudeTransport =
    eng === 'claude' ? resolveClaudeExternalTransportFlag(ctx.scopeKey, ctx.repoRoot) : undefined;

  return {
    ...detail,
    engine: eng,
    ...(compositeKey ? { compositeKey } : {}),
    ...(detail.session
      ? {
          session: {
            ...decorateDiscoveredSummary(detail.session, eng),
            archived,
            archivedAt,
          },
        }
      : {}),
    archived,
    archivedAt,
    ...(claudeTransport ? { claudeTransport } : {}),
    scopeKey: ctx.scopeKey,
    locale: resolveAppLocale(),
  };
}

function parseExternalSessionMutationItems({
  engine = '',
  sessionId = '',
  sessionIds = undefined,
  items = undefined,
} = {}) {
  const rawList = [];

  if (items !== undefined && items !== null && items !== '') {
    let parsedItems = items;
    if (typeof items === 'string') {
      const trimmed = items.trim();
      if (!trimmed.startsWith('[')) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_request',
          error: 'items must be an array of { engine, sessionId } objects.',
          items: [],
        };
      }
      try {
        parsedItems = JSON.parse(trimmed);
      } catch {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_request',
          error: 'Malformed items array.',
          items: [],
        };
      }
    }
    if (!Array.isArray(parsedItems)) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_request',
        error: 'items must be an array of { engine, sessionId } objects.',
        items: [],
      };
    }
    for (const el of parsedItems) {
      if (!el || typeof el !== 'object' || Array.isArray(el)) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_request',
          error: 'Each item must be an object with { engine, sessionId }.',
          items: [],
        };
      }
      rawList.push({ engine: el.engine, sessionId: el.sessionId });
    }
  }

  if (sessionId !== undefined && sessionId !== null && sessionId !== '') {
    if (typeof sessionId !== 'string') {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_session_id',
        error: 'Invalid session ID format.',
        items: [],
      };
    }
    if (sessionId.trim()) {
      rawList.push({ engine, sessionId });
    }
  }

  if (sessionIds !== undefined && sessionIds !== null && sessionIds !== '') {
    let batchIds = sessionIds;
    if (typeof sessionIds === 'string') {
      const trimmed = sessionIds.trim();
      if (!trimmed.startsWith('[')) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_session_id',
          error: 'sessionIds must be an array of valid session IDs.',
          items: [],
        };
      }
      try {
        batchIds = JSON.parse(trimmed);
      } catch {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_session_id',
          error: 'Malformed sessionIds array.',
          items: [],
        };
      }
    }
    if (!Array.isArray(batchIds)) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_session_id',
        error: 'sessionIds must be an array of valid session IDs.',
        items: [],
      };
    }
    for (const sid of batchIds) {
      rawList.push({ engine, sessionId: sid });
    }
  }

  if (rawList.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_session_id',
      error: 'At least one valid external session target is required.',
      items: [],
    };
  }

  if (rawList.length > MAX_EXTERNAL_ARCHIVE_BATCH) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'batch_limit_exceeded',
      error: `Batch limit exceeded (max ${MAX_EXTERNAL_ARCHIVE_BATCH} session targets).`,
      items: [],
    };
  }

  const deduped = [];
  const seenComp = new Set();
  for (const raw of rawList) {
    let itemEngine = '';
    try {
      itemEngine = normalizeExternalSessionEngine(raw.engine);
    } catch (err) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_engine',
        error: err.message,
        items: [],
      };
    }
    const cleanSid = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
    const validSid =
      itemEngine === 'claude'
        ? isValidExternalClaudeSessionId(cleanSid)
        : Boolean(cleanSid && CODEX_SESSION_ID_RE.test(cleanSid));
    if (!validSid) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_session_id',
        error: `Invalid ${itemEngine} session ID format.`,
        items: [],
      };
    }
    const sidLower = cleanSid.toLowerCase();
    const compositeKey = `${itemEngine}:${sidLower}`;
    if (seenComp.has(compositeKey)) continue;
    seenComp.add(compositeKey);
    deduped.push({
      engine: itemEngine,
      sessionId: cleanSid,
      sidLower,
      compositeKey,
    });
  }

  return { ok: true, items: deduped };
}

async function resolveUnifiedExternalMutationTargets({
  ctx,
  items,
  sessionsDir = '',
  codexHome = '',
  projectsDir = '',
  claudeConfigDir = '',
}) {
  const codexIds = items.filter((it) => it.engine === 'codex').map((it) => it.sessionId);
  const claudeIds = items.filter((it) => it.engine === 'claude').map((it) => it.sessionId);

  const [codexVerified, claudeVerified] = await Promise.all([
    codexIds.length > 0
      ? resolveExternalCodexSessionSummariesByIdsAsync({
          sessionIds: codexIds,
          sessionsDir,
          codexHome,
          repoRoot: ctx.repoRoot,
          worktreePaths: ctx.worktreePaths,
          autoCollectWorktrees: false,
          managedSessionIds: ctx.managedCodexSessionIds,
        })
      : Promise.resolve({ ok: true, results: [] }),
    claudeIds.length > 0
      ? resolveExternalClaudeSessionSummariesByIdsAsync({
          sessionIds: claudeIds,
          projectsDir,
          claudeConfigDir,
          repoRoot: ctx.repoRoot,
          worktreePaths: ctx.worktreePaths,
          autoCollectWorktrees: false,
          managedSessionIds: ctx.managedClaudeSessionIds,
        })
      : Promise.resolve({ ok: true, results: [] }),
  ]);

  if (!codexVerified.ok) return { ok: false, errorSource: codexVerified };
  if (!claudeVerified.ok) return { ok: false, errorSource: claudeVerified };

  const byComposite = new Map();
  for (const r of codexVerified.results || []) {
    byComposite.set(`codex:${String(r.sessionId || '').toLowerCase()}`, {
      ...r,
      engine: 'codex',
      compositeKey: `codex:${String(r.sessionId || '').toLowerCase()}`,
    });
  }
  for (const r of claudeVerified.results || []) {
    byComposite.set(`claude:${String(r.sessionId || '').toLowerCase()}`, {
      ...r,
      engine: 'claude',
      compositeKey: `claude:${String(r.sessionId || '').toLowerCase()}`,
    });
  }

  const orderedResults = items.map(
    (it) =>
      byComposite.get(it.compositeKey) || {
        engine: it.engine,
        sessionId: it.sessionId,
        compositeKey: it.compositeKey,
        status: 'not_found',
        summary: null,
      },
  );
  return { ok: true, orderedResults };
}

/**
 * Soft-archives one or more external Codex and/or Claude Code sessions (including mixed batches)
 * for the resolved project scope inside APT's SQLite store.
 */
export async function archiveExternalSessionsAsync({
  engine = '',
  sessionId = '',
  sessionIds = undefined,
  items = undefined,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  projectsDir = '',
  claudeConfigDir = '',
  stateDir = '',
} = {}) {
  const ctx = resolveExternalCodexScopeContext({
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
    includeManagedClaude: true,
  });
  const emptyErr = (statusCode, errorCode, error, outScopeKey = '') => ({
    ok: false,
    action: 'external_sessions_archive',
    statusCode,
    errorCode,
    error,
    archivedItems: [],
    archivedIds: [],
    archivedCount: 0,
    engineCounts: { codex: 0, claude: 0 },
    ...(outScopeKey ? { scopeKey: outScopeKey } : {}),
    locale: resolveAppLocale(),
  });
  if (!ctx.ok) {
    return emptyErr(ctx.statusCode || 403, ctx.errorCode || 'scope_required', ctx.error);
  }

  const parsed = parseExternalSessionMutationItems({ engine, sessionId, sessionIds, items });
  if (!parsed.ok) {
    return emptyErr(parsed.statusCode, parsed.errorCode, parsed.error, ctx.scopeKey);
  }

  const resolved = await resolveUnifiedExternalMutationTargets({
    ctx,
    items: parsed.items,
    sessionsDir,
    codexHome,
    projectsDir,
    claudeConfigDir,
  });
  if (!resolved.ok) {
    const errSrc = resolved.errorSource || {};
    return emptyErr(
      errSrc.statusCode || 403,
      errSrc.errorCode || 'scope_required',
      errSrc.error || 'Failed to verify external sessions.',
      ctx.scopeKey,
    );
  }

  const matchedEntries = [];
  for (const item of resolved.orderedResults) {
    if (item.status === 'managed') {
      return emptyErr(
        403,
        'managed_thread_session',
        `Access denied: ${item.engine} session is already managed by APT.`,
        ctx.scopeKey,
      );
    }
    if (item.status === 'forbidden_cross_project') {
      return emptyErr(
        403,
        'forbidden_cross_project',
        `Access denied: external ${item.engine} session belongs to a different project.`,
        ctx.scopeKey,
      );
    }
    if (item.status !== 'matched' || !item.summary) {
      return emptyErr(
        404,
        'session_not_found',
        `External ${item.engine} session "${item.sessionId}" not found.`,
        ctx.scopeKey,
      );
    }
    matchedEntries.push({ ...item.summary, engine: item.engine });
  }

  const isEligibleArchiveEntry = buildExternalArchiveEntryEligibilityChecker(ctx);
  const writeRes = archiveExternalSessionsInStore({
    scopeKey: ctx.scopeKey,
    entries: matchedEntries,
    excludeCodexSessionIds: ctx.managedCodexSessionIds,
    excludeClaudeSessionIds: ctx.managedClaudeSessionIds,
    countFilter: isEligibleArchiveEntry,
    stateDir,
  });

  return {
    ok: true,
    action: 'external_sessions_archive',
    scopeKey: ctx.scopeKey,
    archivedItems: writeRes.archivedItems,
    newlyArchivedItems: writeRes.newlyArchivedItems,
    alreadyArchivedItems: writeRes.alreadyArchivedItems,
    archivedIds: writeRes.archivedIds,
    newlyArchivedIds: writeRes.newlyArchivedIds,
    alreadyArchivedIds: writeRes.alreadyArchivedIds,
    archivedCount: writeRes.archivedCount,
    engineCounts: writeRes.engineCounts,
    archivedAt: writeRes.archivedAt,
    locale: resolveAppLocale(),
  };
}

/**
 * Losslessly restores (unarchives) one or more soft-archived external Codex and/or Claude Code
 * sessions (including mixed batches) for the resolved project scope.
 */
export async function unarchiveExternalSessionsAsync({
  engine = '',
  sessionId = '',
  sessionIds = undefined,
  items = undefined,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  sessionsDir = '',
  codexHome = '',
  projectsDir = '',
  claudeConfigDir = '',
  stateDir = '',
} = {}) {
  const ctx = resolveExternalCodexScopeContext({
    workspacePath,
    workspace,
    workspaceKey,
    scopeKey,
    coordinatorId,
    conversationId,
    projectId,
    includeManagedClaude: true,
  });
  const emptyErr = (statusCode, errorCode, error, outScopeKey = '') => ({
    ok: false,
    action: 'external_sessions_unarchive',
    statusCode,
    errorCode,
    error,
    unarchivedItems: [],
    unarchivedIds: [],
    archivedCount: 0,
    engineCounts: { codex: 0, claude: 0 },
    ...(outScopeKey ? { scopeKey: outScopeKey } : {}),
    locale: resolveAppLocale(),
  });
  if (!ctx.ok) {
    return emptyErr(ctx.statusCode || 403, ctx.errorCode || 'scope_required', ctx.error);
  }

  const parsed = parseExternalSessionMutationItems({ engine, sessionId, sessionIds, items });
  if (!parsed.ok) {
    return emptyErr(parsed.statusCode, parsed.errorCode, parsed.error, ctx.scopeKey);
  }

  const resolved = await resolveUnifiedExternalMutationTargets({
    ctx,
    items: parsed.items,
    sessionsDir,
    codexHome,
    projectsDir,
    claudeConfigDir,
  });
  if (!resolved.ok) {
    const errSrc = resolved.errorSource || {};
    return emptyErr(
      errSrc.statusCode || 403,
      errSrc.errorCode || 'scope_required',
      errSrc.error || 'Failed to verify external sessions.',
      ctx.scopeKey,
    );
  }

  const archivedMap = listArchivedExternalSessions(ctx.scopeKey, {
    stateDir,
    engine: 'all',
    excludeCodexSessionIds: ctx.managedCodexSessionIds,
    excludeClaudeSessionIds: ctx.managedClaudeSessionIds,
  });
  const isEligibleArchiveEntry = buildExternalArchiveEntryEligibilityChecker(ctx);

  for (const item of resolved.orderedResults) {
    if (item.status === 'managed') {
      return emptyErr(
        403,
        'managed_thread_session',
        `Access denied: ${item.engine} session is already managed by APT.`,
        ctx.scopeKey,
      );
    }
    if (item.status === 'matched') continue;

    const storedEntry = archivedMap.get(item.compositeKey) || null;
    if (item.status === 'forbidden_cross_project') {
      if (storedEntry && isEligibleArchiveEntry(storedEntry)) {
        continue;
      }
      return emptyErr(
        403,
        'forbidden_cross_project',
        `Access denied: external ${item.engine} session belongs to a different project.`,
        ctx.scopeKey,
      );
    }
    if (item.status === 'not_found') {
      if (!storedEntry) {
        return emptyErr(
          404,
          'session_not_found',
          `External ${item.engine} session "${item.sessionId}" not found.`,
          ctx.scopeKey,
        );
      }
      if (!isEligibleArchiveEntry(storedEntry)) {
        return emptyErr(
          403,
          'forbidden_cross_project',
          'Access denied: archived session record does not match the current project scope.',
          ctx.scopeKey,
        );
      }
    }
  }

  const writeRes = unarchiveExternalSessionsInStore({
    scopeKey: ctx.scopeKey,
    items: parsed.items,
    excludeCodexSessionIds: ctx.managedCodexSessionIds,
    excludeClaudeSessionIds: ctx.managedClaudeSessionIds,
    countFilter: isEligibleArchiveEntry,
    stateDir,
  });

  return {
    ok: true,
    action: 'external_sessions_unarchive',
    scopeKey: ctx.scopeKey,
    unarchivedItems: writeRes.unarchivedItems,
    newlyUnarchivedItems: writeRes.newlyUnarchivedItems,
    alreadyUnarchivedItems: writeRes.alreadyUnarchivedItems,
    unarchivedIds: writeRes.unarchivedIds,
    newlyUnarchivedIds: writeRes.newlyUnarchivedIds,
    alreadyUnarchivedIds: writeRes.alreadyUnarchivedIds,
    archivedCount: writeRes.archivedCount,
    engineCounts: writeRes.engineCounts,
    locale: resolveAppLocale(),
  };
}

/**
 * Inspect whether a task-linked thread is currently active/running or has pending background work
 * before safely archiving idle threads alongside a Coordinator task.
 */
async function inspectThreadForTaskArchive(threadRecord, { reg = null } = {}) {
  const isDbCtx = !reg || Boolean(reg.__isDbScopeContext);
  const t = isDbCtx
    ? (threadRecord?.threadId
        ? queryThreadById(reg?.__db || openStoreDb(), threadRecord.threadId, { includeTaskPrompt: false })
        : null) ||
      threadRecord ||
      null
    : reg.threads?.[threadRecord?.threadId] || threadRecord || null;
  if (!t) {
    return { exists: false, archived: false, running: false, thread: null };
  }
  if (t.archived) {
    return { exists: true, archived: true, running: false, thread: t };
  }
  if (
    t.runState === 'RUN_STATE_RUNNING' ||
    t.bucket === 'working' ||
    Boolean(t.hasPendingBgTask)
  ) {
    return { exists: true, archived: false, running: true, thread: t };
  }

  const probeEngine = getThreadEngineType(t);
  if (probeEngine === 'codex' || probeEngine === 'claude') {
    const isClaudeProbe = probeEngine === 'claude';
    const cliAdapter = isClaudeProbe ? getDefaultClaudeAdapter() : getDefaultCodexAdapter();
    const cloneT = isClaudeProbe
      ? { ...t, ...(t.claude ? { claude: { ...t.claude } } : {}) }
      : { ...t, ...(t.codex ? { codex: { ...t.codex } } : {}) };
    const syncOut = cliAdapter.syncStatus(cloneT);
    const procRunning = isClaudeProbe
      ? claudeSendInFlightThreads.has(t.threadId) || isClaudeThreadProcessRunning(t)
      : codexSendInFlightThreads.has(t.threadId) || isCodexThreadProcessRunning(t);
    const cliRunning =
      procRunning ||
      cloneT.runState === 'RUN_STATE_RUNNING' ||
      cloneT.bucket === 'working' ||
      Boolean(cloneT.hasPendingBgTask);
    const clearedCancel = Boolean(
      t.canceledAt &&
        (hasNewUserTurnAfterCancel(t, syncOut?.liveAct) || hasPendingUserAfterCancel(t)),
    );
    if (cliRunning && (!t.canceledAt || clearedCancel)) {
      return { exists: true, archived: false, running: true, thread: t };
    }
    return { exists: true, archived: false, running: false, thread: t };
  }

  // [P1-2] Resolve live LS runState BEFORE peekLiveActivity() so we never pass a stale cached
  // RUN_STATE_IDLE that would trigger clearOnFinalSummary: true or pollute activityCache.
  const hasLiveLs = Boolean(resolveLsEndpoint());
  let liveConv = null;
  let liveRunState = String(t.runState || '').trim();
  if (hasLiveLs && t.conversationId) {
    let liveRes = null;
    let liveErr = null;
    try {
      liveRes = await getConversation(t.conversationId, 1500);
    } catch (err) {
      liveErr = err;
    }
    if (liveErr) {
      if (!isConversationNotFoundError(liveErr)) {
        return {
          exists: true,
          archived: false,
          running: true,
          probeError: liveErr?.message || 'Live conversation probe failed',
          thread: t,
        };
      }
      liveRunState = 'RUN_STATE_IDLE';
    } else {
      const conv = liveRes?.conversation || liveRes;
      liveConv = conv;
      if (conv?.annotations?.archived === true) {
        liveRunState = 'RUN_STATE_IDLE';
      } else {
        const lsRunState = String(conv?.state?.runState || '').trim();
        if (lsRunState !== 'RUN_STATE_IDLE' && lsRunState !== 'RUN_STATE_RUNNING') {
          return {
            exists: true,
            archived: false,
            running: true,
            probeError: `Live LS returned unverifiable runState "${lsRunState || 'missing'}"`,
            thread: t,
          };
        }
        liveRunState = lsRunState;
      }
    }
  }

  const liveAct = peekLiveActivity(t.conversationId, {
    runState: liveRunState,
    canceledAt: t.canceledAt || '',
    bgTasksKilledAt: t.bgTasksKilledAt || '',
  });
  if (Boolean(liveAct?.hasPendingBgTask)) {
    return { exists: true, archived: false, running: true, thread: t };
  }

  const rawPending = Array.isArray(t.pendingUserMessages) ? t.pendingUserMessages : [];
  const relevantPending = t.canceledAt
    ? rawPending.filter((pm) => {
        if (!pm?.createdAt) return false;
        const canceledMs = Date.parse(t.canceledAt);
        const pmMs = Date.parse(pm.createdAt);
        return Number.isFinite(pmMs) && Number.isFinite(canceledMs)
          ? pmMs > canceledMs
          : String(pm.createdAt) > String(t.canceledAt);
      })
    : rawPending;
  const hasUnconsumedPending =
    relevantPending.length > 0 &&
    (relevantPending.some(
      (pm) =>
        pm &&
        !pm.text &&
        !(Array.isArray(pm.quotes) && pm.quotes.length > 0) &&
        !(Array.isArray(pm.segments) &&
          pm.segments.some(
            (s) =>
              s &&
              (s.type === 'quote' || (s.type === 'text' && String(s.text || '').trim())),
          )) &&
        !(Array.isArray(pm.attachments) && pm.attachments.length > 0),
    ) ||
      parseThreadTranscript(t.conversationId, relevantPending, {
        bgTasksKilledAt: t.bgTasksKilledAt || '',
      }).items.some((it) => it.pending));
  if (hasUnconsumedPending) {
    return { exists: true, archived: false, running: true, thread: t };
  }

  if (liveRunState === 'RUN_STATE_RUNNING') {
    const cancelCleared =
      !t.canceledAt ||
      (liveConv
        ? shouldClearManualCancelOnLiveRunning(t, liveConv, liveAct)
        : hasNewUserTurnAfterCancel(t, liveAct));
    if (cancelCleared) {
      return { exists: true, archived: false, running: true, thread: t };
    }
  }

  return { exists: true, archived: false, running: false, thread: t };
}

const taskService = createTaskService({
  loadRegistry,
  mutateRegistry,
  resolveProjectScope,
  resolveFastKnownScopeSync: resolveFastKnownDecisionScopeSync,
  resolveScopedThreadTarget,
  assertNotRetiredCoordinator,
  decorateThreadRecord,
  toCompactThreadRecord,
  getThreadDisplayId,
  hasPendingCleanupWorktree,
  parseAndValidateRawScopeInputs,
  finalizeAuthorizedCoordinatorScope,
  assertValidConversationIdFormat,
  lookupCoordinatorForScope,
  inferScopeKeyFromRegistry,
  archiveThread,
  cancelThread,
  dispatchThread,
  extractSideThreadRawOutput,
  finalizeTaskDossierRefreshThread,
  formatQuotedCustomInstruction,
  getEffectiveAutoDossierEngineConfig,
  getEffectiveDossierAutoRefreshSettings,
  inspectThreadRunningState: inspectThreadForTaskArchive,
  invokeAgentApiSend,
  isProcessAlive,
  probeTaskDossierRefreshThread,
  resolveAppLocale,
  useSqliteDirect: true,
});

export const {
  manageTasks,
  listTasksForScope,
  executeTaskAction,
  getTaskDossierForScope,
  readTaskDossierDocForScope,
  executeTaskDossierAction,
  maybeScheduleAutoDossierRefresh,
} = taskService;

/**
 * Build the compact `/api/state` tasks payload for `scopeKey` with live thread count overlay.
 * @param {object} reg
 * @param {string} scopeKey
 * @param {object[]|null} [threadsOverride]
 * @param {object} [opts]
 * @returns {{ tasks: object[], tasksDigest: string, archivedTasksCount: number }}
 */
export function buildStateTasksPayload(reg, scopeKey, threadsOverride = null, opts = {}) {
  return buildStateTasksPayloadCore(reg, scopeKey, threadsOverride, {
    decorateThread: decorateThreadRecord,
    hasPendingCleanupWorktree,
    ...opts,
  });
}

const IGNORED_WORKSPACE_DIRS = new Set(['.git', 'node_modules', '.worktrees', 'dist', 'build']);
const WORKSPACE_FILES_CACHE_TTL_MS = 5000;
const WORKSPACE_FILES_CACHE_MAX = 16;
const WORKSPACE_FILES_MAX_SCAN = 5000;
const WORKSPACE_FILES_MAX_DEPTH = 10;
const WORKSPACE_FILES_DEFAULT_LIMIT = 60;
const WORKSPACE_FILES_MAX_LIMIT = 120;
const SAFE_MEDIA_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

const workspaceFilesCache = new Map();
const workspaceFilesInFlight = new Map();

export function resetWorkspaceFilesCache() {
  workspaceFilesCache.clear();
  workspaceFilesInFlight.clear();
}

function isContainedRealPath(targetReal, rootReal) {
  const normTarget = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const rel = relative(normRoot, normTarget);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function buildWorkspaceFileEntry(posixPath) {
  const name = posix.basename(posixPath);
  const rawDir = posix.dirname(posixPath);
  return {
    path: posixPath,
    name,
    dir: rawDir === '.' ? '' : rawDir,
    ext: posix.extname(name).replace(/^\./, '').toLowerCase(),
  };
}

function normalizeScannedWorkspaceRelPath(rawRel) {
  const clean = String(rawRel ?? '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .trim();
  if (!clean || clean.includes(':') || /[\u0000-\u001f\x7f]/.test(clean)) return '';
  const segs = clean.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || IGNORED_WORKSPACE_DIRS.has(seg.toLowerCase())) {
      return '';
    }
  }
  return segs.join('/');
}

async function walkWorkspaceFilesReaddirAsync(realRootDir) {
  const out = [];
  const walk = async (curDir, relPrefix, depth) => {
    if (out.length >= WORKSPACE_FILES_MAX_SCAN) return;
    let dirents;
    try {
      dirents = await readdirAsync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (out.length >= WORKSPACE_FILES_MAX_SCAN) break;
      const entryName = String(d?.name || '');
      if (!entryName || entryName.includes(':') || /[\u0000-\u001f\x7f]/.test(entryName)) continue;
      if (typeof d.isSymbolicLink === 'function' && d.isSymbolicLink()) continue;
      if (typeof d.isDirectory === 'function' && d.isDirectory()) {
        if (IGNORED_WORKSPACE_DIRS.has(entryName.toLowerCase())) continue;
        if (depth < WORKSPACE_FILES_MAX_DEPTH) {
          const nextPrefix = relPrefix ? `${relPrefix}/${entryName}` : entryName;
          await walk(join(curDir, entryName), nextPrefix, depth + 1);
        }
        continue;
      }
      if (typeof d.isFile === 'function' && d.isFile()) {
        const relPath = relPrefix ? `${relPrefix}/${entryName}` : entryName;
        out.push(buildWorkspaceFileEntry(relPath));
      }
    }
  };
  await walk(realRootDir, '', 0);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

async function scanWorkspaceFilesFromRootAsync(realRootDir) {
  const isGitWorkspace =
    existsSync(join(realRootDir, '.git')) || Boolean(resolveGitRepoRootPureFs(realRootDir));
  if (isGitWorkspace) {
    const gitRes = await runGitResult(
      ['--no-optional-locks', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      realRootDir,
      5000,
    );
    if (gitRes.ok) {
      const deletedRes = await runGitResult(
        ['--no-optional-locks', 'ls-files', '--deleted', '-z'],
        realRootDir,
        5000,
      );
      const deletedSet = new Set();
      if (deletedRes.ok && deletedRes.stdout) {
        for (const rawDel of String(deletedRes.stdout).split('\0')) {
          if (!rawDel) continue;
          const normDel = normalizeScannedWorkspaceRelPath(rawDel);
          if (normDel) deletedSet.add(normDel);
        }
      }
      const stageRes = await runGitResult(
        ['--no-optional-locks', 'ls-files', '--stage', '-z'],
        realRootDir,
        5000,
      );
      const symlinkSet = new Set();
      if (stageRes.ok && stageRes.stdout) {
        for (const rawStage of String(stageRes.stdout).split('\0')) {
          if (!rawStage) continue;
          const tabIdx = rawStage.indexOf('\t');
          if (tabIdx <= 0) continue;
          const stageHeader = rawStage.slice(0, tabIdx);
          if (stageHeader.startsWith('120000 ')) {
            const normSym = normalizeScannedWorkspaceRelPath(rawStage.slice(tabIdx + 1));
            if (normSym) symlinkSet.add(normSym);
          }
        }
      }
      const seen = new Set();
      const out = [];
      const parts = String(gitRes.stdout || '').split('\0');
      for (const raw of parts) {
        if (!raw) continue;
        const normRel = normalizeScannedWorkspaceRelPath(raw);
        if (!normRel || deletedSet.has(normRel) || symlinkSet.has(normRel) || seen.has(normRel)) {
          continue;
        }
        seen.add(normRel);
        out.push(buildWorkspaceFileEntry(normRel));
        if (out.length >= WORKSPACE_FILES_MAX_SCAN) break;
      }
      out.sort((a, b) => a.path.localeCompare(b.path));
      return out;
    }
  }
  return walkWorkspaceFilesReaddirAsync(realRootDir);
}

async function getScannedWorkspaceFilesCached(realRootDir, { forceRefresh = false } = {}) {
  const cacheKey = process.platform === 'win32' ? realRootDir.toLowerCase() : realRootDir;
  const now = Date.now();
  if (!forceRefresh) {
    const cached = workspaceFilesCache.get(cacheKey);
    if (cached && now - cached.checkedAt < WORKSPACE_FILES_CACHE_TTL_MS) {
      return cached.entries;
    }
  }
  const existing = workspaceFilesInFlight.get(cacheKey);
  if (existing) {
    return existing;
  }
  const flight = (async () => {
    try {
      const entries = await scanWorkspaceFilesFromRootAsync(realRootDir);
      storeLruSet(
        workspaceFilesCache,
        cacheKey,
        { checkedAt: Date.now(), entries },
        WORKSPACE_FILES_CACHE_MAX,
      );
      return entries;
    } finally {
      if (workspaceFilesInFlight.get(cacheKey) === flight) {
        workspaceFilesInFlight.delete(cacheKey);
      }
    }
  })();
  workspaceFilesInFlight.set(cacheKey, flight);
  return flight;
}

function mapScopeResolutionError(err, fallbackCode = 'scope_required') {
  const explicit = Number(err?.statusCode);
  const msg = String(err?.message || 'Failed to resolve authorized scope.');
  if (
    /Cross-project access denied|Unrecognized or out-of-scope coordinatorId/i.test(msg) ||
    err?.code === 'forbidden_cross_project'
  ) {
    return buildContextDetailError(403, 'forbidden_cross_project', msg);
  }
  if (/retired/i.test(msg)) {
    return buildContextDetailError(403, 'coordinator_retired', msg);
  }
  if (/not found/i.test(msg)) {
    return buildContextDetailError(404, err?.code || 'thread_not_found', msg);
  }
  return buildContextDetailError(
    Number.isInteger(explicit) && explicit >= 400 && explicit < 600 ? explicit : 403,
    err?.code ? String(err.code) : fallbackCode,
    msg,
  );
}

/**
 * Lists files inside the authorized thread worktree (or project workspace) with strict
 * cross-project fail-closed checks, symlink blocking, ignored build/VCS dirs, and 5s TTL LRU cache.
 */
export async function listScopedWorkspaceFiles({
  threadId = '',
  q = '',
  limit = WORKSPACE_FILES_DEFAULT_LIMIT,
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
  forceRefresh = false,
} = {}) {
  const cleanThreadId = String(threadId || '').trim();
  if (
    cleanThreadId &&
    (/[\u0000-\u001f\x7f]/.test(cleanThreadId) ||
      cleanThreadId.length > 256 ||
      UNSAFE_CONTEXT_DETAIL_KEYS.has(cleanThreadId))
  ) {
    return buildContextDetailError(400, 'invalid_thread_id', 'Invalid threadId format.');
  }

  const rawWsKey = String(workspaceKey || scopeKey || '').trim();
  if (rawWsKey === '*' || UNSAFE_CONTEXT_DETAIL_KEYS.has(rawWsKey)) {
    return buildContextDetailError(
      403,
      'scope_required',
      'Project scope is required (fail-closed) for workspace files.',
    );
  }

  const cleanWsPath = String(workspacePath || workspace || '').trim();
  const cleanCoordId = String(coordinatorId || '').trim();
  const cleanConvId = String(conversationId || '').trim();
  const rawProjId = String(projectId || '').trim();
  const cleanProjId = rawProjId && rawProjId !== 'outside-of-project' ? rawProjId : '';

  if (!rawWsKey && !cleanWsPath && !cleanCoordId && !cleanConvId && !cleanProjId) {
    return buildContextDetailError(
      403,
      'scope_required',
      'Project scope is required (fail-closed) for workspace files.',
    );
  }

  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  try {
    assertNotRetiredCoordinator(dbCtx, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
    });
  } catch (err) {
    return buildContextDetailError(403, 'coordinator_retired', err.message);
  }

  let thread = null;
  let scope = null;
  if (cleanThreadId) {
    let resolved;
    try {
      resolved = await resolveScopedThreadTarget({
        threadId: cleanThreadId,
        workspacePath: cleanWsPath,
        workspaceKey: rawWsKey,
        coordinatorId: cleanCoordId,
        conversationId: cleanConvId,
        projectId: cleanProjId,
        requireScope: true,
        reg: dbCtx,
      });
    } catch (err) {
      return mapScopeResolutionError(err, 'scope_required');
    }
    thread = resolved.thread;
    scope = resolved.scope;
    const targetScopeKey = thread?.workspaceKey || scope?.scopeKey || '';
    if (!targetScopeKey) {
      return buildContextDetailError(
        403,
        'scope_required',
        `Unable to resolve project scope for thread "${cleanThreadId}" (fail-closed).`,
      );
    }
    try {
      assertScopedCallerIdentity(dbCtx, targetScopeKey, {
        coordinatorId: cleanCoordId,
        conversationId: cleanConvId,
        thread,
      });
    } catch (err) {
      return mapScopeResolutionError(err, 'forbidden_cross_project');
    }
  } else {
    try {
      if (rawWsKey) {
        scope = tryFastResolveKnownScopeFromKey({
          cleanWsKey: rawWsKey,
          cleanWsPath,
          cleanCoordId,
          cleanConvId,
          cleanProjId,
          reg: dbCtx,
        });
      }
      if (!scope) {
        scope = await resolveProjectScope({
          workspacePath: cleanWsPath,
          conversationId: cleanConvId || cleanCoordId,
          coordinatorId: cleanCoordId,
          projectId: cleanProjId,
          reg: dbCtx,
        });
      }
      if (!scope?.scopeKey) {
        return buildContextDetailError(
          403,
          'scope_required',
          'Unable to resolve project scope (fail-closed).',
        );
      }
      if (rawWsKey && !isSameScopeKey(rawWsKey, scope.scopeKey)) {
        return buildContextDetailError(
          403,
          'forbidden_cross_project',
          `Cross-project access denied: workspaceKey "${rawWsKey}" does not match resolved scope "${scope.scopeKey}".`,
        );
      }
      assertScopedCallerIdentity(dbCtx, scope.scopeKey, {
        coordinatorId: cleanCoordId,
        conversationId: cleanConvId,
      });
    } catch (err) {
      return mapScopeResolutionError(err, 'scope_required');
    }
  }

  let targetRoot = '';
  let rootLabel = 'workspace';
  let isWorktreeThread = false;
  if (thread) {
    if (thread.worktreePath) {
      isWorktreeThread = true;
      targetRoot = thread.worktreePath;
      rootLabel = 'worktree';
    } else {
      targetRoot = thread.workspacePath || thread.repoRoot || scope?.baseDir || '';
      rootLabel = 'workspace';
    }
  } else {
    const verifiedSubdir =
      scope?.baseDir && scope?.info?.repoRoot && scope?.info?.workspacePath
        ? scope.info.workspacePath
        : '';
    targetRoot = verifiedSubdir || scope?.baseDir || '';
    rootLabel = 'workspace';
  }

  if (!targetRoot) {
    return buildContextDetailError(404, 'ENOENT', 'No workspace directory found for scope.');
  }

  let rootLst;
  try {
    rootLst = await lstatAsync(targetRoot);
  } catch {
    if (isWorktreeThread) {
      return buildContextDetailError(
        400,
        'worktree_removed',
        `Worktree path "${targetRoot}" is missing or removed; refusing main repository fallback.`,
      );
    }
    return buildContextDetailError(404, 'ENOENT', `Workspace directory "${targetRoot}" not found.`);
  }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return buildContextDetailError(
      403,
      'SYMLINK_ESCAPE',
      'Refusing symlinked or non-directory workspace root.',
    );
  }
  let realRootDir = '';
  try {
    realRootDir = await realpathAsync(targetRoot);
  } catch {
    return buildContextDetailError(403, 'SYMLINK_ESCAPE', 'Unable to resolve workspace realpath.');
  }

  const allEntries = await getScannedWorkspaceFilesCached(realRootDir, { forceRefresh });
  const cleanQ = String(q || '').trim().toLowerCase();
  const matched = cleanQ
    ? allEntries.filter((f) => f.path.toLowerCase().includes(cleanQ))
    : allEntries;

  const rawLimit = Number(limit);
  const clampedLimit =
    limit === '' || limit === undefined || limit === null || !Number.isFinite(rawLimit)
      ? WORKSPACE_FILES_DEFAULT_LIMIT
      : Math.max(1, Math.min(WORKSPACE_FILES_MAX_LIMIT, Math.trunc(rawLimit)));

  return {
    ok: true,
    rootLabel,
    total: matched.length,
    truncated: matched.length > clampedLimit,
    files: matched.slice(0, clampedLimit),
    locale: resolveAppLocale(),
  };
}

async function resolveContainedMediaFileAsync(baseRootDir, segments, maxBytes) {
  let baseLst;
  try {
    baseLst = await lstatAsync(baseRootDir);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, statusCode: 404, errorCode: 'ENOENT', error: 'Media root not found.' };
    }
    throw err;
  }
  if (baseLst.isSymbolicLink() || !baseLst.isDirectory()) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'SYMLINK_ESCAPE',
      error: 'Refusing symlinked or non-directory media root.',
    };
  }
  const baseReal = await realpathAsync(baseRootDir);

  let curDir = baseRootDir;
  for (let i = 0; i < segments.length - 1; i++) {
    curDir = join(curDir, segments[i]);
    let dirLst;
    try {
      dirLst = await lstatAsync(curDir);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return { ok: false, statusCode: 404, errorCode: 'ENOENT', error: 'Media file not found.' };
      }
      throw err;
    }
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'SYMLINK_ESCAPE',
        error: `Refusing symlink or non-directory media ancestor "${segments[i]}".`,
      };
    }
    const dirReal = await realpathAsync(curDir);
    if (!isContainedRealPath(dirReal, baseReal)) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'SYMLINK_ESCAPE',
        error: 'Media directory resolves outside authorized boundary.',
      };
    }
  }

  const parentReal = await realpathAsync(curDir);
  const fileName = segments[segments.length - 1];
  const targetPath = join(curDir, fileName);
  let targetLst;
  try {
    targetLst = await lstatAsync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return {
        ok: false,
        statusCode: 404,
        errorCode: 'ENOENT',
        error: `Media file "${fileName}" not found.`,
      };
    }
    throw err;
  }
  if (targetLst.isSymbolicLink()) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'SYMLINK_ESCAPE',
      error: `Refusing symlinked media file "${fileName}".`,
    };
  }
  if (!targetLst.isFile()) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'NOT_A_FILE',
      error: `Media target "${fileName}" is not a regular file.`,
    };
  }
  const targetReal = await realpathAsync(targetPath);
  if (!isContainedRealPath(targetReal, parentReal) || !isContainedRealPath(targetReal, baseReal)) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'SYMLINK_ESCAPE',
      error: `Media file "${fileName}" resolves outside authorized directory.`,
    };
  }
  if (targetLst.size > maxBytes) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'media_too_large',
      error: `Media file "${fileName}" exceeds ${maxBytes} bytes serve limit.`,
    };
  }
  if (targetLst.size <= 0) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'media_type_forbidden',
      error: `Media file "${fileName}" is empty and lacks an image header.`,
    };
  }

  return { ok: true, realTarget: targetReal };
}

/**
 * Reads an image media file scoped strictly to an authorized Antigravity (`.user_uploaded/`)
 * or Codex (`attachments/`) thread directory, validating magic bytes (`image/*`) before serving.
 */
export async function readThreadMediaForScope({
  threadId = '',
  name = '',
  workspacePath = '',
  workspace = '',
  workspaceKey = '',
  scopeKey = '',
  coordinatorId = '',
  conversationId = '',
  projectId = '',
} = {}) {
  const cleanThreadId = String(threadId || '').trim();
  const cleanName = String(name || '').trim();
  if (!cleanThreadId) {
    return buildContextDetailError(400, 'invalid_request', '`threadId` is required.');
  }
  if (
    /[\u0000-\u001f\x7f]/.test(cleanThreadId) ||
    cleanThreadId.length > 256 ||
    UNSAFE_CONTEXT_DETAIL_KEYS.has(cleanThreadId)
  ) {
    return buildContextDetailError(400, 'invalid_thread_id', 'Invalid threadId format.');
  }
  if (
    !cleanName ||
    !SAFE_MEDIA_SEGMENT_RE.test(cleanName) ||
    cleanName.includes('..') ||
    cleanName.startsWith('.')
  ) {
    return buildContextDetailError(400, 'invalid_request', 'Invalid media file `name`.');
  }

  const rawWsKey = String(workspaceKey || scopeKey || '').trim();
  if (rawWsKey === '*' || UNSAFE_CONTEXT_DETAIL_KEYS.has(rawWsKey)) {
    return buildContextDetailError(
      403,
      'scope_required',
      'Project scope is required (fail-closed) for thread media.',
    );
  }

  const cleanWsPath = String(workspacePath || workspace || '').trim();
  const cleanCoordId = String(coordinatorId || '').trim();
  const cleanConvId = String(conversationId || '').trim();
  const rawProjId = String(projectId || '').trim();
  const cleanProjId = rawProjId && rawProjId !== 'outside-of-project' ? rawProjId : '';

  if (!rawWsKey && !cleanWsPath && !cleanCoordId && !cleanConvId && !cleanProjId) {
    return buildContextDetailError(
      403,
      'scope_required',
      'Project scope is required (fail-closed) for thread media.',
    );
  }

  const db = openStoreDb();
  const dbCtx = { __isDbScopeContext: true, __db: db, coordinators: {} };
  try {
    assertNotRetiredCoordinator(dbCtx, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
    });
  } catch (err) {
    return buildContextDetailError(403, 'coordinator_retired', err.message);
  }

  let resolved;
  try {
    resolved = await resolveScopedThreadTarget({
      threadId: cleanThreadId,
      workspacePath: cleanWsPath,
      workspaceKey: rawWsKey,
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
      projectId: cleanProjId,
      requireScope: true,
      reg: dbCtx,
    });
  } catch (err) {
    return mapScopeResolutionError(err, 'scope_required');
  }

  const thread = resolved.thread;
  const scope = resolved.scope;
  const targetScopeKey = thread?.workspaceKey || scope?.scopeKey || '';
  if (!targetScopeKey) {
    return buildContextDetailError(
      403,
      'scope_required',
      `Unable to resolve project scope for thread "${cleanThreadId}" (fail-closed).`,
    );
  }
  try {
    assertScopedCallerIdentity(dbCtx, targetScopeKey, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
      thread,
    });
  } catch (err) {
    return mapScopeResolutionError(err, 'forbidden_cross_project');
  }

  const engine = getThreadEngineType(thread);
  let baseRootDir = '';
  let segments = [];
  if (engine === 'codex' || engine === 'claude') {
    const isClaudeMedia = engine === 'claude';
    const runsFolder = isClaudeMedia ? 'claude-runs' : 'codex-runs';
    const mediaLabel = isClaudeMedia ? 'Claude' : 'Codex';
    baseRootDir = join(getStateDir(), runsFolder);
    const rawRunDir = isClaudeMedia ? getClaudeRunDir(thread) : getCodexRunDir(thread);
    if (!rawRunDir) {
      return buildContextDetailError(400, 'invalid_thread_id', `Unable to resolve ${mediaLabel} run directory.`);
    }
    const relRunDir = relative(resolve(baseRootDir), resolve(rawRunDir));
    const runDirSeg = relRunDir ? relRunDir.replace(/\\/g, '/') : '';
    if (
      !runDirSeg ||
      runDirSeg.includes('/') ||
      runDirSeg.includes('\\') ||
      runDirSeg.includes('..') ||
      runDirSeg.startsWith('.') ||
      isAbsolute(relRunDir) ||
      !SAFE_MEDIA_SEGMENT_RE.test(runDirSeg)
    ) {
      return buildContextDetailError(
        403,
        'SYMLINK_ESCAPE',
        `${mediaLabel} run directory resolves outside authorized ${runsFolder} boundary.`,
      );
    }
    segments = [runDirSeg, 'attachments', cleanName];
  } else {
    const cid = String(thread.conversationId || '').trim();
    if (!cid || !SAFE_MEDIA_SEGMENT_RE.test(cid) || cid.includes('..') || cid.startsWith('.')) {
      return buildContextDetailError(400, 'invalid_request', 'Missing or unsafe conversationId.');
    }
    baseRootDir = join(getAppDataDir(), 'brain');
    segments = [cid, '.user_uploaded', cleanName];
  }

  const contained = await resolveContainedMediaFileAsync(
    baseRootDir,
    segments,
    THREAD_MEDIA_MAX_SERVE_BYTES,
  );
  if (!contained.ok) {
    return buildContextDetailError(contained.statusCode, contained.errorCode, contained.error);
  }

  const buf = await readFileAsync(contained.realTarget);
  if (buf.length > THREAD_MEDIA_MAX_SERVE_BYTES) {
    return buildContextDetailError(
      400,
      'media_too_large',
      `Media file "${cleanName}" exceeds ${THREAD_MEDIA_MAX_SERVE_BYTES} bytes serve limit.`,
    );
  }
  const detectedMime = detectAttachmentMagicMime(buf);
  if (!detectedMime || !detectedMime.startsWith('image/')) {
    return buildContextDetailError(
      403,
      'media_type_forbidden',
      `Refusing non-image media file "${cleanName}" (magic header check failed).`,
    );
  }

  return {
    ok: true,
    buffer: buf,
    mimeType: detectedMime,
    byteSize: buf.length,
    name: cleanName,
  };
}

/**
 * Resolve effective Claude Code settings (including project-level transport/SSH
 * overrides) and deterministic remoteWorkDir for a Sidecar settings/probe request
 * without initiating any SSH network connection.
 */
async function resolveClaudeProbeContextForScope(data = {}) {
  const scopeFieldValues = [
    data?.workspaceKey,
    data?.scopeKey,
    data?.workspacePath,
    data?.workspace,
    data?.coordinatorId,
    data?.conversationId,
    data?.projectId,
  ];
  const hasNonStringScopeField = scopeFieldValues.some(
    (v) => v !== undefined && v !== null && typeof v !== 'string',
  );
  if (hasNonStringScopeField) {
    return buildContextDetailError(
      400,
      'invalid_request',
      'Invalid scope parameter type for Claude probe.',
    );
  }
  const hasAnyScopeInput = scopeFieldValues.some((v) => typeof v === 'string' && v.trim() !== '');
  let rawInputs = {
    rawWsKey: '',
    rawWsPath: '',
    rawCoordId: '',
    rawConvId: '',
    rawProjId: '',
  };
  if (hasAnyScopeInput) {
    try {
      rawInputs = parseAndValidateRawScopeInputs(data, 'claude probe');
    } catch (err) {
      return buildContextDetailError(
        Number(err?.statusCode) || 400,
        err?.code ? String(err.code) : 'invalid_request',
        err?.message || 'Invalid scope parameters for Claude probe.',
      );
    }
  }

  const {
    rawWsKey = '',
    rawWsPath: cleanWsPath = '',
    rawCoordId: cleanCoordId = '',
    rawConvId: cleanConvId = '',
    rawProjId: cleanProjId = '',
  } = rawInputs || {};
  const settings = loadSettings();
  let scope = null;
  let scopeKey = rawWsKey ? normalizeKey(rawWsKey) : '';
  let workspacePath = cleanWsPath;

  if (hasAnyScopeInput) {
    const dbCtx = { __isDbScopeContext: true, __db: openStoreDb(), coordinators: {} };
    if (cleanCoordId || cleanConvId) {
      try {
        assertNotRetiredCoordinator(dbCtx, {
          coordinatorId: cleanCoordId,
          conversationId: cleanConvId,
        });
      } catch (err) {
        return buildContextDetailError(403, 'coordinator_retired', err.message);
      }
    }

    try {
      if (rawWsKey) {
        scope = tryFastResolveKnownScopeFromKey({
          cleanWsKey: rawWsKey,
          cleanWsPath,
          cleanCoordId,
          cleanConvId,
          cleanProjId,
          reg: dbCtx,
        });
      }
      if (!scope && (cleanWsPath || cleanCoordId || cleanConvId || cleanProjId)) {
        scope = await resolveProjectScope({
          workspacePath: cleanWsPath,
          conversationId: cleanConvId || cleanCoordId,
          coordinatorId: cleanCoordId,
          projectId: cleanProjId,
          reg: dbCtx,
        });
      }
    } catch (err) {
      return mapScopeResolutionError(err, 'forbidden_cross_project');
    }

    if (rawWsKey && scope?.scopeKey && !isSameScopeKey(rawWsKey, scope.scopeKey)) {
      return buildContextDetailError(
        403,
        'forbidden_cross_project',
        `Cross-project access denied: workspaceKey "${rawWsKey}" does not match resolved scope "${scope.scopeKey}".`,
      );
    }

    if (cleanCoordId || cleanConvId) {
      if (!scope?.scopeKey) {
        return buildContextDetailError(
          403,
          'scope_required',
          'Unable to resolve project scope for coordinator (fail-closed).',
        );
      }
      try {
        assertScopedCallerIdentity(dbCtx, scope.scopeKey, {
          coordinatorId: cleanCoordId,
          conversationId: cleanConvId,
        });
      } catch (err) {
        return mapScopeResolutionError(err, 'forbidden_cross_project');
      }
    }

    if (scope?.scopeKey) scopeKey = scope.scopeKey;
    if (scope?.workspacePath) {
      workspacePath = scope.workspacePath;
    } else if (scopeKey && !workspacePath) {
      const regCoord = queryCoordinatorByScope(dbCtx.__db, scopeKey);
      if (regCoord?.workspacePath) {
        workspacePath = regCoord.workspacePath;
      } else {
        const projEntry = lookupProjectSettingsEntry(settings?.projects, scopeKey, '');
        if (projEntry?.workspacePath) workspacePath = projEntry.workspacePath;
      }
    }
  }

  let effectiveClaude = resolveEffectiveClaudeSettings(settings, scopeKey, workspacePath);

  // Allow explicit probe draft overrides (validated strictly by scope level):
  // - Uses mergeClaudeSettingsPatch + resolveEffectiveClaudeSettings so project 'inherit'/''/'null' cleanly fall back to global.
  // - Never executes an unsaved draft sshBinaryPath (rejects mismatch with 400 and pins persisted global sshBinaryPath).
  const hasDraftTransport = data.transport !== undefined && data.transport !== null && data.transport !== '';
  const hasDraftSsh = data.ssh !== undefined && data.ssh !== null && data.ssh !== '';
  const hasDraftClaude =
    data.claude !== undefined && data.claude !== null && data.claude !== '';
  if (hasDraftTransport || hasDraftSsh || hasDraftClaude) {
    let parsedClaude = data.claude;
    if (typeof parsedClaude === 'string') {
      try {
        parsedClaude = parsedClaude.trim() ? JSON.parse(parsedClaude) : {};
      } catch {
        return buildContextDetailError(400, 'invalid_request', 'Invalid JSON in claude probe payload.');
      }
    }
    if (hasDraftClaude && (!parsedClaude || typeof parsedClaude !== 'object' || Array.isArray(parsedClaude))) {
      return buildContextDetailError(400, 'invalid_request', 'Invalid claude object in probe payload.');
    }
    let parsedSsh = data.ssh;
    if (typeof parsedSsh === 'string') {
      try {
        parsedSsh = parsedSsh.trim() ? JSON.parse(parsedSsh) : {};
      } catch {
        return buildContextDetailError(400, 'invalid_request', 'Invalid JSON in ssh probe payload.');
      }
    }
    const candidatePatch = {
      ...(hasDraftClaude ? parsedClaude : {}),
      ...(hasDraftTransport ? { transport: data.transport } : {}),
      ...(hasDraftSsh && parsedSsh !== undefined ? { ssh: parsedSsh } : {}),
    };
    const isProj = Boolean(scopeKey);
    const validation = validateClaudeSettingsPatchInput(candidatePatch, {
      isProjectOverride: isProj,
    });
    if (!validation.ok) {
      return buildContextDetailError(400, 'invalid_request', validation.error);
    }
    const patchVal = validation.value || {};
    const savedGlobalSshBin = String(settings?.claude?.ssh?.sshBinaryPath || '').trim();
    if (
      !isProj &&
      patchVal.ssh &&
      typeof patchVal.ssh === 'object' &&
      !Array.isArray(patchVal.ssh) &&
      'sshBinaryPath' in patchVal.ssh &&
      patchVal.ssh.sshBinaryPath !== undefined &&
      String(patchVal.ssh.sshBinaryPath || '').trim() !== savedGlobalSshBin
    ) {
      return buildContextDetailError(
        400,
        'invalid_request',
        'Unsaved claude.ssh.sshBinaryPath draft cannot be executed by probe; save global settings first.',
      );
    }

    const sanitizedDraft = { ...patchVal };
    if (sanitizedDraft.ssh && typeof sanitizedDraft.ssh === 'object' && !Array.isArray(sanitizedDraft.ssh)) {
      const cleanDraftSsh = { ...sanitizedDraft.ssh };
      delete cleanDraftSsh.sshBinaryPath;
      sanitizedDraft.ssh = cleanDraftSsh;
    }

    const candidateProjects =
      settings?.projects && typeof settings.projects === 'object' ? { ...settings.projects } : {};
    const candidateSettings = {
      ...settings,
      projects: candidateProjects,
    };
    try {
      if (isProj) {
        const prevProjEntry = lookupProjectSettingsEntry(settings?.projects, scopeKey, workspacePath);
        const mergedProjClaude = mergeClaudeSettingsPatch(prevProjEntry?.claude, sanitizedDraft, {
          isProjectOverride: true,
        });
        deleteProjectSettingsEntry(candidateProjects, scopeKey);
        candidateProjects[scopeKey] = {
          ...(prevProjEntry && typeof prevProjEntry === 'object' ? prevProjEntry : {}),
          ...(workspacePath ? { workspacePath } : {}),
          claude: mergedProjClaude,
        };
        effectiveClaude = resolveEffectiveClaudeSettings(candidateSettings, scopeKey, workspacePath);
      } else {
        const mergedGlobalClaude = mergeClaudeSettingsPatch(settings?.claude, sanitizedDraft, {
          isProjectOverride: false,
        });
        mergedGlobalClaude.binaryPath = String(settings?.claude?.binaryPath || '').trim();
        mergedGlobalClaude.ssh = {
          ...(mergedGlobalClaude.ssh || {}),
          sshBinaryPath: savedGlobalSshBin,
        };
        candidateSettings.claude = mergedGlobalClaude;
        effectiveClaude = resolveEffectiveClaudeSettings(candidateSettings, '', '');
      }
    } catch (err) {
      return buildContextDetailError(
        Number(err?.statusCode) || 400,
        err?.code ? String(err.code) : 'invalid_request',
        err?.message || 'Invalid Claude probe draft configuration.',
      );
    }
  }

  let remoteWorkDir = effectiveClaude?.ssh?.remoteCwd || CLAUDE_SSH_DEFAULTS.remoteCwd;
  let remoteWorkDirMapped = false;
  if (effectiveClaude?.transport === 'ssh' && effectiveClaude?.ssh?.mode === 'remote_workspace' && workspacePath) {
    // Map the active workspace/worktree checkout itself (`repoRoot`) rather than collapsing to `mainRepoRoot`,
    // because sibling worktrees map to separate remote directories under shared parent prefix rules.
    const gitPure = resolveGitRepoRootPureFs(workspacePath);
    const repoRoot = gitPure?.repoRoot || gitPure?.mainRepoRoot || workspacePath;
    try {
      const mapped = mapLocalPathToRemotePosix(repoRoot, effectiveClaude.ssh.pathMappings || []);
      if (mapped) {
        remoteWorkDir = mapped;
        remoteWorkDirMapped = true;
      }
    } catch {
      // Unmapped local workspace safely falls back to remoteCwd for environment probing
    }
  }

  return {
    ok: true,
    scopeKey,
    workspacePath,
    effectiveClaude,
    remoteWorkDir,
    remoteWorkDirMapped,
  };
}

/**
 * Dry-run packer preview for Claude SSH stdin_review dispatch drawer.
 * Strictly fail-closed on project scope, performs zero SSH calls and zero token spend,
 * and never echoes raw secret values when secret detection triggers.
 */
async function previewClaudeSshReviewContextForScope(data = {}) {
  let rawInputs;
  try {
    rawInputs = parseAndValidateRawScopeInputs(data, 'claude ssh preview');
  } catch (err) {
    return buildContextDetailError(
      Number(err?.statusCode) || 400,
      err?.code ? String(err.code) : 'invalid_request',
      err?.message || 'Invalid scope parameters for Claude SSH preview.',
    );
  }

  const {
    rawWsKey = '',
    rawWsPath: cleanWsPath = '',
    rawCoordId: cleanCoordId = '',
    rawConvId: cleanConvId = '',
    rawProjId: cleanProjId = '',
  } = rawInputs || {};
  if (!cleanWsPath && !rawWsKey && !cleanCoordId && !cleanConvId && !cleanProjId) {
    return buildContextDetailError(
      403,
      'scope_required',
      'Project scope is required (fail-closed) for SSH review context preview.',
    );
  }

  const dbCtx = { __isDbScopeContext: true, __db: openStoreDb(), coordinators: {} };
  try {
    assertNotRetiredCoordinator(dbCtx, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
    });
  } catch (err) {
    return buildContextDetailError(403, 'coordinator_retired', err.message);
  }

  let scope = null;
  try {
    if (rawWsKey) {
      scope = tryFastResolveKnownScopeFromKey({
        cleanWsKey: rawWsKey,
        cleanWsPath,
        cleanCoordId,
        cleanConvId,
        cleanProjId,
        reg: dbCtx,
      });
    }
    if (!scope) {
      scope = await resolveProjectScope({
        workspacePath: cleanWsPath,
        conversationId: cleanConvId || cleanCoordId,
        coordinatorId: cleanCoordId,
        projectId: cleanProjId,
        reg: dbCtx,
      });
    }
    if (!scope?.scopeKey) {
      return buildContextDetailError(
        403,
        'scope_required',
        'Unable to resolve project scope (fail-closed) for SSH review context preview.',
      );
    }
    if (rawWsKey && !isSameScopeKey(rawWsKey, scope.scopeKey)) {
      return buildContextDetailError(
        403,
        'forbidden_cross_project',
        `Cross-project access denied: workspaceKey "${rawWsKey}" does not match resolved scope "${scope.scopeKey}".`,
      );
    }
    assertScopedCallerIdentity(dbCtx, scope.scopeKey, {
      coordinatorId: cleanCoordId,
      conversationId: cleanConvId,
    });
  } catch (err) {
    return mapScopeResolutionError(err, 'forbidden_cross_project');
  }

  const targetRoot = scope.workspacePath || cleanWsPath;
  if (!targetRoot) {
    return buildContextDetailError(
      403,
      'scope_required',
      'Workspace path is required (fail-closed) for SSH review context preview.',
    );
  }

  let rootLst;
  try {
    rootLst = await lstatAsync(targetRoot);
  } catch {
    return buildContextDetailError(404, 'ENOENT', `Workspace directory "${targetRoot}" not found.`);
  }
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return buildContextDetailError(
      403,
      'SYMLINK_ESCAPE',
      'Refusing symlinked or non-directory workspace root.',
    );
  }
  let realRootDir = '';
  try {
    realRootDir = await realpathAsync(targetRoot);
  } catch {
    return buildContextDetailError(403, 'SYMLINK_ESCAPE', 'Unable to resolve workspace realpath.');
  }

  let parsedReviewContext = data.reviewContext ?? null;
  if (typeof parsedReviewContext === 'string') {
    const trimmedCtx = parsedReviewContext.trim();
    if (!trimmedCtx) {
      parsedReviewContext = null;
    } else {
      try {
        parsedReviewContext = JSON.parse(trimmedCtx);
      } catch {
        return buildContextDetailError(
          400,
          'invalid_request',
          'Invalid JSON in `reviewContext` payload.',
        );
      }
    }
  }

  let normCtx;
  try {
    normCtx = validateReviewContextInput(parsedReviewContext);
  } catch (err) {
    return buildContextDetailError(
      Number(err?.statusCode) || 400,
      err?.code ? String(err.code) : 'invalid_request',
      err?.message || 'Invalid reviewContext input.',
    );
  }

  const effectiveClaude = resolveEffectiveClaudeSettings(loadSettings(), scope.scopeKey, realRootDir);
  const effTransport = String(effectiveClaude?.transport || 'local').trim().toLowerCase();
  const effSshMode = String(effectiveClaude?.ssh?.mode || '').trim().toLowerCase();
  if (effTransport !== 'ssh' || effSshMode !== 'stdin_review') {
    return buildContextDetailError(
      400,
      'claude_ssh_not_stdin_review',
      'SSH review context preview requires effective transport=ssh and mode=stdin_review.',
    );
  }
  const maxPayloadBytes =
    Number.isInteger(Number(effectiveClaude?.ssh?.maxPayloadBytes)) &&
    Number(effectiveClaude.ssh.maxPayloadBytes) >= 256
      ? Number(effectiveClaude.ssh.maxPayloadBytes)
      : CLAUDE_SSH_DEFAULTS.maxPayloadBytes;
  // Pass `mainRepoRoot` so the packer enforces Worktree `.git` ownership boundaries against the primary repo
  // while reading diffs/files inside `targetDir: realRootDir`.
  const gitPure = resolveGitRepoRootPureFs(realRootDir);
  const repoRoot = gitPure?.mainRepoRoot || gitPure?.repoRoot || realRootDir;

  try {
    const packed = await packStdinReviewPayload({
      repoRoot,
      targetDir: realRootDir,
      taskPrompt: String(data.taskPrompt ?? data.prompt ?? ''),
      reviewContext: normCtx,
      maxPayloadBytes,
    });
    return {
      ok: true,
      action: 'claude_ssh_preview',
      mode: packed.mode,
      includedFiles: packed.includedFiles,
      skippedFiles: packed.excludedFiles,
      totalBytes: packed.byteLength,
      maxPayloadBytes,
      overLimit: false,
      secretHit: null,
      secretHits: [],
      truncated: false,
      locale: resolveAppLocale(),
    };
  } catch (err) {
    if (err?.code === 'claude_ssh_payload_too_large') {
      return {
        ok: true,
        action: 'claude_ssh_preview',
        mode: normCtx.mode,
        includedFiles: Array.isArray(err.includedFiles) ? err.includedFiles : [],
        skippedFiles: Array.isArray(err.excludedFiles) ? err.excludedFiles : [],
        totalBytes: Number(err.actualBytes) || 0,
        maxPayloadBytes: Number(err.maxPayloadBytes) || maxPayloadBytes,
        overLimit: true,
        secretHit: null,
        secretHits: [],
        truncated: true,
        errorCode: 'claude_ssh_payload_too_large',
        error: err.message,
        locale: resolveAppLocale(),
      };
    }
    if (err?.code === 'claude_ssh_secret_detected') {
      const sanitizedHits = (Array.isArray(err.findings) ? err.findings : []).map((f) => ({
        rule: String(f?.rule || ''),
        path: String(f?.path || ''),
        line: Number(f?.line) || 0,
      }));
      return {
        ok: false,
        statusCode: 400,
        action: 'claude_ssh_preview',
        mode: normCtx.mode,
        errorCode: 'claude_ssh_secret_detected',
        error: err.message,
        secretHit: sanitizedHits[0] || null,
        secretHits: sanitizedHits,
        includedFiles: [],
        skippedFiles: [],
        totalBytes: 0,
        maxPayloadBytes,
        overLimit: false,
        locale: resolveAppLocale(),
      };
    }
    return buildContextDetailError(
      Number(err?.statusCode) || 400,
      err?.code ? String(err.code) : 'invalid_request',
      err?.message || 'SSH review context preview failed.',
    );
  }
}
