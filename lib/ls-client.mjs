import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, win32 as win32Path } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureStateDirMigrated } from './migration.mjs';
import { isTierAlias, sanitizeModelDisplayText } from './model-format.mjs';

const nativeRealpathSync =
  typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

const VALID_STATE_ISOLATION_ENV_KEYS = Object.freeze([
  'ANTIGRAVITY_GEMINI_DIR',
  'ANTIGRAVITY_APP_DATA_DIR',
]);

const MISSPELLED_STATE_ISOLATION_ENV_KEYS = Object.freeze([
  'ANTIGRAVITY_HOME',
  'ANTIGRAVITY_STATE_DIR',
  'ANTIGRAVITY_APPDATA_DIR',
  'ANTIGRAVITY_DATA_DIR',
  'APT_HOME',
  'APT_STATE_DIR',
  'APT_APPDATA_DIR',
  'APT_APP_DATA_DIR',
  'APT_GEMINI_DIR',
  'PROJECT_THREADS_HOME',
  'PROJECT_THREADS_STATE_DIR',
  'PROJECT_THREADS_APPDATA_DIR',
  'PROJECT_THREADS_APP_DATA_DIR',
  'PROJECT_THREADS_GEMINI_DIR',
]);

const GUARD_PATH_CACHE_TTL_MS = 10_000;
const GUARD_PATH_CACHE_MAX_ENTRIES = 16;
const guardedPathPhysicalCache = new Map();
const warnedMisspelledEnvSignatures = new Set();

function readEnvVarTrimmed(env, key) {
  if (!env || typeof env !== 'object') return '';
  const direct = env[key];
  if (direct !== undefined && direct !== null) {
    return String(direct).trim();
  }
  // Node's Win32 process.env C++ EnvGetter is natively case-insensitive; NEVER call Object.entries(process.env)
  // on Windows as it copies the entire Win32 environment block on every unset lookup.
  if (env !== process.env && process.platform === 'win32') {
    const upper = String(key).toUpperCase();
    for (const [k, v] of Object.entries(env)) {
      if (String(k).toUpperCase() === upper && v !== undefined && v !== null) {
        return String(v).trim();
      }
    }
  }
  return '';
}

function isSameFsPath(a, b) {
  if (!a || !b) return false;
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function normalizeGuardFsPath(p) {
  let raw = String(p || '').trim();
  if (process.platform === 'win32' && /^\\\\\?\\[A-Za-z]:[\\/]/.test(raw)) {
    raw = raw.slice(4);
  }
  const resolved = resolve(raw);
  return process.platform === 'win32'
    ? resolved.replaceAll('/', '\\').toLowerCase()
    : resolved;
}

function isGuardPathEqualOrUnder(basePath, targetPath) {
  const base = normalizeGuardFsPath(basePath);
  const target = normalizeGuardFsPath(targetPath);
  if (!base || !target) return false;
  if (base === target) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const trimmedBase = base.endsWith(sep) && base.length > 1 ? base.slice(0, -1) : base;
  return target.startsWith(`${trimmedBase}${sep}`);
}

function resolveLogicalAndPhysicalPath(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw) return { logical: '', physical: '' };
  const logical = resolve(raw);
  let physical = logical;
  try {
    physical = nativeRealpathSync(logical);
  } catch {
    const tail = [];
    let cur = logical;
    while (cur && cur !== dirname(cur)) {
      try {
        const realCur = nativeRealpathSync(cur);
        physical = tail.length > 0 ? join(realCur, ...tail) : realCur;
        break;
      } catch {
        tail.unshift(basename(cur));
        cur = dirname(cur);
      }
    }
  }
  return { logical, physical };
}

function resolveCachedBaseLogicalAndPhysicalPath(basePath) {
  const raw = String(basePath || '').trim();
  if (!raw) return { logical: '', physical: '' };
  const cacheKey = `${process.platform}|${raw}`;
  const now = Date.now();
  const hit = guardedPathPhysicalCache.get(cacheKey);
  if (hit && now >= hit.cachedAt && now - hit.cachedAt < GUARD_PATH_CACHE_TTL_MS) {
    guardedPathPhysicalCache.delete(cacheKey);
    guardedPathPhysicalCache.set(cacheKey, hit);
    return hit.value;
  }
  const value = resolveLogicalAndPhysicalPath(raw);
  if (guardedPathPhysicalCache.has(cacheKey)) {
    guardedPathPhysicalCache.delete(cacheKey);
  }
  while (guardedPathPhysicalCache.size >= GUARD_PATH_CACHE_MAX_ENTRIES) {
    const oldest = guardedPathPhysicalCache.keys().next().value;
    if (oldest === undefined) break;
    guardedPathPhysicalCache.delete(oldest);
  }
  guardedPathPhysicalCache.set(cacheKey, { value, cachedAt: now });
  return value;
}

function isTargetUnderResolvedBase(baseRes, targetPath, { skipTargetRealpath = false } = {}) {
  if (!baseRes?.logical || !targetPath) return false;
  if (skipTargetRealpath) {
    const targetLogical = resolve(String(targetPath).trim());
    return (
      isGuardPathEqualOrUnder(baseRes.logical, targetLogical) ||
      isGuardPathEqualOrUnder(baseRes.physical, targetLogical)
    );
  }
  const targetRes = resolveLogicalAndPhysicalPath(targetPath);
  return (
    isGuardPathEqualOrUnder(baseRes.logical, targetRes.logical) ||
    isGuardPathEqualOrUnder(baseRes.physical, targetRes.physical) ||
    isGuardPathEqualOrUnder(baseRes.logical, targetRes.physical) ||
    isGuardPathEqualOrUnder(baseRes.physical, targetRes.logical)
  );
}

function decodeLocalFilePathForGuard(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s || s.startsWith('project:') || s.startsWith('conv:') || s.startsWith('__')) {
    return '';
  }
  if (/^file:/i.test(s)) {
    let stripped = s;
    if (/^file:\/\/localhost(?=\/|$)/i.test(stripped)) {
      stripped = stripped.replace(/^file:\/\/localhost/i, '');
    } else if (/^file:\/\/\//i.test(stripped)) {
      stripped = stripped.replace(/^file:\/\//i, '');
    } else if (/^file:\/\/[^/]/i.test(stripped)) {
      return '';
    } else {
      stripped = stripped.replace(/^file:/i, '');
    }
    if (!stripped) return '';
    let decoded = stripped;
    try {
      decoded = decodeURIComponent(stripped);
    } catch {
      return '';
    }
    if (/^\/[A-Za-z]:/.test(decoded)) decoded = decoded.slice(1);
    return normalize(decoded);
  }
  if (
    s !== '.' &&
    s !== '..' &&
    !/[\\/]/.test(s) &&
    !/^[A-Za-z]:/.test(s) &&
    !isAbsolute(s)
  ) {
    return '';
  }
  return s;
}

/**
 * Checks for common misspelled/unsupported state-dir isolation env vars when neither
 * ANTIGRAVITY_GEMINI_DIR nor ANTIGRAVITY_APP_DATA_DIR is set.
 * Fails closed when the forbidden-host-state guard is active (tests/CI), and emits a
 * deduplicated stderr warning in production so Sidecar/MCP/Remote startup is never blocked.
 */
export function assertNoMisspelledStateDirEnv(env = process.env, callerLabel = 'apt') {
  const hasValidIsolation = VALID_STATE_ISOLATION_ENV_KEYS.some(
    (k) => readEnvVarTrimmed(env, k) !== '',
  );
  if (hasValidIsolation) return;
  const detected = MISSPELLED_STATE_ISOLATION_ENV_KEYS.filter(
    (k) => readEnvVarTrimmed(env, k) !== '',
  );
  if (detected.length === 0) return;
  const message = `MISSPELLED_ISOLATION_ENV_VAR (${callerLabel}): detected unsupported isolation env var(s) [${detected.join(', ')}] without ANTIGRAVITY_GEMINI_DIR or ANTIGRAVITY_APP_DATA_DIR. Refusing to treat these as state directory overrides; set ANTIGRAVITY_GEMINI_DIR and/or ANTIGRAVITY_APP_DATA_DIR instead.`;
  if (isForbiddenHostStateDirGuardActive(env)) {
    const err = new Error(message);
    err.code = 'MISSPELLED_ISOLATION_ENV_VAR';
    err.detectedEnvVars = detected;
    throw err;
  }
  const sig = detected.join(',');
  if (!warnedMisspelledEnvSignatures.has(sig)) {
    warnedMisspelledEnvSignatures.add(sig);
    process.stderr.write(`[apt state guard] Warning: ${message}\n`);
  }
}

export function isForbiddenHostStateDirGuardActive(env = process.env) {
  if (String(env?.APT_FORBID_DEFAULT_HOST_STATE_DIR || '').trim() === '1') {
    return true;
  }
  if (String(env?.NODE_TEST_CONTEXT || '').trim() !== '') {
    return true;
  }
  return (
    Array.isArray(process.execArgv) &&
    process.execArgv.some((arg) => arg === '--test' || String(arg).startsWith('--test-'))
  );
}

export function getDefaultHostStateDir(homeDir = homedir()) {
  const baseHome = String(homeDir || '').trim();
  if (!baseHome) return '';
  return resolve(join(baseHome, '.gemini', 'antigravity', 'apt'));
}

export function isDefaultHostStateDir(targetPath, homeDir = homedir()) {
  const hostStateDir = getDefaultHostStateDir(homeDir);
  if (!hostStateDir || !targetPath) return false;
  const hostRes = resolveCachedBaseLogicalAndPhysicalPath(hostStateDir);
  return isTargetUnderResolvedBase(hostRes, targetPath);
}

export function isPathUnderOsTmpdir(
  targetPath,
  tmpDirPath = tmpdir(),
  { skipTargetRealpath = false } = {},
) {
  const decoded = decodeLocalFilePathForGuard(targetPath);
  const rawTmp = String(tmpDirPath || '').trim();
  if (!decoded || !rawTmp) return false;
  const normTmp = normalizeGuardFsPath(rawTmp);
  if (!normTmp || normTmp === '/' || /^[a-z]:\\$/i.test(normTmp)) return false;
  const tmpRes = resolveCachedBaseLogicalAndPhysicalPath(rawTmp);
  return isTargetUnderResolvedBase(tmpRes, decoded, { skipTargetRealpath });
}

/**
 * Refuses writes for workspaces inside `os.tmpdir()` when stateDir resolves to the
 * default host state directory, unless `APT_ALLOW_TMPDIR_IN_HOST_STATE=1` is set.
 */
export function assertNotTmpdirWorkspaceInDefaultHostState(
  workspaceOrPaths,
  callerLabel = 'apt',
  { env = process.env, homeDir = homedir(), tmpDir = tmpdir(), stateDir = '' } = {},
) {
  if (readEnvVarTrimmed(env, 'APT_ALLOW_TMPDIR_IN_HOST_STATE') === '1') {
    assertNoMisspelledStateDirEnv(env, callerLabel);
    return;
  }
  const explicitState = String(stateDir || '').trim();
  const resolvedStateDir = explicitState
    ? resolve(explicitState)
    : join(getAppDataDir(env, homeDir), 'apt');
  if (explicitState) {
    assertNoMisspelledStateDirEnv(env, callerLabel);
  }
  // Fast short-circuit: isolated stateDir never needs candidate path syscalls.
  if (!isDefaultHostStateDir(resolvedStateDir, homeDir)) return;

  const rawList = Array.isArray(workspaceOrPaths) ? workspaceOrPaths : [workspaceOrPaths];
  const seenDecoded = new Set();
  for (const rawCand of rawList) {
    if (typeof rawCand !== 'string' || !rawCand.trim()) continue;
    const decoded = decodeLocalFilePathForGuard(rawCand);
    if (!decoded) continue;
    const dedupKey = normalizeGuardFsPath(decoded);
    if (!dedupKey || seenDecoded.has(dedupKey)) continue;
    seenDecoded.add(dedupKey);
    if (isPathUnderOsTmpdir(decoded, tmpDir)) {
      const err = new Error(
        `TMPDIR_WORKSPACE_IN_HOST_STATE_FORBIDDEN (${callerLabel}): refusing to write workspace under system temp directory "${rawCand}" into default host state directory "${resolvedStateDir}". Isolate ANTIGRAVITY_GEMINI_DIR and ANTIGRAVITY_APP_DATA_DIR cleanly, or set APT_ALLOW_TMPDIR_IN_HOST_STATE=1 to opt in.`,
      );
      err.code = 'TMPDIR_WORKSPACE_IN_HOST_STATE_FORBIDDEN';
      throw err;
    }
  }
}

export function assertNotForbiddenHostStateDir(targetPath, callerLabel = 'apt') {
  if (!isForbiddenHostStateDirGuardActive()) return;
  const hostStateDir = getDefaultHostStateDir();
  if (!hostStateDir || !targetPath) return;
  const resolvedTarget = resolve(String(targetPath));
  const hostRes = resolveCachedBaseLogicalAndPhysicalPath(hostStateDir);
  if (isTargetUnderResolvedBase(hostRes, resolvedTarget)) {
    const err = new Error(
      `FORBIDDEN_HOST_STATE_DIR_IN_TEST (${callerLabel}): refusing to access default host state directory "${resolvedTarget}" during test mode. Isolate ANTIGRAVITY_GEMINI_DIR and ANTIGRAVITY_APP_DATA_DIR cleanly.`,
    );
    err.code = 'FORBIDDEN_HOST_STATE_DIR_IN_TEST';
    process.stderr.write(`[apt test guard] ${err.stack || err.message}\n`);
    throw err;
  }
}

export function getGeminiDir(env = process.env, homeDir = homedir()) {
  assertNoMisspelledStateDirEnv(env, 'ls-client:getGeminiDir');
  const geminiDir = readEnvVarTrimmed(env, 'ANTIGRAVITY_GEMINI_DIR');
  if (geminiDir) return geminiDir;
  const appDataEnv = readEnvVarTrimmed(env, 'ANTIGRAVITY_APP_DATA_DIR');
  if (appDataEnv) {
    const base = basename(appDataEnv).toLowerCase();
    const parentDir = dirname(appDataEnv);
    if (base === 'antigravity') return parentDir;
    const hasSelfConfig = existsSync(join(appDataEnv, 'config'));
    if (!hasSelfConfig && parentDir && parentDir !== appDataEnv) {
      const parentBase = basename(parentDir).toLowerCase();
      if (
        parentBase === '.gemini' ||
        (!isSameFsPath(parentDir, tmpdir()) && existsSync(join(parentDir, 'config')))
      ) {
        return parentDir;
      }
    }
    return appDataEnv;
  }
  return join(homeDir, '.gemini');
}

export function getAppDataDir(env = process.env, homeDir = homedir()) {
  assertNoMisspelledStateDirEnv(env, 'ls-client:getAppDataDir');
  const appDataEnv = readEnvVarTrimmed(env, 'ANTIGRAVITY_APP_DATA_DIR');
  if (appDataEnv) return appDataEnv;
  const geminiDir = readEnvVarTrimmed(env, 'ANTIGRAVITY_GEMINI_DIR');
  if (geminiDir) return join(geminiDir, 'antigravity');
  return join(homeDir, '.gemini', 'antigravity');
}

