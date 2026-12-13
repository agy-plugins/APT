import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { assertNotForbiddenHostStateDir, getStateDir } from '../ls-client.mjs';

export const REMOTE_AUDIT_DIRNAME = 'apt-remote';
export const REMOTE_AUDIT_FILENAME = 'audit.jsonl';
export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_AUDIT_MAX_FILES = 5;

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const SECRET_SCRUB_RE = /\baptr_[A-Za-z0-9_-]{12,}\b|Bearer\s+[A-Za-z0-9_.-]{8,}/gi;

const AUDIT_WHITELIST_KEYS = Object.freeze([
  'ts',
  'requestId',
  'deviceId',
  'role',
  'authMode',
  'method',
  'path',
  'action',
  'scopeId',
  'targetId',
  'status',
  'durationMs',
  'clientIp',
  'reason',
]);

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

function tryChmod(targetPath, mode) {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Windows ignores POSIX mode bits cleanly
  }
}

function sanitizeAuditPath(rawPath) {
  const s = String(rawPath ?? '')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (!s) return '/';
  try {
    const u = new URL(s, 'http://localhost');
    return String(u.pathname || '/').slice(0, 256);
  } catch {
    return String(s.split(/[?#]/)[0] || '/').slice(0, 256);
  }
}

function sanitizeAuditField(raw, maxLen = 160) {
  if (raw === undefined || raw === null) return '';
  return String(raw)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(SECRET_SCRUB_RE, '[REDACTED]')
    .replace(/\u00b7+/g, '-')
    .trim()
    .slice(0, maxLen);
}

/**
 * Resolves `<stateDir>/apt-remote/audit.jsonl`.
 */
export function getRemoteAuditLogPath(stateDir = '') {
  const base = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  assertNotForbiddenHostStateDir(base, 'remote-audit:getRemoteAuditLogPath');
  return join(base, REMOTE_AUDIT_DIRNAME, REMOTE_AUDIT_FILENAME);
}

function assertNoSymlinkAncestorChain(targetDir, label = 'remote audit') {
  let cur = resolve(targetDir);
  while (cur) {
    const lst = safeLstat(cur);
    if (lst && (lst.isSymbolicLink() || !lst.isDirectory())) {
      throw new Error(
        `Unsafe ${label} ancestor path (${cur}): symbolic link or non-directory detected.`,
      );
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
}

/**
 * Validates directory (including full ancestor chain up to root) and target/rotated
 * audit log files against symlinks and directory escape.
 */
export function validateRemoteAuditPaths(auditLogPath, { createDir = true, maxFiles = DEFAULT_AUDIT_MAX_FILES } = {}) {
  const resolvedLogPath = resolve(String(auditLogPath || '').trim());
  if (!resolvedLogPath) {
    throw new Error('Remote audit log path is required.');
  }
  const logDir = dirname(resolvedLogPath);
  const logFilename = basename(resolvedLogPath);
  assertNotForbiddenHostStateDir(logDir, 'remote-audit:validatePaths');

  assertNoSymlinkAncestorChain(logDir, 'remote audit');

  let dirLst = safeLstat(logDir);
  if (!dirLst) {
    if (!createDir) {
      return { logDir, realLogDir: '', logPath: resolvedLogPath };
    }
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    tryChmod(logDir, 0o700);
    assertNoSymlinkAncestorChain(logDir, 'remote audit');
    dirLst = safeLstat(logDir);
  }
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new Error('Unsafe remote audit directory: symbolic link or non-directory detected.');
  }
  tryChmod(logDir, 0o700);

  const realLogDir = realpathSync(logDir);
  const canonicalLogPath = join(realLogDir, logFilename);

  const suffixes = [''];
  for (let i = 1; i <= maxFiles; i++) {
    suffixes.push(`.${i}`);
  }
  for (const suffix of suffixes) {
    const cand = `${canonicalLogPath}${suffix}`;
    const lst = safeLstat(cand);
    if (!lst) continue;
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Unsafe remote audit file (${logFilename}${suffix}): symbolic link or non-file detected.`);
    }
    const realFile = realpathSync(cand);
    if (!isSameOrDescendantPath(realLogDir, dirname(realFile))) {
      throw new Error(`Unsafe remote audit file (${logFilename}${suffix}): path escapes log directory.`);
    }
  }

  return { logDir, realLogDir, logPath: canonicalLogPath };
}

/**
 * Formats a strict-whitelist sanitized audit record.
 * Never retains request bodies, prompts, tokens, cookies, or URL query/fragment parameters.
 */
export function formatAuditEntry(rawEntry = {}) {
  const src = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
  const tsRaw = String(src.ts || '').trim();
  const ts = tsRaw && Number.isFinite(Date.parse(tsRaw)) ? tsRaw : new Date().toISOString();
  const clean = {
    ts,
    requestId: sanitizeAuditField(src.requestId, 64),
    deviceId: sanitizeAuditField(src.deviceId, 64),
    role: sanitizeAuditField(src.role, 24),
    authMode: sanitizeAuditField(src.authMode, 16),
    method: sanitizeAuditField(src.method, 16).toUpperCase(),
    path: sanitizeAuditPath(src.path),
    action: sanitizeAuditField(src.action, 80),
    scopeId: sanitizeAuditField(src.scopeId, 160),
    targetId: sanitizeAuditField(src.targetId, 128),
    status: Number.isFinite(Number(src.status)) ? Math.floor(Number(src.status)) : 0,
    durationMs: Number.isFinite(Number(src.durationMs)) ? Math.max(0, Math.round(Number(src.durationMs))) : 0,
    clientIp: sanitizeAuditField(src.clientIp, 64),
    reason: sanitizeAuditField(src.reason, 160),
  };

  // Enforce strict whitelist field order
  const ordered = {};
  for (const k of AUDIT_WHITELIST_KEYS) {
    ordered[k] = clean[k];
  }
  return ordered;
}

/**
 * Creates a sanitized JSONL audit logger with automatic size-based rotation and 0o600 permissions.
 */
export function createAuditLogger({
  auditLogPath = '',
  stateDir = '',
  maxBytes = DEFAULT_AUDIT_MAX_BYTES,
  maxFiles = DEFAULT_AUDIT_MAX_FILES,
} = {}) {
  const effMaxBytes = Math.max(256, Math.floor(Number(maxBytes) || DEFAULT_AUDIT_MAX_BYTES));
  const effMaxFiles = Math.max(1, Math.min(20, Math.floor(Number(maxFiles) || DEFAULT_AUDIT_MAX_FILES)));
  const targetPath = String(auditLogPath || '').trim()
    ? resolve(String(auditLogPath).trim())
    : getRemoteAuditLogPath(stateDir);
  const { logPath } = validateRemoteAuditPaths(targetPath, { createDir: true, maxFiles: effMaxFiles });
  let closed = false;

  function rotateIfNeeded(nextLineBytes) {
    let curSize = 0;
    try {
      const lst = safeLstat(logPath);
      if (lst) {
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw new Error('Unsafe remote audit file detected during rotation.');
        }
        curSize = Number(statSync(logPath).size) || 0;
      }
    } catch (err) {
      if (err?.message?.includes('Unsafe remote audit')) throw err;
      curSize = 0;
    }

    if (curSize === 0 || curSize + nextLineBytes <= effMaxBytes) {
      return;
    }

    validateRemoteAuditPaths(logPath, { createDir: false, maxFiles: effMaxFiles });

    const oldestPath = `${logPath}.${effMaxFiles}`;
    if (safeLstat(oldestPath)) {
      unlinkSync(oldestPath);
    }
    for (let i = effMaxFiles - 1; i >= 1; i--) {
      const fromPath = `${logPath}.${i}`;
      const toPath = `${logPath}.${i + 1}`;
      if (safeLstat(fromPath)) {
        renameSync(fromPath, toPath);
        tryChmod(toPath, 0o600);
      }
    }
    if (safeLstat(logPath)) {
      const firstRotated = `${logPath}.1`;
      renameSync(logPath, firstRotated);
      tryChmod(firstRotated, 0o600);
    }
  }

  function appendLineSecure(line) {
    const preLst = safeLstat(logPath);
    if (preLst && (preLst.isSymbolicLink() || !preLst.isFile())) {
      throw new Error('Unsafe remote audit file detected: symbolic link or non-file.');
    }
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_APPEND |
      (fsConstants.O_NOFOLLOW || 0);
    const fd = openSync(logPath, flags, 0o600);
    try {
      writeSync(fd, line, undefined, 'utf8');
    } finally {
      closeSync(fd);
    }
    if (!preLst) {
      tryChmod(logPath, 0o600);
    }
  }

  function log(entry = {}) {
    if (closed) return null;
    const record = formatAuditEntry(entry);
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');

    // Steady-state hot path avoids repeated full parent-chain realpathSync/lstatSync scans;
    // full validation already ran at startup and re-runs on rotation or ENOENT recovery.
    rotateIfNeeded(lineBytes);
    try {
      appendLineSecure(line);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        validateRemoteAuditPaths(logPath, { createDir: true, maxFiles: effMaxFiles });
        appendLineSecure(line);
      } else {
        throw err;
      }
    }
    return record;
  }

  function close() {
    closed = true;
  }

  return {
    getPath: () => logPath,
    log,
    close,
  };
}
