import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  DB_FILENAME,
  deleteExternalCodexArchivesInDb,
  openStoreDb,
  queryExternalArchivesByScope,
  readExternalArchivesFromDb,
  runInWriteTransaction,
  upsertExternalCodexArchivesInDb,
} from '../db.mjs';
import { assertNotForbiddenHostStateDir, getStateDir } from '../ls-client.mjs';
import { CLAUDE_SESSION_ID_RE } from './claude-client.mjs';
import { CODEX_SESSION_ID_RE } from './codex-client.mjs';
import {
  isPathEqualOrDescendantCrossPlatform,
  normalizePathForProjectMatch,
} from './codex-external-sessions.mjs';

export const EXTERNAL_CODEX_ARCHIVES_FILENAME = 'external-codex-archives.json';
export const VALID_EXTERNAL_SESSION_ENGINES = Object.freeze(['codex', 'claude']);
export const CLAUDE_ARCHIVE_KEY_PREFIX = 'claude:';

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

/**
 * Strictly validates and normalizes an external session engine (`'codex'` or `'claude'`),
 * throwing fail-closed on empty, wildcard, or unsupported values.
 */
export function normalizeExternalSessionEngine(engine) {
  const s = typeof engine === 'string' ? engine.trim().toLowerCase() : '';
  if (s === 'codex') return 'codex';
  if (s === 'claude') return 'claude';
  throw new Error(`Unsupported external session engine "${String(engine ?? '')}". Expected "codex" or "claude".`);
}

function normalizeExternalSessionEngineFilter(engine = 'all') {
  if (engine === undefined || engine === null || engine === '') return 'all';
  if (typeof engine !== 'string') {
    throw new Error(`Unsupported external session engine filter "${String(engine)}".`);
  }
  const s = engine.trim().toLowerCase();
  if (!s || s === 'all') return 'all';
  if (s === 'codex' || s === 'claude') return s;
  throw new Error(`Unsupported external session engine filter "${engine}". Expected "all", "codex", or "claude".`);
}

function isValidSessionIdForEngine(engine, sessionId) {
  const clean = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!clean) return false;
  const lower = clean.toLowerCase();
  if (UNSAFE_OBJECT_KEYS.has(lower)) return false;
  if (engine === 'claude') {
    return CLAUDE_SESSION_ID_RE.test(clean) && !/^agent-/i.test(clean);
  }
  return CODEX_SESSION_ID_RE.test(clean);
}

/**
 * Encodes `(engine, sessionId)` into a collision-free `external_codex_archives.session_id_lower` key:
 * Codex uses bare `<sidLower>` (100% legacy compatible), Claude uses `claude:<sidLower>`.
 */
export function encodeExternalArchiveKey(engine, sessionId) {
  const eng = normalizeExternalSessionEngine(engine);
  const clean = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!isValidSessionIdForEngine(eng, clean)) {
    throw new Error(`Invalid ${eng} external session ID "${String(sessionId ?? '')}".`);
  }
  const sidLower = clean.toLowerCase();
  return eng === 'claude' ? `${CLAUDE_ARCHIVE_KEY_PREFIX}${sidLower}` : sidLower;
}

/**
 * Decodes an `external_codex_archives.session_id_lower` key back to `{ engine, sessionIdLower }`.
 */
export function decodeExternalArchiveKey(rawKey) {
  const raw = typeof rawKey === 'string' ? rawKey.trim().toLowerCase() : '';
  if (!raw) return { engine: '', sessionIdLower: '' };
  if (raw.startsWith(CLAUDE_ARCHIVE_KEY_PREFIX)) {
    const sidLower = raw.slice(CLAUDE_ARCHIVE_KEY_PREFIX.length);
    if (
      !sidLower ||
      UNSAFE_OBJECT_KEYS.has(sidLower) ||
      /^agent-/i.test(sidLower) ||
      !CLAUDE_SESSION_ID_RE.test(sidLower)
    ) {
      return { engine: '', sessionIdLower: '' };
    }
    return { engine: 'claude', sessionIdLower: sidLower };
  }
  if (UNSAFE_OBJECT_KEYS.has(raw) || !CODEX_SESSION_ID_RE.test(raw)) {
    return { engine: '', sessionIdLower: '' };
  }
  return { engine: 'codex', sessionIdLower: raw };
}

