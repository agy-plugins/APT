import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';

export const LEGACY_STATE_DIR_NAME = 'project-threads';
export const APT_STATE_DIR_NAME = 'apt';
export const MIGRATION_MARKER_FILENAME = '.migrated-from-project-threads.json';
export const MIGRATION_LOCK_FILENAME = '.apt-state-migration.lock';
export const MIGRATION_STAGING_PREFIX = '.apt-migration-staging-';

const DEFAULT_LOCK_WAIT_MS = 15_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_DEAD_PID_GRACE_MS = 2_000;
const ORPHAN_STAGING_MAX_AGE_MS = 5 * 60_000;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const TRANSIENT_ROOT_NAMES = new Set([
  'locks',
  'ls-endpoint.json',
  'registry.json.lock',
]);

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const migratedAppDataDirs = new Set();
const lastMigrationErrors = new Map();

/**
 * Resolve Antigravity AppData directory without importing ls-client.mjs.
 */
export function resolveAppDataDir(env = process.env, homeDir = homedir()) {
  const appDataEnv = String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (appDataEnv) return resolve(appDataEnv);
  const geminiDir = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (geminiDir) return resolve(join(geminiDir, 'antigravity'));
  return resolve(join(homeDir, '.gemini', 'antigravity'));
}

function normalizeCacheKey(appDataDir) {
  const resolved = resolve(appDataDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Return standard state/migration paths for an appDataDir.
 */
export function getMigrationPaths(appDataDir = resolveAppDataDir()) {
  const resolvedAppDataDir = resolve(appDataDir);
  const legacyDir = join(resolvedAppDataDir, LEGACY_STATE_DIR_NAME);
  const targetDir = join(resolvedAppDataDir, APT_STATE_DIR_NAME);
  return {
    appDataDir: resolvedAppDataDir,
    legacyDir,
    targetDir,
    markerPath: join(targetDir, MIGRATION_MARKER_FILENAME),
    lockPath: join(resolvedAppDataDir, MIGRATION_LOCK_FILENAME),
  };
}

/**
 * Reset in-process migration memoization and recorded errors (used by tests).
 */
export function resetStateMigrationCache() {
  migratedAppDataDirs.clear();
  lastMigrationErrors.clear();
}

/**
 * Return the most recent recorded migration error for diagnostics.
 */
export function getLastMigrationError(appDataDir) {
  if (appDataDir) {
    return lastMigrationErrors.get(normalizeCacheKey(appDataDir)) || null;
  }
  return lastMigrationErrors.get('__latest__') || null;
}

function recordMigrationError(appDataDir, message) {
  const entry = {
    message: String(message || 'Unknown migration error'),
    occurredAt: new Date().toISOString(),
    appDataDir: resolve(appDataDir),
  };
  lastMigrationErrors.set(normalizeCacheKey(appDataDir), entry);
  lastMigrationErrors.set('__latest__', entry);
}

function sleepSync(ms) {
  const dur = Math.max(1, Math.min(5_000, Math.floor(Number(ms) || 1)));
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, dur);
  } catch {
    const deadline = Date.now() + dur;
    while (Date.now() < deadline) {
      // Fallback busy wait only when Atomics.wait is unavailable on a thread
    }
  }
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireMigrationLock(lockPath, opts = {}) {
  const waitBudgetMs = Math.max(200, Number(opts.waitBudgetMs || DEFAULT_LOCK_WAIT_MS));
  const staleLockMs = Math.max(100, Number(opts.staleLockMs || DEFAULT_STALE_LOCK_MS));
  const deadPidGraceMs = Math.max(50, Number(opts.deadPidGraceMs || DEFAULT_DEAD_PID_GRACE_MS));
  const startedWaitAt = Date.now();
  let attempt = 0;

  while (true) {
    const token = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }),
          'utf8',
        );
      } finally {
        closeSync(fd);
      }
      return { acquired: true, token };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }

    let reclaimed = false;
    try {
      const st = statSync(lockPath);
      let meta = null;
      try {
        meta = JSON.parse(readFileSync(lockPath, 'utf8'));
      } catch {
        meta = null;
      }
      const lockStartedAt = Number(meta?.startedAt);
      const ageMs = Date.now() - (Number.isFinite(lockStartedAt) && lockStartedAt > 0 ? lockStartedAt : st.mtimeMs);
      const ownerPid = Number(meta?.pid);
      const ownerDead =
        Number.isInteger(ownerPid) &&
        ownerPid > 0 &&
        ownerPid !== process.pid &&
        !isPidAlive(ownerPid);
      if (ageMs >= staleLockMs || (ageMs >= deadPidGraceMs && ownerDead)) {
        const reclaimTmpPath = `${lockPath}.reclaim-${process.pid}-${randomBytes(4).toString('hex')}`;
        try {
          renameSync(lockPath, reclaimTmpPath);
          reclaimed = true;
          try {
            unlinkSync(reclaimTmpPath);
          } catch {
            // Best-effort cleanup of reclaimed lock file
          }
        } catch (renameErr) {
          if (renameErr?.code === 'ENOENT') reclaimed = true;
        }
      }
    } catch (statErr) {
      if (statErr?.code === 'ENOENT') reclaimed = true;
    }

    if (reclaimed) continue;

    const elapsedMs = Date.now() - startedWaitAt;
    if (elapsedMs >= waitBudgetMs) {
      return { acquired: false, token: '' };
    }
    const baseDelay = Math.min(80, 15 + attempt * 15);
    const jitter = Math.floor(Math.random() * 15);
    sleepSync(Math.min(baseDelay + jitter, Math.max(1, waitBudgetMs - elapsedMs)));
    attempt += 1;
  }
}

