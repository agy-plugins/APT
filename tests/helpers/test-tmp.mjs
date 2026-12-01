import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER_FILE = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(dirname(HELPER_FILE), '..', '..');
const MANAGED_ENTRY_RE = /^(?:pt|apt)-/;
const DEFAULT_STALE_AGE_MS = 24 * 60 * 60 * 1000;
const EXIT_HOOK_BUDGET_MS = 1500;

/** @type {Map<string, string>} */
const trackedTempDirs = new Map();
/** @type {Map<string, string>} */
const pendingExitRetryDirs = new Map();

let exitHookRegistered = false;
let cachedDefaultRoot = null;

function normalizeComparePath(targetPath) {
  const resolved = resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameFsPath(a, b) {
  if (!a || !b) return false;
  return normalizeComparePath(a) === normalizeComparePath(b);
}

function tryRealpathStrict(targetPath) {
  try {
    if (typeof realpathSync.native === 'function') {
      return realpathSync.native(targetPath);
    }
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function resolvePhysicalPath(targetPath) {
  const resolved = resolve(targetPath);
  return tryRealpathStrict(resolved) || resolved;
}

function safeOsPath(fn) {
  try {
    const val = fn();
    return val ? resolve(val) : '';
  } catch {
    return '';
  }
}

function pathExistsNoFollow(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isStrictDescendant(parentPath, childPath) {
  const rel = relative(resolve(parentPath), resolve(childPath));
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

function isValidExplicitTmpPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return false;
  }
  if (!isAbsolute(rawPath)) {
    return false;
  }
  // Reject Windows drive-relative paths such as `C:tmp` or `d:foo\bar`
  if (/^[A-Za-z]:(?![\\/])/.test(rawPath)) {
    return false;
  }
  return true;
}

function hasDirectGitMarker(dirPath) {
  try {
    lstatSync(join(dirPath, '.git'));
    return true;
  } catch {
    return false;
  }
}

function hasGitInLogicalChain(startDir) {
  let cur = resolve(startDir);
  while (true) {
    if (hasDirectGitMarker(cur)) return true;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

/**
 * Returns true if `targetPath` or any directory in its ancestor chain
 * (including via symlink/junction realpath of the nearest existing ancestor)
 * contains a `.git` file, directory, or symlink.
 * Fails closed (`true`) when an existing ancestor is a dangling symlink or
 * unreachable reparse point whose realpath cannot be resolved.
 */
export function hasGitInAncestors(targetPath) {
  if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
    return true;
  }
  const resolved = resolve(targetPath);
  if (hasGitInLogicalChain(resolved)) return true;

  let probe = resolved;
  while (true) {
    if (pathExistsNoFollow(probe)) {
      const real = tryRealpathStrict(probe);
      if (!real) {
        return true;
      }
      if (hasGitInLogicalChain(real)) return true;
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return false;
}

/**
 * Resolves the parent workspace container directory from a repo or worktree root.
 * Handles both normal checkouts (`<parent>/<repo>`) and worktree checkouts
 * (`<parent>/.worktrees/<repo>/<thread>` or `<parent>/.worktrees/<thread>`).
 */
export function resolveWorkspaceParent(repoRoot = DEFAULT_REPO_ROOT) {
  if (!repoRoot || typeof repoRoot !== 'string' || repoRoot.includes('\0')) {
    return '';
  }
  const resolvedRoot = resolve(repoRoot);
  const directParent = dirname(resolvedRoot);
  if (directParent === resolvedRoot) return '';

  let probe = directParent;
  while (true) {
    if (basename(probe).toLowerCase() === '.worktrees') {
      const outer = dirname(probe);
      return outer === probe ? '' : outer;
    }
    const next = dirname(probe);
    if (next === probe) break;
    probe = next;
  }
  return directParent;
}

function matchesAnyLogicalOrPhysical(candidatePaths, protectedBases) {
  for (const base of protectedBases) {
    if (!base) continue;
    const logicalBase = resolve(base);
    const physicalBase = resolvePhysicalPath(logicalBase);
    for (const cand of candidatePaths) {
      if (isSameFsPath(cand, logicalBase) || isSameFsPath(cand, physicalBase)) {
        return true;
      }
    }
  }
  return false;
}

function isDisallowedTempRootCandidate(targetPath, extraProtected = []) {
  if (!targetPath) return true;
  const logical = resolve(targetPath);
  const physical = resolvePhysicalPath(logical);
  if (dirname(logical) === logical || dirname(physical) === physical) {
    return true;
  }
  const defaultWsParent = resolveWorkspaceParent(DEFAULT_REPO_ROOT);
  const protectedBases = [
    safeOsPath(homedir),
    DEFAULT_REPO_ROOT,
    defaultWsParent,
    ...extraProtected,
  ];
  return matchesAnyLogicalOrPhysical([logical, physical], protectedBases);
}

function isProtectedRootPath(targetPath, extraProtected = []) {
  if (!targetPath) return true;
  const logical = resolve(targetPath);
  const physical = resolvePhysicalPath(logical);
  if (dirname(logical) === logical || dirname(physical) === physical) {
    return true;
  }
  const defaultWsParent = resolveWorkspaceParent(DEFAULT_REPO_ROOT);
  const rawEnvTmp = String(process.env.APT_TEST_TMPDIR ?? '').trim();
  const protectedBases = [
    safeOsPath(homedir),
    safeOsPath(tmpdir),
    DEFAULT_REPO_ROOT,
    cachedDefaultRoot?.root || '',
    isValidExplicitTmpPath(rawEnvTmp) ? resolve(rawEnvTmp) : '',
    defaultWsParent,
    defaultWsParent ? join(defaultWsParent, '.tmp-test') : '',
    ...extraProtected,
  ];
  return matchesAnyLogicalOrPhysical([logical, physical], protectedBases);
}

function collectMissingDirChain(leafDir) {
  const missing = [];
  let cur = resolve(leafDir);
  while (!pathExistsNoFollow(cur)) {
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return missing;
}

function rollbackCreatedEmptyDirs(missingChain) {
  for (const dir of missingChain) {
    try {
      rmdirSync(dir);
    } catch {
      // Stop on non-empty or inaccessible parent
    }
  }
}

function ensureWritableNonGitDir(dirPath, { probeWritable, workspaceParent = '' } = {}) {
  if (!isValidExplicitTmpPath(dirPath)) {
    return false;
  }
  let resolved;
  try {
    resolved = resolve(dirPath);
  } catch {
    return false;
  }
  const extraProtected = workspaceParent ? [workspaceParent] : [];
  if (isDisallowedTempRootCandidate(resolved, extraProtected)) {
    return false;
  }
  if (hasGitInAncestors(resolved)) {
    return false;
  }

  const missingChain = collectMissingDirChain(resolved);
  try {
    mkdirSync(resolved, { recursive: true });
    if (!statSync(resolved).isDirectory()) {
      rollbackCreatedEmptyDirs(missingChain);
      return false;
    }
    const real = tryRealpathStrict(resolved);
    if (!real || isDisallowedTempRootCandidate(real, extraProtected) || hasGitInLogicalChain(real)) {
      rollbackCreatedEmptyDirs(missingChain);
      return false;
    }
    if (typeof probeWritable === 'function') {
      if (!probeWritable(resolved)) {
        rollbackCreatedEmptyDirs(missingChain);
        return false;
      }
      return true;
    }
    const probePath = join(
      resolved,
      `.apt-probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    );
    writeFileSync(probePath, 'ok', 'utf8');
    const back = readFileSync(probePath, 'utf8');
    rmSync(probePath, { force: true });
    if (back !== 'ok') {
      rollbackCreatedEmptyDirs(missingChain);
      return false;
    }
    return true;
  } catch {
    rollbackCreatedEmptyDirs(missingChain);
    return false;
  }
}

export function resetTestTempRootCache() {
  cachedDefaultRoot = null;
}

/**
 * Resolves and caches a safe temporary root directory for tests:
 * 1. Explicit `APT_TEST_TMPDIR` env var (absolute, writable, and free of ancestor `.git`)
 * 2. Sibling `<workspaceParent>/.tmp-test` (writable and free of ancestor `.git`)
 * 3. Safe fallback to `os.tmpdir()`
 */
export function resolveTestTempRoot(options = {}) {
  const {
    env = process.env,
    repoRoot = DEFAULT_REPO_ROOT,
    fallbackTmpDir = tmpdir(),
    probeWritable,
  } = options || {};

  const useCache =
    !options?.repoRoot &&
    !options?.fallbackTmpDir &&
    typeof probeWritable !== 'function' &&
    (!options?.env || options.env === process.env);

  const envTmp = String(env?.APT_TEST_TMPDIR ?? '').trim();
  if (useCache && cachedDefaultRoot && cachedDefaultRoot.envKey === envTmp && existsSync(cachedDefaultRoot.root)) {
    return cachedDefaultRoot.root;
  }

  const workspaceParent = resolveWorkspaceParent(repoRoot);
  let resolvedRoot = '';
  if (
    isValidExplicitTmpPath(envTmp) &&
    ensureWritableNonGitDir(envTmp, { probeWritable, workspaceParent })
  ) {
    resolvedRoot = resolve(envTmp);
  }

  if (!resolvedRoot && workspaceParent) {
    const siblingCandidate = join(workspaceParent, '.tmp-test');
    if (ensureWritableNonGitDir(siblingCandidate, { probeWritable, workspaceParent })) {
      resolvedRoot = resolve(siblingCandidate);
    }
  }

  if (!resolvedRoot) {
    resolvedRoot = resolve(fallbackTmpDir || tmpdir());
    try {
      mkdirSync(resolvedRoot, { recursive: true });
    } catch {
      // Ignore if fallback already exists or cannot be created
    }
  }

  if (useCache) {
    cachedDefaultRoot = { envKey: envTmp, root: resolvedRoot };
  }
  return resolvedRoot;
}

function clearReadOnlyRecursive(targetPath) {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;

  if (st.isDirectory()) {
    try {
      if ((st.mode & 0o700) !== 0o700) {
        chmodSync(targetPath, st.mode | 0o700);
      }
    } catch {
      // Best-effort
    }
    let entries = [];
    try {
      entries = readdirSync(targetPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      clearReadOnlyRecursive(join(targetPath, ent.name));
    }
    try {
      if ((st.mode & 0o700) !== 0o700) {
        chmodSync(targetPath, st.mode | 0o700);
      }
    } catch {
      // Best-effort
    }
    return;
  }

  try {
    if ((st.mode & 0o200) === 0) {
      chmodSync(targetPath, st.mode | 0o200);
    }
  } catch {
    // Best-effort
  }
}

function runSafeRmWithReadOnlyFallback(targetPath, { maxRetries = 8, retryDelay = 80, rmSyncFn = rmSync } = {}) {
  try {
    rmSyncFn(targetPath, { recursive: true, force: true, maxRetries: 0 });
    if (!pathExistsNoFollow(targetPath)) return true;
  } catch {
    // Retry after clearing Windows read-only attributes (e.g. .git/objects)
  }

  if (pathExistsNoFollow(targetPath)) {
    clearReadOnlyRecursive(targetPath);
    try {
      rmSyncFn(targetPath, { recursive: true, force: true, maxRetries, retryDelay });
    } catch {
      // Never fail a passing test due to transient Windows file handle locks
    }
  }
  return !pathExistsNoFollow(targetPath);
}

function ensureExitHookRegistered() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.on('exit', () => {
    try {
      const remaining = new Map([...trackedTempDirs.entries(), ...pendingExitRetryDirs.entries()]);
      trackedTempDirs.clear();
      pendingExitRetryDirs.clear();
      const deadlineMs = Date.now() + EXIT_HOOK_BUDGET_MS;
      for (const dirPath of remaining.values()) {
        try {
          if (!dirPath || isProtectedRootPath(dirPath) || !pathExistsNoFollow(dirPath)) continue;
          try {
            globalThis[Symbol.for('apt.closeStoreDbForPathSync')]?.(dirPath);
          } catch {
            // Best-effort SQLite handle release before directory removal
          }
          const retryOpts =
            Date.now() >= deadlineMs
              ? { maxRetries: 0, retryDelay: 0 }
              : { maxRetries: 3, retryDelay: 40 };
          runSafeRmWithReadOnlyFallback(dirPath, retryOpts);
        } catch {
          // Never throw from process exit hook
        }
      }
    } catch {
      // Never throw from process exit hook
    }
  });
}

export function trackTestTempDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) return '';
  const resolved = resolve(dirPath);
  if (isProtectedRootPath(resolved)) return '';
  ensureExitHookRegistered();
  trackedTempDirs.set(normalizeComparePath(resolved), resolved);
  return resolved;
}

export function getTrackedTestTempDirs() {
  return [...trackedTempDirs.values()];
}

/**
 * Creates a uniquely named temporary directory under the resolved safe root
 * (or `options.baseDir` when explicitly required) and tracks it for exit cleanup.
 */
export function makeTestTempDir(prefix = 'pt-test-', options = {}) {
  const root = options?.baseDir ? resolve(options.baseDir) : resolveTestTempRoot(options);
  mkdirSync(root, { recursive: true });
  const rawPrefix = String(prefix ?? 'pt-test-').trim() || 'pt-test-';
  const safePrefix = MANAGED_ENTRY_RE.test(rawPrefix) ? rawPrefix : `pt-${rawPrefix}`;
  const dirPath = resolve(mkdtempSync(join(root, safePrefix)));
  trackTestTempDir(dirPath);
  return dirPath;
}

function validateTrackedChildPath(trackedDir, resolvedTarget) {
  const resolvedTracked = resolve(trackedDir);
  if (!isStrictDescendant(resolvedTracked, resolvedTarget)) {
    return { allowed: false, missing: false };
  }

  let trackedStat;
  try {
    trackedStat = lstatSync(resolvedTracked);
  } catch (err) {
    if (err?.code === 'ENOENT') return { allowed: false, missing: true };
    return { allowed: false, missing: false };
  }
  if (trackedStat.isSymbolicLink() || !trackedStat.isDirectory()) {
    return { allowed: false, missing: false };
  }

  const parentOfTarget = dirname(resolvedTarget);
  if (!isSameFsPath(parentOfTarget, resolvedTracked)) {
    const parentRel = relative(resolvedTracked, parentOfTarget);
    const segments = parentRel.split(/[\\/]+/).filter(Boolean);
    let cur = resolvedTracked;
    for (const seg of segments) {
      cur = join(cur, seg);
      let segStat;
      try {
        segStat = lstatSync(cur);
      } catch (err) {
        if (err?.code === 'ENOENT') return { allowed: false, missing: true };
        return { allowed: false, missing: false };
      }
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        return { allowed: false, missing: false };
      }
    }
  }

  const realTracked = tryRealpathStrict(resolvedTracked);
  const realParent = tryRealpathStrict(parentOfTarget);
  if (!realTracked || !realParent) {
    return { allowed: false, missing: false };
  }
  if (!isSameFsPath(realParent, realTracked) && !isStrictDescendant(realTracked, realParent)) {
    return { allowed: false, missing: false };
  }

  return { allowed: true, missing: false };
}

/**
 * Safely removes a test-created directory (or strict real-directory child of a tracked temp dir)
 * with Windows retry + read-only `.git/objects` attribute recovery.
 * Refuses to delete untracked, symlink-traversed, or protected paths outside this process's temp dirs.
 */
export function removeTestTempDir(dirPath, options = {}) {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) {
    return false;
  }
  let resolved;
  try {
    resolved = resolve(dirPath);
  } catch {
    return false;
  }
  if (isProtectedRootPath(resolved)) {
    return false;
  }

  const key = normalizeComparePath(resolved);
  const isTracked = trackedTempDirs.has(key);

  if (isTracked) {
    try {
      globalThis[Symbol.for('apt.closeStoreDbForPathSync')]?.(resolved);
    } catch {
      // Best-effort SQLite handle release before directory removal
    }
    if (!pathExistsNoFollow(resolved)) {
      trackedTempDirs.delete(key);
      pendingExitRetryDirs.delete(key);
      return true;
    }
    const removed = runSafeRmWithReadOnlyFallback(resolved, options);
    trackedTempDirs.delete(key);
    if (removed) {
      pendingExitRetryDirs.delete(key);
    } else {
      pendingExitRetryDirs.set(key, resolved);
    }
    return removed;
  }

  for (const tracked of trackedTempDirs.values()) {
    if (!isStrictDescendant(tracked, resolved)) continue;
    const childCheck = validateTrackedChildPath(tracked, resolved);
    if (childCheck.missing) {
      pendingExitRetryDirs.delete(key);
      return true;
    }
    if (!childCheck.allowed) {
      return false;
    }
    try {
      globalThis[Symbol.for('apt.closeStoreDbForPathSync')]?.(resolved);
    } catch {
      // Best-effort SQLite handle release before directory removal
    }
    if (!pathExistsNoFollow(resolved)) {
      pendingExitRetryDirs.delete(key);
      return true;
    }
    const removed = runSafeRmWithReadOnlyFallback(resolved, options);
    if (removed) {
      pendingExitRetryDirs.delete(key);
    }
    return removed;
  }

  return false;
}

function setEnvKeySafe(envObj, key, value, platform = process.platform) {
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(envObj)) {
      if (existing.toUpperCase() === upper) {
        delete envObj[existing];
      }
    }
  }
  if (value === undefined || value === null) {
    delete envObj[key];
  } else {
    envObj[key] = String(value);
  }
}

/**
 * Builds an environment object for spawned test child processes so TEMP/TMP/TMPDIR
 * point inside the safe managed temp root (or `<tempRoot>/.child-tmp` when `tempRoot`
 * is provided) instead of system `%TEMP%`.
 */
export function buildTestChildEnv(
  extraEnv = {},
  {
    tempRoot = '',
    isolateChildTmp = Boolean(tempRoot),
    baseEnv = process.env,
    platform = process.platform,
  } = {},
) {
  if (
    extraEnv !== null &&
    extraEnv !== undefined &&
    (typeof extraEnv !== 'object' || Array.isArray(extraEnv))
  ) {
    throw new TypeError(
      'buildTestChildEnv(extraEnv, options) expects extraEnv as a plain object (pass tempRoot inside options).',
    );
  }
  const out = { ...(baseEnv || process.env) };
  for (const key of Object.keys(out)) {
    const upper = key.toUpperCase();
    if (upper === 'TEMP' || upper === 'TMP' || upper === 'TMPDIR') {
      delete out[key];
    }
  }
  let childTmpDir;
  if (tempRoot && isolateChildTmp) {
    childTmpDir = join(resolve(tempRoot), '.child-tmp');
    mkdirSync(childTmpDir, { recursive: true });
  } else {
    childTmpDir = resolveTestTempRoot({ env: baseEnv });
  }
  out.TEMP = childTmpDir;
  out.TMP = childTmpDir;
  out.TMPDIR = childTmpDir;
  if (!Object.keys(out).some((k) => k.toUpperCase() === 'APT_FORBID_DEFAULT_HOST_STATE_DIR')) {
    out.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  }

  for (const [k, v] of Object.entries(extraEnv || {})) {
    setEnvKeySafe(out, k, v, platform);
  }
  return out;
}

/**
 * Cleans up stale `pt-*` / `apt-*` directories solely inside the managed `.tmp-test`
 * directory when older than `maxAgeMs`. Never scans or touches system `os.tmpdir()`,
 * `homedir()`, `workspaceParent`, or any git-owned directory.
 */
export function cleanupStaleManagedTempDirs({
  maxAgeMs = DEFAULT_STALE_AGE_MS,
  nowMs = Date.now(),
  managedRoot,
} = {}) {
  const targetRoot = managedRoot ? resolve(managedRoot) : resolveTestTempRoot();
  const realTargetRoot = resolvePhysicalPath(targetRoot);
  const wsParent = resolveWorkspaceParent(DEFAULT_REPO_ROOT);
  const guardedBases = [
    safeOsPath(tmpdir),
    safeOsPath(homedir),
    DEFAULT_REPO_ROOT,
    wsParent,
  ];
  if (
    !targetRoot ||
    dirname(targetRoot) === targetRoot ||
    dirname(realTargetRoot) === realTargetRoot ||
    matchesAnyLogicalOrPhysical([targetRoot, realTargetRoot], guardedBases) ||
    hasGitInAncestors(targetRoot) ||
    hasGitInAncestors(realTargetRoot)
  ) {
    return { scanned: 0, removed: [], skipped: ['unsafe_or_system_tmpdir_guard'] };
  }

  let rootStat;
  try {
    rootStat = lstatSync(targetRoot);
  } catch {
    return { scanned: 0, removed: [], skipped: [] };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { scanned: 0, removed: [], skipped: ['not_a_real_directory'] };
  }

  const thresholdMs =
    typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs)
      ? Math.max(0, maxAgeMs)
      : DEFAULT_STALE_AGE_MS;
  const entries = readdirSync(targetRoot, { withFileTypes: true });
  let scanned = 0;
  const removed = [];
  const skipped = [];

  for (const ent of entries) {
    if (!MANAGED_ENTRY_RE.test(ent.name)) continue;
    if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
    scanned += 1;
    const entryPath = join(targetRoot, ent.name);
    if (trackedTempDirs.has(normalizeComparePath(entryPath))) {
      skipped.push(entryPath);
      continue;
    }
    let st;
    try {
      st = lstatSync(entryPath);
    } catch {
      continue;
    }
    if (nowMs - st.mtimeMs < thresholdMs) {
      continue;
    }
    const ok = runSafeRmWithReadOnlyFallback(entryPath, { maxRetries: 1, retryDelay: 20 });
    if (ok) removed.push(entryPath);
    else skipped.push(entryPath);
  }

  return { scanned, removed, skipped };
}