function defaultResumeCommandForEngine(engine, sessionId) {
  return engine === 'claude' ? `claude --resume ${sessionId}` : `codex resume ${sessionId}`;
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

function normalizeMultiEngineArchiveRecord(rawEntry) {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
    throw new Error('Archive entry must be an object.');
  }
  const engine = normalizeExternalSessionEngine(rawEntry.engine);
  const candidateSid = typeof rawEntry.sessionId === 'string' ? rawEntry.sessionId.trim() : '';
  if (!isValidSessionIdForEngine(engine, candidateSid)) {
    throw new Error(`Invalid ${engine} session ID "${String(rawEntry.sessionId ?? '')}".`);
  }
  const sidLower = candidateSid.toLowerCase();
  const dbKey = encodeExternalArchiveKey(engine, candidateSid);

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
    dbKey,
    compositeKey: `${engine}:${sidLower}`,
    sessionIdLower: sidLower,
    record: {
      engine,
      sessionId: candidateSid,
      compositeKey: `${engine}:${sidLower}`,
      archivedAt,
      title: sanitizeTextSingleLine(rawEntry.title || '', 160),
      cwd: sanitizeCwdValue(rawEntry.cwd || ''),
      branch: sanitizeTextSingleLine(rawEntry.branch || '', 120),
      model: sanitizeTextSingleLine(rawEntry.model || '', 120),
      matchedVia: rawEntry.matchedVia === 'worktree' ? 'worktree' : 'repo',
      createdAt,
      updatedAt,
      fileSize: Math.max(0, Number(rawEntry.fileSize) || 0),
      resumeCommand: defaultResumeCommandForEngine(engine, candidateSid),
    },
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

function rowToMultiEngineArchiveRecord(r) {
  const decoded = decodeExternalArchiveKey(r?.session_id_lower);
  if (!decoded.engine || !decoded.sessionIdLower) return null;
  const engine = decoded.engine;
  return {
    engine,
    sessionId: r.session_id,
    compositeKey: `${engine}:${decoded.sessionIdLower}`,
    archivedAt: r.archived_at,
    title: r.title,
    cwd: r.cwd,
    branch: r.branch,
    model: r.model,
    matchedVia: r.matched_via === 'worktree' ? 'worktree' : 'repo',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    fileSize: Number(r.file_size) || 0,
    resumeCommand: r.resume_command || defaultResumeCommandForEngine(engine, r.session_id),
  };
}

function buildExclusionChecker({
  excludeCompositeKeys = [],
  excludeCodexSessionIds = [],
  excludeClaudeSessionIds = [],
  excludeSessionIds = [],
} = {}) {
  const toLowerSet = (list) =>
    new Set(
      (Array.isArray(list) ? list : [...(list || [])])
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean),
    );
  const compSet = toLowerSet(excludeCompositeKeys);
  const codexSet = toLowerSet(excludeCodexSessionIds);
  const claudeSet = toLowerSet(excludeClaudeSessionIds);
  const anySet = toLowerSet(excludeSessionIds);

  return (engine, sidLower) => {
    if (!engine || !sidLower) return false;
    if (compSet.has(`${engine}:${sidLower}`)) return true;
    if (engine === 'codex' && codexSet.has(sidLower)) return true;
    if (engine === 'claude' && claudeSet.has(sidLower)) return true;
    if (anySet.has(sidLower)) return true;
    return false;
  };
}

/**
 * Reads only Codex (`engine === 'codex'`) soft-archive records from APT's SQLite store,
 * never exposing `claude:<sidLower>` namespaced records to legacy Codex-only callers.
 */
