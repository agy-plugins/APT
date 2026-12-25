import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzip as gzipCallback, gzipSync } from 'node:zlib';
import {
  DefaultSidecarResponse,
  registerThreadsRoutes,
  SERVER_API_REVISION,
  SERVER_CAPABILITIES,
} from '../../sidecars/threads/main.mjs';
import {
  openStoreDb,
  queryAllCoordinators,
  queryThreadByConversationId,
  queryThreadById,
  queryThreadByLocalIdInScope,
  queryThreadWorktreePathsByScope,
} from '../db.mjs';
import { resolveGitRepoRootPureFs } from '../engines/codex-external-sessions.mjs';
import {
  isSameScopeKey,
  normalizeKey,
  UI_PREFS_DEFAULTS,
  uriToPath,
} from '../store.mjs';
import { createRemoteApiV1Handler, isUnsafeUncOrDevicePath, validateAndExtractScopeAliases } from './api-v1.mjs';
import { createAuditLogger } from './audit.mjs';
import { DIAGNOSTICS_MAX_BODY_BYTES, DIAGNOSTICS_RATE_LIMITS } from './client-diagnostics.mjs';
import { sendPreparedFileStreamResponse } from './file-stream.mjs';
import {
  authenticateRequest,
  createRemoteAuthStore,
  hasAuthCredentialsInHeaders,
  resolveCookiePolicy,
} from './auth.mjs';

export const DEFAULT_REMOTE_HOST = '127.0.0.1';
export const DEFAULT_REMOTE_PORT = 47821;
export const DEFAULT_MAX_JSON_BODY_BYTES = 256 * 1024;
export const REDEEM_MAX_BODY_BYTES = 16 * 1024;
export const ATTACHMENT_MAX_BODY_BYTES = 12 * 1024 * 1024;
export { DIAGNOSTICS_MAX_BODY_BYTES };
export const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_CONNECTIONS = 128;
export const DEFAULT_GLOBAL_PREAUTH_AUDIT_MAX = 300;
export const DEFAULT_GLOBAL_UNAUTH_AUDIT_MAX = 600;

const THIS_DIR = resolve(fileURLToPath(import.meta.url), '..');
const DEFAULT_PLUGIN_ROOT = resolve(THIS_DIR, '..', '..');

const VALID_TRUSTED_PROXIES = new Set(['none', 'tailscale', 'cloudflare']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const GZIP_MIN_BYTES = 1024;
const GZIP_ASYNC_THRESHOLD_BYTES = 32 * 1024;
const GZIP_MAX_BYTES = 16 * 1024 * 1024;
const GZIP_LEVEL = 4;
const STATIC_GZIP_CACHE_MAX = 32;
const STATIC_GZIP_CACHE_MAX_ASSET_BYTES = 8 * 1024 * 1024;
const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:application\/(?:[^;]+\+)?json|application\/(?:x-)?javascript|text\/(?:html|css|plain|javascript|markdown|xml)|application\/xml|image\/svg\+xml)\b/i;

function gzipAsync(buf, opts) {
  return new Promise((resolvePromise, rejectPromise) => {
    gzipCallback(buf, opts, (err, out) => {
      if (err) rejectPromise(err);
      else resolvePromise(out);
    });
  });
}

function clientAcceptsGzip(req) {
  const raw = req?.headers?.['accept-encoding'];
  const header = Array.isArray(raw) ? raw.join(',') : String(raw || '');
  if (!header) return false;
  const parts = header.toLowerCase().split(',');
  let gzipQ = null;
  let wildcardQ = null;
  for (const part of parts) {
    const segs = part.trim().split(';');
    const enc = segs[0]?.trim();
    if (!enc) continue;
    let q = 1;
    for (let i = 1; i < segs.length; i++) {
      const m = segs[i].trim().match(/^q\s*=\s*([0-9.]+)$/);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (enc === 'gzip' || enc === 'x-gzip') {
      gzipQ = q;
    } else if (enc === '*') {
      wildcardQ = q;
    }
  }
  if (gzipQ !== null) return gzipQ > 0;
  if (wildcardQ !== null) return wildcardQ > 0;
  return false;
}

function hasHeaderIgnoreCase(headersObj, targetLower) {
  return Object.keys(headersObj || {}).some((k) => k.toLowerCase() === targetLower);
}

function appendVaryHeader(headersOut, value) {
  const existingKey = Object.keys(headersOut).find((k) => k.toLowerCase() === 'vary');
  if (!existingKey) {
    headersOut.Vary = value;
    return;
  }
  const existingVal = String(headersOut[existingKey] || '');
  const tokens = existingVal
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.includes(value.toLowerCase())) {
    headersOut[existingKey] = existingVal ? `${existingVal}, ${value}` : value;
  }
}

export async function prepareMaybeGzippedResponse(
  req,
  pathname,
  statusCode,
  rawBody,
  headersOut,
  { precomputedGz = null, compressFn = null } = {},
) {
  const rawBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const method = String(req?.method || 'GET').toUpperCase();
  const contentTypeKey = Object.keys(headersOut).find((k) => k.toLowerCase() === 'content-type');
  const contentType = contentTypeKey ? String(headersOut[contentTypeKey] || '') : '';
  const isFilesStream = pathname === '/_r/api/v1/files/stream';
  const isAuthRoute = pathname.startsWith('/_r/api/v1/auth/');
  const nonBodyStatus = statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200);
  const eligibleBase =
    method !== 'HEAD' &&
    !isFilesStream &&
    !isAuthRoute &&
    !nonBodyStatus &&
    !hasHeaderIgnoreCase(headersOut, 'content-encoding') &&
    COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType);

  if (eligibleBase) {
    appendVaryHeader(headersOut, 'Accept-Encoding');
  }

  const shouldCompress =
    eligibleBase &&
    rawBuf.length >= GZIP_MIN_BYTES &&
    rawBuf.length <= GZIP_MAX_BYTES &&
    clientAcceptsGzip(req);

  if (!shouldCompress) {
    if (!nonBodyStatus) {
      headersOut['Content-Length'] = String(rawBuf.length);
    }
    return { outBuf: rawBuf, gzBuf: null };
  }

  if (Buffer.isBuffer(precomputedGz)) {
    headersOut['Content-Encoding'] = 'gzip';
    headersOut['Content-Length'] = String(precomputedGz.length);
    return { outBuf: precomputedGz, gzBuf: precomputedGz };
  }

  try {
    const gzBuf =
      typeof compressFn === 'function'
        ? await compressFn(rawBuf, { level: GZIP_LEVEL })
        : rawBuf.length < GZIP_ASYNC_THRESHOLD_BYTES
          ? gzipSync(rawBuf, { level: GZIP_LEVEL })
          : await gzipAsync(rawBuf, { level: GZIP_LEVEL });
    headersOut['Content-Encoding'] = 'gzip';
    headersOut['Content-Length'] = String(gzBuf.length);
    return { outBuf: gzBuf, gzBuf };
  } catch {
    headersOut['Content-Length'] = String(rawBuf.length);
    return { outBuf: rawBuf, gzBuf: null };
  }
}

export const REMOTE_BLOCKED_ROUTES = new Set([
  '/api/codex_install',
  '/api/codex_install_get',
  '/api/update_apply',
  '/api/update_apply_get',
  '/api/update_check',
  '/api/update_check_get',
  '/api/update_dismiss',
  '/api/update_dismiss_get',
  '/api/update_job_status',
  '/api/update_job_status_get',
  '/api/update_restart',
  '/api/update_restart_get',
  '/api/hot_reload',
  '/api/hot_reload_get',
  '/api/memory_migrate',
  '/api/memory_migrate_get',
  '/api/claude_probe',
  '/api/claude_probe_get',
  '/api/claude_ssh_preview',
  '/api/codex_probe',
  '/api/codex_probe_get',
  '/api/prompts',
  '/api/prompts/save',
  '/api/prompts/toggle',
  '/api/prompts/delete',
  '/api/skills',
  '/api/skills/content',
  '/api/skills/toggle',
  '/api/skills/import',
  '/api/skills/delete',
]);

export const READONLY_ALLOWED_APT_GET_PATHS = new Set([
  '/',
  '/preload.js',
  '/theme.css',
  '/app.js',
  '/api/state',
  '/api/thread_messages',
  '/api/thread_context_detail',
  '/api/workspace_files',
  '/api/thread_media',
  '/api/mirror_pullback_detail',
  '/api/memory',
  '/api/models',
  '/api/commands',
  '/api/tasks',
  '/api/task_dossier',
  '/api/task_dossier_doc',
  '/api/task_todos',
  '/api/watchdog_status',
]);

const READONLY_ALLOWED_V1_GET_PATHS = new Set([
  '/_r/api/v1/health',
  '/_r/api/v1/auth/session',
  '/_r/api/v1/auth/devices',
  '/_r/api/v1/summary',
  '/_r/api/v1/projects',
  '/_r/api/v1/decisions',
  '/_r/api/v1/tasks',
  '/_r/api/v1/tasks/dossier',
  '/_r/api/v1/coordinator/messages',
  '/_r/api/v1/thread/messages',
  '/_r/api/v1/files/list',
  '/_r/api/v1/files/stream',
]);

const SCOPE_REQUIRED_APT_PATHS = new Set([
  '/api/init',
  '/api/init_get',
  '/api/rebind',
  '/api/rebind_get',
  '/api/rebind_coordinator',
  '/api/rebind_coordinator_get',
  '/api/create_and_rebind_coordinator',
]);

const SETTINGS_SAVE_ALLOWED_TOP_KEYS = new Set([
  'scope',
  'workspace',
  'workspacePath',
  'workspaceKey',
  'scopeKey',
  'coordinatorId',
  'conversationId',
  'projectId',
  'uiPrefs',
  'uiLanguage',
  'worktreeModel',
  'readOnlyModel',
  'reviewModel',
  'defaults',
  'defaultEngines',
  'fallbacks',
  'dossierAutoRefresh',
  'watchdog',
  'labels',
  'codex',
  'claude',
  'reset',
  'section',
]);

const SETTINGS_SAVE_SAFE_RESET_SECTIONS = new Set([
  'appearance',
  'ui_language',
  'uilanguage',
  'models',
  'dossier_auto_refresh',
  'watchdog',
]);

const SETTINGS_SAVE_UI_PREF_KEYS = new Set(Object.keys(UI_PREFS_DEFAULTS));
const SETTINGS_SAVE_MODE_KEYS = new Set(['worktree', 'readonly', 'review']);
const SETTINGS_SAVE_CODEX_KEYS = new Set(['defaultModel', 'defaultReasoningEffort', 'modeModels', 'defaultEngines']);
const SETTINGS_SAVE_CLAUDE_KEYS = new Set(['defaultModel', 'defaultEffort', 'defaultReasoningEffort', 'modeModels']);
const SETTINGS_SAVE_DOSSIER_KEYS = new Set(['mode', 'cooldownMs', 'cooldownMin', 'requireReview']);
const SETTINGS_SAVE_FALLBACK_KEYS = new Set(['modes', 'global']);
const SETTINGS_SAVE_WATCHDOG_KEYS = new Set([
  'enabled',
  'patrolIntervalSec',
  'stallThresholdMin',
  'bgTaskThresholdMin',
  'mismatchGraceMin',
  'startupGraceSec',
  'cooldownMin',
  'escalatedCooldownMin',
  'defaultSnoozeMin',
]);

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isLoopbackHost(host) {
  const clean = String(host || '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1' || clean === '[::1]';
}

function normalizeRemoteIp(rawIp) {
  const s = String(rawIp || '').trim();
  if (/^::ffff:/i.test(s)) {
    const rest = s.slice('::ffff:'.length);
    if (isIP(rest) === 4) {
      return rest;
    }
  }
  return s;
}

function isLoopbackIp(rawIp) {
  const ip = normalizeRemoteIp(rawIp).toLowerCase();
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

export function computeBootScriptSha256FromHtml(html) {
  try {
    const match = String(html || '').match(/<script\s+id=["']pt-client-boot["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match || !match[1]) return '';
    // Normalize CRLF/CR to LF to match HTML5 parser line-ending normalization semantics on Windows
    const normalized = match[1].replace(/\r\n?/g, '\n');
    return createHash('sha256').update(normalized, 'utf8').digest('base64');
  } catch {
    return '';
  }
}

function computeBootScriptSha256(pluginRoot) {
  try {
    const htmlPath = join(pluginRoot, 'sidecars', 'threads', 'index.html');
    if (!existsSync(htmlPath)) return '';
    const html = readFileSync(htmlPath, 'utf8');
    return computeBootScriptSha256FromHtml(html);
  } catch {
    return '';
  }
}

function isRemoteBlockedRoutePath(pathname) {
  const clean = String(pathname || '').trim();
  if (REMOTE_BLOCKED_ROUTES.has(clean)) return true;
  if (
    clean === '/api/remote_access' ||
    clean.startsWith('/api/remote_access/') ||
    clean.startsWith('/api/remote_access_')
  ) {
    return true;
  }
  return false;
}

function parseOptionalObjectField(rawVal, fieldName) {
  if (rawVal === undefined || rawVal === null) return { ok: true, value: rawVal };
  if (typeof rawVal === 'string') {
    const trimmed = rawVal.trim();
    if (!trimmed) return { ok: true, value: null };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && !isPlainObject(parsed)) {
        return { ok: false, error: `Invalid ${fieldName}: expected a JSON object.` };
      }
      return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: `Invalid JSON in ${fieldName}.` };
    }
  }
  if (!isPlainObject(rawVal)) {
    return { ok: false, error: `Invalid ${fieldName}: expected an object.` };
  }
  return { ok: true, value: rawVal };
}

