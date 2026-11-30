import { randomBytes } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getStateDir } from '../ls-client.mjs';
import { CODEX_SESSION_ID_RE } from './codex-client.mjs';
import {
  isPathEqualOrDescendantCrossPlatform,
  normalizePathForProjectMatch,
} from './codex-external-sessions.mjs';

export const EXTERNAL_CODEX_ARCHIVES_FILENAME = 'external-codex-archives.json';

const ARCHIVE_LOCK_FILENAME = 'external-codex-archives.lock';
const ARCHIVE_LOCK_WAIT_MS = 4_000;
const ARCHIVE_LOCK_STALE_MS = 15_000;
const ARCHIVE_LOCK_DEAD_PID_MIN_AGE_MS = 1_000;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;

const activeArchiveLocks = new Map();
const SLEEP_ARR =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncMs(ms) {
  const dur = Math.max(1, Math.min(2000, Math.floor(Number(ms) || 1)));
  if (SLEEP_ARR) {
    try {
      Atomics.wait(SLEEP_ARR, 0, 0, dur);
      return;
    } catch {
      // Fallback busy wait if Atomics.wait is disallowed
    }
  }
  const end = Date.now() + dur;
  while (Date.now() < end) {
    // Busy-wait fallback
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
  if (!targetPath) return null;
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function safeRealpath(targetPath) {
  if (!targetPath) return '';
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function sanitizeTextSingleLine(raw, maxLen = 240) {
  const s = String(raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\u00b7+/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 3).trimEnd()}...` : s;
}

function sanitizeCwdValue(raw) {
  const s = String(raw ?? '').trim();
  if (!s || CONTROL_CHAR_RE.test(s) || s.includes('\u00b7')) return '';
  return s.slice(0, 1024);
}

function decodeArchiveScopeFileUriCandidate(raw) {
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
  if (/^\/[A-Za-z]:/.test(decoded)) {
    decoded = decoded.slice(1);
  }
  // Reject relative/host-only segments (e.g., file://relative/path) so they are never joined to cwd
  if (!decoded.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(decoded)) {
    return '';
  }
  return decoded;
}

/**
 * Normalizes a project `scopeKey` for external Codex soft-archive isolation,
 * decoding valid `file://` URIs (#11) and rejecting empty, wildcard,
 * malformed `file:`, prototype-pollution, and non-project keys.
 */
export function normalizeArchiveScopeKey(rawScopeKey) {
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
  const candidate = decodeArchiveScopeFileUriCandidate(raw);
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
  if (!normalized.norm || UNSAFE_OBJECT_KEYS.has(normalized.norm)) {
    return '';
  }
  return normalized.norm;
}

/**
 * Returns the APT state file path used to persist external Codex soft archives.
 */
export function getExternalCodexArchivesPath({ stateDir = '' } = {}) {
  const baseDir = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  return join(baseDir, EXTERNAL_CODEX_ARCHIVES_FILENAME);
}

function resolveValidatedArchivePaths({ stateDir = '', createDirs = false } = {}) {
  const rawBase = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  let baseLst = safeLstat(rawBase);
  if (!baseLst) {
    if (!createDirs) {
      return { exists: false, realStateDir: '', archiveFile: join(rawBase, EXTERNAL_CODEX_ARCHIVES_FILENAME) };
    }
    mkdirSync(rawBase, { recursive: true });
    baseLst = safeLstat(rawBase);
  }
  if (!baseLst || baseLst.isSymbolicLink() || !baseLst.isDirectory()) {
    throw new Error('Unsafe APT state directory: symbolic link or non-directory detected.');
  }
  const realStateDir = safeRealpath(rawBase);
  if (!realStateDir) {
    throw new Error('Unable to resolve canonical APT state directory.');
  }

  const archiveFile = join(realStateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME);
  const archLst = safeLstat(archiveFile);
  if (archLst) {
    if (archLst.isSymbolicLink() || !archLst.isFile()) {
      throw new Error('Unsafe external Codex archive store: symbolic link or non-file detected.');
    }
    const realArch = safeRealpath(archiveFile);
    if (
      !realArch ||
      !isPathEqualOrDescendantCrossPlatform(realArch, realStateDir) ||
      !isPathEqualOrDescendantCrossPlatform(dirname(realArch), realStateDir)
    ) {
      throw new Error('Unsafe external Codex archive store: path escapes APT state directory.');
    }
  }

  const locksDir = join(realStateDir, 'locks');
  if (createDirs) {
    let locksLst = safeLstat(locksDir);
    if (!locksLst) {
      mkdirSync(locksDir, { recursive: true });
      locksLst = safeLstat(locksDir);
    }
    if (!locksLst || locksLst.isSymbolicLink() || !locksLst.isDirectory()) {
      throw new Error('Unsafe APT locks directory: symbolic link or non-directory detected.');
    }
    const realLocksDir = safeRealpath(locksDir);
    if (!realLocksDir || !isPathEqualOrDescendantCrossPlatform(realLocksDir, realStateDir)) {
      throw new Error('Unsafe APT locks directory: escapes APT state directory.');
    }
    const lockPath = join(realLocksDir, ARCHIVE_LOCK_FILENAME);
    const lockLst = safeLstat(lockPath);
    if (lockLst && (lockLst.isSymbolicLink() || !lockLst.isFile())) {
      throw new Error('Unsafe external Codex archive lock file.');
    }
    return { exists: true, realStateDir, archiveFile, locksDir: realLocksDir, lockPath };
  }

  return {
    exists: Boolean(archLst),
    realStateDir,
    archiveFile,
    locksDir,
    lockPath: join(locksDir, ARCHIVE_LOCK_FILENAME),
  };
}

function withArchiveFileLock(fn, { stateDir = '' } = {}) {
  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: true });
  const lockKey = process.platform === 'win32' ? paths.lockPath.toLowerCase() : paths.lockPath;
  const depth = activeArchiveLocks.get(lockKey) || 0;
  if (depth > 0) {
    activeArchiveLocks.set(lockKey, depth + 1);
    try {
      return fn(paths);
    } finally {
      activeArchiveLocks.set(lockKey, depth);
    }
  }

  const deadline = Date.now() + ARCHIVE_LOCK_WAIT_MS;
  let token = '';
  let acquired = false;
  let attempts = 0;

  while (!acquired) {
    const existingLockLst = safeLstat(paths.lockPath);
    if (existingLockLst && (existingLockLst.isSymbolicLink() || !existingLockLst.isFile())) {
      throw new Error('Unsafe external Codex archive lock file.');
    }

    token = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
    try {
      const fd = openSync(paths.lockPath, 'wx', 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }),
          'utf8',
        );
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }
    }

    let reclaimed = false;
    try {
      const lst = lstatSync(paths.lockPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error('Unsafe external Codex archive lock file.');
      }
      const st = statSync(paths.lockPath);
      let meta = null;
      try {
        meta = JSON.parse(readFileSync(paths.lockPath, 'utf8'));
      } catch {
        meta = null;
      }
      const startedAt = Number(meta?.startedAt);
      const ageMs =
        Date.now() - (Number.isFinite(startedAt) && startedAt > 0 ? startedAt : st.mtimeMs);
      const ownerPid = Number(meta?.pid);
      const ownerDead =
        Number.isInteger(ownerPid) &&
        ownerPid > 0 &&
        ownerPid !== process.pid &&
        !isPidAlive(ownerPid);
      if (ageMs >= ARCHIVE_LOCK_STALE_MS || (ageMs >= ARCHIVE_LOCK_DEAD_PID_MIN_AGE_MS && ownerDead)) {
        const reclaimTmp = `${paths.lockPath}.reclaim-${process.pid}-${randomBytes(4).toString('hex')}`;
        try {
          renameSync(paths.lockPath, reclaimTmp);
          reclaimed = true;
          try {
            unlinkSync(reclaimTmp);
          } catch {
            // Best-effort cleanup of reclaimed lock file
          }
        } catch (renameErr) {
          if (renameErr?.code === 'ENOENT') reclaimed = true;
        }
      }
    } catch (statErr) {
      if (statErr?.code === 'ENOENT') {
        reclaimed = true;
      } else if (statErr?.message?.includes('Unsafe')) {
        throw statErr;
      }
    }

    if (reclaimed) continue;
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for external Codex archive lock.');
    }
    attempts += 1;
    const waitMs =
      attempts <= 8 ? 5 + Math.floor(Math.random() * 8) : 15 + Math.floor(Math.random() * 15);
    sleepSyncMs(waitMs);
  }

  activeArchiveLocks.set(lockKey, 1);
  try {
    return fn(paths);
  } finally {
    activeArchiveLocks.delete(lockKey);
    if (acquired && token) {
      try {
        const curLst = safeLstat(paths.lockPath);
        if (curLst && !curLst.isSymbolicLink() && curLst.isFile()) {
          const parsed = JSON.parse(readFileSync(paths.lockPath, 'utf8'));
          if (parsed?.token === token) {
            unlinkSync(paths.lockPath);
          }
        }
      } catch {
        // Lock already removed or replaced
      }
    }
  }
}