function releaseMigrationLock(lockPath, token) {
  if (!token) return;
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.token === token) {
      unlinkSync(lockPath);
    }
  } catch {
    // Lock already gone or replaced by another process
  }
}

function cleanupOrphanStagingDirs(appDataDir) {
  let entries = [];
  try {
    entries = readdirSync(appDataDir, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - ORPHAN_STAGING_MAX_AGE_MS;
  for (const entry of entries) {
    const isOrphanStaging = entry.name.startsWith(MIGRATION_STAGING_PREFIX);
    const isOrphanReclaim = entry.name.startsWith(`${MIGRATION_LOCK_FILENAME}.reclaim-`);
    if (!isOrphanStaging && !isOrphanReclaim) continue;
    const fullPath = join(appDataDir, entry.name);
    try {
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) continue;
      if (lst.mtimeMs <= cutoff) {
        rmSync(fullPath, { recursive: true, force: true });
      }
    } catch {
      // Ignore transient races while scanning parent dir
    }
  }
}

function isTransientRootName(name) {
  if (TRANSIENT_ROOT_NAMES.has(name)) return true;
  if (name.endsWith('.lock') || name.endsWith('.tmp')) return true;
  if (name.startsWith('.pt-mem-') || name.startsWith('.migrated')) return true;
  return false;
}

function isAllowedEmptyShellFile(name) {
  return name === 'ls-endpoint.json' || name.endsWith('.lock') || name.endsWith('.tmp');
}

function isEmptyShellDir(targetDir) {
  let entries = [];
  try {
    entries = readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const fullPath = join(targetDir, entry.name);
    let lst;
    try {
      lst = lstatSync(fullPath);
    } catch {
      return false;
    }
    if (lst.isSymbolicLink()) return false;
    if (lst.isDirectory()) {
      if (entry.name !== 'locks') return false;
      let lockChildren = [];
      try {
        lockChildren = readdirSync(fullPath, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const child of lockChildren) {
        try {
          const childStat = lstatSync(join(fullPath, child.name));
          if (childStat.isSymbolicLink() || childStat.isDirectory()) return false;
          if (!child.name.endsWith('.lock') && !child.name.endsWith('.tmp')) return false;
        } catch {
          return false;
        }
      }
      continue;
    }
    if (!lst.isFile() || !isAllowedEmptyShellFile(entry.name)) {
      return false;
    }
  }
  return true;
}

function inspectTargetState(targetDir, markerPath) {
  if (existsSync(markerPath)) {
    return { status: 'migrated' };
  }
  if (!existsSync(targetDir)) {
    return { status: 'missing' };
  }
  let lst;
  try {
    lst = lstatSync(targetDir);
  } catch {
    return { status: 'missing' };
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return { status: 'populated' };
  }
  return isEmptyShellDir(targetDir) ? { status: 'empty_shell' } : { status: 'populated' };
}

function pathsEqualForPlatform(a, b) {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Rewrite a file path anchored under legacyDir so it points under targetDir.
 * Validates rawPath is absolute and matches segment-by-segment to prevent
 * sibling prefix bugs (project-threads-extra) or Unicode toLowerCase() length shifts.
 */
export function remapLegacyPathPrefix(rawPath, legacyDir, targetDir) {
  const raw = String(rawPath || '').trim();
  if (!raw) return null;
  if (!isAbsolute(raw) && !win32.isAbsolute(raw)) return null;

  const legacyStr = String(legacyDir || '').trim();
  const rawIsWin = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
  const legacyIsWin = /^[A-Za-z]:[\\/]/.test(legacyStr) || legacyStr.startsWith('\\\\');
  if (process.platform !== 'win32' && rawIsWin !== legacyIsWin) return null;

  const useWinMode = process.platform === 'win32' || (rawIsWin && legacyIsWin);
  const resolvedPath = useWinMode ? win32.resolve(raw) : resolve(raw);
  const resolvedLegacy = useWinMode ? win32.resolve(legacyStr) : resolve(legacyStr);

  const pathIsUnc = resolvedPath.startsWith('\\\\');
  const legacyIsUnc = resolvedLegacy.startsWith('\\\\');
  if (pathIsUnc !== legacyIsUnc) return null;

  const pathParts = resolvedPath.split(/[\\/]+/).filter(Boolean);
  const legacyParts = resolvedLegacy.split(/[\\/]+/).filter(Boolean);
  if (legacyParts.length === 0 || pathParts.length < legacyParts.length) return null;

  for (let i = 0; i < legacyParts.length; i += 1) {
    const a = useWinMode ? pathParts[i].toLowerCase() : pathParts[i];
    const b = useWinMode ? legacyParts[i].toLowerCase() : legacyParts[i];
    if (a !== b) return null;
  }

  const suffixParts = pathParts.slice(legacyParts.length);
  const relPosix = suffixParts.join('/');
  const joinFn = useWinMode && process.platform !== 'win32' ? win32.join : join;
  const resolveFn = useWinMode && process.platform !== 'win32' ? win32.resolve : resolve;
  return {
    remapped: suffixParts.length > 0 ? joinFn(targetDir, ...suffixParts) : resolveFn(targetDir),
    relPosix,
  };
}

/**
 * Inspect whether a relative path inside legacyDir will be copied to stagingDir
 * using the exact same root-transient and segment-by-segment lstatSync rules as copyTreeReadOnly.
 * Returns 'expected' | 'skipped' | 'missing'.
 */
function inspectLegacyRelPath(legacyDir, relPosix) {
  const parts = String(relPosix || '')
    .split('/')
    .filter(Boolean);
  if (parts.length === 0) return 'missing';
  if (isTransientRootName(parts[0])) return 'skipped';

  let cur = resolve(legacyDir);
  let lastStat = null;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch {
      return 'missing';
    }
    if (lst.isSymbolicLink()) return 'skipped';
    if (i < parts.length - 1 && !lst.isDirectory()) return 'skipped';
    lastStat = lst;
  }
  return lastStat && (lastStat.isDirectory() || lastStat.isFile()) ? 'expected' : 'skipped';
}

function shouldExpectInStaging(legacyDir, relPosix) {
  return inspectLegacyRelPath(legacyDir, relPosix) === 'expected';
}

/**
 * Remap a legacy project-threads file/dir path into the new apt state directory.
 * When requireExists is true (runtime self-healing), returns the new path only if it exists on disk.
 */
export function remapLegacyStatePath(rawPath, appDataDir = resolveAppDataDir(), { requireExists = true } = {}) {
  const { legacyDir, targetDir } = getMigrationPaths(appDataDir);
  const mapped = remapLegacyPathPrefix(rawPath, legacyDir, targetDir);
  if (!mapped) return null;
  if (requireExists && !existsSync(mapped.remapped)) return null;
  return mapped.remapped;
}

function countDecisionsInRegistry(parsed) {
  let count = 0;
  if (parsed?.decisions && typeof parsed.decisions === 'object') {
    count += Object.keys(parsed.decisions).length;
  }
  if (parsed?.threads && typeof parsed.threads === 'object') {
    for (const thread of Object.values(parsed.threads)) {
      if (thread?.pendingDecisions && typeof thread.pendingDecisions === 'object') {
        count += Object.keys(thread.pendingDecisions).length;
      }
    }
  }
  return count;
}

function rewriteRegistryPayload(rawText, legacyDir, targetDir) {
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('registry.json root must be a JSON object');
  }

  const coordinators = parsed.coordinators && typeof parsed.coordinators === 'object' ? parsed.coordinators : {};
  const threads = parsed.threads && typeof parsed.threads === 'object' ? parsed.threads : {};
  const legacyCoordinatorIds = [];
  const seenCoordIds = new Set();
  const rewrittenTargets = [];
  let rewrittenCount = 0;

  const maybeRewritePathField = (holder, fieldName) => {
    if (!holder || !holder[fieldName]) return;
    const origPath = String(holder[fieldName]);
    const mapped = remapLegacyPathPrefix(origPath, legacyDir, targetDir);
    if (!mapped || pathsEqualForPlatform(origPath, mapped.remapped)) return;

    const legStatus = inspectLegacyRelPath(legacyDir, mapped.relPosix);
    if (legStatus === 'skipped') {
      // Skipped symlink/junction/transient target is never copied into staging; keep origPath untouched.
      return;
    }

    holder[fieldName] = mapped.remapped;
    rewrittenCount += 1;
    rewrittenTargets.push({
      remapped: mapped.remapped,
      relPosix: mapped.relPosix,
      expectInStaging: shouldExpectInStaging(legacyDir, mapped.relPosix),
    });
  };

  for (const coord of Object.values(coordinators)) {
    if (!coord || typeof coord !== 'object') continue;
    const cid = String(coord.conversationId || '').trim();
    if (cid && !seenCoordIds.has(cid)) {
      seenCoordIds.add(cid);
      legacyCoordinatorIds.push(cid);
    }
    maybeRewritePathField(coord, 'memoryPath');
  }

  for (const thread of Object.values(threads)) {
    if (!thread || typeof thread !== 'object') continue;
    if (thread.codex && typeof thread.codex === 'object') {
      maybeRewritePathField(thread.codex, 'runDir');
      maybeRewritePathField(thread.codex, 'eventsFile');
    }
  }

  return {
    serialized: JSON.stringify(parsed, null, 2) + '\n',
    metrics: {
      coordinators: Object.keys(coordinators).length,
      threads: Object.keys(threads).length,
      decisions: countDecisionsInRegistry(parsed),
    },
    rewrittenCount,
    rewrittenTargets,
    legacyCoordinatorIds,
  };
}

function copyTreeReadOnly(srcDir, dstDir, legacyDir, targetDir, relBase, ctx, isRoot) {
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (isRoot && isTransientRootName(entry.name)) {
      continue;
    }
    const relPosix = relBase ? posix.join(relBase, entry.name) : entry.name;
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    const lst = lstatSync(srcPath);

    if (lst.isSymbolicLink()) {
      ctx.skippedSymlinks.push(relPosix);
      continue;
    }
    if (lst.isDirectory()) {
      mkdirSync(dstPath, { recursive: true });
      copyTreeReadOnly(srcPath, dstPath, legacyDir, targetDir, relPosix, ctx, false);
      continue;
    }
    if (!lst.isFile()) {
      continue;
    }

    if (isRoot && entry.name === 'registry.json') {
      const rawText = readFileSync(srcPath, 'utf8');
      const rewritten = rewriteRegistryPayload(rawText, legacyDir, targetDir);
      writeFileSync(dstPath, rewritten.serialized, 'utf8');
      ctx.hasRegistry = true;
      ctx.registryMetrics = rewritten.metrics;
      ctx.rewrittenCount = rewritten.rewrittenCount;
      ctx.rewrittenTargets = rewritten.rewrittenTargets;
      ctx.legacyCoordinatorIds = rewritten.legacyCoordinatorIds;
      ctx.totalFiles += 1;
      ctx.totalBytes += Buffer.byteLength(rewritten.serialized, 'utf8');
      continue;
    }

    copyFileSync(srcPath, dstPath);
    if (isRoot && entry.name === 'settings.json') {
      ctx.hasSettings = true;
    }
    ctx.copiedFiles.push({ relPosix, size: lst.size });
    ctx.totalFiles += 1;
    ctx.totalBytes += lst.size;
  }
}

