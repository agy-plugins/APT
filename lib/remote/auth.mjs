import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { getDatabaseSyncClass } from '../db.mjs';
import { assertNotForbiddenHostStateDir, getStateDir } from '../ls-client.mjs';

export const REMOTE_AUTH_DIRNAME = 'apt-remote';
export const REMOTE_AUTH_DB_FILENAME = 'auth.db';
export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_DEVICE_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const DEFAULT_LAST_SEEN_THROTTLE_MS = 60 * 1000;
export const MAX_SHORT_CODE_ATTEMPTS = 5;
export const VALID_REMOTE_ROLES = new Set(['control', 'readonly']);
export const SHORT_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

const BUSY_TIMEOUT_MS = 5000;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const DEVICE_TOKEN_RE = /^aptr_[A-Za-z0-9_-]{24,128}$/;
const PAIR_TOKEN_RE = /^[A-Za-z0-9_-]{24,128}$/;
const SHORT_CODE_ALLOWED_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/;

function safeLstat(targetPath) {
  if (!targetPath) return null;
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function isSameOrDescendantPath(basePath, candidatePath) {
  const base = resolve(basePath);
  const cand = resolve(candidatePath);
  if (process.platform === 'win32') {
    const bl = base.toLowerCase();
    const cl = cand.toLowerCase();
    return cl === bl || cl.startsWith(`${bl}${bl.endsWith('\\') ? '' : '\\'}`);
  }
  return cand === base || cand.startsWith(`${base}${base.endsWith('/') ? '' : '/'}`);
}

function sanitizeLabel(raw, maxLen = 80, fallback = '') {
  const cleaned = String(raw ?? '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\u00b7+/g, '-')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

function tryChmod(targetPath, mode) {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Windows ACLs may ignore POSIX group/other bits
  }
}

function constantTimeHexEqual(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(aHex) || !/^[0-9a-f]{64}$/i.test(bHex)) return false;
  const bufA = Buffer.from(aHex.toLowerCase(), 'hex');
  const bufB = Buffer.from(bHex.toLowerCase(), 'hex');
  if (bufA.length !== 32 || bufB.length !== 32) return false;
  return timingSafeEqual(bufA, bufB);
}

function constantTimeUtf8Equal(aStr, bStr) {
  const bufA = Buffer.from(String(aStr ?? ''), 'utf8');
  const bufB = Buffer.from(String(bStr ?? ''), 'utf8');
  const maxLen = Math.max(bufA.length, bufB.length, 32);
  const padA = Buffer.alloc(maxLen);
  const padB = Buffer.alloc(maxLen);
  bufA.copy(padA);
  bufB.copy(padB);
  const eq = timingSafeEqual(padA, padB);
  return eq && bufA.length === bufB.length && bufA.length > 0;
}

function hashSecretWithPepper(pepperBuf, secret) {
  return createHash('sha256')
    .update(pepperBuf)
    .update(Buffer.from(String(secret ?? ''), 'utf8'))
    .digest('hex');
}

function deriveCsrfFromTokenHash(pepperBuf, tokenHash) {
  return createHmac('sha256', pepperBuf)
    .update(`csrf:${String(tokenHash || '')}`)
    .digest('hex');
}

export function normalizeShortCodeInput(rawCode) {
  return String(rawCode ?? '')
    .replace(/[\s-]+/g, '')
    .trim()
    .toUpperCase();
}

function generateShortCode() {
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += SHORT_CODE_ALPHABET[bytes[i] % SHORT_CODE_ALPHABET.length];
  }
  return out;
}

/**
 * Resolves the default auth SQLite path `<stateDir>/apt-remote/auth.db`.
 */
export function getRemoteAuthDbPath(stateDir = '') {
  const base = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  assertNotForbiddenHostStateDir(base, 'remote-auth:getRemoteAuthDbPath');
  return join(base, REMOTE_AUTH_DIRNAME, REMOTE_AUTH_DB_FILENAME);
}

export function getRemotePepperFilePath(authDbPath) {
  const cleanDb = String(authDbPath || '').trim();
  if (!cleanDb) return '';
  return `${cleanDb}.pepper`;
}

