import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertNotForbiddenHostStateDir, getStateDir } from '../ls-client.mjs';
import { assertSafeStorageAncestors, REMOTE_AUTH_DIRNAME } from './auth.mjs';

export const TAILSCALE_ADMIN_DNS_URL = 'https://login.tailscale.com/admin/dns';
export const TAILSCALE_SUGGESTED_PORTS = Object.freeze([443, 8443, 8444, 9443, 47822, 47823]);
export const MANAGED_TAILSCALE_SERVE_FILENAME = 'managed-tailscale-serve.json';

const READ_TIMEOUT_MS = 4000;
const WRITE_TIMEOUT_MS = 8000;
const MAX_CLI_OUTPUT_BYTES = 1024 * 1024;
const MAX_CLI_ERROR_LEN = 300;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const ANSI_ESCAPE_RE =
  /(?:\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-_])/g;
const TAILSCALE_DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const SAFE_LOCAL_TARGET_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const ATOMIC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncBrief(ms) {
  try {
    Atomics.wait(ATOMIC_SLEEP_BUF, 0, 0, ms);
  } catch {
    // Ignore when Atomics.wait is unavailable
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

function tryChmod(targetPath, mode) {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Windows ACLs may ignore POSIX mode bits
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

function sanitizeShortText(raw, maxLen = 64) {
  const clean = String(raw ?? '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\u00b7+/g, '-')
    .trim();
  return clean.slice(0, maxLen);
}

function sanitizeCliErrorText(rawText, fallback = '', maxLen = MAX_CLI_ERROR_LEN) {
  const clean = String(rawText ?? '')
    .replace(ANSI_ESCAPE_RE, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\u00b7+/g, '-')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const chosen = clean || String(fallback ?? '').trim();
  if (!chosen) return '';
  if (chosen.length <= maxLen) return chosen;
  return `${chosen.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

export function normalizeTailscaleDnsName(raw) {
  const clean = String(raw ?? '')
    .trim()
    .replace(/\.$/, '')
    .toLowerCase();
  if (!clean || clean.length > 253 || clean.includes('..')) return '';
  if (!TAILSCALE_DNS_NAME_RE.test(clean)) return '';
  return clean;
}

export function sanitizeTailscaleActionUrl(rawUrl, fallback = '') {
  const candidate = String(rawUrl ?? '').trim();
  if (!candidate || CONTROL_CHARS_RE.test(candidate)) {
    return fallback ? sanitizeTailscaleActionUrl(fallback, '') : '';
  }
  if (!/^https:\/\/login\.tailscale\.com\//i.test(candidate)) {
    return fallback ? sanitizeTailscaleActionUrl(fallback, '') : '';
  }
  try {
    const u = new URL(candidate);
    if (
      u.protocol !== 'https:' ||
      u.hostname.toLowerCase() !== 'login.tailscale.com' ||
      u.username ||
      u.password ||
      u.port
    ) {
      return fallback ? sanitizeTailscaleActionUrl(fallback, '') : '';
    }
    return u.href;
  } catch {
    return fallback ? sanitizeTailscaleActionUrl(fallback, '') : '';
  }
}

export function extractSafeTailscaleActionUrl(rawText, fallback = TAILSCALE_ADMIN_DNS_URL) {
  const text = String(rawText ?? '').replace(ANSI_ESCAPE_RE, ' ');
  const matches = text.match(/https:\/\/[^\s"'<>)\]]+/gi) || [];
  for (const m of matches) {
    const cleaned = m.replace(/[.,;:!?]+$/, '');
    const safe = sanitizeTailscaleActionUrl(cleaned, '');
    if (safe) return safe;
  }
  return fallback ? sanitizeTailscaleActionUrl(fallback, '') : '';
}

function normalizeProxyTarget(rawTarget) {
  const raw = String(rawTarget ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      const cleanOrigin = `${u.protocol}//${u.host.toLowerCase()}`;
      const pathPart = u.pathname && u.pathname !== '/' ? u.pathname : '';
      return `${cleanOrigin}${pathPart}${u.search || ''}`;
    }
  } catch {
    // Non-URL target (e.g. tcp:// or static string)
  }
  return raw.replace(/\/+$/, '');
}

function isTestIsolationActive() {
  return (
    String(process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR || '').trim() === '1' ||
    String(process.env.APT_FORBID_HOST_TAILSCALE_CLI || '').trim() === '1'
  );
}

/**
 * Resolves the Tailscale CLI binary path using pure static path inspection
 * (no synchronous `where.exe` / `which` blocking the event loop).
 */
export function resolveTailscaleCliPath({
  platform = process.platform,
  env = process.env,
  existsSyncFn = existsSync,
  tailscaleBinaryPath = '',
} = {}) {
  const explicit = String(tailscaleBinaryPath || '').trim();
  if (explicit && !CONTROL_CHARS_RE.test(explicit)) {
    return explicit;
  }

  const checkExists = typeof existsSyncFn === 'function' ? existsSyncFn : existsSync;
  const candidates = [];

  if (platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    );
    const localAppData = String(env?.LOCALAPPDATA || '').trim();
    if (localAppData && !CONTROL_CHARS_RE.test(localAppData)) {
      const sep = localAppData.endsWith('\\') || localAppData.endsWith('/') ? '' : '\\';
      candidates.push(`${localAppData}${sep}Tailscale\\tailscale.exe`);
    }
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
    );
  } else {
    candidates.push('/usr/bin/tailscale', '/usr/local/bin/tailscale');
  }

  for (const candidate of candidates) {
    try {
      if (checkExists(candidate)) return candidate;
    } catch {
      // Ignore stat error and continue static candidates
    }
  }
  return 'tailscale';
}