function normalizeArchiveRecord(rawSidKey, rawEntry) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return null;
  const candidateSid = String(rawEntry.sessionId || rawSidKey || '').trim();
  if (!candidateSid || !CODEX_SESSION_ID_RE.test(candidateSid)) return null;
  const sidLower = candidateSid.toLowerCase();
  if (UNSAFE_OBJECT_KEYS.has(sidLower)) return null;

  const rawArchivedAt = String(rawEntry.archivedAt || '').trim();
  const archivedAt =
    rawArchivedAt && Number.isFinite(Date.parse(rawArchivedAt))
      ? rawArchivedAt
      : new Date().toISOString();

  const rawCreatedAt = String(rawEntry.createdAt || '').trim();
  const rawUpdatedAt = String(rawEntry.updatedAt || '').trim();
  const createdAt = rawCreatedAt && Number.isFinite(Date.parse(rawCreatedAt)) ? rawCreatedAt : '';
  const updatedAt = rawUpdatedAt && Number.isFinite(Date.parse(rawUpdatedAt)) ? rawUpdatedAt : createdAt;

  return {
    sessionId: candidateSid,
    archivedAt,
    title: sanitizeTextSingleLine(rawEntry.title || '', 160),
    cwd: sanitizeCwdValue(rawEntry.cwd || ''),
    branch: sanitizeTextSingleLine(rawEntry.branch || '', 120),
    model: sanitizeTextSingleLine(rawEntry.model || '', 120),
    matchedVia: rawEntry.matchedVia === 'worktree' ? 'worktree' : 'repo',
    createdAt,
    updatedAt,
    fileSize: Math.max(0, Number(rawEntry.fileSize) || 0),
    resumeCommand: `codex resume ${candidateSid}`,
  };
}