function assertNoSymlinkAncestorChain(targetDir, label = 'remote storage') {
  let cur = resolve(targetDir);
  while (cur) {
    const lst = safeLstat(cur);
    if (lst) {
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new Error(
          `Unsafe ${label} ancestor path (${cur}): symbolic link or non-directory detected.`,
        );
      }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
}

function readRegularFileNoFollow(filePath) {
  const lst = safeLstat(filePath);
  if (!lst) return null;
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Unsafe remote auth file (${basename(filePath)}): symbolic link or non-file detected.`);
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(filePath, flags);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function writeNewSecretFileNoFollow(filePath, content) {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(filePath, flags, 0o600);
  try {
    writeSync(fd, content, 0, 'utf8');
  } finally {
    closeSync(fd);
  }
  tryChmod(filePath, 0o600);
}

/**
 * Validates that auth database directory (including every existing ancestor up to root)
 * and SQLite/pepper files are not symlinks and stay inside the canonical storage directory.
 */
export function validateRemoteAuthStoragePaths(authDbPath, { createDir = true } = {}) {
  const resolvedDbPath = resolve(String(authDbPath || '').trim());
  if (!resolvedDbPath) {
    throw new Error('Remote auth database path is required.');
  }
  const dbDir = dirname(resolvedDbPath);
  const dbFilename = basename(resolvedDbPath);
  assertNotForbiddenHostStateDir(dbDir, 'remote-auth:validatePaths');

  assertNoSymlinkAncestorChain(dbDir, 'remote auth');

  let dirLst = safeLstat(dbDir);
  if (!dirLst) {
    if (!createDir) {
      return { exists: false, dbDir, realDbDir: '', dbPath: resolvedDbPath };
    }
    mkdirSync(dbDir, { recursive: true, mode: 0o700 });
    tryChmod(dbDir, 0o700);
    assertNoSymlinkAncestorChain(dbDir, 'remote auth');
    dirLst = safeLstat(dbDir);
  }
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new Error('Unsafe remote auth directory: symbolic link or non-directory detected.');
  }
  tryChmod(dbDir, 0o700);

  const realDbDir = realpathSync(dbDir);
  const canonicalDbPath = join(realDbDir, dbFilename);

  for (const suffix of ['', '-wal', '-shm', '-journal', '.pepper']) {
    const candidate = `${canonicalDbPath}${suffix}`;
    const lst = safeLstat(candidate);
    if (!lst) continue;
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Unsafe remote auth file (${dbFilename}${suffix}): symbolic link or non-file detected.`);
    }
    const realFile = realpathSync(candidate);
    if (!isSameOrDescendantPath(realDbDir, dirname(realFile))) {
      throw new Error(`Unsafe remote auth file (${dbFilename}${suffix}): path escapes storage directory.`);
    }
  }

  return {
    exists: Boolean(safeLstat(canonicalDbPath)),
    dbDir,
    realDbDir,
    dbPath: canonicalDbPath,
    pepperPath: getRemotePepperFilePath(canonicalDbPath),
  };
}

/**
 * Resolves the hard-isolated session cookie policy for the configured static public origin.
 * Plain HTTP is rejected Fail-Closed unless it is explicitly loopback with `allowInsecureLoopbackHttp: true`.
 */