function countStagedFiles(dir) {
  let count = 0;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const lst = lstatSync(fullPath);
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      count += countStagedFiles(fullPath);
    } else if (lst.isFile()) {
      count += 1;
    }
  }
  return count;
}

function verifyStagedSnapshot(stagingDir, targetDir, ctx) {
  for (const item of ctx.copiedFiles) {
    const parts = item.relPosix.split('/');
    const stagedFile = join(stagingDir, ...parts);
    const st = statSync(stagedFile);
    if (st.size !== item.size) {
      throw new Error(`Size mismatch for migrated file ${item.relPosix}: expected ${item.size}, got ${st.size}`);
    }
  }

  const expectedFileCount = ctx.copiedFiles.length + (ctx.hasRegistry ? 1 : 0);
  const actualFileCount = countStagedFiles(stagingDir);
  if (actualFileCount !== expectedFileCount) {
    throw new Error(`Migrated file count mismatch: expected ${expectedFileCount}, got ${actualFileCount}`);
  }

  if (ctx.hasSettings) {
    JSON.parse(readFileSync(join(stagingDir, 'settings.json'), 'utf8'));
  }

  if (ctx.hasRegistry) {
    const stagedRegistry = JSON.parse(readFileSync(join(stagingDir, 'registry.json'), 'utf8'));
    const coordCount = Object.keys(stagedRegistry?.coordinators || {}).length;
    const threadCount = Object.keys(stagedRegistry?.threads || {}).length;
    const decisionCount = countDecisionsInRegistry(stagedRegistry);
    if (
      coordCount !== ctx.registryMetrics.coordinators ||
      threadCount !== ctx.registryMetrics.threads ||
      decisionCount !== ctx.registryMetrics.decisions
    ) {
      throw new Error('Migrated registry entity count mismatch after rewrite');
    }

    for (const rw of ctx.rewrittenTargets) {
      if (!remapLegacyPathPrefix(rw.remapped, targetDir, targetDir)) {
        throw new Error(`Rewritten path escaped target directory: ${rw.remapped}`);
      }
      if (rw.expectInStaging) {
        const parts = rw.relPosix.split('/').filter(Boolean);
        const stagedTarget = parts.length > 0 ? join(stagingDir, ...parts) : stagingDir;
        if (!existsSync(stagedTarget)) {
          throw new Error(`Rewritten registry target missing in staging: ${rw.relPosix}`);
        }
      }
    }
  }
}