function normalizeArchiveDocument(parsed) {
  const scopes = Object.create(null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, scopes };
  }
  const rawScopes =
    parsed.scopes && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes)
      ? parsed.scopes
      : null;
  if (!rawScopes) {
    return { version: 1, scopes };
  }

  for (const [rawScopeKey, rawScopeVal] of Object.entries(rawScopes)) {
    if (UNSAFE_OBJECT_KEYS.has(rawScopeKey)) continue;
    const normScope = normalizeArchiveScopeKey(rawScopeKey);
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
    let count = 0;
    for (const [rawSidKey, rawEntry] of Object.entries(rawSessions)) {
      if (UNSAFE_OBJECT_KEYS.has(rawSidKey)) continue;
      const normalized = normalizeArchiveRecord(rawSidKey, rawEntry);
      if (!normalized) continue;
      const sidLower = normalized.sessionId.toLowerCase();
      sessions[sidLower] = normalized;
      count += 1;
    }
    if (count > 0) {
      scopes[normScope] = { sessions };
    }
  }

  return { version: 1, scopes };
}

function readArchiveDocFromValidatedFile(archiveFile) {
  const lst = safeLstat(archiveFile);
  if (!lst) {
    return { version: 1, scopes: Object.create(null) };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error('Unsafe external Codex archive store: symbolic link or non-file detected.');
  }
  try {
    const raw = readFileSync(archiveFile, 'utf8');
    if (!raw || !raw.trim()) {
      return { version: 1, scopes: Object.create(null) };
    }
    return normalizeArchiveDocument(JSON.parse(raw));
  } catch {
    return { version: 1, scopes: Object.create(null) };
  }
}

