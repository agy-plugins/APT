import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  assertNodeSqliteRuntime,
  CURRENT_SCHEMA_VERSION,
  DB_FILENAME,
  openRawDatabase,
  readExternalArchivesFromDb,
  readRegistrySnapshotFromDb,
  runInWriteTransaction,
  validateSqliteStatePaths,
  writeExternalArchivesToDb,
  writeRegistrySnapshotToDb,
} from './db.mjs';
import { CODEX_SESSION_ID_RE } from './engines/codex-client.mjs';
import {
  isPathEqualOrDescendantCrossPlatform,
  normalizePathForProjectMatch,
} from './engines/codex-external-sessions.mjs';
import {
  assertNotForbiddenHostStateDir,
  getAppDataDir,
  getStateDir,
} from './ls-client.mjs';
import { remapLegacyStatePath } from './migration.mjs';
import {
  normalizeScopeKeyForMatch,
  normalizeTaskRecord,
  normalizeTaskSeqsMap,
} from './tasks.mjs';

export const SQLITE_MIGRATION_LOCK_FILENAME = '.apt-sqlite-migration.lock';
export const SQLITE_MIGRATION_MARKER_FILENAME = '.sqlite-migrated.json';
export const SQLITE_STAGING_PREFIX = 'apt.db.staging.';
export const SQLITE_ALT_STAGING_PREFIX = 'apt.db.migrating-';
export const LEGACY_PRE_SQLITE_BAK_SUFFIX = '.pre-sqlite.bak';

const DEFAULT_LOCK_WAIT_MS = 15_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_DEAD_PID_GRACE_MS = 2_000;
const WATCHDOG_CLEARED_PRUNE_MS = 24 * 60 * 60 * 1000;
const LEGACY_TASK_LINK_PRUNE_MS = 7 * 24 * 60 * 60 * 1000;
const DECISION_CLAIM_STALE_MS = 60_000;
const POLLUTED_PLUGIN_RE = /\.gemini[\\/]+config[\\/]+plugins[\\/]+(?:project-threads|apt)/i;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;

const SLEEP_BUFFER =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

const verifiedStateDirKeys = new Set();
const lastSqliteMigrationErrors = new Map();