export function readExternalCodexArchives({ stateDir = '' } = {}) {
  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: false });
  if (!paths.exists || !paths.realStateDir) {
    return { version: 1, scopes: Object.create(null) };
  }
  const db = openStoreDb(paths.realStateDir);
  const rawDoc = readExternalArchivesFromDb(db);
  const scopes = Object.create(null);
  for (const [scopeKey, scopeVal] of Object.entries(rawDoc?.scopes || {})) {
    const sessions = Object.create(null);
    let count = 0;
    for (const [rawKey, rec] of Object.entries(scopeVal?.sessions || {})) {
      const decoded = decodeExternalArchiveKey(rawKey);
      if (decoded.engine !== 'codex' || !decoded.sessionIdLower) continue;
      sessions[decoded.sessionIdLower] = rec;
      count += 1;
    }
    if (count > 0) {
      scopes[scopeKey] = { sessions };
    }
  }
  return { version: 1, scopes };
}

export const readExternalCodexArchivesFromStore = readExternalCodexArchives;

/**
 * Reads multi-engine external session soft-archive records from APT's SQLite store,
 * optionally filtered by `engine: 'all' | 'codex' | 'claude'`.
 */
export function readExternalSessionArchivesFromStore({ stateDir = '', engine = 'all' } = {}) {
  const engineFilter = normalizeExternalSessionEngineFilter(engine);
  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: false });
  if (!paths.exists || !paths.realStateDir) {
    return { version: 1, scopes: Object.create(null) };
  }
  const db = openStoreDb(paths.realStateDir);
  const rawDoc = readExternalArchivesFromDb(db);
  const scopes = Object.create(null);
  for (const [scopeKey, scopeVal] of Object.entries(rawDoc?.scopes || {})) {
    const sessions = Object.create(null);
    let count = 0;
    for (const [rawKey, rec] of Object.entries(scopeVal?.sessions || {})) {
      const decoded = decodeExternalArchiveKey(rawKey);
      if (!decoded.engine || !decoded.sessionIdLower) continue;
      if (engineFilter !== 'all' && decoded.engine !== engineFilter) continue;
      const compKey = `${decoded.engine}:${decoded.sessionIdLower}`;
      sessions[compKey] = {
        ...rec,
        engine: decoded.engine,
        compositeKey: compKey,
        resumeCommand: rec.resumeCommand || defaultResumeCommandForEngine(decoded.engine, rec.sessionId),
      };
      count += 1;
    }
    if (count > 0) {
      scopes[scopeKey] = { sessions };
    }
  }
  return { version: 1, scopes };
}

/**
 * Lists soft-archived external Codex session metadata keyed by lowercase `sessionId`
 * for a single normalized `scopeKey` (never returning `claude:` records).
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
    const decoded = decodeExternalArchiveKey(row.session_id_lower);
    if (decoded.engine !== 'codex' || !decoded.sessionIdLower) continue;
    if (excluded.has(decoded.sessionIdLower)) continue;
    out.set(decoded.sessionIdLower, rowToArchiveRecord(row));
  }
  return out;
}

/**
 * Lists multi-engine soft-archived external session metadata keyed by `${engine}:${sidLower}`
 * for a single normalized `scopeKey`.
 */
export function listArchivedExternalSessions(
  scopeKey,
  {
    stateDir = '',
    engine = 'all',
    excludeCompositeKeys = [],
    excludeCodexSessionIds = [],
    excludeClaudeSessionIds = [],
    excludeSessionIds = [],
  } = {},
) {
  const engineFilter = normalizeExternalSessionEngineFilter(engine);
  const normScope = normalizeArchiveScopeKey(scopeKey);
  const out = new Map();
  if (!normScope) return out;
  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: false });
  if (!paths.exists || !paths.realStateDir) return out;

  const isExcluded = buildExclusionChecker({
    excludeCompositeKeys,
    excludeCodexSessionIds,
    excludeClaudeSessionIds,
    excludeSessionIds,
  });

  const db = openStoreDb(paths.realStateDir);
  const rows = queryExternalArchivesByScope(db, normScope);
  for (const row of rows) {
    const decoded = decodeExternalArchiveKey(row.session_id_lower);
    if (!decoded.engine || !decoded.sessionIdLower) continue;
    if (engineFilter !== 'all' && decoded.engine !== engineFilter) continue;
    if (isExcluded(decoded.engine, decoded.sessionIdLower)) continue;
    const rec = rowToMultiEngineArchiveRecord(row);
    if (rec) out.set(rec.compositeKey, rec);
  }
  return out;
}