async function runTailscaleCli(args, { timeoutMs = READ_TIMEOUT_MS, deps = {} } = {}) {
  const safeArgs = Array.isArray(args) ? args.map((a) => String(a ?? '')) : [];
  for (const arg of safeArgs) {
    if (CONTROL_CHARS_RE.test(arg)) {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        errorCode: 'invalid_cli_argument',
        error: 'Tailscale CLI arguments must not contain control characters.',
      };
    }
  }

  const hasMockRunner = typeof deps?.runTailscale === 'function';
  if (isTestIsolationActive() && !hasMockRunner) {
    return {
      ok: false,
      skippedInTestIsolation: true,
      exitCode: null,
      stdout: '',
      stderr: '',
      errorCode: 'skipped_in_test_isolation',
      error: 'Skipped Tailscale CLI execution in test isolation mode.',
    };
  }

  const binPath = resolveTailscaleCliPath({
    platform: deps?.platform,
    env: deps?.env,
    existsSyncFn: deps?.existsSync,
    tailscaleBinaryPath: deps?.tailscaleBinaryPath,
  });

  if (hasMockRunner) {
    try {
      const rawRes = await deps.runTailscale(safeArgs, { timeoutMs, binPath });
      if (!rawRes || typeof rawRes !== 'object') {
        return {
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: '',
          errorCode: 'tailscale_cli_failed',
          error: 'Invalid mock Tailscale runner result.',
        };
      }
      const code = rawRes.code;
      const exitCode =
        typeof rawRes.exitCode === 'number'
          ? rawRes.exitCode
          : typeof code === 'number'
            ? code
            : rawRes.ok === false
              ? 1
              : 0;
      const notInstalled = Boolean(rawRes.notInstalled || code === 'ENOENT');
      const timedOut = Boolean(rawRes.timedOut || code === 'ETIMEDOUT');
      const ok = rawRes.ok !== undefined ? Boolean(rawRes.ok) : !notInstalled && !timedOut && exitCode === 0;
      return {
        ok,
        notInstalled,
        timedOut,
        exitCode,
        stdout: String(rawRes.stdout ?? ''),
        stderr: String(rawRes.stderr ?? ''),
        errorCode: String(
          rawRes.errorCode ||
            (notInstalled ? 'tailscale_not_installed' : timedOut ? 'tailscale_cli_timeout' : ok ? '' : 'tailscale_cli_failed'),
        ),
        error: sanitizeCliErrorText(rawRes.error || rawRes.stderr || ''),
      };
    } catch (err) {
      const notInstalled = err?.code === 'ENOENT';
      const timedOut = Boolean(err?.killed || err?.code === 'ETIMEDOUT');
      return {
        ok: false,
        notInstalled,
        timedOut,
        exitCode: typeof err?.code === 'number' ? err.code : null,
        stdout: String(err?.stdout || ''),
        stderr: String(err?.stderr || ''),
        errorCode: notInstalled
          ? 'tailscale_not_installed'
          : timedOut
            ? 'tailscale_cli_timeout'
            : 'tailscale_cli_failed',
        error: sanitizeCliErrorText(err?.message || err, 'Tailscale command failed.'),
      };
    }
  }

  return new Promise((resolvePromise) => {
    execFile(
      binPath,
      safeArgs,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_CLI_OUTPUT_BYTES,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({
            ok: true,
            notInstalled: false,
            timedOut: false,
            exitCode: 0,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            errorCode: '',
            error: '',
          });
          return;
        }
        const notInstalled = err?.code === 'ENOENT';
        const timedOut = Boolean(err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT');
        resolvePromise({
          ok: false,
          notInstalled,
          timedOut,
          exitCode: typeof err?.code === 'number' ? err.code : null,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          errorCode: notInstalled
            ? 'tailscale_not_installed'
            : timedOut
              ? 'tailscale_cli_timeout'
              : 'tailscale_cli_failed',
          error: sanitizeCliErrorText(err?.message || stderr, 'Tailscale command failed.'),
        });
      },
    );
  });
}

function resolveRemoteStatePaths(stateDir = '') {
  const baseStateDir = String(stateDir || '').trim() ? resolve(String(stateDir).trim()) : getStateDir();
  assertNotForbiddenHostStateDir(baseStateDir, 'tailscale-serve:resolvePaths');
  const remoteDir = join(baseStateDir, REMOTE_AUTH_DIRNAME);
  const filePath = join(remoteDir, MANAGED_TAILSCALE_SERVE_FILENAME);
  return { baseStateDir, remoteDir, filePath };
}

export function getManagedTailscaleServePath(stateDir = '') {
  return resolveRemoteStatePaths(stateDir).filePath;
}

function normalizeManagedRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.managed !== true) return null;
  const httpsPort = Number(raw.httpsPort);
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) return null;
  const localTarget = normalizeProxyTarget(raw.localTarget);
  if (!SAFE_LOCAL_TARGET_RE.test(localTarget)) return null;
  const dnsName = normalizeTailscaleDnsName(raw.dnsName);
  if (!dnsName) return null;
  let publicOrigin = '';
  try {
    const u = new URL(String(raw.publicOrigin || '').trim());
    if (u.protocol === 'https:' && !u.username && !u.password && (!u.pathname || u.pathname === '/') && !u.search && !u.hash) {
      publicOrigin = u.origin;
    }
  } catch {
    publicOrigin = '';
  }
  if (!publicOrigin) return null;
  return {
    managed: true,
    httpsPort,
    localTarget,
    dnsName,
    publicOrigin,
    updatedAt: String(raw.updatedAt || ''),
  };
}