export function getStateDir() {
  const appDataDir = getAppDataDir();
  const dir = join(appDataDir, 'apt');
  assertNotForbiddenHostStateDir(dir, 'ls-client:getStateDir');
  ensureStateDirMigrated(appDataDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

const ENDPOINT_CACHE_PATH = () => join(getStateDir(), 'ls-endpoint.json');
const LS_ENDPOINT_MEM_TTL_MS = 2000;
let lsEndpointMemCache = {
  sig: '',
  expiresAt: 0,
  writtenEnvSig: '',
  endpoint: null,
};

export function resetLsEndpointCache() {
  guardedPathPhysicalCache.clear();
  warnedMisspelledEnvSignatures.clear();
  lsEndpointMemCache = {
    sig: '',
    expiresAt: 0,
    writtenEnvSig: '',
    endpoint: null,
  };
}

function safeEndpointFileStamp(p) {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

function safeDaemonDirStamp(daemonDir) {
  try {
    const st = statSync(daemonDir);
    if (!st.isDirectory()) return '-';
    return `${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return '-';
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function extractPortFromAddress(address) {
  const m = String(address || '').match(/:(\d+)(?:\/|$)/);
  return m ? Number(m[1]) : 0;
}

function discoverDaemonHubEndpoints(appDataDir = getAppDataDir()) {
  const daemonDir = join(appDataDir, 'daemon');
  if (!existsSync(daemonDir)) return [];
  let entries;
  try {
    entries = readdirSync(daemonDir);
  } catch {
    return [];
  }

  const hubs = [];
  for (const name of entries) {
    if (!/^hub_.*\.json$/i.test(name)) continue;
    const fullPath = join(daemonDir, name);
    try {
      const st = statSync(fullPath);
      if (!st.isFile()) continue;
      const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
      const csrfToken = String(parsed?.csrfToken || '').trim();
      const httpPort = Number(parsed?.httpPort) || 0;
      const httpsPort = Number(parsed?.httpsPort) || 0;
      if (!csrfToken || (!httpPort && !httpsPort)) continue;

      const pid = Number(parsed?.pid);
      const alive = Number.isInteger(pid) && pid > 0 ? isProcessAlive(pid) : null;
      const address = httpPort ? `127.0.0.1:${httpPort}` : `https://127.0.0.1:${httpsPort}`;
      const ports = [httpPort, httpsPort].filter(Boolean);
      hubs.push({
        file: fullPath,
        address,
        csrfToken,
        httpPort,
        httpsPort,
        ports,
        pid: Number.isInteger(pid) ? pid : 0,
        alive,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // Ignore unreadable or malformed hub JSON files
    }
  }

  hubs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hubs;
}

export function resolveLsEndpoint() {
  const envAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envCsrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const envAgentApi = (process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  const appDataDir = getAppDataDir();
  const cachePath = ENDPOINT_CACHE_PATH();
  const daemonDir = join(appDataDir, 'daemon');
  const nowMs = Date.now();
  const cacheStamp = safeEndpointFileStamp(cachePath);
  const daemonStamp = envAddr && envCsrf ? '-' : safeDaemonDirStamp(daemonDir);
  const memSig = `${appDataDir}|${envAddr}|${envCsrf}|${envAgentApi}|${cacheStamp}|${daemonStamp}`;

  if (lsEndpointMemCache.sig === memSig && lsEndpointMemCache.expiresAt > nowMs) {
    return lsEndpointMemCache.endpoint ? { ...lsEndpointMemCache.endpoint } : null;
  }

  const storeMemCache = (endpoint, writtenEnvSig = lsEndpointMemCache.writtenEnvSig) => {
    const refreshedCacheStamp = safeEndpointFileStamp(cachePath);
    const refreshedDaemonStamp = envAddr && envCsrf ? '-' : safeDaemonDirStamp(daemonDir);
    const finalSig = `${appDataDir}|${envAddr}|${envCsrf}|${envAgentApi}|${refreshedCacheStamp}|${refreshedDaemonStamp}`;
    lsEndpointMemCache = {
      sig: finalSig,
      expiresAt: Date.now() + LS_ENDPOINT_MEM_TTL_MS,
      writtenEnvSig,
      endpoint: endpoint ? { ...endpoint } : null,
    };
    return endpoint ? { ...endpoint } : null;
  };

  let cached = null;
  let cachedStatMtimeMs = 0;
  try {
    cachedStatMtimeMs = statSync(cachePath).mtimeMs;
    cached = JSON.parse(readFileSync(cachePath, 'utf8'));
  } catch {
    cached = null;
  }

  const agentApiExe = envAgentApi || cached?.agentApiExe || '';
  if (envAddr && envCsrf) {
    const envWriteSig = `${cachePath}|${envAddr}|${envCsrf}|${agentApiExe}`;
    if (lsEndpointMemCache.writtenEnvSig !== envWriteSig || cacheStamp === '-') {
      try {
        writeFileSync(
          cachePath,
          JSON.stringify({
            address: envAddr,
            csrfToken: envCsrf,
            agentApiExe,
            updatedAt: new Date().toISOString(),
          }),
          { mode: 0o600 },
        );
      } catch {
        // Ignore cache write errors
      }
    }
    return storeMemCache({ address: envAddr, csrfToken: envCsrf, agentApiExe }, envWriteSig);
  }

  const hubs = discoverDaemonHubEndpoints(appDataDir);
  const liveHubs = hubs.filter((h) => h.alive === true);
  const unknownPidHubs = hubs.filter((h) => h.alive === null);
  const bestHub = liveHubs[0] || unknownPidHubs[0] || null;
  const fallbackExe =
    envAgentApi || (cached?.agentApiExe && existsSync(cached.agentApiExe) ? cached.agentApiExe : '');

  if (cached?.address && cached?.csrfToken) {
    const cachedPort = extractPortFromAddress(cached.address);
    const cachedUpdatedMs = Date.parse(cached.updatedAt || '');
    const cachedTimeMs = Number.isFinite(cachedUpdatedMs) ? cachedUpdatedMs : cachedStatMtimeMs;

    const cachedMatchesLive =
      cachedPort > 0 &&
      (liveHubs.some((h) => h.ports.includes(cachedPort)) ||
        unknownPidHubs.some((h) => h.ports.includes(cachedPort)));
    const cachedMatchesDead =
      cachedPort > 0 &&
      !cachedMatchesLive &&
      hubs.some((h) => h.alive === false && h.ports.includes(cachedPort));
    const supersededByNewerLive =
      Boolean(bestHub) &&
      !cachedMatchesLive &&
      bestHub.mtimeMs > cachedTimeMs;

    if (cachedMatchesDead || supersededByNewerLive) {
      if (bestHub) {
        return storeMemCache({
          address: bestHub.address,
          csrfToken: bestHub.csrfToken,
          agentApiExe: fallbackExe,
        });
      }
      return storeMemCache(null);
    }

    return storeMemCache({
      address: cached.address,
      csrfToken: cached.csrfToken,
      agentApiExe: envAgentApi || cached.agentApiExe || '',
    });
  }

  if (bestHub) {
    return storeMemCache({
      address: bestHub.address,
      csrfToken: bestHub.csrfToken,
      agentApiExe: fallbackExe,
    });
  }

  return storeMemCache(null);
}

function isRegularFile(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getShimCandidates(binDir, platform) {
  if (platform === 'win32') {
    return [
      join(binDir, 'agentapi.exe'),
      join(binDir, 'agentapi.cmd'),
      join(binDir, 'agentapi.bat'),
      join(binDir, 'agentapi'),
    ];
  }
  return [join(binDir, 'agentapi')];
}

export function resolveAgentApiShimTargetFile(shimPath) {
  const filePath = String(shimPath || '').trim();
  if (!filePath || !isRegularFile(filePath) || /\.exe$/i.test(filePath)) return '';
  try {
    const content = readFileSync(filePath, 'utf8');
    const patterns = [
      /"([^"\r\n]*language_server(?:[._-][a-z0-9_-]+)?(?:\.exe)?)"/i,
      /'([^'\r\n]*language_server(?:[._-][a-z0-9_-]+)?(?:\.exe)?)'/i,
      /([^\s"'`]*language_server(?:[._-][a-z0-9_-]+)?(?:\.exe)?)/i,
    ];
    for (const re of patterns) {
      const m = content.match(re);
      if (m?.[1] && isRegularFile(m[1])) return m[1];
    }
  } catch {
    // Ignore shim read errors
  }
  return '';
}

function parseAgentApiShimTarget(binDir, platform = process.platform) {
  for (const shim of getShimCandidates(binDir, platform)) {
    const target = resolveAgentApiShimTargetFile(shim);
    if (target) return target;
  }
  return '';
}

function getPreferredLanguageServerNames(platform, arch) {
  if (platform === 'win32') {
    if (arch === 'arm64') {
      return [
        'language_server_windows_arm64.exe',
        'language_server_win32_arm64.exe',
        'language_server-arm64.exe',
        'language_server.exe',
        'language_server_windows_x64.exe',
        'language_server_win32_x64.exe',
      ];
    }
    return [
      'language_server.exe',
      'language_server_windows_x64.exe',
      'language_server_win32_x64.exe',
      'language_server-x64.exe',
      'language_server_windows_arm64.exe',
    ];
  }

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return [
        'language_server_macos_arm',
        'language_server_macos_arm64',
        'language_server_darwin_arm64',
        'language_server-darwin-arm64',
        'language_server',
        'language_server_macos_x64',
        'language_server_darwin_x64',
      ];
    }
    return [
      'language_server_macos_x64',
      'language_server_darwin_x64',
      'language_server-darwin-x64',
      'language_server',
      'language_server_macos_arm',
      'language_server_macos_arm64',
    ];
  }

  if (arch === 'arm64') {
    return [
      'language_server_linux_arm64',
      'language_server_linux_arm',
      'language_server-linux-arm64',
      'language_server',
      'language_server_linux_x64',
    ];
  }
  return [
    'language_server_linux_x64',
    'language_server-linux-x64',
    'language_server',
    'language_server_linux_arm64',
  ];
}

function findLanguageServerInDir(binDir, { platform = process.platform, arch = process.arch } = {}) {
  if (!binDir || !existsSync(binDir)) return '';
  for (const name of getPreferredLanguageServerNames(platform, arch)) {
    const candidate = join(binDir, name);
    if (isRegularFile(candidate)) return candidate;
  }
  try {
    const entries = readdirSync(binDir);
    const matches = entries
      .filter(
        (name) =>
          /^language_server(?:[._-][a-z0-9_-]+)?(?:\.exe)?$/i.test(name) &&
          !/\.(?:pdb|map|sig|txt|json|md)$/i.test(name) &&
          (platform !== 'win32' || /\.exe$/i.test(name)),
      )
      .sort();
    for (const name of matches) {
      const candidate = join(binDir, name);
      if (isRegularFile(candidate)) return candidate;
    }
  } catch {
    // Ignore directory read errors
  }
  return '';
}

function getStandardInstallBinDirs({ platform, env, homeDir }) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(homeDir, 'AppData', 'Local');
    return [
      join(localAppData, 'Programs', 'antigravity', 'resources', 'bin'),
      join(localAppData, 'Programs', 'Antigravity', 'resources', 'bin'),
      env.ProgramFiles ? join(env.ProgramFiles, 'Antigravity', 'resources', 'bin') : '',
      env['ProgramFiles(x86)']
        ? join(env['ProgramFiles(x86)'], 'Antigravity', 'resources', 'bin')
        : '',
    ].filter(Boolean);
  }

  if (platform === 'darwin') {
    return [
      '/Applications/Antigravity.app/Contents/Resources/bin',
      join(homeDir, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'bin'),
    ];
  }

  return [
    '/usr/share/antigravity/resources/bin',
    '/usr/lib/antigravity/resources/bin',
    '/opt/antigravity/resources/bin',
    '/opt/Antigravity/resources/bin',
    join(homeDir, '.local', 'share', 'antigravity', 'resources', 'bin'),
    join(homeDir, '.local', 'share', 'Antigravity', 'resources', 'bin'),
    '/snap/antigravity/current/usr/share/antigravity/resources/bin',
  ];
}