function cleanupStagingDir(stagingDir) {
  if (!stagingDir || !existsSync(stagingDir)) return;
  try {
    rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of abandoned staging directory
  }
}

function renameStagingIntoTarget(stagingDir, targetDir) {
  const retryDelaysMs = [50, 150, 300];
  let lastErr = null;
  for (let i = 0; i <= retryDelaysMs.length; i += 1) {
    try {
      renameSync(stagingDir, targetDir);
      return;
    } catch (err) {
      lastErr = err;
      const retryable = err?.code === 'EPERM' || err?.code === 'EBUSY';
      if (!retryable || i >= retryDelaysMs.length) {
        throw err;
      }
      sleepSync(retryDelaysMs[i]);
    }
  }
  throw lastErr;
}

function removeEmptyShellWithRetry(targetDir, markerPath) {
  const retryDelaysMs = [40, 120];
  for (let i = 0; i <= retryDelaysMs.length; i += 1) {
    const latestState = inspectTargetState(targetDir, markerPath);
    if (latestState.status !== 'empty_shell') {
      return { removed: latestState.status === 'missing', status: latestState.status };
    }
    try {
      rmSync(targetDir, { recursive: true, force: true });
      return { removed: true, status: 'missing' };
    } catch (err) {
      const retryable = err?.code === 'EPERM' || err?.code === 'EBUSY';
      if (!retryable || i >= retryDelaysMs.length) throw err;
      sleepSync(retryDelaysMs[i]);
    }
  }
  return { removed: false, status: inspectTargetState(targetDir, markerPath).status };
}