export function readManagedTailscaleServeState(stateDir = '') {
  const { remoteDir, filePath } = resolveRemoteStatePaths(stateDir);
  assertSafeStorageAncestors(remoteDir, { label: 'tailscale serve state' });
  const dirLst = safeLstat(remoteDir);
  if (!dirLst) return null;
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new Error('Unsafe tailscale serve state directory: symbolic link or non-directory detected.');
  }
  const realRemoteDir = realpathSync(remoteDir);
  const canonicalPath = join(realRemoteDir, MANAGED_TAILSCALE_SERVE_FILENAME);
  const fileLst = safeLstat(canonicalPath);
  if (!fileLst) return null;
  if (fileLst.isSymbolicLink() || !fileLst.isFile()) {
    throw new Error('Unsafe tailscale serve ownership file: symbolic link or non-file detected.');
  }
  const realFile = realpathSync(canonicalPath);
  if (!isSameOrDescendantPath(realRemoteDir, dirname(realFile))) {
    throw new Error('Unsafe tailscale serve ownership file: path escapes storage directory.');
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(canonicalPath, flags);
  try {
    const rawText = readFileSync(fd, 'utf8');
    if (!rawText.trim()) return null;
    const parsed = JSON.parse(rawText);
    return normalizeManagedRecord(parsed);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function writeManagedTailscaleServeState(stateDir = '', record) {
  const { remoteDir } = resolveRemoteStatePaths(stateDir);
  assertSafeStorageAncestors(remoteDir, { label: 'tailscale serve state' });

  let dirLst = safeLstat(remoteDir);
  if (!dirLst) {
    mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
    tryChmod(remoteDir, 0o700);
    assertSafeStorageAncestors(remoteDir, { label: 'tailscale serve state' });
    dirLst = safeLstat(remoteDir);
  }
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new Error('Unsafe tailscale serve state directory: symbolic link or non-directory detected.');
  }
  tryChmod(remoteDir, 0o700);

  const realRemoteDir = realpathSync(remoteDir);
  const canonicalPath = join(realRemoteDir, MANAGED_TAILSCALE_SERVE_FILENAME);
  const existingLst = safeLstat(canonicalPath);
  if (existingLst) {
    if (existingLst.isSymbolicLink() || !existingLst.isFile()) {
      throw new Error('Unsafe tailscale serve ownership file: symbolic link or non-file detected.');
    }
    const realExisting = realpathSync(canonicalPath);
    if (!isSameOrDescendantPath(realRemoteDir, dirname(realExisting))) {
      throw new Error('Unsafe tailscale serve ownership file: path escapes storage directory.');
    }
  }

  const normalized = normalizeManagedRecord(record);
  if (!normalized) {
    throw new Error('Refusing to persist invalid managed Tailscale Serve ownership state.');
  }
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;
  const tmpPath = join(
    realRemoteDir,
    `${MANAGED_TAILSCALE_SERVE_FILENAME}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0);

  let fd = null;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    try {
      writeSync(fd, payload, 0, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
      fd = null;
    }
    tryChmod(tmpPath, 0o600);

    const retryDelays = [0, 4, 8, 12, 16];
    let lastErr = null;
    for (let attempt = 0; attempt < retryDelays.length; attempt++) {
      if (retryDelays[attempt] > 0) sleepSyncBrief(retryDelays[attempt]);
      const preRenameLst = safeLstat(canonicalPath);
      if (preRenameLst && (preRenameLst.isSymbolicLink() || !preRenameLst.isFile())) {
        throw new Error('Unsafe tailscale serve ownership file appeared during atomic replace.');
      }
      try {
        renameSync(tmpPath, canonicalPath);
        tryChmod(canonicalPath, 0o600);
        return normalized;
      } catch (err) {
        lastErr = err;
        const code = err?.code || '';
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
          break;
        }
      }
    }
    throw lastErr || new Error('Failed to atomically persist Tailscale Serve ownership file.');
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore missing temp file
    }
  }
}

function removeManagedTailscaleServeState(stateDir = '') {
  const { remoteDir } = resolveRemoteStatePaths(stateDir);
  assertSafeStorageAncestors(remoteDir, { label: 'tailscale serve state' });
  const dirLst = safeLstat(remoteDir);
  if (!dirLst) return false;
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new Error('Unsafe tailscale serve state directory: symbolic link or non-directory detected.');
  }
  const realRemoteDir = realpathSync(remoteDir);
  const canonicalPath = join(realRemoteDir, MANAGED_TAILSCALE_SERVE_FILENAME);
  const fileLst = safeLstat(canonicalPath);
  if (!fileLst) return false;
  if (fileLst.isSymbolicLink() || !fileLst.isFile()) {
    throw new Error('Unsafe tailscale serve ownership file: symbolic link or non-file detected.');
  }
  const realFile = realpathSync(canonicalPath);
  if (!isSameOrDescendantPath(realRemoteDir, dirname(realFile))) {
    throw new Error('Unsafe tailscale serve ownership file: path escapes storage directory.');
  }
  try {
    unlinkSync(canonicalPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function parsePortFromHostPortKey(rawKey, defaultPort = 443) {
  const key = String(rawKey || '').trim();
  const m = key.match(/:(\d+)$/);
  if (!m) return defaultPort;
  const p = Number(m[1]);
  return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : defaultPort;
}

function ensurePortEntry(portMap, port) {
  let entry = portMap.get(port);
  if (!entry) {
    entry = {
      port,
      handlers: [],
      hasTcpRule: false,
      isFunnel: false,
      hasHttpScheme: false,
      hasUnknownRule: false,
      tcpSummary: '',
    };
    portMap.set(port, entry);
  }
  return entry;
}

function ingestServeSectionIntoMap(section, portMap) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) return;

  const webPortsFound = new Set();
  if (section.Web && typeof section.Web === 'object') {
    for (const [hostPortKey, webSpec] of Object.entries(section.Web)) {
      const port = parsePortFromHostPortKey(hostPortKey, 443);
      const entry = ensurePortEntry(portMap, port);
      webPortsFound.add(port);
      const handlers = webSpec?.Handlers && typeof webSpec.Handlers === 'object' ? webSpec.Handlers : {};
      for (const [mountPath, handlerSpec] of Object.entries(handlers)) {
        const cleanPath = String(mountPath || '/').trim() || '/';
        if (!handlerSpec || typeof handlerSpec !== 'object') {
          entry.handlers.push({ path: cleanPath, kind: 'other', target: 'unknown' });
          continue;
        }
        if (typeof handlerSpec.Proxy === 'string' && handlerSpec.Proxy.trim()) {
          entry.handlers.push({
            path: cleanPath,
            kind: 'proxy',
            target: normalizeProxyTarget(handlerSpec.Proxy),
          });
        } else if (typeof handlerSpec.Path === 'string' && handlerSpec.Path.trim()) {
          entry.handlers.push({
            path: cleanPath,
            kind: 'path',
            target: `path:${handlerSpec.Path.trim()}`,
          });
        } else if (handlerSpec.Text !== undefined) {
          entry.handlers.push({
            path: cleanPath,
            kind: 'text',
            target: 'text',
          });
        } else if (typeof handlerSpec.Redirect === 'string' && handlerSpec.Redirect.trim()) {
          entry.handlers.push({
            path: cleanPath,
            kind: 'redirect',
            target: normalizeProxyTarget(handlerSpec.Redirect),
          });
        } else {
          entry.handlers.push({
            path: cleanPath,
            kind: 'other',
            target: 'unknown',
          });
        }
      }
    }
  }

  if (section.TCP && typeof section.TCP === 'object') {
    for (const [portKey, tcpSpec] of Object.entries(section.TCP)) {
      const port = Number(portKey);
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const entry = ensurePortEntry(portMap, port);
      const hasForward = Boolean(tcpSpec?.TCPForward || tcpSpec?.TerminateTLS);
      const isPureHttpsWithWeb = Boolean(tcpSpec?.HTTPS === true && !hasForward && webPortsFound.has(port));
      if (!isPureHttpsWithWeb) {
        entry.hasTcpRule = true;
        if (tcpSpec?.TCPForward) {
          entry.tcpSummary = `tcp://${String(tcpSpec.TCPForward).trim()}`;
        } else if (tcpSpec?.TerminateTLS) {
          entry.tcpSummary = `tls-terminated-tcp://${String(tcpSpec.TerminateTLS).trim()}`;
        } else if (!entry.tcpSummary) {
          entry.tcpSummary = 'tcp';
        }
      }
    }
  }

  if (section.AllowFunnel && typeof section.AllowFunnel === 'object') {
    for (const [hostPortKey, allowed] of Object.entries(section.AllowFunnel)) {
      if (allowed === true) {
        const port = parsePortFromHostPortKey(hostPortKey, 443);
        const entry = ensurePortEntry(portMap, port);
        entry.isFunnel = true;
      }
    }
  }
}

