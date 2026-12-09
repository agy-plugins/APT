import { createAntigravityEngineAdapter } from './antigravity-engine.mjs';
import {
  CLAUDE_BUILTIN_MODELS,
  CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
  CLAUDE_DOCS_URL,
  CLAUDE_EFFORT_SET,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  CLAUDE_PERMISSION_MODE_SET,
  CLAUDE_READONLY_TOOLS,
  CLAUDE_WORKTREE_PERMISSION_MODES,
  formatClaudeModelDisplay,
  parseClaudeModelAndEffort,
  probeClaudeEnvironment,
  resetClaudeProbeCache,
  resolveClaudeCompactLimit,
  validateClaudeEffort,
  validateClaudeModelSlug,
  validateClaudePermissionMode,
  validateClaudeSessionId,
} from './claude-client.mjs';
import {
  assertClaudeWorktreeAvailableForFollowUp,
  createClaudeEngineAdapter,
  isClaudeThreadProcessRunning,
} from './claude-engine.mjs';
import {
  extractToolResultText,
  formatEditDiffPreview,
  resolveClaudeToolFilePath,
  summarizeClaudeToolUse,
} from './claude-events.mjs';
import {
  DEFAULT_EXTERNAL_CLAUDE_SESSIONS_TTL_MS,
  discoverExternalClaudeSessions,
  discoverExternalClaudeSessionsAsync,
  getClaudeProjectsDir,
  getExternalClaudeSessionCacheStats,
  isValidExternalClaudeSessionId,
  loadExternalClaudeSessionDetail,
  loadExternalClaudeSessionDetailAsync,
  MAX_CLAUDE_DETAIL_BYTES,
  parseClaudeSessionFilename,
  readClaudeFileDetailSafe,
  readClaudeFileDetailSafeAsync,
  reduceExternalClaudeSession,
  resetExternalClaudeSessionsCache,
  resolveExternalClaudeSessionSummariesByIds,
  resolveExternalClaudeSessionSummariesByIdsAsync,
  stripClaudeWrapperTags,
} from './claude-external-sessions.mjs';
import {
  buildClaudeSshExecArgs,
  buildRemoteClaudeTurnCommand,
  buildSshTransportArgs,
  assertValidRemoteMirrorClaudeArgs,
  CLAUDE_SSH_DEFAULTS,
  CLAUDE_SSH_HOST_RE,
  CLAUDE_SSH_MIRROR_CONTENT_SECRET_SCAN_MODES,
  CLAUDE_SSH_MIRROR_DEFAULT_EDIT_PERMISSION_MODE,
  CLAUDE_SSH_MIRROR_EDIT_TOOLS,
  CLAUDE_SSH_MIRROR_LIMITS,
  CLAUDE_SSH_MIRROR_WRITE_MODES,
  CLAUDE_SSH_MODE_SET,
  CLAUDE_SSH_REMOTE_PATH_RE,
  CLAUDE_SSH_SERIAL_LOCK_TTL_MS,
  CLAUDE_TRANSPORT_SET,
  discoverSshCandidates,
  formatPosixPathExpr,
  isEffectiveWritableMirrorArgsConfig,
  killRemoteClaudeProcess,
  mapLocalPathToRemotePosix,
  mapRemotePosixPathToLocal,
  normalizeClaudeSshConfig,
  normalizeClaudeSshHostKey,
  parseBoundedInteger,
  probeClaudeSshEnvironment,
  resetClaudeSshProbeCache,
  resolveSshExecutable,
  shellQuotePosix,
  validateClaudeSshConfigPatch,
  validateClaudeSshHost,
  validateClaudeSshMirrorContentSecretScanMode,
  validateClaudeSshMirrorExcludePattern,
  validateClaudeSshMirrorExcludePatterns,
  validateClaudeSshMirrorRoot,
  validateClaudeSshMirrorWriteMode,
  validateClaudeSshPathMappings,
  validateClaudeSshPort,
  validateClaudeSshRemotePath,
  validateClaudeSshSecretScanExemptPath,
  validateClaudeSshSecretScanExemptPaths,
  wrapPosixShCommand,
} from './claude-ssh.mjs';
import {
  buildMirrorApplyRemoteCommand,
  buildMirrorCleanupRemoteCommand,
  buildMirrorQueryRemoteCommand,
  buildRemoteMirrorRepoHash,
  CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH,
  CLAUDE_SSH_MIRROR_MAX_FILES,
  CLAUDE_SSH_MIRROR_MAX_REFS,
  cleanupRemoteMirrorSnapshot,
  compileMirrorGlobPattern,
  compileMirrorIgnoreMatcher,
  loadAptMirrorIgnoreRules,
  previewRemoteMirrorSync,
  resetClaudeSshMirrorBlobCache,
  sanitizeRemoteMirrorSnapshotName,
  syncRemoteMirror,
} from './claude-ssh-mirror.mjs';
import {
  CLAUDE_SSH_REVIEW_CONTEXT_MODES,
  packStdinReviewPayload,
  redactSecretsInHistoricalText,
  resolveValidatedReviewTargetDir,
  scanTextForHardcodedSecrets,
  throwIfSecretFindings,
  validateReviewContextInput,
} from './claude-ssh-packer.mjs';
import {
  assertCodexWorktreeAvailableForFollowUp,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
  createCodexEngineAdapter,
  formatCodexModelDisplay,
  installCodexCli,
  isCodexThreadProcessRunning,
  parseCodexModelAndEffort,
  probeCodexEnvironment,
  resetCodexProbeCache,
  resolveCodexCompactLimit,
} from './codex-engine.mjs';
import {
  archiveExternalCodexSessionsInStore,
  archiveExternalSessionsInStore,
  CLAUDE_ARCHIVE_KEY_PREFIX,
  decodeExternalArchiveKey,
  encodeExternalArchiveKey,
  EXTERNAL_CODEX_ARCHIVES_FILENAME,
  getExternalCodexArchivesPath,
  listArchivedExternalCodexSessions,
  listArchivedExternalSessions,
  normalizeArchiveScopeKey,
  normalizeExternalSessionEngine,
  readExternalCodexArchives,
  readExternalCodexArchivesFromStore,
  readExternalSessionArchivesFromStore,
  unarchiveExternalCodexSessionsInStore,
  unarchiveExternalSessionsInStore,
  VALID_EXTERNAL_SESSION_ENGINES,
} from './codex-external-archives.mjs';
import {
  buildDetailStamp,
  buildProjectPathMatcher,
  collectGitWorktreePathsFromDotGit,
  discoverExternalCodexSessions,
  discoverExternalCodexSessionsAsync,
  getCodexSessionsDir,
  getExternalCodexSessionCacheStats,
  isPathEqualOrDescendantCrossPlatform,
  isZstdStreamSupported,
  isZstdSyncSupported,
  loadExternalCodexSessionDetail,
  loadExternalCodexSessionDetailAsync,
  normalizePathForProjectMatch,
  normalizeSessionSource,
  readRolloutFileDetailSafe,
  readRolloutFileDetailSafeAsync,
  resetExternalCodexSessionsCache,
  resolveExternalCodexSessionSummariesByIds,
  resolveExternalCodexSessionSummariesByIdsAsync,
  resolveGitRepoRootPureFs,
} from './codex-external-sessions.mjs';