/**
 * Synchronously ensure legacy <appDataDir>/project-threads state has been migrated into <appDataDir>/apt.
 * Safe for concurrent first-run invocations across MCP, Sidecar, and Hook processes.
 */
export function ensureStateDirMigrated(appDataDir = resolveAppDataDir(), opts = {}) {
  const resolvedAppDataDir = resolve(appDataDir);
  const paths = getMigrationPaths(resolvedAppDataDir);
  const { legacyDir, targetDir, markerPath, lockPath } = paths;

  const autoDisabled =
    Boolean(opts.disableAutoMigration) ||
    String(process.env.APT_DISABLE_AUTO_MIGRATION || '').trim() === '1';
  if (autoDisabled) {
    return { status: 'disabled', migrated: false, ...paths };
  }

  const cacheKey = normalizeCacheKey(resolvedAppDataDir);
  if (migratedAppDataDirs.has(cacheKey) && existsSync(targetDir)) {
    return { status: 'cached', migrated: false, ...paths };
  }

  if (existsSync(markerPath)) {
    migratedAppDataDirs.add(cacheKey);
    lastMigrationErrors.delete(cacheKey);
    return { status: 'already_migrated', migrated: false, ...paths };
  }

  if (!existsSync(legacyDir)) {
    mkdirSync(targetDir, { recursive: true });
    migratedAppDataDirs.add(cacheKey);
    lastMigrationErrors.delete(cacheKey);
    return { status: 'fresh_install', migrated: false, ...paths };
  }

  mkdirSync(resolvedAppDataDir, { recursive: true });

  const lock = acquireMigrationLock(lockPath, opts);
  if (!lock.acquired) {
    if (existsSync(markerPath)) {
      migratedAppDataDirs.add(cacheKey);
      lastMigrationErrors.delete(cacheKey);
      return { status: 'already_migrated', migrated: false, ...paths };
    }
    const errMsg = 'Timed out waiting for APT state migration lock';
    recordMigrationError(resolvedAppDataDir, errMsg);
    process.stderr.write(`[apt migration] ${errMsg}\n`);
    if (!existsSync(targetDir)) {
      mkdirSync(targetDir, { recursive: true });
    }
    return { status: 'lock_timeout', migrated: false, error: errMsg, ...paths };
  }

  let stagingDir = '';
  try {
    cleanupOrphanStagingDirs(resolvedAppDataDir);

    // Double-check after acquiring lock
    if (existsSync(markerPath)) {
      migratedAppDataDirs.add(cacheKey);
      lastMigrationErrors.delete(cacheKey);
      return { status: 'already_migrated', migrated: false, ...paths };
    }

    if (!existsSync(legacyDir)) {
      mkdirSync(targetDir, { recursive: true });
      migratedAppDataDirs.add(cacheKey);
      lastMigrationErrors.delete(cacheKey);
      return { status: 'fresh_install', migrated: false, ...paths };
    }

    const legacyStat = lstatSync(legacyDir);
    if (legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) {
      mkdirSync(targetDir, { recursive: true });
      migratedAppDataDirs.add(cacheKey);
      return { status: 'skipped_legacy_invalid', migrated: false, ...paths };
    }

    const targetState = inspectTargetState(targetDir, markerPath);
    if (targetState.status === 'migrated') {
      migratedAppDataDirs.add(cacheKey);
      lastMigrationErrors.delete(cacheKey);
      return { status: 'already_migrated', migrated: false, ...paths };
    }
    if (targetState.status === 'populated') {
      migratedAppDataDirs.add(cacheKey);
      return { status: 'skipped_target_populated', migrated: false, ...paths };
    }

    stagingDir = join(
      resolvedAppDataDir,
      `${MIGRATION_STAGING_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}`,
    );
    mkdirSync(stagingDir, { recursive: true });

    const ctx = {
      copiedFiles: [],
      skippedSymlinks: [],
      totalFiles: 0,
      totalBytes: 0,
      hasRegistry: false,
      hasSettings: false,
      registryMetrics: { coordinators: 0, threads: 0, decisions: 0 },
      rewrittenCount: 0,
      rewrittenTargets: [],
      legacyCoordinatorIds: [],
    };

    copyTreeReadOnly(legacyDir, stagingDir, legacyDir, targetDir, '', ctx, true);
    verifyStagedSnapshot(stagingDir, targetDir, ctx);

    const marker = {
      schemaVersion: 1,
      migratedAt: new Date().toISOString(),
      fromDir: legacyDir,
      toDir: targetDir,
      fileCount: ctx.totalFiles,
      totalBytes: ctx.totalBytes,
      rewrittenRegistryPaths: ctx.rewrittenCount,
      skippedSymlinks: ctx.skippedSymlinks,
      legacyCoordinatorIds: ctx.legacyCoordinatorIds,
      dismissedScopes: {},
      dismissedAllAt: '',
    };
    writeFileSync(
      join(stagingDir, MIGRATION_MARKER_FILENAME),
      JSON.stringify(marker, null, 2) + '\n',
      'utf8',
    );

    if (typeof opts.onBeforeSwap === 'function') {
      opts.onBeforeSwap({ targetDir, stagingDir, legacyDir, markerPath });
    }

    const handleTargetConflictBeforeSwap = (state) => {
      if (state.status === 'migrated') {
        cleanupStagingDir(stagingDir);
        stagingDir = '';
        migratedAppDataDirs.add(cacheKey);
        lastMigrationErrors.delete(cacheKey);
        return { status: 'already_migrated', migrated: false, ...paths };
      }
      if (state.status === 'populated') {
        cleanupStagingDir(stagingDir);
        stagingDir = '';
        migratedAppDataDirs.add(cacheKey);
        return { status: 'skipped_target_populated', migrated: false, ...paths };
      }
      return null;
    };

    const preSwapState = inspectTargetState(targetDir, markerPath);
    const conflictBeforeShell = handleTargetConflictBeforeSwap(preSwapState);
    if (conflictBeforeShell) return conflictBeforeShell;

    if (preSwapState.status === 'empty_shell') {
      const shellOutcome = removeEmptyShellWithRetry(targetDir, markerPath);
      const conflictDuringShell = handleTargetConflictBeforeSwap(shellOutcome);
      if (conflictDuringShell) return conflictDuringShell;
    }

    const finalStateBeforeRename = inspectTargetState(targetDir, markerPath);
    const conflictBeforeRename = handleTargetConflictBeforeSwap(finalStateBeforeRename);
    if (conflictBeforeRename) return conflictBeforeRename;

    renameStagingIntoTarget(stagingDir, targetDir);
    stagingDir = '';

    migratedAppDataDirs.add(cacheKey);
    lastMigrationErrors.delete(cacheKey);
    return {
      status: 'migrated',
      migrated: true,
      marker,
      ...paths,
    };
  } catch (err) {
    cleanupStagingDir(stagingDir);
    const errMsg = err?.message || String(err);
    recordMigrationError(resolvedAppDataDir, errMsg);
    process.stderr.write(`[apt migration] Atomic state migration failed: ${errMsg}\n`);
    if (!existsSync(targetDir)) {
      mkdirSync(targetDir, { recursive: true });
    }
    return { status: 'failed', migrated: false, error: errMsg, ...paths };
  } finally {
    releaseMigrationLock(lockPath, lock.token);
  }
}

