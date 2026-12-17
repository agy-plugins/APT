import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, posix as posixPath, win32 as win32Path } from 'node:path';
import {
  buildClaudeBaseArgs,
  CLAUDE_DOCS_URL,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  CLAUDE_WORKTREE_PERMISSION_MODES,
  parseClaudeAuthStatusOutput,
  resolveClaudeModelsCatalog,
  validateClaudeEffort,
  validateClaudeModelSlug,
  validateClaudePermissionMode,
  validateClaudeSessionId,
} from './claude-client.mjs';
import {
  buildSanitizedSubprocessEnv,
  isDirectory,
  isRegularFile,
  normalizeTargetPath,
  queryPathLookup,
  redactPotentialSecrets,
  runExecFile,
  scanPathEnvDirectories,
} from './codex-client.mjs';

export const CLAUDE_TRANSPORT_SET = new Set(['local', 'ssh']);
export const CLAUDE_SSH_MODE_SET = new Set(['stdin_review', 'remote_mirror', 'remote_workspace']);
export const CLAUDE_SSH_MIRROR_CONTENT_SECRET_SCAN_MODES = new Set(['strict', 'off']);
export const CLAUDE_SSH_MIRROR_WRITE_MODES = new Set(['off', 'review_patch', 'auto_apply']);
export const CLAUDE_SSH_MIRROR_EDIT_TOOLS = 'Read,Grep,Glob,Edit,Write';
export const CLAUDE_SSH_MIRROR_DEFAULT_EDIT_PERMISSION_MODE = 'acceptEdits';
export const CLAUDE_SSH_MIRROR_LIMITS = Object.freeze({
  minBundleBytes: 1024,
  maxBundleBytes: 512 * 1024 * 1024,
  minSnapshotTtlHours: 1,
  maxSnapshotTtlHours: 720,
  minMaxSnapshots: 1,
  maxMaxSnapshots: 64,
  maxMirrorExcludePatterns: 128,
  maxMirrorExcludePatternLen: 256,
  maxSecretScanExemptPaths: 64,
  maxSecretScanExemptPathLen: 512,
  maxMirrorIgnoreFileBytes: 64 * 1024,
  maxMirrorIgnoreFileRules: 256,
});
export const CLAUDE_SSH_DEFAULTS = Object.freeze({
  mode: 'stdin_review',
  host: '',
  port: null,
  sshBinaryPath: '',
  remoteBinaryPath: '~/.local/bin/claude',
  remoteCwd: '/tmp',
  connectTimeoutSec: 10,
  maxPayloadBytes: 120000,
  serialOnly: true,
  pathMappings: Object.freeze([]),
  mirrorRoot: '~/.apt-mirrors',
  maxBundleBytes: 50 * 1024 * 1024,
  snapshotTtlHours: 24,
  maxSnapshots: 8,
  cleanupMirrorOnArchive: true,
  mirrorExcludePatterns: Object.freeze([]),
  mirrorContentSecretScanMode: 'strict',
  mirrorWriteMode: 'off',
});