/**
 * Idempotently soft-archives one or more external Codex sessions under a single `scopeKey`
 * inside APT's SQLite WAL store (never modifying `~/.codex/` or counting `claude:` records).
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
    const existingRows = queryExternalArchivesByScope(txDb, normScope);
    const bucket = Object.create(null);
    for (const r of existingRows) {
      const decoded = decodeExternalArchiveKey(r.session_id_lower);
      if (decoded.engine !== 'codex' || !decoded.sessionIdLower) continue;
      bucket[decoded.sessionIdLower] = rowToArchiveRecord(r);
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
    for (const [sidLower, entry] of Object.entries(bucket)) {
      if (excluded.has(sidLower)) continue;
      if (hasCountFilter && !countFilter(entry, sidLower)) continue;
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
  });
}

/**
 * Idempotently restores (unarchives) one or more external Codex sessions under a single `scopeKey`
 * inside APT's SQLite WAL store (never modifying `~/.codex/` or deleting/counting `claude:` records).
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
    const existingRows = queryExternalArchivesByScope(txDb, normScope);
    const bucket = Object.create(null);
    for (const r of existingRows) {
      const decoded = decodeExternalArchiveKey(r.session_id_lower);
      if (decoded.engine !== 'codex' || !decoded.sessionIdLower) continue;
      bucket[decoded.sessionIdLower] = rowToArchiveRecord(r);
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
    for (const [sidLower, entry] of Object.entries(bucket)) {
      if (excluded.has(sidLower)) continue;
      if (hasCountFilter && !countFilter(entry, sidLower)) continue;
      archivedCount += 1;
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

function summarizeBucketCounts(bucket, isExcluded, countFilter, countEngineFilter = 'all') {
  const hasCountFilter = typeof countFilter === 'function';
  const engineCounts = { codex: 0, claude: 0 };
  for (const { dbKey, sidLower, record } of bucket.values()) {
    if (isExcluded(record.engine, sidLower)) continue;
    if (hasCountFilter && !countFilter(record, dbKey)) continue;
    if (record.engine === 'codex' || record.engine === 'claude') {
      engineCounts[record.engine] += 1;
    }
  }
  const archivedCount =
    countEngineFilter === 'codex'
      ? engineCounts.codex
      : countEngineFilter === 'claude'
        ? engineCounts.claude
        : engineCounts.codex + engineCounts.claude;
  return { archivedCount, engineCounts };
}

/**
 * Idempotently soft-archives one or more external Codex or Claude Code sessions
 * under `scopeKey` inside APT's existing SQLite `external_codex_archives` table (zero schema bump).
 */
