import { createAntigravityEngineAdapter } from './antigravity-engine.mjs';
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
  EXTERNAL_CODEX_ARCHIVES_FILENAME,
  getExternalCodexArchivesPath,
  listArchivedExternalCodexSessions,
  normalizeArchiveScopeKey,
  readExternalCodexArchives,
  unarchiveExternalCodexSessionsInStore,
} from './codex-external-archives.mjs';
import {
  buildProjectPathMatcher,
  collectGitWorktreePathsFromDotGit,
  discoverExternalCodexSessions,
  getCodexSessionsDir,
  getExternalCodexSessionCacheStats,
  loadExternalCodexSessionDetail,
  resetExternalCodexSessionsCache,
  resolveExternalCodexSessionSummariesByIds,
  resolveGitRepoRootPureFs,
} from './codex-external-sessions.mjs';

export const VALID_ENGINE_TYPES = Object.freeze(['antigravity', 'codex']);

export function normalizeEngineType(rawEngine, fallback = 'antigravity') {
  const s = String(rawEngine || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'codex' || s === 'codex-cli' || s === 'codex_cli') return 'codex';
  if (s === 'antigravity' || s === 'agy') return 'antigravity';
  throw new Error(`Unsupported execution engine "${rawEngine}". Expected "antigravity" or "codex".`);
}

export function getThreadEngineType(threadOrEngine) {
  if (!threadOrEngine) return 'antigravity';
  if (typeof threadOrEngine === 'string') {
    const s = threadOrEngine.trim().toLowerCase();
    return s === 'codex' || s === 'codex-cli' || s === 'codex_cli' ? 'codex' : 'antigravity';
  }
  const raw = String(threadOrEngine.engine || '').trim().toLowerCase();
  if (raw === 'codex' || raw === 'codex-cli' || raw === 'codex_cli') return 'codex';
  if (String(threadOrEngine.conversationId || '').startsWith('codex:')) return 'codex';
  return 'antigravity';
}

export function getEngineCapabilities(threadOrEngine) {
  const engine = getThreadEngineType(threadOrEngine);
  if (engine === 'codex') {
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

export function createEngineRegistry({ antigravityHandlers = {}, codexDeps = {} } = {}) {
  const antigravity = createAntigravityEngineAdapter(antigravityHandlers);
  const codex = createCodexEngineAdapter(codexDeps);
  return {
    antigravity,
    codex,
    get(threadOrEngine) {
      return getThreadEngineType(threadOrEngine) === 'codex' ? codex : antigravity;
    },
  };
}

const defaultCodexAdapter = createCodexEngineAdapter();

export function getDefaultCodexAdapter() {
  return defaultCodexAdapter;
}

export {
  archiveExternalCodexSessionsInStore,
  assertCodexWorktreeAvailableForFollowUp,
  buildProjectPathMatcher,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
  collectGitWorktreePathsFromDotGit,
  createAntigravityEngineAdapter,
  createCodexEngineAdapter,
  discoverExternalCodexSessions,
  EXTERNAL_CODEX_ARCHIVES_FILENAME,
  formatCodexModelDisplay,
  getCodexSessionsDir,
  getExternalCodexArchivesPath,
  getExternalCodexSessionCacheStats,
  installCodexCli,
  isCodexThreadProcessRunning,
  listArchivedExternalCodexSessions,
  loadExternalCodexSessionDetail,
  normalizeArchiveScopeKey,
  parseCodexModelAndEffort,
  probeCodexEnvironment,
  readExternalCodexArchives,
  resetCodexProbeCache,
  resetExternalCodexSessionsCache,
  resolveCodexCompactLimit,
  resolveExternalCodexSessionSummariesByIds,
  resolveGitRepoRootPureFs,
  unarchiveExternalCodexSessionsInStore,
};