function normalizeCacheKey(targetPath) {
  const resolved = resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sleepSync(ms) {
  const dur = Math.max(1, Math.min(2000, Math.floor(Number(ms) || 1)));
  if (SLEEP_BUFFER) {
    try {
      Atomics.wait(SLEEP_BUFFER, 0, 0, dur);
      return;
    } catch {
      // Fallback busy wait if Atomics.wait is disallowed
    }
  }
  const end = Date.now() + dur;
  while (Date.now() < end) {
    // Bounded busy-wait fallback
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

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function tryRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function recordSqliteMigrationError(stateDir, message) {
  const entry = {
    message: String(message || 'Unknown SQLite migration error'),
    occurredAt: new Date().toISOString(),
    stateDir: resolve(stateDir),
  };
  lastSqliteMigrationErrors.set(normalizeCacheKey(stateDir), entry);
  lastSqliteMigrationErrors.set('__latest__', entry);
}

/**
 * Returns the most recent SQLite migration diagnostic error for `stateDir` (or overall).
 */
export function getLastSqliteMigrationError(stateDir = '') {
  if (stateDir) {
    return lastSqliteMigrationErrors.get(normalizeCacheKey(stateDir)) || null;
  }
  return lastSqliteMigrationErrors.get('__latest__') || null;
}

/**
 * Clears in-process SQLite migration verification cache (used by tests).
 */
export function resetSqliteMigrationCache() {
  verifiedStateDirKeys.clear();
  lastSqliteMigrationErrors.clear();
}

function acquireMigrationLock(lockPath, opts = {}) {
  const waitBudgetMs = Math.max(200, Number(opts.waitBudgetMs || DEFAULT_LOCK_WAIT_MS));
  const staleLockMs = Math.max(100, Number(opts.staleLockMs || DEFAULT_STALE_LOCK_MS));
  const deadPidGraceMs = Math.max(50, Number(opts.deadPidGraceMs || DEFAULT_DEAD_PID_GRACE_MS));
  const startedWaitAt = Date.now();
  let attempt = 0;

  while (true) {
    const existingLst = safeLstat(lockPath);
    if (existingLst && (existingLst.isSymbolicLink() || !existingLst.isFile())) {
      throw new Error('Unsafe SQLite migration lock file: symbolic link or non-file detected.');
    }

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
      const ageMs =
        Date.now() -
        (Number.isFinite(lockStartedAt) && lockStartedAt > 0 ? lockStartedAt : st.mtimeMs);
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
    const lst = safeLstat(lockPath);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) return;
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (parsed?.token === token) {
      unlinkSync(lockPath);
    }
  } catch {
    // Lock already removed or replaced
  }
}

function isStagingOrReclaimArtifact(name) {
  return (
    name.startsWith(SQLITE_STAGING_PREFIX) ||
    name.startsWith(SQLITE_ALT_STAGING_PREFIX) ||
    name.startsWith(`${SQLITE_MIGRATION_LOCK_FILENAME}.reclaim-`)
  );
}

function removeStagingFiles(baseStagingPath) {
  if (!baseStagingPath) return;
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const p = `${baseStagingPath}${suffix}`;
    const lst = safeLstat(p);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    try {
      unlinkSync(p);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function cleanupOrphanStagingArtifacts(stateDir) {
  let entries = [];
  try {
    entries = readdirSync(stateDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const ent of entries) {
    if (!isStagingOrReclaimArtifact(ent.name)) continue;
    const fullPath = join(stateDir, ent.name);
    const lst = safeLstat(fullPath);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    try {
      unlinkSync(fullPath);
      removed += 1;
    } catch {
      // Ignore transient unlink races
    }
  }
  return removed;
}

function renameWithRetry(srcPath, dstPath) {
  const retryDelaysMs = [20, 60, 140];
  let lastErr = null;
  for (let i = 0; i <= retryDelaysMs.length; i += 1) {
    try {
      renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      lastErr = err;
      const retryable = err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES';
      if (!retryable || i >= retryDelaysMs.length) {
        throw err;
      }
      sleepSync(retryDelaysMs[i]);
    }
  }
  throw lastErr;
}

function resolveUniqueBackupPath(origPath, suffix = LEGACY_PRE_SQLITE_BAK_SUFFIX) {
  const primary = `${origPath}${suffix}`;
  if (!existsSync(primary)) return primary;
  return `${origPath}.${Date.now()}-${randomBytes(2).toString('hex')}${suffix}`;
}

function writeJsonFileAtomic(targetPath, data) {
  const dir = dirname(targetPath);
  const tmp = join(dir, `.sqlite-mig-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    renameWithRetry(tmp, targetPath);
  } finally {
    const lst = safeLstat(tmp);
    if (lst && lst.isFile()) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore tmp cleanup error
      }
    }
  }
}

function validateRegularSourceFile(filePath, realStateDir, label) {
  const lst = safeLstat(filePath);
  if (!lst) return false;
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Unsafe ${label}: symbolic link or non-file detected.`);
  }
  const realFile = tryRealpath(filePath);
  if (
    !realFile ||
    !isPathEqualOrDescendantCrossPlatform(realFile, realStateDir) ||
    !isPathEqualOrDescendantCrossPlatform(dirname(realFile), realStateDir)
  ) {
    throw new Error(`Unsafe ${label}: path escapes APT state directory.`);
  }
  return true;
}

function parsePositiveSeq(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function parseUnifiedLocalThreadSeq(raw) {
  const m = /^thr-(\d+)$/i.exec(String(raw || '').trim());
  if (!m) return 0;
  return parsePositiveSeq(m[1]);
}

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

function resolveAppDataDirForStateDir(realStateDir) {
  if (basename(realStateDir).toLowerCase() === 'apt') {
    return dirname(realStateDir);
  }
  return getAppDataDir();
}

function normalizeRegistryForMigration(rawParsed, realStateDir, nowMs = Date.now()) {
  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    throw new Error('registry.json root must be a JSON object');
  }
  const appDataDir = resolveAppDataDirForStateDir(realStateDir);

  const rawCoordinators =
    rawParsed.coordinators && typeof rawParsed.coordinators === 'object' && !Array.isArray(rawParsed.coordinators)
      ? rawParsed.coordinators
      : {};
  const coordinators = {};
  for (const [ck, rawCoord] of Object.entries(rawCoordinators)) {
    if (UNSAFE_OBJECT_KEYS.has(ck) || !rawCoord || typeof rawCoord !== 'object') continue;
    if (isPollutedCoordinatorEntry(ck, rawCoord)) continue;
    const coord = { ...rawCoord };
    if (coord.memoryPath) {
      const healedMem = remapLegacyStatePath(coord.memoryPath, appDataDir, { requireExists: true });
      if (healedMem && healedMem !== coord.memoryPath) {
        coord.memoryPath = healedMem;
      }
    }
    coordinators[ck] = coord;
  }

  const rawThreads =
    rawParsed.threads && typeof rawParsed.threads === 'object' && !Array.isArray(rawParsed.threads)
      ? rawParsed.threads
      : {};
  const threads = {};
  for (const [tid, rawT] of Object.entries(rawThreads)) {
    if (UNSAFE_OBJECT_KEYS.has(tid) || !rawT || typeof rawT !== 'object') continue;
    const t = { ...rawT };
    if (!t.threadId) t.threadId = tid;
    if (t.codex && typeof t.codex === 'object') {
      t.codex = { ...t.codex };
      for (const field of ['runDir', 'eventsFile']) {
        if (!t.codex[field]) continue;
        const healedCodex = remapLegacyStatePath(t.codex[field], appDataDir, { requireExists: true });
        if (healedCodex && healedCodex !== t.codex[field]) {
          t.codex[field] = healedCodex;
        }
      }
    }
    if (t.claude && typeof t.claude === 'object') {
      t.claude = { ...t.claude };
      for (const field of ['runDir', 'eventsFile']) {
        if (!t.claude[field]) continue;
        const healedClaude = remapLegacyStatePath(t.claude[field], appDataDir, { requireExists: true });
        if (healedClaude && healedClaude !== t.claude[field]) {
          t.claude[field] = healedClaude;
        }
      }
    }
    threads[tid] = t;
  }

  const rawTasks =
    rawParsed.tasks && typeof rawParsed.tasks === 'object' && !Array.isArray(rawParsed.tasks)
      ? rawParsed.tasks
      : {};
  const tasks = {};
  for (const [tk, tv] of Object.entries(rawTasks)) {
    if (UNSAFE_OBJECT_KEYS.has(tk) || !tv || typeof tv !== 'object') continue;
    const normTask = normalizeTaskRecord({ taskKey: tk, ...tv });
    if (normTask) {
      normTask.threadLinks = pruneLegacyTaskThreadLinks(normTask.threadLinks, nowMs);
      normTask.threadIds = rebuildLegacyOrderedThreadIds(normTask.threadLinks, normTask.threadIds);
      tasks[tk] = normTask;
    }
  }

  const decisions = {};
  const rawDecisions =
    rawParsed.decisions && typeof rawParsed.decisions === 'object' && !Array.isArray(rawParsed.decisions)
      ? rawParsed.decisions
      : {};
  for (const [did, dv] of Object.entries(rawDecisions)) {
    if (UNSAFE_OBJECT_KEYS.has(did) || !dv || typeof dv !== 'object') continue;
    decisions[did] = { ...dv, id: dv.id || did };
  }

  const dismissedAutoDecisions = {};
  const rawDismissed =
    rawParsed.dismissedAutoDecisions &&
    typeof rawParsed.dismissedAutoDecisions === 'object' &&
    !Array.isArray(rawParsed.dismissedAutoDecisions)
      ? rawParsed.dismissedAutoDecisions
      : {};
  for (const [ak, av] of Object.entries(rawDismissed)) {
    if (UNSAFE_OBJECT_KEYS.has(ak) || !av || typeof av !== 'object') continue;
    dismissedAutoDecisions[ak] = { ...av, key: av.key || ak };
  }

  // Skip expired or released inFlightAutoDecisions during migration
  const inFlightAutoDecisions = {};
  const rawInFlight =
    rawParsed.inFlightAutoDecisions &&
    typeof rawParsed.inFlightAutoDecisions === 'object' &&
    !Array.isArray(rawParsed.inFlightAutoDecisions)
      ? rawParsed.inFlightAutoDecisions
      : {};
  for (const [fk, fv] of Object.entries(rawInFlight)) {
    if (UNSAFE_OBJECT_KEYS.has(fk) || !fv || typeof fv !== 'object') continue;
    if (fv.state !== 'sending') continue;
    const refMs = Date.parse(String(fv.claimedAt || fv.updatedAt || ''));
    if (!Number.isFinite(refMs) || nowMs - refMs >= DECISION_CLAIM_STALE_MS) continue;
    inFlightAutoDecisions[fk] = { ...fv };
  }

  // Filter expired state==='cleared' watchdog tombstones (> 24h)
  const watchdogState = {};
  const rawWd =
    rawParsed.watchdogState &&
    typeof rawParsed.watchdogState === 'object' &&
    !Array.isArray(rawParsed.watchdogState)
      ? rawParsed.watchdogState
      : {};
  for (const [sk, sc] of Object.entries(rawWd)) {
    if (UNSAFE_OBJECT_KEYS.has(sk) || !sc || typeof sc !== 'object' || Array.isArray(sc)) continue;
    const rawWdThreads =
      sc.threads && typeof sc.threads === 'object' && !Array.isArray(sc.threads) ? sc.threads : {};
    const keptThreads = {};
    for (const [tid, entry] of Object.entries(rawWdThreads)) {
      if (UNSAFE_OBJECT_KEYS.has(tid) || !entry || typeof entry !== 'object') continue;
      if (!threads[tid]) continue;
      if (entry.state === 'cleared') {
        const tsMs = Date.parse(String(entry.updatedAt || ''));
        if (!Number.isFinite(tsMs) || nowMs - tsMs > WATCHDOG_CLEARED_PRUNE_MS) {
          continue;
        }
      }
      keptThreads[tid] = { ...entry };
    }
    watchdogState[sk] = {
      scopeKey: sc.scopeKey || sk,
      coordinatorId: String(sc.coordinatorId || ''),
      lastPatrolAt: String(sc.lastPatrolAt || ''),
      lastPatrolSkippedReason: String(sc.lastPatrolSkippedReason || ''),
      lastActiveCount: Number(sc.lastActiveCount) || 0,
      lastStalledCount: Number(sc.lastStalledCount) || 0,
      updatedAt: String(sc.updatedAt || sc.lastPatrolAt || ''),
      threads: keptThreads,
    };
  }

  const projectSeqs = normalizeProjectSeqsMap(rawParsed.projectSeqs);
  const taskSeqs = normalizeTaskSeqsMap(rawParsed.taskSeqs);

  // Ensure sequence watermarks are always >= MAX(explicit projectSeq) in each scope
  for (const t of Object.values(threads)) {
    const scopeKey = normalizeScopeKeyForMatch(t.workspaceKey);
    const pSeq = parsePositiveSeq(t.projectSeq);
    if (scopeKey && pSeq > 0) {
      if (!projectSeqs[scopeKey] || pSeq > projectSeqs[scopeKey]) {
        projectSeqs[scopeKey] = pSeq;
      }
    }
  }
  for (const task of Object.values(tasks)) {
    const scopeKey = normalizeScopeKeyForMatch(task.workspaceKey);
    const pSeq = parsePositiveSeq(task.projectSeq);
    if (scopeKey && pSeq > 0) {
      if (!taskSeqs[scopeKey] || pSeq > taskSeqs[scopeKey]) {
        taskSeqs[scopeKey] = pSeq;
      }
    }
  }

  const normalized = {
    version: 1,
    seq: Math.max(Number(rawParsed.seq) || 0, Object.keys(threads).length),
    decisionSeq: Math.max(Number(rawParsed.decisionSeq) || 0, inferMaxDecisionSeq(decisions)),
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

  if (Object.keys(tasks).length > 0 && Object.keys(threads).length > 0) {
    reconcileLegacyThreadTaskLinksInRegistry(normalized, { nowMs });
  }
  return normalized;
}

function pruneLegacyTaskThreadLinks(links, nowMs = Date.now()) {
  const out = {};
  for (const [tid, entry] of Object.entries(links || {})) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.state === 'unlinked') {
      const tsMs = Date.parse(String(entry.updatedAt || ''));
      if (!Number.isFinite(tsMs) || nowMs - tsMs > LEGACY_TASK_LINK_PRUNE_MS) {
        continue;
      }
    }
    out[tid] = { state: entry.state, updatedAt: String(entry.updatedAt || '') };
  }
  return out;
}

function rebuildLegacyOrderedThreadIds(links, ...orderCandidates) {
  const seen = new Set();
  const threadIds = [];
  for (const list of orderCandidates) {
    if (!Array.isArray(list)) continue;
    for (const rawTid of list) {
      const tid = String(rawTid || '').trim();
      if (!tid || seen.has(tid)) continue;
      if (links[tid]?.state === 'linked') {
        seen.add(tid);
        threadIds.push(tid);
      }
    }
  }
  for (const [tid, entry] of Object.entries(links || {})) {
    if (seen.has(tid) || entry?.state !== 'linked') continue;
    seen.add(tid);
    threadIds.push(tid);
  }
  return threadIds;
}

function reconcileLegacyThreadTaskLinksInRegistry(reg, { nowMs = Date.now() } = {}) {
  if (!reg || typeof reg !== 'object' || !reg.tasks || !reg.threads) return;
  const tasks = reg.tasks;
  const threads = reg.threads;

  for (const thread of Object.values(threads)) {
    if (!thread || typeof thread !== 'object') continue;
    const tid = String(thread.threadId || '').trim();
    const ownerKey = String(thread.taskId || '').trim();
    if (!tid || !ownerKey) continue;
    const ownerTask = tasks[ownerKey];
    if (!ownerTask || typeof ownerTask !== 'object') continue;
    if (
      thread.workspaceKey &&
      ownerTask.workspaceKey &&
      normalizeScopeKeyForMatch(thread.workspaceKey) !==
        normalizeScopeKeyForMatch(ownerTask.workspaceKey)
    ) {
      continue;
    }
    const ownerLink = ownerTask.threadLinks?.[tid];
    const threadTs = String(thread.taskLinkUpdatedAt || '').trim();
    if (ownerLink?.state === 'unlinked' && String(ownerLink.updatedAt || '') > threadTs) {
      thread.taskId = '';
      thread.taskLinkUpdatedAt = String(ownerLink.updatedAt || '');
    }
  }

  for (const thread of Object.values(threads)) {
    if (!thread || typeof thread !== 'object') continue;
    const tid = String(thread.threadId || '').trim();
    if (!tid) continue;
    const ownerKey = String(thread.taskId || '').trim();
    const threadTs = String(thread.taskLinkUpdatedAt || '').trim();
    if (!threadTs) continue;

    for (const task of Object.values(tasks)) {
      if (!task || typeof task !== 'object' || task.taskKey === ownerKey) continue;
      if (
        thread.workspaceKey &&
        task.workspaceKey &&
        normalizeScopeKeyForMatch(thread.workspaceKey) !==
          normalizeScopeKeyForMatch(task.workspaceKey)
      ) {
        continue;
      }
      const hasLinksObj =
        task.threadLinks && typeof task.threadLinks === 'object' && !Array.isArray(task.threadLinks);
      const linkEntry = hasLinksObj ? task.threadLinks[tid] : null;
      const inThreadIds = Array.isArray(task.threadIds) && task.threadIds.includes(tid);
      const isClaimedLinked = linkEntry ? linkEntry.state === 'linked' : inThreadIds;
      if (!isClaimedLinked) continue;

      const linkTs = String(linkEntry?.updatedAt || '').trim();
      if (!linkTs || threadTs > linkTs) {
        if (!hasLinksObj) task.threadLinks = {};
        task.threadLinks[tid] = { state: 'unlinked', updatedAt: threadTs };
        task.threadLinks = pruneLegacyTaskThreadLinks(task.threadLinks, nowMs);
        task.threadIds = rebuildLegacyOrderedThreadIds(task.threadLinks, task.threadIds);
        if (!task.updatedAt || threadTs > String(task.updatedAt || '')) {
          task.updatedAt = threadTs;
        }
      }
    }
  }
}

function sanitizeArchiveText(raw, maxLen = 240) {
  const s = String(raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\u00b7+/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 3).trimEnd()}...` : s;
}

function sanitizeArchiveCwd(raw) {
  const s = String(raw ?? '').trim();
  if (!s || CONTROL_CHAR_RE.test(s) || s.includes('\u00b7')) return '';
  return s.slice(0, 1024);
}

function decodeArchiveScopeCandidate(raw) {
  const s = String(raw || '').trim();
  if (!/^file:/i.test(s)) return s;
  let stripped = '';
  if (/^file:\/\/localhost(?=\/|$)/i.test(s)) {
    stripped = s.slice('file://localhost'.length);
  } else if (/^file:\/\//i.test(s)) {
    stripped = s.slice('file://'.length);
  } else {
    return '';
  }
  if (!stripped || stripped === '/') return '';
  let decoded = '';
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    return '';
  }
  if (!decoded || CONTROL_CHAR_RE.test(decoded) || decoded.includes('\u00b7')) {
    return '';
  }
  if (/^\/[A-Za-z]:/.test(decoded)) decoded = decoded.slice(1);
  if (!decoded.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(decoded)) {
    return '';
  }
  return decoded;
}

function normalizeArchiveScopeKeyForMig(rawScopeKey) {
  const raw = String(rawScopeKey || '').trim();
  if (
    !raw ||
    raw === '*' ||
    raw === '__global__' ||
    UNSAFE_OBJECT_KEYS.has(raw) ||
    raw.startsWith('project:') ||
    raw.startsWith('conv:') ||
    CONTROL_CHAR_RE.test(raw)
  ) {
    return '';
  }
  const candidate = decodeArchiveScopeCandidate(raw);
  if (
    !candidate ||
    candidate === '*' ||
    candidate === '__global__' ||
    UNSAFE_OBJECT_KEYS.has(candidate) ||
    candidate.startsWith('project:') ||
    candidate.startsWith('conv:') ||
    CONTROL_CHAR_RE.test(candidate)
  ) {
    return '';
  }
  const normalized = normalizePathForProjectMatch(candidate);
  if (!normalized.norm || UNSAFE_OBJECT_KEYS.has(normalized.norm)) return '';
  return normalized.norm;
}

function normalizeArchivesForMigration(parsed) {
  const scopes = Object.create(null);
  let totalEntries = 0;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { doc: { version: 1, scopes }, count: 0 };
  }
  const rawScopes =
    parsed.scopes && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes)
      ? parsed.scopes
      : null;
  if (!rawScopes) {
    return { doc: { version: 1, scopes }, count: 0 };
  }
  for (const [rawScopeKey, rawScopeVal] of Object.entries(rawScopes)) {
    if (UNSAFE_OBJECT_KEYS.has(rawScopeKey)) continue;
    const normScope = normalizeArchiveScopeKeyForMig(rawScopeKey);
    if (!normScope || !rawScopeVal || typeof rawScopeVal !== 'object' || Array.isArray(rawScopeVal)) {
      continue;
    }
    const rawSessions =
      rawScopeVal.sessions &&
      typeof rawScopeVal.sessions === 'object' &&
      !Array.isArray(rawScopeVal.sessions)
        ? rawScopeVal.sessions
        : null;
    if (!rawSessions) continue;

    const sessions = Object.create(null);
    let scopeCount = 0;
    for (const [rawSidKey, rawEntry] of Object.entries(rawSessions)) {
      if (UNSAFE_OBJECT_KEYS.has(rawSidKey) || !rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        continue;
      }
      const candidateSid = String(rawEntry.sessionId || rawSidKey || '').trim();
      if (!candidateSid || !CODEX_SESSION_ID_RE.test(candidateSid)) continue;
      const sidLower = candidateSid.toLowerCase();
      if (UNSAFE_OBJECT_KEYS.has(sidLower)) continue;
      const rawArchivedAt = String(rawEntry.archivedAt || '').trim();
      const archivedAt =
        rawArchivedAt && Number.isFinite(Date.parse(rawArchivedAt))
          ? rawArchivedAt
          : new Date().toISOString();
      const rawCreatedAt = String(rawEntry.createdAt || '').trim();
      const rawUpdatedAt = String(rawEntry.updatedAt || '').trim();
      const createdAt = rawCreatedAt && Number.isFinite(Date.parse(rawCreatedAt)) ? rawCreatedAt : '';
      const updatedAt = rawUpdatedAt && Number.isFinite(Date.parse(rawUpdatedAt)) ? rawUpdatedAt : createdAt;
      if (!sessions[sidLower]) {
        scopeCount += 1;
        totalEntries += 1;
      }
      sessions[sidLower] = {
        sessionId: candidateSid,
        archivedAt,
        title: sanitizeArchiveText(rawEntry.title || '', 160),
        cwd: sanitizeArchiveCwd(rawEntry.cwd || ''),
        branch: sanitizeArchiveText(rawEntry.branch || '', 120),
        model: sanitizeArchiveText(rawEntry.model || '', 120),
        matchedVia: rawEntry.matchedVia === 'worktree' ? 'worktree' : 'repo',
        createdAt,
        updatedAt,
        fileSize: Math.max(0, Number(rawEntry.fileSize) || 0),
        resumeCommand: `codex resume ${candidateSid}`,
      };
    }
    if (scopeCount > 0) {
      scopes[normScope] = { sessions };
    }
  }
  return { doc: { version: 1, scopes }, count: totalEntries };
}

function readPluginVersionBestEffort() {
  try {
    const raw = readFileSync(new URL('../plugin.json', import.meta.url), 'utf8');
    return String(JSON.parse(raw)?.version || '').trim();
  } catch {
    return '';
  }
}

function isDbSchemaReady(dbPath) {
  const lst = safeLstat(dbPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size < 100) {
    return false;
  }
  let db = null;
  try {
    db = openRawDatabase(dbPath, { readonly: true, skipSchema: true });
    const ver = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
    if (ver < 1) return false;
    const row = db
      .prepare('SELECT version FROM schema_migrations WHERE version >= 1 LIMIT 1')
      .get();
    return Boolean(row);
  } catch {
    return false;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close failure
      }
    }
  }
}

function removeDbSidecarFiles(baseDbPath, realStateDir) {
  for (const sidecarSuffix of ['-wal', '-shm', '-journal']) {
    const sidePath = `${baseDbPath}${sidecarSuffix}`;
    const lst = safeLstat(sidePath);
    if (!lst) continue;
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Unsafe ${basename(sidePath)}: symbolic link or non-file detected.`);
    }
    if (realStateDir) {
      let realSide = '';
      try {
        realSide = realpathSync(sidePath);
      } catch (err) {
        const reLst = safeLstat(sidePath);
        if (!reLst) continue;
        if (reLst.isSymbolicLink() || !reLst.isFile()) {
          throw new Error(`Unsafe ${basename(sidePath)}: symbolic link or non-file detected.`);
        }
        if (err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EBUSY') {
          try {
            unlinkSync(sidePath);
          } catch {
            // Ignore transient unlink error
          }
          continue;
        }
        throw new Error(`Unsafe ${basename(sidePath)}: path escapes APT state directory.`);
      }
      if (
        !realSide ||
        !isPathEqualOrDescendantCrossPlatform(realSide, realStateDir) ||
        !isPathEqualOrDescendantCrossPlatform(dirname(realSide), realStateDir)
      ) {
        throw new Error(`Unsafe ${basename(sidePath)}: path escapes APT state directory.`);
      }
    }
    try {
      unlinkSync(sidePath);
    } catch {
      // Ignore transient unlink error during sidecar cleanup
    }
  }
}