export function parseServeStatusJson(rawJsonText) {
  const raw = String(rawJsonText ?? '').trim();
  const portMap = new Map();
  if (!raw || raw === 'null') return portMap;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return portMap;
  }
  ingestServeSectionIntoMap(parsed, portMap);
  if (parsed.Foreground && typeof parsed.Foreground === 'object') {
    for (const fgSection of Object.values(parsed.Foreground)) {
      ingestServeSectionIntoMap(fgSection, portMap);
    }
  }
  return portMap;
}

export function parseServeStatusText(rawText) {
  const portMap = new Map();
  const lines = String(rawText ?? '').split(/\r?\n/);
  let currentHttpsEntry = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^no serve config/i.test(line)) {
      currentHttpsEntry = null;
      continue;
    }

    const webMatch = line.match(
      /^(https?):\/\/(?:\[[^\]]+\]|[^\s/:]+)(?::(\d+))?(?:\s+\(([^)]+)\))?/i,
    );
    if (webMatch) {
      const scheme = webMatch[1].toLowerCase();
      const port = webMatch[2] ? Number(webMatch[2]) : scheme === 'https' ? 443 : 80;
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        currentHttpsEntry = ensurePortEntry(portMap, port);
        if (scheme !== 'https') {
          currentHttpsEntry.hasHttpScheme = true;
          currentHttpsEntry.hasUnknownRule = true;
        }
        if (webMatch[3] && /\bfunnel\s+on\b/i.test(webMatch[3])) {
          currentHttpsEntry.isFunnel = true;
        }
      } else {
        currentHttpsEntry = null;
      }
      continue;
    }

    const tcpMatch = line.match(
      /^(tcp|tls-terminated-tcp):\/\/(?:\[[^\]]+\]|[^\s/:]+):(\d+)/i,
    );
    if (tcpMatch) {
      currentHttpsEntry = null;
      const port = Number(tcpMatch[2]);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        const entry = ensurePortEntry(portMap, port);
        entry.hasTcpRule = true;
        entry.tcpSummary = tcpMatch[1].toLowerCase();
      }
      continue;
    }

    const isIndentedOrTreeLine = /^(?:\s|[|`\\+])/.test(rawLine) || line.startsWith('/');
    if (!isIndentedOrTreeLine) {
      const opaquePortMatch = line.match(/^[a-z0-9+.-]+:\/\/(?:\[[^\]]+\]|[^\s/:]+):(\d+)/i);
      if (opaquePortMatch) {
        const port = Number(opaquePortMatch[1]);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          const entry = ensurePortEntry(portMap, port);
          entry.hasUnknownRule = true;
          entry.tcpSummary = sanitizeShortText(line, 64) || 'occupied';
        }
      }
      currentHttpsEntry = null;
      continue;
    }

    if (currentHttpsEntry) {
      const handlerMatch = line.match(
        /^[|`\\+\-\s]*(\/\S*)\s+(proxy|path|text|redirect)\s+(.+)$/i,
      );
      if (handlerMatch) {
        const mountPath = handlerMatch[1].trim() || '/';
        const kind = handlerMatch[2].toLowerCase();
        const rawVal = handlerMatch[3].trim();
        const target =
          kind === 'proxy' || kind === 'redirect' ? normalizeProxyTarget(rawVal) : `${kind}:${rawVal}`;
        currentHttpsEntry.handlers.push({ path: mountPath, kind, target });
        continue;
      }
      const tcpForwardMatch = line.match(
        /^[|`\\+\-\s]*(tcp:\/\/\S+|localhost:\d+|\[[^\]]+\]:\d+|\d+\.\d+\.\d+\.\d+:\d+)/i,
      );
      if (tcpForwardMatch) {
        currentHttpsEntry.hasTcpRule = true;
        currentHttpsEntry.tcpSummary = tcpForwardMatch[1];
        continue;
      }
      if (/^[|`\\+\-\s]+$/.test(line)) {
        continue;
      }
      const subPathLikeMatch = line.match(/^[|`\\+\-\s]*(\/\S*)(?:\s+.*)?$/);
      currentHttpsEntry.hasUnknownRule = true;
      currentHttpsEntry.handlers.push({
        path: subPathLikeMatch ? subPathLikeMatch[1].trim() || '/' : '?',
        kind: 'unknown',
        target: sanitizeShortText(line.replace(/^[|`\\+\-\s]+/, ''), 64) || 'unknown',
      });
    }
  }
  return portMap;
}