export function resolveCookiePolicy({ publicOrigin = '', allowInsecureLoopbackHttp = false } = {}) {
  const rawOrigin = String(publicOrigin || '').trim();
  if (!rawOrigin) {
    throw new Error('publicOrigin is required to resolve remote cookie policy (fail-closed).');
  }
  let parsed;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error(`Invalid publicOrigin "${rawOrigin}": expected a valid http(s) origin URL.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid publicOrigin: credentials in URL are forbidden.');
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('Invalid publicOrigin: must be a bare origin without path, query, or hash.');
  }
  if (parsed.protocol === 'https:') {
    return Object.freeze({
      origin: parsed.origin,
      protocol: 'https:',
      cookieName: '__Host-apt_remote_sid',
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      isInsecureLoopback: false,
    });
  }
  if (parsed.protocol === 'http:') {
    const hostLower = String(parsed.hostname || '').toLowerCase();
    const isLoopback = hostLower === '127.0.0.1' || hostLower === 'localhost' || hostLower === '[::1]' || hostLower === '::1';
    if (!isLoopback || allowInsecureLoopbackHttp !== true) {
      throw new Error(
        `Refusing insecure HTTP publicOrigin "${parsed.origin}" (only HTTPS or explicit loopback HTTP with allowInsecureLoopbackHttp=true is permitted).`,
      );
    }
    return Object.freeze({
      origin: parsed.origin,
      protocol: 'http:',
      cookieName: 'apt_remote_sid',
      secure: false,
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      isInsecureLoopback: true,
    });
  }
  throw new Error(`Unsupported publicOrigin protocol "${parsed.protocol}": expected https: or loopback http:.`);
}

export function formatSessionCookie(cookiePolicy, rawToken, { maxAgeSec = 30 * 24 * 3600 } = {}) {
  if (!cookiePolicy || !cookiePolicy.cookieName) {
    throw new Error('Valid cookiePolicy is required to format session cookie.');
  }
  const cleanToken = String(rawToken || '').trim();
  if (!DEVICE_TOKEN_RE.test(cleanToken)) {
    throw new Error('Invalid session token format.');
  }
  const age = Math.max(60, Math.floor(Number(maxAgeSec) || 30 * 24 * 3600));
  const parts = [
    `${cookiePolicy.cookieName}=${cleanToken}`,
    `Path=${cookiePolicy.path || '/'}`,
    'HttpOnly',
    `SameSite=${cookiePolicy.sameSite || 'Strict'}`,
    `Max-Age=${age}`,
  ];
  if (cookiePolicy.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function formatClearSessionCookie(cookiePolicy) {
  if (!cookiePolicy || !cookiePolicy.cookieName) {
    throw new Error('Valid cookiePolicy is required to clear session cookie.');
  }
  const parts = [
    `${cookiePolicy.cookieName}=`,
    `Path=${cookiePolicy.path || '/'}`,
    'HttpOnly',
    `SameSite=${cookiePolicy.sameSite || 'Strict'}`,
    'Max-Age=0',
  ];
  if (cookiePolicy.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function parseExactCookieValue(cookieHeader, targetName) {
  const rawHeader = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : String(cookieHeader || '');
  if (!rawHeader || !targetName) return '';
  const matches = [];
  for (const part of rawHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name === targetName) {
      matches.push(part.slice(eqIdx + 1).trim());
    }
  }
  // Reject cookie tossing with duplicate cookie names
  if (matches.length !== 1) return '';
  return matches[0];
}

export function hasAuthCredentialsInHeaders(req, cookiePolicy) {
  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  const hasAuthHeader =
    Object.prototype.hasOwnProperty.call(headers, 'authorization') &&
    headers.authorization !== undefined;
  if (hasAuthHeader) return true;
  if (cookiePolicy?.cookieName) {
    return Boolean(parseExactCookieValue(headers.cookie, cookiePolicy.cookieName));
  }
  return false;
}

function sanitizeDeviceRow(row, nowMs = Date.now()) {
  if (!row) return null;
  const expiresAtMs = Number(row.expires_at) || 0;
  return {
    id: row.id,
    name: row.name,
    platform: row.platform || '',
    role: row.role,
    createdAt: row.created_at,
    expiresAt: expiresAtMs > 0 ? new Date(expiresAtMs).toISOString() : null,
    expiresAtMs,
    isExpired: expiresAtMs > 0 ? nowMs >= expiresAtMs : false,
    lastSeenAt: row.last_seen_at || '',
    lastIp: row.last_ip || '',
    revokedAt: row.revoked_at || null,
    isRevoked: Boolean(row.revoked_at),
    userAgent: row.user_agent || '',
  };
}

const AUTH_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS auth_meta (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS devices (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    platform      TEXT NOT NULL DEFAULT '',
    role          TEXT NOT NULL CHECK (role IN ('control', 'readonly')),
    token_hash    TEXT NOT NULL UNIQUE,
    created_at    TEXT NOT NULL,
    expires_at    INTEGER NOT NULL DEFAULT 0,
    last_seen_at  TEXT NOT NULL DEFAULT '',
    last_ip       TEXT NOT NULL DEFAULT '',
    revoked_at    TEXT,
    user_agent    TEXT NOT NULL DEFAULT ''
  );`,
  `CREATE INDEX IF NOT EXISTS idx_devices_token_hash ON devices(token_hash);`,
  `CREATE TABLE IF NOT EXISTS pairing_sessions (
    id                         TEXT PRIMARY KEY,
    token_hash                 TEXT NOT NULL UNIQUE,
    short_code_hash            TEXT NOT NULL DEFAULT '',
    short_code_failed_attempts INTEGER NOT NULL DEFAULT 0,
    short_code_locked_at       TEXT,
    role                       TEXT NOT NULL CHECK (role IN ('control', 'readonly')),
    host_name                  TEXT NOT NULL DEFAULT '',
    origin                     TEXT NOT NULL DEFAULT '',
    api_rev                    INTEGER NOT NULL DEFAULT 0,
    created_at                 TEXT NOT NULL,
    expires_at                 INTEGER NOT NULL,
    used_at                    TEXT,
    used_by_device_id          TEXT NOT NULL DEFAULT ''
  );`,
  `CREATE INDEX IF NOT EXISTS idx_pairing_token_hash ON pairing_sessions(token_hash);`,
  `CREATE INDEX IF NOT EXISTS idx_pairing_expires_at ON pairing_sessions(expires_at);`,
];

/**
 * Creates or opens the isolated remote authentication store (`auth.db`).
 */
export function createRemoteAuthStore({
  authDbPath = '',
  stateDir = '',
  lastSeenThrottleMs = DEFAULT_LAST_SEEN_THROTTLE_MS,
  deviceTokenTtlMs = DEFAULT_DEVICE_TOKEN_TTL_MS,
  nowFn = Date.now,
} = {}) {
  const effDeviceTokenTtlMs = Math.max(
    1000,
    Math.floor(Number(deviceTokenTtlMs) || DEFAULT_DEVICE_TOKEN_TTL_MS),
  );
  const targetPath = String(authDbPath || '').trim()
    ? resolve(String(authDbPath).trim())
    : getRemoteAuthDbPath(stateDir);
  const { dbPath, pepperPath } = validateRemoteAuthStoragePaths(targetPath, { createDir: true });

  const DatabaseSync = getDatabaseSyncClass();
  const db = new DatabaseSync(dbPath);
  let closed = false;

  const enforceFilePermissions = () => {
    for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, pepperPath]) {
      if (safeLstat(candidate)) tryChmod(candidate, 0o600);
    }
  };

  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA temp_store = MEMORY;');
    for (const ddl of AUTH_SCHEMA_SQL) {
      db.exec(ddl);
    }
    const cols = db.prepare('PRAGMA table_info(devices)').all();
    if (!cols.some((c) => c && c.name === 'expires_at')) {
      db.exec('ALTER TABLE devices ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_devices_expires_at ON devices(expires_at);');
    enforceFilePermissions();
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close error on init failure
    }
    throw err;
  }

  function ensureOpen() {
    if (closed) {
      throw new Error('Remote auth store is closed.');
    }
  }

  function runWriteTx(fn) {
    ensureOpen();
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      db.exec('COMMIT;');
      enforceFilePermissions();
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback error
      }
      throw err;
    }
  }

  // Persist server pepper in an isolated 0o600 key file separate from auth.db
  // (smoothly migrating any legacy auth_meta pepper and removing it from auth.db).
  const pepperHex = runWriteTx(() => {
    validateRemoteAuthStoragePaths(dbPath, { createDir: false });
    const existingRaw = readRegularFileNoFollow(pepperPath);
    if (existingRaw !== null) {
      const trimmed = existingRaw.trim();
      if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
        throw new Error('Corrupted remote auth server pepper file.');
      }
      try {
        db.prepare('DELETE FROM auth_meta WHERE key = ?').run('pepper');
      } catch {
        // Best-effort scrub of any legacy SQLite copy
      }
      return trimmed.toLowerCase();
    }

    const legacy = db.prepare('SELECT value FROM auth_meta WHERE key = ?').get('pepper');
    const candidateHex =
      legacy?.value && /^[0-9a-f]{64}$/i.test(legacy.value)
        ? legacy.value.toLowerCase()
        : randomBytes(32).toString('hex');

    try {
      writeNewSecretFileNoFollow(pepperPath, `${candidateHex}\n`);
    } catch (writeErr) {
      if (writeErr?.code !== 'EEXIST') {
        throw writeErr;
      }
    }
    const storedRaw = readRegularFileNoFollow(pepperPath);
    const storedHex = String(storedRaw || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(storedHex)) {
      throw new Error('Failed to initialize remote auth server pepper file.');
    }
    if (legacy) {
      db.prepare('DELETE FROM auth_meta WHERE key = ?').run('pepper');
    }
    return storedHex;
  });
  const pepperBuf = Buffer.from(pepperHex, 'hex');

  const stmtInsertPairing = db.prepare(
    `INSERT INTO pairing_sessions (
      id, token_hash, short_code_hash, short_code_failed_attempts, short_code_locked_at,
      role, host_name, origin, api_rev, created_at, expires_at, used_at, used_by_device_id
    ) VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, NULL, '')`,
  );
  const stmtGetPairingByTokenHash = db.prepare(
    'SELECT * FROM pairing_sessions WHERE token_hash = ? LIMIT 1',
  );
  const stmtGetPairingById = db.prepare(
    'SELECT * FROM pairing_sessions WHERE id = ? LIMIT 1',
  );
  const stmtGetActiveShortCodePairings = db.prepare(
    `SELECT * FROM pairing_sessions
     WHERE used_at IS NULL AND expires_at > ? AND short_code_hash != ''`,
  );
  const stmtConsumePairing = db.prepare(
    `UPDATE pairing_sessions
     SET used_at = ?, used_by_device_id = ?
     WHERE id = ? AND used_at IS NULL AND expires_at > ?`,
  );
  const stmtConsumeShortCodePairing = db.prepare(
    `UPDATE pairing_sessions
     SET used_at = ?, used_by_device_id = ?
     WHERE id = ? AND used_at IS NULL AND expires_at > ? AND short_code_locked_at IS NULL`,
  );
  const stmtBumpShortCodeFailure = db.prepare(
    `UPDATE pairing_sessions
     SET short_code_failed_attempts = ?, short_code_locked_at = ?
     WHERE id = ? AND used_at IS NULL`,
  );
  const stmtInsertDevice = db.prepare(
    `INSERT INTO devices (
      id, name, platform, role, token_hash, created_at, expires_at, last_seen_at, last_ip, revoked_at, user_agent
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, NULL, ?)`,
  );
  const stmtGetDeviceByTokenHash = db.prepare(
    'SELECT * FROM devices WHERE token_hash = ? LIMIT 1',
  );
  const stmtGetDeviceById = db.prepare(
    'SELECT * FROM devices WHERE id = ? LIMIT 1',
  );
  const stmtListDevices = db.prepare(
    'SELECT * FROM devices ORDER BY created_at DESC',
  );
  const stmtUpdateLastSeen = db.prepare(
    'UPDATE devices SET last_seen_at = ?, last_ip = ? WHERE id = ? AND revoked_at IS NULL',
  );
  const stmtRevokeDevice = db.prepare(
    'UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
  );
  const stmtRevokeAllExcept = db.prepare(
    'UPDATE devices SET revoked_at = ? WHERE revoked_at IS NULL AND id != ?',
  );
  const stmtRevokeAll = db.prepare(
    'UPDATE devices SET revoked_at = ? WHERE revoked_at IS NULL',
  );

  function createPairingSession({
    hostName = '',
    origin = '',
    apiRev = 41,
    role = 'control',
    ttlMs = DEFAULT_PAIRING_TTL_MS,
    enableShortCode = false,
  } = {}) {
    ensureOpen();
    if (!VALID_REMOTE_ROLES.has(role)) {
      throw new Error(`Invalid pairing role "${role}": expected "control" or "readonly".`);
    }
    const cleanOrigin = String(origin || '').trim().replace(/\/+$/, '');
    if (!cleanOrigin) {
      throw new Error('origin is required for createPairingSession.');
    }
    let parsedOrigin;
    try {
      parsedOrigin = new URL(cleanOrigin);
    } catch {
      throw new Error(`Invalid pairing origin "${cleanOrigin}".`);
    }
    const normOrigin = parsedOrigin.origin;
    const cleanHostName = sanitizeLabel(hostName, 80, parsedOrigin.hostname || 'APT Host');
    const effApiRev = Math.max(1, Math.floor(Number(apiRev) || 41));
    const effTtlMs = Math.max(1000, Math.floor(Number(ttlMs) || DEFAULT_PAIRING_TTL_MS));
    const nowMs = Number(nowFn());
    const createdAtIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + effTtlMs;
    const expiresAtIso = new Date(expiresAtMs).toISOString();

    const pairId = `pair_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const pairToken = randomBytes(32).toString('base64url');
    const tokenHash = hashSecretWithPepper(pepperBuf, pairToken);

    let shortCode;
    let shortCodeHash = '';
    if (enableShortCode) {
      shortCode = generateShortCode();
      shortCodeHash = hashSecretWithPepper(pepperBuf, `short:${shortCode}`);
    }

    runWriteTx(() => {
      stmtInsertPairing.run(
        pairId,
        tokenHash,
        shortCodeHash,
        role,
        cleanHostName,
        normOrigin,
        effApiRev,
        createdAtIso,
        expiresAtMs,
      );
    });

    const pairUrl = `${normOrigin}/_r/pair#p=${pairToken}`;
    const qrPayload = {
      v: 1,
      hostName: cleanHostName,
      origin: normOrigin,
      pairToken,
      apiRev: effApiRev,
    };

    return {
      pairId,
      pairToken,
      role,
      expiresAt: expiresAtIso,
      expiresAtMs,
      ...(shortCode ? { shortCode } : {}),
      pairUrl,
      qrPayload,
      qrPayloadJson: JSON.stringify(qrPayload),
    };
  }

  function issueDeviceRowTx({ role, deviceName, platform, userAgent, remoteIp, nowMs }) {
    const deviceId = `dev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const rawToken = `aptr_${randomBytes(32).toString('base64url')}`;
    const tokenHash = hashSecretWithPepper(pepperBuf, rawToken);
    const createdAtIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + effDeviceTokenTtlMs;
    const cleanName = sanitizeLabel(deviceName, 80, 'Remote Device');
    const cleanPlatform = sanitizeLabel(platform, 40, '');
    const cleanUa = sanitizeLabel(userAgent, 240, '');
    const cleanIp = sanitizeLabel(remoteIp, 64, '');

    stmtInsertDevice.run(
      deviceId,
      cleanName,
      cleanPlatform,
      role,
      tokenHash,
      createdAtIso,
      expiresAtMs,
      cleanIp,
      cleanUa,
    );

    const deviceRow = stmtGetDeviceById.get(deviceId);
    const csrfToken = deriveCsrfFromTokenHash(pepperBuf, tokenHash);
    return {
      rawToken,
      csrfToken,
      device: sanitizeDeviceRow(deviceRow, nowMs),
    };
  }

  function redeemPairing({
    pairToken = '',
    shortCode = '',
    pairId = '',
    deviceName = '',
    platform = '',
    userAgent = '',
    remoteIp = '',
  } = {}) {
    ensureOpen();
    const cleanPairToken = String(pairToken ?? '').trim();
    const cleanShortCode = normalizeShortCodeInput(shortCode);
    const cleanPairId = String(pairId ?? '').trim();
    const effNowMs = Number(nowFn());
    const nowIso = new Date(effNowMs).toISOString();

    if (!cleanPairToken && !cleanShortCode) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_pairing_input',
        error: 'pairToken or shortCode is required.',
      };
    }

    return runWriteTx(() => {
      if (cleanPairToken) {
        if (!PAIR_TOKEN_RE.test(cleanPairToken)) {
          return {
            ok: false,
            statusCode: 401,
            errorCode: 'invalid_pairing',
            error: 'Invalid pairing token.',
          };
        }
        const expectedHash = hashSecretWithPepper(pepperBuf, cleanPairToken);
        const row = stmtGetPairingByTokenHash.get(expectedHash);
        if (!row || !constantTimeHexEqual(row.token_hash, expectedHash)) {
          return {
            ok: false,
            statusCode: 401,
            errorCode: 'invalid_pairing',
            error: 'Invalid pairing token.',
          };
        }
        if (row.used_at) {
          return {
            ok: false,
            statusCode: 409,
            errorCode: 'pairing_already_used',
            error: 'Pairing session has already been redeemed.',
          };
        }
        if (Number(row.expires_at) <= effNowMs) {
          return {
            ok: false,
            statusCode: 410,
            errorCode: 'pairing_expired',
            error: 'Pairing session has expired.',
          };
        }

        const issued = issueDeviceRowTx({
          role: row.role,
          deviceName,
          platform,
          userAgent,
          remoteIp,
          nowMs: effNowMs,
        });
        const upd = stmtConsumePairing.run(nowIso, issued.device.id, row.id, effNowMs);
        if (Number(upd?.changes || 0) !== 1) {
          throw new Error('Atomic pairing redemption conflict.');
        }

        return {
          ok: true,
          token: issued.rawToken,
          csrfToken: issued.csrfToken,
          device: issued.device,
          hostName: row.host_name,
          origin: row.origin,
          apiRev: Number(row.api_rev) || 41,
        };
      }

      // Short-code path: independent failure lockout NEVER touches pairToken redemption
      const shortCodeFormatOk = SHORT_CODE_ALLOWED_RE.test(cleanShortCode);
      const shortHash = shortCodeFormatOk
        ? hashSecretWithPepper(pepperBuf, `short:${cleanShortCode}`)
        : '';

      if (cleanPairId) {
        const row = stmtGetPairingById.get(cleanPairId);
        if (!row) {
          return {
            ok: false,
            statusCode: 401,
            errorCode: 'invalid_pairing',
            error: 'Pairing session not found.',
          };
        }
        if (row.used_at) {
          return {
            ok: false,
            statusCode: 409,
            errorCode: 'pairing_already_used',
            error: 'Pairing session has already been redeemed.',
          };
        }
        if (Number(row.expires_at) <= effNowMs) {
          return {
            ok: false,
            statusCode: 410,
            errorCode: 'pairing_expired',
            error: 'Pairing session has expired.',
          };
        }
        if (!row.short_code_hash) {
          return {
            ok: false,
            statusCode: 401,
            errorCode: 'short_code_disabled',
            error: 'Short code is not enabled for this pairing session.',
          };
        }
        if (row.short_code_locked_at) {
          return {
            ok: false,
            statusCode: 423,
            errorCode: 'short_code_locked',
            error: 'Short-code pairing is locked due to too many failed attempts; scan the QR code instead.',
          };
        }
        if (!shortCodeFormatOk || !constantTimeHexEqual(row.short_code_hash, shortHash)) {
          const nextAttempts = (Number(row.short_code_failed_attempts) || 0) + 1;
          const lockedAt = nextAttempts >= MAX_SHORT_CODE_ATTEMPTS ? nowIso : null;
          stmtBumpShortCodeFailure.run(nextAttempts, lockedAt, row.id);
          return {
            ok: false,
            statusCode: lockedAt ? 423 : 401,
            errorCode: lockedAt ? 'short_code_locked' : 'invalid_short_code',
            attemptsRemaining: Math.max(0, MAX_SHORT_CODE_ATTEMPTS - nextAttempts),
            error: lockedAt
              ? 'Short-code pairing locked after too many invalid attempts; QR pairing remains active.'
              : 'Invalid short code.',
          };
        }

        const issued = issueDeviceRowTx({
          role: row.role,
          deviceName,
          platform,
          userAgent,
          remoteIp,
          nowMs: effNowMs,
        });
        const upd = stmtConsumeShortCodePairing.run(nowIso, issued.device.id, row.id, effNowMs);
        if (Number(upd?.changes || 0) !== 1) {
          throw new Error('Atomic short-code pairing redemption conflict.');
        }
        return {
          ok: true,
          token: issued.rawToken,
          csrfToken: issued.csrfToken,
          device: issued.device,
          hostName: row.host_name,
          origin: row.origin,
          apiRev: Number(row.api_rev) || 41,
        };
      }

      // Lookup across active short-code pairing sessions when pairId is omitted
      const activeRows = stmtGetActiveShortCodePairings.all(effNowMs);
      if (activeRows.length === 0) {
        return {
          ok: false,
          statusCode: 401,
          errorCode: 'invalid_short_code',
          error: 'Invalid or expired short code.',
        };
      }

      let matchedRow = null;
      if (shortCodeFormatOk) {
        for (const cand of activeRows) {
          if (constantTimeHexEqual(cand.short_code_hash, shortHash)) {
            matchedRow = cand;
          }
        }
      }

      if (!matchedRow) {
        let anyLockedNow = false;
        let allLocked = true;
        for (const cand of activeRows) {
          if (cand.short_code_locked_at) continue;
          allLocked = false;
          const nextAttempts = (Number(cand.short_code_failed_attempts) || 0) + 1;
          const lockedAt = nextAttempts >= MAX_SHORT_CODE_ATTEMPTS ? nowIso : null;
          if (lockedAt) anyLockedNow = true;
          stmtBumpShortCodeFailure.run(nextAttempts, lockedAt, cand.id);
        }
        const isLocked = allLocked || anyLockedNow;
        return {
          ok: false,
          statusCode: isLocked ? 423 : 401,
          errorCode: isLocked ? 'short_code_locked' : 'invalid_short_code',
          error: isLocked
            ? 'Short-code pairing locked after too many invalid attempts; QR pairing remains active.'
            : 'Invalid short code.',
        };
      }

      if (matchedRow.short_code_locked_at) {
        return {
          ok: false,
          statusCode: 423,
          errorCode: 'short_code_locked',
          error: 'Short-code pairing is locked due to too many failed attempts; scan the QR code instead.',
        };
      }

      const issued = issueDeviceRowTx({
        role: matchedRow.role,
        deviceName,
        platform,
        userAgent,
        remoteIp,
        nowMs: effNowMs,
      });
      const upd = stmtConsumeShortCodePairing.run(nowIso, issued.device.id, matchedRow.id, effNowMs);
      if (Number(upd?.changes || 0) !== 1) {
        throw new Error('Atomic short-code pairing redemption conflict.');
      }
      return {
        ok: true,
        token: issued.rawToken,
        csrfToken: issued.csrfToken,
        device: issued.device,
        hostName: matchedRow.host_name,
        origin: matchedRow.origin,
        apiRev: Number(matchedRow.api_rev) || 41,
      };
    });
  }

  function verifyDeviceToken(rawToken, { clientIp = '' } = {}) {
    ensureOpen();
    const cleanToken = String(rawToken ?? '').trim();
    if (!DEVICE_TOKEN_RE.test(cleanToken)) {
      return null;
    }
    const expectedHash = hashSecretWithPepper(pepperBuf, cleanToken);
    const row = stmtGetDeviceByTokenHash.get(expectedHash);
    if (!row) {
      // Constant-time dummy comparison
      constantTimeHexEqual(expectedHash, expectedHash);
      return null;
    }
    if (!constantTimeHexEqual(row.token_hash, expectedHash)) {
      return null;
    }
    if (row.revoked_at) {
      return null;
    }

    const effNowMs = Number(nowFn());
    if (Number(row.expires_at) > 0 && effNowMs >= Number(row.expires_at)) {
      return null;
    }
    const lastSeenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
    const throttleMs = Math.max(0, Number(lastSeenThrottleMs) || 0);
    const cleanIp = sanitizeLabel(clientIp, 64, row.last_ip || '');
    const shouldTouchLastSeen =
      !row.last_seen_at ||
      !Number.isFinite(lastSeenMs) ||
      effNowMs - lastSeenMs >= throttleMs;
    if (shouldTouchLastSeen) {
      const nowIso = new Date(effNowMs).toISOString();
      try {
        runWriteTx(() => {
          stmtUpdateLastSeen.run(nowIso, cleanIp, row.id);
        });
        row.last_seen_at = nowIso;
        row.last_ip = cleanIp;
      } catch {
        // Non-fatal last_seen update under contention
      }
    }

    return {
      device: sanitizeDeviceRow(row, effNowMs),
      csrfToken: deriveCsrfFromTokenHash(pepperBuf, row.token_hash),
    };
  }

  function verifyCsrfToken(expectedCsrfToken, providedCsrfToken) {
    return constantTimeUtf8Equal(expectedCsrfToken, providedCsrfToken);
  }

  function listDevices() {
    ensureOpen();
    const effNowMs = Number(nowFn());
    return stmtListDevices.all().map((r) => sanitizeDeviceRow(r, effNowMs));
  }

  function revokeDevice(deviceId) {
    ensureOpen();
    const cleanId = String(deviceId || '').trim();
    if (!cleanId) return { ok: false, revoked: false, device: null };
    return runWriteTx(() => {
      const existing = stmtGetDeviceById.get(cleanId);
      if (!existing) return { ok: false, revoked: false, device: null };
      if (!existing.revoked_at) {
        const nowIso = new Date(nowFn()).toISOString();
        stmtRevokeDevice.run(nowIso, cleanId);
      }
      const updated = stmtGetDeviceById.get(cleanId);
      return {
        ok: true,
        revoked: true,
        alreadyRevoked: Boolean(existing.revoked_at),
        device: sanitizeDeviceRow(updated, Number(nowFn())),
      };
    });
  }

  function revokeAllDevices({ exceptDeviceId = '' } = {}) {
    ensureOpen();
    const cleanExcept = String(exceptDeviceId || '').trim();
    const nowIso = new Date(nowFn()).toISOString();
    return runWriteTx(() => {
      const info = cleanExcept
        ? stmtRevokeAllExcept.run(nowIso, cleanExcept)
        : stmtRevokeAll.run(nowIso);
      return { ok: true, revokedCount: Number(info?.changes || 0) };
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch {
      // Ignore double close errors
    }
  }

  return {
    dbPath,
    pepperPath,
    createPairingSession,
    redeemPairing,
    verifyDeviceToken,
    verifyCsrfToken,
    listDevices,
    revokeDevice,
    revokeAllDevices,
    close,
  };
}

/**
 * Authenticates an incoming HTTP request strictly via:
 * 1) `Authorization: Bearer aptr_...` (fail-closed if Authorization header is present, never falls back to cookie), or
 * 2) Exact cookie matching `cookiePolicy.cookieName`.
 * Never reads tokens from URL query parameters.
 */
export function authenticateRequest(req, { authStore, cookiePolicy, clientIp = '' } = {}) {
  if (!authStore || !cookiePolicy) {
    return { authenticated: false, authMode: 'none', reason: 'auth_not_configured' };
  }
  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  const hasAuthHeader = Object.prototype.hasOwnProperty.call(headers, 'authorization') && headers.authorization !== undefined;

  if (hasAuthHeader) {
    const rawAuth = Array.isArray(headers.authorization)
      ? headers.authorization.join(',')
      : String(headers.authorization || '');
    const match = rawAuth.match(/^Bearer\s+([^\s]+)$/i);
    if (!match) {
      return { authenticated: false, authMode: 'bearer', reason: 'malformed_bearer_header' };
    }
    const verified = authStore.verifyDeviceToken(match[1], { clientIp });
    if (!verified) {
      return { authenticated: false, authMode: 'bearer', reason: 'invalid_bearer_token' };
    }
    return {
      authenticated: true,
      authMode: 'bearer',
      device: verified.device,
      csrfToken: verified.csrfToken,
    };
  }

  const rawCookieVal = parseExactCookieValue(headers.cookie, cookiePolicy.cookieName);
  if (!rawCookieVal) {
    return { authenticated: false, authMode: 'none', reason: 'missing_credentials' };
  }
  const verified = authStore.verifyDeviceToken(rawCookieVal, { clientIp });
  if (!verified) {
    return { authenticated: false, authMode: 'cookie', reason: 'invalid_session_cookie' };
  }
  return {
    authenticated: true,
    authMode: 'cookie',
    device: verified.device,
    csrfToken: verified.csrfToken,
  };
}