function hasPreSqliteBackupFiles(realStateDir) {
  try {
    return readdirSync(realStateDir).some(
      (name) =>
        name.startsWith(`registry.json${LEGACY_PRE_SQLITE_BAK_SUFFIX}`) ||
        name.startsWith(`${'external-codex-archives.json'}${LEGACY_PRE_SQLITE_BAK_SUFFIX}`) ||
        name.startsWith('external-codex-archives.json.pre-sqlite.corrupt.bak'),
    );
  } catch {
    return false;
  }
}

function findExistingPreSqliteBackupPath(realStateDir, prefix) {
  try {
    const matches = readdirSync(realStateDir)
      .filter((name) => name.startsWith(prefix))
      .sort();
    return matches.length > 0 ? join(realStateDir, matches[0]) : '';
  } catch {
    return '';
  }
}

function hasPendingCutoverArtifacts(realStateDir, markerPath) {
  if (
    existsSync(join(realStateDir, 'registry.json')) ||
    existsSync(join(realStateDir, 'external-codex-archives.json')) ||
    existsSync(join(realStateDir, 'registry.json.lock')) ||
    existsSync(join(realStateDir, 'locks', 'external-codex-archives.lock'))
  ) {
    return true;
  }
  return !existsSync(markerPath) && hasPreSqliteBackupFiles(realStateDir);
}