export const CLAUDE_SSH_HOST_RE =
  /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}@)?[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
export const CLAUDE_SSH_REMOTE_PATH_RE = /^(\/|~\/)[A-Za-z0-9._/@:+\- ]{1,512}$/;
export const CLAUDE_SSH_RUN_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;

export const CLAUDE_SSH_PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
export const CLAUDE_SSH_PROBE_CACHE_MAX = 16;
export const CLAUDE_SSH_SERIAL_LOCK_TTL_MS = 2 * 60 * 60 * 1000;

const CONTROL_OR_MIDDLE_DOT_RE = /[\x00-\x1f\x7f\u00b7]/;
const POSIX_SHELL_UNSAFE_RE = /[\x00-\x1f\x7f\u00b7`$;|&<>(){}*?\\"']/;
const EMAIL_REDACT_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const ORG_ID_REDACT_RE = /\b(?:org|acct|user|session)_[A-Za-z0-9_-]{6,}\b/gi;
const EXEMPT_PATH_WILDCARD_RE = /[*?[\]]/;

const EXCLUDED_LOCKFILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
]);

const EXCLUDED_EXACT_SENSITIVE_NAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'credentials.json',
]);

const EXCLUDED_SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/i;
const EXCLUDED_SSH_KEY_RE = /^id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-].*)?$/i;
const EXCLUDED_SERVICE_ACCOUNT_RE = /service-account.*\.json$/i;
const EXCLUDED_SECRETS_FILE_RE = /^secrets\./i;

export function isExcludedSensitiveOrLockPath(relPath) {
  const clean = String(relPath || '').trim().replace(/\\/g, '/');
  if (!clean) return { excluded: false, reason: '' };
  const segs = clean.split('/').filter(Boolean);
  if (segs.some((seg) => seg.toLowerCase() === '.git')) {
    return { excluded: true, reason: 'git_internal' };
  }
  const base = (segs[segs.length - 1] || '').toLowerCase();
  if (EXCLUDED_LOCKFILES.has(base)) {
    return { excluded: true, reason: 'lockfile' };
  }
  if (
    base === '.env' ||
    base.startsWith('.env.') ||
    EXCLUDED_EXACT_SENSITIVE_NAMES.has(base) ||
    EXCLUDED_SENSITIVE_EXT_RE.test(base) ||
    EXCLUDED_SSH_KEY_RE.test(base) ||
    EXCLUDED_SERVICE_ACCOUNT_RE.test(base) ||
    EXCLUDED_SECRETS_FILE_RE.test(base)
  ) {
    return { excluded: true, reason: 'sensitive_file' };
  }
  return { excluded: false, reason: '' };
}

const sshProbeCache = new Map(); // sig -> { expiresAt, value }

export function resetClaudeSshProbeCache() {
  sshProbeCache.clear();
}

function makeHttpError(message, statusCode = 400, code = 'invalid_request', extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function validateClaudeSshHost(raw, { required = false } = {}) {
  if (raw === undefined || raw === null) {
    if (required) {
      throw makeHttpError('SSH host is required when Claude Code transport is "ssh".');
    }
    return '';
  }
  if (typeof raw !== 'string') {
    throw makeHttpError('Invalid claude.ssh.host: expected a string.');
  }
  if (CONTROL_OR_MIDDLE_DOT_RE.test(raw)) {
    throw makeHttpError(
      'Invalid claude.ssh.host: control characters and middle-dot characters are forbidden.',
    );
  }
  const s = raw.trim();
  if (!s) {
    if (required) {
      throw makeHttpError('SSH host is required when Claude Code transport is "ssh".');
    }
    return '';
  }
  if (s.startsWith('-') || s.includes('..') || /\s/.test(s) || !CLAUDE_SSH_HOST_RE.test(s)) {
    throw makeHttpError(
      `Invalid claude.ssh.host "${s}": expected "[user@]host" matching ${CLAUDE_SSH_HOST_RE} without leading "-" or "..".`,
    );
  }
  if (s.includes('@')) {
    const [userPart, hostPart] = s.split('@');
    if (!userPart || !hostPart || hostPart.startsWith('-') || hostPart.startsWith('.')) {
      throw makeHttpError(`Invalid claude.ssh.host "${s}".`);
    }
  }
  return s;
}

export function validateClaudeSshPort(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let num;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (!/^\d+$/.test(s)) {
      throw makeHttpError(`Invalid claude.ssh.port "${raw}": expected an integer between 1 and 65535.`);
    }
    num = Number(s);
  } else {
    throw makeHttpError('Invalid claude.ssh.port: expected null or an integer between 1 and 65535.');
  }
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw makeHttpError(`Invalid claude.ssh.port "${raw}": expected an integer between 1 and 65535.`);
  }
  return num;
}

export function validateClaudeSshRemotePath(
  raw,
  { required = false, allowTrailingSlash = false, label = 'remotePath' } = {},
) {
  if (raw === undefined || raw === null) {
    if (required) {
      throw makeHttpError(`${label} is required.`);
    }
    return '';
  }
  if (typeof raw !== 'string') {
    throw makeHttpError(`Invalid ${label}: expected a POSIX path string.`);
  }
  if (CONTROL_OR_MIDDLE_DOT_RE.test(raw)) {
    throw makeHttpError(`Invalid ${label}: control characters and middle-dot characters are forbidden.`);
  }
  let s = raw.trim();
  if (!s) {
    if (required) {
      throw makeHttpError(`${label} is required.`);
    }
    return '';
  }
  if (POSIX_SHELL_UNSAFE_RE.test(s) || !CLAUDE_SSH_REMOTE_PATH_RE.test(s)) {
    throw makeHttpError(
      `Invalid ${label} "${s}": must start with "/" or "~/" and exclude shell metacharacters.`,
    );
  }
  const segs = s.split('/');
  if (segs.some((seg) => seg === '..')) {
    throw makeHttpError(`Invalid ${label} "${s}": ".." path traversal segments are forbidden.`);
  }
  if (s.endsWith('/')) {
    if (!allowTrailingSlash) {
      throw makeHttpError(`Invalid ${label} "${s}": trailing "/" is not allowed.`);
    }
    if (s !== '/' && s !== '~/') {
      s = s.replace(/\/+$/, '');
    }
  }
  if (!CLAUDE_SSH_REMOTE_PATH_RE.test(s)) {
    throw makeHttpError(`Invalid ${label} "${s}".`);
  }
  return s;
}

/**
 * Validates `claude.ssh.mirrorRoot` as a dedicated POSIX directory under `/` or `~/`,
 * rejecting bare `/`, `~/`, `.`/`..` segments, empty path segments, or normalized collapses to root/`$HOME`.
 */
export function validateClaudeSshMirrorRoot(raw, { required = false } = {}) {
  const clean = validateClaudeSshRemotePath(raw, {
    required,
    allowTrailingSlash: true,
    label: 'claude.ssh.mirrorRoot',
  });
  if (!clean) return '';
  const body = clean.startsWith('~/') ? clean.slice(2) : clean.slice(1);
  const segments = body.split('/');
  if (!body || segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorRoot "${clean}": "."/".." and empty segments are forbidden.`,
    );
  }
  const normalized = clean.startsWith('~/')
    ? `~/${posixPath.normalize(body)}`
    : posixPath.normalize(clean);
  if (
    clean === '/' ||
    clean === '~/' ||
    normalized === '/' ||
    normalized === '~' ||
    normalized === '~/' ||
    normalized === '~/.' ||
    normalized === '.'
  ) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorRoot "${clean}": must point to a dedicated subdirectory (e.g. "~/.apt-mirrors"), not "/" or "~/".`,
    );
  }
  return clean;
}

export function parseBoundedInteger(raw, { min, max, label, code = 'invalid_request' }) {
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw makeHttpError(
      `Invalid ${label} "${String(raw)}": expected an integer in ${min}..${max}.`,
      400,
      code,
    );
  }
  const str = typeof raw === 'string' ? raw.trim() : '';
  if (typeof raw === 'string' && !str) {
    throw makeHttpError(
      `Invalid ${label} "${String(raw)}": expected an integer in ${min}..${max}.`,
      400,
      code,
    );
  }
  const n = typeof raw === 'number' ? raw : Number(str);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw makeHttpError(
      `Invalid ${label} "${String(raw)}": expected an integer in ${min}..${max}.`,
      400,
      code,
    );
  }
  return n;
}

function isWindowsPathFormat(p) {
  const s = String(p || '').trim();
  return /^[A-Za-z]:(?:[\\/]|$)/.test(s) || /^\\\\[^\\]/.test(s) || /^\/\/[^/]/.test(s);
}

function isValidLocalAbsolutePrefix(rawLocal) {
  const s = String(rawLocal || '').trim();
  if (!s || CONTROL_OR_MIDDLE_DOT_RE.test(s)) return false;
  if (/^[A-Za-z]:(?![\\/])/.test(s)) return false; // reject drive-relative C:foo
  if (/^file:/i.test(s)) return false;
  const segs = s.split(/[\\/]+/);
  if (segs.some((seg) => seg === '..')) return false;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (/^\\\\[^\\]+[\\/][^\\]+/.test(s)) return true;
  if (/^\/(?!\/)/.test(s)) return true;
  return false;
}

function normalizeLocalPrefixForStorage(rawLocal) {
  const s = String(rawLocal || '').trim();
  if (isWindowsPathFormat(s)) {
    const backslash = s.replace(/\//g, '\\');
    if (/^[A-Za-z]:\\$/.test(backslash)) return backslash;
    return backslash.replace(/\\+$/, '');
  }
  const collapsed = s.replace(/\/+/g, '/');
  return collapsed === '/' ? '/' : collapsed.replace(/\/+$/, '');
}

function validateRemotePrefixPath(rawRemote) {
  if (typeof rawRemote !== 'string') {
    throw makeHttpError('Invalid claude.ssh.pathMappings remotePrefix: expected a string.');
  }
  if (CONTROL_OR_MIDDLE_DOT_RE.test(rawRemote)) {
    throw makeHttpError('Invalid claude.ssh.pathMappings remotePrefix: forbidden control character.');
  }
  const s = rawRemote.trim();
  if (!s.startsWith('/')) {
    throw makeHttpError(
      `Invalid claude.ssh.pathMappings remotePrefix "${s}": must be an absolute POSIX path starting with "/".`,
    );
  }
  if (POSIX_SHELL_UNSAFE_RE.test(s)) {
    throw makeHttpError(
      `Invalid claude.ssh.pathMappings remotePrefix "${s}": shell metacharacters are forbidden.`,
    );
  }
  const segs = s.split('/');
  if (segs.some((seg) => seg === '..')) {
    throw makeHttpError(
      `Invalid claude.ssh.pathMappings remotePrefix "${s}": ".." traversal segments are forbidden.`,
    );
  }
  const collapsed = s.replace(/\/+/g, '/');
  const normalized = collapsed === '/' ? '/' : collapsed.replace(/\/+$/, '');
  if (normalized.length > 513) {
    throw makeHttpError('Invalid claude.ssh.pathMappings remotePrefix: exceeds 513 characters.');
  }
  if (normalized !== '/' && !CLAUDE_SSH_REMOTE_PATH_RE.test(normalized)) {
    throw makeHttpError(`Invalid claude.ssh.pathMappings remotePrefix "${s}".`);
  }
  return normalized;
}

export function validateClaudeSshPathMappings(raw, { pathMap = undefined } = {}) {
  let list = raw;
  if (list === undefined || list === null) {
    if (pathMap !== undefined && pathMap !== null) {
      if (typeof pathMap !== 'object' || Array.isArray(pathMap)) {
        throw makeHttpError('Invalid claude.ssh.pathMap: expected an object { localRoot, remoteRoot }.');
      }
      const hasLocal = String(pathMap.localRoot ?? pathMap.localPrefix ?? '').trim() !== '';
      const hasRemote = String(pathMap.remoteRoot ?? pathMap.remotePrefix ?? '').trim() !== '';
      if (!hasLocal && !hasRemote) return [];
      list = [pathMap];
    } else {
      return [];
    }
  }
  if (!Array.isArray(list)) {
    throw makeHttpError('Invalid claude.ssh.pathMappings: expected an array of { localPrefix, remotePrefix }.');
  }
  if (list.length > 16) {
    throw makeHttpError('Invalid claude.ssh.pathMappings: maximum 16 mappings allowed.');
  }
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw makeHttpError(`Invalid claude.ssh.pathMappings[${i}]: expected an object.`);
    }
    const rawLocal = entry.localPrefix ?? entry.localRoot;
    const rawRemote = entry.remotePrefix ?? entry.remoteRoot;
    if (typeof rawLocal !== 'string' || !rawLocal.trim()) {
      throw makeHttpError(`Invalid claude.ssh.pathMappings[${i}].localPrefix: expected a non-empty string.`);
    }
    if (!isValidLocalAbsolutePrefix(rawLocal)) {
      throw makeHttpError(
        `Invalid claude.ssh.pathMappings[${i}].localPrefix "${rawLocal}": expected a valid absolute path without "..".`,
      );
    }
    const localPrefix = normalizeLocalPrefixForStorage(rawLocal);
    const remotePrefix = validateRemotePrefixPath(rawRemote);
    out.push({ localPrefix, remotePrefix });
  }
  return out;
}

export function normalizeClaudeSshHostKey(host, port = null) {
  const cleanHost = validateClaudeSshHost(host, { required: false });
  if (!cleanHost) return '';
  let normHost = cleanHost;
  const atIdx = cleanHost.indexOf('@');
  if (atIdx > 0) {
    const user = cleanHost.slice(0, atIdx);
    const h = cleanHost.slice(atIdx + 1).toLowerCase();
    normHost = `${user}@${h}`;
  } else {
    normHost = cleanHost.toLowerCase();
  }
  const validPort = validateClaudeSshPort(port);
  return `${normHost}:${validPort ? String(validPort) : 'default'}`;
}

export function validateClaudeSshMirrorExcludePattern(rawPattern) {
  if (typeof rawPattern !== 'string') {
    throw makeHttpError(
      'Invalid claude.ssh.mirrorExcludePatterns entry: expected a string.',
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (CONTROL_OR_MIDDLE_DOT_RE.test(rawPattern)) {
    throw makeHttpError(
      'Invalid claude.ssh.mirrorExcludePatterns entry: control characters, NUL, and middle-dot characters are forbidden.',
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  const s = rawPattern.trim();
  if (!s) {
    throw makeHttpError(
      'Invalid claude.ssh.mirrorExcludePatterns entry: empty or whitespace-only patterns are forbidden.',
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (s.length > CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatternLen) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorExcludePatterns entry: exceeds ${CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatternLen} characters.`,
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (s.includes('\\')) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorExcludePatterns entry "${s}": backslashes "\\" are forbidden.`,
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (s.startsWith('!')) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorExcludePatterns entry "${s}": leading "!" negation rules are forbidden.`,
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (/^[A-Za-z]:/.test(s)) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorExcludePatterns entry "${s}": Windows drive prefixes are forbidden.`,
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (s.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorExcludePatterns entry "${s}": "." and ".." path segments are forbidden.`,
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (!s.replace(/^\/+|\/+$/g, '')) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorExcludePatterns entry "${s}": slash-only patterns are forbidden.`,
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  return s;
}

export function validateClaudeSshMirrorExcludePatterns(
  raw,
  {
    maxCount = CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatterns,
    allowNull = false,
  } = {},
) {
  if (raw === undefined) return [];
  if (raw === null) {
    if (allowNull) return [];
    throw makeHttpError(
      'Invalid claude.ssh.mirrorExcludePatterns: expected an array of pattern strings.',
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (!Array.isArray(raw)) {
    throw makeHttpError(
      'Invalid claude.ssh.mirrorExcludePatterns: expected an array of pattern strings.',
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  if (raw.length > maxCount) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorExcludePatterns: maximum ${maxCount} patterns allowed per layer.`,
      400,
      'invalid_claude_ssh_mirror_exclude',
    );
  }
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const clean = validateClaudeSshMirrorExcludePattern(entry);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function validateClaudeSshSecretScanExemptPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw makeHttpError(
      'Invalid claude.ssh.secretScanExemptPaths entry: expected a POSIX relative file path string.',
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (CONTROL_OR_MIDDLE_DOT_RE.test(rawPath)) {
    throw makeHttpError(
      'Invalid claude.ssh.secretScanExemptPaths entry: control characters, NUL, and middle-dot characters are forbidden.',
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (!rawPath || !rawPath.trim() || rawPath !== rawPath.trim()) {
    throw makeHttpError(
      'Invalid claude.ssh.secretScanExemptPaths entry: empty or unnormalized whitespace is forbidden.',
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (rawPath.length > CLAUDE_SSH_MIRROR_LIMITS.maxSecretScanExemptPathLen) {
    throw makeHttpError(
      `Invalid claude.ssh.secretScanExemptPaths entry: exceeds ${CLAUDE_SSH_MIRROR_LIMITS.maxSecretScanExemptPathLen} characters.`,
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (EXEMPT_PATH_WILDCARD_RE.test(rawPath)) {
    throw makeHttpError(
      `Invalid claude.ssh.secretScanExemptPaths entry "${rawPath}": wildcard characters (*, ?, [, ]) are forbidden.`,
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (rawPath.includes('\\')) {
    throw makeHttpError(
      `Invalid claude.ssh.secretScanExemptPaths entry "${rawPath}": backslashes "\\" are forbidden.`,
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('~')) {
    throw makeHttpError(
      `Invalid claude.ssh.secretScanExemptPaths entry "${rawPath}": leading "/" or "~" is forbidden (must be repo-relative).`,
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (rawPath.endsWith('/')) {
    throw makeHttpError(
      `Invalid claude.ssh.secretScanExemptPaths entry "${rawPath}": trailing "/" (directory exemption) is forbidden.`,
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    throw makeHttpError(
      `Invalid claude.ssh.secretScanExemptPaths entry "${rawPath}": Windows drive prefixes are forbidden.`,
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  const segs = rawPath.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw makeHttpError(
      `Invalid claude.ssh.secretScanExemptPaths entry "${rawPath}": ".", "..", and empty path segments are forbidden.`,
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  const sens = isExcludedSensitiveOrLockPath(rawPath);
  if (sens.excluded) {
    throw makeHttpError(
      `Forbidden claude.ssh.secretScanExemptPaths entry "${rawPath}": sensitive, git-internal, or lockfile paths (${sens.reason}) cannot be exempted.`,
      400,
      'claude_ssh_exempt_sensitive_path_forbidden',
    );
  }
  return rawPath;
}

export function validateClaudeSshSecretScanExemptPaths(
  raw,
  { isProjectOverride = false, allowNull = false } = {},
) {
  if (raw === undefined) return [];
  if (!isProjectOverride) {
    if (Array.isArray(raw) && raw.length === 0) return [];
    throw makeHttpError(
      'Invalid claude.ssh.secretScanExemptPaths: secret scan exemptions are strictly project-local and forbidden in global settings.',
      400,
      'claude_ssh_exempt_global_forbidden',
    );
  }
  if (raw === null) {
    if (allowNull) return [];
    throw makeHttpError(
      'Invalid claude.ssh.secretScanExemptPaths: expected an array of exact relative file paths.',
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (!Array.isArray(raw)) {
    throw makeHttpError(
      'Invalid claude.ssh.secretScanExemptPaths: expected an array of exact relative file paths.',
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  if (raw.length > CLAUDE_SSH_MIRROR_LIMITS.maxSecretScanExemptPaths) {
    throw makeHttpError(
      `Invalid claude.ssh.secretScanExemptPaths: maximum ${CLAUDE_SSH_MIRROR_LIMITS.maxSecretScanExemptPaths} paths allowed per project.`,
      400,
      'invalid_claude_ssh_exempt_path',
    );
  }
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const clean = validateClaudeSshSecretScanExemptPath(entry);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function validateClaudeSshMirrorContentSecretScanMode(
  raw,
  { isProjectOverride = false, allowNull = isProjectOverride } = {},
) {
  if (raw === undefined) {
    return isProjectOverride ? null : CLAUDE_SSH_DEFAULTS.mirrorContentSecretScanMode;
  }
  if (isProjectOverride && allowNull && raw === null) {
    return null;
  }
  if (typeof raw !== 'string' || CONTROL_OR_MIDDLE_DOT_RE.test(raw)) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorContentSecretScanMode "${String(raw)}": expected "strict" or "off"${isProjectOverride && allowNull ? ' (or null to inherit global)' : ''}.`,
      400,
      'invalid_claude_ssh_mirror_content_scan_mode',
    );
  }
  const clean = raw.trim().toLowerCase();
  if (!CLAUDE_SSH_MIRROR_CONTENT_SECRET_SCAN_MODES.has(clean)) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorContentSecretScanMode "${raw}": expected "strict" or "off"${isProjectOverride && allowNull ? ' (or null to inherit global)' : ''}.`,
      400,
      'invalid_claude_ssh_mirror_content_scan_mode',
    );
  }
  return clean;
}

export function validateClaudeSshMirrorWriteMode(
  raw,
  { isProjectOverride = false, allowNull = isProjectOverride } = {},
) {
  if (raw === undefined) {
    return isProjectOverride ? null : CLAUDE_SSH_DEFAULTS.mirrorWriteMode;
  }
  if (isProjectOverride && allowNull && raw === null) {
    return null;
  }
  if (typeof raw !== 'string' || CONTROL_OR_MIDDLE_DOT_RE.test(raw)) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorWriteMode "${String(raw)}": expected "off", "review_patch", or "auto_apply"${isProjectOverride && allowNull ? ' (or null to inherit global)' : ''}.`,
      400,
      'invalid_claude_ssh_mirror_write_mode',
    );
  }
  const clean = raw.trim().toLowerCase();
  if (!CLAUDE_SSH_MIRROR_WRITE_MODES.has(clean)) {
    throw makeHttpError(
      `Invalid claude.ssh.mirrorWriteMode "${raw}": expected "off", "review_patch", or "auto_apply"${isProjectOverride && allowNull ? ' (or null to inherit global)' : ''}.`,
      400,
      'invalid_claude_ssh_mirror_write_mode',
    );
  }
  return clean;
}

function sanitizeMirrorFilterListForLoad(rawList, validateItemFn, maxCount) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (out.length >= maxCount) break;
    try {
      const clean = validateItemFn(item);
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    } catch {
      // Fail-closed at load time: drop tampered/invalid/sensitive entries
    }
  }
  return out;
}

export function normalizeClaudeSshConfig(
  raw,
  { isProjectOverride = false, allowExemptPaths = isProjectOverride } = {},
) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let mode = '';
  const rawMode = String(src.mode || '').trim().toLowerCase();
  if (CLAUDE_SSH_MODE_SET.has(rawMode)) {
    mode = rawMode;
  } else if (!isProjectOverride) {
    mode = CLAUDE_SSH_DEFAULTS.mode;
  }

  let host = '';
  try {
    host = validateClaudeSshHost(src.host, { required: false });
  } catch {
    host = '';
  }

  let port = null;
  try {
    port = validateClaudeSshPort(src.port);
  } catch {
    port = null;
  }

  const sshBinaryPath = isProjectOverride
    ? ''
    : String(src.sshBinaryPath || '')
        .replace(/[\r\n\u0000\u00b7]/g, '')
        .trim();

  let remoteBinaryPath = '';
  try {
    remoteBinaryPath = validateClaudeSshRemotePath(src.remoteBinaryPath, {
      required: false,
      allowTrailingSlash: false,
      label: 'claude.ssh.remoteBinaryPath',
    });
  } catch {
    remoteBinaryPath = '';
  }
  if (!remoteBinaryPath && !isProjectOverride) {
    remoteBinaryPath = CLAUDE_SSH_DEFAULTS.remoteBinaryPath;
  }

  let remoteCwd = '';
  try {
    remoteCwd = validateClaudeSshRemotePath(src.remoteCwd, {
      required: false,
      allowTrailingSlash: true,
      label: 'claude.ssh.remoteCwd',
    });
  } catch {
    remoteCwd = '';
  }
  if (!remoteCwd && !isProjectOverride) {
    remoteCwd = CLAUDE_SSH_DEFAULTS.remoteCwd;
  }

  let connectTimeoutSec = isProjectOverride ? undefined : CLAUDE_SSH_DEFAULTS.connectTimeoutSec;
  if (src.connectTimeoutSec !== undefined && src.connectTimeoutSec !== null && src.connectTimeoutSec !== '') {
    const n = Number(src.connectTimeoutSec);
    if (Number.isInteger(n) && n >= 1 && n <= 120) {
      connectTimeoutSec = n;
    }
  }

  let maxPayloadBytes = isProjectOverride ? undefined : CLAUDE_SSH_DEFAULTS.maxPayloadBytes;
  if (src.maxPayloadBytes !== undefined && src.maxPayloadBytes !== null && src.maxPayloadBytes !== '') {
    const n = Number(src.maxPayloadBytes);
    if (Number.isInteger(n) && n >= 256 && n <= 2_000_000) {
      maxPayloadBytes = n;
    }
  }

  let serialOnly = isProjectOverride ? undefined : CLAUDE_SSH_DEFAULTS.serialOnly;
  if (typeof src.serialOnly === 'boolean') {
    serialOnly = src.serialOnly;
  }
  if (mode === 'stdin_review') {
    serialOnly = isProjectOverride ? (src.serialOnly !== undefined ? true : undefined) : true;
  }

  let pathMappings = isProjectOverride ? undefined : [];
  try {
    if (src.pathMappings !== undefined || src.pathMap !== undefined) {
      pathMappings = validateClaudeSshPathMappings(src.pathMappings, { pathMap: src.pathMap });
    }
  } catch {
    pathMappings = isProjectOverride ? undefined : [];
  }

  let mirrorRoot = '';
  try {
    mirrorRoot = validateClaudeSshMirrorRoot(src.mirrorRoot, { required: false });
  } catch {
    mirrorRoot = '';
  }
  if (!mirrorRoot && !isProjectOverride) {
    mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot;
  }

  const normalizeIntField = (val, min, max, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    try {
      return parseBoundedInteger(val, { min, max, label: 'claude.ssh' });
    } catch {
      return fallback;
    }
  };
  const maxBundleBytes = normalizeIntField(
    src.maxBundleBytes,
    CLAUDE_SSH_MIRROR_LIMITS.minBundleBytes,
    CLAUDE_SSH_MIRROR_LIMITS.maxBundleBytes,
    isProjectOverride ? undefined : CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  );
  const snapshotTtlHours = normalizeIntField(
    src.snapshotTtlHours,
    CLAUDE_SSH_MIRROR_LIMITS.minSnapshotTtlHours,
    CLAUDE_SSH_MIRROR_LIMITS.maxSnapshotTtlHours,
    isProjectOverride ? undefined : CLAUDE_SSH_DEFAULTS.snapshotTtlHours,
  );
  const maxSnapshots = normalizeIntField(
    src.maxSnapshots,
    CLAUDE_SSH_MIRROR_LIMITS.minMaxSnapshots,
    CLAUDE_SSH_MIRROR_LIMITS.maxMaxSnapshots,
    isProjectOverride ? undefined : CLAUDE_SSH_DEFAULTS.maxSnapshots,
  );
  const cleanupMirrorOnArchive =
    typeof src.cleanupMirrorOnArchive === 'boolean'
      ? src.cleanupMirrorOnArchive
      : isProjectOverride
        ? undefined
        : CLAUDE_SSH_DEFAULTS.cleanupMirrorOnArchive;

  const mirrorExcludePatterns = Array.isArray(src.mirrorExcludePatterns)
    ? sanitizeMirrorFilterListForLoad(
        src.mirrorExcludePatterns,
        validateClaudeSshMirrorExcludePattern,
        CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatterns,
      )
    : isProjectOverride
      ? undefined
      : [];

  const secretScanExemptPaths =
    allowExemptPaths && Array.isArray(src.secretScanExemptPaths)
      ? sanitizeMirrorFilterListForLoad(
          src.secretScanExemptPaths,
          validateClaudeSshSecretScanExemptPath,
          CLAUDE_SSH_MIRROR_LIMITS.maxSecretScanExemptPaths,
        )
      : allowExemptPaths && !isProjectOverride
        ? []
        : undefined;

  const rawContentScanMode =
    typeof src.mirrorContentSecretScanMode === 'string' &&
    !CONTROL_OR_MIDDLE_DOT_RE.test(src.mirrorContentSecretScanMode)
      ? src.mirrorContentSecretScanMode.trim().toLowerCase()
      : '';
  const mirrorContentSecretScanMode = CLAUDE_SSH_MIRROR_CONTENT_SECRET_SCAN_MODES.has(
    rawContentScanMode,
  )
    ? rawContentScanMode
    : isProjectOverride
      ? ''
      : CLAUDE_SSH_DEFAULTS.mirrorContentSecretScanMode;

  const hasMirrorWriteField = 'mirrorWriteMode' in src && src.mirrorWriteMode !== undefined && src.mirrorWriteMode !== null;
  const rawMirrorWriteMode =
    typeof src.mirrorWriteMode === 'string' && !CONTROL_OR_MIDDLE_DOT_RE.test(src.mirrorWriteMode)
      ? src.mirrorWriteMode.trim().toLowerCase()
      : '';
  const mirrorWriteMode = isProjectOverride
    ? hasMirrorWriteField
      ? CLAUDE_SSH_MIRROR_WRITE_MODES.has(rawMirrorWriteMode)
        ? rawMirrorWriteMode
        : 'off'
      : ''
    : CLAUDE_SSH_MIRROR_WRITE_MODES.has(rawMirrorWriteMode)
      ? rawMirrorWriteMode
      : CLAUDE_SSH_DEFAULTS.mirrorWriteMode;

  if (isProjectOverride) {
    const out = {};
    if (mode) out.mode = mode;
    if (host) out.host = host;
    if (port !== null) out.port = port;
    if (remoteBinaryPath) out.remoteBinaryPath = remoteBinaryPath;
    if (remoteCwd) out.remoteCwd = remoteCwd;
    if (connectTimeoutSec !== undefined) out.connectTimeoutSec = connectTimeoutSec;
    if (maxPayloadBytes !== undefined) out.maxPayloadBytes = maxPayloadBytes;
    if (serialOnly !== undefined) out.serialOnly = serialOnly;
    if (Array.isArray(pathMappings) && pathMappings.length > 0) {
      out.pathMappings = pathMappings;
    }
    if (mirrorRoot) out.mirrorRoot = mirrorRoot;
    if (maxBundleBytes !== undefined) out.maxBundleBytes = maxBundleBytes;
    if (snapshotTtlHours !== undefined) out.snapshotTtlHours = snapshotTtlHours;
    if (maxSnapshots !== undefined) out.maxSnapshots = maxSnapshots;
    if (cleanupMirrorOnArchive !== undefined) out.cleanupMirrorOnArchive = cleanupMirrorOnArchive;
    if (Array.isArray(mirrorExcludePatterns) && mirrorExcludePatterns.length > 0) {
      out.mirrorExcludePatterns = mirrorExcludePatterns;
    }
    if (Array.isArray(secretScanExemptPaths) && secretScanExemptPaths.length > 0) {
      out.secretScanExemptPaths = secretScanExemptPaths;
    }
    if (mirrorContentSecretScanMode) {
      out.mirrorContentSecretScanMode = mirrorContentSecretScanMode;
    }
    if (mirrorWriteMode) {
      out.mirrorWriteMode = mirrorWriteMode;
    }
    return out;
  }

  return {
    mode,
    host,
    port,
    sshBinaryPath,
    remoteBinaryPath,
    remoteCwd,
    connectTimeoutSec,
    maxPayloadBytes,
    serialOnly: mode === 'stdin_review' ? true : Boolean(serialOnly),
    pathMappings: Array.isArray(pathMappings) ? pathMappings : [],
    mirrorRoot,
    maxBundleBytes,
    snapshotTtlHours,
    maxSnapshots,
    cleanupMirrorOnArchive: Boolean(cleanupMirrorOnArchive),
    mirrorExcludePatterns: Array.isArray(mirrorExcludePatterns) ? mirrorExcludePatterns : [],
    mirrorContentSecretScanMode,
    mirrorWriteMode,
    ...(allowExemptPaths
      ? { secretScanExemptPaths: Array.isArray(secretScanExemptPaths) ? secretScanExemptPaths : [] }
      : {}),
  };
}

export function validateClaudeSshConfigPatch(rawSsh, { isProjectOverride = false } = {}) {
  if (rawSsh === null) {
    return isProjectOverride
      ? { ok: true, value: null }
      : { ok: false, error: 'Invalid claude.ssh payload: expected an object.' };
  }
  if (!rawSsh || typeof rawSsh !== 'object' || Array.isArray(rawSsh)) {
    return { ok: false, error: 'Invalid claude.ssh payload: expected an object.' };
  }
  if (
    isProjectOverride &&
    'sshBinaryPath' in rawSsh &&
    rawSsh.sshBinaryPath !== undefined &&
    rawSsh.sshBinaryPath !== null
  ) {
    return {
      ok: false,
      error: 'Invalid claude.ssh.sshBinaryPath: project-level settings cannot override sshBinaryPath.',
    };
  }
  if ('sshBinaryPath' in rawSsh && rawSsh.sshBinaryPath !== undefined && rawSsh.sshBinaryPath !== null) {
    if (
      typeof rawSsh.sshBinaryPath !== 'string' ||
      CONTROL_OR_MIDDLE_DOT_RE.test(rawSsh.sshBinaryPath)
    ) {
      return {
        ok: false,
        error: 'Invalid claude.ssh.sshBinaryPath: expected a clean path string.',
      };
    }
  }

  let validatedMode = '';
  if ('mode' in rawSsh && rawSsh.mode !== undefined) {
    const rawMode = rawSsh.mode;
    const isClear =
      isProjectOverride &&
      (rawMode === null ||
        (typeof rawMode === 'string' &&
          (rawMode.trim() === '' || rawMode.trim().toLowerCase() === 'inherit')));
    if (!isClear) {
      if (typeof rawMode !== 'string' || !CLAUDE_SSH_MODE_SET.has(rawMode.trim().toLowerCase())) {
        return {
          ok: false,
          error: `Invalid claude.ssh.mode "${String(rawMode)}". Expected stdin_review, remote_mirror, or remote_workspace.`,
        };
      }
      validatedMode = rawMode.trim().toLowerCase();
    }
  }

  try {
    if ('host' in rawSsh && rawSsh.host !== undefined) {
      if (rawSsh.host !== null || !isProjectOverride) {
        validateClaudeSshHost(rawSsh.host, { required: false });
      }
    }
    if ('port' in rawSsh && rawSsh.port !== undefined) {
      validateClaudeSshPort(rawSsh.port);
    }
    if ('remoteBinaryPath' in rawSsh && rawSsh.remoteBinaryPath !== undefined) {
      if (rawSsh.remoteBinaryPath !== null || !isProjectOverride) {
        validateClaudeSshRemotePath(rawSsh.remoteBinaryPath, {
          required: false,
          allowTrailingSlash: false,
          label: 'claude.ssh.remoteBinaryPath',
        });
      }
    }
    if ('remoteCwd' in rawSsh && rawSsh.remoteCwd !== undefined) {
      if (rawSsh.remoteCwd !== null || !isProjectOverride) {
        validateClaudeSshRemotePath(rawSsh.remoteCwd, {
          required: false,
          allowTrailingSlash: true,
          label: 'claude.ssh.remoteCwd',
        });
      }
    }
    if ('mirrorRoot' in rawSsh && rawSsh.mirrorRoot !== undefined) {
      if (rawSsh.mirrorRoot !== null || !isProjectOverride) {
        validateClaudeSshMirrorRoot(rawSsh.mirrorRoot, { required: false });
      }
    }
    if ('pathMappings' in rawSsh || 'pathMap' in rawSsh) {
      const hasMappingsField = 'pathMappings' in rawSsh && rawSsh.pathMappings !== undefined;
      if (hasMappingsField && rawSsh.pathMappings === null && isProjectOverride) {
        // Explicit clear in project override
      } else if (hasMappingsField || ('pathMap' in rawSsh && rawSsh.pathMap !== undefined)) {
        validateClaudeSshPathMappings(
          hasMappingsField ? rawSsh.pathMappings : undefined,
          { pathMap: rawSsh.pathMap },
        );
      }
    }
    if ('mirrorExcludePatterns' in rawSsh && rawSsh.mirrorExcludePatterns !== undefined) {
      validateClaudeSshMirrorExcludePatterns(rawSsh.mirrorExcludePatterns, {
        allowNull: isProjectOverride,
      });
    }
    if ('secretScanExemptPaths' in rawSsh && rawSsh.secretScanExemptPaths !== undefined) {
      validateClaudeSshSecretScanExemptPaths(rawSsh.secretScanExemptPaths, {
        isProjectOverride,
        allowNull: isProjectOverride,
      });
    }
    if ('mirrorContentSecretScanMode' in rawSsh && rawSsh.mirrorContentSecretScanMode !== undefined) {
      validateClaudeSshMirrorContentSecretScanMode(rawSsh.mirrorContentSecretScanMode, {
        isProjectOverride,
        allowNull: isProjectOverride,
      });
    }
    if ('mirrorWriteMode' in rawSsh && rawSsh.mirrorWriteMode !== undefined) {
      validateClaudeSshMirrorWriteMode(rawSsh.mirrorWriteMode, {
        isProjectOverride,
        allowNull: isProjectOverride,
      });
    }
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'Invalid claude.ssh configuration.',
      ...(err?.code ? { errorCode: err.code } : {}),
    };
  }

  const intFieldSpecs = [
    { key: 'connectTimeoutSec', min: 1, max: 120 },
    { key: 'maxPayloadBytes', min: 256, max: 2_000_000 },
    {
      key: 'maxBundleBytes',
      min: CLAUDE_SSH_MIRROR_LIMITS.minBundleBytes,
      max: CLAUDE_SSH_MIRROR_LIMITS.maxBundleBytes,
    },
    {
      key: 'snapshotTtlHours',
      min: CLAUDE_SSH_MIRROR_LIMITS.minSnapshotTtlHours,
      max: CLAUDE_SSH_MIRROR_LIMITS.maxSnapshotTtlHours,
    },
    {
      key: 'maxSnapshots',
      min: CLAUDE_SSH_MIRROR_LIMITS.minMaxSnapshots,
      max: CLAUDE_SSH_MIRROR_LIMITS.maxMaxSnapshots,
    },
  ];
  for (const spec of intFieldSpecs) {
    if (spec.key in rawSsh && rawSsh[spec.key] !== undefined) {
      const rawVal = rawSsh[spec.key];
      if (!(isProjectOverride && (rawVal === null || rawVal === ''))) {
        try {
          parseBoundedInteger(rawVal, {
            min: spec.min,
            max: spec.max,
            label: `claude.ssh.${spec.key}`,
          });
        } catch (err) {
          return { ok: false, error: err?.message || `Invalid claude.ssh.${spec.key}.` };
        }
      }
    }
  }
  if ('cleanupMirrorOnArchive' in rawSsh && rawSsh.cleanupMirrorOnArchive !== undefined) {
    const rawClean = rawSsh.cleanupMirrorOnArchive;
    if (!(isProjectOverride && rawClean === null) && typeof rawClean !== 'boolean') {
      return {
        ok: false,
        error: 'Invalid claude.ssh.cleanupMirrorOnArchive: expected a boolean.',
      };
    }
  }
  if ('serialOnly' in rawSsh && rawSsh.serialOnly !== undefined) {
    const rawSerial = rawSsh.serialOnly;
    if (!(isProjectOverride && rawSerial === null)) {
      if (typeof rawSerial !== 'boolean') {
        return { ok: false, error: 'Invalid claude.ssh.serialOnly: expected a boolean.' };
      }
      if (validatedMode === 'stdin_review' && rawSerial === false) {
        return {
          ok: false,
          error: 'Invalid claude.ssh.serialOnly: stdin_review mode forbids serialOnly: false.',
        };
      }
    }
  }
  return { ok: true, value: rawSsh };
}

export function shellQuotePosix(str) {
  const s = String(str ?? '');
  if (/[\u0000\r\n]/.test(s)) {
    throw makeHttpError('POSIX shell argument cannot contain NUL, CR, or LF characters.');
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function formatPosixPathExpr(remotePath) {
  const clean = validateClaudeSshRemotePath(remotePath, {
    required: true,
    allowTrailingSlash: true,
    label: 'remotePath',
  });
  if (clean.startsWith('~/')) {
    return `"$HOME"/${shellQuotePosix(clean.slice(2))}`;
  }
  return shellQuotePosix(clean);
}

const POSIX_UTF8_LOCALE_EXPORT =
  'if command -v locale >/dev/null 2>&1; then if locale -a 2>/dev/null | grep -qiE "^en_US\\.utf-?8$"; then export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8; elif locale -a 2>/dev/null | grep -qiE "^C\\.utf-?8$"; then export LANG=C.UTF-8 LC_ALL=C.UTF-8; else export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8; fi; else export LANG=C.UTF-8 LC_ALL=C.UTF-8; fi';

export function wrapPosixShCommand(script) {
  return `exec /bin/sh -c ${shellQuotePosix(script)}`;
}

export function buildSshTransportArgs({
  host,
  port = null,
  connectTimeoutSec = CLAUDE_SSH_DEFAULTS.connectTimeoutSec,
  remoteCommand,
} = {}) {
  const validHost = validateClaudeSshHost(host, { required: true });
  const validPort = validateClaudeSshPort(port);
  const timeoutNum = Number(connectTimeoutSec);
  const effectiveTimeout =
    Number.isInteger(timeoutNum) && timeoutNum >= 1 && timeoutNum <= 120
      ? timeoutNum
      : CLAUDE_SSH_DEFAULTS.connectTimeoutSec;
  if (typeof remoteCommand !== 'string' || !remoteCommand.trim() || /[\u0000\r\n]/.test(remoteCommand)) {
    throw makeHttpError('Invalid SSH remoteCommand: expected a non-empty single-line command.');
  }
  const args = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${effectiveTimeout}`,
    '-o',
    'ForwardAgent=no',
    '-o',
    'ForwardX11=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'PermitLocalCommand=no',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
  ];
  if (validPort) {
    args.push('-p', String(validPort));
  }
  args.push('--', validHost, remoteCommand);
  return args;
}

export function isEffectiveWritableMirrorArgsConfig({
  threadType = 'worktree',
  createWorktree = true,
  isWorktree = false,
  mirrorWritable = false,
  mirrorWriteMode = 'off',
} = {}) {
  const normType = String(threadType || '').trim().toLowerCase();
  const isReadOnlyType =
    normType === 'readonly' ||
    normType === 'read-only' ||
    normType === 'read_only' ||
    normType === 'review';
  if (isReadOnlyType || !createWorktree || !isWorktree) {
    return false;
  }
  const normWrite =
    typeof mirrorWriteMode === 'string' ? mirrorWriteMode.trim().toLowerCase() : '';
  return Boolean(
    mirrorWritable || (CLAUDE_SSH_MIRROR_WRITE_MODES.has(normWrite) && normWrite !== 'off'),
  );
}

export function buildClaudeSshExecArgs({
  sshMode = 'stdin_review',
  sessionId = '',
  model = '',
  effort = '',
  reasoningEffort = '',
  threadType = 'worktree',
  createWorktree = true,
  isWorktree = false,
  permissionMode = '',
  forceReadOnly = false,
  hasImageAttachments = false,
  images = [],
  ephemeral = false,
  mirrorWritable = false,
  mirrorWriteMode = 'off',
} = {}) {
  if (!CLAUDE_SSH_MODE_SET.has(sshMode)) {
    throw makeHttpError(`Invalid SSH mode "${sshMode}".`);
  }
  if (sshMode === 'stdin_review') {
    const validModel = validateClaudeModelSlug(model);
    const validEffort = validateClaudeEffort(effort || reasoningEffort);
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'dontAsk',
      '--no-session-persistence',
      '--tools',
      '',
      '--setting-sources',
      'user',
      '--strict-mcp-config',
      '--disallowedTools',
      'mcp__*',
    ];
    if (validModel) args.push('--model', validModel);
    if (validEffort) args.push('--effort', validEffort);
    return args;
  }
  if (sshMode === 'remote_mirror') {
    if (Boolean(hasImageAttachments) || (Array.isArray(images) && images.length > 0)) {
      throw makeHttpError(
        'Claude Code SSH remote_mirror mode Phase 1 does not support image attachments.',
        400,
        'claude_ssh_remote_mirror_images_forbidden',
      );
    }
    const effectiveWritable = isEffectiveWritableMirrorArgsConfig({
      threadType,
      createWorktree,
      isWorktree,
      mirrorWritable,
      mirrorWriteMode,
    });
    if (!effectiveWritable) {
      return buildClaudeBaseArgs({
        sessionId,
        model,
        effort,
        reasoningEffort,
        threadType: threadType === 'review' ? 'review' : 'readonly',
        createWorktree: false,
        isWorktree: false,
        permissionMode: 'dontAsk',
        hasImageAttachments: false,
        images: [],
        ephemeral,
      });
    }
    const validSessionId = sessionId ? validateClaudeSessionId(sessionId) : '';
    const validModel = validateClaudeModelSlug(model);
    const validEffort = validateClaudeEffort(effort || reasoningEffort);
    const rawExplicitPerm = String(permissionMode ?? '').trim();
    if (rawExplicitPerm && rawExplicitPerm !== CLAUDE_SSH_MIRROR_DEFAULT_EDIT_PERMISSION_MODE) {
      throw makeHttpError(
        `Writable remote_mirror locks permission mode to "${CLAUDE_SSH_MIRROR_DEFAULT_EDIT_PERMISSION_MODE}"; explicit override "${rawExplicitPerm}" is forbidden.`,
        400,
        'claude_ssh_mirror_writable_permission_forbidden',
      );
    }
    const effectivePerm = CLAUDE_SSH_MIRROR_DEFAULT_EDIT_PERMISSION_MODE;
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (validSessionId) args.push('--resume', validSessionId);
    args.push('--permission-mode', effectivePerm);
    args.push('--tools', CLAUDE_SSH_MIRROR_EDIT_TOOLS);
    args.push('--setting-sources', 'user');
    args.push('--strict-mcp-config');
    args.push('--disallowedTools', 'mcp__*');
    if (validModel) args.push('--model', validModel);
    if (validEffort) args.push('--effort', validEffort);
    if (ephemeral) args.push('--no-session-persistence');
    return args;
  }
  return buildClaudeBaseArgs({
    sessionId,
    model,
    effort,
    reasoningEffort,
    threadType,
    createWorktree,
    isWorktree,
    permissionMode,
    forceReadOnly,
    hasImageAttachments,
    images,
    ephemeral,
  });
}

function assertValidStdinReviewClaudeArgs(args) {
  if (!Array.isArray(args)) {
    throw makeHttpError('Invalid claudeArgs for stdin_review.');
  }
  if (args.includes('--bare')) {
    throw makeHttpError('Forbidden "--bare" argument detected in SSH Claude command.');
  }
  if (args.includes('--resume') || args.includes('--input-format')) {
    throw makeHttpError('Forbidden stateful or multimodal argument in stdin_review mode.');
  }
  const idxVal = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
  };
  if (
    !args.includes('-p') ||
    idxVal('--output-format') !== 'stream-json' ||
    !args.includes('--verbose') ||
    idxVal('--permission-mode') !== 'dontAsk' ||
    !args.includes('--no-session-persistence') ||
    idxVal('--tools') !== '' ||
    idxVal('--setting-sources') !== 'user' ||
    !args.includes('--strict-mcp-config') ||
    idxVal('--disallowedTools') !== 'mcp__*'
  ) {
    throw makeHttpError('stdin_review claudeArgs must enforce strict diskless read-only flags.');
  }
}

export function assertValidRemoteMirrorClaudeArgs(args, { writable = false } = {}) {
  if (!Array.isArray(args)) {
    throw makeHttpError('Invalid claudeArgs for remote_mirror.');
  }
  const FORBIDDEN_FLAGS_LOWER = new Set([
    '--dangerously-skip-permissions',
    '--allow-dangerously-skip-permissions',
    '--allowedtools',
    '--allowed-tools',
    '--settings',
    '--mcp-config',
    '--add-dir',
    '--plugin-dir',
  ]);
  const SINGLE_FLAG_RULES = [
    {
      key: 'permissionMode',
      label: '--permission-mode',
      matches: (fl) => fl === '--permission-mode',
      eqMsg: 'Malformed "--permission-mode=" form; use separated "--permission-mode <mode>".',
      eqCode: 'claude_ssh_mirror_writable_permission_forbidden',
      dupMsg: 'Duplicate "--permission-mode" argument detected in remote_mirror SSH Claude command.',
      dupCode: 'claude_ssh_mirror_writable_permission_forbidden',
    },
    {
      key: 'tools',
      label: '--tools',
      matches: (fl) => fl === '--tools',
      eqMsg: 'Malformed "--tools=" form; use separated "--tools <list>".',
      eqCode: 'claude_ssh_remote_mirror_forbidden_arg',
      dupMsg: 'Duplicate "--tools" argument detected in remote_mirror SSH Claude command.',
      dupCode: 'claude_ssh_remote_mirror_forbidden_arg',
    },
    {
      key: 'settingSources',
      label: '--setting-sources',
      matches: (fl) => fl === '--setting-sources',
      eqMsg: 'Malformed "--setting-sources=" form; use separated "--setting-sources user".',
      eqCode: 'claude_ssh_remote_mirror_forbidden_arg',
      dupMsg: 'Duplicate "--setting-sources" argument detected in remote_mirror SSH Claude command.',
      dupCode: 'claude_ssh_remote_mirror_forbidden_arg',
    },
    {
      key: 'disallowedTools',
      label: '--disallowedTools',
      matches: (fl) => fl === '--disallowedtools' || fl === '--disallowed-tools',
      eqMsg: 'Malformed "--disallowedTools=" form; use separated "--disallowedTools mcp__*".',
      eqCode: 'claude_ssh_remote_mirror_forbidden_arg',
      dupMsg: 'Duplicate "--disallowedTools" argument detected in remote_mirror SSH Claude command.',
      dupCode: 'claude_ssh_remote_mirror_forbidden_arg',
    },
    {
      key: 'outputFormat',
      label: '--output-format',
      matches: (fl) => fl === '--output-format',
      eqMsg: 'Malformed "--output-format=" form; use separated "--output-format stream-json".',
      eqCode: 'claude_ssh_remote_mirror_forbidden_arg',
      dupMsg: 'Duplicate "--output-format" argument detected in remote_mirror SSH Claude command.',
      dupCode: 'claude_ssh_remote_mirror_forbidden_arg',
    },
    {
      key: 'strictMcp',
      label: '--strict-mcp-config',
      matches: (fl) => fl === '--strict-mcp-config',
      eqMsg: 'Malformed "--strict-mcp-config=" form; use standalone "--strict-mcp-config".',
      eqCode: 'claude_ssh_remote_mirror_forbidden_arg',
      dupMsg: 'Duplicate "--strict-mcp-config" argument detected in remote_mirror SSH Claude command.',
      dupCode: 'claude_ssh_remote_mirror_forbidden_arg',
    },
  ];
  const flagCounts = Object.fromEntries(SINGLE_FLAG_RULES.map((r) => [r.key, 0]));
  for (let i = 0; i < args.length; i += 1) {
    const rawArg = String(args[i] ?? '');
    const eqIdx = rawArg.indexOf('=');
    const flagName = eqIdx >= 0 ? rawArg.slice(0, eqIdx) : rawArg;
    const flagLower = flagName.toLowerCase();
    if (flagLower === '--bare' || flagLower === '--input-format') {
      throw makeHttpError(
        'Forbidden argument detected in remote_mirror SSH Claude command.',
        400,
        'claude_ssh_remote_mirror_forbidden_arg',
      );
    }
    if (FORBIDDEN_FLAGS_LOWER.has(flagLower)) {
      throw makeHttpError(
        `Forbidden privilege/config argument "${flagName}" detected in remote_mirror SSH Claude command.`,
        400,
        'claude_ssh_remote_mirror_forbidden_arg',
      );
    }
    for (const rule of SINGLE_FLAG_RULES) {
      if (rule.matches(flagLower)) {
        flagCounts[rule.key] += 1;
        if (eqIdx >= 0) {
          throw makeHttpError(rule.eqMsg, 400, rule.eqCode);
        }
      }
    }
  }
  for (const rule of SINGLE_FLAG_RULES) {
    if (flagCounts[rule.key] > 1) {
      throw makeHttpError(rule.dupMsg, 400, rule.dupCode);
    }
  }
  const idxValAny = (flagsLower) => {
    const flagSet = new Set(flagsLower);
    const i = args.findIndex((a) => flagSet.has(String(a ?? '').toLowerCase()));
    return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
  };
  const hasFlagAny = (flagsLower) => {
    const flagSet = new Set(flagsLower);
    return args.some((a) => flagSet.has(String(a ?? '').toLowerCase()));
  };
  const toolsVal = idxValAny(['--tools']);
  const permVal = idxValAny(['--permission-mode']);
  const hasCoreIsolation =
    hasFlagAny(['-p']) &&
    idxValAny(['--output-format']) === 'stream-json' &&
    hasFlagAny(['--verbose']) &&
    idxValAny(['--setting-sources']) === 'user' &&
    hasFlagAny(['--strict-mcp-config']) &&
    idxValAny(['--disallowedtools', '--disallowed-tools']) === 'mcp__*';

  if (!writable) {
    if (!hasCoreIsolation || permVal !== 'dontAsk' || toolsVal !== 'Read,Grep,Glob') {
      throw makeHttpError(
        'remote_mirror claudeArgs must enforce strict read-only snapshot flags (dontAsk + Read,Grep,Glob + isolated user settings/MCP).',
      );
    }
    return;
  }

  const toolsList = String(toolsVal || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (toolsList.some((tool) => tool.toLowerCase() === 'bash')) {
    throw makeHttpError(
      'Forbidden Bash tool detected in writable remote_mirror SSH Claude command.',
      400,
      'claude_ssh_remote_mirror_bash_forbidden',
    );
  }
  if (permVal !== CLAUDE_SSH_MIRROR_DEFAULT_EDIT_PERMISSION_MODE) {
    throw makeHttpError(
      `Writable remote_mirror claudeArgs must lock --permission-mode to "${CLAUDE_SSH_MIRROR_DEFAULT_EDIT_PERMISSION_MODE}" (got "${String(permVal || '')}").`,
      400,
      'claude_ssh_mirror_writable_permission_forbidden',
    );
  }
  if (!hasCoreIsolation || toolsVal !== CLAUDE_SSH_MIRROR_EDIT_TOOLS) {
    throw makeHttpError(
      `Writable remote_mirror claudeArgs must enforce --tools ${CLAUDE_SSH_MIRROR_EDIT_TOOLS} (no Bash) and isolated user settings/MCP.`,
    );
  }
}

export function buildRemoteClaudeTurnCommand({
  sshMode = 'stdin_review',
  remoteWorkDir = '/tmp',
  remoteBinaryPath = CLAUDE_SSH_DEFAULTS.remoteBinaryPath,
  claudeArgs = null,
  runToken = '',
  model = '',
  effort = '',
  reasoningEffort = '',
  sessionId = '',
  threadType = 'worktree',
  createWorktree = true,
  isWorktree = false,
  permissionMode = '',
  hasImageAttachments = false,
  images = [],
  ephemeral = false,
  mirrorWritable = false,
  mirrorWriteMode = 'off',
} = {}) {
  if (!CLAUDE_SSH_MODE_SET.has(sshMode)) {
    throw makeHttpError(`Invalid SSH mode "${sshMode}".`);
  }
  const validRemoteWorkDir = validateClaudeSshRemotePath(remoteWorkDir, {
    required: true,
    allowTrailingSlash: true,
    label: 'remoteWorkDir',
  });
  const validRemoteBin = validateClaudeSshRemotePath(remoteBinaryPath, {
    required: true,
    allowTrailingSlash: false,
    label: 'remoteBinaryPath',
  });
  const effectiveToken = runToken
    ? String(runToken).trim()
    : randomBytes(16).toString('hex');
  if (!CLAUDE_SSH_RUN_TOKEN_RE.test(effectiveToken)) {
    throw makeHttpError(`Invalid SSH runToken "${effectiveToken}".`);
  }

  const effectiveMirrorWritable = Array.isArray(claudeArgs)
    ? Boolean(mirrorWritable)
    : isEffectiveWritableMirrorArgsConfig({
        threadType,
        createWorktree,
        isWorktree,
        mirrorWritable,
        mirrorWriteMode,
      });

  const finalArgs = Array.isArray(claudeArgs)
    ? claudeArgs.map((a) => String(a ?? ''))
    : buildClaudeSshExecArgs({
        sshMode,
        sessionId,
        model,
        effort,
        reasoningEffort,
        threadType,
        createWorktree,
        isWorktree,
        permissionMode,
        hasImageAttachments,
        images,
        ephemeral,
        mirrorWritable: effectiveMirrorWritable,
        mirrorWriteMode,
      });

  if (finalArgs.includes('--bare')) {
    throw makeHttpError('Forbidden "--bare" argument detected in SSH Claude command.');
  }
  if (sshMode === 'stdin_review') {
    assertValidStdinReviewClaudeArgs(finalArgs);
  } else if (sshMode === 'remote_mirror') {
    assertValidRemoteMirrorClaudeArgs(finalArgs, { writable: effectiveMirrorWritable });
  }

  const quotedArgs = finalArgs.map((arg) => shellQuotePosix(arg)).join(' ');
  const workDirExpr = formatPosixPathExpr(validRemoteWorkDir);
  const binExpr = formatPosixPathExpr(validRemoteBin);
  const tokenQuoted = shellQuotePosix(effectiveToken);

  const innerScript = [
    `cd ${workDirExpr} || exit 1`,
    'unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_CHILD_SESSION',
    POSIX_UTF8_LOCALE_EXPORT,
    `export APT_SSH_RUN_TOKEN=${tokenQuoted}`,
    `printf '{"type":"pt.ssh_meta","remotePid":%d,"runToken":"%s"}\\n' "$$" ${tokenQuoted}`,
    `exec ${binExpr} ${quotedArgs}`,
  ].join('; ');
  return wrapPosixShCommand(innerScript);
}

function isValidSshExecutablePath(candidate, platform = process.platform) {
  const clean = String(candidate || '').trim();
  if (!clean || /\.(?:ps1|sh|cmd|bat|mjs|cjs|js)$/i.test(clean)) return false;
  if (!isRegularFile(clean)) return false;
  if (platform === 'win32' && extname(clean).toLowerCase() !== '.exe') return false;
  return true;
}

export function discoverSshCandidates({
  configuredPath = '',
  platform = process.platform,
  env = process.env,
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
} = {}) {
  const seen = new Set();
  const candidates = [];
  const push = (p, source) => {
    const clean = String(p || '').trim();
    if (!clean) return;
    const resolved = normalizeTargetPath(clean);
    const dedupKey = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupKey)) return;
    if (isValidSshExecutablePath(resolved, platform)) {
      seen.add(dedupKey);
      candidates.push({ path: resolved, source });
    }
  };

  // 1. Explicit configured sshBinaryPath (fail-closed: never fall back to PATH/standard if provided)
  const rawCfg = String(configuredPath || '').trim();
  if (rawCfg) {
    if (!CONTROL_OR_MIDDLE_DOT_RE.test(rawCfg)) {
      if (isValidSshExecutablePath(rawCfg, platform)) {
        push(rawCfg, 'configured');
      } else if (isDirectory(rawCfg)) {
        push(join(rawCfg, platform === 'win32' ? 'ssh.exe' : 'ssh'), 'configured');
      }
    }
    return candidates;
  }

  // 2. PATH pure-FS scan (+ optional which/where when skipSystemPathLookup is false)
  const pathNames = platform === 'win32' ? ['ssh.exe'] : ['ssh'];
  const envHits = scanPathEnvDirectories(pathNames, { env, platform });
  const whichHits = skipSystemPathLookup
    ? []
    : queryPathLookup('ssh', { platform, env, execFileSyncFn });
  for (const hit of [...envHits, ...whichHits]) {
    push(hit, 'path');
  }

  // 3. Platform well-known fallbacks
  if (platform === 'win32') {
    const sysRoot = String(env?.SystemRoot || env?.WINDIR || 'C:\\Windows').trim();
    const pf = String(
      env?.ProgramFiles !== undefined ? env.ProgramFiles : 'C:\\Program Files',
    ).trim();
    const pf86 = String(
      env?.['ProgramFiles(x86)'] !== undefined
        ? env['ProgramFiles(x86)']
        : 'C:\\Program Files (x86)',
    ).trim();
    if (sysRoot) push(join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe'), 'system32-openssh');
    if (pf) push(join(pf, 'Git', 'usr', 'bin', 'ssh.exe'), 'git-openssh');
    if (pf86) push(join(pf86, 'Git', 'usr', 'bin', 'ssh.exe'), 'git-openssh-x86');
    if (pf) push(join(pf, 'OpenSSH', 'ssh.exe'), 'program-files-openssh');
  } else {
    push('/usr/bin/ssh', 'usr-bin');
    push('/usr/local/bin/ssh', 'usr-local-bin');
    push('/opt/homebrew/bin/ssh', 'homebrew');
  }

  return candidates;
}

export function resolveSshExecutable(opts = {}) {
  const candidates = discoverSshCandidates(opts);
  if (candidates.length > 0) {
    const first = candidates[0];
    return {
      found: true,
      binaryPath: first.path,
      source: first.source,
      spawnTarget: {
        command: first.path,
        prefixArgs: [],
        resolvedType: 'native',
        sourcePath: first.path,
      },
      candidates,
    };
  }
  return {
    found: false,
    binaryPath: '',
    source: '',
    spawnTarget: null,
    candidates,
  };
}

function resolvePathForMappingWithNearestRealpath(targetPath) {
  const clean = String(targetPath || '').trim();
  if (!clean) return '';
  if (isWindowsPathFormat(clean)) {
    let cur = win32Path.resolve(clean);
    const tail = [];
    for (let i = 0; i < 64; i++) {
      if (existsSync(cur)) {
        try {
          const realBase = realpathSync(cur);
          return tail.length > 0 ? win32Path.join(realBase, ...tail) : realBase;
        } catch {
          return clean;
        }
      }
      const parent = win32Path.dirname(cur);
      if (!parent || parent === cur) break;
      tail.unshift(win32Path.basename(cur));
      cur = parent;
    }
    return win32Path.resolve(clean);
  }
  let cur = posixPath.resolve(clean);
  const tail = [];
  for (let i = 0; i < 64; i++) {
    if (existsSync(cur)) {
      try {
        const realBase = realpathSync(cur);
        return tail.length > 0 ? posixPath.join(realBase, ...tail) : realBase;
      } catch {
        return clean;
      }
    }
    const parent = posixPath.dirname(cur);
    if (!parent || parent === cur) break;
    tail.unshift(posixPath.basename(cur));
    cur = parent;
  }
  return posixPath.resolve(clean);
}

function normalizePathForPrefixMatch(p) {
  const isWin = isWindowsPathFormat(p);
  let s = String(p || '').trim().replace(/\\/g, '/');
  if (s.startsWith('//?/UNC/')) s = `//${s.slice('//?/UNC/'.length)}`;
  else if (s.startsWith('//?/')) s = s.slice('//?/'.length);
  if (isWin && /^[A-Za-z]:\/$/.test(s)) {
    return { norm: s, cmp: s.toLowerCase(), isWin: true };
  }
  if (s === '/') {
    return { norm: '/', cmp: '/', isWin: false };
  }
  const clean = s.replace(/\/+$/, '');
  return {
    norm: clean,
    cmp: isWin ? clean.toLowerCase() : clean,
    isWin,
  };
}

export function mapLocalPathToRemotePosix(localPath, pathMappings = [], { resolveSymlinks = true } = {}) {
  if (typeof localPath !== 'string' || !localPath.trim()) {
    throw makeHttpError('Local workspace path is required for SSH remote_workspace path mapping.');
  }
  if (CONTROL_OR_MIDDLE_DOT_RE.test(localPath)) {
    throw makeHttpError('Invalid local path: control or middle-dot characters are forbidden.');
  }
  const rawSegs = localPath.trim().split(/[\\/]+/);
  if (rawSegs.some((seg) => seg === '..')) {
    throw makeHttpError(`Invalid local path "${localPath}": ".." traversal segments are forbidden.`);
  }
  if (!isValidLocalAbsolutePrefix(localPath)) {
    throw makeHttpError(
      `Invalid local path "${localPath}": expected an absolute path for SSH mapping.`,
    );
  }

  const effectiveLocal = resolveSymlinks
    ? resolvePathForMappingWithNearestRealpath(localPath)
    : localPath.trim();
  const localNorm = normalizePathForPrefixMatch(effectiveLocal);

  const mappings = validateClaudeSshPathMappings(pathMappings);
  const normalizedMappings = mappings.map((m) => {
    const resolvedPrefix = resolveSymlinks
      ? resolvePathForMappingWithNearestRealpath(m.localPrefix)
      : m.localPrefix;
    const prefixNorm = normalizePathForPrefixMatch(resolvedPrefix);
    return {
      ...m,
      prefixCmp: prefixNorm.cmp,
      prefixNorm: prefixNorm.norm,
      isWin: prefixNorm.isWin,
    };
  });

  // Longest prefix wins
  normalizedMappings.sort((a, b) => b.prefixCmp.length - a.prefixCmp.length);

  for (const m of normalizedMappings) {
    if (m.isWin !== localNorm.isWin) continue;
    const prefixCmp = m.prefixCmp;
    let matched = false;
    let tail = '';
    if (localNorm.cmp === prefixCmp) {
      matched = true;
      tail = '';
    } else if (prefixCmp === '/' || (m.isWin && /^[a-z]:\/$/.test(prefixCmp))) {
      if (localNorm.cmp.startsWith(prefixCmp)) {
        matched = true;
        tail = localNorm.norm.slice(prefixCmp.length);
      }
    } else if (localNorm.cmp.startsWith(`${prefixCmp}/`)) {
      matched = true;
      tail = localNorm.norm.slice(prefixCmp.length + 1);
    }
    if (!matched) continue;

    if (tail) {
      const tailSegs = tail.split('/');
      if (tailSegs.some((seg) => seg === '..')) {
        throw makeHttpError('Mapped relative path contains forbidden ".." segment.');
      }
    }
    const baseRemote = m.remotePrefix === '/' ? '' : m.remotePrefix.replace(/\/+$/, '');
    const result = tail ? `${baseRemote}/${tail}` : m.remotePrefix;
    return validateClaudeSshRemotePath(result, {
      required: true,
      allowTrailingSlash: true,
      label: 'mapped remoteWorkDir',
    });
  }

  throw makeHttpError(
    `Local path "${localPath}" is not covered by any claude.ssh.pathMappings rule. Add a parent directory mapping covering both the main repository and sibling Git worktrees (located under .worktrees/<repo>/ next to the main repository).`,
    400,
    'claude_ssh_path_unmapped',
  );
}

export function mapRemotePosixPathToLocal(remotePath, remoteWorkDir, localWorkDir) {
  const rawRemote = String(remotePath || '').trim();
  const rawBaseRemote = String(remoteWorkDir || '').trim();
  const rawBaseLocal = String(localWorkDir || '').trim();
  if (!rawRemote || !rawBaseRemote || !rawBaseLocal) return '';
  if (
    CONTROL_OR_MIDDLE_DOT_RE.test(rawRemote) ||
    CONTROL_OR_MIDDLE_DOT_RE.test(rawBaseRemote) ||
    CONTROL_OR_MIDDLE_DOT_RE.test(rawBaseLocal)
  ) {
    return '';
  }
  if (!rawRemote.startsWith('/') || !rawBaseRemote.startsWith('/')) return '';
  if (rawRemote.includes('\\') || rawBaseRemote.includes('\\')) return '';
  if (rawRemote.split('/').some((seg) => seg === '..')) return '';
  if (rawBaseRemote.split('/').some((seg) => seg === '..')) return '';

  const normRemoteTarget = posixPath.resolve(rawRemote);
  const normRemoteBase = posixPath.resolve(rawBaseRemote);
  if (normRemoteBase === '/') return '';

  const rel = posixPath.relative(normRemoteBase, normRemoteTarget);
  if (
    rel === '..' ||
    rel.startsWith('../') ||
    posixPath.isAbsolute(rel)
  ) {
    return '';
  }
  const relParts = rel && rel !== '.' ? rel.split('/').filter(Boolean) : [];
  if (relParts.some((seg) => seg === '..' || seg === '.')) return '';

  if (isWindowsPathFormat(rawBaseLocal)) {
    return relParts.length > 0
      ? win32Path.join(rawBaseLocal, ...relParts)
      : win32Path.resolve(rawBaseLocal);
  }
  return relParts.length > 0
    ? posixPath.join(rawBaseLocal, ...relParts)
    : posixPath.resolve(rawBaseLocal);
}

export async function killRemoteClaudeProcess({
  host,
  port = null,
  sshBinaryPath = '',
  remotePid,
  runToken,
  timeoutMs = 5000,
  platform = process.platform,
  env = process.env,
  execFileFn = execFile,
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
  resolveSshExecutableFn = resolveSshExecutable,
} = {}) {
  const numPid = Number(remotePid);
  if (!Number.isInteger(numPid) || numPid <= 1) {
    return {
      ok: false,
      killed: false,
      alreadyExited: false,
      verified: false,
      status: 'invalid_remote_pid',
      reason: 'invalid_remote_pid',
    };
  }
  const cleanToken = String(runToken || '').trim();
  if (!CLAUDE_SSH_RUN_TOKEN_RE.test(cleanToken)) {
    return {
      ok: false,
      killed: false,
      alreadyExited: false,
      verified: false,
      status: 'missing_run_token',
      reason: 'missing_run_token',
    };
  }
  let validHost;
  let validPort;
  try {
    validHost = validateClaudeSshHost(host, { required: true });
    validPort = validateClaudeSshPort(port);
  } catch (err) {
    return {
      ok: false,
      killed: false,
      alreadyExited: false,
      verified: false,
      status: 'invalid_target',
      reason: 'invalid_target',
      error: err?.message || 'Invalid SSH host/port',
    };
  }

  const sshExe = resolveSshExecutableFn({
    configuredPath: sshBinaryPath,
    platform,
    env,
    execFileSyncFn,
    skipSystemPathLookup,
  });
  if (!sshExe?.found || !sshExe?.binaryPath) {
    return {
      ok: false,
      killed: false,
      alreadyExited: false,
      verified: false,
      status: 'ssh_binary_missing',
      reason: 'ssh_binary_missing',
    };
  }

  const tokenQuoted = shellQuotePosix(cleanToken);
  const killScript = [
    `RPID=${numPid}`,
    `TOK=${tokenQuoted}`,
    'if kill -0 "$RPID" 2>/dev/null; then :; else printf "PT_REMOTE_KILL=already_exited\\n"; exit 0; fi',
    'VERIFIED=0',
    'if [ -r "/proc/$RPID/environ" ]; then if tr "\\0" "\\n" < "/proc/$RPID/environ" 2>/dev/null | grep -Fqx "APT_SSH_RUN_TOKEN=$TOK"; then VERIFIED=1; fi; else PS_ENV=$(ps eww -p "$RPID" 2>/dev/null || ps -p "$RPID" -o args= 2>/dev/null || true); case "$PS_ENV" in *"APT_SSH_RUN_TOKEN=$TOK"*) VERIFIED=1 ;; esac; fi',
    'if [ "$VERIFIED" -ne 1 ]; then printf "PT_REMOTE_KILL=token_mismatch\\n"; exit 0; fi',
    'PGID=$(ps -o pgid= -p "$RPID" 2>/dev/null | tr -d " \\n")',
    'if [ -n "$PGID" ] && [ "$PGID" = "$RPID" ]; then TARGET="-$PGID"; else TARGET="$RPID"; fi',
    'kill -TERM "$TARGET" 2>/dev/null || true',
    'sleep 1',
    'if kill -0 "$RPID" 2>/dev/null; then kill -KILL "$TARGET" 2>/dev/null || true; fi',
    'printf "PT_REMOTE_KILL=killed\\n"',
  ].join('; ');
  const remoteCommand = wrapPosixShCommand(killScript);

  const sshArgs = buildSshTransportArgs({
    host: validHost,
    port: validPort,
    connectTimeoutSec: 5,
    remoteCommand,
  });
  const childEnv = buildSanitizedSubprocessEnv(env);
  const boundedTimeout = Math.min(Math.max(1000, Number(timeoutMs) || 5000), 10_000);

  const res = await runExecFile(sshExe.binaryPath, sshArgs, {
    env: childEnv,
    timeoutMs: boundedTimeout,
    execFileFn,
  });

  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const m = /PT_REMOTE_KILL=(killed|already_exited|token_mismatch)\b/.exec(combined);
  if (m) {
    const status = m[1];
    if (status === 'killed') {
      return { ok: true, killed: true, alreadyExited: false, verified: true, status };
    }
    if (status === 'already_exited') {
      return { ok: true, killed: false, alreadyExited: true, verified: true, status };
    }
    return {
      ok: false,
      killed: false,
      alreadyExited: false,
      verified: false,
      pidMismatch: true,
      status: 'token_mismatch',
      reason: 'token_mismatch',
      error: `Remote PID ${numPid} did not match expected APT_SSH_RUN_TOKEN; cannot verify termination and refusing to kill unrelated process.`,
    };
  }

  return {
    ok: false,
    killed: false,
    alreadyExited: false,
    verified: false,
    status: 'ssh_error',
    reason: 'ssh_error',
    error: redactPotentialSecrets(res.stderr || res.error || 'Remote SSH cancel command failed.').slice(0, 300),
  };
}

function scrubAuthStatusPii(parsedAuth) {
  const loggedIn = Boolean(parsedAuth?.loggedIn);
  const authMode = loggedIn
    ? String(parsedAuth?.authMode || 'authenticated')
        .replace(EMAIL_REDACT_RE, '')
        .replace(ORG_ID_REDACT_RE, '')
        .trim()
        .slice(0, 64) || 'authenticated'
    : '';
  if (loggedIn) {
    return {
      loggedIn: true,
      authMode,
      statusText: authMode ? `Logged in (${authMode})` : 'Logged in',
    };
  }
  const safeText = redactPotentialSecrets(String(parsedAuth?.statusText || ''))
    .replace(EMAIL_REDACT_RE, '[redacted-email]')
    .replace(ORG_ID_REDACT_RE, '[redacted-id]')
    .trim()
    .slice(0, 160);
  return {
    loggedIn: false,
    authMode: '',
    statusText: safeText || 'Not logged in',
  };
}

function setSshProbeCache(sig, value) {
  if (sshProbeCache.has(sig)) {
    sshProbeCache.delete(sig);
  }
  sshProbeCache.set(sig, {
    expiresAt: Date.now() + CLAUDE_SSH_PROBE_CACHE_TTL_MS,
    value,
  });
  while (sshProbeCache.size > CLAUDE_SSH_PROBE_CACHE_MAX) {
    const oldest = sshProbeCache.keys().next().value;
    if (oldest === undefined) break;
    sshProbeCache.delete(oldest);
  }
}

function parseSshProbeStdout(stdout = '') {
  const lines = String(stdout || '').split(/\r?\n/);
  let binOk = false;
  let dirOk = false;
  let dirWritable = false;
  let gitOk = null;
  let localeRaw = '';
  let verCapture = false;
  let authCapture = false;
  const verLines = [];
  const authLines = [];
  let authExitCode = 0;

  for (const line of lines) {
    if (line === 'PT_PROBE_VER_START') {
      verCapture = true;
      continue;
    }
    if (line === 'PT_PROBE_VER_END') {
      verCapture = false;
      continue;
    }
    if (line === 'PT_PROBE_AUTH_START') {
      authCapture = true;
      continue;
    }
    if (line === 'PT_PROBE_AUTH_END') {
      authCapture = false;
      continue;
    }
    if (verCapture) {
      verLines.push(line);
      continue;
    }
    if (authCapture) {
      const rcMatch = /^PT_PROBE_AUTH_RC=(\d+)$/.exec(line.trim());
      if (rcMatch) {
        authExitCode = Number(rcMatch[1]) || 1;
      } else {
        authLines.push(line);
      }
      continue;
    }
    if (line === 'PT_PROBE_BIN=1') binOk = true;
    else if (line === 'PT_PROBE_BIN=0') binOk = false;
    else if (line === 'PT_PROBE_DIR=1') dirOk = true;
    else if (line === 'PT_PROBE_DIR=0') dirOk = false;
    else if (line === 'PT_PROBE_WRITABLE=1') dirWritable = true;
    else if (line === 'PT_PROBE_WRITABLE=0') dirWritable = false;
    else if (line === 'PT_PROBE_GIT=1') gitOk = true;
    else if (line === 'PT_PROBE_GIT=0') gitOk = false;
    else if (line.startsWith('PT_PROBE_LOCALE=')) {
      localeRaw = line.slice('PT_PROBE_LOCALE='.length).trim();
    }
  }

  const verText = verLines.join('\n');
  const verMatch = verText.match(/\b(\d+\.\d+\.\d+(?:[-+.][a-zA-Z0-9._-]+)?)\b/);
  const version = verMatch ? verMatch[1] : '';

  // Parse auth status strictly in host memory and discard raw stdout immediately
  const rawAuthText = authLines.join('\n');
  const parsedAuthRaw = binOk ? parseClaudeAuthStatusOutput(rawAuthText, '', authExitCode, {}) : null;
  const loginStatus = binOk
    ? {
        checked: true,
        ...scrubAuthStatusPii(parsedAuthRaw),
        error: '',
      }
    : {
        checked: false,
        loggedIn: false,
        authMode: '',
        statusText: '',
        error: '',
      };

  return {
    binOk,
    version,
    loginStatus,
    dirOk,
    dirWritable,
    gitOk,
    localeRaw,
    localeOk: /utf-?8/i.test(localeRaw),
  };
}

export async function probeClaudeSshEnvironment(opts = {}) {
  const rawSsh = opts?.ssh && typeof opts.ssh === 'object' ? opts.ssh : {};
  const normCfg = normalizeClaudeSshConfig(
    {
      ...rawSsh,
      ...(opts?.sshMode !== undefined ? { mode: opts.sshMode } : {}),
      ...(opts?.host !== undefined ? { host: opts.host } : {}),
      ...(opts?.port !== undefined ? { port: opts.port } : {}),
      ...(opts?.sshBinaryPath !== undefined ? { sshBinaryPath: opts.sshBinaryPath } : {}),
      ...(opts?.remoteBinaryPath !== undefined ? { remoteBinaryPath: opts.remoteBinaryPath } : {}),
      ...(opts?.remoteCwd !== undefined ? { remoteCwd: opts.remoteCwd } : {}),
      ...(opts?.connectTimeoutSec !== undefined ? { connectTimeoutSec: opts.connectTimeoutSec } : {}),
    },
    { isProjectOverride: false },
  );

  const {
    remoteWorkDir = '',
    forceRefresh = false,
    cacheOnly = false,
    disableCache = false,
    timeoutMs = undefined,
    platform = process.platform,
    env = process.env,
    homeDir = homedir(),
    execFileFn = execFile,
    execFileSyncFn = execFileSync,
    skipSystemPathLookup = false,
    resolveSshExecutableFn = resolveSshExecutable,
  } = opts || {};

  const catalog = resolveClaudeModelsCatalog({ env, homeDir });
  const sshExe = resolveSshExecutableFn({
    configuredPath: normCfg.sshBinaryPath,
    platform,
    env,
    execFileSyncFn,
    skipSystemPathLookup,
  });

  const targetDir = String(
    remoteWorkDir ||
      (normCfg.mode === 'remote_mirror' ? normCfg.mirrorRoot : normCfg.remoteCwd) ||
      CLAUDE_SSH_DEFAULTS.remoteCwd,
  ).trim();
  const gitBash = { required: false, available: true, path: '', source: 'ssh_not_required' };
  const baseMeta = {
    ok: true,
    transport: 'ssh',
    sshMode: normCfg.mode,
    sshExecutable: {
      found: Boolean(sshExe?.found),
      binaryPath: sshExe?.binaryPath || '',
      source: sshExe?.source || '',
    },
    binaryPath: normCfg.remoteBinaryPath,
    source: 'ssh',
    resolvedType: 'ssh',
    configuredPath: normCfg.remoteBinaryPath,
    host: normCfg.host,
    port: normCfg.port,
    gitBash,
    config: { exists: false, model: '', effortLevel: '' },
    models: catalog.models,
    modelsSource: 'builtin',
    installCommands: CLAUDE_INSTALL_COMMANDS,
    loginCommand: CLAUDE_LOGIN_COMMAND,
    docsUrl: CLAUDE_DOCS_URL,
  };

  let hostError = '';
  try {
    validateClaudeSshHost(opts?.host ?? rawSsh?.host ?? normCfg.host, { required: true });
    validateClaudeSshRemotePath(normCfg.remoteBinaryPath, {
      required: true,
      allowTrailingSlash: false,
      label: 'remoteBinaryPath',
    });
    validateClaudeSshRemotePath(targetDir, {
      required: true,
      allowTrailingSlash: true,
      label: 'remoteWorkDir',
    });
  } catch (err) {
    hostError = err?.message || 'Invalid SSH probe target.';
  }

  const hostKey = hostError ? '' : normalizeClaudeSshHostKey(normCfg.host, normCfg.port);
  const sig = JSON.stringify([
    hostKey,
    normCfg.mode,
    normCfg.sshBinaryPath,
    sshExe?.binaryPath || '',
    normCfg.remoteBinaryPath,
    targetDir,
    normCfg.connectTimeoutSec,
    platform,
  ]);

  if (!forceRefresh && !disableCache && sshProbeCache.has(sig)) {
    const cached = sshProbeCache.get(sig);
    if (cached && cached.expiresAt > Date.now()) {
      sshProbeCache.delete(sig);
      sshProbeCache.set(sig, cached);
      return { ...cached.value, cached: true };
    }
    sshProbeCache.delete(sig);
  }

  if (cacheOnly) {
    return {
      ...baseMeta,
      cached: false,
      cacheOnly: true,
      probed: false,
      installed: false,
      version: '',
      loginStatus: { checked: false, loggedIn: false, authMode: '', statusText: '', error: '' },
      remoteDir: { path: targetDir, ok: false, writable: false },
      locale: { ok: false, lang: '' },
      checkedAt: '',
      probeError: hostError || '',
    };
  }

  if (hostError) {
    return {
      ...baseMeta,
      cached: false,
      probed: false,
      installed: false,
      version: '',
      loginStatus: { checked: false, loggedIn: false, authMode: '', statusText: '', error: '' },
      remoteDir: { path: targetDir, ok: false, writable: false },
      locale: { ok: false, lang: '' },
      checkedAt: new Date().toISOString(),
      probeError: hostError,
    };
  }

  if (!sshExe?.found || !sshExe?.binaryPath) {
    return {
      ...baseMeta,
      cached: false,
      probed: false,
      installed: false,
      version: '',
      loginStatus: { checked: false, loggedIn: false, authMode: '', statusText: '', error: '' },
      remoteDir: { path: targetDir, ok: false, writable: false },
      locale: { ok: false, lang: '' },
      checkedAt: new Date().toISOString(),
      probeError: normCfg.sshBinaryPath
        ? `Configured SSH executable not found or invalid (${normCfg.sshBinaryPath}).`
        : 'OpenSSH client (ssh) was not found on PATH or standard install locations.',
    };
  }

  const binExpr = formatPosixPathExpr(normCfg.remoteBinaryPath);
  const dirExpr = formatPosixPathExpr(targetDir);
  const dirCheckScript =
    normCfg.mode === 'remote_mirror'
      ? 'if [ -d "$DIR" ]; then printf "PT_PROBE_DIR=1\\n"; if [ -w "$DIR" ]; then printf "PT_PROBE_WRITABLE=1\\n"; else printf "PT_PROBE_WRITABLE=0\\n"; fi; elif [ -e "$DIR" ]; then printf "PT_PROBE_DIR=0\\nPT_PROBE_WRITABLE=0\\n"; else P=$(dirname "$DIR"); while [ ! -e "$P" ] && [ "$P" != "/" ] && [ "$P" != "." ]; do P=$(dirname "$P"); done; if [ -d "$P" ] && [ -w "$P" ]; then printf "PT_PROBE_DIR=1\\nPT_PROBE_WRITABLE=1\\n"; else printf "PT_PROBE_DIR=0\\nPT_PROBE_WRITABLE=0\\n"; fi; fi; if command -v git >/dev/null 2>&1; then printf "PT_PROBE_GIT=1\\n"; else printf "PT_PROBE_GIT=0\\n"; fi'
      : 'if [ -d "$DIR" ]; then printf "PT_PROBE_DIR=1\\n"; if [ -w "$DIR" ]; then printf "PT_PROBE_WRITABLE=1\\n"; else printf "PT_PROBE_WRITABLE=0\\n"; fi; else printf "PT_PROBE_DIR=0\\nPT_PROBE_WRITABLE=0\\n"; fi';
  const probeScript = [
    'unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_CHILD_SESSION',
    POSIX_UTF8_LOCALE_EXPORT,
    `BIN=${binExpr}`,
    `DIR=${dirExpr}`,
    'if [ -x "$BIN" ]; then printf "PT_PROBE_BIN=1\\n"; printf "PT_PROBE_VER_START\\n"; "$BIN" --version 2>&1 || true; printf "\\nPT_PROBE_VER_END\\n"; printf "PT_PROBE_AUTH_START\\n"; "$BIN" auth status 2>&1 || printf "PT_PROBE_AUTH_RC=%d\\n" "$?"; printf "\\nPT_PROBE_AUTH_END\\n"; else printf "PT_PROBE_BIN=0\\n"; fi',
    dirCheckScript,
    'CHARMAP=$(locale charmap 2>/dev/null || true); printf "PT_PROBE_LOCALE=%s\\n" "${CHARMAP:-${LC_ALL:-${LANG:-}}}"',
  ].join('; ');
  const probeCommand = wrapPosixShCommand(probeScript);

  const sshArgs = buildSshTransportArgs({
    host: normCfg.host,
    port: normCfg.port,
    connectTimeoutSec: normCfg.connectTimeoutSec,
    remoteCommand: probeCommand,
  });
  const childEnv = buildSanitizedSubprocessEnv(env);
  const hasExplicitTimeout =
    timeoutMs !== undefined && timeoutMs !== null && Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0;
  const effTimeout = hasExplicitTimeout
    ? Math.max(1000, Number(timeoutMs))
    : Math.max((normCfg.connectTimeoutSec + 5) * 1000, 15000);
  const res = await runExecFile(sshExe.binaryPath, sshArgs, {
    env: childEnv,
    timeoutMs: effTimeout,
    execFileFn,
  });

  if (!res.ok && !String(res.stdout || '').includes('PT_PROBE_BIN=')) {
    const safeErr = redactPotentialSecrets(res.stderr || res.error || 'SSH probe failed.')
      .replace(EMAIL_REDACT_RE, '[redacted-email]')
      .replace(ORG_ID_REDACT_RE, '[redacted-id]')
      .trim()
      .slice(0, 320);
    sshProbeCache.delete(sig);
    return {
      ...baseMeta,
      cached: false,
      probed: true,
      installed: false,
      version: '',
      loginStatus: { checked: false, loggedIn: false, authMode: '', statusText: '', error: '' },
      remoteDir: { path: targetDir, ok: false, writable: false },
      locale: { ok: false, lang: '' },
      checkedAt: new Date().toISOString(),
      probeError: safeErr || 'SSH probe connection failed.',
    };
  }

  const parsed = parseSshProbeStdout(res.stdout);
  const probeError = !parsed.binOk
    ? `Remote Claude binary not found or not executable at "${normCfg.remoteBinaryPath}".`
    : normCfg.mode === 'remote_mirror' && parsed.gitOk === false
      ? 'Remote host git executable not found in PATH (required for remote_mirror mode).'
      : '';
  const result = {
    ...baseMeta,
    cached: false,
    probed: true,
    installed: parsed.binOk,
    version: parsed.version,
    loginStatus: parsed.loginStatus,
    remoteDir: {
      path: targetDir,
      ok: parsed.dirOk,
      writable: parsed.dirWritable,
    },
    ...(parsed.gitOk !== null ? { remoteGit: { ok: parsed.gitOk } } : {}),
    locale: {
      ok: parsed.localeOk,
      lang: parsed.localeRaw,
    },
    checkedAt: new Date().toISOString(),
    probeError,
  };

  if (!disableCache) {
    if (!probeError) {
      setSshProbeCache(sig, result);
    } else {
      sshProbeCache.delete(sig);
    }
  }
  return result;
}