async function fetchServeStatusMap(deps = {}) {
  const jsonRes = await runTailscaleCli(['serve', 'status', '--json'], {
    timeoutMs: READ_TIMEOUT_MS,
    deps,
  });
  if (jsonRes.skippedInTestIsolation || jsonRes.notInstalled || jsonRes.timedOut) {
    return { ok: false, ...jsonRes, portMap: new Map() };
  }
  if (jsonRes.ok) {
    try {
      const portMap = parseServeStatusJson(jsonRes.stdout);
      return { ok: true, portMap, source: 'json' };
    } catch {
      // Fall through to plain text fallback
    }
  }

  const textRes = await runTailscaleCli(['serve', 'status'], {
    timeoutMs: READ_TIMEOUT_MS,
    deps,
  });
  if (!textRes.ok) {
    return {
      ok: false,
      notInstalled: textRes.notInstalled,
      timedOut: textRes.timedOut,
      skippedInTestIsolation: textRes.skippedInTestIsolation,
      errorCode: textRes.errorCode || 'tailscale_serve_status_failed',
      error: sanitizeCliErrorText(textRes.error || textRes.stderr, 'Failed to inspect Tailscale Serve status.'),
      portMap: new Map(),
    };
  }
  const portMap = parseServeStatusText(textRes.stdout);
  return { ok: true, portMap, source: 'text' };
}

function summarizePortEntry(entry, expectedLocalTarget, managedState) {
  const handlers = Array.isArray(entry.handlers) ? entry.handlers : [];
  const hasMultiSubpaths =
    handlers.length > 1 || (handlers.length === 1 && handlers[0].path !== '/');
  const onlyRootHandler =
    !entry.hasTcpRule &&
    !entry.isFunnel &&
    !entry.hasHttpScheme &&
    !entry.hasUnknownRule &&
    handlers.length === 1 &&
    handlers[0].path === '/' &&
    handlers[0].kind === 'proxy';
  const rootTarget = onlyRootHandler ? handlers[0].target : '';
  const matchesExpected = Boolean(onlyRootHandler && expectedLocalTarget && rootTarget === expectedLocalTarget);
  const matchesManaged = Boolean(
    onlyRootHandler &&
      managedState?.managed === true &&
      Number(managedState.httpsPort) === entry.port &&
      rootTarget === normalizeProxyTarget(managedState.localTarget),
  );
  const isAptManaged = Boolean(matchesExpected || matchesManaged);

  let targetSummary = '';
  if (onlyRootHandler) {
    targetSummary = rootTarget;
  } else if (handlers.length > 0) {
    targetSummary = handlers
      .map((h) => {
        if (h.kind === 'proxy') return `${h.path} -> ${h.target}`;
        const label = String(h.target || '').startsWith(`${h.kind}:`) ? h.target : `${h.kind}:${h.target}`;
        return `${h.path} -> ${label}`;
      })
      .join(', ')
      .slice(0, 160);
  } else if (entry.tcpSummary) {
    targetSummary = entry.tcpSummary;
  } else if (entry.isFunnel) {
    targetSummary = 'Funnel';
  } else if (entry.hasHttpScheme) {
    targetSummary = 'http';
  } else {
    targetSummary = 'occupied';
  }

  return {
    port: entry.port,
    targetSummary,
    isAptManaged,
    hasMultiSubpaths,
    onlyRootHandler,
    onlyRootProxyHandler: onlyRootHandler,
    rootTarget,
    matchesExpected,
    matchesManaged,
    isFunnel: Boolean(entry.isFunnel),
    hasTcpRule: Boolean(entry.hasTcpRule),
  };
}

function parseTargetHttpsPort(publicOrigin = '') {
  const raw = String(publicOrigin || '').trim();
  if (!raw) return 443;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') {
      if (!u.port) return 443;
      const p = Number(u.port);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
    }
  } catch {
    // Fallback to default 443 when draft origin is incomplete
  }
  return 443;
}

function chooseSuggestedHttpsPort(portMap, expectedLocalTarget, managedState) {
  for (const candidate of TAILSCALE_SUGGESTED_PORTS) {
    const entry = portMap.get(candidate);
    if (!entry) return candidate;
    const summary = summarizePortEntry(entry, expectedLocalTarget, managedState);
    if (summary.isAptManaged) return candidate;
  }
  return null;
}

function buildOriginFromDnsAndPort(dnsName, httpsPort) {
  if (!dnsName || !httpsPort) return '';
  return httpsPort === 443 ? `https://${dnsName}` : `https://${dnsName}:${httpsPort}`;
}

function validatePublicOriginForApply(publicOrigin, expectedDnsName) {
  const raw = String(publicOrigin || '').trim();
  if (!raw) {
    return {
      ok: false,
      errorCode: 'invalid_public_origin',
      error: 'Public Origin (https://<node>.ts.net) is required for managed Tailscale Serve.',
    };
  }
  if (CONTROL_CHARS_RE.test(raw) || /\s/.test(raw)) {
    return {
      ok: false,
      errorCode: 'invalid_public_origin',
      error: 'Invalid Public Origin: whitespace or control characters are forbidden.',
    };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false,
      errorCode: 'invalid_public_origin',
      error: 'Invalid Public Origin: expected a valid https:// URL.',
    };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      errorCode: 'invalid_public_origin',
      error: 'Managed Tailscale Serve requires an https:// Public Origin.',
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      errorCode: 'invalid_public_origin',
      error: 'Invalid Public Origin: credentials in URL are forbidden.',
    };
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return {
      ok: false,
      errorCode: 'invalid_public_origin',
      error: 'Invalid Public Origin: must be a bare origin without path, query, or hash.',
    };
  }
  const httpsPort = parsed.port ? Number(parsed.port) : 443;
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) {
    return {
      ok: false,
      errorCode: 'invalid_public_origin',
      error: 'Invalid Public Origin HTTPS port: expected integer 1..65535.',
    };
  }
  const originHost = normalizeTailscaleDnsName(parsed.hostname);
  const nodeDns = normalizeTailscaleDnsName(expectedDnsName);
  if (!originHost || !nodeDns || originHost !== nodeDns) {
    return {
      ok: false,
      errorCode: 'tailscale_origin_mismatch',
      error: `Public Origin host "${originHost || parsed.hostname}" does not match local Tailscale node DNSName "${nodeDns || '(unknown)'}".`,
    };
  }
  return {
    ok: true,
    httpsPort,
    origin: parsed.origin,
    hostname: originHost,
  };
}

function readManagedStateSafe(stateDir) {
  try {
    return readManagedTailscaleServeState(stateDir);
  } catch {
    return null;
  }
}