function cleanLegacyLockArtifacts(realStateDir) {
  // Clean legacy lock files (never touch sync-claims/ in Stage 1)
  for (const legacyLock of [
    join(realStateDir, 'registry.json.lock'),
    join(realStateDir, 'locks', 'external-codex-archives.lock'),
  ]) {
    const lst = safeLstat(legacyLock);
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      try {
        unlinkSync(legacyLock);
      } catch {
        // Non-fatal cleanup
      }
    }
  }
  const locksDir = join(realStateDir, 'locks');
  const locksLst = safeLstat(locksDir);
  if (locksLst && !locksLst.isSymbolicLink() && locksLst.isDirectory()) {
    try {
      if (readdirSync(locksDir).length === 0) {
        rmdirSync(locksDir);
      }
    } catch {
      // Non-fatal cleanup
    }
  }
}

function readReadyDbSummaryCounts(dbPath) {
  let db = null;
  try {
    try {
      db = openRawDatabase(dbPath, { readonly: true, skipSchema: true });
    } catch {
      db = openRawDatabase(dbPath, { skipSchema: true });
    }
    const countOf = (sql) => Number(db.prepare(sql).get()?.cnt || 0);
    return {
      coordinators: countOf('SELECT COUNT(*) AS cnt FROM coordinators'),
      threads: countOf('SELECT COUNT(*) AS cnt FROM threads'),
      activeThreads: countOf('SELECT COUNT(*) AS cnt FROM threads WHERE archived = 0'),
      archivedThreads: countOf('SELECT COUNT(*) AS cnt FROM threads WHERE archived = 1'),
      tasks: countOf('SELECT COUNT(*) AS cnt FROM tasks'),
      taskThreadLinks: countOf('SELECT COUNT(*) AS cnt FROM task_thread_links'),
      decisions: countOf('SELECT COUNT(*) AS cnt FROM decisions'),
      dismissedAutoDecisions: countOf('SELECT COUNT(*) AS cnt FROM dismissed_auto_decisions'),
      watchdogScopes: countOf('SELECT COUNT(*) AS cnt FROM watchdog_scopes'),
      watchdogThreads: countOf('SELECT COUNT(*) AS cnt FROM watchdog_threads'),
      externalCodexArchives: countOf('SELECT COUNT(*) AS cnt FROM external_codex_archives'),
      inFlightAutoDecisions: countOf(
        "SELECT COUNT(*) AS cnt FROM in_flight_locks WHERE lock_kind = 'auto_decision'",
      ),
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close failure
      }
    }
  }
}