export function resolveAgentApiExe(options = {}) {
  const {
    platform = process.platform,
    arch = process.arch,
    execPath = process.execPath,
    env = process.env,
    homeDir = homedir(),
    appDataDir = getAppDataDir(env, homeDir),
    installDirs = null,
  } = options;

  const envExe = (env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  if (envExe && isRegularFile(envExe)) return envExe;

  const usingDefaultEnv = env === process.env && !options.appDataDir && !options.geminiDir;
  if (usingDefaultEnv) {
    const ep = resolveLsEndpoint();
    if (ep?.agentApiExe && isRegularFile(ep.agentApiExe)) return ep.agentApiExe;
  }

  const binDir = join(appDataDir, 'bin');
  const fromShimTarget = parseAgentApiShimTarget(binDir, platform);
  if (fromShimTarget) return fromShimTarget;

  for (const shim of getShimCandidates(binDir, platform)) {
    if (isRegularFile(shim)) return shim;
  }

  // When running under Antigravity's bundled agy-node (ELECTRON_RUN_AS_NODE=1 Antigravity),
  // language_server lives right inside <installDir>/resources/bin/ regardless of install drive.
  if (execPath) {
    const execDir = dirname(execPath);
    const bundledDirs =
      platform === 'darwin'
        ? [join(execDir, '..', 'Resources', 'bin'), join(execDir, 'resources', 'bin')]
        : [join(execDir, 'resources', 'bin')];
    for (const dir of bundledDirs) {
      const found = findLanguageServerInDir(dir, { platform, arch });
      if (found) return found;
    }
  }

  const candidateDirs = Array.isArray(installDirs)
    ? installDirs
    : getStandardInstallBinDirs({ platform, env, homeDir });
  for (const dir of candidateDirs) {
    const found = findLanguageServerInDir(dir, { platform, arch });
    if (found) return found;
  }

  return 'agentapi';
}

export function connectPost(service, method, body = {}, timeoutMs = 8000, options = {}) {
  const explicitEndpoint = options?.endpoint || null;
  if (explicitEndpoint !== null && !String(explicitEndpoint?.address || '').trim()) {
    return Promise.reject(
      new Error(`Invalid explicit LS endpoint for ${service}/${method}: address is required.`),
    );
  }
  const ep = explicitEndpoint
    ? {
        address: String(explicitEndpoint.address).trim(),
        csrfToken: String(explicitEndpoint.csrfToken || ''),
      }
    : resolveLsEndpoint();
  if (!ep) {
    return Promise.reject(
      new Error('ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not available yet. Run inside an active Antigravity session.'),
    );
  }
  const urlStr = ep.address.startsWith('http') ? ep.address : `http://${ep.address}`;
  const base = new URL(urlStr);
  const payload = JSON.stringify(body);
  const transport = base.protocol === 'https:' ? https : http;
  const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || 8000);

  return new Promise((resolve, reject) => {
    let settled = false;
    let gotResponse = false;
    let hardTimer = null;
    const signal =
      options?.signal && typeof options.signal.addEventListener === 'function'
        ? options.signal
        : null;

    if (signal?.aborted) {
      const abortErr = new Error(`${service}/${method} aborted`);
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      reject(abortErr);
      return;
    }

    let req = null;
    const cleanup = () => {
      if (hardTimer) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err || `${service}/${method} failed`)));
    };
    const onAbort = () => {
      const abortErr = new Error(`${service}/${method} aborted`);
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      finishReject(abortErr);
      try {
        req?.destroy(abortErr);
      } catch {
        // Ignore destroy errors
      }
    };

    try {
      req = transport.request(
        {
          hostname: base.hostname,
          port: base.port,
          path: `/${service}/${method}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': ep.csrfToken,
            'x-codeium-csrf-token': ep.csrfToken,
            'Content-Length': Buffer.byteLength(payload),
          },
          timeout: effectiveTimeoutMs,
          rejectUnauthorized: false,
        },
        (res) => {
          gotResponse = true;
          let ended = false;
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => {
            ended = true;
            if (res.statusCode < 200 || res.statusCode >= 300) {
              const httpErr = new Error(`${service}/${method} failed (HTTP ${res.statusCode}): ${text.slice(0, 300)}`);
              httpErr.statusCode = res.statusCode;
              finishReject(httpErr);
              return;
            }
            try {
              finishResolve(text ? JSON.parse(text) : {});
            } catch (err) {
              finishReject(new Error(`${service}/${method} invalid JSON: ${err.message}`));
            }
          });
          res.on('error', (err) => {
            finishReject(err || new Error(`${service}/${method} response stream error`));
          });
          res.on('aborted', () => {
            if (!ended) {
              const err = new Error(`${service}/${method} response aborted prematurely`);
              err.code = 'ECONNRESET';
              finishReject(err);
            }
          });
          res.on('close', () => {
            if (!ended && !res.complete) {
              const err = new Error(`${service}/${method} connection closed before response ended`);
              err.code = 'ECONNRESET';
              finishReject(err);
            }
          });
        },
      );

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }

      const triggerTimeout = () => {
        const err = new Error(`${service}/${method} timed out after ${effectiveTimeoutMs}ms`);
        err.code = 'ETIMEDOUT';
        finishReject(err);
        try {
          req.destroy(err);
        } catch {
          // Ignore destroy errors
        }
      };

      hardTimer = setTimeout(triggerTimeout, effectiveTimeoutMs);
      if (typeof hardTimer.unref === 'function') hardTimer.unref();

      req.on('timeout', triggerTimeout);
      req.on('error', finishReject);
      req.on('close', () => {
        if (!gotResponse && !settled) {
          const err = new Error(`${service}/${method} connection closed before response`);
          err.code = 'ECONNRESET';
          finishReject(err);
        }
      });
      req.end(payload);
    } catch (syncErr) {
      finishReject(syncErr);
      try {
        req?.destroy(syncErr);
      } catch {
        // Ignore destroy errors
      }
    }
  });
}

const CONV_SVC = 'product.v1.ConversationService';
const LS_SVC = 'exa.language_server_pb.LanguageServerService';
const MODEL_CONFIG_TTL_MS = 5 * 60_000;
const MODEL_CONFIG_FAIL_TTL_MS = 15_000;
const PROJECT_META_TTL_MS = 60_000;
const PROJECT_META_FAIL_TTL_MS = 15_000;
const PROJECT_META_FAIL_MAX_TTL_MS = 60_000;
const PROJECT_META_MAX_ENTRIES = 120;
const LIST_CONVERSATIONS_DEFAULT_TIMEOUT_MS = 8000;

let modelConfigCache = { endpoint: '', expiresAt: 0, data: null, lookup: null, models: null };
const projectMetaCache = new Map(); // cacheKey -> { expiresAt, diskStamp, failCount, meta }
const projectDiskMetaCache = new Map(); // diskPath -> { expiresAt, diskStamp, meta }
const projectMetaInFlight = new Map(); // cacheKey -> Promise

export function resetModelConfigCache() {
  modelConfigCache = { endpoint: '', expiresAt: 0, data: null, lookup: null, models: null };
}

export function resetProjectMetadataCache() {
  projectMetaCache.clear();
  projectDiskMetaCache.clear();
  projectMetaInFlight.clear();
}

function normalizeProjectId(raw) {
  const id = String(raw || '').trim();
  if (!id || id.toLowerCase() === 'outside-of-project') return '';
  return id;
}

function isSafeProjectFileId(id) {
  return Boolean(id && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes('..'));
}

function extractProjectNameFromRecord(projectObj, expectedId = '') {
  if (!projectObj || typeof projectObj !== 'object') return '';
  const recId = String(projectObj.id || expectedId || '').trim().toLowerCase();
  if (recId === 'outside-of-project') return '';
  const rawName = String(
    projectObj.name ?? projectObj.displayName ?? projectObj.title ?? '',
  ).trim();
  if (!rawName || rawName.toLowerCase() === 'outside-of-project') return '';
  return rawName;
}

function extractProjectFolderUris(projectObj) {
  const resources = Array.isArray(projectObj?.projectResources?.resources)
    ? projectObj.projectResources.resources
    : [];
  const uris = [];
  const seen = new Set();
  const pushUri = (raw) => {
    if (typeof raw !== 'string') return;
    const uri = raw.trim();
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      uris.push(uri);
    }
  };
  for (const r of resources) {
    pushUri(r?.gitFolder?.folderUri || r?.folder?.folderUri || r?.folderUri || '');
  }
  if (Array.isArray(projectObj?.folderUris)) {
    for (const raw of projectObj.folderUris) {
      pushUri(raw);
    }
  }
  return uris;
}

function getProjectConfigFilePath(
  projectId,
  env = process.env,
  homeDir = homedir(),
  projectsDir = '',
) {
  if (!isSafeProjectFileId(projectId)) return '';
  const cleanProjectsDir = String(projectsDir || '').trim();
  if (cleanProjectsDir) {
    return join(cleanProjectsDir, `${projectId}.json`);
  }
  return join(getGeminiDir(env, homeDir), 'config', 'projects', `${projectId}.json`);
}

const PROJECT_DISK_MAX_BYTES = 1024 * 1024;

function readProjectDiskStamp(filePath) {
  if (!filePath) return '-';
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > PROJECT_DISK_MAX_BYTES) {
      return '-';
    }
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '-';
  }
}

function readProjectFromDisk(filePath) {
  if (!filePath) return { found: false, project: null };
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > PROJECT_DISK_MAX_BYTES) {
      return { found: false, project: null };
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { found: false, project: null };
    }
    return { found: true, project: parsed };
  } catch {
    return { found: false, project: null };
  }
}

function setBoundedProjectCacheEntry(cacheMap, cacheKey, entry) {
  if (cacheMap.has(cacheKey)) {
    cacheMap.delete(cacheKey);
  } else if (cacheMap.size >= PROJECT_META_MAX_ENTRIES) {
    cacheMap.delete(cacheMap.keys().next().value);
  }
  cacheMap.set(cacheKey, entry);
}

function setProjectMetaCacheEntry(cacheKey, entry) {
  setBoundedProjectCacheEntry(projectMetaCache, cacheKey, entry);
}

function readProjectDiskMetaCached(
  id,
  diskPath,
  diskStamp,
  nowMs,
  { forceRefresh = false, allowCachedOnly = false } = {},
) {
  if (!id || !diskPath) return { hit: false, meta: null };
  if (diskStamp === '-') {
    projectDiskMetaCache.delete(diskPath);
    return { hit: false, meta: null };
  }
  const cachedDisk = projectDiskMetaCache.get(diskPath);
  if (!forceRefresh && cachedDisk && cachedDisk.expiresAt > nowMs && cachedDisk.diskStamp === diskStamp) {
    setBoundedProjectCacheEntry(projectDiskMetaCache, diskPath, cachedDisk);
    return { hit: true, meta: cachedDisk.meta };
  }
  if (allowCachedOnly) {
    return cachedDisk && cachedDisk.diskStamp === diskStamp
      ? { hit: true, meta: cachedDisk.meta }
      : { hit: false, meta: null };
  }
  const disk = readProjectFromDisk(diskPath);
  if (disk.found && disk.project) {
    const name = extractProjectNameFromRecord(disk.project, id);
    const meta = {
      ok: Boolean(name),
      id,
      name,
      source: 'disk',
      found: true,
      notFound: false,
      isWorkspaceOnly: Boolean(disk.project.isWorkspaceOnly),
      folderUris: extractProjectFolderUris(disk.project),
    };
    setBoundedProjectCacheEntry(projectDiskMetaCache, diskPath, {
      expiresAt: nowMs + (name ? PROJECT_META_TTL_MS : PROJECT_META_FAIL_TTL_MS),
      diskStamp,
      meta,
    });
    return { hit: true, meta };
  }
  projectDiskMetaCache.delete(diskPath);
  return { hit: false, meta: null };
}

export async function readProject(projectId, timeoutMs = 3000) {
  const id = normalizeProjectId(projectId);
  if (!id) return { notFoundOnDisk: true };
  return connectPost(LS_SVC, 'ReadProject', { id }, timeoutMs);
}

/**
 * Synchronously resolves Antigravity Project metadata (disk-first + mtime:size cache + warm LS cache)
 * without dialing LS RPCs or touching `getStateDir()`.
 */
export function getProjectMetadataSync(projectId, options = {}) {
  const {
    forceRefresh = false,
    allowCachedOnly = false,
    allowDiskFallback = true,
    allowCachedLsFallback = true,
    env = process.env,
    homeDir = homedir(),
    projectsDir = '',
  } = options || {};

  const id = normalizeProjectId(projectId);
  const emptyMeta = {
    ok: false,
    id: '',
    name: '',
    source: '',
    found: false,
    notFound: false,
    isWorkspaceOnly: false,
    folderUris: [],
  };
  if (!id) return emptyMeta;

  const nowMs = Date.now();
  const cleanProjectsDir = String(projectsDir || '').trim();
  const diskPath = allowDiskFallback
    ? getProjectConfigFilePath(id, env, homeDir, cleanProjectsDir)
    : '';
  const diskStamp = diskPath ? readProjectDiskStamp(diskPath) : '-';

  if (diskPath) {
    const diskHit = readProjectDiskMetaCached(id, diskPath, diskStamp, nowMs, {
      forceRefresh,
      allowCachedOnly,
    });
    if (diskHit.hit && diskHit.meta) {
      return diskHit.meta;
    }
  }

  if (allowCachedLsFallback && !forceRefresh) {
    const geminiDirKey = cleanProjectsDir
      ? `projectsDir:${resolve(cleanProjectsDir)}`
      : getGeminiDir(env, homeDir);
    const usingDefaultEnv = env === process.env && homeDir === homedir() && !cleanProjectsDir;
    const envAddr = usingDefaultEnv
      ? String(env?.ANTIGRAVITY_LS_ADDRESS || lsEndpointMemCache.endpoint?.address || '').trim()
      : '';
    const suffix = `|${geminiDirKey}|${id}`;
    if (envAddr) {
      const exact = projectMetaCache.get(`${envAddr}${suffix}`);
      if (exact && exact.expiresAt > nowMs && exact.diskStamp === diskStamp && exact.meta?.found) {
        return exact.meta;
      }
    } else {
      const emptyEpEntry = projectMetaCache.get(suffix);
      if (
        emptyEpEntry &&
        emptyEpEntry.expiresAt > nowMs &&
        emptyEpEntry.diskStamp === diskStamp &&
        emptyEpEntry.meta?.found
      ) {
        return emptyEpEntry.meta;
      }
    }
  }

  return { ...emptyMeta, id };
}

/**
 * Resolves Antigravity Project metadata for `projectId` with local disk priority + TTL caching.
 * Primary source (disk-first): `<geminiDir>/config/projects/<projectId>.json` & in-memory TTL cache.
 * Fallback / explicit `preferLs`: `exa.language_server_pb.LanguageServerService/ReadProject` (`{ id }`),
 * with single-flight coalescing and exponential failure negative caching.
 * Never throws; returns empty `name` when outside a project or metadata is unavailable.
 */
export async function getProjectMetadata(projectId, options = {}) {
  const {
    timeoutMs = 2500,
    forceRefresh = false,
    preferLs = false,
    allowCachedOnly = false,
    allowDiskFallback = true,
    env = process.env,
    homeDir = homedir(),
    projectsDir = '',
  } = options || {};

  const id = normalizeProjectId(projectId);
  const emptyMeta = {
    ok: false,
    id: '',
    name: '',
    source: '',
    found: false,
    notFound: false,
    isWorkspaceOnly: false,
    folderUris: [],
  };
  if (!id) return emptyMeta;

  const nowMs = Date.now();
  const cleanProjectsDir = String(projectsDir || '').trim();
  const usingDefaultEnv = env === process.env && homeDir === homedir() && !cleanProjectsDir;
  const ep = usingDefaultEnv ? resolveLsEndpoint() : null;
  const endpointKey = ep?.address || '';
  const geminiDir = cleanProjectsDir
    ? `projectsDir:${resolve(cleanProjectsDir)}`
    : getGeminiDir(env, homeDir);
  const cacheKey = `${endpointKey}|${geminiDir}|${id}`;
  const diskPath = allowDiskFallback
    ? getProjectConfigFilePath(id, env, homeDir, cleanProjectsDir)
    : '';
  const diskStamp = diskPath ? readProjectDiskStamp(diskPath) : '-';

  const cached = projectMetaCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > nowMs && cached.diskStamp === diskStamp) {
    if (!(preferLs && cached.meta?.source === 'disk')) {
      return cached.meta;
    }
  }
  if (allowCachedOnly) {
    if (cached && cached.diskStamp === diskStamp) return cached.meta;
    if (!preferLs && diskPath) {
      const cachedDisk = readProjectDiskMetaCached(id, diskPath, diskStamp, nowMs, {
        allowCachedOnly: true,
      });
      if (cachedDisk.hit && cachedDisk.meta) return cachedDisk.meta;
    }
    return { ...emptyMeta, id };
  }

  // Disk-first: avoid dialing ReadProject across 6 concurrent cold windows when disk JSON exists.
  if (!forceRefresh && !preferLs && allowDiskFallback && diskPath) {
    const diskHit = readProjectDiskMetaCached(id, diskPath, diskStamp, nowMs, { forceRefresh });
    if (diskHit.hit && diskHit.meta) {
      const meta = diskHit.meta;
      setProjectMetaCacheEntry(cacheKey, {
        expiresAt: nowMs + (meta.name ? PROJECT_META_TTL_MS : PROJECT_META_FAIL_TTL_MS),
        diskStamp,
        failCount: 0,
        meta,
      });
      return meta;
    }
  }

  if (!forceRefresh) {
    const existingFlight = projectMetaInFlight.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const flight = (async () => {
    let lsNotFound = false;
    if (ep) {
      try {
        const res = await readProject(id, timeoutMs);
        if (!res?.notFoundOnDisk && res?.project && typeof res.project === 'object') {
          const name = extractProjectNameFromRecord(res.project, id);
          const meta = {
            ok: Boolean(name),
            id,
            name,
            source: 'ls',
            found: true,
            notFound: false,
            isWorkspaceOnly: Boolean(res.project.isWorkspaceOnly),
            folderUris: extractProjectFolderUris(res.project),
          };
          const latestDiskStampAfterLs = diskPath ? readProjectDiskStamp(diskPath) : '-';
          setProjectMetaCacheEntry(cacheKey, {
            expiresAt: Date.now() + (name ? PROJECT_META_TTL_MS : PROJECT_META_FAIL_TTL_MS),
            diskStamp: latestDiskStampAfterLs,
            failCount: 0,
            meta,
          });
          return meta;
        }
        if (res?.notFoundOnDisk) {
          lsNotFound = true;
        }
      } catch {
        // LS offline, busy, or ReadProject unsupported; fall through to local disk metadata
      }
    }

    const latestDiskStamp = diskPath ? readProjectDiskStamp(diskPath) : '-';
    if (allowDiskFallback && diskPath) {
      const diskHit = readProjectDiskMetaCached(id, diskPath, latestDiskStamp, Date.now(), {
        forceRefresh,
      });
      if (diskHit.hit && diskHit.meta) {
        const meta = diskHit.meta;
        setProjectMetaCacheEntry(cacheKey, {
          expiresAt: Date.now() + (meta.name ? PROJECT_META_TTL_MS : PROJECT_META_FAIL_TTL_MS),
          diskStamp: latestDiskStamp,
          failCount: 0,
          meta,
        });
        return meta;
      }
    }

    const prevFailCount = Number(projectMetaCache.get(cacheKey)?.failCount) || 0;
    const nextFailCount = lsNotFound ? 1 : prevFailCount + 1;
    const failTtl = Math.min(
      PROJECT_META_FAIL_MAX_TTL_MS,
      PROJECT_META_FAIL_TTL_MS * Math.pow(2, Math.max(0, nextFailCount - 1)),
    );
    const missMeta = {
      ok: false,
      id,
      name: '',
      source: '',
      found: false,
      notFound: lsNotFound,
      isWorkspaceOnly: false,
      folderUris: [],
    };
    setProjectMetaCacheEntry(cacheKey, {
      expiresAt: Date.now() + failTtl,
      diskStamp: latestDiskStamp,
      failCount: nextFailCount,
      meta: missMeta,
    });
    return missMeta;
  })().finally(() => {
    if (projectMetaInFlight.get(cacheKey) === flight) {
      projectMetaInFlight.delete(cacheKey);
    }
  });

  if (!forceRefresh) {
    projectMetaInFlight.set(cacheKey, flight);
  }
  return flight;
}

export async function resolveProjectName(projectId, options = {}) {
  const meta = await getProjectMetadata(projectId, options);
  return meta?.name || '';
}

const MODEL_REJECTION_EXCLUDE_RE =
  /timed\s*out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|EPIPE|ERR_ABORTED|ABORT_ERR|AbortError|\b(?:deadline_exceeded|canceled|cancelled|aborted|unavailable|resource_exhausted|unauthenticated|permission_denied|unimplemented)\b|\bHTTP\s+(?:401|403|408|429|501|502|503|504)\b|not\s+available\s+yet|404\s+page\s+not\s+found/i;
const MODEL_REJECTION_SCOPE_ONLY_RE =
  /\b(?:project|environment|workspace)(?:Id)?\b[^\r\n]{0,60}\b(?:not\s+found|invalid(?![_-]argument)|unknown|missing)\b|\b(?:not\s+found|invalid(?![_-]argument)|unknown)\s+(?:project|environment|workspace)\b/i;
const MODEL_REJECTION_HTTP_RE = /\bHTTP\s+(?:400|404|422)\b/i;
const MODEL_REJECTION_CONNECT_RE =
  /\b(?:invalid_argument|unrecognized\s+enum|failed_precondition|out_of_range)\b|\b(?:invalid(?![_-]argument)|unsupported|unknown|unrecognized|not\s+found|not\s+allowed|not\s+available|cannot\s+resolve|failed\s+to\s+resolve|disallowed|forbidden|rejected)\b[^\r\n]{0,80}\b(?:model|planModel|requestedModel|modelOrAlias|enum|alias|slug|variant)\b|\b(?:model|planModel|requestedModel|modelOrAlias|enum|alias|slug|variant)\b[^\r\n]{0,80}\b(?:invalid(?![_-]argument)|unsupported|unknown|unrecognized|not\s+found|not\s+allowed|not\s+available|cannot\s+resolve|failed\s+to\s+resolve|disallowed|forbidden|rejected)\b/i;

const TRANSPORT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'EPIPE',
  'ERR_ABORTED',
  'ABORT_ERR',
]);

const CONNECT_NON_FIELD_TRANSPORT_CODES = new Set([
  'deadline_exceeded',
  'canceled',
  'cancelled',
  'aborted',
  'unavailable',
  'resource_exhausted',
  'unauthenticated',
  'permission_denied',
  'unimplemented',
]);

function extractConnectErrorParts(err) {
  const rawMsg = String(err?.message || err || '').trim();
  const httpMatch = rawMsg.match(/\bHTTP\s+(\d{3})\b/i);
  const httpStatus = httpMatch ? Number(httpMatch[1]) : 0;
  let connectCode = '';
  let errorText = rawMsg;

  const jsonStart = rawMsg.indexOf('{');
  if (jsonStart !== -1) {
    const candidate = rawMsg.slice(jsonStart).trim();
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        connectCode = String(parsed.code || '').trim().toLowerCase();
        const extractedMsg = String(parsed.message ?? parsed.error ?? parsed.detail ?? '').trim();
        errorText = extractedMsg || rawMsg.slice(0, jsonStart).trim();
      }
    } catch {
      const codePropMatch = candidate.match(/"code"\s*:\s*"([^"]+)"/i);
      if (codePropMatch) connectCode = String(codePropMatch[1]).trim().toLowerCase();
      const msgPropMatch = candidate.match(/"message"\s*:\s*"([^"]*)/i);
      if (msgPropMatch) {
        errorText = msgPropMatch[1].trim();
      }
    }
  }

  return { rawMsg, httpStatus, connectCode, errorText };
}

function isTransportOrAuthError(err) {
  if (!err) return false;
  if (String(err.name || '').trim() === 'AbortError') return true;
  const code = String(err.code || '').trim().toUpperCase();
  if (TRANSPORT_ERROR_CODES.has(code)) {
    return true;
  }
  const { rawMsg, connectCode, errorText } = extractConnectErrorParts(err);
  if (!rawMsg) return true;
  if (CONNECT_NON_FIELD_TRANSPORT_CODES.has(connectCode)) {
    return true;
  }
  return MODEL_REJECTION_EXCLUDE_RE.test(rawMsg) || MODEL_REJECTION_EXCLUDE_RE.test(errorText);
}

/**
 * Classifies whether a CreateConversation error reflects a rejected model/enum argument
 * (safe to fall back to empty CreateConversation + SendUserCascadeMessage) rather than a
 * network timeout, auth failure, missing route, or invalid project/environment scope.
 */
export function isModelRejectionError(err) {
  if (isTransportOrAuthError(err)) return false;
  const { rawMsg, httpStatus, connectCode, errorText } = extractConnectErrorParts(err);
  if (
    MODEL_REJECTION_SCOPE_ONLY_RE.test(errorText) &&
    !/\b(?:model|planModel|requestedModel|modelOrAlias|enum)\b/i.test(errorText)
  ) {
    return false;
  }
  if (httpStatus === 400 || httpStatus === 404 || httpStatus === 422) {
    return true;
  }
  if (
    httpStatus === 500 &&
    /\b(?:model|enum|resolveProductAPIModel|unrecognized)\b/i.test(errorText)
  ) {
    return true;
  }
  if (
    connectCode === 'invalid_argument' ||
    connectCode === 'failed_precondition' ||
    connectCode === 'out_of_range'
  ) {
    return true;
  }
  return MODEL_REJECTION_HTTP_RE.test(rawMsg) || MODEL_REJECTION_CONNECT_RE.test(errorText);
}

const EXPLICIT_EMPTY_PROMPT_ERR_RE =
  /\b(?:prompt|items?|initialUserMessage)\b[^\r\n]{0,80}\b(?:required|empty|non[-_\s]?empty|missing|invalid(?![_-]argument)|blank|must\s+not|cannot\s+be|expected)\b|\b(?:required|empty|non[-_\s]?empty|missing|invalid(?![_-]argument)|blank|must\s+provide|need(?:s)?\s+a?)\b[^\r\n]{0,80}\b(?:prompt|items?|initialUserMessage)\b/i;
const EXPLICIT_MODEL_ERR_FOR_PROMPT_RE =
  /\b(?:model|planModel|requestedModel|modelOrAlias|enum|alias|slug|variant)\b[^\r\n]{0,60}\b(?:invalid(?![_-]argument)|unsupported|unknown|unrecognized|not\s+found|rejected|not\s+supported|not\s+allowed|not\s+available|cannot\s+resolve|failed\s+to\s+resolve)\b|\b(?:invalid(?![_-]argument)|unsupported|unknown|unrecognized|not\s+found|rejected|not\s+supported|not\s+allowed|not\s+available|cannot\s+resolve|failed\s+to\s+resolve)\b[^\r\n]{0,60}\b(?:model|planModel|requestedModel|modelOrAlias|enum|alias|slug|variant)\b/i;

/**
 * Returns true when CreateConversation explicitly rejected an empty `prompt` field.
 */
export function isExplicitEmptyPromptRejectionError(err) {
  if (isTransportOrAuthError(err)) return false;
  const { errorText } = extractConnectErrorParts(err);
  return Boolean(errorText && EXPLICIT_EMPTY_PROMPT_ERR_RE.test(errorText));
}

/**
 * Classifies whether a CreateConversation(promptText: '') failure is safe to fall back
 * to CreateConversation(promptText: fullPrompt) without masking auth/network/scope/model failures.
 */
export function isEmptyPromptRejectionError(err) {
  if (isTransportOrAuthError(err)) return false;
  const { httpStatus, connectCode, errorText } = extractConnectErrorParts(err);
  if (!errorText && !httpStatus && !connectCode) return false;
  if (EXPLICIT_EMPTY_PROMPT_ERR_RE.test(errorText)) return true;
  if (MODEL_REJECTION_SCOPE_ONLY_RE.test(errorText)) return false;
  if (EXPLICIT_MODEL_ERR_FOR_PROMPT_RE.test(errorText)) return false;
  if (connectCode === 'invalid_argument' || connectCode === 'failed_precondition') return true;
  if (httpStatus === 400 || httpStatus === 422) return true;
  return /\b(?:invalid_argument|invalid\s+argument|failed_precondition)\b/i.test(errorText);
}

function toWorkspaceFileUri(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^file:/i.test(s)) return s;
  try {
    return pathToFileURL(resolve(s)).href;
  } catch {
    return '';
  }
}

function normalizeWorkspaceUrisInput(workspacePath, workspaceUris) {
  const out = [];
  const seen = new Set();
  const push = (val) => {
    const uri = toWorkspaceFileUri(val);
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      out.push(uri);
    }
  };
  if (Array.isArray(workspaceUris)) {
    for (const item of workspaceUris) push(item);
  }
  if (workspacePath) push(workspacePath);
  return out;
}

const UNKNOWN_CREATE_CONV_OPTIONAL_FIELD_RE =
  /(?:(?:unknown\s+field|cannot\s+find\s+field|no\s+field\s+named|invalid\s+field|unmarshal|field[^\r\n]*not\s+found)[^\r\n]*(?:workspaceUris|conversationGroupId)|(?:workspaceUris|conversationGroupId)[^\r\n]*(?:is\s+unknown|unknown(?:\s+field)?|cannot\s+find\s+field|not\s+found|invalid\s+field))/i;

export async function createConversation({
  projectId,
  environmentId,
  workspacePath,
  workspaceUris,
  conversationGroupId,
  title,
  model,
  tags,
  promptText,
}) {
  const resolvedWorkspaceUris = normalizeWorkspaceUrisInput(workspacePath, workspaceUris);
  const cleanGroupId = String(conversationGroupId || '').trim();
  const buildBody = ({
    includeProject = true,
    includeWorkspaceUris = true,
    includeGroupId = true,
  } = {}) => {
    const body = {};
    if (includeProject && projectId && projectId !== 'outside-of-project') {
      body.projectId = projectId;
      if (environmentId) body.environmentId = environmentId;
    }
    if (includeWorkspaceUris && resolvedWorkspaceUris.length > 0) {
      body.workspaceUris = resolvedWorkspaceUris;
    }
    if (includeGroupId && cleanGroupId) {
      body.conversationGroupId = cleanGroupId;
    }
    if (title) body.title = title;
    if (model) body.model = model;
    if (Array.isArray(tags) && tags.length > 0) body.tags = tags;
    if (promptText) body.prompt = [{ text: promptText }];
    return body;
  };

  try {
    const res = await connectPost(
      CONV_SVC,
      'CreateConversation',
      buildBody({ includeProject: true, includeWorkspaceUris: true, includeGroupId: true }),
      15000,
    );
    return res.conversation || res;
  } catch (err) {
    if (isTransportOrAuthError(err) || (model && !isTierAlias(model) && isModelRejectionError(err))) {
      throw err;
    }
    const errMsg = String(err?.message || '');
    const hasOptionalFields = resolvedWorkspaceUris.length > 0 || Boolean(cleanGroupId);
    const canRetryWithoutProject = Boolean(projectId && projectId !== 'outside-of-project');

    if (hasOptionalFields && UNKNOWN_CREATE_CONV_OPTIONAL_FIELD_RE.test(errMsg)) {
      try {
        const retryRes = await connectPost(
          CONV_SVC,
          'CreateConversation',
          buildBody({ includeProject: true, includeWorkspaceUris: false, includeGroupId: false }),
          15000,
        );
        return retryRes.conversation || retryRes;
      } catch (retryErr) {
        if (
          canRetryWithoutProject &&
          !isTransportOrAuthError(retryErr) &&
          !(model && !isTierAlias(model) && isModelRejectionError(retryErr))
        ) {
          const fallbackRes = await connectPost(
            CONV_SVC,
            'CreateConversation',
            buildBody({ includeProject: false, includeWorkspaceUris: false, includeGroupId: false }),
            15000,
          );
          return fallbackRes.conversation || fallbackRes;
        }
        throw retryErr;
      }
    }

    if (canRetryWithoutProject) {
      try {
        const retryRes = await connectPost(
          CONV_SVC,
          'CreateConversation',
          buildBody({ includeProject: false, includeWorkspaceUris: true, includeGroupId: true }),
          15000,
        );
        return retryRes.conversation || retryRes;
      } catch (retryErr) {
        if (
          hasOptionalFields &&
          !isTransportOrAuthError(retryErr) &&
          UNKNOWN_CREATE_CONV_OPTIONAL_FIELD_RE.test(String(retryErr?.message || ''))
        ) {
          const fallbackRes = await connectPost(
            CONV_SVC,
            'CreateConversation',
            buildBody({ includeProject: false, includeWorkspaceUris: false, includeGroupId: false }),
            15000,
          );
          return fallbackRes.conversation || fallbackRes;
        }
        throw retryErr;
      }
    }
    throw err;
  }
}

export async function getConversation(conversationId, timeoutMs = 6000, options = {}) {
  return connectPost(CONV_SVC, 'GetConversation', { conversationId }, timeoutMs, options);
}

export async function listConversations(params = {}, options = {}) {
  const opts = typeof options === 'number' ? { timeoutMs: options } : options || {};
  const rawTimeout = opts.timeoutMs;
  const effectiveTimeoutMs =
    Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0
      ? Math.max(50, Number(rawTimeout))
      : LIST_CONVERSATIONS_DEFAULT_TIMEOUT_MS;
  const postOpts = {};
  if (opts.signal) postOpts.signal = opts.signal;
  if (opts.endpoint) postOpts.endpoint = opts.endpoint;
  return connectPost(CONV_SVC, 'ListConversations', params, effectiveTimeoutMs, postOpts);
}

export async function updateConversation(conversationId, annotations) {
  return connectPost(CONV_SVC, 'UpdateConversation', { conversationId, annotations }, 6000);
}

export async function deleteConversation(conversationId) {
  return connectPost(CONV_SVC, 'DeleteConversation', { conversationId }, 6000);
}

/**
 * Extracts the latest concrete model metadata from GetCascadeTrajectoryGeneratorMetadata output.
 * Walks backwards so mid-thread model switches win while non-chat generator entries are skipped.
 */
export function extractModelInfoFromGeneratorMetadata(res) {
  const list = Array.isArray(res?.generatorMetadata) ? res.generatorMetadata : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const chat = list[i]?.chatModel;
    if (!chat || typeof chat !== 'object') continue;
    const displayName = sanitizeModelDisplayText(chat.modelDisplayName || '');
    const responseModel = String(chat.responseModel || '').trim();
    const modelEnum =
      [chat.model, chat.usage?.model, chat.customMetadata?.model_enum]
        .map((v) => String(v || '').trim())
        .find((v) => isConcreteModelEnum(v)) || '';
    if (displayName || responseModel || modelEnum) {
      return { displayName, responseModel, modelEnum };
    }
  }
  return null;
}

function toNonNegInt(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function round1(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

/**
 * Parses a Protobuf Duration string (e.g. `"5.484060200s"`), `{ seconds, nanos }` object,
 * or numeric milliseconds into non-negative integer milliseconds (returns `0` on invalid input).
 */
export function parseProtoDurationMs(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? Math.round(val) : 0;
  }
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return 0;
    const msMatch = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*ms$/i.exec(s);
    if (msMatch) {
      const n = Number(msMatch[1]);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    }
    const secMatch = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*s$/i.exec(s);
    if (secMatch) {
      const sec = Number(secMatch[1]);
      return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
    }
    const numMatch = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.exec(s);
    if (numMatch) {
      const n = Number(numMatch[1]);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    }
    return 0;
  }
  if (typeof val === 'object' && !Array.isArray(val) && ('seconds' in val || 'nanos' in val)) {
    const sec = val.seconds === undefined || val.seconds === null || val.seconds === '' ? 0 : Number(val.seconds);
    const nanos = val.nanos === undefined || val.nanos === null || val.nanos === '' ? 0 : Number(val.nanos);
    if (!Number.isFinite(sec) || !Number.isFinite(nanos)) return 0;
    const ms = sec * 1000 + nanos / 1e6;
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
  }
  return 0;
}

const TOKEN_BREAKDOWN_KEY_MAP = Object.freeze({
  TOKEN_TYPE_CHAT_MESSAGES: 'chat_messages',
  TOKEN_TYPE_SYSTEM_PROMPT: 'system_prompt',
  TOKEN_TYPE_TOOLS: 'tools',
  TOKEN_TYPE_SUBAGENTS: 'subagents',
  TOKEN_TYPE_SKILLS: 'skills',
  TOKEN_TYPE_RULES: 'rules',
  TOKEN_TYPE_PLUGINS: 'plugins',
  TOKEN_TYPE_MCP_TOOLS: 'mcp_tools',
});

const TOKEN_BREAKDOWN_DEFAULT_NAMES = Object.freeze({
  chat_messages: 'Chat Messages',
  system_prompt: 'System Prompt',
  tools: 'Tools',
  subagents: 'Subagents',
  skills: 'Skills',
  rules: 'Rules',
  plugins: 'Plugins',
  mcp_tools: 'MCP Tools',
  other: 'Other',
});

const CONTEXT_DETAIL_CHILDREN_TOP_N = 12;
const SPEED_MIN_STREAMING_SEC = 0.25;
const SPEED_MIN_OUTPUT_TOKENS = 32;
const CONTEXT_DETAIL_CACHE_TTL_MS = 4000;
const CONTEXT_DETAIL_CACHE_MAX = 64;
const contextDetailCache = new Map();

export function resetThreadContextDetailCache() {
  contextDetailCache.clear();
}

function normalizeUsageModelKey(chat) {
  const raw = String(chat?.modelDisplayName || chat?.responseModel || chat?.model || '').trim();
  if (!raw) return '_default';
  return raw.replace(/\s*\([^)]*\)\s*/g, ' ').trim().toLowerCase() || '_default';
}

function getGeneratorMetadataList(res) {
  if (Array.isArray(res)) return res;
  if (Array.isArray(res?.generatorMetadata)) return res.generatorMetadata;
  return [];
}

function analyzeGeneratorMetadata(res) {
  const list = getGeneratorMetadataList(res);
  if (list.length === 0) return null;

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let totalThinkingOutputTokens = 0;
  let totalResponseOutputTokens = 0;
  let contextTokens = 0;
  let compactLimit = 0;
  let estimatedTokensUsed = 0;
  let lastInputTokens = 0;
  let lastCacheReadTokens = 0;
  let lastOutputTokens = 0;
  let thinkingOutputTokens = 0;
  let responseOutputTokens = 0;
  let lastContextBasis = 'none';
  let truncationReason = '';
  let dropCompacts = 0;
  let latestTtftMs = 0;
  let latestStreamingMs = 0;
  let lastBreakdownRaw = null;
  let lastBreakdownMaxTokens = 0;
  const validSpeedSamples = [];
  const checkpointIndices = new Set();
  const prevUsedByModel = new Map();

  for (let i = 0; i < list.length; i++) {
    const chat = list[i]?.chatModel;
    if (!chat || typeof chat !== 'object') continue;

    const u = chat.usage && typeof chat.usage === 'object' ? chat.usage : {};
    const inp = toNonNegInt(u.inputTokens);
    const out = toNonNegInt(u.outputTokens);
    const cache = toNonNegInt(u.cacheReadTokens);
    const thinkOut = toNonNegInt(u.thinkingOutputTokens);
    const respOut = toNonNegInt(u.responseOutputTokens);

    inputTokens += inp;
    outputTokens += out;
    cacheReadTokens += cache;
    totalThinkingOutputTokens += thinkOut;
    totalResponseOutputTokens += respOut;

    const startMeta =
      chat.chatStartMetadata && typeof chat.chatStartMetadata === 'object'
        ? chat.chatStartMetadata
        : null;
    const cpRaw = startMeta?.checkpointIndex;
    const cpIdx = cpRaw !== undefined && cpRaw !== null && cpRaw !== '' ? Number(cpRaw) : -1;
    if (Number.isInteger(cpIdx) && cpIdx >= 0) {
      checkpointIndices.add(cpIdx);
    }

    const ctxMeta =
      startMeta?.contextWindowMetadata && typeof startMeta.contextWindowMetadata === 'object'
        ? startMeta.contextWindowMetadata
        : null;
    const reportedMax = toNonNegInt(ctxMeta?.maxContextTokens);
    if (reportedMax > 0) {
      compactLimit = reportedMax;
    }

    const estimatedUsed = toNonNegInt(ctxMeta?.estimatedTokensUsed);
    if (estimatedUsed > 0) {
      estimatedTokensUsed = estimatedUsed;
    }
    if (ctxMeta) {
      truncationReason = sanitizeModelDisplayText(
        ctxMeta.truncationReason || startMeta?.truncationReason || '',
      );
    }

    const providerInput = inp + cache;
    const used = providerInput > 0 ? providerInput : estimatedUsed;
    if (providerInput > 0) {
      lastInputTokens = inp;
      lastCacheReadTokens = cache;
      lastContextBasis = 'reported';
    } else if (estimatedUsed > 0) {
      lastInputTokens = 0;
      lastCacheReadTokens = 0;
      lastContextBasis = 'estimated';
    }

    if (used > 0) {
      const modelKey = normalizeUsageModelKey(chat);
      const prevUsed = prevUsedByModel.get(modelKey) || 0;
      if (prevUsed > 0 && used < prevUsed * 0.72 && prevUsed - used > 30000) {
        dropCompacts++;
      }
      prevUsedByModel.set(modelKey, used);
      contextTokens = used;
    }

    if (out > 0 || thinkOut > 0 || respOut > 0) {
      lastOutputTokens = out || thinkOut + respOut;
      thinkingOutputTokens = thinkOut;
      responseOutputTokens = respOut;
    }

    const ttftMs = parseProtoDurationMs(chat.timeToFirstToken ?? u.timeToFirstToken);
    const streamingMs = parseProtoDurationMs(chat.streamingDuration ?? u.streamingDuration);
    if (ttftMs > 0) latestTtftMs = ttftMs;
    if (streamingMs > 0) latestStreamingMs = streamingMs;

    const streamingSec = streamingMs / 1000;
    const sampleOut = out || thinkOut + respOut;
    if (streamingSec >= SPEED_MIN_STREAMING_SEC && sampleOut >= SPEED_MIN_OUTPUT_TOKENS) {
      validSpeedSamples.push({ out: sampleOut, sec: streamingSec });
    }

    const tbRaw = ctxMeta?.tokenBreakdown;
    const tbGroups = Array.isArray(tbRaw)
      ? tbRaw
      : Array.isArray(tbRaw?.groups)
        ? tbRaw.groups
        : null;
    if (tbGroups && tbGroups.length > 0) {
      lastBreakdownRaw = tbRaw;
      lastBreakdownMaxTokens = reportedMax || compactLimit;
    }
  }

  const speedSampleCount = validSpeedSamples.length;
  let latestTokPerSec = 0;
  let windowTokPerSec = 0;
  let avgTokPerSec = 0;
  if (speedSampleCount > 0) {
    const lastSample = validSpeedSamples[speedSampleCount - 1];
    latestTokPerSec = round1(lastSample.out / lastSample.sec);

    const winSamples = validSpeedSamples.slice(-3);
    const winOut = winSamples.reduce((acc, s) => acc + s.out, 0);
    const winSec = winSamples.reduce((acc, s) => acc + s.sec, 0);
    windowTokPerSec = winSec > 0 ? round1(winOut / winSec) : latestTokPerSec;

    const allOut = validSpeedSamples.reduce((acc, s) => acc + s.out, 0);
    const allSec = validSpeedSamples.reduce((acc, s) => acc + s.sec, 0);
    avgTokPerSec = allSec > 0 ? round1(allOut / allSec) : latestTokPerSec;
  }

  const totalTokens = inputTokens + cacheReadTokens + outputTokens;
  const compactCount = Math.max(checkpointIndices.size, dropCompacts);
  const compactPercent =
    compactLimit > 0
      ? Math.min(100, Math.max(0, Math.round((contextTokens / compactLimit) * 100)))
      : null;

  return {
    listLength: list.length,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalThinkingOutputTokens,
    totalResponseOutputTokens,
    contextTokens,
    compactLimit,
    compactPercent,
    compactCount,
    estimatedTokensUsed,
    lastInputTokens,
    lastCacheReadTokens,
    lastOutputTokens,
    thinkingOutputTokens,
    responseOutputTokens,
    lastContextBasis,
    truncationReason,
    latestTokPerSec,
    windowTokPerSec,
    avgTokPerSec,
    latestTtftMs,
    latestStreamingMs,
    speedSampleCount,
    lastBreakdownRaw,
    lastBreakdownMaxTokens,
  };
}

/**
 * Extracts cumulative token usage, current context window occupancy, compact limit,
 * compaction count, and lightweight generation speed/split scalars from
 * GetCascadeTrajectoryGeneratorMetadata output (never includes tokenBreakdown or children).
 */
export function extractUsageFromGeneratorMetadata(res) {
  const analyzed = analyzeGeneratorMetadata(res);
  if (!analyzed) return null;
  if (analyzed.totalTokens <= 0 && analyzed.contextTokens <= 0) {
    return null;
  }

  return {
    totalTokens: analyzed.totalTokens,
    inputTokens: analyzed.inputTokens,
    outputTokens: analyzed.outputTokens,
    cacheReadTokens: analyzed.cacheReadTokens,
    contextTokens: analyzed.contextTokens,
    compactLimit: analyzed.compactLimit,
    compactPercent: analyzed.compactPercent,
    compactCount: analyzed.compactCount,
    estimatedTokensUsed: analyzed.estimatedTokensUsed,
    lastInputTokens: analyzed.lastInputTokens,
    lastCacheReadTokens: analyzed.lastCacheReadTokens,
    lastOutputTokens: analyzed.lastOutputTokens,
    thinkingOutputTokens: analyzed.thinkingOutputTokens,
    responseOutputTokens: analyzed.responseOutputTokens,
    totalThinkingOutputTokens: analyzed.totalThinkingOutputTokens,
    latestTokPerSec: analyzed.latestTokPerSec,
    windowTokPerSec: analyzed.windowTokPerSec,
    avgTokPerSec: analyzed.avgTokPerSec,
    latestTtftMs: analyzed.latestTtftMs,
    latestStreamingMs: analyzed.latestStreamingMs,
    speedSampleCount: analyzed.speedSampleCount,
    source: 'ls',
  };
}

/**
 * Extracts the normalized on-demand context detail payload (9-group `tokenBreakdown`,
 * `turnSplit`, `totals`, and `speed`) from GetCascadeTrajectoryGeneratorMetadata output.
 */
export function extractContextDetailFromGeneratorMetadata(generatorMetadata, { modelName = '' } = {}) {
  const list = getGeneratorMetadataList(generatorMetadata);
  const info = extractModelInfoFromGeneratorMetadata({ generatorMetadata: list });
  const resolvedModelName =
    sanitizeModelDisplayText(modelName || '') ||
    sanitizeModelDisplayText(info?.displayName || '') ||
    info?.responseModel ||
    info?.modelEnum ||
    '';

  const analyzed = analyzeGeneratorMetadata({ generatorMetadata: list });
  if (!analyzed) {
    return {
      modelName: resolvedModelName,
      context: {
        usedTokens: 0,
        estimatedTokensUsed: 0,
        maxTokens: 0,
        percent: null,
        remainingTokens: 0,
        remainingPercent: null,
        compactCount: 0,
        truncationReason: '',
        basis: 'none',
      },
      turnSplit: {
        cacheReadTokens: 0,
        cacheReadPercent: null,
        newInputTokens: 0,
        newInputPercent: null,
        outputTokens: 0,
        thinkingOutputTokens: 0,
        responseOutputTokens: 0,
      },
      totals: {
        totalTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      },
      speed: {
        supported: false,
        latestTokPerSec: 0,
        avgTokPerSec: 0,
        windowTokPerSec: 0,
        latestTtftMs: 0,
        latestStreamingMs: 0,
        sampleCount: 0,
      },
      breakdown: {
        supported: false,
        totalTokens: 0,
        groups: [],
      },
    };
  }

  const maxTokens = analyzed.compactLimit;
  const usedTokens = analyzed.contextTokens;
  const percent =
    maxTokens > 0 ? Math.min(100, Math.max(0, round1((usedTokens / maxTokens) * 100))) : null;
  const remainingTokens = maxTokens > 0 ? Math.max(0, maxTokens - usedTokens) : 0;
  const remainingPercent = percent !== null ? Math.max(0, round1(100 - percent)) : null;

  const turnInTotal = analyzed.lastCacheReadTokens + analyzed.lastInputTokens;
  const cacheReadPercent =
    turnInTotal > 0 ? round1((analyzed.lastCacheReadTokens / turnInTotal) * 100) : null;
  const newInputPercent =
    cacheReadPercent !== null ? Math.max(0, round1(100 - cacheReadPercent)) : null;

  const tbRaw = analyzed.lastBreakdownRaw;
  const rawGroups = Array.isArray(tbRaw)
    ? tbRaw
    : Array.isArray(tbRaw?.groups)
      ? tbRaw.groups
      : [];
  const rawBreakdownTotal = Array.isArray(tbRaw) ? 0 : toNonNegInt(tbRaw?.totalTokens);
  const sumGroupTokens = rawGroups.reduce(
    (acc, g) => acc + (g && typeof g === 'object' ? toNonNegInt(g.numTokens) : 0),
    0,
  );
  const breakdownTotal = rawBreakdownTotal > 0 ? rawBreakdownTotal : sumGroupTokens;
  const effectiveMaxForBreakdown = maxTokens > 0 ? maxTokens : analyzed.lastBreakdownMaxTokens;
  const groupPercentDenom = effectiveMaxForBreakdown > 0 ? effectiveMaxForBreakdown : breakdownTotal;

  const groups = rawGroups
    .filter((g) => g && typeof g === 'object')
    .map((g) => {
      const type = String(g.type || '').trim();
      const key = TOKEN_BREAKDOWN_KEY_MAP[type] || 'other';
      const name =
        sanitizeModelDisplayText(g.name || '') || TOKEN_BREAKDOWN_DEFAULT_NAMES[key] || 'Other';
      const source = sanitizeModelDisplayText(g.source || '');
      const numTokens = toNonNegInt(g.numTokens);
      const groupPercent = groupPercentDenom > 0 ? round1((numTokens / groupPercentDenom) * 100) : 0;
      const rawChildren = Array.isArray(g.children) ? g.children : [];
      const children = rawChildren
        .filter((c) => c && typeof c === 'object')
        .map((c) => ({
          name: sanitizeModelDisplayText(c.name || ''),
          numTokens: toNonNegInt(c.numTokens),
        }))
        .filter((c) => c.name || c.numTokens > 0)
        .sort((a, b) => b.numTokens - a.numTokens)
        .slice(0, CONTEXT_DETAIL_CHILDREN_TOP_N);
      return {
        key,
        type,
        name,
        source,
        numTokens,
        percent: groupPercent,
        children,
      };
    });

  return {
    modelName: resolvedModelName,
    context: {
      usedTokens,
      estimatedTokensUsed: analyzed.estimatedTokensUsed,
      maxTokens,
      percent,
      remainingTokens,
      remainingPercent,
      compactCount: analyzed.compactCount,
      truncationReason: analyzed.truncationReason,
      basis: analyzed.lastContextBasis,
    },
    turnSplit: {
      cacheReadTokens: analyzed.lastCacheReadTokens,
      cacheReadPercent,
      newInputTokens: analyzed.lastInputTokens,
      newInputPercent,
      outputTokens: analyzed.lastOutputTokens,
      thinkingOutputTokens: analyzed.thinkingOutputTokens,
      responseOutputTokens: analyzed.responseOutputTokens,
    },
    totals: {
      totalTokens: analyzed.totalTokens,
      inputTokens: analyzed.inputTokens,
      cacheReadTokens: analyzed.cacheReadTokens,
      outputTokens: analyzed.outputTokens,
      reasoningOutputTokens: analyzed.totalThinkingOutputTokens,
    },
    speed: {
      supported: analyzed.speedSampleCount > 0,
      latestTokPerSec: analyzed.latestTokPerSec,
      avgTokPerSec: analyzed.avgTokPerSec,
      windowTokPerSec: analyzed.windowTokPerSec,
      latestTtftMs: analyzed.latestTtftMs,
      latestStreamingMs: analyzed.latestStreamingMs,
      sampleCount: analyzed.speedSampleCount,
    },
    breakdown: {
      supported: groups.length > 0,
      totalTokens: groups.length > 0 ? breakdownTotal : 0,
      groups,
    },
  };
}

export async function getCascadeTrajectoryGeneratorMetadata(cascadeId, timeoutMs = 4000) {
  if (!cascadeId) return { generatorMetadata: [] };
  return connectPost(
    LS_SVC,
    'GetCascadeTrajectoryGeneratorMetadata',
    { cascadeId },
    timeoutMs,
  );
}

/**
 * Fetches on-demand context window breakdown, turn split, and generation speed telemetry
 * for a cascade conversation with a bounded 64-entry 4000ms TTL LRU cache.
 */
export async function getThreadContextDetail(
  cascadeId,
  { modelName = '', scopeKey = '', timeoutMs = 4000, forceRefresh = false, nowFn = Date.now } = {},
) {
  const convId = String(cascadeId || '').trim();
  if (!convId) {
    return { ok: false, hasMetadata: false, info: null, usage: null, detail: null, count: 0 };
  }

  const endpoint = resolveLsEndpoint();
  if (!endpoint) {
    return { ok: false, hasMetadata: false, info: null, usage: null, detail: null, count: 0 };
  }

  const endpointAddress = String(endpoint.address || '').trim();
  const endpointPort = extractPortFromAddress(endpointAddress);
  const cleanScopeKey = String(scopeKey || '').trim();
  const lsSig = `${getAppDataDir()}|${endpointAddress}|${endpointPort}|${cleanScopeKey}|${convId}`;
  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();

  if (!forceRefresh) {
    const cached = contextDetailCache.get(lsSig);
    if (cached && cached.expiresAt > nowMs) {
      contextDetailCache.delete(lsSig);
      contextDetailCache.set(lsSig, cached);
      const overrideName = sanitizeModelDisplayText(modelName || '');
      return {
        ok: true,
        hasMetadata: cached.hasMetadata,
        cacheHit: true,
        count: cached.count,
        info: cached.info ? { ...cached.info } : null,
        usage: cached.usage ? { ...cached.usage } : null,
        detail: {
          ...cached.detail,
          modelName: overrideName || cached.detail.modelName,
        },
        updatedAt: cached.updatedAt,
      };
    }
    if (cached) contextDetailCache.delete(lsSig);
  }

  try {
    const res = await getCascadeTrajectoryGeneratorMetadata(convId, timeoutMs);
    const list = getGeneratorMetadataList(res);
    const info = extractModelInfoFromGeneratorMetadata({ generatorMetadata: list });
    const usage = extractUsageFromGeneratorMetadata({ generatorMetadata: list });
    const baseDetail = extractContextDetailFromGeneratorMetadata({ generatorMetadata: list });
    const hasMetadata = Boolean(
      usage ||
        baseDetail.breakdown.supported ||
        baseDetail.context.usedTokens > 0 ||
        baseDetail.totals.totalTokens > 0 ||
        baseDetail.speed.sampleCount > 0,
    );
    const updatedAt = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();

    if (hasMetadata) {
      if (contextDetailCache.has(lsSig)) contextDetailCache.delete(lsSig);
      contextDetailCache.set(lsSig, {
        hasMetadata,
        count: list.length,
        info,
        usage,
        detail: baseDetail,
        updatedAt,
        expiresAt: (Number.isFinite(nowMs) ? nowMs : Date.now()) + CONTEXT_DETAIL_CACHE_TTL_MS,
      });
      while (contextDetailCache.size > CONTEXT_DETAIL_CACHE_MAX) {
        const oldest = contextDetailCache.keys().next().value;
        if (oldest === undefined) break;
        contextDetailCache.delete(oldest);
      }
    }

    const overrideName = sanitizeModelDisplayText(modelName || '');
    return {
      ok: true,
      hasMetadata,
      cacheHit: false,
      count: list.length,
      info,
      usage,
      detail: {
        ...baseDetail,
        modelName: overrideName || baseDetail.modelName,
      },
      updatedAt,
    };
  } catch {
    return { ok: false, hasMetadata: false, info: null, usage: null, detail: null, count: 0 };
  }
}

/**
 * Safely fetches the latest generator model & usage metadata for a conversation without throwing on
 * offline/busy LS instances. Distinguishes `{ ok: true }` from `{ ok: false }` for caching.
 */
export async function getThreadGeneratorModel(cascadeId, timeoutMs = 4000) {
  if (!cascadeId) return { ok: false, info: null, usage: null, count: 0 };
  try {
    const res = await getCascadeTrajectoryGeneratorMetadata(cascadeId, timeoutMs);
    const list = Array.isArray(res?.generatorMetadata) ? res.generatorMetadata : [];
    return {
      ok: true,
      info: extractModelInfoFromGeneratorMetadata(res),
      usage: extractUsageFromGeneratorMetadata(res),
      count: list.length,
    };
  } catch {
    return { ok: false, info: null, usage: null, count: 0 };
  }
}

/** Builds an enum/modelId -> label lookup from GetCascadeModelConfigData output. */
export function buildModelConfigLookup(data) {
  const byEnum = new Map();
  const byId = new Map();
  const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
  for (const cfg of configs) {
    const label = sanitizeModelDisplayText(cfg?.label || '');
    if (!label) continue;
    const rawModelEnum = String(cfg?.modelOrAlias?.model || '').trim();
    const modelEnum = isConcreteModelEnum(rawModelEnum) ? rawModelEnum : '';
    if (modelEnum) byEnum.set(modelEnum, label);
    const modelId = String(cfg?.modelId || cfg?.id || '').trim().toLowerCase();
    if (modelId) {
      byId.set(modelId, label);
      byId.set(modelId.replace(/-tiered-/g, '-'), label);
    }
  }
  return { byEnum, byId };
}

/** Resolves a model enum or slug against a prebuilt GetCascadeModelConfigData lookup. */
export function resolveModelLabelFromLookup(rawModel, lookup) {
  const raw = String(rawModel || '').trim();
  if (!raw || !lookup) return '';
  if (lookup.byEnum?.has(raw)) return lookup.byEnum.get(raw);
  const lower = raw.toLowerCase();
  if (lookup.byId?.has(lower)) return lookup.byId.get(lower);
  const untiered = lower.replace(/-tiered-/g, '-');
  if (lookup.byId?.has(untiered)) return lookup.byId.get(untiered);
  return '';
}

function matchGroupedModelMeta(modelId, label, groupedEntries) {
  if (!groupedEntries.length) {
    return { familyId: '', familyName: '', thinkingSuffix: '', thinkingDisplayName: '', rank: -1 };
  }
  const lowerId = String(modelId || '').trim().toLowerCase();
  const lowerLabel = String(label || '').trim().toLowerCase();

  let matched = null;
  if (lowerId) {
    for (const entry of groupedEntries) {
      if (lowerId === entry.familyKeyLower || lowerId.startsWith(`${entry.familyKeyLower}-`)) {
        if (!matched || entry.familyKeyLower.length > matched.familyKeyLower.length) {
          matched = entry;
        }
      }
    }
  }
  if (!matched && lowerLabel) {
    for (const entry of groupedEntries) {
      if (!entry.displayNameLower) continue;
      if (
        lowerLabel === entry.displayNameLower ||
        lowerLabel.startsWith(`${entry.displayNameLower} (`) ||
        lowerLabel.startsWith(`${entry.displayNameLower} `)
      ) {
        if (!matched || entry.displayNameLower.length > matched.displayNameLower.length) {
          matched = entry;
        }
      }
    }
  }
  if (!matched) {
    return { familyId: '', familyName: '', thinkingSuffix: '', thinkingDisplayName: '', rank: -1 };
  }

  let suffix = '';
  if (lowerId && lowerId.startsWith(`${matched.familyKeyLower}-`)) {
    suffix = lowerId.slice(matched.familyKeyLower.length + 1);
  }
  const levelIdx = matched.levels.findIndex(
    (lv) => lv.suffix === suffix || (lv.displayLower && lowerLabel.includes(`(${lv.displayLower})`)),
  );
  const matchedLevel = levelIdx >= 0 ? matched.levels[levelIdx] : null;
  return {
    familyId: matched.familyKey,
    familyName: matched.displayName,
    thinkingSuffix: matchedLevel?.suffix || suffix,
    thinkingDisplayName: matchedLevel?.displayName || '',
    rank: levelIdx,
  };
}

function normalizeSupportedMimeTypes(raw) {
  const seen = new Set();
  const pushMime = (cand) => {
    const clean = String(cand || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!clean || !/^[a-z0-9][a-z0-9.+_-]*\/(?:\*|[a-z0-9][a-z0-9.+_-]*)$/.test(clean)) return;
    seen.add(clean === 'image/jpg' ? 'image/jpeg' : clean);
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') pushMime(entry);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, val] of Object.entries(raw)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (val) pushMime(key);
    }
  }
  return [...seen];
}

/**
 * Parses and orders selectable concrete models from a GetCascadeModelConfigData response,
 * honoring `clientModelSorts`, `groupedModels`, and `defaultOverrideModelConfig`.
 */
export function extractSelectableModels(data) {
  const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
  if (!configs.length) return [];

  const groupedRaw = data?.groupedModels && typeof data.groupedModels === 'object' ? data.groupedModels : {};
  const groupedEntries = Object.entries(groupedRaw).map(([familyKey, meta]) => {
    const displayName = sanitizeModelDisplayText(meta?.displayName || '');
    const levelsRaw = Array.isArray(meta?.supportedThinkingLevels) ? meta.supportedThinkingLevels : [];
    const levels = levelsRaw.map((lv) => {
      const levelDisplay = sanitizeModelDisplayText(lv?.thinkingDisplayName || '');
      return {
        suffix: String(lv?.thinkingSuffix || '').trim().toLowerCase(),
        displayName: levelDisplay,
        displayLower: levelDisplay.toLowerCase(),
      };
    });
    return {
      familyKey,
      familyKeyLower: familyKey.toLowerCase(),
      displayName,
      displayNameLower: displayName.toLowerCase(),
      levels,
    };
  });

  const defCfg = data?.defaultOverrideModelConfig?.modelOrAlias || null;
  const rawDefaultEnum = String(defCfg?.model || '').trim();
  const defaultEnum = isConcreteModelEnum(rawDefaultEnum) ? rawDefaultEnum : '';
  const defaultAlias = String(defCfg?.alias || '').trim();

  const items = [];
  const seenKeys = new Set();
  const byLabelExact = new Map();
  const byLabelLower = new Map();

  for (const cfg of configs) {
    if (!cfg || cfg.disabled) continue;
    const label = sanitizeModelDisplayText(cfg.label || '');
    if (!label) continue;

    const rawModelEnum = String(cfg?.modelOrAlias?.model || '').trim();
    const modelEnum = isConcreteModelEnum(rawModelEnum) ? rawModelEnum : '';
    const modelAlias = String(cfg?.modelOrAlias?.alias || '').trim();
    const modelId = String(cfg?.modelId || cfg?.id || '').trim();
    const id = modelId || modelEnum || modelAlias || label;
    const dedupKey = modelEnum || modelAlias || modelId.toLowerCase() || label.toLowerCase();
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const modelOrAlias = modelEnum
      ? { model: modelEnum }
      : modelAlias
        ? { alias: modelAlias }
        : null;

    let quotaInfo = null;
    if (cfg.quotaInfo && typeof cfg.quotaInfo === 'object') {
      const rawFrac = Number(cfg.quotaInfo.remainingFraction);
      quotaInfo = {
        remainingFraction: Number.isFinite(rawFrac) ? Math.max(0, Math.min(1, rawFrac)) : null,
        resetTime: String(cfg.quotaInfo.resetTime || '').trim(),
      };
    }

    const groupMeta = matchGroupedModelMeta(modelId, label, groupedEntries);
    const isDefault = Boolean(
      (defaultEnum && modelEnum && modelEnum === defaultEnum) ||
      (defaultAlias && modelAlias && modelAlias === defaultAlias),
    );

    const item = {
      id,
      modelId,
      modelEnum,
      modelAlias,
      modelOrAlias,
      label,
      familyId: groupMeta.familyId,
      familyName: sanitizeModelDisplayText(groupMeta.familyName),
      thinkingLevel: sanitizeModelDisplayText(groupMeta.thinkingDisplayName || groupMeta.thinkingSuffix || ''),
      tagTitle: sanitizeModelDisplayText(cfg.tagTitle || ''),
      tagDescription: sanitizeModelDisplayText(cfg.tagDescription || ''),
      description: sanitizeModelDisplayText(cfg.description || ''),
      quotaInfo,
      isDefault,
      isRecommended: Boolean(cfg.isRecommended),
      supportsImages: Boolean(cfg.supportsImages),
      supportedMimeTypes: normalizeSupportedMimeTypes(cfg.supportedMimeTypes),
      groupName: '',
      _thinkingRank: groupMeta.rank,
    };

    items.push(item);
    if (!byLabelExact.has(label)) byLabelExact.set(label, item);
    const lowerLbl = label.toLowerCase();
    if (!byLabelLower.has(lowerLbl)) byLabelLower.set(lowerLbl, item);
  }

  const sorts = Array.isArray(data?.clientModelSorts) ? data.clientModelSorts : [];
  const preferredSort =
    sorts.find((s) => /^recommended$/i.test(String(s?.name || '').trim())) || sorts[0] || null;
  const sortGroups = Array.isArray(preferredSort?.groups) ? preferredSort.groups : [];

  let ordered;
  const hasSortLabels = sortGroups.some(
    (g) => Array.isArray(g?.modelLabels) && g.modelLabels.length > 0,
  );

  if (hasSortLabels) {
    ordered = [];
    const placed = new Set();
    for (const grp of sortGroups) {
      const groupName = sanitizeModelDisplayText(grp?.groupName || '');
      const labels = Array.isArray(grp?.modelLabels) ? grp.modelLabels : [];
      for (const rawLbl of labels) {
        const lbl = sanitizeModelDisplayText(rawLbl || '');
        if (!lbl) continue;
        const hit = byLabelExact.get(lbl) || byLabelLower.get(lbl.toLowerCase()) || null;
        if (hit && !placed.has(hit)) {
          placed.add(hit);
          if (groupName) hit.groupName = groupName;
          ordered.push(hit);
        }
      }
    }
    for (const item of items) {
      if (!placed.has(item)) ordered.push(item);
    }
  } else if (groupedEntries.length > 0) {
    ordered = [];
    const placed = new Set();
    for (const item of items) {
      if (placed.has(item)) continue;
      if (!item.familyId) {
        placed.add(item);
        ordered.push(item);
        continue;
      }
      const familyPeers = items.filter((p) => p.familyId === item.familyId && !placed.has(p));
      familyPeers.sort((a, b) => {
        const ar = a._thinkingRank >= 0 ? a._thinkingRank : Number.MAX_SAFE_INTEGER;
        const br = b._thinkingRank >= 0 ? b._thinkingRank : Number.MAX_SAFE_INTEGER;
        return ar - br;
      });
      for (const peer of familyPeers) {
        placed.add(peer);
        ordered.push(peer);
      }
    }
  } else {
    ordered = items;
  }

  return ordered.map(({ _thinkingRank, ...cleanItem }) => cleanItem);
}

async function getModelConfigDataCached({
  timeoutMs = 3000,
  allowCachedOnly = false,
  forceRefresh = false,
} = {}) {
  const nowMs = Date.now();
  const ep = resolveLsEndpoint();
  const endpointKey = ep?.address || '';
  const sameEndpoint = modelConfigCache.endpoint === endpointKey;

  if (!forceRefresh && sameEndpoint && modelConfigCache.expiresAt > nowMs && modelConfigCache.lookup) {
    return {
      ok: Boolean(modelConfigCache.data),
      data: modelConfigCache.data,
      lookup: modelConfigCache.lookup,
      models: modelConfigCache.models || [],
      error: '',
    };
  }
  if (allowCachedOnly) {
    if (sameEndpoint && modelConfigCache.lookup) {
      return {
        ok: Boolean(modelConfigCache.data),
        data: modelConfigCache.data,
        lookup: modelConfigCache.lookup,
        models: modelConfigCache.models || [],
        error: '',
      };
    }
    return {
      ok: false,
      data: null,
      lookup: { byEnum: new Map(), byId: new Map() },
      models: [],
      error: 'No cached model catalog',
    };
  }

  try {
    const res = await connectPost(LS_SVC, 'GetCascadeModelConfigData', {}, timeoutMs);
    const lookup = buildModelConfigLookup(res);
    const models = extractSelectableModels(res);
    modelConfigCache = {
      endpoint: endpointKey,
      expiresAt: nowMs + MODEL_CONFIG_TTL_MS,
      data: res,
      lookup,
      models,
    };
    return { ok: true, data: res, lookup, models, error: '' };
  } catch (err) {
    const preserved = sameEndpoint && modelConfigCache.data ? modelConfigCache : null;
    const lookup = preserved?.lookup || { byEnum: new Map(), byId: new Map() };
    const models = preserved?.models || [];
    modelConfigCache = {
      endpoint: endpointKey,
      expiresAt: nowMs + MODEL_CONFIG_FAIL_TTL_MS,
      data: preserved?.data || null,
      lookup,
      models,
    };
    return {
      ok: false,
      data: preserved?.data || null,
      lookup,
      models,
      error: err?.message || 'Failed to fetch model config data',
    };
  }
}

export async function getModelConfigLookup({ timeoutMs = 3000, allowCachedOnly = false } = {}) {
  const cached = await getModelConfigDataCached({ timeoutMs, allowCachedOnly });
  return cached.lookup;
}

export function getCachedModelConfigLookup() {
  const ep = resolveLsEndpoint();
  const endpointKey = ep?.address || '';
  if (modelConfigCache.endpoint === endpointKey && modelConfigCache.lookup) {
    return modelConfigCache.lookup;
  }
  return null;
}

export function getCachedSelectableModels() {
  const ep = resolveLsEndpoint();
  const endpointKey = ep?.address || '';
  if (modelConfigCache.endpoint === endpointKey && Array.isArray(modelConfigCache.models)) {
    return modelConfigCache.models;
  }
  return [];
}

export async function getCascadeModelCatalog({
  timeoutMs = 3000,
  allowCachedOnly = false,
  forceRefresh = false,
} = {}) {
  const res = await getModelConfigDataCached({ timeoutMs, allowCachedOnly, forceRefresh });
  const models = Array.isArray(res.models) ? res.models : [];
  const defaultModel = models.find((m) => m.isDefault) || models[0] || null;
  return {
    ok: res.ok,
    models,
    defaultModel,
    lookup: res.lookup,
    error: res.error || '',
  };
}

export async function getSelectableModels({
  timeoutMs = 3000,
  allowCachedOnly = false,
  forceRefresh = false,
} = {}) {
  const catalog = await getCascadeModelCatalog({ timeoutMs, allowCachedOnly, forceRefresh });
  return catalog.models;
}

/**
 * Built-in agent spec injected strictly for APT Worker Threads on SendUserCascadeMessage so
 * `config.buildDefaultAgent` unlocks `update_steps` without enabling desktop-UI-only HUB tools.
 */
export const WORKER_UPDATE_STEPS_AGENT_SPEC = Object.freeze({
  builtinAgent: Object.freeze({
    defaultAgent: Object.freeze({
      surface: 'AGENT_SURFACE_CLI',
      isInteractive: true,
    }),
  }),
});

function clonePlainValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainValue(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = clonePlainValue(v);
    }
    return out;
  }
  return value;
}

function normalizeCustomAgentSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null;
  const cloned = clonePlainValue(spec);
  return Object.keys(cloned).length > 0 ? cloned : null;
}

const CUSTOM_AGENT_SPEC_EXCLUDE_RE =
  /timed\s*out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|EPIPE|ERR_ABORTED|ABORT_ERR|AbortError|\b(?:deadline_exceeded|canceled|cancelled|aborted|unavailable|resource_exhausted|unauthenticated|permission_denied)\b|\bHTTP\s+(?:401|403|404|408|429|502|503|504)\b|not\s+available\s+yet|404\s+page\s+not\s+found/i;
const CUSTOM_AGENT_SPEC_EXCLUDE_CODES = new Set([
  'deadline_exceeded',
  'canceled',
  'cancelled',
  'aborted',
  'unavailable',
  'resource_exhausted',
  'unauthenticated',
  'permission_denied',
  'not_found',
  'failed_precondition',
]);
const CUSTOM_AGENT_SPEC_500_PROTO_DECODE_RE =
  /\b(?:proto:|jsonpb:|unknown\s+field|cannot\s+find\s+field)\b|\bunmarshal[^\r\n]{0,50}\b(?:customAgentSpec|custom_agent_spec|builtinAgent|builtin_agent|defaultAgent|default_agent)\b/i;
const CUSTOM_AGENT_SPEC_EXPLICIT_RE =
  /\b(?:customAgentSpec|custom_agent_spec|builtinAgent|builtin_agent|defaultAgent|default_agent|AGENT_SURFACE(?:_[A-Z]+)?|agent\s*surface|isInteractive|is_interactive)\b/i;
const CUSTOM_AGENT_SPEC_MODEL_REJECTION_RE =
  /\b(?:planModel|requestedModel|modelOrAlias|resolveProductAPIModel)\b|\b(?:model|enum|alias|slug|variant)\b[^\r\n]{0,60}\b(?:not\s+found|unknown|invalid(?![_-]argument)|unrecognized|unsupported|rejected|required|missing|not\s+supported|not\s+allowed|not\s+available|cannot\s+resolve|failed\s+to\s+resolve|disallowed|forbidden)\b|\b(?:unknown|invalid(?![_-]argument)|unrecognized|unsupported|missing|disallowed|forbidden|cannot\s+resolve|failed\s+to\s+resolve)\b[^\r\n]{0,60}\b(?:model|enum|alias|slug|variant)\b/i;
const CUSTOM_AGENT_SPEC_NON_FIELD_ERR_RE =
  /\bfailed_precondition\b|\bnot_found\b|\b(?:cascade|cascadeId|conversation|conversationId|thread|project|environment|workspace)\b[^\r\n]{0,60}\b(?:not\s+found|unknown|invalid(?![_-]argument)|unrecognized|rejected|required|missing|not\s+running|already\s+idle)\b|\b(?:message|items?)\s+(?:is\s+required|must\s+not\s+be\s+empty|cannot\s+be\s+empty)\b|\b(?:unknown|invalid(?![_-]argument)|unrecognized|unsupported|missing)\s+(?:cascade|conversation|project|environment|workspace)\b/i;
const CUSTOM_AGENT_SPEC_SCHEMA_RE =
  /\b(?:unknown\s+field|cannot\s+find\s+field|no\s+field\s+named|invalid\s+field|unrecognized\s+field|unknown\s+key|unmarshal|schema\s+validation|invalid\s+schema|proto:|jsonpb:|unrecognized\s+enum)\b|key\s+["'][^"']+["']\s+is\s+unknown/i;
const CUSTOM_AGENT_SPEC_CONNECT_RE =
  /\b(?:invalid_argument|invalid\s+argument|unimplemented)\b/i;

/**
 * Classifies whether a SendUserCascadeMessage error reflects schema/field rejection of
 * `customAgentSpec` (safe to fail-open retry once without `customAgentSpec`) rather than a
 * network timeout, socket reset, abort, auth error, or runtime 500 that could cause double sends.
 */
export function isCustomAgentSpecRejectionError(err) {
  if (!err) return false;
  if (String(err.name || '').trim() === 'AbortError') return false;
  const code = String(err.code || '').trim().toUpperCase();
  if (TRANSPORT_ERROR_CODES.has(code)) return false;

  const { rawMsg, httpStatus, connectCode, errorText } = extractConnectErrorParts(err);
  if (!rawMsg) return false;
  if (CUSTOM_AGENT_SPEC_EXCLUDE_CODES.has(connectCode)) return false;
  if (CUSTOM_AGENT_SPEC_EXCLUDE_RE.test(rawMsg) || CUSTOM_AGENT_SPEC_EXCLUDE_RE.test(errorText)) {
    return false;
  }

  const isInternal500 =
    httpStatus === 500 ||
    connectCode === 'internal' ||
    /"code"\s*:\s*"internal"/i.test(rawMsg);
  if (
    isInternal500 &&
    (!CUSTOM_AGENT_SPEC_500_PROTO_DECODE_RE.test(errorText) || /\bresponse\b/i.test(errorText))
  ) {
    return false;
  }

  if (CUSTOM_AGENT_SPEC_EXPLICIT_RE.test(errorText)) return true;
  if (CUSTOM_AGENT_SPEC_MODEL_REJECTION_RE.test(errorText)) return false;
  if (CUSTOM_AGENT_SPEC_NON_FIELD_ERR_RE.test(errorText)) return false;
  if (CUSTOM_AGENT_SPEC_SCHEMA_RE.test(errorText)) return true;

  if (connectCode === 'invalid_argument' || connectCode === 'unimplemented') return true;
  if (httpStatus === 400 || httpStatus === 422 || httpStatus === 501) return true;
  return CUSTOM_AGENT_SPEC_CONNECT_RE.test(errorText);
}

export const CONCRETE_MODEL_ENUM_RE =
  /^MODEL_(?!ALIAS(?:_|$))(?!(?:.*_)?UNSPECIFIED$)[A-Z0-9_]+$/i;
const NON_CONCRETE_PLANNER_ALIAS_RE = /^(?:default|gemini[-_](?:pro|flash(?:[-_]lite)?))$/i;
const NON_CONCRETE_PLANNER_EFFORT_RE = /^(?:minimal|low|medium|high|xhigh|max|ultra)$/i;
const INTERNAL_UI_MODEL_KEY_RE = /^(?:__follow_global__|__inherit__|family:)/i;

export function isConcreteModelEnum(value) {
  return typeof value === 'string' && CONCRETE_MODEL_ENUM_RE.test(value.trim());
}

function isPlainNonArrayObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function trimStringOpt(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isNonConcreteModelString(trimmed) {
  if (!trimmed) return true;
  if (isTierAlias(trimmed)) return true;
  if (NON_CONCRETE_PLANNER_ALIAS_RE.test(trimmed)) return true;
  if (NON_CONCRETE_PLANNER_EFFORT_RE.test(trimmed)) return true;
  if (INTERNAL_UI_MODEL_KEY_RE.test(trimmed)) return true;
  if (/^MODEL_/i.test(trimmed)) return !CONCRETE_MODEL_ENUM_RE.test(trimmed);
  if (/[\s()（）\u00B7]/.test(trimmed)) return true;
  return false;
}

function isValidConcretePlannerIdentifier(value) {
  if (typeof value !== 'string') return false;
  return !isNonConcreteModelString(value.trim());
}

/**
 * Returns true only when `cascadeConfig.plannerConfig` is a non-array plain object with concrete
 * `planModel` and/or `requestedModel.model`, zero `requestedModel.alias`, and no invalid/mixed
 * identifier in either field. Real LS requires valid concrete `plannerConfig` alongside `customAgentSpec`.
 */
export function hasConcretePlannerConfig(cascadeConfig) {
  if (!isPlainNonArrayObject(cascadeConfig)) return false;
  const planner = cascadeConfig.plannerConfig;
  if (!isPlainNonArrayObject(planner)) return false;

  const reqModelObj = planner.requestedModel;
  if (reqModelObj !== undefined && reqModelObj !== null) {
    if (!isPlainNonArrayObject(reqModelObj)) return false;
    if (typeof reqModelObj.alias === 'string') {
      if (reqModelObj.alias.trim() !== '') return false;
    } else if (reqModelObj.alias !== undefined && reqModelObj.alias !== null) {
      return false;
    }
  }

  const hasPlanModel = planner.planModel !== undefined;
  const hasRequestedModel =
    isPlainNonArrayObject(reqModelObj) && reqModelObj.model !== undefined;
  if (!hasPlanModel && !hasRequestedModel) return false;
  if (hasPlanModel && !isValidConcretePlannerIdentifier(planner.planModel)) return false;
  if (hasRequestedModel && !isValidConcretePlannerIdentifier(reqModelObj.model)) return false;
  return true;
}

export const MESSAGE_QUOTE_MAX_ITEMS = 20;
export const MESSAGE_QUOTE_MAX_ITEM_CHARS = 6000;
export const MESSAGE_QUOTE_MAX_TOTAL_CHARS = 24000;
export const MESSAGE_QUOTE_MAX_LABEL_CHARS = 40;
export const MESSAGE_SEGMENT_MAX_ITEMS = 64;

function truncateQuoteStringSafe(str, maxLen) {
  const s = String(str ?? '');
  if (!Number.isFinite(maxLen) || maxLen <= 0) return '';
  if (s.length <= maxLen) return s;
  let cut = s.slice(0, maxLen);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut;
}

function sanitizeMessageQuoteLabel(rawLabel) {
  const cleaned = String(rawLabel ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x1f\x7f\]\u00b7]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Quote';
  const truncated = truncateQuoteStringSafe(cleaned, MESSAGE_QUOTE_MAX_LABEL_CHARS).trim();
  return truncated || 'Quote';
}

function normalizeSingleQuoteEntry(rawItem, remainingTotalChars) {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const rawVal =
    typeof rawItem.text === 'string' && rawItem.text.length > 0
      ? rawItem.text
      : typeof rawItem.content === 'string'
        ? rawItem.content
        : typeof rawItem.text === 'string'
          ? rawItem.text
          : '';
  if (!rawVal) return null;
  let normText = rawVal.replace(/\u0000/g, '').replace(/\r\n?/g, '\n');
  if (!normText.trim()) return null;
  normText = truncateQuoteStringSafe(normText, MESSAGE_QUOTE_MAX_ITEM_CHARS);
  if (!normText.trim()) return null;
  if (remainingTotalChars <= 0) return null;
  let finalText = normText;
  let hitTotalCap = false;
  if (finalText.length > remainingTotalChars) {
    finalText = truncateQuoteStringSafe(finalText, remainingTotalChars);
    hitTotalCap = true;
    if (!finalText.trim()) return null;
  }
  return {
    label: sanitizeMessageQuoteLabel(rawItem.label),
    text: finalText,
    hitTotalCap,
  };
}

/**
 * Normalizes quote attachments across Antigravity LS, transcript parsing, pending bubbles,
 * and Codex CLI: strips empty items, normalizes CRLF->LF, caps 6000/item, 20 items, 24000 total,
 * deduplicates identical text in order, and cleans single-line labels.
 */
export function normalizeMessageQuotes(quotes) {
  if (!Array.isArray(quotes) || quotes.length === 0) return [];
  const out = [];
  const seenTexts = new Set();
  let totalChars = 0;

  for (const rawItem of quotes) {
    if (out.length >= MESSAGE_QUOTE_MAX_ITEMS) break;
    const remaining = MESSAGE_QUOTE_MAX_TOTAL_CHARS - totalChars;
    const normalized = normalizeSingleQuoteEntry(rawItem, remaining);
    if (!normalized) continue;
    if (seenTexts.has(normalized.text)) {
      if (normalized.hitTotalCap) break;
      continue;
    }
    seenTexts.add(normalized.text);
    totalChars += normalized.text.length;
    out.push({
      label: normalized.label,
      text: normalized.text,
    });
    if (normalized.hitTotalCap || totalChars >= MESSAGE_QUOTE_MAX_TOTAL_CHARS) break;
  }

  return out;
}

/**
 * Normalizes an ordered interleaved `segments` array (`{ type: 'text', text }` and
 * `{ type: 'quote', label?, text, sourceStepIndex? }`). Enforces `MESSAGE_SEGMENT_MAX_ITEMS`,
 * single/total quote caps, label sanitization, CRLF->LF, and merges adjacent text segments.
 */
export function normalizeMessageSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const out = [];
  let quoteCount = 0;
  let totalQuoteChars = 0;

  for (const rawSeg of segments) {
    if (out.length >= MESSAGE_SEGMENT_MAX_ITEMS) break;
    if (!rawSeg || typeof rawSeg !== 'object' || Array.isArray(rawSeg)) continue;
    const segType = typeof rawSeg.type === 'string' ? rawSeg.type.trim().toLowerCase() : '';
    if (segType === 'text') {
      if (typeof rawSeg.text !== 'string') continue;
      const cleanText = rawSeg.text.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
      if (!cleanText) continue;
      if (out.length > 0 && out[out.length - 1].type === 'text') {
        out[out.length - 1] = {
          type: 'text',
          text: `${out[out.length - 1].text}\n${cleanText}`,
        };
      } else {
        out.push({ type: 'text', text: cleanText });
      }
      continue;
    }
    if (segType === 'quote') {
      if (quoteCount >= MESSAGE_QUOTE_MAX_ITEMS) continue;
      const remaining = MESSAGE_QUOTE_MAX_TOTAL_CHARS - totalQuoteChars;
      const normalized = normalizeSingleQuoteEntry(rawSeg, remaining);
      if (!normalized) continue;
      quoteCount += 1;
      totalQuoteChars += normalized.text.length;
      const rawStep = rawSeg.sourceStepIndex;
      const hasValidStep =
        rawStep !== undefined &&
        rawStep !== null &&
        rawStep !== '' &&
        typeof rawStep === 'number' &&
        Number.isInteger(rawStep) &&
        rawStep >= 0;
      out.push({
        type: 'quote',
        label: normalized.label,
        text: normalized.text,
        ...(hasValidStep ? { sourceStepIndex: rawStep } : {}),
      });
    }
  }

  return out;
}

function buildSegmentValidationError(message) {
  const err = new Error(message);
  err.code = 'invalid_request';
  err.statusCode = 400;
  return err;
}

/**
 * Validates raw incoming `segments` on API / store entry points (shape, type allowlist,
 * segment count cap, and optional `sourceStepIndex` non-negative integer).
 */
export function validateMessageSegmentsInput(rawSegments) {
  if (rawSegments === undefined || rawSegments === null) {
    return [];
  }
  if (!Array.isArray(rawSegments)) {
    throw buildSegmentValidationError('`segments` must be an array.');
  }
  if (rawSegments.length > MESSAGE_SEGMENT_MAX_ITEMS) {
    throw buildSegmentValidationError(
      `Too many segments: maximum ${MESSAGE_SEGMENT_MAX_ITEMS} per message.`,
    );
  }
  let quoteCount = 0;
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (!seg || typeof seg !== 'object' || Array.isArray(seg)) {
      throw buildSegmentValidationError(`Segment at index ${i} must be an object.`);
    }
    const segType = typeof seg.type === 'string' ? seg.type.trim().toLowerCase() : '';
    if (segType !== 'text' && segType !== 'quote') {
      throw buildSegmentValidationError(
        `Invalid segment type at index ${i}: expected "text" or "quote".`,
      );
    }
    if (segType === 'text') {
      if (typeof seg.text !== 'string') {
        throw buildSegmentValidationError(`Text segment at index ${i} requires a string \`text\`.`);
      }
      continue;
    }
    quoteCount += 1;
    if (quoteCount > MESSAGE_QUOTE_MAX_ITEMS) {
      throw buildSegmentValidationError(
        `Too many quote segments: maximum ${MESSAGE_QUOTE_MAX_ITEMS} per message.`,
      );
    }
    if (typeof seg.text !== 'string' && typeof seg.content !== 'string') {
      throw buildSegmentValidationError(`Quote segment at index ${i} requires a string \`text\`.`);
    }
    if (
      seg.sourceStepIndex !== undefined &&
      seg.sourceStepIndex !== null &&
      (typeof seg.sourceStepIndex !== 'number' ||
        !Number.isInteger(seg.sourceStepIndex) ||
        seg.sourceStepIndex < 0)
    ) {
      throw buildSegmentValidationError(
        `Quote segment at index ${i} has invalid \`sourceStepIndex\`.`,
      );
    }
  }
  return normalizeMessageSegments(rawSegments);
}