export const VALID_ENGINE_TYPES = Object.freeze(['antigravity', 'codex', 'claude']);

export function normalizeEngineType(rawEngine, fallback = 'antigravity') {
  const s = String(rawEngine || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'codex' || s === 'codex-cli' || s === 'codex_cli') return 'codex';
  if (s === 'claude' || s === 'claude-code' || s === 'claude_code' || s === 'claude-cli') return 'claude';
  if (s === 'antigravity' || s === 'agy') return 'antigravity';
  throw new Error(`Unsupported execution engine "${rawEngine}". Expected "antigravity", "codex", or "claude".`);
}

export function getThreadEngineType(threadOrEngine) {
  if (!threadOrEngine) return 'antigravity';
  if (typeof threadOrEngine === 'string') {
    const s = threadOrEngine.trim().toLowerCase();
    if (s === 'codex' || s === 'codex-cli' || s === 'codex_cli') return 'codex';
    if (s === 'claude' || s === 'claude-code' || s === 'claude_code' || s === 'claude-cli') return 'claude';
    return 'antigravity';
  }
  const raw = String(threadOrEngine.engine || '').trim().toLowerCase();
  if (raw === 'codex' || raw === 'codex-cli' || raw === 'codex_cli') return 'codex';
  if (raw === 'claude' || raw === 'claude-code' || raw === 'claude_code' || raw === 'claude-cli') return 'claude';
  const convId = String(threadOrEngine.conversationId || '');
  if (convId.startsWith('codex:')) return 'codex';
  if (convId.startsWith('claude:')) return 'claude';
  return 'antigravity';
}

