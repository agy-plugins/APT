import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { assertNotForbiddenHostStateDir, getStateDir } from '../ls-client.mjs';
import {
  assertSafeStorageAncestors,
  REMOTE_AUTH_DIRNAME,
  writeSecretFileAtomicNoFollow,
} from './auth.mjs';

const nativeRealpathSync = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

export const DIAGNOSTICS_SCHEMA_VERSION = 1;
export const DIAGNOSTICS_MAX_BODY_BYTES = 192 * 1024; // 196,608 B
export const DIAGNOSTICS_MAX_INPUT_EVENTS = 1000;
export const DIAGNOSTICS_MAX_STORED_EVENTS = 300;
export const DIAGNOSTICS_MAX_PRETTY_FILE_BYTES = 224 * 1024; // 229,376 B
export const DIAGNOSTICS_MAX_FILES = 30;
export const DIAGNOSTICS_MAX_TOTAL_BYTES = 8 * 1024 * 1024; // 8,388,608 B
export const DIAGNOSTICS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DIAGNOSTICS_STALE_TMP_AGE_MS = 5 * 60 * 1000;
export const DIAGNOSTICS_SUBDIR_NAME = 'client-logs';
export const DIAGNOSTICS_REPORT_FILENAME_RE = /^diag_\d{8}T\d{6}Z_[0-9a-f]{12}\.json$/;

export const DIAGNOSTICS_RATE_LIMITS = Object.freeze({
  control: Object.freeze({ perMin: 3, perHour: 12 }),
  readonly: Object.freeze({ perMin: 1, perHour: 4 }),
  global: Object.freeze({ perMin: 10, perHour: 40 }),
  minuteWindowMs: 60_000,
  hourWindowMs: 3_600_000,
});

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOP_LEVEL_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'generatedAt',
  'trigger',
  'client',
  'hostSummary',
  'ringStats',
  'events',
]);
const CLIENT_ALLOWED_KEYS = new Set([
  'platform',
  'appVersion',
  'buildNumber',
  'osVersion',
  'deviceModelFamily',
  'locale',
  'isDebug',
  'bundleId',
]);
const HOST_SUMMARY_ALLOWED_KEYS = new Set([
  'hostHash',
  'originScheme',
  'isLoopbackOrigin',
  'role',
  'connectionStatus',
  'lsOnline',
  'apiRevision',
  'consecutiveFailures',
  'inCooldown',
  'inUnreachableBackoff',
  'lastLatencyMs',
  'lastErrorCode',
  'projectCount',
  'activeThreadCount',
]);
const RING_STATS_ALLOWED_KEYS = new Set([
  'capacityEvents',
  'capacityBytes',
  'bufferedEvents',
  'bufferedBytes',
  'totalRecorded',
  'evictedByCount',
  'evictedByBytes',
  'clientScrubbedCount',
]);
const EVENT_ALLOWED_KEYS = new Set([
  'seq',
  'ts',
  'level',
  'category',
  'event',
  'routeTemplate',
  'method',
  'httpStatus',
  'durationMs',
  'errorCode',
  'hostHash',
  'meta',
]);

const ALLOWED_TRIGGERS = new Set(['manual', 'offline_export']);
const ALLOWED_PLATFORMS = new Set(['ios', 'web', 'unknown']);
const ALLOWED_EVENT_LEVELS = new Set(['debug', 'info', 'warn', 'error']);
const ALLOWED_EVENT_CATEGORIES = new Set([
  'network',
  'polling',
  'auth',
  'chat',
  'stream',
  'webview',
  'lifecycle',
  'ui',
  'other',
]);
const ALLOWED_ORIGIN_SCHEMES = new Set(['https', 'http', 'unknown']);
const ALLOWED_ROLES = new Set(['control', 'readonly', 'unknown']);

// 29 case-insensitive sensitive metadata key names
export const SENSITIVE_META_KEYS = new Set([
  'token',
  'pairtoken',
  'shortcode',
  'authorization',
  'cookie',
  'setcookie',
  'csrf',
  'csrftoken',
  'password',
  'passwd',
  'secret',
  'apikey',
  'message',
  'text',
  'prompt',
  'body',
  'content',
  'attachment',
  'dataurl',
  'base64',
  'filename',
  'filepath',
  'path',
  'uri',
  'url',
  'email',
  'origin',
  'host',
  'ip',
]);

const MAX_GENERATED_AT_LEN = 40;
const MAX_META_KEYS = 8;
const MAX_META_STRING_LEN = 128;
const MAX_ROUTE_TEMPLATE_LEN = 96;
const MAX_ERROR_CODE_LEN = 64;
const MAX_EVENT_NAME_LEN = 64;
const MAX_BUNDLE_ID_LEN = 64;
const MAX_CLIENT_META_LEN = 32;
const MAX_LOCALE_LEN = 24;

const ISO_8601_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const HOST_HASH_RE = /^h_[0-9a-f]{12}$/i;
const EVENT_NAME_RE = /^[a-z0-9_.:-]{1,64}$/;
const META_KEY_RE = /^[a-zA-Z0-9_.-]{1,32}$/;

// Rule 12: ANSI escapes, control chars, U+00B7 replacement
const ANSI_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const MIDDLE_DOT_RE = /\u00b7+/g;

// Rules 1-11: strict linear O(n) non-backtracking redaction patterns
const APTR_TOKEN_RE = /(?<![A-Za-z0-9_-])aptr_[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
const AUTH_HEADER_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const COOKIE_CSRF_RE =
  /\b(?:__Host-apt_remote_sid|apt_remote_sid|set-cookie|cookie|x-apt-remote-csrf|csrf(?:_?token)?)\s*[:=]\s*[^\s;,"']{4,}/gi;
const QUERY_SECRET_RE =
  /([?&](?:token|pairToken|shortCode|key|api_?key|secret|password|passwd|auth|sid|session|csrf|code|signature|sig|uri|path|workspacePath|workspaceKey|scopeKey)=)[^&#\s"']+/gi;
const PROVIDER_SECRET_RE =
  /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,})(?![A-Za-z0-9_-])/g;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24}\b/g;