function serializeArchiveDocument(doc) {
  const plainScopes = {};
  const sortedScopeKeys = Object.keys(doc.scopes || {}).sort();
  for (const sk of sortedScopeKeys) {
    if (UNSAFE_OBJECT_KEYS.has(sk)) continue;
    const scopeSessions = doc.scopes[sk]?.sessions;
    if (!scopeSessions) continue;
    const sidKeys = Object.keys(scopeSessions).sort();
    if (sidKeys.length === 0) continue;
    const plainSessions = {};
    for (const sidKey of sidKeys) {
      if (UNSAFE_OBJECT_KEYS.has(sidKey)) continue;
      plainSessions[sidKey] = scopeSessions[sidKey];
    }
    plainScopes[sk] = { sessions: plainSessions };
  }
  return `${JSON.stringify({ version: 1, scopes: plainScopes }, null, 2)}\n`;
}

function writeArchiveDocAtomic(paths, doc) {
  const payload = serializeArchiveDocument(doc);
  const tmpPath = join(
    paths.realStateDir,
    `.external-codex-archives.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const targetLst = safeLstat(paths.archiveFile);
    if (targetLst && (targetLst.isSymbolicLink() || !targetLst.isFile())) {
      throw new Error('Unsafe external Codex archive store target.');
    }
    let renamed = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(tmpPath, paths.archiveFile);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
        if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') {
          sleepSyncMs(15 * (attempt + 1));
          continue;
        }
        break;
      }
    }
    if (!renamed) {
      throw lastErr || new Error('Failed to atomically replace external Codex archive store.');
    }
  } finally {
    try {
      const tmpLst = safeLstat(tmpPath);
      if (tmpLst && tmpLst.isFile()) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temp cleanup failure
    }
  }
}

/**
 * Reads the normalized external Codex soft-archive document from APT's state directory.
 */
export function readExternalCodexArchives({ stateDir = '' } = {}) {
  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: false });
  if (!paths.exists) {
    return { version: 1, scopes: Object.create(null) };
  }
  return readArchiveDocFromValidatedFile(paths.archiveFile);
}

/**
 * Lists soft-archived external Codex session metadata keyed by lowercase `sessionId`
 * for a single normalized `scopeKey`.
 */
export function listArchivedExternalCodexSessions(
  scopeKey,
  { stateDir = '', excludeSessionIds = [] } = {},
) {
  const normScope = normalizeArchiveScopeKey(scopeKey);
  const out = new Map();
  if (!normScope) return out;
  const doc = readExternalCodexArchives({ stateDir });
  const scopeEntry = doc.scopes[normScope];
  if (!scopeEntry?.sessions) return out;

  const excluded = new Set(
    (Array.isArray(excludeSessionIds) ? excludeSessionIds : [...(excludeSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );

  for (const [sidLower, record] of Object.entries(scopeEntry.sessions)) {
    if (excluded.has(sidLower)) continue;
    out.set(sidLower, { ...record });
  }
  return out;
}

/**
 * Idempotently soft-archives one or more external Codex sessions under a single `scopeKey`
 * inside APT's locked atomic store (never modifying `~/.codex/`).
 */
export function archiveExternalCodexSessionsInStore({
  scopeKey,
  entries = [],
  excludeSessionIds = [],
  countFilter = null,
  stateDir = '',
  nowFn = () => new Date().toISOString(),
} = {}) {
  const normScope = normalizeArchiveScopeKey(scopeKey);
  if (!normScope) {
    throw new Error('A valid non-wildcard project scopeKey is required to archive external Codex sessions.');
  }

  const excluded = new Set(
    (Array.isArray(excludeSessionIds) ? excludeSessionIds : [...(excludeSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const archivedAtIso = String(nowFn() || new Date().toISOString());
  const normalizedInputs = [];
  const seenInput = new Set();
  for (const raw of Array.isArray(entries) ? entries : []) {
    const rec = normalizeArchiveRecord('', {
      ...(typeof raw === 'string' ? { sessionId: raw } : raw),
      archivedAt: raw?.archivedAt || archivedAtIso,
    });
    if (!rec) continue;
    const sidLower = rec.sessionId.toLowerCase();
    if (seenInput.has(sidLower)) continue;
    seenInput.add(sidLower);
    normalizedInputs.push(rec);
  }

  return withArchiveFileLock(
    (paths) => {
      const doc = readArchiveDocFromValidatedFile(paths.archiveFile);
      if (!doc.scopes[normScope]) {
        doc.scopes[normScope] = { sessions: Object.create(null) };
      }
      const bucket = doc.scopes[normScope].sessions;
      const archivedIds = [];
      const newlyArchivedIds = [];
      const alreadyArchivedIds = [];
      let mutated = false;

      for (const rec of normalizedInputs) {
        const sidLower = rec.sessionId.toLowerCase();
        const existing = bucket[sidLower];
        if (existing) {
          archivedIds.push(existing.sessionId);
          alreadyArchivedIds.push(existing.sessionId);
          // Backfill missing metadata snapshot fields without altering original archivedAt
          let patched = false;
          for (const field of ['title', 'cwd', 'branch', 'model', 'updatedAt', 'createdAt']) {
            if (!existing[field] && rec[field]) {
              existing[field] = rec[field];
              patched = true;
            }
          }
          if (!existing.fileSize && rec.fileSize) {
            existing.fileSize = rec.fileSize;
            patched = true;
          }
          if (patched) mutated = true;
        } else {
          bucket[sidLower] = rec;
          archivedIds.push(rec.sessionId);
          newlyArchivedIds.push(rec.sessionId);
          mutated = true;
        }
      }

      if (mutated) {
        writeArchiveDocAtomic(paths, doc);
      }

      let archivedCount = 0;
      for (const [sidLower, entry] of Object.entries(bucket)) {
        if (excluded.has(sidLower)) continue;
        if (typeof countFilter === 'function' && !countFilter(entry, sidLower)) continue;
        archivedCount += 1;
      }

      return {
        scopeKey: normScope,
        archivedIds,
        newlyArchivedIds,
        alreadyArchivedIds,
        archivedCount,
        archivedAt: archivedAtIso,
      };
    },
    { stateDir },
  );
}

/**
 * Idempotently restores (unarchives) one or more external Codex sessions under a single `scopeKey`
 * inside APT's locked atomic store (never modifying `~/.codex/`).
 */
export function unarchiveExternalCodexSessionsInStore({
  scopeKey,
  sessionIds = [],
  excludeSessionIds = [],
  countFilter = null,
  stateDir = '',
} = {}) {
  const normScope = normalizeArchiveScopeKey(scopeKey);
  if (!normScope) {
    throw new Error('A valid non-wildcard project scopeKey is required to unarchive external Codex sessions.');
  }

  const excluded = new Set(
    (Array.isArray(excludeSessionIds) ? excludeSessionIds : [...(excludeSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const normalizedIds = [];
  const seen = new Set();
  for (const rawId of Array.isArray(sessionIds) ? sessionIds : []) {
    const clean = String(rawId || '').trim();
    if (!clean || !CODEX_SESSION_ID_RE.test(clean)) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    normalizedIds.push(clean);
  }

  return withArchiveFileLock(
    (paths) => {
      const doc = readArchiveDocFromValidatedFile(paths.archiveFile);
      const bucket = doc.scopes[normScope]?.sessions || Object.create(null);
      const unarchivedIds = [];
      const newlyUnarchivedIds = [];
      const alreadyUnarchivedIds = [];
      let mutated = false;

      for (const cleanId of normalizedIds) {
        const lower = cleanId.toLowerCase();
        const existing = bucket[lower];
        if (existing) {
          delete bucket[lower];
          unarchivedIds.push(existing.sessionId || cleanId);
          newlyUnarchivedIds.push(existing.sessionId || cleanId);
          mutated = true;
        } else {
          unarchivedIds.push(cleanId);
          alreadyUnarchivedIds.push(cleanId);
        }
      }

      if (mutated) {
        if (Object.keys(bucket).length === 0) {
          delete doc.scopes[normScope];
        }
        writeArchiveDocAtomic(paths, doc);
      }

      let archivedCount = 0;
      for (const [sidLower, entry] of Object.entries(bucket)) {
        if (excluded.has(sidLower)) continue;
        if (typeof countFilter === 'function' && !countFilter(entry, sidLower)) continue;
        archivedCount += 1;
      }

      return {
        scopeKey: normScope,
        unarchivedIds,
        newlyUnarchivedIds,
        alreadyUnarchivedIds,
        archivedCount,
      };
    },
    { stateDir },
  );
}