async function probeTailscaleStatus(deps = {}) {
  const statusRes = await runTailscaleCli(['status', '--json'], {
    timeoutMs: READ_TIMEOUT_MS,
    deps,
  });
  if (statusRes.skippedInTestIsolation) {
    return {
      ok: false,
      skippedInTestIsolation: true,
      installed: false,
      running: false,
      backendState: '',
      hostName: '',
      dnsName: '',
      magicDnsSuffix: '',
      httpsCertsEnabled: false,
      httpsCertsAdminUrl: TAILSCALE_ADMIN_DNS_URL,
      errorCode: 'skipped_in_test_isolation',
      error: statusRes.error,
    };
  }
  if (statusRes.notInstalled) {
    return {
      ok: false,
      installed: false,
      running: false,
      backendState: '',
      hostName: '',
      dnsName: '',
      magicDnsSuffix: '',
      httpsCertsEnabled: false,
      httpsCertsAdminUrl: TAILSCALE_ADMIN_DNS_URL,
      errorCode: 'tailscale_not_installed',
      error: 'Tailscale CLI was not found on this machine.',
    };
  }

  let parsed = null;
  try {
    parsed = statusRes.stdout && statusRes.stdout.trim() ? JSON.parse(statusRes.stdout) : null;
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      installed: true,
      running: false,
      backendState: 'Unavailable',
      hostName: '',
      dnsName: '',
      magicDnsSuffix: '',
      httpsCertsEnabled: false,
      httpsCertsAdminUrl: TAILSCALE_ADMIN_DNS_URL,
      errorCode: statusRes.timedOut ? 'tailscale_cli_timeout' : 'tailscale_not_running',
      error: sanitizeCliErrorText(
        statusRes.error || statusRes.stderr,
        'Unable to query Tailscale daemon status.',
      ),
    };
  }

  const backendState = sanitizeShortText(parsed.BackendState || '', 48);
  const running = backendState === 'Running';
  const hostName = sanitizeShortText(parsed.Self?.HostName || '', 64);
  const dnsName = normalizeTailscaleDnsName(parsed.Self?.DNSName || '');
  const magicDnsSuffix =
    normalizeTailscaleDnsName(parsed.MagicDNSSuffix || '') ||
    (dnsName.includes('.') ? dnsName.split('.').slice(1).join('.') : '');
  const httpsCertsEnabled = Boolean(
    dnsName &&
      Array.isArray(parsed.CertDomains) &&
      parsed.CertDomains.some((d) => normalizeTailscaleDnsName(d) === dnsName),
  );

  return {
    ok: true,
    installed: true,
    running,
    backendState,
    hostName,
    dnsName,
    magicDnsSuffix,
    httpsCertsEnabled,
    httpsCertsAdminUrl: TAILSCALE_ADMIN_DNS_URL,
    errorCode: running ? '' : 'tailscale_not_running',
    error: running ? '' : `Tailscale backend state is "${backendState || 'Stopped'}".`,
  };
}

/**
 * Read-only Tailscale & Tailscale Serve environment probe.
 * Never leaks peer lists, node keys, tailnet IPs, or raw CLI JSON.
 */
export async function probeTailscaleEnvironment({
  localPort = 47821,
  publicOrigin = '',
  stateDir = '',
  deps = {},
} = {}) {
  const safeLocalPort =
    Number.isInteger(Number(localPort)) && Number(localPort) >= 1 && Number(localPort) <= 65535
      ? Number(localPort)
      : 47821;
  const expectedLocalTarget = `http://127.0.0.1:${safeLocalPort}`;
  const targetHttpsPort = parseTargetHttpsPort(publicOrigin);
  const managedState = readManagedStateSafe(stateDir);

  const status = await probeTailscaleStatus(deps);
  if (!status.ok) {
    return {
      ok: false,
      ...(status.skippedInTestIsolation ? { skippedInTestIsolation: true } : {}),
      installed: status.installed,
      running: false,
      backendState: status.backendState,
      hostName: status.hostName,
      dnsName: status.dnsName,
      magicDnsSuffix: status.magicDnsSuffix,
      httpsCertsEnabled: false,
      httpsCertsAdminUrl: TAILSCALE_ADMIN_DNS_URL,
      activeServePorts: [],
      targetHttpsPort,
      portConflict: false,
      existingTarget: '',
      alreadyMappedByApt: false,
      suggestedPort: null,
      suggestedOrigin: '',
      managedState,
      errorCode: status.errorCode,
      error: status.error,
    };
  }

  if (!status.running) {
    return {
      ok: true,
      installed: true,
      running: false,
      backendState: status.backendState,
      hostName: status.hostName,
      dnsName: status.dnsName,
      magicDnsSuffix: status.magicDnsSuffix,
      httpsCertsEnabled: status.httpsCertsEnabled,
      httpsCertsAdminUrl: TAILSCALE_ADMIN_DNS_URL,
      activeServePorts: [],
      targetHttpsPort,
      portConflict: false,
      existingTarget: '',
      alreadyMappedByApt: false,
      suggestedPort: null,
      suggestedOrigin: '',
      managedState,
      errorCode: 'tailscale_not_running',
      error: status.error,
    };
  }

  const serveStatus = await fetchServeStatusMap(deps);
  if (!serveStatus.ok) {
    return {
      ok: false,
      ...(serveStatus.skippedInTestIsolation ? { skippedInTestIsolation: true } : {}),
      installed: true,
      running: true,
      backendState: status.backendState,
      hostName: status.hostName,
      dnsName: status.dnsName,
      magicDnsSuffix: status.magicDnsSuffix,
      httpsCertsEnabled: status.httpsCertsEnabled,
      httpsCertsAdminUrl: TAILSCALE_ADMIN_DNS_URL,
      activeServePorts: [],
      targetHttpsPort,
      portConflict: false,
      existingTarget: '',
      alreadyMappedByApt: false,
      suggestedPort: null,
      suggestedOrigin: '',
      managedState,
      errorCode: serveStatus.errorCode || 'tailscale_serve_status_failed',
      error: serveStatus.error || 'Failed to inspect Tailscale Serve status.',
    };
  }

  const summariesByPort = new Map();
  const activeServePorts = [];
  const sortedPorts = [...serveStatus.portMap.keys()].sort((a, b) => a - b);
  for (const port of sortedPorts) {
    const summary = summarizePortEntry(serveStatus.portMap.get(port), expectedLocalTarget, managedState);
    summariesByPort.set(port, summary);
    activeServePorts.push({
      port: summary.port,
      targetSummary: summary.targetSummary,
      isAptManaged: summary.isAptManaged,
      hasMultiSubpaths: summary.hasMultiSubpaths,
    });
  }

  const targetSummary = summariesByPort.get(targetHttpsPort) || null;
  const alreadyMappedByApt = Boolean(targetSummary?.matchesExpected);
  const portConflict = Boolean(targetSummary && !targetSummary.isAptManaged);
  const existingTarget = targetSummary ? targetSummary.targetSummary : '';
  const suggestedPort = chooseSuggestedHttpsPort(serveStatus.portMap, expectedLocalTarget, managedState);
  const suggestedOrigin = buildOriginFromDnsAndPort(status.dnsName, suggestedPort);

  return {
    ok: true,
    installed: true,
    running: true,
    backendState: status.backendState,
    hostName: status.hostName,
    dnsName: status.dnsName,
    magicDnsSuffix: status.magicDnsSuffix,
    httpsCertsEnabled: status.httpsCertsEnabled,
    httpsCertsAdminUrl: TAILSCALE_ADMIN_DNS_URL,
    activeServePorts,
    targetHttpsPort,
    portConflict,
    existingTarget,
    alreadyMappedByApt,
    suggestedPort,
    suggestedOrigin,
    managedState,
    errorCode: '',
    error: '',
  };
}