const LOCAL_USER_PATH_RE =
  /(?:[A-Za-z]:[\\/]Users[\\/][^\\/\s"']+|\/(?:Users|home)\/[^/\s"']+|\/private\/var\/mobile\/Containers\/[^\s"']+)/gi;
const URL_RE = /\bhttps?:\/\/[^\s"']{4,}/gi;
const BLOB_RE = /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{48,}={0,2}(?![A-Za-z0-9+/_=-])/g;

// Route normalization patterns
const ROUTE_SCHEME_AUTHORITY_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/{2,}[^/?#]*/;
const ROUTE_PROTO_REL_AUTHORITY_RE = /^\/{2,}[^/?#]*/;
const ROUTE_UUID_FULL_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROUTE_UUID_INLINE_RE = /(?<![A-Za-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9])/gi;
const ROUTE_APT_ID_FULL_RE = /^(?:thr|tsk|dec)-\d+$/i;
const ROUTE_APT_ID_INLINE_RE = /(?<![A-Za-z0-9])(?:thr|tsk|dec)-\d+(?![A-Za-z0-9])/gi;
const ROUTE_HEX16_FULL_RE = /^[0-9a-f]{16,}$/i;
const ROUTE_HEX16_INLINE_RE = /(?<![A-Za-z0-9])[0-9a-f]{16,}(?![A-Za-z0-9])/gi;
const TMP_RESIDUAL_RE = /^diag_\d{8}T\d{6}Z_[0-9a-f]{12}\.json\.tmp-[A-Za-z0-9_.-]+$/;
const MAX_TMP_CLEANUP_PER_RUN = 64;

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function makeDiagnosticsError(statusCode, code, message, extra = {}) {
  return {
    statusCode,
    body: {
      ok: false,
      statusCode,
      code,
      errorCode: code,
      error: message,
      ...extra,
    },
  };
}

function safeLstat(targetPath) {
  if (!targetPath) return null;
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function tryChmod(targetPath, mode) {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Windows ACLs may ignore POSIX mode bits
  }
}

function isSameExactPath(pathA, pathB) {
  const a = resolve(String(pathA || ''));
  const b = resolve(String(pathB || ''));
  if (process.platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

function countUnknownKeys(srcObj, allowedSet) {
  let dropped = 0;
  for (const key of Object.keys(srcObj)) {
    if (!allowedSet.has(key)) {
      dropped += 1;
    }
  }
  return dropped;
}

function isSensitiveMetaKey(rawKey) {
  const lower = String(rawKey || '').toLowerCase();
  if (SENSITIVE_META_KEYS.has(lower)) return true;
  const compact = lower.replace(/[_.-]/g, '');
  return SENSITIVE_META_KEYS.has(compact);
}

function replaceWithCount(str, re, replacer) {
  let count = 0;
  const next = str.replace(re, (...args) => {
    count += 1;
    if (typeof replacer === 'function') {
      return replacer(...args);
    }
    return replacer;
  });
  return { text: next, count };
}

/**
 * Strips ANSI escapes, normalizes control chars and U+00B7, applies linear O(n) redaction
 * rules (1..10 on all non-route strings, plus 11 blob redaction for free-text fields), and truncates to `maxLen`.
 */
export function scrubDiagnosticString(
  rawValue,
  {
    allowFreeTextRules = false,
    allowUrlRedaction = true,
    maxLen = MAX_META_STRING_LEN,
    trim = false,
  } = {},
) {
  let str = String(rawValue ?? '');
  let scrubbedCount = 0;
  let truncated = false;

  const preCapLen = maxLen > 0 ? Math.max(maxLen * 8, 2048) : 0;
  if (preCapLen > 0 && str.length > preCapLen) {
    str = str.slice(0, preCapLen);
    truncated = true;
  }

  if (str.includes('\x1b')) {
    str = str.replace(ANSI_ESCAPE_RE, '');
  }
  str = str.replace(CONTROL_CHARS_RE, ' ');
  if (str.includes('\u00b7')) {
    str = str.replace(MIDDLE_DOT_RE, '-');
  }

  const applyRule = (re, replacer) => {
    const res = replaceWithCount(str, re, replacer);
    str = res.text;
    scrubbedCount += res.count;
  };

  if (str.includes('aptr_')) {
    applyRule(APTR_TOKEN_RE, '[REDACTED_TOKEN]');
  }
  if (/bearer|basic/i.test(str)) {
    applyRule(AUTH_HEADER_RE, '[REDACTED_AUTH]');
  }
  if (str.includes('eyJ')) {
    applyRule(JWT_RE, '[REDACTED_JWT]');
  }
  if (/cookie|sid|csrf/i.test(str)) {
    applyRule(COOKIE_CSRF_RE, '[REDACTED_COOKIE]');
  }
  if (str.includes('?') || str.includes('&')) {
    applyRule(QUERY_SECRET_RE, (_m, prefix) => `${prefix}[REDACTED]`);
  }
  if (/sk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza/.test(str)) {
    applyRule(PROVIDER_SECRET_RE, '[REDACTED_SECRET]');
  }
  if (str.includes('-----BEGIN ')) {
    applyRule(PEM_KEY_RE, '[REDACTED_KEY]');
  }
  if (str.includes('@')) {
    applyRule(EMAIL_RE, '[REDACTED_EMAIL]');
  }
  if (/users|\/home\/|\/private\/var\/mobile\/containers\//i.test(str)) {
    applyRule(LOCAL_USER_PATH_RE, '[REDACTED_PATH]');
  }

  if (allowUrlRedaction || allowFreeTextRules) {
    if (/https?:\/\//i.test(str)) {
      applyRule(URL_RE, '[REDACTED_URL]');
    }
  }
  if (allowFreeTextRules && str.length >= 48) {
    applyRule(BLOB_RE, '[REDACTED_BLOB]');
  }

  if (trim) {
    str = str.trim();
  }

  if (maxLen > 0 && str.length > maxLen) {
    str = str.slice(0, maxLen);
    truncated = true;
  }

  return { value: str, scrubbedCount, truncatedCount: truncated ? 1 : 0 };
}

/**
 * Normalizes `routeTemplate` to a query/fragment-free leading-slash path template with
 * scheme/protocol-relative/UNC authorities stripped and UUID, `thr-N`/`tsk-N`/`dec-N`,
 * and >=16-hex-char segments collapsed to `:id`.
 */
export function sanitizeRouteTemplate(rawRoute) {
  let s = String(rawRoute ?? '');
  let scrubbedCount = 0;
  let preTruncated = false;

  const preCapLen = Math.max(MAX_ROUTE_TEMPLATE_LEN * 8, 2048);
  if (s.length > preCapLen) {
    s = s.slice(0, preCapLen);
    preTruncated = true;
  }

  if (s.includes('\x1b')) {
    s = s.replace(ANSI_ESCAPE_RE, '');
  }
  s = s.replace(CONTROL_CHARS_RE, ' ');
  if (s.includes('\u00b7')) {
    s = s.replace(MIDDLE_DOT_RE, '-');
  }
  s = s.trim();
  if (!s) {
    return { value: '', scrubbedCount: 0, truncatedCount: preTruncated ? 1 : 0 };
  }

  if (s.includes('\\')) {
    s = s.replace(/\\/g, '/');
  }
  if (/users|\/home\/|\/private\/var\/mobile\/containers\//i.test(s)) {
    const pathRes = replaceWithCount(s, LOCAL_USER_PATH_RE, '[REDACTED_PATH]');
    s = pathRes.text;
    scrubbedCount += pathRes.count;
  }

  if (ROUTE_SCHEME_AUTHORITY_RE.test(s)) {
    s = s.replace(ROUTE_SCHEME_AUTHORITY_RE, '') || '/';
    scrubbedCount += 1;
  }
  if (ROUTE_PROTO_REL_AUTHORITY_RE.test(s)) {
    s = s.replace(ROUTE_PROTO_REL_AUTHORITY_RE, '') || '/';
    scrubbedCount += 1;
  }

  const qIdx = s.search(/[?#]/);
  if (qIdx !== -1) {
    if (qIdx < s.length - 1) {
      scrubbedCount += 1;
    }
    s = s.slice(0, qIdx);
  }

  s = s.trim().replace(/\/+/g, '/');
  if (!s) {
    return { value: '', scrubbedCount, truncatedCount: preTruncated ? 1 : 0 };
  }
  if (!s.startsWith('/')) {
    s = `/${s}`;
  }

  const parts = s.split('/');
  const normalizedParts = parts.map((seg, idx) => {
    if (idx === 0 && seg === '') return '';
    if (!seg) return '';
    if (ROUTE_UUID_FULL_RE.test(seg) || ROUTE_APT_ID_FULL_RE.test(seg) || ROUTE_HEX16_FULL_RE.test(seg)) {
      return ':id';
    }
    return seg
      .replace(ROUTE_UUID_INLINE_RE, ':id')
      .replace(ROUTE_APT_ID_INLINE_RE, ':id')
      .replace(ROUTE_HEX16_INLINE_RE, ':id');
  });
  s = normalizedParts.join('/').replace(/\/+/g, '/') || '/';

  const scrubbed = scrubDiagnosticString(s, {
    allowFreeTextRules: false,
    allowUrlRedaction: false,
    maxLen: MAX_ROUTE_TEMPLATE_LEN,
    trim: true,
  });
  s = scrubbed.value || '/';
  if (!s.startsWith('/')) {
    s = `/${s}`.slice(0, MAX_ROUTE_TEMPLATE_LEN);
  }
  scrubbedCount += scrubbed.scrubbedCount;
  const truncatedCount = preTruncated || scrubbed.truncatedCount > 0 ? 1 : 0;

  return { value: s, scrubbedCount, truncatedCount };
}

function isValidIsoTimestamp(rawVal) {
  if (typeof rawVal !== 'string') return false;
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.length > MAX_GENERATED_AT_LEN) return false;
  if (!ISO_8601_UTC_RE.test(trimmed)) return false;
  return Number.isFinite(Date.parse(trimmed));
}

function readOptionalNonNegInt(srcObj, key, counters, { max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!hasOwn(srcObj, key) || srcObj[key] === undefined || srcObj[key] === null) {
    return undefined;
  }
  const raw = srcObj[key];
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    counters.droppedUnknownFields += 1;
    return undefined;
  }
  return Math.min(max, Math.floor(raw));
}

function readOptionalBool(srcObj, key, counters) {
  if (!hasOwn(srcObj, key) || srcObj[key] === undefined || srcObj[key] === null) {
    return undefined;
  }
  if (typeof srcObj[key] !== 'boolean') {
    counters.droppedUnknownFields += 1;
    return undefined;
  }
  return srcObj[key];
}

function readOptionalScrubbedString(
  srcObj,
  key,
  counters,
  { maxLen, allowFreeTextRules = false, trim = true } = {},
) {
  if (!hasOwn(srcObj, key) || srcObj[key] === undefined || srcObj[key] === null) {
    return undefined;
  }
  if (typeof srcObj[key] !== 'string') {
    counters.droppedUnknownFields += 1;
    return undefined;
  }
  const res = scrubDiagnosticString(srcObj[key], { allowFreeTextRules, maxLen, trim });
  counters.scrubbedCount += res.scrubbedCount;
  counters.truncatedCount += res.truncatedCount;
  return res.value;
}

function sanitizeClientBlock(rawClient, counters) {
  counters.droppedUnknownFields += countUnknownKeys(rawClient, CLIENT_ALLOWED_KEYS);

  let platform = 'unknown';
  if (hasOwn(rawClient, 'platform') && rawClient.platform !== undefined && rawClient.platform !== null) {
    const p = typeof rawClient.platform === 'string' ? rawClient.platform.trim().toLowerCase() : '';
    if (ALLOWED_PLATFORMS.has(p)) {
      platform = p;
    } else {
      counters.droppedUnknownFields += 1;
    }
  }

  const appVersion = readOptionalScrubbedString(rawClient, 'appVersion', counters, { maxLen: MAX_CLIENT_META_LEN }) ?? '';
  const buildNumber = readOptionalScrubbedString(rawClient, 'buildNumber', counters, { maxLen: MAX_CLIENT_META_LEN }) ?? '';
  const osVersion = readOptionalScrubbedString(rawClient, 'osVersion', counters, { maxLen: MAX_CLIENT_META_LEN }) ?? '';
  const deviceModelFamily =
    readOptionalScrubbedString(rawClient, 'deviceModelFamily', counters, { maxLen: MAX_CLIENT_META_LEN }) ?? '';
  const locale = readOptionalScrubbedString(rawClient, 'locale', counters, { maxLen: MAX_LOCALE_LEN }) ?? '';
  const isDebug = readOptionalBool(rawClient, 'isDebug', counters) ?? false;
  const bundleId = readOptionalScrubbedString(rawClient, 'bundleId', counters, { maxLen: MAX_BUNDLE_ID_LEN });

  const out = {
    platform,
    appVersion,
    buildNumber,
    osVersion,
    deviceModelFamily,
    locale,
    isDebug,
  };
  if (bundleId !== undefined && bundleId !== '') {
    out.bundleId = bundleId;
  }
  return out;
}

function sanitizeHostSummaryBlock(rawSummary, counters) {
  counters.droppedUnknownFields += countUnknownKeys(rawSummary, HOST_SUMMARY_ALLOWED_KEYS);
  const out = {};

  if (hasOwn(rawSummary, 'hostHash') && rawSummary.hostHash !== undefined && rawSummary.hostHash !== null) {
    const hh = typeof rawSummary.hostHash === 'string' ? rawSummary.hostHash.trim().toLowerCase() : '';
    if (HOST_HASH_RE.test(hh)) {
      out.hostHash = hh;
    } else {
      counters.droppedUnknownFields += 1;
    }
  }

  if (hasOwn(rawSummary, 'originScheme') && rawSummary.originScheme !== undefined && rawSummary.originScheme !== null) {
    const scheme = typeof rawSummary.originScheme === 'string' ? rawSummary.originScheme.trim().toLowerCase() : '';
    if (ALLOWED_ORIGIN_SCHEMES.has(scheme)) {
      out.originScheme = scheme;
    } else {
      out.originScheme = 'unknown';
      counters.droppedUnknownFields += 1;
    }
  }

  const isLoopbackOrigin = readOptionalBool(rawSummary, 'isLoopbackOrigin', counters);
  if (isLoopbackOrigin !== undefined) out.isLoopbackOrigin = isLoopbackOrigin;

  if (hasOwn(rawSummary, 'role') && rawSummary.role !== undefined && rawSummary.role !== null) {
    const r = typeof rawSummary.role === 'string' ? rawSummary.role.trim().toLowerCase() : '';
    if (ALLOWED_ROLES.has(r)) {
      out.role = r;
    } else {
      out.role = 'unknown';
      counters.droppedUnknownFields += 1;
    }
  }

  const connectionStatus = readOptionalScrubbedString(rawSummary, 'connectionStatus', counters, { maxLen: 32 });
  if (connectionStatus !== undefined) out.connectionStatus = connectionStatus;

  const lsOnline = readOptionalBool(rawSummary, 'lsOnline', counters);
  if (lsOnline !== undefined) out.lsOnline = lsOnline;

  const apiRevision = readOptionalNonNegInt(rawSummary, 'apiRevision', counters);
  if (apiRevision !== undefined) out.apiRevision = apiRevision;

  const consecutiveFailures = readOptionalNonNegInt(rawSummary, 'consecutiveFailures', counters);
  if (consecutiveFailures !== undefined) out.consecutiveFailures = consecutiveFailures;

  const inCooldown = readOptionalBool(rawSummary, 'inCooldown', counters);
  if (inCooldown !== undefined) out.inCooldown = inCooldown;

  const inUnreachableBackoff = readOptionalBool(rawSummary, 'inUnreachableBackoff', counters);
  if (inUnreachableBackoff !== undefined) out.inUnreachableBackoff = inUnreachableBackoff;

  const lastLatencyMs = readOptionalNonNegInt(rawSummary, 'lastLatencyMs', counters);
  if (lastLatencyMs !== undefined) out.lastLatencyMs = lastLatencyMs;

  const lastErrorCode = readOptionalScrubbedString(rawSummary, 'lastErrorCode', counters, { maxLen: MAX_ERROR_CODE_LEN });
  if (lastErrorCode !== undefined) out.lastErrorCode = lastErrorCode;

  const projectCount = readOptionalNonNegInt(rawSummary, 'projectCount', counters);
  if (projectCount !== undefined) out.projectCount = projectCount;

  const activeThreadCount = readOptionalNonNegInt(rawSummary, 'activeThreadCount', counters);
  if (activeThreadCount !== undefined) out.activeThreadCount = activeThreadCount;

  return out;
}

function sanitizeRingStatsBlock(rawRingStats, counters) {
  counters.droppedUnknownFields += countUnknownKeys(rawRingStats, RING_STATS_ALLOWED_KEYS);
  const out = {};
  for (const key of RING_STATS_ALLOWED_KEYS) {
    const val = readOptionalNonNegInt(rawRingStats, key, counters);
    if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

function sanitizeEventMeta(rawMeta, counters) {
  if (!isPlainObject(rawMeta)) {
    counters.droppedUnknownFields += 1;
    return undefined;
  }
  const metaOut = {};
  let acceptedKeys = 0;

  for (const key of Object.keys(rawMeta)) {
    if (FORBIDDEN_PROTO_KEYS.has(key) || !META_KEY_RE.test(key)) {
      counters.droppedUnknownFields += 1;
      continue;
    }
    if (isSensitiveMetaKey(key)) {
      counters.scrubbedCount += 1;
      continue;
    }
    if (acceptedKeys >= MAX_META_KEYS) {
      counters.droppedUnknownFields += 1;
      continue;
    }
    const rawVal = rawMeta[key];
    let cleanVal;
    if (typeof rawVal === 'string') {
      const res = scrubDiagnosticString(rawVal, {
        allowFreeTextRules: true,
        maxLen: MAX_META_STRING_LEN,
        trim: false,
      });
      counters.scrubbedCount += res.scrubbedCount;
      counters.truncatedCount += res.truncatedCount;
      cleanVal = res.value;
    } else if (typeof rawVal === 'number') {
      if (!Number.isFinite(rawVal)) {
        counters.droppedUnknownFields += 1;
        continue;
      }
      cleanVal = Object.is(rawVal, -0) ? 0 : rawVal;
    } else if (typeof rawVal === 'boolean') {
      cleanVal = rawVal;
    } else {
      counters.droppedUnknownFields += 1;
      continue;
    }

    Object.defineProperty(metaOut, key, {
      value: cleanVal,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    acceptedKeys += 1;
  }

  return acceptedKeys > 0 ? metaOut : undefined;
}

function sanitizeEventItem(rawEv, counters) {
  counters.droppedUnknownFields += countUnknownKeys(rawEv, EVENT_ALLOWED_KEYS);
  const out = {};

  const seq = readOptionalNonNegInt(rawEv, 'seq', counters);
  if (seq !== undefined) out.seq = seq;

  if (hasOwn(rawEv, 'ts') && rawEv.ts !== undefined && rawEv.ts !== null) {
    if (isValidIsoTimestamp(rawEv.ts)) {
      out.ts = rawEv.ts.trim();
    } else {
      counters.droppedUnknownFields += 1;
    }
  }

  let level = 'info';
  if (hasOwn(rawEv, 'level') && rawEv.level !== undefined && rawEv.level !== null) {
    const rawLevel = typeof rawEv.level === 'string' ? rawEv.level.trim().toLowerCase() : '';
    if (ALLOWED_EVENT_LEVELS.has(rawLevel)) {
      level = rawLevel;
    } else {
      counters.droppedUnknownFields += 1;
    }
  }
  out.level = level;

  let category = 'other';
  if (hasOwn(rawEv, 'category') && rawEv.category !== undefined && rawEv.category !== null) {
    const rawCat = typeof rawEv.category === 'string' ? rawEv.category.trim().toLowerCase() : '';
    if (ALLOWED_EVENT_CATEGORIES.has(rawCat)) {
      category = rawCat;
    } else {
      counters.droppedUnknownFields += 1;
    }
  }
  out.category = category;

  let eventName = 'unknown';
  if (hasOwn(rawEv, 'event') && rawEv.event !== undefined && rawEv.event !== null) {
    if (typeof rawEv.event !== 'string') {
      counters.droppedUnknownFields += 1;
    } else {
      const scrubbedEv = scrubDiagnosticString(rawEv.event, {
        allowFreeTextRules: false,
        maxLen: MAX_EVENT_NAME_LEN,
        trim: true,
      });
      counters.scrubbedCount += scrubbedEv.scrubbedCount;
      counters.truncatedCount += scrubbedEv.truncatedCount;
      const candidate = scrubbedEv.value;
      if (EVENT_NAME_RE.test(candidate)) {
        eventName = candidate;
      } else {
        eventName = 'unknown';
        counters.droppedUnknownFields += 1;
        if (candidate && scrubbedEv.scrubbedCount === 0) {
          counters.scrubbedCount += 1;
        }
      }
    }
  }
  out.event = eventName;

  if (hasOwn(rawEv, 'routeTemplate') && rawEv.routeTemplate !== undefined && rawEv.routeTemplate !== null) {
    if (typeof rawEv.routeTemplate !== 'string') {
      counters.droppedUnknownFields += 1;
    } else {
      const rt = sanitizeRouteTemplate(rawEv.routeTemplate);
      counters.scrubbedCount += rt.scrubbedCount;
      counters.truncatedCount += rt.truncatedCount;
      if (rt.value) {
        out.routeTemplate = rt.value;
      }
    }
  }

  if (hasOwn(rawEv, 'method') && rawEv.method !== undefined && rawEv.method !== null) {
    const cleanMethod = readOptionalScrubbedString(rawEv, 'method', counters, { maxLen: 16 });
    if (cleanMethod) {
      out.method = cleanMethod.toUpperCase();
    }
  }

  if (hasOwn(rawEv, 'httpStatus') && rawEv.httpStatus !== undefined && rawEv.httpStatus !== null) {
    const status = rawEv.httpStatus;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 599) {
      out.httpStatus = status;
    } else {
      counters.droppedUnknownFields += 1;
    }
  }

  if (hasOwn(rawEv, 'durationMs') && rawEv.durationMs !== undefined && rawEv.durationMs !== null) {
    const dur = rawEv.durationMs;
    if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0) {
      out.durationMs = Math.min(600_000, Math.round(dur));
    } else {
      counters.droppedUnknownFields += 1;
    }
  }

  const errorCode = readOptionalScrubbedString(rawEv, 'errorCode', counters, { maxLen: MAX_ERROR_CODE_LEN });
  if (errorCode !== undefined && errorCode !== '') {
    out.errorCode = errorCode;
  }

  if (hasOwn(rawEv, 'hostHash') && rawEv.hostHash !== undefined && rawEv.hostHash !== null) {
    const hh = typeof rawEv.hostHash === 'string' ? rawEv.hostHash.trim().toLowerCase() : '';
    if (HOST_HASH_RE.test(hh)) {
      out.hostHash = hh;
    } else {
      counters.droppedUnknownFields += 1;
    }
  }

  if (hasOwn(rawEv, 'meta') && rawEv.meta !== undefined && rawEv.meta !== null) {
    const cleanMeta = sanitizeEventMeta(rawEv.meta, counters);
    if (cleanMeta) {
      out.meta = cleanMeta;
    }
  }

  return out;
}

/**
 * Validates and reconstructs a client diagnostics report using strict schema whitelists
 * and dual-layer redaction without retaining any unvalidated properties.
 */
export function normalizeAndScrubDiagnosticsPayload(rawPayload) {
  if (!isPlainObject(rawPayload)) {
    return {
      ok: false,
      error: makeDiagnosticsError(400, 'invalid_diagnostics_schema', 'Diagnostics payload must be a JSON object.'),
    };
  }

  if (!hasOwn(rawPayload, 'schemaVersion') || rawPayload.schemaVersion === undefined || rawPayload.schemaVersion === null) {
    return {
      ok: false,
      error: makeDiagnosticsError(400, 'invalid_diagnostics_schema', 'schemaVersion is required.'),
    };
  }
  if (rawPayload.schemaVersion !== DIAGNOSTICS_SCHEMA_VERSION) {
    return {
      ok: false,
      error: makeDiagnosticsError(
        400,
        'unsupported_schema_version',
        `Unsupported diagnostics schemaVersion; expected ${DIAGNOSTICS_SCHEMA_VERSION}.`,
        { supportedVersions: [DIAGNOSTICS_SCHEMA_VERSION] },
      ),
    };
  }

  if (!isValidIsoTimestamp(rawPayload.generatedAt)) {
    return {
      ok: false,
      error: makeDiagnosticsError(
        400,
        'invalid_diagnostics_schema',
        `generatedAt must be a valid ISO-8601 timestamp <= ${MAX_GENERATED_AT_LEN} chars.`,
      ),
    };
  }

  if (!hasOwn(rawPayload, 'client') || !isPlainObject(rawPayload.client)) {
    return {
      ok: false,
      error: makeDiagnosticsError(400, 'invalid_diagnostics_schema', 'client must be a JSON object.'),
    };
  }

  if (hasOwn(rawPayload, 'hostSummary') && rawPayload.hostSummary !== undefined && rawPayload.hostSummary !== null) {
    if (!isPlainObject(rawPayload.hostSummary)) {
      return {
        ok: false,
        error: makeDiagnosticsError(400, 'invalid_diagnostics_schema', 'hostSummary must be a JSON object when provided.'),
      };
    }
  }

  if (hasOwn(rawPayload, 'ringStats') && rawPayload.ringStats !== undefined && rawPayload.ringStats !== null) {
    if (!isPlainObject(rawPayload.ringStats)) {
      return {
        ok: false,
        error: makeDiagnosticsError(400, 'invalid_diagnostics_schema', 'ringStats must be a JSON object when provided.'),
      };
    }
  }

  if (!hasOwn(rawPayload, 'events') || !Array.isArray(rawPayload.events)) {
    return {
      ok: false,
      error: makeDiagnosticsError(400, 'invalid_diagnostics_schema', 'events must be an array.'),
    };
  }

  const rawEventCount = rawPayload.events.length;
  if (rawEventCount > DIAGNOSTICS_MAX_INPUT_EVENTS) {
    return {
      ok: false,
      error: makeDiagnosticsError(
        400,
        'invalid_diagnostics_schema',
        `events exceeds maximum input limit of ${DIAGNOSTICS_MAX_INPUT_EVENTS}.`,
      ),
    };
  }

  for (let i = 0; i < rawEventCount; i++) {
    if (!isPlainObject(rawPayload.events[i])) {
      return {
        ok: false,
        error: makeDiagnosticsError(400, 'invalid_diagnostics_schema', `events[${i}] must be a JSON object.`),
      };
    }
  }

  const counters = {
    scrubbedCount: 0,
    truncatedCount: 0,
    droppedUnknownFields: countUnknownKeys(rawPayload, TOP_LEVEL_ALLOWED_KEYS),
    droppedEvents: 0,
  };

  let trigger = 'manual';
  if (hasOwn(rawPayload, 'trigger') && rawPayload.trigger !== undefined && rawPayload.trigger !== null) {
    const rawTrigger = typeof rawPayload.trigger === 'string' ? rawPayload.trigger.trim().toLowerCase() : '';
    if (ALLOWED_TRIGGERS.has(rawTrigger)) {
      trigger = rawTrigger;
    } else {
      counters.droppedUnknownFields += 1;
    }
  }

  const client = sanitizeClientBlock(rawPayload.client, counters);
  const hostSummary =
    hasOwn(rawPayload, 'hostSummary') && rawPayload.hostSummary !== undefined && rawPayload.hostSummary !== null
      ? sanitizeHostSummaryBlock(rawPayload.hostSummary, counters)
      : undefined;
  const ringStats =
    hasOwn(rawPayload, 'ringStats') && rawPayload.ringStats !== undefined && rawPayload.ringStats !== null
      ? sanitizeRingStatsBlock(rawPayload.ringStats, counters)
      : undefined;

  const keptRawEvents =
    rawEventCount > DIAGNOSTICS_MAX_STORED_EVENTS
      ? rawPayload.events.slice(-DIAGNOSTICS_MAX_STORED_EVENTS)
      : rawPayload.events;
  counters.droppedEvents = rawEventCount - keptRawEvents.length;

  const sanitizedEvents = keptRawEvents.map((ev) => sanitizeEventItem(ev, counters));

  const payload = {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    generatedAt: rawPayload.generatedAt.trim(),
    trigger,
    client,
    ...(hostSummary ? { hostSummary } : {}),
    ...(ringStats ? { ringStats } : {}),
    events: sanitizedEvents,
  };

  return {
    ok: true,
    payload,
    ...counters,
  };
}

/**
 * Resolves `<stateDir>/apt-remote/client-logs`.
 */
export function getClientDiagnosticsDir(stateDir = '') {
  const base = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  assertNotForbiddenHostStateDir(base, 'client-diagnostics:getClientDiagnosticsDir');
  return join(base, REMOTE_AUTH_DIRNAME, DIAGNOSTICS_SUBDIR_NAME);
}

/**
 * Validates and (if missing) creates `<stateDir>/apt-remote/client-logs` with `0o700`
 * permissions, ancestor symlink verification, and `realpathSync` containment checks.
 */
export function ensureSafeClientDiagnosticsDir(stateDir = '') {
  const logsDir = getClientDiagnosticsDir(stateDir);
  const remoteDir = dirname(logsDir);
  assertNotForbiddenHostStateDir(logsDir, 'client-diagnostics:ensureDir');

  try {
    assertSafeStorageAncestors(logsDir, { label: 'client diagnostics' });

    let remoteLst = safeLstat(remoteDir);
    if (!remoteLst) {
      mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
      tryChmod(remoteDir, 0o700);
      assertSafeStorageAncestors(remoteDir, { label: 'client diagnostics' });
      remoteLst = safeLstat(remoteDir);
    }
    if (!remoteLst || remoteLst.isSymbolicLink() || !remoteLst.isDirectory()) {
      const err = new Error('Unsafe client diagnostics parent directory: symbolic link or non-directory.');
      err.diagnosticsErrorCode = 'diagnostics_storage_unsafe';
      throw err;
    }
    if (process.platform !== 'win32' && (Number(remoteLst.mode) & 0o777) !== 0o700) {
      tryChmod(remoteDir, 0o700);
    }

    let logsLst = safeLstat(logsDir);
    if (!logsLst) {
      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      tryChmod(logsDir, 0o700);
      assertSafeStorageAncestors(logsDir, { label: 'client diagnostics' });
      logsLst = safeLstat(logsDir);
    }
    if (!logsLst || logsLst.isSymbolicLink() || !logsLst.isDirectory()) {
      const err = new Error('Unsafe client diagnostics directory: symbolic link or non-directory.');
      err.diagnosticsErrorCode = 'diagnostics_storage_unsafe';
      throw err;
    }
    if (process.platform !== 'win32' && (Number(logsLst.mode) & 0o777) !== 0o700) {
      tryChmod(logsDir, 0o700);
    }

    const realRemoteDir = nativeRealpathSync(remoteDir);
    const realLogsDir = nativeRealpathSync(logsDir);
    if (!isSameExactPath(join(realRemoteDir, DIAGNOSTICS_SUBDIR_NAME), realLogsDir)) {
      const err = new Error('Unsafe client diagnostics directory: realpath escapes apt-remote container.');
      err.diagnosticsErrorCode = 'diagnostics_storage_unsafe';
      throw err;
    }
    assertNotForbiddenHostStateDir(realLogsDir, 'client-diagnostics:realLogsDir');

    return { logsDir, realLogsDir };
  } catch (err) {
    if (err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST') {
      throw err;
    }
    if (
      err?.diagnosticsErrorCode === 'diagnostics_storage_unsafe' ||
      /unsafe|symbolic link|symlink|non-directory|escapes|ancestor/i.test(String(err?.message || ''))
    ) {
      const wrapped = new Error('Client diagnostics storage directory failed security verification.');
      wrapped.diagnosticsErrorCode = 'diagnostics_storage_unsafe';
      throw wrapped;
    }
    const wrapped = new Error('Failed to initialize client diagnostics storage directory.');
    wrapped.diagnosticsErrorCode = 'diagnostics_write_failed';
    throw wrapped;
  }
}

/**
 * Enforces the 4-step post-write rotation order inside `realLogsDir`:
 * 1) files older than `maxAgeMs` (7 days),
 * 2) count > `maxFiles` (30) oldest-first,
 * 3) total bytes > `maxTotalBytes` (8 MB) oldest-first,
 * 4) stale non-symlink `*.tmp-*` older than `staleTmpAgeMs` (5 min).
 * Never deletes `protectedFileName` or follows/deletes symlinks.
 */
export function rotateClientDiagnosticsFiles(
  realLogsDir,
  {
    protectedFileName = '',
    nowMs = Date.now(),
    maxFiles = DIAGNOSTICS_MAX_FILES,
    maxTotalBytes = DIAGNOSTICS_MAX_TOTAL_BYTES,
    maxAgeMs = DIAGNOSTICS_MAX_AGE_MS,
    staleTmpAgeMs = DIAGNOSTICS_STALE_TMP_AGE_MS,
  } = {},
) {
  let entries;
  try {
    entries = readdirSync(realLogsDir);
  } catch {
    return 0;
  }

  const reportEntries = [];
  let cleanedTmpCount = 0;
  for (const name of entries) {
    const isTmp = TMP_RESIDUAL_RE.test(name);
    const isReport = !isTmp && DIAGNOSTICS_REPORT_FILENAME_RE.test(name);
    if (!isTmp && !isReport) {
      continue;
    }
    if (isTmp && cleanedTmpCount >= MAX_TMP_CLEANUP_PER_RUN) {
      continue;
    }
    const fullPath = join(realLogsDir, name);
    const lst = safeLstat(fullPath);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      continue;
    }
    const mtimeMs = Number(lst.mtimeMs) || 0;
    if (isTmp) {
      if (nowMs - mtimeMs > staleTmpAgeMs) {
        try {
          unlinkSync(fullPath);
          cleanedTmpCount += 1;
        } catch {
          // Best-effort cleanup of stale residual temp files
        }
      }
      continue;
    }
    reportEntries.push({
      name,
      fullPath,
      size: Number(lst.size) || 0,
      mtimeMs,
      isProtected: name === protectedFileName,
    });
  }

  reportEntries.sort((a, b) => {
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
    return a.name.localeCompare(b.name);
  });

  let rotatedFiles = 0;
  const remaining = [];

  // (1) Expire reports older than maxAgeMs (7 days)
  for (const entry of reportEntries) {
    if (!entry.isProtected && nowMs - entry.mtimeMs > maxAgeMs) {
      try {
        unlinkSync(entry.fullPath);
        rotatedFiles += 1;
        continue;
      } catch {
        // Keep entry in remaining if unlink fails
      }
    }
    remaining.push(entry);
  }

  // (2) Enforce max file count (30) oldest-first
  let totalCount = remaining.length;
  for (let i = 0; i < remaining.length && totalCount > maxFiles; i++) {
    const entry = remaining[i];
    if (!entry || entry.isProtected) continue;
    try {
      unlinkSync(entry.fullPath);
      rotatedFiles += 1;
      totalCount -= 1;
      remaining[i] = null;
    } catch {
      // Ignore single-file delete failure
    }
  }

  // (3) Enforce max total directory size (8 MB) oldest-first
  let totalBytes = 0;
  for (const entry of remaining) {
    if (entry) totalBytes += entry.size;
  }
  for (let i = 0; i < remaining.length && totalBytes > maxTotalBytes; i++) {
    const entry = remaining[i];
    if (!entry || entry.isProtected) continue;
    try {
      unlinkSync(entry.fullPath);
      rotatedFiles += 1;
      totalBytes -= entry.size;
      remaining[i] = null;
    } catch {
      // Ignore single-file delete failure
    }
  }

  return rotatedFiles;
}

function buildReportFilenameBase(nowMs) {
  const receivedAt = new Date(nowMs).toISOString();
  const compactUtc = receivedAt.slice(0, 19).replace(/[-:]/g, '');
  const reportId = `diag_${compactUtc}Z_${randomBytes(6).toString('hex')}`;
  return { receivedAt, reportId, fileName: `${reportId}.json` };
}

/**
 * Validates, scrubs, atomically persists (`0o600`), and rotates a client diagnostics report.
 */
export function saveClientDiagnosticsReport({
  rawPayload,
  auth = null,
  headers = {},
  requestId = '',
  hostName = '',
  apiRevision = 45,
  stateDir = '',
  nowFn = Date.now,
  maxFiles = DIAGNOSTICS_MAX_FILES,
  maxTotalBytes = DIAGNOSTICS_MAX_TOTAL_BYTES,
  maxAgeMs = DIAGNOSTICS_MAX_AGE_MS,
  staleTmpAgeMs = DIAGNOSTICS_STALE_TMP_AGE_MS,
  prettyMaxBytes = DIAGNOSTICS_MAX_PRETTY_FILE_BYTES,
  fsHooks = null,
} = {}) {
  const normalized = normalizeAndScrubDiagnosticsPayload(rawPayload);
  if (!normalized.ok) {
    return normalized.error;
  }

  let realLogsDir;
  try {
    ({ realLogsDir } = ensureSafeClientDiagnosticsDir(stateDir));
  } catch (err) {
    if (err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST') {
      throw err;
    }
    const errCode =
      err?.diagnosticsErrorCode === 'diagnostics_storage_unsafe'
        ? 'diagnostics_storage_unsafe'
        : 'diagnostics_write_failed';
    const errMsg =
      errCode === 'diagnostics_storage_unsafe'
        ? 'Client diagnostics storage directory failed security verification.'
        : 'Failed to initialize client diagnostics storage.';
    return makeDiagnosticsError(500, errCode, errMsg);
  }

  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const { receivedAt, reportId, fileName } = buildReportFilenameBase(safeNowMs);

  const rawClientHeader = Array.isArray(headers?.['x-apt-remote-client'])
    ? headers['x-apt-remote-client'][0]
    : headers?.['x-apt-remote-client'];
  const clientHeader = scrubDiagnosticString(String(rawClientHeader || ''), {
    allowFreeTextRules: false,
    maxLen: 24,
    trim: true,
  }).value.toLowerCase();

  const cleanHostName =
    scrubDiagnosticString(String(hostName || hostname() || 'APT Host'), {
      allowFreeTextRules: false,
      maxLen: 80,
      trim: true,
    }).value || 'APT Host';

  const cleanDeviceName = scrubDiagnosticString(String(auth?.device?.name || ''), {
    allowFreeTextRules: false,
    maxLen: 80,
    trim: true,
  }).value;

  const cleanRequestId = scrubDiagnosticString(String(requestId || ''), {
    allowFreeTextRules: false,
    maxLen: 64,
    trim: true,
  }).value;

  const envelope = {
    reportId,
    receivedAt,
    hostName: cleanHostName,
    apiRevision: Number(apiRevision) || 45,
    serverMeta: {
      deviceId: String(auth?.device?.id || ''),
      deviceName: cleanDeviceName,
      role: String(auth?.device?.role || ''),
      authMode: String(auth?.authMode || ''),
      clientHeader,
      requestId: cleanRequestId,
      scrubbedCount: normalized.scrubbedCount,
      truncatedCount: normalized.truncatedCount,
      droppedUnknownFields: normalized.droppedUnknownFields,
      droppedEvents: normalized.droppedEvents,
    },
    payload: normalized.payload,
  };

  let finalText = `${JSON.stringify(envelope, null, 2)}\n`;
  let storedBytes = Buffer.byteLength(finalText, 'utf8');
  if (storedBytes > prettyMaxBytes) {
    finalText = `${JSON.stringify(envelope)}\n`;
    storedBytes = Buffer.byteLength(finalText, 'utf8');
  }

  const targetPath = join(realLogsDir, fileName);
  const preLst = safeLstat(targetPath);
  if (preLst && (preLst.isSymbolicLink() || !preLst.isFile())) {
    return makeDiagnosticsError(
      500,
      'diagnostics_storage_unsafe',
      'Client diagnostics target path failed security verification.',
    );
  }

  try {
    const writeRes = writeSecretFileAtomicNoFollow(targetPath, finalText, fsHooks || {});
    if (!writeRes?.created) {
      return makeDiagnosticsError(500, 'diagnostics_write_failed', 'Failed to persist client diagnostics report.');
    }
  } catch (err) {
    if (err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST') {
      throw err;
    }
    return makeDiagnosticsError(500, 'diagnostics_write_failed', 'Failed to persist client diagnostics report.');
  }

  const rotatedFiles = rotateClientDiagnosticsFiles(realLogsDir, {
    protectedFileName: fileName,
    nowMs: safeNowMs,
    maxFiles,
    maxTotalBytes,
    maxAgeMs,
    staleTmpAgeMs,
  });

  return {
    statusCode: 201,
    body: {
      ok: true,
      reportId,
      receivedAt,
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      storedEvents: normalized.payload.events.length,
      storedBytes,
      scrubbedCount: normalized.scrubbedCount,
      truncatedCount: normalized.truncatedCount,
      droppedUnknownFields: normalized.droppedUnknownFields,
      droppedEvents: normalized.droppedEvents,
      rotatedFiles,
      fileName,
    },
  };
}