function finalizePostCutoverMigration({
  realStateDir,
  dbPath,
  registryPath,
  archivesPath,
  markerPath,
  cacheKey,
  nowMs,
}) {
  const regExistsNow = validateRegularSourceFile(registryPath, realStateDir, 'registry.json');
  const archivesExistsNow = validateRegularSourceFile(
    archivesPath,
    realStateDir,
    'external-codex-archives.json',
  );
  validateRegularSourceFile(markerPath, realStateDir, SQLITE_MIGRATION_MARKER_FILENAME);

  let registryBackupPath = '';
  if (regExistsNow && existsSync(registryPath)) {
    registryBackupPath = resolveUniqueBackupPath(registryPath, LEGACY_PRE_SQLITE_BAK_SUFFIX);
    renameWithRetry(registryPath, registryBackupPath);
  } else {
    registryBackupPath = findExistingPreSqliteBackupPath(
      realStateDir,
      `registry.json${LEGACY_PRE_SQLITE_BAK_SUFFIX}`,
    );
  }

  let archivesCorrupt = false;
  let archivesBackupPath = '';
  if (archivesExistsNow && existsSync(archivesPath)) {
    try {
      const rawArchText = readFileSync(archivesPath, 'utf8');
      if (rawArchText && rawArchText.trim()) {
        JSON.parse(rawArchText);
      }
    } catch {
      archivesCorrupt = true;
    }
    const bakSuffix = archivesCorrupt
      ? '.pre-sqlite.corrupt.bak'
      : LEGACY_PRE_SQLITE_BAK_SUFFIX;
    archivesBackupPath = resolveUniqueBackupPath(archivesPath, bakSuffix);
    renameWithRetry(archivesPath, archivesBackupPath);
  } else {
    archivesBackupPath =
      findExistingPreSqliteBackupPath(
        realStateDir,
        `external-codex-archives.json${LEGACY_PRE_SQLITE_BAK_SUFFIX}`,
      ) ||
      findExistingPreSqliteBackupPath(
        realStateDir,
        'external-codex-archives.json.pre-sqlite.corrupt.bak',
      );
    archivesCorrupt = archivesBackupPath.includes('.pre-sqlite.corrupt.bak');
  }

  let marker = readSqliteMigrationMarker(realStateDir);
  if (!marker) {
    const counts = readReadyDbSummaryCounts(dbPath);
    marker = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      migratedAt: new Date(nowMs).toISOString(),
      pluginVersion: readPluginVersionBestEffort(),
      counts,
      backups: {
        registryBackupPath,
        externalCodexArchivesBackupPath: archivesBackupPath,
      },
      archivesCorrupt,
      finalizedPostCutover: true,
    };
    writeJsonFileAtomic(markerPath, marker);
  }

  cleanLegacyLockArtifacts(realStateDir);
  verifiedStateDirKeys.add(cacheKey);
  lastSqliteMigrationErrors.delete(cacheKey);
  return {
    status: 'finalized',
    migrated: false,
    finalized: true,
    stateDir: realStateDir,
    dbPath,
    marker,
    counts: marker.counts,
  };
}