/**
 * Safely applies a managed `tailscale serve --bg --https=<port> http://127.0.0.1:<localPort>` mapping.
 * Fail-Closed: refuses to overwrite any non-APT, multi-subpath, TCP/TLS, or Funnel rule.
 */
export async function applyManagedTailscaleServe({
  localHost = '127.0.0.1',
  localPort = 47821,
  publicOrigin = '',
  stateDir = '',
  deps = {},
} = {}) {
  const normalizedLocalHost = localHost === undefined ? '127.0.0.1' : String(localHost ?? '').trim();
  if (normalizedLocalHost !== '127.0.0.1') {
    return {
      ok: false,
      errorCode: 'tailscale_serve_requires_ipv4_loopback',
      error: `Tailscale Serve auto-management requires IPv4 loopback bind host 127.0.0.1 (got "${sanitizeShortText(normalizedLocalHost, 48) || 'empty'}").`,
    };
  }
  const numLocalPort = Number(localPort);
  if (!Number.isInteger(numLocalPort) || numLocalPort < 1024 || numLocalPort > 65535) {
    return {
      ok: false,
      errorCode: 'invalid_local_port',
      error: `Invalid localPort "${localPort}": expected integer 1024..65535.`,
    };
  }
  const localTarget = `http://127.0.0.1:${numLocalPort}`;

  const envProbe = await probeTailscaleEnvironment({
    localPort: numLocalPort,
    publicOrigin,
    stateDir,
    deps,
  });

  if (envProbe.skippedInTestIsolation) {
    return {
      ok: false,
      skippedInTestIsolation: true,
      errorCode: 'skipped_in_test_isolation',
      error: envProbe.error,
    };
  }
  if (!envProbe.installed) {
    return {
      ok: false,
      errorCode: 'tailscale_not_installed',
      error: envProbe.error || 'Tailscale CLI was not found.',
    };
  }
  if (!envProbe.running) {
    return {
      ok: false,
      errorCode: 'tailscale_not_running',
      error: envProbe.error || 'Tailscale is not running.',
    };
  }
  if (!envProbe.ok) {
    return {
      ok: false,
      errorCode: envProbe.errorCode || 'tailscale_serve_status_failed',
      error: envProbe.error || 'Unable to inspect existing Tailscale Serve configuration.',
    };
  }

  const originCheck = validatePublicOriginForApply(publicOrigin, envProbe.dnsName);
  if (!originCheck.ok) {
    return {
      ok: false,
      errorCode: originCheck.errorCode,
      error: originCheck.error,
      ...(envProbe.suggestedPort ? { suggestedPort: envProbe.suggestedPort } : {}),
      ...(envProbe.suggestedOrigin ? { suggestedOrigin: envProbe.suggestedOrigin } : {}),
    };
  }

  if (!envProbe.httpsCertsEnabled) {
    return {
      ok: false,
      errorCode: 'tailscale_https_certs_disabled',
      actionUrl: sanitizeTailscaleActionUrl(envProbe.httpsCertsAdminUrl, TAILSCALE_ADMIN_DNS_URL),
      error: 'Tailscale HTTPS certificates are not enabled for this tailnet yet.',
    };
  }

  if (envProbe.portConflict) {
    return {
      ok: false,
      errorCode: 'tailscale_serve_port_conflict',
      existingTarget: envProbe.existingTarget || '',
      suggestedPort: envProbe.suggestedPort,
      suggestedOrigin: envProbe.suggestedOrigin || '',
      error: `Tailscale HTTPS port ${originCheck.httpsPort} is already occupied (${envProbe.existingTarget || 'existing serve rule'}).`,
    };
  }

  const prevManaged = readManagedStateSafe(stateDir);
  const switchingManagedPort = Boolean(
    prevManaged?.managed && prevManaged.httpsPort !== originCheck.httpsPort,
  );
  if (switchingManagedPort) {
    const oldCleanup = await turnOffPortIfOwnedByApt(
      prevManaged.httpsPort,
      prevManaged.localTarget,
      deps,
    );
    if (!oldCleanup.ok) {
      return {
        ok: false,
        ...(oldCleanup.skippedInTestIsolation ? { skippedInTestIsolation: true } : {}),
        errorCode: oldCleanup.errorCode || 'tailscale_serve_cleanup_failed',
        uncleanedPort: prevManaged.httpsPort,
        managedState: prevManaged,
        error: sanitizeCliErrorText(
          oldCleanup.error,
          `Failed to clean up previous APT-managed Tailscale Serve port ${prevManaged.httpsPort}.`,
        ),
      };
    }
  }

  const clearPreviousStateAfterCleanup = () => {
    if (!switchingManagedPort) return;
    try {
      removeManagedTailscaleServeState(stateDir);
    } catch {
      // Best-effort cleanup of stale state after previous port was turned off
    }
  };

  const applyRes = await runTailscaleCli(
    ['serve', '--bg', `--https=${originCheck.httpsPort}`, localTarget],
    { timeoutMs: WRITE_TIMEOUT_MS, deps },
  );

  if (!applyRes.ok) {
    clearPreviousStateAfterCleanup();
    const rawOutput = `${applyRes.stderr || ''}\n${applyRes.stdout || ''}`;
    const safeActionUrl = extractSafeTailscaleActionUrl(rawOutput, '');
    const certDisabledHint =
      safeActionUrl && /https|cert|enable|serve/i.test(rawOutput.replace(ANSI_ESCAPE_RE, ' '));
    return {
      ok: false,
      ...(applyRes.skippedInTestIsolation ? { skippedInTestIsolation: true } : {}),
      errorCode: applyRes.skippedInTestIsolation
        ? 'skipped_in_test_isolation'
        : certDisabledHint
          ? 'tailscale_https_certs_disabled'
          : applyRes.errorCode || 'tailscale_serve_apply_failed',
      ...(safeActionUrl ? { actionUrl: safeActionUrl } : {}),
      error: sanitizeCliErrorText(
        applyRes.error || applyRes.stderr || applyRes.stdout,
        'Failed to apply Tailscale Serve mapping.',
      ),
    };
  }

  // Strictly re-verify serve status after apply (fail closed if missing or mismatched).
  const verifyStatus = await fetchServeStatusMap(deps);
  if (!verifyStatus.ok) {
    clearPreviousStateAfterCleanup();
    return {
      ok: false,
      ...(verifyStatus.skippedInTestIsolation ? { skippedInTestIsolation: true } : {}),
      errorCode: verifyStatus.errorCode || 'tailscale_serve_verify_failed',
      error: sanitizeCliErrorText(
        verifyStatus.error,
        `Unable to verify Tailscale Serve port ${originCheck.httpsPort} after apply.`,
      ),
    };
  }
  const verifiedEntry = verifyStatus.portMap.get(originCheck.httpsPort);
  if (!verifiedEntry) {
    clearPreviousStateAfterCleanup();
    return {
      ok: false,
      errorCode: 'tailscale_serve_verify_missing_port',
      error: `Tailscale Serve port ${originCheck.httpsPort} is missing after applying mapping.`,
    };
  }
  const verifiedSummary = summarizePortEntry(verifiedEntry, localTarget, null);
  if (!verifiedSummary.matchesExpected) {
    clearPreviousStateAfterCleanup();
    return {
      ok: false,
      errorCode: 'tailscale_serve_verify_mismatch',
      existingTarget: verifiedSummary.targetSummary,
      error: `Tailscale Serve port ${originCheck.httpsPort} verification failed (found ${sanitizeShortText(verifiedSummary.targetSummary, 120) || 'mismatch'}).`,
    };
  }

  const nextRecord = writeManagedTailscaleServeState(stateDir, {
    managed: true,
    httpsPort: originCheck.httpsPort,
    localTarget,
    dnsName: originCheck.hostname,
    publicOrigin: originCheck.origin,
    updatedAt: new Date().toISOString(),
  });

  return {
    ok: true,
    managedState: nextRecord,
    httpsPort: originCheck.httpsPort,
    localTarget,
    publicOrigin: originCheck.origin,
  };
}