export function getEngineCapabilities(threadOrEngine) {
  const engine = getThreadEngineType(threadOrEngine);
  if (engine === 'codex' || engine === 'claude') {
    return {
      openInMain: false,
      inlinePreview: true,
      followUp: true,
      cancel: true,
    };
  }
  const convId =
    threadOrEngine && typeof threadOrEngine === 'object'
      ? String(threadOrEngine.conversationId || '').trim()
      : '';
  return {
    openInMain: Boolean(convId),
    inlinePreview: true,
    followUp: true,
    cancel: true,
  };
}

export function createEngineRegistry({ antigravityHandlers = {}, codexDeps = {}, claudeDeps = {} } = {}) {
  const antigravity = createAntigravityEngineAdapter(antigravityHandlers);
  const codex = createCodexEngineAdapter(codexDeps);
  const claude = createClaudeEngineAdapter(claudeDeps);
  return {
    antigravity,
    codex,
    claude,
    get(threadOrEngine) {
      const engineType = getThreadEngineType(threadOrEngine);
      if (engineType === 'codex') return codex;
      if (engineType === 'claude') return claude;
      return antigravity;
    },
  };
}

const defaultCodexAdapter = createCodexEngineAdapter();
const defaultClaudeAdapter = createClaudeEngineAdapter();

export function getDefaultCodexAdapter() {
  return defaultCodexAdapter;
}

export function getDefaultClaudeAdapter() {
  return defaultClaudeAdapter;
}