/**
 * Derives flat backward-compatible `text` and `quotes[]` from normalized `segments`.
 */
export function deriveTextAndQuotesFromSegments(segments) {
  const norm = normalizeMessageSegments(segments);
  const textParts = [];
  const quoteItems = [];
  for (const seg of norm) {
    if (seg.type === 'text') {
      textParts.push(seg.text);
    } else if (seg.type === 'quote') {
      quoteItems.push({ label: seg.label, text: seg.text });
    }
  }
  return {
    text: textParts.join('\n').trim(),
    quotes: normalizeMessageQuotes(quoteItems),
    segments: norm,
  };
}

/**
 * Formats normalized quotes into Markdown blockquotes (`> ` per line, `>` for blank lines)
 * separated by blank lines, followed by `\n\n` + followUpText (or only quote blocks if empty).
 */
export function formatQuotesAsMarkdown(quotes, followUpText = '') {
  const normQuotes = normalizeMessageQuotes(quotes);
  const cleanFollowUp = String(followUpText ?? '').replace(/\r\n?/g, '\n').trim();
  if (normQuotes.length === 0) return cleanFollowUp;
  const blocks = normQuotes.map((q) =>
    q.text
      .split('\n')
      .map((line) => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n'),
  );
  const quoteSection = blocks.join('\n\n');
  return cleanFollowUp ? `${quoteSection}\n\n${cleanFollowUp}` : quoteSection;
}

/**
 * Formats interleaved `segments` into order-preserving Markdown (`[Quote N]\n> ...\nreply`)
 * for Codex CLI prompts, Antigravity `textBlock` fail-open degradation, and `agentapi` fallback.
 */
export function formatSegmentsAsMarkdown(segments) {
  const norm = normalizeMessageSegments(segments);
  if (norm.length === 0) return '';
  const hasQuote = norm.some((s) => s.type === 'quote');
  if (!hasQuote) {
    return norm.map((s) => s.text).join('\n\n');
  }
  let out = '';
  let prevType = '';
  let quoteIdx = 0;
  for (const seg of norm) {
    if (seg.type === 'quote') {
      quoteIdx += 1;
      const baseLabel = seg.label && seg.label !== 'Quote' ? `Quote ${quoteIdx}: ${seg.label}` : `Quote ${quoteIdx}`;
      const quotedLines = seg.text
        .split('\n')
        .map((line) => (line.length > 0 ? `> ${line}` : '>'))
        .join('\n');
      const block = `[${baseLabel}]\n${quotedLines}`;
      out = out ? `${out}\n\n${block}` : block;
      prevType = 'quote';
      continue;
    }
    if (prevType === 'quote') {
      out = `${out}\n${seg.text}`;
    } else if (out) {
      out = `${out}\n\n${seg.text}`;
    } else {
      out = seg.text;
    }
    prevType = 'text';
  }
  return out;
}

export const THREAD_ATTACHMENT_MAX_COUNT = 5;
export const THREAD_ATTACHMENT_MAX_BINARY_BYTES = 4 * 1024 * 1024;
export const THREAD_ATTACHMENT_MAX_TOTAL_BINARY_BYTES = 8 * 1024 * 1024;
export const THREAD_MEDIA_MAX_SERVE_BYTES = 10 * 1024 * 1024;
export const THREAD_ATTACHMENT_MEDIA_PLACEHOLDER = 'Please inspect the attached media.';

export const THREAD_ATTACHMENT_IMAGE_MIME_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
});

