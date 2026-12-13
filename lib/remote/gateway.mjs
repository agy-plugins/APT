import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  queryThreadWorktreePathsByScope,
} from '../db.mjs';
import { resolveGitRepoRootPureFs } from '../engines/codex-external-sessions.mjs';
import {
  isSameScopeKey,
  normalizeKey,
  UI_PREFS_DEFAULTS,
  uriToPath,
} from '../store.mjs';
import { createRemoteApiV1Handler } from './api-v1.mjs';
import { createAuditLogger } from './audit.mjs';
import {
  authenticateRequest,
  createRemoteAuthStore,
  resolveCookiePolicy,
} from './auth.mjs';

export const DEFAULT_REMOTE_HOST = '127.0.0.1';
export const DEFAULT_REMOTE_PORT = 47821;
export const DEFAULT_MAX_JSON_BODY_BYTES = 256 * 1024;
export const ATTACHMENT_MAX_BODY_BYTES = 12 * 1024 * 1024;

const THIS_DIR = resolve(fileURLToPath(import.meta.url), '..');
const DEFAULT_PLUGIN_ROOT = resolve(THIS_DIR, '..', '..');

const VALID_TRUSTED_PROXIES = new Set(['none', 'tailscale', 'cloudflare']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export const REMOTE_BLOCKED_ROUTES = new Set([
  '/api/codex_install',
  '/api/codex_install_get',
  '/api/update_apply',
  '/api/update_apply_get',
  '/api/update_check',
  '/api/update_check_get',
  '/api/hot_reload',
  '/api/hot_reload_get',
  '/api/memory_migrate',
  '/api/memory_migrate_get',
]);

export const READONLY_ALLOWED_APT_GET_PATHS = new Set([
  '/',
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
  '/api/coordinator_candidates',
  '/api/settings',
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
  '/_r/api/v1/coordinator/messages',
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
  let s = String(rawIp || '').trim();
  if (s.startsWith('::ffff:')) {
    s = s.slice('::ffff:'.length);
  }
  return s;
}

function isLoopbackIp(rawIp) {
  const ip = normalizeRemoteIp(rawIp).toLowerCase();
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function computeBootScriptSha256(pluginRoot) {
  try {
    const htmlPath = join(pluginRoot, 'sidecars', 'threads', 'index.html');
    if (!existsSync(htmlPath)) return '';
    const html = readFileSync(htmlPath, 'utf8');
    const match = html.match(/<script\s+id=["']pt-client-boot["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match || !match[1]) return '';
    return createHash('sha256').update(match[1], 'utf8').digest('base64');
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

  return {
    host,
    port: rawPort,
    trustedProxy,
    publicOrigin: cookiePolicy.origin,
    publicOriginAutoFromPort: !String(cfg.publicOrigin || '').trim(),
    allowNonLoopbackBind,
    allowInsecureLoopbackHttp,
    allowRewrittenLocalHost,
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

function resolveClientIdentity(req, trustedProxy) {
  const socketIp = normalizeRemoteIp(req?.socket?.remoteAddress || '127.0.0.1') || '127.0.0.1';
  if (!isLoopbackIp(socketIp) || trustedProxy === 'none') {
    return {
      socketIp,
      clientIp: socketIp,
      rateLimitKey: socketIp,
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
      rateLimitKey: `cf:${clientIp}`,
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
    return {
      socketIp,
      clientIp: rightmostIp,
      rateLimitKey: tsUser ? `ts:${tsUser}|${rightmostIp}` : `ts:${rightmostIp}`,
      tailscaleUser: tsUser,
    };
  }

  return {
    socketIp,
    clientIp: socketIp,
    rateLimitKey: socketIp,
    tailscaleUser: '',
  };
}

function verifyRegisteredScopeAccess(db, pathname, params = {}) {
  const coordsMap = queryAllCoordinators(db);
  const allCoords = Object.values(coordsMap).filter((c) => c && c.key);

  if (pathname === '/_sidecar/get-conversation-metadata') {
    const convId = String(params.conversationId || '').trim();
    if (!convId) {
      return { ok: false, statusCode: 403, errorCode: 'forbidden_conversation', error: 'conversationId is required.' };
    }
    const isCoord = allCoords.some((c) => c.conversationId === convId);
    if (isCoord) {
      return { ok: true, scopeKey: allCoords.find((c) => c.conversationId === convId).key, targetId: convId };
    }
    const thr = queryThreadByConversationId(db, convId, { includeTaskPrompt: false });
    if (thr?.workspaceKey && allCoords.some((c) => isSameScopeKey(c.key, thr.workspaceKey))) {
      return { ok: true, scopeKey: thr.workspaceKey, targetId: convId };
    }
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_conversation',
      error: `Conversation "${convId}" is not a registered APT coordinator or thread.`,
    };
  }

  const rawWsPath = String(params.workspacePath || params.workspace || '').trim();
  const rawWsKey = String(params.workspaceKey || params.scopeKey || '').trim();
  const rawCoordId = String(params.coordinatorId || '').trim();
  const rawConvId = String(params.conversationId || '').trim();
  const rawProjId =
    params.projectId && params.projectId !== 'outside-of-project'
      ? String(params.projectId).trim()
      : '';

  const hasAnyScopeParam = Boolean(rawWsPath || rawWsKey || rawCoordId || rawConvId || rawProjId);
  if (SCOPE_REQUIRED_APT_PATHS.has(pathname) && !hasAnyScopeParam) {
    return {
      ok: false,
      statusCode: 403,
      errorCode: 'forbidden_unregistered_scope',
      error: 'A registered project scope is required on this endpoint.',
    };
  }

  if (!hasAnyScopeParam) {
    if (params.scope === 'project') {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: 'Project-scoped operation requires a registered project scope.',
      };
    }
    // Also check threadId when passed without explicit scope params
    const rawTid = String(params.threadId || '').trim();
    if (rawTid) {
      const thr = queryThreadById(db, rawTid, { includeTaskPrompt: false });
      if (thr && thr.workspaceKey && !allCoords.some((c) => isSameScopeKey(c.key, thr.workspaceKey))) {
        return {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_unregistered_scope',
          error: `Thread "${rawTid}" belongs to an unregistered project scope.`,
        };
      }
      if (thr?.workspaceKey) {
        return { ok: true, scopeKey: thr.workspaceKey, targetId: rawTid };
      }
    }
    return { ok: true, scopeKey: '', targetId: '' };
  }

  const matchByPath = (p) => {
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
    if (direct) return direct;

    // Check registered worktree paths for each coordinator scope
    for (const c of allCoords) {
      const wtPaths = queryThreadWorktreePathsByScope(db, c.key);
      if (wtPaths.some((wt) => wt && normalizeKey(wt) === norm)) {
        return c;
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
        if (byRoot) return byRoot;
      }
    }
    return null;
  };

  const matchedCoords = [];
  if (rawWsPath) {
    const hit = matchByPath(rawWsPath);
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Workspace path "${rawWsPath}" is not a registered APT project.`,
      };
    }
    matchedCoords.push(hit);
  }
  if (rawWsKey) {
    const hit = allCoords.find((c) => isSameScopeKey(c.key, rawWsKey)) || null;
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Workspace key "${rawWsKey}" is not a registered APT project.`,
      };
    }
    matchedCoords.push(hit);
  }
  if (rawCoordId) {
    const hit = allCoords.find((c) => c.conversationId === rawCoordId) || null;
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Coordinator "${rawCoordId}" is not registered.`,
      };
    }
    matchedCoords.push(hit);
  }
  if (rawConvId) {
    let hit = allCoords.find((c) => c.conversationId === rawConvId) || null;
    if (!hit) {
      const thr = queryThreadByConversationId(db, rawConvId, { includeTaskPrompt: false });
      if (thr?.workspaceKey) {
        hit = allCoords.find((c) => isSameScopeKey(c.key, thr.workspaceKey)) || null;
      }
    }
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Conversation "${rawConvId}" does not belong to a registered APT project.`,
      };
    }
    matchedCoords.push(hit);
  }
  if (rawProjId) {
    const hit = allCoords.find((c) => c.projectId === rawProjId) || null;
    if (!hit) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_unregistered_scope',
        error: `Project ID "${rawProjId}" is not registered.`,
      };
    }
    matchedCoords.push(hit);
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

  return {
    ok: true,
    scopeKey: primary.key,
    targetId: rawCoordId || rawConvId || String(params.threadId || ''),
  };
}

class SlidingWindowRateLimiter {
  constructor({ windowMs = 60_000, maxEntries = 2048 } = {}) {
    this.windowMs = Math.max(1000, Number(windowMs) || 60_000);
    this.maxEntries = Math.max(64, Number(maxEntries) || 2048);
    this.buckets = new Map();
  }

  check(key, limit, nowMs = Date.now()) {
    const cutoff = nowMs - this.windowMs;
    let list = this.buckets.get(key);
    if (list) {
      this.buckets.delete(key);
      list = list.filter((ts) => ts > cutoff);
    } else {
      list = [];
    }
    if (list.length >= limit) {
      this.buckets.set(key, list);
      const retryAfterSec = Math.max(1, Math.ceil((list[0] + this.windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    list.push(nowMs);
    this.buckets.set(key, list);
    while (this.buckets.size > this.maxEntries) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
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
          resolvePromise({ ok: false, statusCode: 413, errorCode: 'payload_too_large', error: `Request body exceeds ${maxBytes} bytes.` });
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
  const remoteShellCsp =
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`;

  const redeemRateLimitMax = Math.max(1, Number(options.redeemRateLimitMax) || 10);
  const apiRateLimitMax = Math.max(1, Number(options.apiRateLimitMax) || 300);
  const rateLimitWindowMs = Math.max(1000, Number(options.rateLimitWindowMs) || 60_000);
  const redeemLimiter = new SlidingWindowRateLimiter({ windowMs: rateLimitWindowMs });
  const apiLimiter = new SlidingWindowRateLimiter({ windowMs: rateLimitWindowMs });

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
    ...(options.apiV1Deps || {}),
  });

  const activeSockets = new Set();
  let server = null;
  let running = false;

  function applySecurityHeaders(headersOut, pathname) {
    const isRemoteShellRoute = pathname.startsWith('/_r/');
    headersOut['X-Content-Type-Options'] = 'nosniff';
    headersOut['Referrer-Policy'] = 'no-referrer';
    headersOut['X-Frame-Options'] = isRemoteShellRoute ? 'DENY' : 'SAMEORIGIN';
    headersOut['Content-Security-Policy'] = isRemoteShellRoute ? remoteShellCsp : rootCsp;
    if (!headersOut['Cache-Control']) {
      headersOut['Cache-Control'] = 'no-store';
    }
    return headersOut;
  }

  function sendJson(res, pathname, statusCode, payload, extraHeaders = {}, { closeConn = false, deferEnd = false } = {}) {
    const bodyStr = JSON.stringify(payload);
    const headersOut = applySecurityHeaders(
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
        ...extraHeaders,
      },
      pathname,
    );
    if (closeConn) {
      headersOut.Connection = 'close';
    }
    res.writeHead(statusCode, headersOut);
    if (deferEnd && typeof res.write === 'function') {
      res.write(bodyStr);
    } else {
      res.end(bodyStr);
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

    const respondJson = (statusCode, payload, extraHeaders = {}, { reason = '', action = '', closeConn = false } = {}) => {
      auditCtx.status = statusCode;
      if (reason) auditCtx.reason = reason;
      if (action) auditCtx.action = action;
      const shouldLinger =
        Boolean(closeConn) &&
        Boolean(req) &&
        !req.complete &&
        typeof req.resume === 'function' &&
        typeof res?.write === 'function';
      sendJson(res, auditCtx.pathname, statusCode, payload, extraHeaders, {
        closeConn,
        deferEnd: shouldLinger,
      });
      writeAudit(auditCtx);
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

    // Parse URL safely & reject traversal/null bytes
    let parsedUrl;
    try {
      if (/[\x00-\x1f\x7f]|\\/.test(rawUrl)) {
        throw new Error('Malformed URL characters');
      }
      parsedUrl = new URL(rawUrl, 'http://localhost');
      const decodedPath = decodeURIComponent(parsedUrl.pathname);
      if (decodedPath.includes('..') || /[\x00-\x1f\x7f]|\\/.test(decodedPath)) {
        throw new Error('Path traversal rejected');
      }
    } catch {
      auditCtx.pathname = String(rawUrl.split(/[?#]/)[0] || '/').slice(0, 128);
      return respondJson(400, {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_url',
        error: 'Malformed request URL.',
      }, {}, { reason: 'invalid_url' });
    }
    const pathname = parsedUrl.pathname || '/';
    auditCtx.pathname = pathname;

    // 1. Host header static whitelist (DNS Rebinding defense; ignores X-Forwarded-Host)
    const rawHostHeader = req?.headers?.host;
    if (Array.isArray(rawHostHeader) || typeof rawHostHeader !== 'string' || !rawHostHeader.trim()) {
      return respondJson(403, {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_host',
        error: 'Missing or invalid Host header.',
      }, {}, { reason: 'forbidden_host' });
    }
    const cleanHostHeader = rawHostHeader.trim().toLowerCase();
    if (/[\s/@]/.test(cleanHostHeader) || !allowedHosts.has(cleanHostHeader)) {
      return respondJson(403, {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_host',
        error: `Host "${cleanHostHeader}" is not allowed.`,
      }, {}, { reason: 'forbidden_host' });
    }

    const isWriteMethod = WRITE_METHODS.has(method);
    const rawOriginHeader = req?.headers?.origin;

    // 2. Write-request Origin check (whenever Origin header is present)
    if (isWriteMethod && rawOriginHeader !== undefined) {
      if (Array.isArray(rawOriginHeader) || rawOriginHeader !== effectivePublicOrigin) {
        return respondJson(403, {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_origin',
          error: 'Origin header does not match static publicOrigin.',
        }, {}, { reason: 'forbidden_origin' });
      }
    }

    // 3. Anti-query-override & Content-Type & body size limits for write requests
    let body = {};
    if (isWriteMethod) {
      if ([...parsedUrl.searchParams.keys()].length > 0) {
        return respondJson(400, {
          ok: false,
          statusCode: 400,
          errorCode: 'query_override_forbidden',
          error: 'URL query parameters are prohibited on write requests.',
        }, {}, { reason: 'query_override_forbidden' });
      }

      const rawContentType = Array.isArray(req.headers['content-type'])
        ? req.headers['content-type'][0]
        : String(req.headers['content-type'] || '');
      const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
      if (mediaType !== 'application/json') {
        return respondJson(415, {
          ok: false,
          statusCode: 415,
          errorCode: 'unsupported_media_type',
          error: 'Content-Type must be application/json.',
        }, {}, { reason: 'unsupported_media_type' });
      }

      const maxBytes =
        pathname === '/api/thread_send'
          ? ATTACHMENT_MAX_BODY_BYTES
          : DEFAULT_MAX_JSON_BODY_BYTES;
      const bodyRes = await readJsonBodyWithLimit(req, maxBytes);
      if (!bodyRes.ok) {
        return respondJson(
          bodyRes.statusCode,
          {
            ok: false,
            statusCode: bodyRes.statusCode,
            errorCode: bodyRes.errorCode,
            error: bodyRes.error,
          },
          {},
          { reason: bodyRes.errorCode, closeConn: Boolean(bodyRes.abortStream) },
        );
      }
      body = bodyRes.body;
    }

    // 4. Unauthenticated routes: /_r/api/v1/health (minimal probe) & POST /_r/api/v1/auth/redeem
    if (pathname === '/_r/api/v1/auth/redeem' && method === 'POST') {
      const clientHint = String(req.headers['x-apt-remote-client'] || '').trim().toLowerCase();
      if (clientHint !== 'web' && clientHint !== 'ios') {
        return respondJson(403, {
          ok: false,
          statusCode: 403,
          errorCode: 'forbidden_client_header',
          error: 'X-APT-Remote-Client header must be "web" or "ios".',
        }, {}, { reason: 'forbidden_client_header', action: 'auth_redeem' });
      }
      const rl = redeemLimiter.check(clientIdent.rateLimitKey, redeemRateLimitMax);
      if (!rl.allowed) {
        return respondJson(
          429,
          { ok: false, statusCode: 429, errorCode: 'rate_limited', error: 'Too many pairing attempts.' },
          { 'Retry-After': String(rl.retryAfterSec) },
          { reason: 'rate_limited', action: 'auth_redeem' },
        );
      }
      const queryObj = Object.fromEntries(parsedUrl.searchParams.entries());
      const v1Res = await apiV1.handleRequest({
        method,
        pathname,
        query: queryObj,
        body,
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

    // Dual-track authentication (never reads query params)
    const auth = authenticateRequest(req, {
      authStore,
      cookiePolicy: effectiveCookiePolicy,
      clientIp: clientIdent.clientIp,
    });
    auditCtx.auth = auth;

    if (pathname === '/_r/api/v1/health' && method === 'GET') {
      const queryObj = Object.fromEntries(parsedUrl.searchParams.entries());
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
      return respondJson(401, {
        ok: false,
        statusCode: 401,
        errorCode: auth.reason || 'unauthorized',
        error: 'Authentication required.',
      }, {}, { reason: auth.reason || 'unauthorized' });
    }

    // 5. Rate limit authenticated device requests
    const apiRl = apiLimiter.check(`${auth.device.id}:${clientIdent.rateLimitKey}`, apiRateLimitMax);
    if (!apiRl.allowed) {
      return respondJson(
        429,
        { ok: false, statusCode: 429, errorCode: 'rate_limited', error: 'Rate limit exceeded.' },
        { 'Retry-After': String(apiRl.retryAfterSec) },
        { reason: 'rate_limited' },
      );
    }

    // 6. Cookie-mode strict Origin + CSRF enforcement on ALL write methods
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

    const queryObj = Object.fromEntries(parsedUrl.searchParams.entries());

    // 7. Route /_r/api/v1/* unified protocol
    if (pathname.startsWith('/_r/api/v1/')) {
      if (auth.device.role === 'readonly') {
        const isAllowedReadonlyV1 =
          (method === 'GET' && READONLY_ALLOWED_V1_GET_PATHS.has(pathname)) ||
          (method === 'POST' && pathname === '/_r/api/v1/auth/revoke');
        if (!isAllowedReadonlyV1) {
          return respondJson(403, {
            ok: false,
            statusCode: 403,
            errorCode: 'forbidden_readonly',
            error: 'Read-only device is not permitted to invoke this endpoint.',
          }, {}, { reason: 'forbidden_readonly' });
        }
      }

      const v1Res = await apiV1.handleRequest({
        method,
        pathname,
        query: queryObj,
        body,
        auth,
        headers: req.headers,
        clientIp: clientIdent.clientIp,
      });
      auditCtx.scopeKey = String(v1Res.body?.scopeKey || queryObj.workspaceKey || queryObj.coordinatorId || '');
      auditCtx.targetId = String(v1Res.body?.coordinatorId || v1Res.body?.deviceId || body.coordinatorId || '');
      return respondJson(v1Res.statusCode, v1Res.body, v1Res.headers || {}, {
        action: pathname.replace('/_r/api/v1/', ''),
        reason: v1Res.statusCode >= 400 ? v1Res.body?.code || v1Res.body?.errorCode || '' : 'ok',
      });
    }

    // 8. Remote hard-block list (applies to ALL remote roles including control)
    if (isRemoteBlockedRoutePath(pathname)) {
      return respondJson(403, {
        ok: false,
        statusCode: 403,
        errorCode: 'forbidden_remote_route',
        error: `Endpoint "${pathname}" is disabled for remote access.`,
      }, {}, { reason: 'forbidden_remote_route' });
    }

    // 9. Strict readonly isolation on APT root & /api/* routes
    const isReadonly = auth.device.role === 'readonly';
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

    // 10. Static APT root pages (/, /theme.css, /app.js)
    const activeRegistry = isReadonly ? readonlyRegistry : controlRegistry;
    if (method === 'GET' && activeRegistry.pageHandlers.has(pathname)) {
      const pageHandler = activeRegistry.pageHandlers.get(pathname);
      const pageRes = await pageHandler();
      const bodyBuf = Buffer.isBuffer(pageRes.body)
        ? pageRes.body
        : Buffer.from(String(pageRes.body ?? ''), 'utf8');
      const headersOut = applySecurityHeaders(
        {
          ...(pageRes.headers || {}),
          'Content-Type': pageRes.contentType || pageRes.headers?.['Content-Type'] || 'text/plain; charset=utf-8',
          'Content-Length': String(bodyBuf.length),
        },
        pathname,
      );
      auditCtx.status = Number(pageRes.status) || 200;
      res.writeHead(auditCtx.status, headersOut);
      res.end(bodyBuf);
      writeAudit(auditCtx);
      return;
    }

    // 11. APT API / Sidecar routes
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
      // Check if route exists on another method -> 405, else 404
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
    const inputData = method === 'POST' ? body : { ...queryObj };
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

    // Registered scope enforcement (prevents opening unregistered host dirs or foreign conversations)
    const scopeCheck = verifyRegisteredScopeAccess(getDb(), pathname, inputData);
    if (!scopeCheck.ok) {
      return respondJson(scopeCheck.statusCode || 403, {
        ok: false,
        statusCode: scopeCheck.statusCode || 403,
        errorCode: scopeCheck.errorCode || 'forbidden_unregistered_scope',
        error: scopeCheck.error,
      }, {}, { reason: scopeCheck.errorCode || 'forbidden_unregistered_scope' });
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
          'Content-Length': String(payloadBuf.length),
        },
        pathname,
      );
      auditCtx.status = status;
      res.writeHead(status, headersOut);
      res.end(payloadBuf);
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
      handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, '/', 500, {
            ok: false,
            statusCode: 500,
            errorCode: 'internal_error',
            error: err?.message || 'Internal remote gateway error.',
          });
        } else {
          try {
            res.end();
          } catch {
            // Ignore stream close errors
          }
        }
      });
    });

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