export {
  archiveExternalCodexSessionsInStore,
  archiveExternalSessionsInStore,
  assertClaudeWorktreeAvailableForFollowUp,
  assertCodexWorktreeAvailableForFollowUp,
  assertValidRemoteMirrorClaudeArgs,
  buildClaudeSshExecArgs,
  buildDetailStamp,
  buildMirrorApplyRemoteCommand,
  buildMirrorCleanupRemoteCommand,
  buildMirrorQueryRemoteCommand,
  buildProjectPathMatcher,
  buildRemoteClaudeTurnCommand,
  buildRemoteMirrorRepoHash,
  buildSshTransportArgs,
  CLAUDE_ARCHIVE_KEY_PREFIX,
  CLAUDE_BUILTIN_MODELS,
  CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
  CLAUDE_DOCS_URL,
  CLAUDE_EFFORT_SET,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  CLAUDE_PERMISSION_MODE_SET,
  CLAUDE_READONLY_TOOLS,
  CLAUDE_SSH_DEFAULTS,
  CLAUDE_SSH_HOST_RE,
  CLAUDE_SSH_MIRROR_CONTENT_SECRET_SCAN_MODES,
  CLAUDE_SSH_MIRROR_DEFAULT_EDIT_PERMISSION_MODE,
  CLAUDE_SSH_MIRROR_EDIT_TOOLS,
  CLAUDE_SSH_MIRROR_LIMITS,
  CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH,
  CLAUDE_SSH_MIRROR_MAX_FILES,
  CLAUDE_SSH_MIRROR_MAX_REFS,
  CLAUDE_SSH_MIRROR_WRITE_MODES,
  CLAUDE_SSH_MODE_SET,
  CLAUDE_SSH_REMOTE_PATH_RE,
  CLAUDE_SSH_REVIEW_CONTEXT_MODES,
  CLAUDE_SSH_SERIAL_LOCK_TTL_MS,
  CLAUDE_TRANSPORT_SET,
  CLAUDE_WORKTREE_PERMISSION_MODES,
  cleanupRemoteMirrorSnapshot,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
  collectGitWorktreePathsFromDotGit,
  compileMirrorGlobPattern,
  compileMirrorIgnoreMatcher,
  createAntigravityEngineAdapter,
  createClaudeEngineAdapter,
  createCodexEngineAdapter,
  decodeExternalArchiveKey,
  DEFAULT_EXTERNAL_CLAUDE_SESSIONS_TTL_MS,
  discoverExternalClaudeSessions,
  discoverExternalClaudeSessionsAsync,
  discoverExternalCodexSessions,
  discoverExternalCodexSessionsAsync,
  discoverSshCandidates,
  encodeExternalArchiveKey,
  EXTERNAL_CODEX_ARCHIVES_FILENAME,
  extractToolResultText,
  formatClaudeModelDisplay,
  formatCodexModelDisplay,
  formatEditDiffPreview,
  formatPosixPathExpr,
  getClaudeProjectsDir,
  getCodexSessionsDir,
  getExternalClaudeSessionCacheStats,
  getExternalCodexArchivesPath,
  getExternalCodexSessionCacheStats,
  installCodexCli,
  isClaudeThreadProcessRunning,
  isCodexThreadProcessRunning,
  isEffectiveWritableMirrorArgsConfig,
  isPathEqualOrDescendantCrossPlatform,
  isValidExternalClaudeSessionId,
  isZstdStreamSupported,
  isZstdSyncSupported,
  killRemoteClaudeProcess,
  listArchivedExternalCodexSessions,
  listArchivedExternalSessions,
  loadAptMirrorIgnoreRules,
  loadExternalClaudeSessionDetail,
  loadExternalClaudeSessionDetailAsync,
  loadExternalCodexSessionDetail,
  loadExternalCodexSessionDetailAsync,
  mapLocalPathToRemotePosix,
  mapRemotePosixPathToLocal,
  MAX_CLAUDE_DETAIL_BYTES,
  normalizeArchiveScopeKey,
  normalizeClaudeSshConfig,
  normalizeClaudeSshHostKey,
  normalizeExternalSessionEngine,
  normalizePathForProjectMatch,
  normalizeSessionSource,
  packStdinReviewPayload,
  parseBoundedInteger,
  parseClaudeModelAndEffort,
  parseClaudeSessionFilename,
  parseCodexModelAndEffort,
  previewRemoteMirrorSync,
  probeClaudeEnvironment,
  probeClaudeSshEnvironment,
  probeCodexEnvironment,
  readClaudeFileDetailSafe,
  readClaudeFileDetailSafeAsync,
  readExternalCodexArchives,
  readExternalCodexArchivesFromStore,
  readExternalSessionArchivesFromStore,
  readRolloutFileDetailSafe,
  readRolloutFileDetailSafeAsync,
  redactSecretsInHistoricalText,
  reduceExternalClaudeSession,
  resetClaudeProbeCache,
  resetClaudeSshMirrorBlobCache,
  resetClaudeSshProbeCache,
  resetCodexProbeCache,
  resetExternalClaudeSessionsCache,
  resetExternalCodexSessionsCache,
  resolveClaudeCompactLimit,
  resolveClaudeToolFilePath,
  resolveCodexCompactLimit,
  resolveExternalClaudeSessionSummariesByIds,
  resolveExternalClaudeSessionSummariesByIdsAsync,
  resolveExternalCodexSessionSummariesByIds,
  resolveExternalCodexSessionSummariesByIdsAsync,
  resolveGitRepoRootPureFs,
  resolveSshExecutable,
  resolveValidatedReviewTargetDir,
  sanitizeRemoteMirrorSnapshotName,
  scanTextForHardcodedSecrets,
  shellQuotePosix,
  stripClaudeWrapperTags,
  summarizeClaudeToolUse,
  syncRemoteMirror,
  throwIfSecretFindings,
  unarchiveExternalCodexSessionsInStore,
  unarchiveExternalSessionsInStore,
  VALID_EXTERNAL_SESSION_ENGINES,
  validateClaudeEffort,
  validateClaudeModelSlug,
  validateClaudePermissionMode,
  validateClaudeSessionId,
  validateClaudeSshConfigPatch,
  validateClaudeSshHost,
  validateClaudeSshMirrorContentSecretScanMode,
  validateClaudeSshMirrorExcludePattern,
  validateClaudeSshMirrorExcludePatterns,
  validateClaudeSshMirrorRoot,
  validateClaudeSshMirrorWriteMode,
  validateClaudeSshPathMappings,
  validateClaudeSshPort,
  validateClaudeSshRemotePath,
  validateClaudeSshSecretScanExemptPath,
  validateClaudeSshSecretScanExemptPaths,
  validateReviewContextInput,
  wrapPosixShCommand,
};