export function archiveExternalSessionsInStore({
  scopeKey,
  entries = [],
  excludeCompositeKeys = [],
  excludeCodexSessionIds = [],
  excludeClaudeSessionIds = [],
  excludeSessionIds = [],
  countFilter = null,
  countEngine = 'all',
  stateDir = '',
  nowFn = () => new Date().toISOString(),
} = {}) {
  const normScope = normalizeArchiveScopeKey(scopeKey);
  if (!normScope) {
    throw new Error('A valid non-wildcard project scopeKey is required to archive external sessions.');
  }
  const countEngineFilter = normalizeExternalSessionEngineFilter(countEngine);
  const isExcluded = buildExclusionChecker({
    excludeCompositeKeys,
    excludeCodexSessionIds,
    excludeClaudeSessionIds,
    excludeSessionIds,
  });

  const archivedAtIso = String(nowFn() || new Date().toISOString());
  const normalizedInputs = [];
  const seenComp = new Set();
  for (const raw of Array.isArray(entries) ? entries : []) {
    const normalized = normalizeMultiEngineArchiveRecord({
      ...raw,
      archivedAt: raw?.archivedAt || archivedAtIso,
    });
    if (seenComp.has(normalized.compositeKey)) continue;
    seenComp.add(normalized.compositeKey);
    normalizedInputs.push(normalized);
  }

  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: true });
  const db = openStoreDb(paths.realStateDir);

  return runInWriteTransaction(db, (txDb) => {
    const existingRows = queryExternalArchivesByScope(txDb, normScope);
    const bucket = new Map();
    for (const r of existingRows) {
      const decoded = decodeExternalArchiveKey(r.session_id_lower);
      const rec = rowToMultiEngineArchiveRecord(r);
      if (!rec || !decoded.sessionIdLower) continue;
      bucket.set(rec.compositeKey, {
        dbKey: r.session_id_lower,
        sidLower: decoded.sessionIdLower,
        record: rec,
      });
    }

    const archivedItems = [];
    const newlyArchivedItems = [];
    const alreadyArchivedItems = [];
    const archivedIds = [];
    const newlyArchivedIds = [];
    const alreadyArchivedIds = [];
    const toUpsert = [];

    for (const item of normalizedInputs) {
      const existingWrap = bucket.get(item.compositeKey);
      if (existingWrap) {
        const existing = existingWrap.record;
        const descriptor = {
          engine: existing.engine,
          sessionId: existing.sessionId,
          compositeKey: existing.compositeKey,
        };
        archivedItems.push(descriptor);
        alreadyArchivedItems.push(descriptor);
        archivedIds.push(existing.sessionId);
        alreadyArchivedIds.push(existing.sessionId);

        let patched = false;
        for (const field of ['title', 'cwd', 'branch', 'model', 'updatedAt', 'createdAt']) {
          if (!existing[field] && item.record[field]) {
            existing[field] = item.record[field];
            patched = true;
          }
        }
        if (!existing.fileSize && item.record.fileSize) {
          existing.fileSize = item.record.fileSize;
          patched = true;
        }
        if (patched) {
          toUpsert.push({
            scopeKey: normScope,
            sessionIdLower: existingWrap.dbKey,
            record: existing,
          });
        }
      } else {
        bucket.set(item.compositeKey, {
          dbKey: item.dbKey,
          sidLower: item.sessionIdLower,
          record: item.record,
        });
        toUpsert.push({
          scopeKey: normScope,
          sessionIdLower: item.dbKey,
          record: item.record,
        });
        const descriptor = {
          engine: item.record.engine,
          sessionId: item.record.sessionId,
          compositeKey: item.compositeKey,
        };
        archivedItems.push(descriptor);
        newlyArchivedItems.push(descriptor);
        archivedIds.push(item.record.sessionId);
        newlyArchivedIds.push(item.record.sessionId);
      }
    }

    if (toUpsert.length > 0) {
      upsertExternalCodexArchivesInDb(txDb, toUpsert);
    }

    const { archivedCount, engineCounts } = summarizeBucketCounts(
      bucket,
      isExcluded,
      countFilter,
      countEngineFilter,
    );

    return {
      scopeKey: normScope,
      archivedItems,
      newlyArchivedItems,
      alreadyArchivedItems,
      archivedIds,
      newlyArchivedIds,
      alreadyArchivedIds,
      archivedCount,
      engineCounts,
      archivedAt: archivedAtIso,
    };
  });
}

/**
 * Idempotently restores (unarchives) one or more external Codex or Claude Code sessions
 * under `scopeKey` inside APT's SQLite WAL store.
 */