function verifyStagedSqliteDatabase(stagingDbPath, expectedReg, expectedArchiveCount, expectedWriteCounts) {
  const db = openRawDatabase(stagingDbPath, { readonly: true });
  try {
    const ic = db.prepare('PRAGMA integrity_check').get();
    if (String(ic?.integrity_check || '').toLowerCase() !== 'ok') {
      throw new Error(`SQLite integrity_check failed: ${JSON.stringify(ic)}`);
    }
    const uv = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
    if (uv !== CURRENT_SCHEMA_VERSION) {
      throw new Error(`SQLite user_version mismatch: expected ${CURRENT_SCHEMA_VERSION}, got ${uv}`);
    }
    const migRow = db
      .prepare('SELECT version FROM schema_migrations WHERE version = ?')
      .get(CURRENT_SCHEMA_VERSION);
    if (!migRow) {
      throw new Error('SQLite schema_migrations missing expected version record.');
    }

    const countOf = (table, whereClause = '') =>
      Number(
        db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}${whereClause ? ` WHERE ${whereClause}` : ''}`).get()
          ?.cnt || 0,
      );

    const activeThreadsExpected = Object.values(expectedReg.threads).filter((t) => !t?.archived).length;
    const archivedThreadsExpected = Object.values(expectedReg.threads).filter((t) => Boolean(t?.archived)).length;

    const checks = [
      ['coordinators', countOf('coordinators'), expectedWriteCounts.coordinators],
      ['threads_total', countOf('threads'), expectedWriteCounts.threads],
      ['threads_active', countOf('threads', 'archived = 0'), activeThreadsExpected],
      ['threads_archived', countOf('threads', 'archived = 1'), archivedThreadsExpected],
      ['tasks', countOf('tasks'), expectedWriteCounts.tasks],
      ['task_thread_links', countOf('task_thread_links'), expectedWriteCounts.taskThreadLinks],
      ['decisions', countOf('decisions'), expectedWriteCounts.decisions],
      ['dismissed_auto_decisions', countOf('dismissed_auto_decisions'), expectedWriteCounts.dismissedAutoDecisions],
      ['watchdog_scopes', countOf('watchdog_scopes'), expectedWriteCounts.watchdogScopes],
      ['watchdog_threads', countOf('watchdog_threads'), expectedWriteCounts.watchdogThreads],
      ['in_flight_locks', countOf('in_flight_locks', "lock_kind = 'auto_decision'"), expectedWriteCounts.inFlightLocks],
      ['external_codex_archives', countOf('external_codex_archives'), expectedArchiveCount],
    ];

    for (const [label, actual, expected] of checks) {
      if (actual !== expected) {
        throw new Error(`Migrated entity count mismatch for ${label}: expected ${expected}, got ${actual}`);
      }
    }

    const decSeqRow = db
      .prepare("SELECT next_val FROM sequences WHERE kind = 'global_decision' AND scope_key = '__global__'")
      .get();
    const minDecSeq = inferMaxDecisionSeq(expectedReg.decisions);
    if (Number(decSeqRow?.next_val || 0) < minDecSeq) {
      throw new Error(
        `Decision sequence watermark underflow: ${Number(decSeqRow?.next_val || 0)} < ${minDecSeq}`,
      );
    }

    const seqRows = db
      .prepare("SELECT kind, scope_key, next_val FROM sequences WHERE kind IN ('project_thread', 'project_task')")
      .all();
    const threadSeqByScope = new Map();
    const taskSeqByScope = new Map();
    for (const r of seqRows) {
      const sk = normalizeScopeKeyForMatch(r.scope_key);
      const val = Number(r.next_val) || 0;
      if (!sk) continue;
      const map = r.kind === 'project_thread' ? threadSeqByScope : taskSeqByScope;
      if (!map.has(sk) || val > map.get(sk)) map.set(sk, val);
    }

    const threadMaxRows = db
      .prepare('SELECT workspace_key, MAX(project_seq) AS max_seq FROM threads WHERE project_seq > 0 GROUP BY workspace_key')
      .all();
    for (const r of threadMaxRows) {
      const sk = normalizeScopeKeyForMatch(r.workspace_key);
      if (!sk) continue;
      const seqVal = threadSeqByScope.get(sk) || 0;
      if (Number(r.max_seq) > seqVal) {
        throw new Error(`Thread project_seq watermark violation for scope ${sk}`);
      }
    }

    const taskMaxRows = db
      .prepare('SELECT workspace_key, MAX(project_seq) AS max_seq FROM tasks WHERE project_seq > 0 GROUP BY workspace_key')
      .all();
    for (const r of taskMaxRows) {
      const sk = normalizeScopeKeyForMatch(r.workspace_key);
      if (!sk) continue;
      const seqVal = taskSeqByScope.get(sk) || 0;
      if (Number(r.max_seq) > seqVal) {
        throw new Error(`Task project_seq watermark violation for scope ${sk}`);
      }
    }

    return {
      integrity: 'ok',
      counts: {
        coordinators: expectedWriteCounts.coordinators,
        threads: expectedWriteCounts.threads,
        activeThreads: activeThreadsExpected,
        archivedThreads: archivedThreadsExpected,
        tasks: expectedWriteCounts.tasks,
        taskThreadLinks: expectedWriteCounts.taskThreadLinks,
        decisions: expectedWriteCounts.decisions,
        dismissedAutoDecisions: expectedWriteCounts.dismissedAutoDecisions,
        watchdogScopes: expectedWriteCounts.watchdogScopes,
        watchdogThreads: expectedWriteCounts.watchdogThreads,
        externalCodexArchives: expectedArchiveCount,
        inFlightAutoDecisions: expectedWriteCounts.inFlightLocks,
      },
    };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
  }
}

/**
 * Atomically and losslessly migrates legacy `registry.json` and `external-codex-archives.json`
 * in `stateDir` into `apt.db` (7-step flow with `.apt-sqlite-migration.lock`, staging verification,
 * `*.pre-sqlite.bak` preservation, and `.sqlite-migrated.json` marker).
 */
export function ensureSqliteMigrated(stateDir = '', opts = {}) {
  assertNodeSqliteRuntime('sqlite-migration');
  const paths = validateSqliteStatePaths(stateDir, { createDir: true });
  const realStateDir = paths.realStateDir;
  const dbPath = paths.dbPath;
  const cacheKey = normalizeCacheKey(realStateDir);
  const registryPath = join(realStateDir, 'registry.json');
  const archivesPath = join(realStateDir, 'external-codex-archives.json');
  const markerPath = join(realStateDir, SQLITE_MIGRATION_MARKER_FILENAME);
  const lockPath = join(realStateDir, SQLITE_MIGRATION_LOCK_FILENAME);

  // Step 1: Fast path check
  const pendingArtifactsBeforeLock = hasPendingCutoverArtifacts(realStateDir, markerPath);
  if (verifiedStateDirKeys.has(cacheKey) && existsSync(dbPath) && !pendingArtifactsBeforeLock) {
    return { status: 'cached', migrated: false, stateDir: realStateDir, dbPath };
  }
  if (existsSync(dbPath)) {
    const hasStaging = readdirSync(realStateDir).some(
      (n) => n.startsWith(SQLITE_STAGING_PREFIX) || n.startsWith(SQLITE_ALT_STAGING_PREFIX),
    );
    if (!hasStaging && !pendingArtifactsBeforeLock && isDbSchemaReady(dbPath)) {
      verifiedStateDirKeys.add(cacheKey);
      lastSqliteMigrationErrors.delete(cacheKey);
      return { status: 'already_migrated', migrated: false, stateDir: realStateDir, dbPath };
    }
  }

  const hasLegacyReg = existsSync(registryPath);
  const hasLegacyArchives = existsSync(archivesPath);
  const dbReadyBeforeLock = existsSync(dbPath) && isDbSchemaReady(dbPath);
  if (!dbReadyBeforeLock && !hasLegacyReg && !hasLegacyArchives) {
    return { status: 'no_legacy_json', migrated: false, stateDir: realStateDir, dbPath };
  }

  // Step 2: Acquire independent SQLite migration lock
  const lock = acquireMigrationLock(lockPath, opts);
  if (!lock.acquired) {
    if (
      existsSync(dbPath) &&
      !hasPendingCutoverArtifacts(realStateDir, markerPath) &&
      isDbSchemaReady(dbPath)
    ) {
      verifiedStateDirKeys.add(cacheKey);
      return { status: 'already_migrated', migrated: false, stateDir: realStateDir, dbPath };
    }
    const errMsg = 'Timed out waiting for APT SQLite migration lock.';
    recordSqliteMigrationError(realStateDir, errMsg);
    throw new Error(errMsg);
  }

  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  let stagingDbPath = '';
  try {
    // Step 3: Clean orphan staging/reclaim artifacts and double-check after lock acquisition
    cleanupOrphanStagingArtifacts(realStateDir);
    if (existsSync(dbPath) && isDbSchemaReady(dbPath)) {
      if (hasPendingCutoverArtifacts(realStateDir, markerPath)) {
        return finalizePostCutoverMigration({
          realStateDir,
          dbPath,
          registryPath,
          archivesPath,
          markerPath,
          cacheKey,
          nowMs,
        });
      }
      verifiedStateDirKeys.add(cacheKey);
      lastSqliteMigrationErrors.delete(cacheKey);
      return { status: 'already_migrated', migrated: false, stateDir: realStateDir, dbPath };
    }

    const regExistsNow = validateRegularSourceFile(registryPath, realStateDir, 'registry.json');
    const archivesExistsNow = validateRegularSourceFile(
      archivesPath,
      realStateDir,
      'external-codex-archives.json',
    );
    if (!regExistsNow && !archivesExistsNow) {
      return { status: 'no_legacy_json', migrated: false, stateDir: realStateDir, dbPath };
    }

    const nowIso = new Date(nowMs).toISOString();

    let normalizedReg = normalizeRegistryForMigration(
      { version: 1, coordinators: {}, threads: {}, decisions: {} },
      realStateDir,
      nowMs,
    );
    if (regExistsNow) {
      const rawRegText = readFileSync(registryPath, 'utf8');
      const parsedReg = JSON.parse(rawRegText);
      normalizedReg = normalizeRegistryForMigration(parsedReg, realStateDir, nowMs);
    }

    let normalizedArchives = { doc: { version: 1, scopes: Object.create(null) }, count: 0 };
    let archivesCorrupt = false;
    if (archivesExistsNow) {
      const rawArchText = readFileSync(archivesPath, 'utf8');
      if (rawArchText && rawArchText.trim()) {
        try {
          const parsedArch = JSON.parse(rawArchText);
          normalizedArchives = normalizeArchivesForMigration(parsedArch);
        } catch {
          archivesCorrupt = true;
        }
      }
    }

    // Step 4: Create staging DB and insert everything in a single BEGIN IMMEDIATE transaction
    stagingDbPath = join(
      realStateDir,
      `${SQLITE_STAGING_PREFIX}${process.pid}.${randomBytes(6).toString('hex')}`,
    );
    const stagingDb = openRawDatabase(stagingDbPath);
    let writeCounts;
    let archivedRowCount = 0;
    try {
      runInWriteTransaction(
        stagingDb,
        (txDb) => {
          writeCounts = writeRegistrySnapshotToDb(txDb, normalizedReg, { nowIso, countPerf: false });
          archivedRowCount = writeExternalArchivesToDb(txDb, normalizedArchives.doc);
          txDb
            .prepare(
              'INSERT OR REPLACE INTO schema_migrations (version, applied_at, description) VALUES (?, ?, ?)',
            )
            .run(
              CURRENT_SCHEMA_VERSION,
              nowIso,
              'Migrated legacy JSON state to APT SQLite WAL schema v2',
            );
        },
        { skipCheckpoint: true },
      );
      stagingDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      try {
        stagingDb.close();
      } catch {
        // Ignore close error on staging DB
      }
    }

    if (typeof opts.onBeforeVerify === 'function') {
      opts.onBeforeVerify({ stagingDbPath, stateDir: realStateDir, dbPath });
    }

    // Step 5: Strict integrity_check + 1:1 count & sequence watermark verification
    const verification = verifyStagedSqliteDatabase(
      stagingDbPath,
      normalizedReg,
      archivedRowCount,
      writeCounts,
    );

    if (typeof opts.onBeforeRename === 'function') {
      opts.onBeforeRename({ stagingDbPath, stateDir: realStateDir, dbPath, verification });
    }

    // Step 6: Atomic switch & *.pre-sqlite.bak retention
    removeDbSidecarFiles(stagingDbPath, realStateDir);
    if (existsSync(dbPath)) {
      removeDbSidecarFiles(dbPath, realStateDir);
    }
    renameWithRetry(stagingDbPath, dbPath);
    stagingDbPath = '';

    let registryBackupPath = '';
    if (regExistsNow && existsSync(registryPath)) {
      registryBackupPath = resolveUniqueBackupPath(registryPath, LEGACY_PRE_SQLITE_BAK_SUFFIX);
      renameWithRetry(registryPath, registryBackupPath);
    }

    let archivesBackupPath = '';
    if (archivesExistsNow && existsSync(archivesPath)) {
      const bakSuffix = archivesCorrupt
        ? '.pre-sqlite.corrupt.bak'
        : LEGACY_PRE_SQLITE_BAK_SUFFIX;
      archivesBackupPath = resolveUniqueBackupPath(archivesPath, bakSuffix);
      renameWithRetry(archivesPath, archivesBackupPath);
    }

    const marker = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      migratedAt: nowIso,
      pluginVersion: readPluginVersionBestEffort(),
      counts: verification.counts,
      backups: {
        registryBackupPath,
        externalCodexArchivesBackupPath: archivesBackupPath,
      },
      archivesCorrupt,
    };
    writeJsonFileAtomic(markerPath, marker);

    cleanLegacyLockArtifacts(realStateDir);

    verifiedStateDirKeys.add(cacheKey);
    lastSqliteMigrationErrors.delete(cacheKey);
    return {
      status: 'migrated',
      migrated: true,
      stateDir: realStateDir,
      dbPath,
      marker,
      counts: verification.counts,
    };
  } catch (err) {
    removeStagingFiles(stagingDbPath);
    const errMsg = err?.message || String(err);
    recordSqliteMigrationError(realStateDir, errMsg);
    throw err;
  } finally {
    // Step 7: Release migration lock
    releaseMigrationLock(lockPath, lock.token);
  }
}

/**
 * Reads `.sqlite-migrated.json` marker safely if present.
 */
export function readSqliteMigrationMarker(stateDir = '') {
  const base = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  assertNotForbiddenHostStateDir(base, 'sqlite-migration:readSqliteMigrationMarker');
  const markerPath = join(base, SQLITE_MIGRATION_MARKER_FILENAME);
  const lst = safeLstat(markerPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
  try {
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Losslessly exports the full `apt.db` state back into `v2.2.x`-compatible
 * `{ registry, externalCodexArchives }` JSON structures for verification or emergency downgrade.
 */
export function exportDatabaseToLegacyJson(stateDir = '') {
  assertNodeSqliteRuntime('sqlite-export');
  const paths = validateSqliteStatePaths(stateDir, { createDir: false });
  if (!paths.exists) {
    throw new Error(`SQLite database not found at ${paths.dbPath}`);
  }
  const db = openRawDatabase(paths.dbPath, { readonly: true });
  try {
    const registry = readRegistrySnapshotFromDb(db);
    const externalCodexArchives = readExternalArchivesFromDb(db, { codexOnly: true });
    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      stateDir: paths.realStateDir,
      dbPath: paths.dbPath,
      registry,
      externalCodexArchives,
      counts: {
        coordinators: Object.keys(registry.coordinators || {}).length,
        threads: Object.keys(registry.threads || {}).length,
        tasks: Object.keys(registry.tasks || {}).length,
        decisions: Object.keys(registry.decisions || {}).length,
        dismissedAutoDecisions: Object.keys(registry.dismissedAutoDecisions || {}).length,
        watchdogScopes: Object.keys(registry.watchdogState || {}).length,
        externalCodexArchives: Object.values(externalCodexArchives.scopes || {}).reduce(
          (sum, sc) => sum + Object.keys(sc?.sessions || {}).length,
          0,
        ),
      },
    };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close failure
    }
  }
}