async function turnOffPortIfOwnedByApt(httpsPort, expectedTarget, deps = {}) {
  const statusCheck = await fetchServeStatusMap(deps);
  if (!statusCheck.ok) {
    return {
      ok: false,
      cleaned: false,
      errorCode: statusCheck.errorCode || 'tailscale_serve_status_failed',
      error: statusCheck.error || 'Unable to verify Tailscale Serve ownership before cleanup.',
    };
  }
  const entry = statusCheck.portMap.get(httpsPort);
  if (!entry) {
    return { ok: true, cleaned: true, alreadyAbsent: true };
  }
  const summary = summarizePortEntry(entry, normalizeProxyTarget(expectedTarget), null);
  if (!summary.matchesExpected) {
    return {
      ok: true,
      cleaned: false,
      skippedForeignOwner: true,
      existingTarget: summary.targetSummary,
    };
  }
  const offRes = await runTailscaleCli(['serve', `--https=${httpsPort}`, 'off'], {
    timeoutMs: WRITE_TIMEOUT_MS,
    deps,
  });
  if (!offRes.ok) {
    return {
      ok: false,
      cleaned: false,
      ...(offRes.skippedInTestIsolation ? { skippedInTestIsolation: true } : {}),
      errorCode: offRes.errorCode || 'tailscale_serve_cleanup_failed',
      error: sanitizeCliErrorText(
        offRes.error || offRes.stderr || offRes.stdout,
        'Failed to turn off managed Tailscale Serve port.',
      ),
    };
  }
  return { ok: true, cleaned: true };
}

/**
 * Safely cleans up ONLY the Tailscale Serve port owned by APT (`managed-tailscale-serve.json`).
 * Never runs `tailscale serve reset` and never removes a rule reassigned by the user.
 */
export async function cleanupManagedTailscaleServe({ stateDir = '', deps = {} } = {}) {
  const record = readManagedStateSafe(stateDir);
  if (!record || !record.managed) {
    try {
      removeManagedTailscaleServeState(stateDir);
    } catch {
      // Ignore cleanup of invalid/missing state
    }
    return { ok: true, cleaned: false, reason: 'not_managed' };
  }

  const hasMockRunner = typeof deps?.runTailscale === 'function';
  if (isTestIsolationActive() && !hasMockRunner) {
    return {
      ok: false,
      cleaned: false,
      skippedInTestIsolation: true,
      errorCode: 'skipped_in_test_isolation',
      error: 'Skipped Tailscale Serve cleanup in test isolation mode.',
    };
  }

  const offOutcome = await turnOffPortIfOwnedByApt(record.httpsPort, record.localTarget, deps);
  if (!offOutcome.ok) {
    return offOutcome;
  }

  removeManagedTailscaleServeState(stateDir);
  return offOutcome;
}