function assertAllowedObjectKeys(obj, allowedSet, prefixLabel) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return `Remote settings update rejected forbidden or unknown field "${prefixLabel ? `${prefixLabel}.${key}` : key}".`;
    }
  }
  return null;
}

/**
 * Validates `POST /api/settings_save` body strictly against safe remote preference fields.
 * Rejects binary paths, SSH/mirror/sandbox/permission settings, remoteAccess config, or unknown keys.
 */
export function validateRemoteSettingsSavePayload(body) {
  if (!isPlainObject(body)) {
    return { ok: false, error: 'Settings payload must be a JSON object.' };
  }

  const topErr = assertAllowedObjectKeys(body, SETTINGS_SAVE_ALLOWED_TOP_KEYS, '');
  if (topErr) return { ok: false, error: topErr };

  if ('scope' in body && body.scope !== undefined && body.scope !== 'global' && body.scope !== 'project') {
    return { ok: false, error: `Forbidden or invalid settings scope "${String(body.scope)}".` };
  }

  const hasReset =
    'reset' in body &&
    body.reset !== undefined &&
    body.reset !== false &&
    body.reset !== 0 &&
    String(body.reset).trim().toLowerCase() !== 'false' &&
    String(body.reset).trim() !== '0';
  const sectionNorm = String(body.section || '').trim().toLowerCase();
  if (hasReset) {
    if (!SETTINGS_SAVE_SAFE_RESET_SECTIONS.has(sectionNorm)) {
      return {
        ok: false,
        error: `Remote settings reset for section "${sectionNorm || '(default)'}" is forbidden.`,
      };
    }
  } else if ('section' in body && sectionNorm && !SETTINGS_SAVE_SAFE_RESET_SECTIONS.has(sectionNorm)) {
    return {
      ok: false,
      error: `Remote settings section "${sectionNorm}" is forbidden.`,
    };
  }

  if ('defaults' in body) {
    const parsed = parseOptionalObjectField(body.defaults, 'defaults');
    if (!parsed.ok) return parsed;
    const err = assertAllowedObjectKeys(
      parsed.value,
      new Set(['worktreeModel', 'readOnlyModel', 'reviewModel']),
      'defaults',
    );
    if (err) return { ok: false, error: err };
  }

  if ('uiPrefs' in body) {
    const parsed = parseOptionalObjectField(body.uiPrefs, 'uiPrefs');
    if (!parsed.ok) return parsed;
    const err = assertAllowedObjectKeys(parsed.value, SETTINGS_SAVE_UI_PREF_KEYS, 'uiPrefs');
    if (err) return { ok: false, error: err };
  }

  if ('defaultEngines' in body) {
    const parsed = parseOptionalObjectField(body.defaultEngines, 'defaultEngines');
    if (!parsed.ok) return parsed;
    const err = assertAllowedObjectKeys(parsed.value, SETTINGS_SAVE_MODE_KEYS, 'defaultEngines');
    if (err) return { ok: false, error: err };
  }

  if ('fallbacks' in body) {
    const parsed = parseOptionalObjectField(body.fallbacks, 'fallbacks');
    if (!parsed.ok) return parsed;
    const err = assertAllowedObjectKeys(parsed.value, SETTINGS_SAVE_FALLBACK_KEYS, 'fallbacks');
    if (err) return { ok: false, error: err };
  }

  if ('dossierAutoRefresh' in body) {
    const parsed = parseOptionalObjectField(body.dossierAutoRefresh, 'dossierAutoRefresh');
    if (!parsed.ok) return parsed;
    const err = assertAllowedObjectKeys(
      parsed.value,
      SETTINGS_SAVE_DOSSIER_KEYS,
      'dossierAutoRefresh',
    );
    if (err) return { ok: false, error: err };
  }

  if ('watchdog' in body) {
    const parsed = parseOptionalObjectField(body.watchdog, 'watchdog');
    if (!parsed.ok) return parsed;
    const err = assertAllowedObjectKeys(parsed.value, SETTINGS_SAVE_WATCHDOG_KEYS, 'watchdog');
    if (err) return { ok: false, error: err };
  }

  if ('codex' in body) {
    const parsed = parseOptionalObjectField(body.codex, 'codex');
    if (!parsed.ok) return parsed;
    const err = assertAllowedObjectKeys(parsed.value, SETTINGS_SAVE_CODEX_KEYS, 'codex');
    if (err) return { ok: false, error: err };
    if (parsed.value?.defaultEngines !== undefined) {
      const deErr = assertAllowedObjectKeys(
        parsed.value.defaultEngines,
        SETTINGS_SAVE_MODE_KEYS,
        'codex.defaultEngines',
      );
      if (deErr) return { ok: false, error: deErr };
    }
    if (parsed.value?.modeModels !== undefined) {
      if (!isPlainObject(parsed.value.modeModels)) {
        return { ok: false, error: 'Invalid codex.modeModels: expected an object.' };
      }
      const mmErr = assertAllowedObjectKeys(
        parsed.value.modeModels,
        SETTINGS_SAVE_MODE_KEYS,
        'codex.modeModels',
      );
      if (mmErr) return { ok: false, error: mmErr };
      for (const mk of Object.keys(parsed.value.modeModels)) {
        const entry = parsed.value.modeModels[mk];
        if (!isPlainObject(entry)) {
          return { ok: false, error: `Invalid codex.modeModels.${mk}: expected an object.` };
        }
        const entryErr = assertAllowedObjectKeys(
          entry,
          new Set(['model', 'reasoningEffort']),
          `codex.modeModels.${mk}`,
        );
        if (entryErr) return { ok: false, error: entryErr };
      }
    }
  }

  if ('claude' in body) {
    const parsed = parseOptionalObjectField(body.claude, 'claude');
    if (!parsed.ok) return parsed;
    const err = assertAllowedObjectKeys(parsed.value, SETTINGS_SAVE_CLAUDE_KEYS, 'claude');
    if (err) return { ok: false, error: err };
    if (parsed.value?.modeModels !== undefined) {
      if (!isPlainObject(parsed.value.modeModels)) {
        return { ok: false, error: 'Invalid claude.modeModels: expected an object.' };
      }
      const mmErr = assertAllowedObjectKeys(
        parsed.value.modeModels,
        SETTINGS_SAVE_MODE_KEYS,
        'claude.modeModels',
      );
      if (mmErr) return { ok: false, error: mmErr };
      for (const mk of Object.keys(parsed.value.modeModels)) {
        const entry = parsed.value.modeModels[mk];
        if (!isPlainObject(entry)) {
          return { ok: false, error: `Invalid claude.modeModels.${mk}: expected an object.` };
        }
        const entryErr = assertAllowedObjectKeys(
          entry,
          new Set(['model', 'effort', 'reasoningEffort']),
          `claude.modeModels.${mk}`,
        );
        if (entryErr) return { ok: false, error: entryErr };
      }
    }
  }

  if ('labels' in body) {
    const parsed = parseOptionalObjectField(body.labels, 'labels');
    if (!parsed.ok) return parsed;
    if (parsed.value) {
      for (const [lk, lv] of Object.entries(parsed.value)) {
        if (lk === '__proto__' || lk === 'constructor' || lk === 'prototype') {
          return { ok: false, error: 'Forbidden prototype key in labels.' };
        }
        if (typeof lv !== 'string') {
          return { ok: false, error: `Invalid labels.${lk}: expected a string.` };
        }
      }
    }
  }

  return { ok: true };
}

/**
 * Validates static remote gateway configuration Fail-Closed before binding any socket.
 */
export function validateRemoteGatewayConfig(config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const host = String(cfg.host || DEFAULT_REMOTE_HOST).trim() || DEFAULT_REMOTE_HOST;
  const allowNonLoopbackBind = Boolean(cfg.allowNonLoopbackBind);
  if (!isLoopbackHost(host) && !allowNonLoopbackBind) {
    throw new Error(
      `Refusing non-loopback gateway bind "${host}" without allowNonLoopbackBind=true (fail-closed).`,
    );
  }

  const rawPort = cfg.port !== undefined && cfg.port !== null && cfg.port !== '' ? Number(cfg.port) : DEFAULT_REMOTE_PORT;
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new Error(`Invalid remote gateway port "${cfg.port}": expected integer 0..65535.`);
  }

  const trustedProxy = String(cfg.trustedProxy || 'none').trim().toLowerCase() || 'none';
  if (!VALID_TRUSTED_PROXIES.has(trustedProxy)) {
    throw new Error(
      `Invalid trustedProxy "${trustedProxy}": expected "none", "tailscale", or "cloudflare".`,
    );
  }

  const allowInsecureLoopbackHttp = Boolean(cfg.allowInsecureLoopbackHttp);
  const allowRewrittenLocalHost = Boolean(cfg.allowRewrittenLocalHost);
  const allowUntrustedHttpsProxy = Boolean(cfg.allowUntrustedHttpsProxy);

  let publicOrigin = String(cfg.publicOrigin || '').trim();
  if (!publicOrigin) {
    if (!allowInsecureLoopbackHttp || !isLoopbackHost(host)) {
      throw new Error(
        'publicOrigin (https://...) is required unless allowInsecureLoopbackHttp=true on a loopback host.',
      );
    }
    const originHost = host === 'localhost' ? 'localhost' : host === '::1' || host === '[::1]' ? '[::1]' : '127.0.0.1';
    publicOrigin = `http://${originHost}:${rawPort}`;
  }

  const cookiePolicy = resolveCookiePolicy({
    publicOrigin,
    allowInsecureLoopbackHttp,
  });

  if (
    isLoopbackHost(host) &&
    trustedProxy === 'none' &&
    cookiePolicy.protocol === 'https:' &&
    !allowUntrustedHttpsProxy
  ) {
    throw new Error(
      'Refusing loopback host with https:// publicOrigin and trustedProxy="none" without allowUntrustedHttpsProxy=true (fail-closed against shared 127.0.0.1 rate-limit key).',
    );
  }

  return {
    host,
    port: rawPort,
    trustedProxy,
    publicOrigin: cookiePolicy.origin,
    publicOriginAutoFromPort: !String(cfg.publicOrigin || '').trim(),
    allowNonLoopbackBind,
    allowInsecureLoopbackHttp,
    allowRewrittenLocalHost,
    allowUntrustedHttpsProxy,
    cookiePolicy,
  };
}

function buildAllowedHostsSet(publicOrigin, boundPort, allowRewrittenLocalHost) {
  const set = new Set();
  const u = new URL(publicOrigin);
  set.add(u.host.toLowerCase());
  if (!u.port) {
    set.add(`${u.hostname.toLowerCase()}:${u.protocol === 'https:' ? '443' : '80'}`);
  }
  if (allowRewrittenLocalHost && boundPort > 0) {
    set.add(`127.0.0.1:${boundPort}`);
    set.add(`localhost:${boundPort}`);
    set.add(`[::1]:${boundPort}`);
  }
  return set;
}

/**
 * Normalizes an IP address for rate-limit keying:
 * - IPv4 and `::ffff:x.x.x.x` mapped addresses resolve to canonical IPv4 strings.
 * - IPv6 addresses are expanded and aggregated by `/64` prefix (`xxxx:xxxx:xxxx:xxxx::/64`)
 *   to stop per-request interface-ID rotation inside a client's `/64` block.
 */