export const THREAD_ATTACHMENT_CODEX_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const THREAD_ATTACHMENT_CLAUDE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const THREAD_ATTACHMENT_ALLOWED_BINARY_MIMES = new Set([
  ...Object.keys(THREAD_ATTACHMENT_IMAGE_MIME_EXT),
  'application/pdf',
]);

const ATTACHMENT_MIME_EXT_MAP = Object.freeze({
  ...THREAD_ATTACHMENT_IMAGE_MIME_EXT,
  'application/pdf': 'pdf',
});

const HEIC_FTYP_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
]);
const HEIF_FTYP_BRANDS = new Set(['mif1', 'msf1', 'heif']);

const WORKSPACE_FILE_MARKER_LINE_RE =
  /^[ \t]*\[Attached Workspace File:\s*([^\]\r\n]+)\](?:[ \t]*\(Please read this file inside the current workspace\/worktree\.\))?[ \t]*$/gm;

function buildAttachmentError(message, { code = 'invalid_request', statusCode = 400 } = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

export function normalizeAttachmentMimeType(rawMime) {
  const clean = String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!clean) return '';
  return clean === 'image/jpg' ? 'image/jpeg' : clean;
}

export function sanitizeAttachmentName(rawName, fallbackExt = '') {
  let s = String(rawName ?? '')
    .replace(/[\x00-\x1f\x7f\u00b7]/g, '')
    .trim();
  if (s) {
    const segs = s.split(/[\\/]+/).filter((seg) => seg && seg !== '.' && seg !== '..');
    s = segs.length > 0 ? segs[segs.length - 1].trim() : '';
  }
  if (!s || s === '.' || s === '..') {
    return fallbackExt ? `attachment.${fallbackExt}` : 'attachment';
  }
  if (s.length > 120) {
    const extMatch = s.match(/(\.[A-Za-z0-9]{1,10})$/);
    if (extMatch && extMatch[1].length < 20) {
      const stem = s.slice(0, 120 - extMatch[1].length).trimEnd();
      return `${stem || 'attachment'}${extMatch[1]}`;
    }
    return s.slice(0, 120).trimEnd();
  }
  return s;
}