function isUnsafeObjectKey(key) {
  return UNSAFE_OBJECT_KEYS.has(String(key || ''));
}

function normalizeNoticeScopeKey(rawKey) {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed || trimmed === '*' || isUnsafeObjectKey(trimmed)) return '';
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    const resolvedWin = win32.resolve(trimmed).replace(/\\+$/, '');
    const withDriveRoot = /^[A-Za-z]:$/.test(resolvedWin) ? `${resolvedWin}\\` : resolvedWin;
    return withDriveRoot.toLowerCase();
  }
  if (trimmed.startsWith('/')) {
    return process.platform === 'win32'
      ? win32.resolve(trimmed).toLowerCase()
      : posix.resolve(trimmed);
  }
  return trimmed;
}

function findDismissedScopeEntry(dismissedScopes, scopeKey) {
  if (!dismissedScopes || typeof dismissedScopes !== 'object' || Array.isArray(dismissedScopes)) {
    return '';
  }
  const raw = String(scopeKey || '').trim();
  if (!raw || isUnsafeObjectKey(raw)) return '';
  const norm = normalizeNoticeScopeKey(raw);
  if (!norm) return '';

  if (!isUnsafeObjectKey(norm) && Object.hasOwn(dismissedScopes, norm)) {
    return String(dismissedScopes[norm] || '').trim();
  }
  if (!isUnsafeObjectKey(raw) && Object.hasOwn(dismissedScopes, raw)) {
    return String(dismissedScopes[raw] || '').trim();
  }
  for (const key of Object.keys(dismissedScopes)) {
    if (isUnsafeObjectKey(key)) continue;
    if (normalizeNoticeScopeKey(key) === norm) {
      return String(dismissedScopes[key] || '').trim();
    }
  }
  return '';
}