export function normalizeRateLimitIp(rawIp) {
  let clean = String(rawIp ?? '').trim();
  if (!clean) return '127.0.0.1';
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1).trim();
  }
  const pctIdx = clean.indexOf('%');
  if (pctIdx > 0) {
    clean = clean.slice(0, pctIdx).trim();
  }
  clean = normalizeRemoteIp(clean);
  const ipVer = isIP(clean);
  if (ipVer === 4) {
    return clean;
  }
  if (ipVer === 6) {
    const lower = clean.toLowerCase();
    const doubleColonParts = lower.split('::');
    if (doubleColonParts.length > 2) return lower;

    const parseSide = (side) => {
      if (!side) return [];
      const out = [];
      for (const seg of side.split(':')) {
        if (seg.includes('.')) {
          const octets = seg.split('.').map((n) => Number(n));
          if (octets.length === 4 && octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
            out.push(((octets[0] << 8) | octets[1]).toString(16).padStart(4, '0'));
            out.push(((octets[2] << 8) | octets[3]).toString(16).padStart(4, '0'));
          }
        } else if (seg) {
          out.push(seg.padStart(4, '0'));
        }
      }
      return out;
    };

    const left = parseSide(doubleColonParts[0]);
    const right = doubleColonParts.length === 2 ? parseSide(doubleColonParts[1]) : [];
    const fillCount = doubleColonParts.length === 2 ? Math.max(0, 8 - left.length - right.length) : 0;
    const full = [...left, ...Array(fillCount).fill('0000'), ...right];
    if (full.length === 8) {
      if (
        full[0] === '0000' &&
        full[1] === '0000' &&
        full[2] === '0000' &&
        full[3] === '0000' &&
        full[4] === '0000' &&
        full[5] === 'ffff'
      ) {
        const hi = parseInt(full[6], 16);
        const lo = parseInt(full[7], 16);
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
      return `${full[0]}:${full[1]}:${full[2]}:${full[3]}::/64`;
    }
    return lower;
  }
  return clean;
}

function resolveClientIdentity(req, trustedProxy) {
  const socketIp = normalizeRemoteIp(req?.socket?.remoteAddress || '127.0.0.1') || '127.0.0.1';
  if (!isLoopbackIp(socketIp) || trustedProxy === 'none') {
    return {
      socketIp,
      clientIp: socketIp,
      rateLimitKey: normalizeRateLimitIp(socketIp),
      tailscaleUser: '',
    };
  }

  if (trustedProxy === 'cloudflare') {
    const rawCf = req.headers['cf-connecting-ip'];
    const cfIp = typeof rawCf === 'string' ? rawCf.trim() : '';
    const clientIp = cfIp && !CONTROL_CHARS_RE.test(cfIp) ? cfIp.slice(0, 64) : socketIp;
    return {
      socketIp,
      clientIp,
      rateLimitKey: `cf:${normalizeRateLimitIp(clientIp)}`,
      tailscaleUser: '',
    };
  }

  if (trustedProxy === 'tailscale') {
    const rawTsUser = req.headers['tailscale-user-login'];
    const tsUser =
      typeof rawTsUser === 'string' && !CONTROL_CHARS_RE.test(rawTsUser)
        ? rawTsUser.trim().slice(0, 128)
        : '';
    const rawXff = req.headers['x-forwarded-for'];
    const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff || '');
    const parts = xffStr
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const rightmostIp = parts.length > 0 ? parts[parts.length - 1].slice(0, 64) : socketIp;
    const normRateIp = normalizeRateLimitIp(rightmostIp);
    return {
      socketIp,
      clientIp: rightmostIp,
      rateLimitKey: tsUser ? `ts:${tsUser}|${normRateIp}` : `ts:${normRateIp}`,
      tailscaleUser: tsUser,
    };
  }

  return {
    socketIp,
    clientIp: socketIp,
    rateLimitKey: normalizeRateLimitIp(socketIp),
    tailscaleUser: '',
  };
}

/**
 * Normalizes `threadIds` from array, JSON array string, CSV string, or single reference string.
 */
export function normalizeRemoteThreadIdsInput(rawThreadIds) {
  if (rawThreadIds === undefined || rawThreadIds === null) {
    return { ok: true, present: false, items: [] };
  }
  let arr;
  if (Array.isArray(rawThreadIds)) {
    arr = rawThreadIds;
  } else if (typeof rawThreadIds === 'string') {
    const s = rawThreadIds.trim();
    if (!s) {
      return { ok: true, present: true, items: [] };
    }
    if (s.startsWith('[')) {
      try {
        arr = JSON.parse(s);
      } catch {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_thread_ids',
          error: 'Invalid threadIds JSON array.',
        };
      }
      if (!Array.isArray(arr)) {
        return {
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_thread_ids',
          error: 'threadIds must be a JSON array.',
        };
      }
    } else if (s.includes(',')) {
      arr = s.split(',').map((part) => part.trim()).filter(Boolean);
    } else {
      arr = [s];
    }
  } else {
    return {
      ok: false,
      statusCode: 400,
      errorCode: 'invalid_thread_ids',
      error: 'threadIds must be an array or comma-separated string.',
    };
  }

  const refs = [];
  for (const item of arr) {
    if (typeof item !== 'string' && typeof item !== 'number') {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_thread_ids',
        error: 'Each item in threadIds must be a non-empty string or number.',
      };
    }
    const clean = String(item).trim();
    if (clean) refs.push(clean);
  }
  return { ok: true, present: true, items: [...new Set(refs)] };
}

