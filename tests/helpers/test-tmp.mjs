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

/** @type {Map<string, string>} */
const trackedTempDirs = new Map();
/** @type {Map<string, string>} */
const pendingExitRetryDirs = new Map();
/** @type {Map<string, string>} */
const exitSweepDirs = new Map();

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
 */
export function hasGitInAncestors(targetPath) {
  if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
    return true;
  }
  const resolved = resolve(targetPath);
  if (hasGitInLogicalChain(resolved)) return true;

  // Walk upward to nearest existing ancestor and also check its physical realpath chain
  let probe = resolved;
  while (true) {
    if (pathExistsNoFollow(probe)) {
      try {
        const real = realpathSync(probe);
        if (hasGitInLogicalChain(real)) return true;
      } catch {
        // Ignore broken paths
      }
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

function ensureWritableNonGitDir(dirPath, { probeWritable } = {}) {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) {
    return false;
  }
  let resolved;
  try {
    resolved = resolve(dirPath);
  } catch {
    return false;
  }
  if (hasGitInAncestors(resolved)) {
    return false;
  }

  const existedBefore = pathExistsNoFollow(resolved);
  const cleanupNewEmptyDir = () => {
    if (!existedBefore) {
      try {
        rmdirSync(resolved);
      } catch {
        // Ignore rollback failure
      }
    }
  };
  try {
    mkdirSync(resolved, { recursive: true });
    if (!statSync(resolved).isDirectory()) {
      return false;
    }
    const real = realpathSync(resolved);
    if (hasGitInLogicalChain(real)) {
      cleanupNewEmptyDir();
      return false;
    }
    if (typeof probeWritable === 'function') {
      if (!probeWritable(resolved)) {
        cleanupNewEmptyDir();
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
      cleanupNewEmptyDir();
      return false;
    }
    return true;
  } catch {
    cleanupNewEmptyDir();
    return false;
  }
}

export function resetTestTempRootCache() {
  cachedDefaultRoot = null;
}

/**
 * Resolves and caches a safe temporary root directory for tests:
 * 1. Explicit `APT_TEST_TMPDIR` env var (if writable and free of ancestor `.git`)
 * 2. Sibling `<workspaceParent>/.tmp-test` (if writable and free of ancestor `.git`)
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

  let resolvedRoot = '';
  if (envTmp && ensureWritableNonGitDir(envTmp, { probeWritable })) {
    resolvedRoot = resolve(envTmp);
  }

  if (!resolvedRoot) {
    const workspaceParent = resolveWorkspaceParent(repoRoot);
    if (workspaceParent) {
      const siblingCandidate = join(workspaceParent, '.tmp-test');
      if (ensureWritableNonGitDir(siblingCandidate, { probeWritable })) {
        resolvedRoot = resolve(siblingCandidate);
      }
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

function isProtectedRootPath(resolvedPath) {
  if (!resolvedPath) return true;
  if (dirname(resolvedPath) === resolvedPath) return true;
  if (isSameFsPath(resolvedPath, homedir())) return true;
  if (isSameFsPath(resolvedPath, tmpdir())) return true;
  if (isSameFsPath(resolvedPath, DEFAULT_REPO_ROOT)) return true;
  if (cachedDefaultRoot?.root && isSameFsPath(resolvedPath, cachedDefaultRoot.root)) return true;
  const workspaceParent = resolveWorkspaceParent(DEFAULT_REPO_ROOT);
  if (workspaceParent) {
    if (isSameFsPath(resolvedPath, workspaceParent)) return true;
    if (isSameFsPath(resolvedPath, join(workspaceParent, '.tmp-test'))) return true;
  }
  return false;
}

function runSafeRmWithReadOnlyFallback(targetPath, { maxRetries = 8, retryDelay = 80, rmSyncFn = rmSync } = {}) {
  try {
    rmSyncFn(targetPath, { recursive: true, force: true, maxRetries, retryDelay });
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
    const remaining = new Map([
      ...exitSweepDirs.entries(),
      ...trackedTempDirs.entries(),
      ...pendingExitRetryDirs.entries(),
    ]);
    trackedTempDirs.clear();
    pendingExitRetryDirs.clear();
    exitSweepDirs.clear();
    for (const dirPath of remaining.values()) {
      if (!dirPath || isProtectedRootPath(dirPath) || !pathExistsNoFollow(dirPath)) continue;
      runSafeRmWithReadOnlyFallback(dirPath, { maxRetries: 3, retryDelay: 40 });
    }
  });
}

export function trackTestTempDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || dirPath.includes('\0')) return '';
  const resolved = resolve(dirPath);
  if (isProtectedRootPath(resolved)) return '';
  ensureExitHookRegistered();
  const key = normalizeComparePath(resolved);
  trackedTempDirs.set(key, resolved);
  exitSweepDirs.set(key, resolved);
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

/**
 * Safely removes a test-created directory (or strict child of a tracked temp dir)
 * with Windows retry + read-only `.git/objects` attribute recovery.
 * Refuses to delete untracked or protected paths outside this process's temp dirs.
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
  let isTrackedChild = false;
  if (!isTracked) {
    for (const tracked of trackedTempDirs.values()) {
      if (isStrictDescendant(tracked, resolved)) {
        isTrackedChild = true;
        break;
      }
    }
  }

  if (!pathExistsNoFollow(resolved)) {
    if (isTracked) trackedTempDirs.delete(key);
    pendingExitRetryDirs.delete(key);
    return true;
  }

  if (!isTracked && !isTrackedChild) {
    return false;
  }

  const removed = runSafeRmWithReadOnlyFallback(resolved, options);
  if (isTracked) {
    trackedTempDirs.delete(key);
  }
  if (!removed && isTracked) {
    pendingExitRetryDirs.set(key, resolved);
  } else {
    pendingExitRetryDirs.delete(key);
  }
  return removed;
}

/**
 * Builds an environment object for spawned test child processes so TEMP/TMP/TMPDIR
 * point inside the safe managed temp root instead of system `%TEMP%`.
 */
export function buildTestChildEnv(extraEnv = {}, { tempRoot = '', isolateChildTmp = false, baseEnv = process.env } = {}) {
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

  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined || v === null) delete out[k];
    else out[k] = String(v);
  }
  return out;
}

/**
 * Cleans up stale `pt-*` / `apt-*` directories solely inside the managed `.tmp-test`
 * directory when older than `maxAgeMs`. Never scans or touches system `os.tmpdir()`.
 */
export function cleanupStaleManagedTempDirs({
  maxAgeMs = 24 * 60 * 60 * 1000,
  nowMs = Date.now(),
  managedRoot,
} = {}) {
  const targetRoot = managedRoot ? resolve(managedRoot) : resolveTestTempRoot();
  if (
    !targetRoot ||
    isSameFsPath(targetRoot, tmpdir()) ||
    isSameFsPath(targetRoot, homedir()) ||
    isSameFsPath(targetRoot, DEFAULT_REPO_ROOT) ||
    dirname(targetRoot) === targetRoot ||
    hasGitInAncestors(targetRoot)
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

  const thresholdMs = Number.isFinite(Number(maxAgeMs)) ? Math.max(0, Number(maxAgeMs)) : 24 * 60 * 60 * 1000;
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