/**
 * Safely read .migrated-from-project-threads.json from <appDataDir>/apt.
 */
export function readMigrationMarker(appDataDir = resolveAppDataDir()) {
  const { markerPath } = getMigrationPaths(appDataDir);
  try {
    if (!existsSync(markerPath)) return null;
    const lst = lstatSync(markerPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Compute whether the Sidecar UI should display the legacy coordinator transition notice.
 */
export function getMigrationNoticeState({
  appDataDir = resolveAppDataDir(),
  scopeKey = '',
  coordinatorId = '',
} = {}) {
  const marker = readMigrationMarker(appDataDir);
  const rawScope = String(scopeKey || '').trim();
  const safeScope = isUnsafeObjectKey(rawScope) ? '' : rawScope;
  if (!marker) {
    return {
      visible: false,
      dismissed: false,
      reason: 'no_marker',
      activeCoordinatorIsLegacy: false,
      coordinatorId: String(coordinatorId || ''),
      scopeKey: safeScope,
      legacyCoordinatorIds: [],
      migratedAt: '',
      fromDir: '',
      toDir: '',
    };
  }

  const coordId = String(coordinatorId || '').trim();
  const legacyCoordinatorIds = Array.isArray(marker.legacyCoordinatorIds)
    ? marker.legacyCoordinatorIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const dismissedScopes =
    marker.dismissedScopes && typeof marker.dismissedScopes === 'object' && !Array.isArray(marker.dismissedScopes)
      ? marker.dismissedScopes
      : {};
  const dismissedAllAt = String(marker.dismissedAllAt || '').trim();
  const scopeDismissedAt = findDismissedScopeEntry(dismissedScopes, safeScope);
  const isScopeDismissed = Boolean(scopeDismissedAt);
  const dismissed = Boolean(dismissedAllAt || isScopeDismissed);
  const activeCoordinatorIsLegacy = Boolean(coordId && legacyCoordinatorIds.includes(coordId));
  const visible = activeCoordinatorIsLegacy && !dismissed;

  return {
    visible,
    dismissed,
    reason: visible
      ? 'legacy_coordinator_active'
      : dismissed
        ? 'dismissed'
        : coordId
          ? 'coordinator_rebound'
          : 'no_coordinator',
    activeCoordinatorIsLegacy,
    coordinatorId: coordId,
    scopeKey: safeScope,
    legacyCoordinatorIds,
    dismissedAt: dismissedAllAt || scopeDismissedAt,
    migratedAt: String(marker.migratedAt || ''),
    fromDir: String(marker.fromDir || ''),
    toDir: String(marker.toDir || ''),
  };
}

/**
 * Permanently dismiss the coordinator migration transition notice for a scope (or globally).
 */
export function dismissMigrationNotice({
  appDataDir = resolveAppDataDir(),
  scopeKey = '',
  coordinatorId = '',
  dismissAll = false,
} = {}) {
  const resolvedAppDataDir = resolve(appDataDir);
  const rawScope = String(scopeKey || '').trim();
  if (!dismissAll && isUnsafeObjectKey(rawScope)) {
    return {
      ok: false,
      dismissed: false,
      errorCode: 'invalid_scope',
      error: 'Invalid scopeKey.',
      migrationNotice: getMigrationNoticeState({ appDataDir: resolvedAppDataDir, scopeKey: '', coordinatorId }),
    };
  }
  const scope = normalizeNoticeScopeKey(rawScope);
  if (!dismissAll && !scope) {
    return {
      ok: false,
      dismissed: false,
      errorCode: 'missing_scope',
      error: 'Project scopeKey is required unless dismissAll is true.',
      migrationNotice: getMigrationNoticeState({ appDataDir: resolvedAppDataDir, scopeKey: '', coordinatorId }),
    };
  }

  const { targetDir, markerPath, lockPath } = getMigrationPaths(resolvedAppDataDir);
  if (!existsSync(markerPath)) {
    return {
      ok: true,
      dismissed: false,
      migrationNotice: getMigrationNoticeState({ appDataDir: resolvedAppDataDir, scopeKey, coordinatorId }),
    };
  }

  mkdirSync(resolvedAppDataDir, { recursive: true });
  const lock = acquireMigrationLock(lockPath);
  if (!lock.acquired) {
    return {
      ok: false,
      error: 'Timed out acquiring migration marker lock',
      migrationNotice: getMigrationNoticeState({ appDataDir: resolvedAppDataDir, scopeKey, coordinatorId }),
    };
  }

  try {
    const marker = readMigrationMarker(resolvedAppDataDir);
    if (!marker) {
      return {
        ok: true,
        dismissed: false,
        migrationNotice: getMigrationNoticeState({ appDataDir: resolvedAppDataDir, scopeKey, coordinatorId }),
      };
    }

    const now = new Date().toISOString();
    const cleanScopes = Object.create(null);
    if (marker.dismissedScopes && typeof marker.dismissedScopes === 'object' && !Array.isArray(marker.dismissedScopes)) {
      for (const key of Object.keys(marker.dismissedScopes)) {
        if (isUnsafeObjectKey(key)) continue;
        cleanScopes[key] = marker.dismissedScopes[key];
      }
    }
    if (dismissAll) {
      marker.dismissedAllAt = now;
    } else {
      cleanScopes[scope] = now;
    }
    marker.dismissedScopes = { ...cleanScopes };

    const tmpPath = join(
      targetDir,
      `${MIGRATION_MARKER_FILENAME}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
    );
    writeFileSync(tmpPath, JSON.stringify(marker, null, 2) + '\n', 'utf8');
    renameStagingIntoTarget(tmpPath, markerPath);

    return {
      ok: true,
      dismissed: true,
      migrationNotice: getMigrationNoticeState({ appDataDir: resolvedAppDataDir, scopeKey, coordinatorId }),
    };
  } finally {
    releaseMigrationLock(lockPath, lock.token);
  }
}