/**
 * Inspects file header magic bytes to determine the real binary MIME type.
 * Returns null if the buffer does not match any supported image or PDF header.
 */
export function detectAttachmentMagicMime(buf) {
  if (!buf || typeof buf.length !== 'number') return null;
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (HEIC_FTYP_BRANDS.has(brand)) return 'image/heic';
    if (HEIF_FTYP_BRANDS.has(brand)) return 'image/heif';
    return null;
  }
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'application/pdf';
  }
  return null;
}

function doesMagicMatchDeclaredMime(detectedMime, declaredMime) {
  if (!detectedMime || !declaredMime) return false;
  if (detectedMime === declaredMime) return true;
  if (
    (detectedMime === 'image/heic' || detectedMime === 'image/heif') &&
    (declaredMime === 'image/heic' || declaredMime === 'image/heif')
  ) {
    return true;
  }
  return false;
}

function stripDataUrlPrefix(rawDataBase64) {
  const s = String(rawDataBase64 ?? '').trim();
  if (!s) return { prefixMime: '', base64Text: '' };
  if (/^data:/i.test(s)) {
    const m = s.match(/^data:([^;,]*)(?:;[^;,]*)*;base64,([\s\S]*)$/i);
    if (!m) {
      throw buildAttachmentError('Invalid data URL base64 attachment payload.', {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    return {
      prefixMime: normalizeAttachmentMimeType(m[1] || ''),
      base64Text: m[2] || '',
    };
  }
  return { prefixMime: '', base64Text: s };
}

function decodeStrictAttachmentBase64(rawDataBase64, declaredMime = '') {
  if (typeof rawDataBase64 !== 'string' || !rawDataBase64.trim()) {
    throw buildAttachmentError('Binary attachment requires non-empty `dataBase64`.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  const { prefixMime, base64Text } = stripDataUrlPrefix(rawDataBase64);
  if (prefixMime && declaredMime && !doesMagicMatchDeclaredMime(prefixMime, declaredMime)) {
    throw buildAttachmentError(
      `Attachment data URL MIME "${prefixMime}" does not match declared mimeType "${declaredMime}".`,
      { code: 'invalid_attachment_magic', statusCode: 400 },
    );
  }
  const cleanB64 = base64Text.replace(/\s+/g, '');
  if (!cleanB64 || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64)) {
    throw buildAttachmentError('Attachment `dataBase64` is not valid base64.', {
      code: 'invalid_attachment_magic',
      statusCode: 400,
    });
  }
  const padding = cleanB64.endsWith('==') ? 2 : cleanB64.endsWith('=') ? 1 : 0;
  const estBytes = Math.floor((cleanB64.length * 3) / 4) - padding;
  if (estBytes <= 0) {
    throw buildAttachmentError('Binary attachment payload is empty.', {
      code: 'invalid_attachment_magic',
      statusCode: 400,
    });
  }
  if (estBytes > THREAD_ATTACHMENT_MAX_BINARY_BYTES) {
    throw buildAttachmentError(
      `Attachment exceeds ${THREAD_ATTACHMENT_MAX_BINARY_BYTES} bytes limit (${estBytes} bytes).`,
      { code: 'attachment_limit_exceeded', statusCode: 400 },
    );
  }
  const buffer = Buffer.from(cleanB64, 'base64');
  if (buffer.length === 0) {
    throw buildAttachmentError('Binary attachment decoded to 0 bytes.', {
      code: 'invalid_attachment_magic',
      statusCode: 400,
    });
  }
  if (buffer.length > THREAD_ATTACHMENT_MAX_BINARY_BYTES) {
    throw buildAttachmentError(
      `Attachment exceeds ${THREAD_ATTACHMENT_MAX_BINARY_BYTES} bytes limit (${buffer.length} bytes).`,
      { code: 'attachment_limit_exceeded', statusCode: 400 },
    );
  }
  return { buffer, cleanBase64: cleanB64 };
}

function isAttachmentMimeSupportedByEngineAndModel(mimeType, { engine = 'antigravity', modelInfo = null } = {}) {
  const isImage = mimeType.startsWith('image/');
  if (engine === 'codex') {
    return THREAD_ATTACHMENT_CODEX_IMAGE_MIMES.has(mimeType);
  }
  if (engine === 'claude') {
    return THREAD_ATTACHMENT_CLAUDE_IMAGE_MIMES.has(mimeType);
  }
  const supportedList = Array.isArray(modelInfo?.supportedMimeTypes)
    ? modelInfo.supportedMimeTypes
    : [];
  if (!isImage) {
    return supportedList.includes(mimeType);
  }
  if (modelInfo && typeof modelInfo === 'object') {
    if (supportedList.length > 0) {
      return supportedList.includes(mimeType) || supportedList.includes('image/*');
    }
    if (modelInfo.supportsImages === false) {
      return false;
    }
  }
  return true;
}

/**
 * Strips heavy fields (`dataBase64`, `inlineData`, `buffer`, absolute host paths) from attachment
 * metadata before persisting into SQLite `pendingUserMessages` or `events.jsonl`.
 */
export function normalizeThreadAttachmentMetadata(rawAttachments) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const out = [];
  for (const item of rawAttachments) {
    if (!item || typeof item !== 'object') continue;
    const rawKind = String(item.kind || '').trim().toLowerCase();
    if (rawKind === 'workspace_file') {
      const cleanPath = String(item.path || '').trim().replace(/\\/g, '/');
      if (!cleanPath) continue;
      const tailName = cleanPath.split('/').pop() || 'file';
      const cleanName = sanitizeAttachmentName(item.name || tailName, '');
      const byteSize = Number(item.byteSize) > 0 ? Math.round(Number(item.byteSize)) : 0;
      out.push({
        kind: 'workspace_file',
        path: cleanPath,
        name: cleanName,
        ...(byteSize > 0 ? { byteSize } : {}),
        isImage: false,
      });
      continue;
    }
    const mimeType = normalizeAttachmentMimeType(item.mimeType || item.mime_type || '');
    const mediaNameRaw = String(item.mediaName || '').trim();
    const mediaName =
      mediaNameRaw && /^[A-Za-z0-9._-]{1,128}$/.test(mediaNameRaw) && !mediaNameRaw.includes('..')
        ? mediaNameRaw
        : '';
    const isImage =
      item.isImage === true ||
      rawKind === 'image' ||
      mimeType.startsWith('image/') ||
      (!mimeType && /\.(?:png|jpe?g|webp|gif|heic|heif)$/i.test(mediaName || String(item.name || '')));
    const ext = ATTACHMENT_MIME_EXT_MAP[mimeType] || (isImage ? 'png' : '');
    const name = sanitizeAttachmentName(item.name || mediaName || (isImage ? 'image' : 'attachment'), ext);
    const byteSize = Number(item.byteSize) > 0 ? Math.round(Number(item.byteSize)) : 0;
    const entry = {
      kind: isImage ? 'image' : 'file',
      name,
      ...(mimeType ? { mimeType } : {}),
      ...(mediaName ? { mediaName } : {}),
      ...(byteSize > 0 ? { byteSize } : {}),
      isImage,
      ...(item.readOnly === true ? { readOnly: true } : {}),
    };
    out.push(entry);
    if (out.length >= 16) break;
  }
  return out;
}

export function assertAttachmentsSupportedByEngineAndModel(
  binaryAttachments,
  { engine = 'antigravity', modelInfo = null } = {},
) {
  const list = Array.isArray(binaryAttachments) ? binaryAttachments : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const mimeType = normalizeAttachmentMimeType(item.mimeType || item.mime_type || '');
    if (!mimeType || !isAttachmentMimeSupportedByEngineAndModel(mimeType, { engine, modelInfo })) {
      const targetLabel =
        engine === 'codex' ? 'Codex CLI' : engine === 'claude' ? 'Claude Code' : 'the selected model';
      throw buildAttachmentError(
        `Attachment MIME type "${mimeType || item.mimeType || ''}" is not supported by ${targetLabel}.`,
        { code: 'attachment_mime_unsupported', statusCode: 400 },
      );
    }
  }
}

/**
 * Validates and decodes an incoming `attachments` array for `/api/thread_send`, enforcing
 * count/size limits, strict base64 & header magic-byte verification, model/engine MIME gates,
 * and safe workspace file confinement.
 */
export function validateThreadAttachments(
  rawAttachments,
  {
    engine = 'antigravity',
    modelInfo = null,
    deferModelMimeCheck = false,
    resolveWorkspaceFileFn = null,
  } = {},
) {
  if (rawAttachments === undefined || rawAttachments === null) {
    return {
      items: [],
      binaryAttachments: [],
      workspaceFiles: [],
      metadata: [],
      totalBinaryBytes: 0,
    };
  }
  if (!Array.isArray(rawAttachments)) {
    throw buildAttachmentError('`attachments` must be an array.', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  if (rawAttachments.length > THREAD_ATTACHMENT_MAX_COUNT) {
    throw buildAttachmentError(
      `Too many attachments: maximum ${THREAD_ATTACHMENT_MAX_COUNT} per message.`,
      { code: 'attachment_limit_exceeded', statusCode: 400 },
    );
  }

  const items = [];
  const binaryAttachments = [];
  const workspaceFiles = [];
  const metadata = [];
  const seenWorkspacePaths = new Set();
  let totalBinaryBytes = 0;

  for (let i = 0; i < rawAttachments.length; i++) {
    const att = rawAttachments[i];
    if (!att || typeof att !== 'object' || Array.isArray(att)) {
      throw buildAttachmentError(`Attachment at index ${i} must be an object.`, {
        code: 'invalid_request',
        statusCode: 400,
      });
    }
    const kind = String(att.kind || '').trim().toLowerCase();
    if (kind === 'workspace_file') {
      if (typeof att.path !== 'string' || !att.path.trim()) {
        throw buildAttachmentError(`Workspace file attachment at index ${i} requires a non-empty \`path\`.`, {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      if (typeof resolveWorkspaceFileFn !== 'function') {
        throw buildAttachmentError('Workspace file validation resolver is unavailable.', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      const resolved = resolveWorkspaceFileFn(att.path);
      const relPath = String(resolved?.relPath || '').trim();
      if (!relPath || seenWorkspacePaths.has(relPath)) {
        continue;
      }
      seenWorkspacePaths.add(relPath);
      const tailName = relPath.split('/').pop() || 'file';
      const name = sanitizeAttachmentName(att.name || tailName, '');
      const byteSize = Number(resolved?.byteSize) || 0;
      const wsMeta = {
        kind: 'workspace_file',
        path: relPath,
        name,
        ...(byteSize > 0 ? { byteSize } : {}),
        isImage: false,
      };
      workspaceFiles.push({ ...wsMeta, absPath: resolved?.absPath || '' });
      metadata.push(wsMeta);
      items.push(wsMeta);
      continue;
    }

    if (kind !== 'image' && kind !== 'file') {
      throw buildAttachmentError(`Unsupported attachment kind "${att.kind || ''}".`, {
        code: 'invalid_request',
        statusCode: 400,
      });
    }

    const mimeType = normalizeAttachmentMimeType(att.mimeType || att.mime_type || '');
    if (
      !mimeType ||
      !THREAD_ATTACHMENT_ALLOWED_BINARY_MIMES.has(mimeType) ||
      (kind === 'image' && !mimeType.startsWith('image/'))
    ) {
      throw buildAttachmentError(`Unsupported attachment MIME type "${att.mimeType || ''}".`, {
        code: 'attachment_mime_unsupported',
        statusCode: 400,
      });
    }

    const { buffer, cleanBase64 } = decodeStrictAttachmentBase64(att.dataBase64, mimeType);
    if (totalBinaryBytes + buffer.length > THREAD_ATTACHMENT_MAX_TOTAL_BINARY_BYTES) {
      throw buildAttachmentError(
        `Total binary attachments size exceeds ${THREAD_ATTACHMENT_MAX_TOTAL_BINARY_BYTES} bytes limit.`,
        { code: 'attachment_limit_exceeded', statusCode: 400 },
      );
    }

    const detectedMime = detectAttachmentMagicMime(buffer);
    if (!doesMagicMatchDeclaredMime(detectedMime, mimeType)) {
      throw buildAttachmentError(
        `Attachment file header does not match declared MIME type "${mimeType}".`,
        { code: 'invalid_attachment_magic', statusCode: 400 },
      );
    }

    if (
      !(deferModelMimeCheck && engine === 'antigravity') &&
      !isAttachmentMimeSupportedByEngineAndModel(mimeType, { engine, modelInfo })
    ) {
      const targetLabel =
        engine === 'codex' ? 'Codex CLI' : engine === 'claude' ? 'Claude Code' : 'the selected model';
      throw buildAttachmentError(
        `Attachment MIME type "${mimeType}" is not supported by ${targetLabel}.`,
        { code: 'attachment_mime_unsupported', statusCode: 400 },
      );
    }

    totalBinaryBytes += buffer.length;
    const isImage = mimeType.startsWith('image/');
    const ext = ATTACHMENT_MIME_EXT_MAP[mimeType] || 'bin';
    const name = sanitizeAttachmentName(att.name, ext);
    const meta = {
      kind: isImage ? 'image' : 'file',
      name,
      mimeType,
      byteSize: buffer.length,
      isImage,
    };
    const binItem = {
      ...meta,
      ext,
      buffer,
      dataBase64: cleanBase64,
    };
    binaryAttachments.push(binItem);
    metadata.push(meta);
    items.push(binItem);
  }

  return {
    items,
    binaryAttachments,
    workspaceFiles,
    metadata,
    totalBinaryBytes,
  };
}

export function formatWorkspaceFileAttachmentsBlock(workspaceFiles = []) {
  const list = Array.isArray(workspaceFiles)
    ? workspaceFiles.filter((f) => f && f.kind === 'workspace_file' && typeof f.path === 'string' && f.path.trim())
    : [];
  if (list.length === 0) return '';
  return list
    .map(
      (f) =>
        `[Attached Workspace File: ${f.path.trim()}] (Please read this file inside the current workspace/worktree.)`,
    )
    .join('\n');
}

export function extractWorkspaceFileAttachmentsFromText(rawText) {
  const src = String(rawText ?? '').replace(/\r\n?/g, '\n');
  if (!src.includes('[Attached Workspace File:')) {
    return { text: src.trim(), workspaceFiles: [] };
  }
  const workspaceFiles = [];
  const seen = new Set();
  WORKSPACE_FILE_MARKER_LINE_RE.lastIndex = 0;
  const cleaned = src
    .replace(WORKSPACE_FILE_MARKER_LINE_RE, (_full, rawPath) => {
      const cleanPath = String(rawPath || '').trim().replace(/\\/g, '/');
      if (cleanPath && !seen.has(cleanPath)) {
        seen.add(cleanPath);
        const tailName = cleanPath.split('/').pop() || 'file';
        workspaceFiles.push({
          kind: 'workspace_file',
          path: cleanPath,
          name: sanitizeAttachmentName(tailName, ''),
          isImage: false,
        });
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: cleaned, workspaceFiles };
}

export function normalizeAttachmentDedupTokens(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const out = [];
  const seenWorkspacePaths = new Set();
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    const kind = String(att.kind || '').trim().toLowerCase();
    if (kind === 'workspace_file') {
      const p = String(att.path || '').trim().replace(/\\/g, '/');
      if (p && !seenWorkspacePaths.has(p)) {
        seenWorkspacePaths.add(p);
        out.push(`workspace_file:${p}`);
      }
      continue;
    }
    const mime = normalizeAttachmentMimeType(att.mimeType || att.mime_type || '');
    const isImg = att.isImage === true || kind === 'image' || mime.startsWith('image/');
    if (isImg) {
      out.push('image');
    } else {
      out.push(`file:${mime || 'binary'}`);
    }
  }
  out.sort();
  return out;
}

const WORKSPACE_FILE_MARKER_TRAILING_LINE_RE =
  /(?:^|\n)[ \t]*\[Attached Workspace File:\s*[^\]\r\n]+\](?:[ \t]*\(Please read this file inside the current workspace\/worktree\.\))?[ \t]*$/;

/**
 * Builds a canonical deduplication signature for matching optimistic `pendingUserMessages`
 * against persisted `USER_INPUT` / `pt.turn_input` entries (`text.trim()`, quote `text.trim()`,
 * normalized attachment tokens, and optional ordered `segments` when quote tokens are present).
 */
export function buildUserMessageDedupKey(text = '', quotes = [], attachments = [], segments = []) {
  const normText = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  const normQuotes = normalizeMessageQuotes(quotes).map((q) => q.text.trim());
  const normAttachments = normalizeAttachmentDedupTokens(attachments);
  const normSegments = normalizeMessageSegments(segments);
  if (normSegments.some((s) => s.type === 'quote')) {
    const segTokens = normSegments.map((s) =>
      s.type === 'quote' ? ['q', s.text.trim()] : ['t', s.text.trim()],
    );
    if (normAttachments.length === 0) {
      return JSON.stringify(['seg', segTokens]);
    }
    return JSON.stringify(['seg', segTokens, normAttachments]);
  }
  if (normAttachments.length === 0) {
    return JSON.stringify([normText, normQuotes]);
  }
  return JSON.stringify([normText, normQuotes, normAttachments]);
}

/**
 * Builds a fallback placeholder-slot signature (`seg-flat`) when a message mixes literal
 * `@[Label]` text with native quote blocks so optimistic pending bubbles still deduplicate
 * cleanly even if string-based `<USER_REQUEST>` cursor matching resolves an earlier literal.
 */
export function buildUserMessageFlatPlaceholderKeys(
  segments = [],
  quotes = [],
  attachments = [],
) {
  const normSegments = normalizeMessageSegments(segments);
  if (!normSegments.some((s) => s.type === 'quote')) return [];
  const hasLiteralToken = normSegments.some(
    (s) => s.type === 'text' && /@\[[^\]\r\n]+\]/.test(s.text),
  );
  if (!hasLiteralToken) return [];
  const normQuotes = normalizeMessageQuotes(
    Array.isArray(quotes) && quotes.length > 0
      ? quotes
      : normSegments.filter((s) => s.type === 'quote'),
  ).map((q) => q.text.trim());
  const normAttachments = normalizeAttachmentDedupTokens(attachments);
  const normalizeFlat = (str) =>
    str
      .replace(/\s*(@\[[^\]\r\n]+\])\s*/g, ' $1 ')
      .replace(/\s+/g, ' ')
      .trim();
  const exactFlat = normalizeFlat(
    normSegments
      .map((s) => (s.type === 'quote' ? `@[${s.label || 'Quote'}]` : s.text))
      .join(' '),
  );
  const baseLabelFlat = normalizeFlat(
    normSegments
      .map((s) => {
        if (s.type !== 'quote') return s.text;
        const baseLbl = String(s.label || 'Quote').replace(/\s+\d+$/, '') || 'Quote';
        return `@[${baseLbl}]`;
      })
      .join(' '),
  );
  const keys = [JSON.stringify(['seg-flat', exactFlat, normQuotes, normAttachments])];
  if (baseLabelFlat !== exactFlat) {
    keys.push(JSON.stringify(['seg-flat', baseLabelFlat, normQuotes, normAttachments]));
  }
  return keys;
}

const TEXT_BLOCK_EXPLICIT_RE = /\b(?:textBlock|text_block)\b/i;
const TEXT_BLOCK_HTTP_4XX_KEYWORD_RE =
  /\b(?:invalid|unsupported|unimplemented|unrecognized|unknown)\b/i;

/**
 * Classifies whether a SendUserCascadeMessage error reflects schema/field rejection of
 * `items[].item.textBlock` (safe to fail-open retry once as Markdown text) rather than a
 * network timeout, socket reset, abort, auth error, model error, or HTTP 500 that could
 * cause duplicate sends.
 */
export function isTextBlockRejectionError(err) {
  if (!err) return false;
  if (String(err.name || '').trim() === 'AbortError') return false;
  const code = String(err.code || '').trim().toUpperCase();
  if (TRANSPORT_ERROR_CODES.has(code)) return false;

  const { rawMsg, httpStatus, connectCode, errorText } = extractConnectErrorParts(err);
  if (!rawMsg) return false;
  if (CUSTOM_AGENT_SPEC_EXCLUDE_CODES.has(connectCode)) return false;
  if (CUSTOM_AGENT_SPEC_EXCLUDE_RE.test(rawMsg) || CUSTOM_AGENT_SPEC_EXCLUDE_RE.test(errorText)) {
    return false;
  }

  // Never retry HTTP 500 / internal errors on textBlock (anti-duplicate invariant)
  if (
    httpStatus === 500 ||
    connectCode === 'internal' ||
    /"code"\s*:\s*"internal"/i.test(rawMsg)
  ) {
    return false;
  }

  const mentionsTextBlock = TEXT_BLOCK_EXPLICIT_RE.test(errorText);
  const mentionsCustomAgent = CUSTOM_AGENT_SPEC_EXPLICIT_RE.test(errorText);
  if (mentionsCustomAgent && !mentionsTextBlock) return false;
  if (CUSTOM_AGENT_SPEC_MODEL_REJECTION_RE.test(errorText) && !mentionsTextBlock) return false;
  if (CUSTOM_AGENT_SPEC_NON_FIELD_ERR_RE.test(errorText) && !mentionsTextBlock) return false;

  if (mentionsTextBlock) return true;
  if (CUSTOM_AGENT_SPEC_SCHEMA_RE.test(errorText)) return true;
  if (connectCode === 'invalid_argument' || connectCode === 'unimplemented') return true;
  if (
    (httpStatus === 400 || httpStatus === 422 || httpStatus === 501) &&
    TEXT_BLOCK_HTTP_4XX_KEYWORD_RE.test(errorText)
  ) {
    return true;
  }
  return CUSTOM_AGENT_SPEC_CONNECT_RE.test(errorText);
}

/**
 * Constructs a protobuf-JSON payload for `LanguageServerService/SendUserCascadeMessage`.
 * Supports native `items[].item.textBlock` quote blocks alongside text and optional `slashCommand`,
 * sets `cascadeConfig.plannerConfig.planModel` and `requestedModel` when a concrete model
 * enum or alias is provided, and attaches `customAgentSpec` strictly when concrete
 * `cascadeConfig.plannerConfig` is present on the same request.
 */
export function buildSendUserCascadeMessagePayload(conversationIdOrParams, message, options = {}) {
  let rawConversationId = conversationIdOrParams;
  let rawMessage = message;
  let resolvedOptions = isPlainNonArrayObject(options) ? options : {};
  if (isPlainNonArrayObject(conversationIdOrParams)) {
    rawConversationId =
      conversationIdOrParams.cascadeId ?? conversationIdOrParams.conversationId ?? '';
    rawMessage = conversationIdOrParams.text ?? conversationIdOrParams.message ?? '';
    resolvedOptions = conversationIdOrParams;
  }

  const cascadeId = String(rawConversationId || '').trim();
  const text = String(rawMessage ?? '').trim();
  const normalizedSegments = normalizeMessageSegments(resolvedOptions.segments);
  const hasEffectiveSegments = normalizedSegments.length > 0;
  const normalizedQuotes = hasEffectiveSegments
    ? normalizeMessageQuotes(normalizedSegments.filter((s) => s.type === 'quote'))
    : normalizeMessageQuotes(resolvedOptions.quotes);
  const rawMediaList = Array.isArray(resolvedOptions.media) ? resolvedOptions.media : [];
  const mediaList = [];
  for (const m of rawMediaList) {
    if (!m || typeof m !== 'object') continue;
    const mimeType = normalizeAttachmentMimeType(m.mimeType || m.mime_type || '');
    const { base64Text } = stripDataUrlPrefix(m.inlineData ?? m.inline_data ?? m.dataBase64 ?? '');
    const inlineData = String(base64Text || '').replace(/\s+/g, '');
    if (!mimeType || !inlineData) continue;
    const ext = ATTACHMENT_MIME_EXT_MAP[mimeType] || '';
    const description = sanitizeAttachmentName(m.description || m.name || '', ext);
    mediaList.push({
      mimeType,
      description,
      inlineData,
    });
  }
  const slashCommandObj = isPlainNonArrayObject(resolvedOptions.slashCommand)
    ? clonePlainValue(resolvedOptions.slashCommand)
    : null;
  const slashCommandText =
    !slashCommandObj && typeof resolvedOptions.slashCommand === 'string'
      ? resolvedOptions.slashCommand.trim()
      : '';

  if (!cascadeId) throw new Error('conversationId is required for SendUserCascadeMessage.');
  if (
    !text &&
    !hasEffectiveSegments &&
    normalizedQuotes.length === 0 &&
    !slashCommandObj &&
    !slashCommandText &&
    mediaList.length === 0
  ) {
    throw new Error('message, quotes, or media is required for SendUserCascadeMessage.');
  }

  const items = [];
  if (hasEffectiveSegments) {
    const segsToEmit = slashCommandText
      ? normalizedSegments[0]?.type === 'text'
        ? [
            { type: 'text', text: `${slashCommandText} ${normalizedSegments[0].text}` },
            ...normalizedSegments.slice(1),
          ]
        : [{ type: 'text', text: slashCommandText }, ...normalizedSegments]
      : normalizedSegments;
    for (let i = 0; i < segsToEmit.length; i++) {
      const seg = segsToEmit[i];
      if (seg.type === 'quote') {
        items.push({
          item: {
            textBlock: {
              content: seg.text,
              label: seg.label || 'Quote',
            },
          },
        });
      } else {
        const prevSeg = i > 0 ? segsToEmit[i - 1] : null;
        const nextSeg = i + 1 < segsToEmit.length ? segsToEmit[i + 1] : null;
        let segText = seg.text;
        if (prevSeg && prevSeg.type === 'quote' && !/^\s/.test(segText)) {
          segText = ` ${segText}`;
        }
        if (nextSeg && nextSeg.type === 'quote' && !/\s$/.test(segText)) {
          segText = WORKSPACE_FILE_MARKER_TRAILING_LINE_RE.test(segText)
            ? `${segText}\n\n`
            : `${segText} `;
        }
        items.push({ text: segText });
      }
    }
    if (slashCommandObj) {
      const lastItem = items[items.length - 1];
      const endsWithSpace = typeof lastItem?.text === 'string' && /\s$/.test(lastItem.text);
      if (items.length > 0 && !endsWithSpace) {
        items.push({ text: ' ' });
      }
      items.push({
        item: {
          slashCommand: slashCommandObj,
        },
      });
    }
  } else {
    if (normalizedQuotes.length > 0) {
      for (const q of normalizedQuotes) {
        items.push({
          item: {
            textBlock: {
              content: q.text,
              label: q.label || 'Quote',
            },
          },
        });
      }
    }
    if (slashCommandObj) {
      if (normalizedQuotes.length > 0) {
        items.push({ text: ' ' });
      }
      items.push({
        item: {
          slashCommand: slashCommandObj,
        },
      });
    }
    const effectiveText =
      slashCommandText && text
        ? `${slashCommandText} ${text}`
        : slashCommandText || text;
    if (effectiveText) {
      items.push({
        text: normalizedQuotes.length > 0 || slashCommandObj ? ` ${effectiveText}` : effectiveText,
      });
    } else if (items.length === 0 && mediaList.length > 0) {
      const placeholder =
        typeof resolvedOptions.emptyMediaPlaceholderText === 'string' &&
        resolvedOptions.emptyMediaPlaceholderText.trim()
          ? resolvedOptions.emptyMediaPlaceholderText.trim()
          : THREAD_ATTACHMENT_MEDIA_PLACEHOLDER;
      items.push({ text: placeholder });
    }
  }

  const body = {
    cascadeId,
    items,
  };
  if (mediaList.length > 0) {
    body.media = mediaList;
  }

  if (isPlainNonArrayObject(resolvedOptions.metadata)) {
    body.metadata = resolvedOptions.metadata;
  }

  const rawOrAlias = isPlainNonArrayObject(resolvedOptions.modelOrAlias) ? resolvedOptions.modelOrAlias : null;
  const rawEnumCandidate = trimStringOpt(resolvedOptions.modelEnum) || trimStringOpt(rawOrAlias?.model);
  let modelEnum = isConcreteModelEnum(rawEnumCandidate) ? rawEnumCandidate : '';
  let modelAlias = trimStringOpt(resolvedOptions.modelAlias) || trimStringOpt(rawOrAlias?.alias);
  const rawModel =
    trimStringOpt(resolvedOptions.modelId) ||
    trimStringOpt(resolvedOptions.model) ||
    (!modelEnum && rawEnumCandidate && !/^MODEL_/i.test(rawEnumCandidate) ? rawEnumCandidate : '');

  if (!modelEnum && !modelAlias && rawModel) {
    if (/^MODEL_ALIAS_/i.test(rawModel)) {
      modelAlias = rawModel;
    } else if (isConcreteModelEnum(rawModel)) {
      modelEnum = rawModel;
    }
  }

  let requestedModel = null;
  if (modelEnum) {
    requestedModel = { model: modelEnum };
  } else if (modelAlias) {
    requestedModel = { alias: modelAlias };
  } else if (rawModel && !isNonConcreteModelString(rawModel)) {
    requestedModel = { model: rawModel };
  }

  const hasCustomCascadeConfig = isPlainNonArrayObject(resolvedOptions.cascadeConfig);

  if (modelEnum || requestedModel || hasCustomCascadeConfig) {
    const baseCascadeConfig = hasCustomCascadeConfig ? { ...resolvedOptions.cascadeConfig } : {};
    const basePlanner = isPlainNonArrayObject(baseCascadeConfig.plannerConfig)
      ? { ...baseCascadeConfig.plannerConfig }
      : {};
    if (modelEnum) basePlanner.planModel = modelEnum;
    if (requestedModel) basePlanner.requestedModel = requestedModel;
    if (Object.keys(basePlanner).length > 0) {
      baseCascadeConfig.plannerConfig = basePlanner;
    }
    body.cascadeConfig = baseCascadeConfig;
  }

  const customAgentSpec = normalizeCustomAgentSpec(resolvedOptions.customAgentSpec);
  if (customAgentSpec && hasConcretePlannerConfig(body.cascadeConfig)) {
    body.customAgentSpec = customAgentSpec;
  }

  return body;
}

/**
 * Sends a user message via `exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`,
 * optionally switching the conversation's model via `cascadeConfig.plannerConfig`, attaching
 * native `item.textBlock` quotes (with single fail-open Markdown fallback on schema rejections),
 * and attaching `customAgentSpec` (enforcing concrete `plannerConfig` presence and fail-open
 * single retry stripping `customAgentSpec` on field/schema rejections).
 */
export async function sendUserCascadeMessage(conversationId, message, options = {}) {
  const resolvedOpts = { ...options };
  const hasExplicitEnumOrAlias = Boolean(
    resolvedOpts.modelEnum ||
      resolvedOpts.modelAlias ||
      resolvedOpts.modelOrAlias?.model ||
      resolvedOpts.modelOrAlias?.alias,
  );
  const rawModel = trimStringOpt(resolvedOpts.model) || trimStringOpt(resolvedOpts.modelId);
  const cleanLabel = sanitizeModelDisplayText(rawModel);

  if (
    !hasExplicitEnumOrAlias &&
    rawModel &&
    !/^MODEL_/i.test(rawModel) &&
    !isTierAlias(rawModel) &&
    !NON_CONCRETE_PLANNER_ALIAS_RE.test(rawModel) &&
    !NON_CONCRETE_PLANNER_EFFORT_RE.test(rawModel) &&
    !INTERNAL_UI_MODEL_KEY_RE.test(rawModel)
  ) {
    const models = await getSelectableModels({ timeoutMs: 2500 });
    const lower = rawModel.toLowerCase();
    const cleanLower = cleanLabel.toLowerCase();
    const matched =
      models.find(
        (m) =>
          m.id === rawModel ||
          m.modelId === rawModel ||
          m.modelEnum === rawModel ||
          m.label === rawModel ||
          (cleanLabel && m.label === cleanLabel),
      ) ||
      models.find(
        (m) =>
          m.id.toLowerCase() === lower ||
          m.modelId.toLowerCase() === lower ||
          m.label.toLowerCase() === lower ||
          (cleanLower && m.label.toLowerCase() === cleanLower),
      ) ||
      null;
    if (matched) {
      if (matched.modelEnum) resolvedOpts.modelEnum = matched.modelEnum;
      if (matched.modelOrAlias) resolvedOpts.modelOrAlias = matched.modelOrAlias;
      if (matched.modelId || matched.id) {
        resolvedOpts.modelId = matched.modelId || matched.id;
      }
    }
  }

  const normalizedSegments = normalizeMessageSegments(resolvedOpts.segments);
  const hasSegmentQuotes = normalizedSegments.some((s) => s.type === 'quote');
  const normalizedQuotes =
    normalizedSegments.length > 0
      ? normalizeMessageQuotes(normalizedSegments.filter((s) => s.type === 'quote'))
      : normalizeMessageQuotes(resolvedOpts.quotes);
  const payload = buildSendUserCascadeMessagePayload(conversationId, message, resolvedOpts);
  if (payload.customAgentSpec && !hasConcretePlannerConfig(payload.cascadeConfig)) {
    delete payload.customAgentSpec;
  }
  const timeoutMs = resolvedOpts.timeoutMs || 10000;
  try {
    return await connectPost(LS_SVC, 'SendUserCascadeMessage', payload, timeoutMs);
  } catch (err) {
    const { errorText } = extractConnectErrorParts(err);
    const mentionsMediaExplicit =
      Array.isArray(payload.media) &&
      payload.media.length > 0 &&
      /\b(?:media|inlineData|inline_data|mimeType|mime_type)\b/i.test(errorText);
    const textBlockRejected =
      (normalizedQuotes.length > 0 || hasSegmentQuotes) &&
      !mentionsMediaExplicit &&
      isTextBlockRejectionError(err);
    const customAgentRejected =
      Boolean(payload.customAgentSpec) &&
      !mentionsMediaExplicit &&
      isCustomAgentSpecRejectionError(err);

    if (textBlockRejected || customAgentRejected) {
      const explicitTextBlock =
        textBlockRejected && TEXT_BLOCK_EXPLICIT_RE.test(errorText);
      const explicitCustomAgent =
        customAgentRejected && CUSTOM_AGENT_SPEC_EXPLICIT_RE.test(errorText);

      const fallbackOpts = { ...resolvedOpts };
      let fallbackMessage = message;
      if (textBlockRejected && (!explicitCustomAgent || explicitTextBlock)) {
        fallbackOpts.quotes = [];
        delete fallbackOpts.segments;
        fallbackMessage = hasSegmentQuotes
          ? formatSegmentsAsMarkdown(normalizedSegments)
          : formatQuotesAsMarkdown(normalizedQuotes, String(message ?? '').trim());
      }
      if (customAgentRejected && (!explicitTextBlock || explicitCustomAgent)) {
        delete fallbackOpts.customAgentSpec;
      }
      const fallbackPayload = buildSendUserCascadeMessagePayload(
        conversationId,
        fallbackMessage,
        fallbackOpts,
      );
      return connectPost(LS_SVC, 'SendUserCascadeMessage', fallbackPayload, timeoutMs);
    }
    throw err;
  }
}

const CASCADE_NOT_RUNNING_ERR_RE =
  /cascade\s+not\s+found|run\s+state\s+not\s+found|not\s+running|already\s+idle|no\s+active\s+(?:cascade|invocation|run)/i;
const TRANSPORT_OR_AUTH_ERR_RE =
  /not\s+available\s+yet|timed\s+out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|invalid_argument|unauthenticated|permission_denied|unimplemented|404\s+page\s+not\s+found|\bHTTP\s+(?:401|403|501|502|503|504)\b/i;

/**
 * Classifies whether an error returned by CancelCascadeInvocation indicates the target
 * cascade has already finished / has no active run state rather than a transport, auth,
 * validation, or generic 5xx server failure.
 */
export function isCascadeNotRunningError(err) {
  if (!err) return false;
  const code = String(err.code || '').trim().toUpperCase();
  if (
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH'
  ) {
    return false;
  }
  const msg = String(err.message || err || '');
  if (!msg || TRANSPORT_OR_AUTH_ERR_RE.test(msg)) {
    return false;
  }
  return CASCADE_NOT_RUNNING_ERR_RE.test(msg);
}

/**
 * Cancels an active cascade invocation via `exa.language_server_pb.LanguageServerService/CancelCascadeInvocation`.
 * Request payload strictly uses `{ cascadeId, killBackgroundTasks, notifyParent? }`.
 * Propagates transport/auth/5xx errors without swallowing them.
 */
export async function cancelCascadeInvocation(
  conversationId,
  { killBackgroundTasks = true, notifyParent, timeoutMs = 8000 } = {},
) {
  const cascadeId = String(conversationId || '').trim();
  if (!cascadeId) {
    throw new Error('conversationId is required for CancelCascadeInvocation.');
  }
  const payload = {
    cascadeId,
    killBackgroundTasks: Boolean(killBackgroundTasks),
  };
  if (notifyParent !== undefined && notifyParent !== null) {
    payload.notifyParent = Boolean(notifyParent);
  }
  return connectPost(LS_SVC, 'CancelCascadeInvocation', payload, timeoutMs);
}

/**
 * Force-stops an entire conversation and nested subagent cascade tree via
 * `exa.language_server_pb.LanguageServerService/ForceStopCascadeTree`.
 * Request payload strictly uses `{ conversationId }`.
 */
export async function forceStopCascadeTree(conversationId, { timeoutMs = 8000 } = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId) {
    throw new Error('conversationId is required for ForceStopCascadeTree.');
  }
  return connectPost(LS_SVC, 'ForceStopCascadeTree', { conversationId: convId }, timeoutMs);
}

const PLUGIN_ROOT_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function safeRealpathOptional(targetPath) {
  if (!targetPath) return '';
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function decodePluginRootFileUri(raw) {
  const s = String(raw || '').trim();
  if (!/^file:/i.test(s)) return s;
  if (PLUGIN_ROOT_CONTROL_CHAR_RE.test(s) || /[?#]/.test(s)) return '';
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
  if (!decoded || PLUGIN_ROOT_CONTROL_CHAR_RE.test(decoded) || decoded.includes('\u00b7')) {
    return '';
  }
  if (/^\/[A-Za-z]:/.test(decoded)) {
    decoded = decoded.slice(1);
  }
  if (!decoded.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(decoded)) {
    return '';
  }
  return decoded;
}

function stripWindowsExtendedPathPrefix(p) {
  const s = String(p || '');
  if (/^\\\\\?\\UNC\\/i.test(s)) {
    return `\\\\${s.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (/^\/\/\?\/UNC\//i.test(s)) {
    return `//${s.slice('//?/UNC/'.length)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:(?:[\\/]|$)/.test(s)) {
    return s.slice('\\\\?\\'.length);
  }
  if (/^\/\/\?\/[A-Za-z]:(?:[\\/]|$)/.test(s)) {
    return s.slice('//?/'.length);
  }
  return s;
}

function isWindowsPathCandidate(p) {
  return /^[A-Za-z]:(?:[\\/]|$)|^\\\\[^\\]|^\/\/[^/]/.test(p);
}

/**
 * Normalizes a filesystem path or `file://` URI for cross-process pluginRoot matching
 * (handles Windows extended/UNC prefixes, symlinks, and trailing slashes).
 */
export function normalizePluginRootPath(pluginRoot) {
  const raw = String(pluginRoot || '').trim();
  if (!raw || PLUGIN_ROOT_CONTROL_CHAR_RE.test(raw)) return '';
  const decoded = decodePluginRootFileUri(raw);
  if (!decoded) return '';

  const preStripped = stripWindowsExtendedPathPrefix(decoded);
  const winStyle = process.platform === 'win32' || isWindowsPathCandidate(preStripped);
  let resolved = winStyle && process.platform !== 'win32' ? win32Path.resolve(preStripped) : resolve(preStripped);
  if (process.platform === 'win32' || !winStyle) {
    const real = safeRealpathOptional(resolved);
    if (real) resolved = real;
  }

  const stripped = stripWindowsExtendedPathPrefix(resolved);
  const isUnc = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]/.test(stripped);
  const body = isUnc ? stripped.slice(2) : stripped;
  let normalized = `${isUnc ? '//' : ''}${body.replace(/[\\/]+/g, '/')}`;
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return winStyle ? normalized.toLowerCase() : normalized;
}

/**
 * Derives the expected Antigravity MCP server name (e.g. `apt_coordinator`)
 * from `plugin.json` (`name`) and `mcp_config.json` (`mcpServers` key).
 */
export function deriveAptMcpExpectedName(pluginRoot = '') {
  let pluginName = 'apt';
  let serverKey = 'coordinator';
  if (pluginRoot) {
    try {
      const manifestRaw = readFileSync(join(String(pluginRoot), 'plugin.json'), 'utf8');
      const manifestName = String(JSON.parse(manifestRaw)?.name || '').trim();
      if (manifestName) pluginName = manifestName;
    } catch {
      // Fall back to default plugin name
    }
    try {
      const mcpCfgRaw = readFileSync(join(String(pluginRoot), 'mcp_config.json'), 'utf8');
      const mcpServers = JSON.parse(mcpCfgRaw)?.mcpServers;
      if (mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers)) {
        const keys = Object.keys(mcpServers).map((k) => String(k || '').trim()).filter(Boolean);
        if (keys.includes('coordinator')) {
          serverKey = 'coordinator';
        } else if (keys.length === 1) {
          serverKey = keys[0];
        }
      }
    } catch {
      // Fall back to default mcpServers key
    }
  }
  return `${pluginName}_${serverKey}`;
}

/**
 * Queries current MCP server states via
 * `POST /exa.language_server_pb.LanguageServerService/GetMcpServerStates`.
 */
export async function getMcpServerStates(endpoint, { timeoutMs = 6000 } = {}) {
  const options = endpoint !== undefined && endpoint !== null ? { endpoint } : {};
  return connectPost(LS_SVC, 'GetMcpServerStates', {}, timeoutMs, options);
}

/**
 * Restarts a single target MCP server via
 * `POST /exa.language_server_pb.LanguageServerService/RefreshMcpServers`.
 * Fail-closed: `serverName` must be a non-empty trimmed string (never sends `{}`).
 */
export async function refreshMcpServer(endpoint, serverName, { timeoutMs = 12000 } = {}) {
  const normalizedName = typeof serverName === 'string' ? serverName.trim() : '';
  if (!normalizedName || PLUGIN_ROOT_CONTROL_CHAR_RE.test(normalizedName)) {
    const err = new Error('serverName must be a non-empty string for RefreshMcpServers.');
    err.code = 'INVALID_MCP_SERVER_NAME';
    throw err;
  }
  const options = endpoint !== undefined && endpoint !== null ? { endpoint } : {};
  return connectPost(LS_SVC, 'RefreshMcpServers', { serverName: normalizedName }, timeoutMs, options);
}

/**
 * Precisely resolves this plugin's `serverName` from a `GetMcpServerStates` response.
 * Prioritizes exact `normalizePluginRootPath(spec.pluginRoot) === normalizePluginRootPath(pluginRoot)`.
 * Only when `pluginRoot` is missing may it match an exact, unique `expectedName` (never fuzzy).
 */
export function resolveAptMcpServerName(statesResp, pluginRoot = '', expectedName = '') {
  const rawList = Array.isArray(statesResp)
    ? statesResp
    : Array.isArray(statesResp?.states)
      ? statesResp.states
      : Array.isArray(statesResp?.serverStates)
        ? statesResp.serverStates
        : Array.isArray(statesResp?.mcpServerStates)
          ? statesResp.mcpServerStates
          : [];
  if (rawList.length === 0) return '';

  const entries = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const spec = item.spec && typeof item.spec === 'object' ? item.spec : item;
    const serverName = String(spec.serverName || item.serverName || '').trim();
    if (!serverName) continue;
    const rawRoot = String(spec.pluginRoot || item.pluginRoot || '').trim();
    const rootNorm = rawRoot ? normalizePluginRootPath(rawRoot) : '';
    entries.push({ serverName, rawRoot, rootNorm });
  }
  if (entries.length === 0) return '';

  const targetExpected = typeof expectedName === 'string' ? expectedName.trim() : '';
  const hasPluginRootArg = Boolean(String(pluginRoot || '').trim());
  if (hasPluginRootArg) {
    const targetRootNorm = normalizePluginRootPath(pluginRoot);
    if (!targetRootNorm) return '';
    const rootMatches = entries.filter((e) => e.rootNorm && e.rootNorm === targetRootNorm);
    if (rootMatches.length === 1) {
      return rootMatches[0].serverName;
    }
    if (rootMatches.length > 1) {
      if (!targetExpected) return '';
      const exactInRoot = rootMatches.filter((e) => e.serverName === targetExpected);
      return exactInRoot.length === 1 ? exactInRoot[0].serverName : '';
    }
    if (!targetExpected) return '';
    const missingRootMatches = entries.filter((e) => !e.rootNorm && e.serverName === targetExpected);
    return missingRootMatches.length === 1 ? missingRootMatches[0].serverName : '';
  }

  if (!targetExpected) return '';
  const exactMatches = entries.filter((e) => e.serverName === targetExpected);
  return exactMatches.length === 1 ? exactMatches[0].serverName : '';
}
