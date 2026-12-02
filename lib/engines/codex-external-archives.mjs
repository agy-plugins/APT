import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  countExternalCodexArchivesByScope,
  DB_FILENAME,
  deleteExternalCodexArchivesInDb,
  openStoreDb,
  queryExternalArchivesByIds,
  queryExternalArchivesByScope,
  readExternalArchivesFromDb,
  runInWriteTransaction,
  upsertExternalCodexArchivesInDb,
} from '../db.mjs';
import { assertNotForbiddenHostStateDir, getStateDir } from '../ls-client.mjs';
import { CODEX_SESSION_ID_RE } from './codex-client.mjs';
import {
  isPathEqualOrDescendantCrossPlatform,
  normalizePathForProjectMatch,
} from './codex-external-sessions.mjs';

export const EXTERNAL_CODEX_ARCHIVES_FILENAME = 'external-codex-archives.json';

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/;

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
 * Returns the APT legacy state file path used for external Codex soft archives.
 */
export function getExternalCodexArchivesPath({ stateDir = '' } = {}) {
  const baseDir = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  return join(baseDir, EXTERNAL_CODEX_ARCHIVES_FILENAME);
}

function validateSafeStateFile(filePath, realStateDir, label, { ephemeralSidecar = false } = {}) {
  const lst = safeLstat(filePath);
  if (!lst) return false;
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Unsafe external Codex archive store (${label}): symbolic link or non-file detected.`);
  }
  let realFile = '';
  try {
    realFile = realpathSync(filePath);
  } catch (err) {
    const reLst = safeLstat(filePath);
    if (!reLst) return false;
    if (reLst.isSymbolicLink() || !reLst.isFile()) {
      throw new Error(`Unsafe external Codex archive store (${label}): symbolic link or non-file detected.`);
    }
    if (
      ephemeralSidecar &&
      (err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EBUSY')
    ) {
      return true;
    }
    throw new Error(`Unsafe external Codex archive store (${label}): path escapes APT state directory.`);
  }
  if (
    !realFile ||
    !isPathEqualOrDescendantCrossPlatform(realFile, realStateDir) ||
    !isPathEqualOrDescendantCrossPlatform(dirname(realFile), realStateDir)
  ) {
    throw new Error(`Unsafe external Codex archive store (${label}): path escapes APT state directory.`);
  }
  return true;
}

function resolveValidatedArchivePaths({ stateDir = '', createDirs = false } = {}) {
  const rawBase = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  assertNotForbiddenHostStateDir(rawBase, 'codex-external-archives');
  let baseLst = safeLstat(rawBase);
  if (!baseLst) {
    if (!createDirs) {
      return {
        exists: false,
        realStateDir: '',
        archiveFile: join(rawBase, EXTERNAL_CODEX_ARCHIVES_FILENAME),
        dbFile: join(rawBase, DB_FILENAME),
      };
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
  const dbFile = join(realStateDir, DB_FILENAME);
  const legacyExists = validateSafeStateFile(archiveFile, realStateDir, EXTERNAL_CODEX_ARCHIVES_FILENAME);
  const dbExists = validateSafeStateFile(dbFile, realStateDir, DB_FILENAME);
  validateSafeStateFile(join(realStateDir, `${DB_FILENAME}-wal`), realStateDir, `${DB_FILENAME}-wal`, { ephemeralSidecar: true });
  validateSafeStateFile(join(realStateDir, `${DB_FILENAME}-shm`), realStateDir, `${DB_FILENAME}-shm`, { ephemeralSidecar: true });

  return {
    exists: legacyExists || dbExists || existsSync(join(realStateDir, 'registry.json')),
    legacyExists,
    dbExists,
    realStateDir,
    archiveFile,
    dbFile,
  };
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

function rowToArchiveRecord(r) {
  return {
    sessionId: r.session_id,
    archivedAt: r.archived_at,
    title: r.title,
    cwd: r.cwd,
    branch: r.branch,
    model: r.model,
    matchedVia: r.matched_via === 'worktree' ? 'worktree' : 'repo',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    fileSize: Number(r.file_size) || 0,
    resumeCommand: r.resume_command || `codex resume ${r.session_id}`,
  };
}

/**
 * Reads the normalized external Codex soft-archive document from APT's SQLite store.
 */
export function readExternalCodexArchives({ stateDir = '' } = {}) {
  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: false });
  if (!paths.exists || !paths.realStateDir) {
    return { version: 1, scopes: Object.create(null) };
  }
  const db = openStoreDb(paths.realStateDir);
  return readExternalArchivesFromDb(db);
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
  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: false });
  if (!paths.exists || !paths.realStateDir) return out;

  const excluded = new Set(
    (Array.isArray(excludeSessionIds) ? excludeSessionIds : [...(excludeSessionIds || [])])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const db = openStoreDb(paths.realStateDir);
  const rows = queryExternalArchivesByScope(db, normScope);
  for (const row of rows) {
    if (UNSAFE_OBJECT_KEYS.has(row.session_id_lower)) continue;
    if (excluded.has(row.session_id_lower)) continue;
    out.set(row.session_id_lower, rowToArchiveRecord(row));
  }
  return out;
}

/**
 * Idempotently soft-archives one or more external Codex sessions under a single `scopeKey`
 * inside APT's SQLite WAL store (never modifying `~/.codex/`).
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

  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: true });
  const db = openStoreDb(paths.realStateDir);

  return runInWriteTransaction(db, (txDb) => {
    const hasCountFilter = typeof countFilter === 'function';
    const inputIds = normalizedInputs.map((r) => r.sessionId.toLowerCase());
    const existingRows = hasCountFilter
      ? queryExternalArchivesByScope(txDb, normScope)
      : queryExternalArchivesByIds(txDb, normScope, inputIds);
    const bucket = Object.create(null);
    for (const r of existingRows) {
      bucket[r.session_id_lower] = rowToArchiveRecord(r);
    }

    const archivedIds = [];
    const newlyArchivedIds = [];
    const alreadyArchivedIds = [];
    const toUpsert = [];

    for (const rec of normalizedInputs) {
      const sidLower = rec.sessionId.toLowerCase();
      const existing = bucket[sidLower];
      if (existing) {
        archivedIds.push(existing.sessionId);
        alreadyArchivedIds.push(existing.sessionId);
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
        if (patched) {
          toUpsert.push({ scopeKey: normScope, sessionIdLower: sidLower, record: existing });
        }
      } else {
        bucket[sidLower] = rec;
        toUpsert.push({ scopeKey: normScope, sessionIdLower: sidLower, record: rec });
        archivedIds.push(rec.sessionId);
        newlyArchivedIds.push(rec.sessionId);
      }
    }

    if (toUpsert.length > 0) {
      upsertExternalCodexArchivesInDb(txDb, toUpsert);
    }

    let archivedCount = 0;
    if (hasCountFilter) {
      for (const [sidLower, entry] of Object.entries(bucket)) {
        if (excluded.has(sidLower)) continue;
        if (!countFilter(entry, sidLower)) continue;
        archivedCount += 1;
      }
    } else {
      archivedCount = countExternalCodexArchivesByScope(txDb, normScope, {
        excludeSessionIds: excluded,
      });
    }

    return {
      scopeKey: normScope,
      archivedIds,
      newlyArchivedIds,
      alreadyArchivedIds,
      archivedCount,
      archivedAt: archivedAtIso,
    };
  });
}

/**
 * Idempotently restores (unarchives) one or more external Codex sessions under a single `scopeKey`
 * inside APT's SQLite WAL store (never modifying `~/.codex/`).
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

  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: true });
  const db = openStoreDb(paths.realStateDir);

  return runInWriteTransaction(db, (txDb) => {
    const hasCountFilter = typeof countFilter === 'function';
    const existingRows = hasCountFilter
      ? queryExternalArchivesByScope(txDb, normScope)
      : queryExternalArchivesByIds(
          txDb,
          normScope,
          normalizedIds.map((id) => id.toLowerCase()),
        );
    const bucket = Object.create(null);
    for (const r of existingRows) {
      bucket[r.session_id_lower] = rowToArchiveRecord(r);
    }

    const unarchivedIds = [];
    const newlyUnarchivedIds = [];
    const alreadyUnarchivedIds = [];
    const toDeleteLowers = [];

    for (const cleanId of normalizedIds) {
      const lower = cleanId.toLowerCase();
      const existing = bucket[lower];
      if (existing) {
        delete bucket[lower];
        toDeleteLowers.push(lower);
        unarchivedIds.push(existing.sessionId || cleanId);
        newlyUnarchivedIds.push(existing.sessionId || cleanId);
      } else {
        unarchivedIds.push(cleanId);
        alreadyUnarchivedIds.push(cleanId);
      }
    }

    if (toDeleteLowers.length > 0) {
      deleteExternalCodexArchivesInDb(txDb, [{ scopeKey: normScope, sessionIdLowers: toDeleteLowers }]);
    }

    let archivedCount = 0;
    if (hasCountFilter) {
      for (const [sidLower, entry] of Object.entries(bucket)) {
        if (excluded.has(sidLower)) continue;
        if (!countFilter(entry, sidLower)) continue;
        archivedCount += 1;
      }
    } else {
      archivedCount = countExternalCodexArchivesByScope(txDb, normScope, {
        excludeSessionIds: excluded,
      });
    }

    return {
      scopeKey: normScope,
      unarchivedIds,
      newlyUnarchivedIds,
      alreadyUnarchivedIds,
      archivedCount,
    };
  });
}