export function unarchiveExternalSessionsInStore({
  scopeKey,
  items = [],
  excludeCompositeKeys = [],
  excludeCodexSessionIds = [],
  excludeClaudeSessionIds = [],
  excludeSessionIds = [],
  countFilter = null,
  countEngine = 'all',
  stateDir = '',
} = {}) {
  const normScope = normalizeArchiveScopeKey(scopeKey);
  if (!normScope) {
    throw new Error('A valid non-wildcard project scopeKey is required to unarchive external sessions.');
  }
  const countEngineFilter = normalizeExternalSessionEngineFilter(countEngine);
  const isExcluded = buildExclusionChecker({
    excludeCompositeKeys,
    excludeCodexSessionIds,
    excludeClaudeSessionIds,
    excludeSessionIds,
  });

  const normalizedItems = [];
  const seenComp = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Unarchive item must be an object with { engine, sessionId }.');
    }
    const engine = normalizeExternalSessionEngine(raw.engine);
    const cleanSid = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
    if (!isValidSessionIdForEngine(engine, cleanSid)) {
      throw new Error(`Invalid ${engine} session ID "${String(raw.sessionId ?? '')}".`);
    }
    const sidLower = cleanSid.toLowerCase();
    const compositeKey = `${engine}:${sidLower}`;
    if (seenComp.has(compositeKey)) continue;
    seenComp.add(compositeKey);
    normalizedItems.push({
      engine,
      sessionId: cleanSid,
      sidLower,
      compositeKey,
      dbKey: encodeExternalArchiveKey(engine, cleanSid),
    });
  }

  const paths = resolveValidatedArchivePaths({ stateDir, createDirs: true });
  const db = openStoreDb(paths.realStateDir);

  return runInWriteTransaction(db, (txDb) => {
    const existingRows = queryExternalArchivesByScope(txDb, normScope);
    const bucket = new Map();
    for (const r of existingRows) {
      const decoded = decodeExternalArchiveKey(r.session_id_lower);
      const rec = rowToMultiEngineArchiveRecord(r);
      if (!rec || !decoded.sessionIdLower) continue;
      bucket.set(rec.compositeKey, {
        dbKey: r.session_id_lower,
        sidLower: decoded.sessionIdLower,
        record: rec,
      });
    }

    const unarchivedItems = [];
    const newlyUnarchivedItems = [];
    const alreadyUnarchivedItems = [];
    const unarchivedIds = [];
    const newlyUnarchivedIds = [];
    const alreadyUnarchivedIds = [];
    const toDeleteDbKeys = [];

    for (const item of normalizedItems) {
      const existingWrap = bucket.get(item.compositeKey);
      if (existingWrap) {
        const existing = existingWrap.record;
        const sid = existing.sessionId || item.sessionId;
        const descriptor = {
          engine: item.engine,
          sessionId: sid,
          compositeKey: item.compositeKey,
        };
        bucket.delete(item.compositeKey);
        toDeleteDbKeys.push(existingWrap.dbKey);
        unarchivedItems.push(descriptor);
        newlyUnarchivedItems.push(descriptor);
        unarchivedIds.push(sid);
        newlyUnarchivedIds.push(sid);
      } else {
        const descriptor = {
          engine: item.engine,
          sessionId: item.sessionId,
          compositeKey: item.compositeKey,
        };
        unarchivedItems.push(descriptor);
        alreadyUnarchivedItems.push(descriptor);
        unarchivedIds.push(item.sessionId);
        alreadyUnarchivedIds.push(item.sessionId);
      }
    }

    if (toDeleteDbKeys.length > 0) {
      deleteExternalCodexArchivesInDb(txDb, [{ scopeKey: normScope, sessionIdLowers: toDeleteDbKeys }]);
    }

    const { archivedCount, engineCounts } = summarizeBucketCounts(
      bucket,
      isExcluded,
      countFilter,
      countEngineFilter,
    );

    return {
      scopeKey: normScope,
      unarchivedItems,
      newlyUnarchivedItems,
      alreadyUnarchivedItems,
      unarchivedIds,
      newlyUnarchivedIds,
      alreadyUnarchivedIds,
      archivedCount,
      engineCounts,
    };
  });
}