function verifyRegisteredScopeAccess(db, pathname, params = {}) {
  const aliasCheck = validateAndExtractScopeAliases(params);
  if (!aliasCheck.ok) {
    return {
      ok: false,
      statusCode: aliasCheck.statusCode || 403,
      errorCode: aliasCheck.code,
      error: aliasCheck.error,
    };
  }

  const coordsMap = queryAllCoordinators(db);
  const allCoords = Object.values(coordsMap).filter((c) => c && c.key);

  if (pathname === '/_sidecar/get-conversation-metadata') {
    const convId = aliasCheck.rawConvId;
    if (!convId) {
      return { ok: false, statusCode: 403, errorCode: 'forbidden_conversation', error: 'conversationId is required.' };
    }
    const coordHit = allCoords.find((c) => c.conversationId === convId) || null;
    if (coordHit) {
      return { ok: true, scopeKey: coordHit.key, targetId: convId, coordinator: coordHit, verifiedPath: '' };
    }
    const thr = queryThreadByConversationId(db, convId, { includeTaskPrompt: false });
    const thrCoord = thr?.workspaceKey ? allCoords.find((c) => isSameScopeKey(c.key, thr.workspaceKey)) : null;
    if (thrCoord) {
      return { ok: true, scopeKey: thrCoord.key, targetId: convId, coordinator: thrCoord, verifiedPath: '' };
    }
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_conversation',
      error: `Conversation "${convId}" is not a registered APT coordinator or thread.`,
    };
  }

  const hasAnyScopeParam = Boolean(
    aliasCheck.pathValues.length > 0 ||
      aliasCheck.keyValues.length > 0 ||
      aliasCheck.rawCoordId ||
      aliasCheck.rawConvId ||
      aliasCheck.rawProjId,
  );
  if (SCOPE_REQUIRED_APT_PATHS.has(pathname) && !hasAnyScopeParam) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_unregistered_scope',
      error: 'A registered project scope is required on this endpoint.',
    };
  }

  if (!hasAnyScopeParam && params.scope === 'project') {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_unregistered_scope',
      error: 'Project-scoped operation requires a registered project scope.',
    };
  }

  const matchByPath = (p) => {
    if (isUnsafeUncOrDevicePath(p)) return null;
    const decoded = uriToPath(p);
    if (!decoded) return null;
    const norm = normalizeKey(decoded);
    if (!norm) return null;

    const direct = allCoords.find(
      (c) =>
        isSameScopeKey(c.key, norm) ||
        (c.workspacePath && normalizeKey(c.workspacePath) === norm) ||
        (c.repoRoot && normalizeKey(c.repoRoot) === norm),
    );
    if (direct) {
      return {
        coord: direct,
        verifiedPath: direct.workspacePath || direct.repoRoot || decoded,
      };
    }

    // Check registered worktree paths for each coordinator scope
    for (const c of allCoords) {
      const wtPaths = queryThreadWorktreePathsByScope(db, c.key);
      const matchedWt = wtPaths.find((wt) => wt && normalizeKey(wt) === norm);
      if (matchedWt) {
        return { coord: c, verifiedPath: matchedWt };
      }
    }

    // Check pure-FS git root (for linked worktrees inside registered repo)
    if (existsSync(decoded)) {
      const gitPure = resolveGitRepoRootPureFs(decoded);
      const mainRoot = gitPure?.mainRepoRoot || gitPure?.repoRoot || '';
      if (mainRoot) {
        const normRoot = normalizeKey(mainRoot);
        const byRoot = allCoords.find(
          (c) =>
            isSameScopeKey(c.key, normRoot) ||
            (c.repoRoot && normalizeKey(c.repoRoot) === normRoot),
        );
        if (byRoot) {
          return { coord: byRoot, verifiedPath: decoded };
        }
      }
    }
    return null;
  };

  const matchedCoords = [];
  let verifiedPath = '';

  for (const pathVal of aliasCheck.pathValues) {
    const hit = matchByPath(pathVal);
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Workspace path "${pathVal}" is not a registered APT project.`,
      };
    }
    matchedCoords.push(hit.coord);
    if (!verifiedPath && hit.verifiedPath) {
      verifiedPath = hit.verifiedPath;
    }
  }
  for (const keyVal of aliasCheck.keyValues) {
    const hit = allCoords.find((c) => isSameScopeKey(c.key, keyVal)) || null;
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Workspace key "${keyVal}" is not a registered APT project.`,
      };
    }
    matchedCoords.push(hit);
  }
  if (aliasCheck.rawCoordId) {
    const hit = allCoords.find((c) => c.conversationId === aliasCheck.rawCoordId) || null;
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Coordinator "${aliasCheck.rawCoordId}" is not registered.`,
      };
    }
    matchedCoords.push(hit);
  }
  if (aliasCheck.rawConvId) {
    let hit = allCoords.find((c) => c.conversationId === aliasCheck.rawConvId) || null;
    if (!hit) {
      const thr = queryThreadByConversationId(db, aliasCheck.rawConvId, { includeTaskPrompt: false });
      if (thr?.workspaceKey) {
        hit = allCoords.find((c) => isSameScopeKey(c.key, thr.workspaceKey)) || null;
      }
    }
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Conversation "${aliasCheck.rawConvId}" does not belong to a registered APT project.`,
      };
    }
    matchedCoords.push(hit);
  }
  if (aliasCheck.rawProjId) {
    const hit = allCoords.find((c) => c.projectId === aliasCheck.rawProjId) || null;
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Project ID "${aliasCheck.rawProjId}" is not registered.`,
      };
    }
    matchedCoords.push(hit);
  }

  // Always cross-verify threadId / threadIds (including JSON/CSV/single string forms)
  const parsedThreadIds = normalizeRemoteThreadIdsInput(params.threadIds);
  if (!parsedThreadIds.ok) {
    return parsedThreadIds;
  }
  const threadRefs = [];
  if (aliasCheck.rawThreadId) threadRefs.push(aliasCheck.rawThreadId);
  for (const item of parsedThreadIds.items) {
    threadRefs.push(item);
  }
  for (const tid of threadRefs) {
    let thr =
      queryThreadById(db, tid, { includeTaskPrompt: false }) ||
      queryThreadByConversationId(db, tid, { includeTaskPrompt: false });
    if (!thr && matchedCoords.length > 0) {
      thr = queryThreadByLocalIdInScope(db, matchedCoords[0].key, tid, { includeTaskPrompt: false });
    }
    if (!thr || !thr.workspaceKey) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Thread "${tid}" is not registered in any project scope.`,
      };
    }
    const hitCoord = allCoords.find((c) => isSameScopeKey(c.key, thr.workspaceKey)) || null;
    if (!hitCoord) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Thread "${tid}" belongs to an unregistered project scope.`,
      };
    }
    matchedCoords.push(hitCoord);
  }

  if (matchedCoords.length === 0) {
    return {
      ok: true,
      scopeKey: '',
      targetId: '',
      coordinator: null,
      verifiedPath: '',
      normalizedThreadIds: parsedThreadIds.present ? parsedThreadIds.items : null,
    };
  }

  const primary = matchedCoords[0];
  for (const other of matchedCoords.slice(1)) {
    if (!isSameScopeKey(primary.key, other.key)) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_cross_project',
        error: 'Scope parameters reference conflicting registered projects.',
      };
    }
  }

  const canonicalRepoPath = primary.workspacePath || primary.repoRoot || '';
  return {
    ok: true,
    scopeKey: primary.key,
    targetId: aliasCheck.rawCoordId || aliasCheck.rawConvId || aliasCheck.rawThreadId || '',
    coordinator: primary,
    verifiedPath: verifiedPath || canonicalRepoPath,
    aliasCheck,
    normalizedThreadIds: parsedThreadIds.present ? parsedThreadIds.items : null,
  };
}

/**
 * Global audit log budget using a fixed time window (tumbling window).
 * Resets the counter whenever `now - windowStart >= windowMs`.
 */
class GlobalAuditBudget {
  constructor({ maxPerWindow, windowMs = 60_000, scopeTag = '' } = {}) {
    this.maxPerWindow = Math.max(1, Number(maxPerWindow) || 300);
    this.windowMs = Math.max(1000, Number(windowMs) || 60_000);
    this.scopeTag = scopeTag;
    this.windowStartedAt = 0;
    this.countInWindow = 0;
    this.suppressedInWindow = 0;
  }

  _rollIfExpired(nowMs) {
    if (this.windowStartedAt === 0 || nowMs - this.windowStartedAt >= this.windowMs) {
      let flushedSummary = null;
      if (this.suppressedInWindow > 0) {
        flushedSummary = {
          action: 'audit_suppressed',
          reason: `suppressed_${this.suppressedInWindow}`,
          scopeId: this.scopeTag,
        };
      }
      this.windowStartedAt = nowMs;
      this.countInWindow = 0;
      this.suppressedInWindow = 0;
      return flushedSummary;
    }
    return null;
  }

  consume(nowMs = Date.now(), { forceSuppress = false } = {}) {
    const flushedSummary = this._rollIfExpired(nowMs);
    if (forceSuppress || this.countInWindow >= this.maxPerWindow) {
      this.suppressedInWindow += 1;
      return { allowed: false, flushedSummary, suppressedTotal: this.suppressedInWindow };
    }
    this.countInWindow += 1;
    return { allowed: true, flushedSummary, suppressedTotal: 0 };
  }

  recordSuppressed(nowMs = Date.now()) {
    const flushedSummary = this._rollIfExpired(nowMs);
    this.suppressedInWindow += 1;
    return { flushedSummary, suppressedTotal: this.suppressedInWindow };
  }

  flushPendingSummary(writeSummaryFn) {
    if (this.suppressedInWindow > 0 && typeof writeSummaryFn === 'function') {
      const n = this.suppressedInWindow;
      this.suppressedInWindow = 0;
      writeSummaryFn({
        action: 'audit_suppressed',
        reason: `suppressed_${n}`,
        scopeId: this.scopeTag,
      });
    }
  }
}

function toAuditScalarString(val) {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return '';
}

function firstAuditScalar(...candidates) {
  for (const cand of candidates) {
    const s = toAuditScalarString(cand);
    if (s) return s;
  }
  return '';
}

export class SlidingWindowRateLimiter {
  constructor({ windowMs = 60_000, maxEntries = 2048 } = {}) {
    this.windowMs = Math.max(1000, Number(windowMs) || 60_000);
    this.maxEntries = Math.max(64, Number(maxEntries) || 2048);
    this.buckets = new Map();
  }

  peek(key, limit, nowMs = Date.now()) {
    const cutoff = nowMs - this.windowMs;
    let list = this.buckets.get(key);
    if (list) {
      list = list.filter((ts) => ts > cutoff);
      if (list.length > 0) {
        this.buckets.set(key, list);
      } else {
        this.buckets.delete(key);
      }
    } else {
      list = [];
    }
    if (list.length >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((list[0] + this.windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  record(key, nowMs = Date.now()) {
    const cutoff = nowMs - this.windowMs;
    let list = this.buckets.get(key);
    if (list) {
      this.buckets.delete(key);
      list = list.filter((ts) => ts > cutoff);
    } else {
      list = [];
    }
    list.push(nowMs);
    this.buckets.set(key, list);
    if (this.buckets.size > this.maxEntries) {
      // Reclaim expired buckets first before evicting active oldest entries
      for (const [k, tsList] of this.buckets) {
        if (!Array.isArray(tsList) || tsList.every((ts) => ts <= cutoff)) {
          this.buckets.delete(k);
        }
      }
      while (this.buckets.size > this.maxEntries) {
        const oldest = this.buckets.keys().next().value;
        if (oldest === undefined) break;
        this.buckets.delete(oldest);
      }
    }
  }

  check(key, limit, nowMs = Date.now()) {
    const res = this.peek(key, limit, nowMs);
    if (!res.allowed) {
      return res;
    }
    this.record(key, nowMs);
    return { allowed: true, retryAfterSec: 0 };
  }
}

function readJsonBodyWithLimit(req, maxBytes) {
  return new Promise((resolvePromise) => {
    // Support synthetic pre-parsed request objects in direct handler invocation tests
    if (req && typeof req.on !== 'function') {
      if (req.rawBody !== undefined) {
        const buf = Buffer.isBuffer(req.rawBody)
          ? req.rawBody
          : Buffer.from(String(req.rawBody || ''), 'utf8');
        if (buf.length > maxBytes) {
          resolvePromise({ ok: false, statusCode: 413, errorCode: 'payload_too_large', maxBytes, error: `Request body exceeds ${maxBytes} bytes.` });
          return;
        }
        const trimmed = buf.toString('utf8').trim();
        if (!trimmed) {
          resolvePromise({ ok: true, body: {} });
          return;
        }
        try {
          const parsed = JSON.parse(trimmed);
          if (!isPlainObject(parsed)) {
            resolvePromise({ ok: false, statusCode: 400, errorCode: 'invalid_json_object', error: 'Request body must be a JSON object.' });
            return;
          }
          resolvePromise({ ok: true, body: parsed });
        } catch {
          resolvePromise({ ok: false, statusCode: 400, errorCode: 'invalid_json', error: 'Invalid JSON request body.' });
        }
        return;
      }
      if (req.body !== undefined) {
        if (!isPlainObject(req.body)) {
          resolvePromise({ ok: false, statusCode: 400, errorCode: 'invalid_json_object', error: 'Request body must be a JSON object.' });
          return;
        }
        resolvePromise({ ok: true, body: req.body });
        return;
      }
      resolvePromise({ ok: true, body: {} });
      return;
    }

    const rawContentLen = req.headers?.['content-length'];
    if (rawContentLen !== undefined) {
      const parsedLen = Number(rawContentLen);
      if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
        resolvePromise({
          ok: false,
          statusCode: 413,
          errorCode: 'payload_too_large',
          maxBytes,
          error: `Request body exceeds ${maxBytes} bytes limit.`,
          abortStream: true,
        });
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      resolvePromise(result);
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        finish({
          ok: false,
          statusCode: 413,
          errorCode: 'payload_too_large',
          maxBytes,
          error: `Request body exceeds ${maxBytes} bytes limit.`,
          abortStream: true,
        });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      const rawStr = Buffer.concat(chunks).toString('utf8').trim();
      if (!rawStr) {
        finish({ ok: true, body: {} });
        return;
      }
      try {
        const parsed = JSON.parse(rawStr);
        if (!isPlainObject(parsed)) {
          finish({
            ok: false,
            statusCode: 400,
            errorCode: 'invalid_json_object',
            error: 'Request body must be a JSON object.',
          });
          return;
        }
        finish({ ok: true, body: parsed });
      } catch {
        finish({
          ok: false,
          statusCode: 400,
          errorCode: 'invalid_json',
          error: 'Invalid JSON request body.',
        });
      }
    };

    const onError = () => {
      finish({
        ok: false,
        statusCode: 400,
        errorCode: 'request_stream_error',
        error: 'Failed to read request stream.',
      });
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function createAptDispatchRegistry(pluginRoot, { forceSnapshotOnlyState, appliedUpdateRef }) {
  const pageHandlers = new Map();
  const apiHandlers = new Map(); // `${METHOD} ${path}` -> { handler, meta }
  const manifestByKey = new Map();

  const appAdapter = {
    page(path, handler) {
      pageHandlers.set(path, handler);
    },
    api(path, handler, method = 'POST') {
      const key = `${String(method).toUpperCase()} ${path}`;
      apiHandlers.set(key, handler);
    },
  };

  const factory = registerThreadsRoutes(appAdapter, {
    pluginRoot,
    ResponseCtor: DefaultSidecarResponse,
    disableLegacyGetWriteFallback: true,
    forceSnapshotOnlyState,
    appliedUpdateRef,
    onRouteRegistered(entry) {
      manifestByKey.set(`${entry.method} ${entry.path}`, entry);
    },
  });

  return {
    factory,
    pageHandlers,
    apiHandlers,
    manifestByKey,
  };
}

/**
 * Creates the lazy-loaded APT Remote HTTP Gateway mounting Zero-Fork APT Sidecar routes
 * at `/` and `/api/*` alongside the unified `/_r/api/v1/*` protocol.
 */
export function createRemoteGateway(options = {}) {
  const validated = validateRemoteGatewayConfig(options);
  const pluginRoot = String(options.pluginRoot || '').trim()
    ? resolve(String(options.pluginRoot).trim())
    : DEFAULT_PLUGIN_ROOT;
  const hostName = String(options.hostName || hostname() || 'APT Host').trim();
  const stateDir = String(options.stateDir || '').trim();
  const getDb = typeof options.getStateDb === 'function' ? options.getStateDb : () => openStoreDb();

  const authStore =
    options.authStore ||
    createRemoteAuthStore({
      authDbPath: options.authDbPath || '',
      stateDir,
      lastSeenThrottleMs: options.lastSeenThrottleMs,
    });
  const auditLogger =
    options.auditLogger ||
    createAuditLogger({
      auditLogPath: options.auditLogPath || '',
      stateDir,
      maxBytes: options.auditMaxBytes,
      maxFiles: options.auditMaxFiles,
    });

  let effectivePublicOrigin = validated.publicOrigin;
  let effectiveCookiePolicy = validated.cookiePolicy;
  let boundPort = validated.port;
  let allowedHosts = buildAllowedHostsSet(
    effectivePublicOrigin,
    boundPort,
    validated.allowRewrittenLocalHost,
  );

  const sharedAppliedUpdateRef = { value: null };
  const controlRegistry = createAptDispatchRegistry(pluginRoot, {
    forceSnapshotOnlyState: false,
    appliedUpdateRef: sharedAppliedUpdateRef,
  });
  const readonlyRegistry = createAptDispatchRegistry(pluginRoot, {
    forceSnapshotOnlyState: true,
    appliedUpdateRef: sharedAppliedUpdateRef,
  });

  const bootScriptSha256 = computeBootScriptSha256(pluginRoot);
  const rootCsp = bootScriptSha256
    ? `default-src 'self'; script-src 'self' 'sha256-${bootScriptSha256}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; object-src 'none'`
    : `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; object-src 'none'`;
  const remotePairCsp =
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`;
  const remoteShellCsp =
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`;

  const staticAssetCache = new Map(); // cacheKey -> { stamp, rawBuf, gzBuf, status, headers, contentType, isDynamicMock }
  const setStaticAssetCache = (cacheKey, entry) => {
    if (staticAssetCache.has(cacheKey)) {
      staticAssetCache.delete(cacheKey);
    }
    staticAssetCache.set(cacheKey, entry);
    while (staticAssetCache.size > STATIC_GZIP_CACHE_MAX) {
      staticAssetCache.delete(staticAssetCache.keys().next().value);
    }
  };
  const getStaticAssetCache = (cacheKey) => {
    if (!staticAssetCache.has(cacheKey)) return null;
    const entry = staticAssetCache.get(cacheKey);
    staticAssetCache.delete(cacheKey);
    staticAssetCache.set(cacheKey, entry);
    return entry;
  };
  const readDiskStatStamp = (filePath) => {
    try {
      const st = statSync(filePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  };

  const remotePublicAssets = new Map([
    ['/preload.js', { segments: ['sidecars', 'threads', 'remote', 'preload-shim.js'], contentType: 'application/javascript; charset=utf-8', csp: rootCsp }],
    ['/_r/pair', { segments: ['sidecars', 'threads', 'remote', 'pair.html'], contentType: 'text/html; charset=utf-8', csp: remotePairCsp }],
    ['/_r/pair.html', { segments: ['sidecars', 'threads', 'remote', 'pair.html'], contentType: 'text/html; charset=utf-8', csp: remotePairCsp }],
    ['/_r/pair.js', { segments: ['sidecars', 'threads', 'remote', 'pair.js'], contentType: 'application/javascript; charset=utf-8', csp: remotePairCsp }],
    ['/_r', { segments: ['sidecars', 'threads', 'remote', 'shell.html'], contentType: 'text/html; charset=utf-8', csp: remoteShellCsp }],
    ['/_r/', { segments: ['sidecars', 'threads', 'remote', 'shell.html'], contentType: 'text/html; charset=utf-8', csp: remoteShellCsp }],
    ['/_r/shell', { segments: ['sidecars', 'threads', 'remote', 'shell.html'], contentType: 'text/html; charset=utf-8', csp: remoteShellCsp }],
    ['/_r/shell.html', { segments: ['sidecars', 'threads', 'remote', 'shell.html'], contentType: 'text/html; charset=utf-8', csp: remoteShellCsp }],
    ['/_r/shell.js', { segments: ['sidecars', 'threads', 'remote', 'shell.js'], contentType: 'application/javascript; charset=utf-8', csp: remoteShellCsp }],
    ['/_r/shell.css', { segments: ['sidecars', 'threads', 'remote', 'shell.css'], contentType: 'text/css; charset=utf-8', csp: remoteShellCsp }],
  ]);

  const UNAUTH_ROOT_HTML = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>APT 远程访问认证</title><link rel="stylesheet" href="/_r/shell.css">',
    '</head><body class="pt-remote-body pt-pair-page"><main class="pt-pair-wrap">',
    '<section class="pt-unauth-card"><h2>需要远程设备配对</h2>',
    '<p>此页面需要已授权会话才可访问 APT 面板。请先完成一次配对。</p>',
    '<div class="pt-pair-actions"><a href="/_r/pair" class="pt-btn pt-btn-solid">前往配对认证 /_r/pair</a>',
    '<a href="/_r/shell" class="pt-btn pt-btn-ghost">进入工作台 /_r/shell</a></div>',
    '</section></main></body></html>',
  ].join('');

  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const preAuthAuditRateLimitMax = Math.max(1, Number(options.preAuthAuditRateLimitMax) || 20);
  const globalPreAuthAuditMax = Math.max(
    1,
    Number(options.globalPreAuthAuditMax) || DEFAULT_GLOBAL_PREAUTH_AUDIT_MAX,
  );
  const globalUnauthAuditMax = Math.max(
    1,
    Number(options.globalUnauthAuditMax) || DEFAULT_GLOBAL_UNAUTH_AUDIT_MAX,
  );
  const unauthRateLimitMax = Math.max(1, Number(options.unauthRateLimitMax) || 60);
  const redeemRateLimitMax = Math.max(1, Number(options.redeemRateLimitMax) || 10);
  const apiRateLimitMax = Math.max(1, Number(options.apiRateLimitMax) || 300);
  const rateLimitWindowMs = Math.max(1000, Number(options.rateLimitWindowMs) || 60_000);
  const preAuthAuditLimiter = new SlidingWindowRateLimiter({ windowMs: rateLimitWindowMs });
  const unauthLimiter = new SlidingWindowRateLimiter({ windowMs: rateLimitWindowMs });
  const redeemLimiter = new SlidingWindowRateLimiter({ windowMs: rateLimitWindowMs });
  const apiLimiter = new SlidingWindowRateLimiter({ windowMs: rateLimitWindowMs });
  const diagRlCfg = options.diagnosticsRateLimits && typeof options.diagnosticsRateLimits === 'object'
    ? options.diagnosticsRateLimits
    : {};
  const diagMinuteWindowMs = Math.max(
    1000,
    Number(options.diagnosticsMinuteWindowMs ?? diagRlCfg.minuteWindowMs) || DIAGNOSTICS_RATE_LIMITS.minuteWindowMs,
  );
  const diagHourWindowMs = Math.max(
    1000,
    Number(options.diagnosticsHourWindowMs ?? diagRlCfg.hourWindowMs) || DIAGNOSTICS_RATE_LIMITS.hourWindowMs,
  );
  const diagControlPerMin = Math.max(
    1,
    Number(options.diagnosticsControlPerMin ?? diagRlCfg.controlPerMin) || DIAGNOSTICS_RATE_LIMITS.control.perMin,
  );
  const diagControlPerHour = Math.max(
    1,
    Number(options.diagnosticsControlPerHour ?? diagRlCfg.controlPerHour) || DIAGNOSTICS_RATE_LIMITS.control.perHour,
  );
  const diagReadonlyPerMin = Math.max(
    1,
    Number(options.diagnosticsReadonlyPerMin ?? diagRlCfg.readonlyPerMin) || DIAGNOSTICS_RATE_LIMITS.readonly.perMin,
  );
  const diagReadonlyPerHour = Math.max(
    1,
    Number(options.diagnosticsReadonlyPerHour ?? diagRlCfg.readonlyPerHour) || DIAGNOSTICS_RATE_LIMITS.readonly.perHour,
  );
  const diagGlobalPerMin = Math.max(
    1,
    Number(options.diagnosticsGlobalPerMin ?? diagRlCfg.globalPerMin) || DIAGNOSTICS_RATE_LIMITS.global.perMin,
  );
  const diagGlobalPerHour = Math.max(
    1,
    Number(options.diagnosticsGlobalPerHour ?? diagRlCfg.globalPerHour) || DIAGNOSTICS_RATE_LIMITS.global.perHour,
  );
  const diagDeviceMinLimiter = new SlidingWindowRateLimiter({ windowMs: diagMinuteWindowMs });
  const diagDeviceHourLimiter = new SlidingWindowRateLimiter({ windowMs: diagHourWindowMs });
  const diagGlobalMinLimiter = new SlidingWindowRateLimiter({ windowMs: diagMinuteWindowMs });
  const diagGlobalHourLimiter = new SlidingWindowRateLimiter({ windowMs: diagHourWindowMs });
  const globalPreAuthAuditBudget = new GlobalAuditBudget({
    maxPerWindow: globalPreAuthAuditMax,
    windowMs: rateLimitWindowMs,
    scopeTag: 'preauth',
  });
  const globalUnauthAuditBudget = new GlobalAuditBudget({
    maxPerWindow: globalUnauthAuditMax,
    windowMs: rateLimitWindowMs,
    scopeTag: 'unauth',
  });

  const headersTimeoutMs = Math.max(1000, Number(options.headersTimeoutMs) || DEFAULT_HEADERS_TIMEOUT_MS);
  const requestTimeoutMs = Math.max(1000, Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
  const keepAliveTimeoutMs = Math.max(1000, Number(options.keepAliveTimeoutMs) || DEFAULT_KEEP_ALIVE_TIMEOUT_MS);
  const maxConnections = Math.max(1, Number(options.maxConnections) || DEFAULT_MAX_CONNECTIONS);

  const apiV1 = createRemoteApiV1Handler({
    authStore,
    cookiePolicy: {
      get cookieName() {
        return effectiveCookiePolicy.cookieName;
      },
      get secure() {
        return effectiveCookiePolicy.secure;
      },
      get sameSite() {
        return effectiveCookiePolicy.sameSite;
      },
      get httpOnly() {
        return effectiveCookiePolicy.httpOnly;
      },
      get path() {
        return effectiveCookiePolicy.path;
      },
      get origin() {
        return effectiveCookiePolicy.origin;
      },
    },
    hostName,
    apiRevision: SERVER_API_REVISION,
    capabilities: SERVER_CAPABILITIES,
    getStateDb: getDb,
    ...(stateDir ? { stateDir } : {}),
    ...(typeof options.nowFn === 'function' ? { nowFn: options.nowFn } : {}),
    ...(options.diagnosticsOptions ? { diagnosticsOptions: options.diagnosticsOptions } : {}),
    ...(options.apiV1Deps || {}),
  });

  const activeSockets = new Set();
  let server = null;
  let running = false;

  function applySecurityHeaders(headersOut, pathname) {
    const cleanPath = String(pathname || '');
    const isRemoteRoute = cleanPath === '/_r' || cleanPath.startsWith('/_r/');
    const isPairRoute =
      cleanPath === '/_r/pair' ||
      cleanPath === '/_r/pair.html' ||
      cleanPath === '/_r/pair.js' ||
      cleanPath.startsWith('/_r/pair/');
    headersOut['X-Content-Type-Options'] = 'nosniff';
    headersOut['Referrer-Policy'] = 'no-referrer';
    headersOut['X-Frame-Options'] = isRemoteRoute ? 'DENY' : 'SAMEORIGIN';
    headersOut['Content-Security-Policy'] = isPairRoute
      ? remotePairCsp
      : isRemoteRoute
        ? remoteShellCsp
        : rootCsp;
    if (!headersOut['Cache-Control']) {
      headersOut['Cache-Control'] = 'no-store';
    }
    return headersOut;
  }

  async function sendJson(res, pathname, statusCode, payload, extraHeaders = {}, { closeConn = false, deferEnd = false, req = null } = {}) {
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const headersOut = applySecurityHeaders(
      {
        'Content-Type': 'application/json; charset=utf-8',
        ...extraHeaders,
      },
      pathname,
    );
    const { outBuf } = await prepareMaybeGzippedResponse(req, pathname, statusCode, bodyBuf, headersOut);
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    if (closeConn) {
      headersOut.Connection = 'close';
    }
    res.writeHead(statusCode, headersOut);
    const isHead = String(req?.method || '').toUpperCase() === 'HEAD';
    const isNoBody = statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200);
    if (deferEnd && typeof res.write === 'function') {
      if (!isHead && !isNoBody) res.write(outBuf);
    } else {
      res.end(isHead || isNoBody ? '' : outBuf);
    }
  }

  function writeAudit(ctx) {
    try {
      auditLogger.log({
        ts: new Date().toISOString(),
        requestId: ctx.requestId,
        deviceId: ctx.auth?.device?.id || '',
        role: ctx.auth?.device?.role || '',
        authMode: ctx.auth?.authMode || 'none',
        method: ctx.method,
        path: ctx.pathname,
        action: ctx.action || '',
        scopeId: ctx.scopeKey || '',
        targetId: ctx.targetId || '',
        status: ctx.status,
        durationMs: Math.max(0, Date.now() - ctx.startedAt),
        clientIp: ctx.clientIp,
        reason: ctx.reason || '',
      });
    } catch {
      // Audit failures must not crash gateway loop
    }
  }

  async function handleRequest(req, res) {
    const startedAt = Date.now();
    const requestId = randomUUID();
    const method = String(req?.method || 'GET').toUpperCase();
    const rawUrl = String(req?.url || '/');
    const clientIdent = resolveClientIdentity(req, validated.trustedProxy);

    const auditCtx = {
      requestId,
      method,
      pathname: '/',
      auth: null,
      action: '',
      scopeKey: '',
      targetId: '',
      status: 500,
      startedAt,
      clientIp: clientIdent.clientIp,
      reason: '',
    };

    const emitSuppressedSummary = (summary) => {
      if (!summary) return;
      writeAudit({
        requestId: randomUUID(),
        method: 'SYSTEM',
        pathname: '/_r/audit',
        auth: null,
        action: summary.action,
        scopeKey: summary.scopeId || '',
        targetId: '',
        status: 0,
        startedAt: nowFn(),
        clientIp: '',
        reason: summary.reason,
      });
    };

    const respondJson = async (statusCode, payload, extraHeaders = {}, { reason = '', action = '', closeConn = false } = {}) => {
      auditCtx.status = statusCode;
      if (reason) auditCtx.reason = reason;
      if (action) auditCtx.action = action;
      const effectiveCloseConn =
        Boolean(closeConn) ||
        (statusCode >= 400 && isWriteMethod && Boolean(req) && !req.complete);
      const shouldLinger =
        effectiveCloseConn &&
        Boolean(req) &&
        !req.complete &&
        typeof req.resume === 'function' &&
        typeof res?.write === 'function';
      await sendJson(res, auditCtx.pathname, statusCode, payload, extraHeaders, {
        closeConn: effectiveCloseConn,
        deferEnd: shouldLinger,
        req,
      });
      const isAuthenticatedWriteAudit =
        Boolean(auditCtx.auth?.authenticated) || auditCtx.auth?.authMode === 'pairing';
      if (isAuthenticatedWriteAudit) {
        writeAudit(auditCtx);
      } else {
        const budgetRes = globalUnauthAuditBudget.consume(nowFn());
        if (budgetRes.flushedSummary) {
          emitSuppressedSummary(budgetRes.flushedSummary);
        }
        if (budgetRes.allowed) {
          writeAudit(auditCtx);
        }
      }
      if (shouldLinger) {
        // Send headers + payload immediately above, then briefly drain req before res.end()
        // so Node's http.Server does not prematurely RST unread TCP buffers while client reads 413.
        let finished = false;
        let drainedBytes = 0;
        const maxDrainBytes = ATTACHMENT_MAX_BODY_BYTES + 8 * 1024 * 1024;
        let destroyTimer = null;
        const finishLingering = (forceDestroy) => {
          if (finished) return;
          finished = true;
          if (destroyTimer) clearTimeout(destroyTimer);
          req.removeListener?.('data', onLingeringData);
          req.removeListener?.('end', onLingeringEnd);
          req.removeListener?.('error', onLingeringEnd);
          res?.removeListener?.('close', onResClose);
          try {
            res.end();
          } catch {
            // Ignore end errors
          }
          if (forceDestroy) {
            try {
              req.destroy?.();
            } catch {
              // Ignore destroy errors
            }
          }
        };
        const onLingeringData = (chunk) => {
          drainedBytes += chunk?.length || 0;
          if (drainedBytes > maxDrainBytes) {
            finishLingering(true);
          }
        };
        const onLingeringEnd = () => finishLingering(false);
        const onResClose = () => finishLingering(false);
        destroyTimer = setTimeout(() => finishLingering(true), 150);
        destroyTimer.unref?.();
        req.on?.('data', onLingeringData);
        req.once?.('end', onLingeringEnd);
        req.once?.('error', onLingeringEnd);
        res?.once?.('close', onResClose);
        try {
          req.resume();
        } catch {
          finishLingering(true);
        }
      }
    };

    const respondPreAuthReject = async (statusCode, payload, { reason = '' } = {}) => {
      auditCtx.status = statusCode;
      if (reason) auditCtx.reason = reason;
      const nowMs = nowFn();
      const auditRl = preAuthAuditLimiter.check(
        clientIdent.rateLimitKey,
        preAuthAuditRateLimitMax,
        nowMs,
      );
      const globalBudgetRes = globalPreAuthAuditBudget.consume(nowMs, {
        forceSuppress: !auditRl.allowed,
      });
      await sendJson(res, auditCtx.pathname, statusCode, payload, {}, { req });
      if (globalBudgetRes.flushedSummary) {
        emitSuppressedSummary(globalBudgetRes.flushedSummary);
      }
      if (auditRl.allowed && globalBudgetRes.allowed) {
        writeAudit(auditCtx);
      }
    };

    // Parse URL safely & reject pre-normalization traversal / encoded dots / backslashes / null bytes
    let parsedUrl;
    try {
      const rawTargetPath = String(rawUrl.split(/[?#]/)[0] || '');
      if (
        /[\x00-\x1f\x7f]|\\/.test(rawUrl) ||
        /%2e|%5c/i.test(rawTargetPath) ||
        /(^|[\\/])\.\.([\\/]|$)/.test(rawTargetPath)
      ) {
        throw new Error('Malformed or traversal URL rejected before normalization');
      }
      parsedUrl = new URL(rawUrl, 'http://localhost');
      const decodedPath = decodeURIComponent(parsedUrl.pathname);
      if (
        decodedPath.includes('..') ||
        /[\x00-\x1f\x7f]|\\/.test(decodedPath)
      ) {
        throw new Error('Path traversal rejected');
      }
    } catch {
      auditCtx.pathname = String(rawUrl.split(/[?#]/)[0] || '/').slice(0, 128);
      return respondPreAuthReject(400, {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_url',
        error: 'Malformed request URL.',
      }, { reason: 'invalid_url' });
    }
    const pathname = parsedUrl.pathname || '/';
    auditCtx.pathname = pathname;

    // 1. Host header static whitelist (DNS Rebinding defense; ignores X-Forwarded-Host)
    const rawHostHeader = req?.headers?.host;
    if (Array.isArray(rawHostHeader) || typeof rawHostHeader !== 'string' || !rawHostHeader.trim()) {
      return respondPreAuthReject(403, {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_host',
        error: 'Missing or invalid Host header.',
      }, { reason: 'forbidden_host' });
    }
    const cleanHostHeader = rawHostHeader.trim().toLowerCase();
    if (/[\s/@]/.test(cleanHostHeader) || !allowedHosts.has(cleanHostHeader)) {
      return respondPreAuthReject(403, {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_host',
        error: `Host "${cleanHostHeader}" is not allowed.`,
      }, { reason: 'forbidden_host' });
    }

    const isWriteMethod = WRITE_METHODS.has(method);
    const rawOriginHeader = req?.headers?.origin;
    const queryObj = Object.fromEntries(parsedUrl.searchParams.entries());

    // 2. Write-request Origin & query-override checks (header-only; before auth DB or body read)
    if (isWriteMethod && rawOriginHeader !== undefined) {
      if (Array.isArray(rawOriginHeader) || rawOriginHeader !== effectivePublicOrigin) {
        return respondPreAuthReject(403, {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_origin',
          error: 'Origin header does not match static publicOrigin.',
        }, { reason: 'forbidden_origin' });
      }
    }
    if (
      isWriteMethod &&
      pathname !== '/_r/api/v1/files/stream' &&
      pathname !== '/_r/api/v1/files/list' &&
      [...parsedUrl.searchParams.keys()].length > 0
    ) {
      return respondPreAuthReject(400, {
        ok: false,
        statusCode: 400,
        errorCode: 'query_override_forbidden',
        error: 'URL query parameters are prohibited on write requests.',
      }, { reason: 'query_override_forbidden' });
    }

    const readJsonBodyWithGuard = async (maxBytes) => {
      const rawContentType = Array.isArray(req.headers['content-type'])
        ? req.headers['content-type'][0]
        : String(req.headers['content-type'] || '');
      const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
      if (mediaType !== 'application/json') {
        await respondJson(415, {
          ok: false,
          statusCode: 415,
          code: 'unsupported_media_type',
          errorCode: 'unsupported_media_type',
          error: 'Content-Type must be application/json.',
        }, {}, { reason: 'unsupported_media_type' });
        return null;
      }
      const bodyRes = await readJsonBodyWithLimit(req, maxBytes);
      if (!bodyRes.ok) {
        await respondJson(
          bodyRes.statusCode,
          {
            ok: false,
            statusCode: bodyRes.statusCode,
            code: bodyRes.errorCode,
            errorCode: bodyRes.errorCode,
            error: bodyRes.error,
            ...(bodyRes.maxBytes !== undefined ? { maxBytes: bodyRes.maxBytes } : {}),
          },
          {},
          { reason: bodyRes.errorCode, closeConn: Boolean(bodyRes.abortStream) },
        );
        return null;
      }
      return bodyRes.body;
    };

    // 3. Only unauthenticated write route: POST /_r/api/v1/auth/redeem (tight 16KB body limit + pre-audit/body rate limit)
    if (pathname === '/_r/api/v1/auth/redeem' && method === 'POST') {
      const nowMs = nowFn();
      const unauthRl = unauthLimiter.check(clientIdent.rateLimitKey, unauthRateLimitMax, nowMs);
      if (!unauthRl.allowed) {
        // Block floods BEFORE auth DB lookup, body buffering, or audit disk writes
        const sup = globalUnauthAuditBudget.recordSuppressed(nowMs);
        if (sup.flushedSummary) emitSuppressedSummary(sup.flushedSummary);
        await sendJson(
          res,
          pathname,
          429,
          { ok: false, statusCode: 429, errorCode: 'rate_limited', error: 'Too many unauthenticated requests.' },
          { 'Retry-After': String(unauthRl.retryAfterSec) },
          { req },
        );
        return;
      }
      const clientHint = String(req.headers['x-apt-remote-client'] || '').trim().toLowerCase();
      if (clientHint !== 'web' && clientHint !== 'ios') {
        return respondJson(403, {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_client_header',
          error: 'X-APT-Remote-Client header must be "web" or "ios".',
        }, {}, { reason: 'forbidden_client_header', action: 'auth_redeem' });
      }
      const rl = redeemLimiter.check(clientIdent.rateLimitKey, redeemRateLimitMax, nowMs);
      if (!rl.allowed) {
        return respondJson(
          429,
          { ok: false, statusCode: 429, errorCode: 'rate_limited', error: 'Too many pairing attempts.' },
          { 'Retry-After': String(rl.retryAfterSec) },
          { reason: 'rate_limited', action: 'auth_redeem' },
        );
      }
      const redeemBody = await readJsonBodyWithGuard(REDEEM_MAX_BODY_BYTES);
      if (redeemBody === null) return;
      const v1Res = await apiV1.handleRequest({
        method,
        pathname,
        query: queryObj,
        body: redeemBody,
        auth: null,
        headers: req.headers,
        clientIp: clientIdent.clientIp,
      });
      if (v1Res.body?.device?.id) {
        auditCtx.auth = { authMode: 'pairing', device: v1Res.body.device };
        auditCtx.targetId = v1Res.body.device.id;
      }
      return respondJson(v1Res.statusCode, v1Res.body, v1Res.headers || {}, {
        action: 'auth_redeem',
        reason: v1Res.statusCode >= 400 ? v1Res.body?.errorCode || '' : 'ok',
      });
    }

    // 4. Dual-track authentication + anonymous/failed-auth flood guard (NEVER pre-blocks valid tokens)
    const hasCredHeaders = hasAuthCredentialsInHeaders(req, effectiveCookiePolicy);
    let auth;
    if (!hasCredHeaders) {
      const nowMs = nowFn();
      const unauthRl = unauthLimiter.check(clientIdent.rateLimitKey, unauthRateLimitMax, nowMs);
      if (!unauthRl.allowed) {
        const sup = globalUnauthAuditBudget.recordSuppressed(nowMs);
        if (sup.flushedSummary) emitSuppressedSummary(sup.flushedSummary);
        await sendJson(
          res,
          pathname,
          429,
          { ok: false, statusCode: 429, errorCode: 'rate_limited', error: 'Too many unauthenticated requests.' },
          { 'Retry-After': String(unauthRl.retryAfterSec) },
          { req },
        );
        return;
      }
      auth = { authenticated: false, authMode: 'none', reason: 'missing_credentials' };
    } else {
      auth = authenticateRequest(req, {
        authStore,
        cookiePolicy: effectiveCookiePolicy,
        clientIp: clientIdent.clientIp,
      });
      if (!auth.authenticated) {
        const nowMs = nowFn();
        const failRl = unauthLimiter.check(clientIdent.rateLimitKey, unauthRateLimitMax, nowMs);
        if (!failRl.allowed) {
          const sup = globalUnauthAuditBudget.recordSuppressed(nowMs);
          if (sup.flushedSummary) emitSuppressedSummary(sup.flushedSummary);
          await sendJson(
            res,
            pathname,
            429,
            { ok: false, statusCode: 429, errorCode: 'rate_limited', error: 'Too many authentication failures.' },
            { 'Retry-After': String(failRl.retryAfterSec) },
            { req },
          );
          return;
        }
      }
    }
    auditCtx.auth = auth;

    if (remotePublicAssets.has(pathname)) {
      if (method !== 'GET' && method !== 'HEAD') {
        return respondJson(405, { ok: false, statusCode: 405, errorCode: 'method_not_allowed', error: 'Method not allowed.' });
      }
      const asset = remotePublicAssets.get(pathname);
      const assetPath = join(pluginRoot, ...asset.segments);
      const stamp = readDiskStatStamp(assetPath);
      if (!stamp) {
        return respondJson(404, { ok: false, statusCode: 404, errorCode: 'asset_not_found', error: 'Remote asset not found.' });
      }
      const cacheKey = `pub:${pathname}`;
      let cached = getStaticAssetCache(cacheKey);
      let assetBuf = cached && cached.stamp === stamp ? cached.rawBuf : null;
      if (!assetBuf) {
        try {
          assetBuf = readFileSync(assetPath);
        } catch {
          return respondJson(404, { ok: false, statusCode: 404, errorCode: 'asset_not_found', error: 'Remote asset not found.' });
        }
        cached = { stamp, rawBuf: assetBuf, gzBuf: null };
        if (assetBuf.length <= STATIC_GZIP_CACHE_MAX_ASSET_BYTES) {
          setStaticAssetCache(cacheKey, cached);
        }
      }
      const headersOut = {
        'Content-Type': asset.contentType,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': asset.csp,
        'X-Frame-Options': pathname === '/preload.js' ? 'SAMEORIGIN' : 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      };
      const { outBuf, gzBuf } = await prepareMaybeGzippedResponse(req, pathname, 200, assetBuf, headersOut, {
        precomputedGz: cached?.stamp === stamp ? cached.gzBuf : null,
      });
      if (gzBuf && cached && cached.stamp === stamp && !cached.gzBuf) {
        cached.gzBuf = gzBuf;
      }
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, headersOut);
      res.end(method === 'HEAD' ? '' : outBuf);
      return;
    }

    if (pathname === '/_r/api/v1/health' && method === 'GET') {
      const v1Res = await apiV1.handleRequest({
        method,
        pathname,
        query: queryObj,
        body: {},
        auth,
        headers: req.headers,
        clientIp: clientIdent.clientIp,
      });
      return respondJson(v1Res.statusCode, v1Res.body, v1Res.headers || {}, {
        action: 'health',
        reason: auth.authenticated ? 'authenticated' : 'anonymous_probe',
      });
    }

    if (!auth.authenticated) {
      if (
        (method === 'GET' || method === 'HEAD') &&
        pathname === '/' &&
        /\btext\/html\b/i.test(String(req.headers.accept || ''))
      ) {
        res.writeHead(401, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': remoteShellCsp,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(method === 'HEAD' ? '' : UNAUTH_ROOT_HTML);
        return;
      }
      return respondJson(401, {
        ok: false,
        statusCode: 401,
        errorCode: auth.reason || 'unauthorized',
        error: 'Authentication required.',
      }, {}, { reason: auth.reason || 'unauthorized' });
    }

    // 5. Rate limit authenticated device requests
    const apiRl = apiLimiter.check(`${auth.device.id}:${clientIdent.rateLimitKey}`, apiRateLimitMax, nowFn());
    if (!apiRl.allowed) {
      return respondJson(
        429,
        { ok: false, statusCode: 429, errorCode: 'rate_limited', error: 'Rate limit exceeded.' },
        { 'Retry-After': String(apiRl.retryAfterSec) },
        { reason: 'rate_limited' },
      );
    }

    // 6. Cookie-mode strict Origin + CSRF enforcement BEFORE body buffering
    if (isWriteMethod && auth.authMode === 'cookie') {
      if (rawOriginHeader !== effectivePublicOrigin) {
        return respondJson(403, {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_origin',
          error: 'Cookie-authenticated writes require Origin matching publicOrigin.',
        }, {}, { reason: 'forbidden_origin' });
      }
      const rawCsrf = req.headers['x-apt-remote-csrf'];
      const csrfVal = Array.isArray(rawCsrf) ? '' : String(rawCsrf || '');
      if (!authStore.verifyCsrfToken(auth.csrfToken, csrfVal)) {
        return respondJson(403, {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_csrf',
          error: 'Invalid or missing X-APT-Remote-CSRF token.',
        }, {}, { reason: 'forbidden_csrf' });
      }
    }

    // 7. Remote hard-block list & role authorization checks BEFORE buffering any request body
    if (isRemoteBlockedRoutePath(pathname)) {
      return respondJson(403, {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_remote_route',
        error: `Endpoint "${pathname}" is disabled for remote access.`,
      }, {}, { reason: 'forbidden_remote_route' });
    }

    const isReadonly = auth.device.role === 'readonly';

    if (pathname.startsWith('/_r/api/v1/')) {
      if (isWriteMethod && pathname === '/_r/api/v1/files/stream') {
        return respondJson(
          405,
          {
            ok: false,
            statusCode: 405,
            code: 'method_not_allowed',
            errorCode: 'method_not_allowed',
            error: 'Method not allowed on /_r/api/v1/files/stream.',
          },
          { Allow: 'GET, HEAD' },
          { reason: 'method_not_allowed' },
        );
      }
      if (isWriteMethod && pathname === '/_r/api/v1/files/list') {
        return respondJson(
          405,
          {
            ok: false,
            statusCode: 405,
            code: 'method_not_allowed',
            errorCode: 'method_not_allowed',
            error: 'Method not allowed on /_r/api/v1/files/list.',
          },
          { Allow: 'GET' },
          { reason: 'method_not_allowed' },
        );
      }
      if (pathname === '/_r/api/v1/diagnostics/client-logs' && method !== 'POST') {
        return respondJson(
          405,
          {
            ok: false,
            statusCode: 405,
            code: 'method_not_allowed',
            errorCode: 'method_not_allowed',
            error: 'Method not allowed on /_r/api/v1/diagnostics/client-logs.',
          },
          { Allow: 'POST' },
          { reason: 'method_not_allowed', action: 'diagnostics/client-logs' },
        );
      }

      if (isReadonly) {
        const isAllowedReadonlyV1 =
          (method === 'GET' && READONLY_ALLOWED_V1_GET_PATHS.has(pathname)) ||
          (method === 'HEAD' && pathname === '/_r/api/v1/files/stream') ||
          (method === 'POST' && pathname === '/_r/api/v1/auth/revoke') ||
          (method === 'POST' && pathname === '/_r/api/v1/diagnostics/client-logs');
        if (!isAllowedReadonlyV1) {
          return respondJson(403, {
            ok: false,
            statusCode: 403,
            errorCode: 'forbidden_readonly',
            error: 'Read-only device is not permitted to invoke this endpoint.',
          }, {}, { reason: 'forbidden_readonly' });
        }
      }

      if (pathname === '/_r/api/v1/diagnostics/client-logs' && method === 'POST') {
        const diagNowMs = nowFn();
        const devKey = String(auth.device.id || '');
        const devPerMin = isReadonly ? diagReadonlyPerMin : diagControlPerMin;
        const devPerHour = isReadonly ? diagReadonlyPerHour : diagControlPerHour;
        // Peek all 4 windows read-only first so rejection on hour/global never burns minute quota
        const checks = [
          diagDeviceMinLimiter.peek(devKey, devPerMin, diagNowMs),
          diagDeviceHourLimiter.peek(devKey, devPerHour, diagNowMs),
          diagGlobalMinLimiter.peek('global', diagGlobalPerMin, diagNowMs),
          diagGlobalHourLimiter.peek('global', diagGlobalPerHour, diagNowMs),
        ];
        const rejected = checks.filter((c) => !c.allowed);
        if (rejected.length > 0) {
          const retryAfterSec = Math.max(...rejected.map((c) => c.retryAfterSec));
          return respondJson(
            429,
            {
              ok: false,
              statusCode: 429,
              code: 'diagnostics_rate_limited',
              errorCode: 'diagnostics_rate_limited',
              error: 'Client diagnostics upload rate limit exceeded.',
              retryAfterSec,
            },
            { 'Retry-After': String(retryAfterSec) },
            { reason: 'diagnostics_rate_limited', action: 'diagnostics/client-logs' },
          );
        }
        diagDeviceMinLimiter.record(devKey, diagNowMs);
        diagDeviceHourLimiter.record(devKey, diagNowMs);
        diagGlobalMinLimiter.record('global', diagNowMs);
        diagGlobalHourLimiter.record('global', diagNowMs);
      }

      let v1Body = {};
      if (isWriteMethod) {
        const v1MaxBytes =
          pathname === '/_r/api/v1/diagnostics/client-logs'
            ? DIAGNOSTICS_MAX_BODY_BYTES
            : (pathname === '/_r/api/v1/coordinator/send' || pathname === '/_r/api/v1/thread/send') &&
                auth.device.role === 'control'
              ? ATTACHMENT_MAX_BODY_BYTES
              : DEFAULT_MAX_JSON_BODY_BYTES;
        const parsedV1Body = await readJsonBodyWithGuard(v1MaxBytes);
        if (parsedV1Body === null) return;
        v1Body = parsedV1Body;
      }

      const v1Res = await apiV1.handleRequest({
        method,
        pathname,
        query: queryObj,
        body: v1Body,
        auth,
        headers: req.headers,
        clientIp: clientIdent.clientIp,
        requestId,
      });
      if (v1Res?.streamSpec) {
        auditCtx.scopeKey = String(v1Res.streamSpec.scopeKey || '');
        auditCtx.targetId = String(v1Res.streamSpec.auditTarget || '');
        auditCtx.action = 'files/stream';
        sendPreparedFileStreamResponse(req, res, v1Res, {
          onFinish: (finalStatus, finishReason = 'ok') => {
            auditCtx.status = finalStatus;
            auditCtx.reason =
              finishReason && finishReason !== 'ok'
                ? finishReason
                : finalStatus >= 400
                  ? `http_${finalStatus}`
                  : 'ok';
            writeAudit(auditCtx);
          },
        });
        return;
      }
      auditCtx.scopeKey = firstAuditScalar(
        v1Res.body?.scopeKey,
        queryObj.workspaceKey,
        queryObj.scopeKey,
        queryObj.coordinatorId,
      );
      auditCtx.targetId =
        pathname === '/_r/api/v1/diagnostics/client-logs'
          ? toAuditScalarString(v1Res.body?.reportId)
          : firstAuditScalar(
              v1Res.body?.reportId,
              v1Res.body?.coordinatorId,
              v1Res.body?.threadId,
              v1Res.body?.deviceId,
              v1Body?.coordinatorId,
            );
      return respondJson(v1Res.statusCode, v1Res.body, v1Res.headers || {}, {
        action: pathname.replace('/_r/api/v1/', ''),
        reason:
          v1Res.statusCode >= 400
            ? firstAuditScalar(v1Res.body?.code, v1Res.body?.errorCode)
            : 'ok',
      });
    }

    // 8. Strict readonly isolation on APT root & /api/* routes (before body read)
    if (isReadonly) {
      if (method !== 'GET' || !READONLY_ALLOWED_APT_GET_PATHS.has(pathname)) {
        return respondJson(403, {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_readonly',
          error: `Read-only remote token is not permitted to access "${method} ${pathname}".`,
        }, {}, { reason: 'forbidden_readonly' });
      }
    }

    // 9. Static APT root pages (/, /theme.css, /app.js)
    const activeRegistry = isReadonly ? readonlyRegistry : controlRegistry;
    if (method === 'GET' && activeRegistry.pageHandlers.has(pathname)) {
      const pageHandler = activeRegistry.pageHandlers.get(pathname);
      const isStaticSidecarFile = pathname === '/app.js' || pathname === '/theme.css';
      const diskPath = isStaticSidecarFile ? join(pluginRoot, 'sidecars', 'threads', pathname.slice(1)) : '';
      const diskStamp = diskPath ? readDiskStatStamp(diskPath) : '';
      const pageCacheKey = isStaticSidecarFile ? `page:${pathname}` : '';
      let cachedPage = pageCacheKey ? getStaticAssetCache(pageCacheKey) : null;

      let status = 200;
      let baseHeaders = {};
      let contentType = 'text/plain; charset=utf-8';
      let bodyBuf = null;
      let precomputedGz = null;

      if (
        cachedPage &&
        !cachedPage.isDynamicMock &&
        diskStamp &&
        cachedPage.stamp === diskStamp
      ) {
        status = cachedPage.status;
        baseHeaders = cachedPage.headers;
        contentType = cachedPage.contentType;
        bodyBuf = cachedPage.rawBuf;
        precomputedGz = cachedPage.gzBuf;
      } else {
        const pageRes = await pageHandler();
        bodyBuf = Buffer.isBuffer(pageRes.body)
          ? pageRes.body
          : Buffer.from(String(pageRes.body ?? ''), 'utf8');
        status = Number(pageRes.status) || 200;
        baseHeaders = pageRes.headers || {};
        contentType = pageRes.contentType || baseHeaders['Content-Type'] || 'text/plain; charset=utf-8';

        if (isStaticSidecarFile && diskStamp && bodyBuf.length <= STATIC_GZIP_CACHE_MAX_ASSET_BYTES) {
          let matchesDisk = false;
          try {
            const diskBuf = readFileSync(diskPath);
            matchesDisk = bodyBuf.equals(diskBuf);
          } catch {
            matchesDisk = false;
          }
          cachedPage = {
            stamp: diskStamp,
            status,
            headers: { ...baseHeaders },
            contentType,
            rawBuf: bodyBuf,
            gzBuf: null,
            isDynamicMock: !matchesDisk,
          };
          setStaticAssetCache(pageCacheKey, cachedPage);
        } else {
          cachedPage = null;
        }
      }

      const headersOut = applySecurityHeaders(
        {
          ...baseHeaders,
          'Content-Type': contentType,
        },
        pathname,
      );
      const { outBuf, gzBuf } = await prepareMaybeGzippedResponse(req, pathname, status, bodyBuf, headersOut, {
        precomputedGz,
      });
      if (
        gzBuf &&
        cachedPage &&
        !cachedPage.isDynamicMock &&
        cachedPage.stamp === diskStamp &&
        !cachedPage.gzBuf
      ) {
        cachedPage.gzBuf = gzBuf;
      }
      if (res.destroyed || res.writableEnded) return;
      auditCtx.status = status;
      res.writeHead(auditCtx.status, headersOut);
      res.end(outBuf);
      writeAudit(auditCtx);
      return;
    }

    // 10. APT API / Sidecar method & route existence check BEFORE buffering body
    if (method !== 'GET' && method !== 'POST') {
      return respondJson(405, {
        ok: false,
        statusCode: 405,
        errorCode: 'method_not_allowed',
        error: `Method ${method} is not allowed.`,
      }, { Allow: 'GET, POST' }, { reason: 'method_not_allowed' });
    }

    const routeKey = `${method} ${pathname}`;
    const apiHandler = activeRegistry.apiHandlers.get(routeKey);
    if (!apiHandler) {
      const altMethod = method === 'GET' ? 'POST' : 'GET';
      if (activeRegistry.apiHandlers.has(`${altMethod} ${pathname}`)) {
        return respondJson(405, {
          ok: false,
          statusCode: 405,
          errorCode: 'method_not_allowed',
          error: `Method ${method} is not allowed on ${pathname}.`,
        }, { Allow: altMethod }, { reason: 'method_not_allowed' });
      }
      return respondJson(404, {
        ok: false,
        statusCode: 404,
        errorCode: 'not_found',
        error: `Route ${routeKey} not found.`,
      }, {}, { reason: 'not_found' });
    }

    // 11. Only read request body for authenticated, authorized, non-blocked write routes (12MB attachment ONLY for control)
    let body = {};
    if (isWriteMethod) {
      const maxBytes =
        pathname === '/api/thread_send' && auth.device.role === 'control'
          ? ATTACHMENT_MAX_BODY_BYTES
          : DEFAULT_MAX_JSON_BODY_BYTES;
      const parsedAptBody = await readJsonBodyWithGuard(maxBytes);
      if (parsedAptBody === null) return;
      body = parsedAptBody;
    }

    const routeMeta = activeRegistry.manifestByKey.get(routeKey);
    // Let registerThreadsRoutes(disableLegacyGetWriteFallback: true) intercept write-GETs with 405
    // before scope checks if it's a blocked legacy GET write fallback.
    if (
      routeMeta &&
      routeMeta.sideEffect === 'write' &&
      (routeMeta.method === 'GET' || routeMeta.legacyGetAlias)
    ) {
      const blockedRes = await apiHandler(queryObj);
      const bodyStr =
        blockedRes instanceof DefaultSidecarResponse
          ? String(blockedRes.body || '')
          : JSON.stringify(blockedRes || {});
      const status = blockedRes instanceof DefaultSidecarResponse ? Number(blockedRes.status) || 405 : 405;
      const headersOut = applySecurityHeaders(
        {
          ...(blockedRes instanceof DefaultSidecarResponse ? blockedRes.headers : {}),
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
          Allow: 'POST',
        },
        pathname,
      );
      auditCtx.status = status;
      auditCtx.reason = 'method_not_allowed';
      res.writeHead(status, headersOut);
      res.end(bodyStr);
      writeAudit(auditCtx);
      return;
    }

    // Strict settings_save field whitelist for POST /api/settings_save
    const inputData = method === 'POST' ? { ...body } : { ...queryObj };
    if (isReadonly && method === 'GET') {
      if (pathname === '/api/thread_messages') inputData.markRead = '0';
      if (
        pathname === '/api/thread_context_detail' ||
        pathname === '/api/workspace_files' ||
        pathname === '/api/models' ||
        pathname === '/api/commands'
      ) {
        inputData.refresh = '0';
      }
      if (pathname === '/api/task_dossier') inputData.createIfMissing = '0';
    }

    if (pathname === '/api/settings_save' && method === 'POST') {
      const settingsCheck = validateRemoteSettingsSavePayload(inputData);
      if (!settingsCheck.ok) {
        return respondJson(403, {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_remote_setting',
          error: settingsCheck.error,
        }, {}, { reason: 'forbidden_remote_setting', action: 'settings_save' });
      }
    }

    // Registered scope enforcement + canonical alias unification before passing to APT handlers
    const scopeCheck = verifyRegisteredScopeAccess(getDb(), pathname, inputData);
    if (!scopeCheck.ok) {
      return respondJson(scopeCheck.statusCode || 403, {
        ok: false,
        statusCode: scopeCheck.statusCode || 403,
        errorCode: scopeCheck.errorCode || 'forbidden_unregistered_scope',
        error: scopeCheck.error,
      }, {}, { reason: scopeCheck.errorCode || 'forbidden_unregistered_scope' });
    }
    if (scopeCheck.coordinator) {
      const canonicalPath = scopeCheck.verifiedPath || scopeCheck.coordinator.workspacePath || scopeCheck.coordinator.repoRoot || '';
      const ac = scopeCheck.aliasCheck;
      if (ac && (ac.hasWorkspaceAlias || ac.hasWorkspacePathAlias) && canonicalPath) {
        inputData.workspace = canonicalPath;
        inputData.workspacePath = canonicalPath;
      }
      if (ac && (ac.hasWorkspaceKeyAlias || ac.hasScopeKeyAlias)) {
        inputData.workspaceKey = scopeCheck.coordinator.key;
        inputData.scopeKey = scopeCheck.coordinator.key;
      }
    }
    if (
      scopeCheck.normalizedThreadIds !== null &&
      scopeCheck.normalizedThreadIds !== undefined &&
      Object.prototype.hasOwnProperty.call(inputData, 'threadIds')
    ) {
      inputData.threadIds = scopeCheck.normalizedThreadIds;
    }
    auditCtx.scopeKey = scopeCheck.scopeKey || '';
    auditCtx.targetId = scopeCheck.targetId || '';

    const handlerResult = await apiHandler(inputData);
    if (handlerResult instanceof DefaultSidecarResponse) {
      const payloadBuf = Buffer.isBuffer(handlerResult.body)
        ? handlerResult.body
        : Buffer.from(String(handlerResult.body ?? ''), 'utf8');
      const status = Number(handlerResult.status) || 200;
      const headersOut = applySecurityHeaders(
        {
          ...(handlerResult.headers || {}),
          'Content-Type':
            handlerResult.contentType ||
            handlerResult.headers?.['Content-Type'] ||
            'application/json; charset=utf-8',
        },
        pathname,
      );
      const { outBuf } = await prepareMaybeGzippedResponse(req, pathname, status, payloadBuf, headersOut);
      if (res.destroyed || res.writableEnded) return;
      auditCtx.status = status;
      res.writeHead(status, headersOut);
      res.end(outBuf);
      writeAudit(auditCtx);
      return;
    }

    return respondJson(200, handlerResult ?? {}, {}, {
      action: String(handlerResult?.action || pathname),
      reason: handlerResult?.ok === false ? String(handlerResult?.errorCode || 'handler_error') : 'ok',
    });
  }

  async function start() {
    if (running && server) {
      return getAddress();
    }
    server = http.createServer((req, res) => {
      handleRequest(req, res).catch(async () => {
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          try {
            await sendJson(res, '/', 500, {
              ok: false,
              statusCode: 500,
              code: 'internal_error',
              errorCode: 'internal_error',
              error: 'Internal remote gateway error.',
            });
          } catch {
            try {
              res.destroy?.();
            } catch {
              // Ignore socket destroy errors
            }
          }
        } else {
          try {
            res.end();
          } catch {
            // Ignore stream close errors
          }
        }
      });
    });

    server.headersTimeout = headersTimeoutMs;
    server.requestTimeout = requestTimeoutMs;
    server.keepAliveTimeout = keepAliveTimeoutMs;
    server.maxConnections = maxConnections;

    server.on('connection', (socket) => {
      activeSockets.add(socket);
      socket.on('close', () => {
        activeSockets.delete(socket);
      });
    });

    await new Promise((resolveStart, rejectStart) => {
      const onErr = (err) => {
        server?.removeListener('listening', onListening);
        rejectStart(err);
      };
      const onListening = () => {
        server?.removeListener('error', onErr);
        resolveStart();
      };
      server.once('error', onErr);
      server.once('listening', onListening);
      server.listen(validated.port, validated.host);
    });

    const addr = server.address();
    boundPort = typeof addr === 'object' && addr ? addr.port : validated.port;
    if (validated.publicOriginAutoFromPort && boundPort > 0) {
      const originHost =
        validated.host === 'localhost'
          ? 'localhost'
          : validated.host === '::1' || validated.host === '[::1]'
            ? '[::1]'
            : '127.0.0.1';
      effectivePublicOrigin = `http://${originHost}:${boundPort}`;
      effectiveCookiePolicy = resolveCookiePolicy({
        publicOrigin: effectivePublicOrigin,
        allowInsecureLoopbackHttp: validated.allowInsecureLoopbackHttp,
      });
    }
    allowedHosts = buildAllowedHostsSet(
      effectivePublicOrigin,
      boundPort,
      validated.allowRewrittenLocalHost,
    );
    running = true;
    return getAddress();
  }

  async function stop() {
    running = false;
    const srv = server;
    server = null;

    if (srv) {
      try {
        srv.closeAllConnections?.();
      } catch {
        // Ignore closeAllConnections error
      }
      for (const sock of [...activeSockets]) {
        try {
          sock.destroy();
        } catch {
          // Ignore socket destroy error
        }
      }
      activeSockets.clear();
      await new Promise((resolveClose) => {
        try {
          srv.close(() => resolveClose());
        } catch {
          resolveClose();
        }
      });
    }

    const flushSummaryOnStop = (summary) => {
      if (!summary) return;
      try {
        auditLogger.log({
          ts: new Date(nowFn()).toISOString(),
          requestId: randomUUID(),
          deviceId: '',
          role: '',
          authMode: 'none',
          method: 'SYSTEM',
          path: '/_r/audit',
          action: summary.action,
          scopeId: summary.scopeId || '',
          targetId: '',
          status: 0,
          durationMs: 0,
          clientIp: '',
          reason: summary.reason,
        });
      } catch {
        // Ignore audit flush failure on shutdown
      }
    };
    globalPreAuthAuditBudget.flushPendingSummary(flushSummaryOnStop);
    globalUnauthAuditBudget.flushPendingSummary(flushSummaryOnStop);

    try {
      authStore.close();
    } catch {
      // Ignore authStore close error
    }
    try {
      auditLogger.close();
    } catch {
      // Ignore auditLogger close error
    }
  }

  function isRunning() {
    return running;
  }

  function getAddress() {
    if (!server || !running) return null;
    const addr = server.address();
    if (!addr || typeof addr !== 'object') return null;
    return {
      host: addr.address,
      port: addr.port,
      family: addr.family,
      origin: effectivePublicOrigin,
    };
  }

  function getStatus() {
    return {
      running,
      host: validated.host,
      port: boundPort,
      publicOrigin: effectivePublicOrigin,
      trustedProxy: validated.trustedProxy,
      cookieName: effectiveCookiePolicy.cookieName,
      secureCookie: effectiveCookiePolicy.secure,
      apiRevision: SERVER_API_REVISION,
      bootScriptSha256,
      headersTimeoutMs,
      requestTimeoutMs,
      keepAliveTimeoutMs,
      maxConnections,
    };
  }

  return {
    start,
    stop,
    isRunning,
    getStatus,
    getAddress,
    authStore,
    auditLogger,
    handleRequest,
  };
}
