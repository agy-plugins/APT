import { execFile } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { connect as netConnect, isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

export const DEFAULT_GITHUB_REPO_SLUG = 'agy-plugins/APT';
const LEGACY_GITHUB_REPO_SLUGS = new Set([
  'shawnjim/antigravity-project-threads',
  'agy-plugins/project-threads',
]);
const GITHUB_SLUG_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

const MAX_PROXY_URL_LEN = 256;
const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;
const DEFAULT_SYSTEM_PROXY_TIMEOUT_MS = 750;
const DEFAULT_REQUEST_TIMEOUT_MS = 18_000;
const MAX_PROXY_BUDGET_CAP_MS = 10_000;
const MAX_REDIRECT_HOPS = 5;

const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);
const UNSAFE_PROXY_CHARS_RE = /[\x00-\x20\x7f"'`$;|&<>\\()]/;
const VALID_PORT_RE = /^\d{1,5}$/;

// Fixed 6-key lookup order — NEVER enumerate process.env via Object.keys/entries.
const HTTPS_PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'HTTP_PROXY',
  'http_proxy',
];
const HTTP_PROXY_ENV_KEYS = ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

const systemProxyCache = new Map(); // cacheKey -> { expiresAt, candidates }

/**
 * Clear in-memory system proxy probe cache (primarily for isolated tests).
 */
export function resetSystemProxyCache() {
  systemProxyCache.clear();
}

function defaultExecFileAsync(file, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        rejectPromise(err);
      } else {
        resolvePromise({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      }
    });
  });
}

function defaultReadFileTextAsync(filePath) {
  return readFile(filePath, 'utf8');
}

/**
 * Validate and normalize a proxy URL (http/https/socks5/socks5h only).
 * Returns normalized string without trailing slash or '' if invalid.
 */
export function normalizeProxyUrl(raw) {
  const parsed = parseSafeProxyUrl(raw);
  if (!parsed) return '';
  return formatNormalizedProxyFromParsed(parsed);
}

function formatNormalizedProxyFromParsed(parsed) {
  const proto = String(parsed.protocol || '').toLowerCase();
  const host = parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
    ? `[${parsed.hostname}]`
    : parsed.hostname;
  const portPart = parsed.port ? `:${parsed.port}` : '';
  let authPart = '';
  if (parsed.username || parsed.password) {
    authPart = parsed.password ? `${parsed.username}:${parsed.password}@` : `${parsed.username}@`;
  }
  return `${proto}//${authPart}${host}${portPart}`;
}

function parseSafeProxyUrl(raw) {
  const input = String(raw ?? '').trim();
  if (!input || input.length > MAX_PROXY_URL_LEN || UNSAFE_PROXY_CHARS_RE.test(input)) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  const proto = String(parsed.protocol || '').toLowerCase();
  if (!ALLOWED_PROXY_PROTOCOLS.has(proto)) return null;
  if (!parsed.hostname) return null;
  if (parsed.pathname && parsed.pathname !== '/') return null;
  if (parsed.search || parsed.hash) return null;
  if (input.includes('?') || input.includes('#')) return null;

  if (parsed.port !== '') {
    if (!VALID_PORT_RE.test(parsed.port)) return null;
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  return parsed;
}

/**
 * Redact embedded proxy credentials for logs and error messages (`<proto>//***@<host>:<port>`).
 */
export function maskProxyUrl(raw) {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  const parsed = parseSafeProxyUrl(str);
  if (parsed) {
    const proto = String(parsed.protocol || '').toLowerCase();
    const host = parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
      ? `[${parsed.hostname}]`
      : parsed.hostname;
    const portPart = parsed.port ? `:${parsed.port}` : '';
    const authPart = parsed.username || parsed.password ? '***@' : '';
    return `${proto}//${authPart}${host}${portPart}`;
  }

  const clean = str.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!clean) return '';

  const schemeMatch = clean.match(/^([a-z][a-z0-9+.-]*:\/\/)(.*)$/i);
  const schemePrefix = schemeMatch ? schemeMatch[1].toLowerCase() : '';
  const remainder = schemeMatch ? schemeMatch[2] : clean;
  const lastAtIdx = remainder.lastIndexOf('@');

  if (schemePrefix && lastAtIdx === -1) {
    try {
      const loose = new URL(clean);
      const proto = String(loose.protocol || '').toLowerCase();
      const host = loose.hostname.includes(':') && !loose.hostname.startsWith('[')
        ? `[${loose.hostname}]`
        : loose.hostname;
      const portPart = loose.port ? `:${loose.port}` : '';
      const authPart = loose.username || loose.password ? '***@' : '';
      return `${proto}//${authPart}${host}${portPart}`;
    } catch {
      const bareHost = remainder.replace(/[/?#\s].*$/, '').trim();
      return bareHost ? `${schemePrefix}${bareHost}` : `${schemePrefix}(invalid-proxy)`;
    }
  }

  if (lastAtIdx !== -1) {
    const rawHost = remainder.slice(lastAtIdx + 1);
    const hostPart = rawHost.replace(/[/?#\s].*$/, '').trim();
    return schemePrefix ? `${schemePrefix}***@${hostPart}` : `***@${hostPart}`;
  }

  return clean.replace(/[/?#].*$/, '');
}

function getDefaultPortForProtocol(protocol) {
  const p = String(protocol || '').toLowerCase();
  if (p === 'https:') return 443;
  if (p === 'http:') return 80;
  if (p === 'socks5:' || p === 'socks5h:') return 1080;
  return 0;
}

function stripHostBracketsAndDot(rawHost) {
  let h = String(rawHost || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1);
  }
  return h.replace(/\.+$/, '');
}

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const seg of parts) {
    if (!/^\d{1,3}$/.test(seg)) return null;
    const num = Number(seg);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    val = ((val << 8) | num) >>> 0;
  }
  return val;
}

function expandIpv6Words(rawIp) {
  let ip = stripHostBracketsAndDot(rawIp);
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  if (!ip) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const words = parseSide(doubleColonParts[0]);
    return words && words.length === 8 ? words : null;
  }

  const left = parseSide(doubleColonParts[0]);
  const right = parseSide(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isLoopbackHost(rawHostname) {
  const host = stripHostBracketsAndDot(rawHostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const ipVer = isIP(host);
  if (ipVer === 4) {
    const v4 = ipv4ToInt(host);
    return v4 !== null && ((v4 >>> 24) & 0xff) === 127;
  }
  if (ipVer === 6) {
    const words = expandIpv6Words(host);
    if (!words) return false;
    const isExactLoopback =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0 &&
      words[6] === 0 &&
      words[7] === 1;
    if (isExactLoopback) return true;
    const isV4Mapped127 =
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0xffff &&
      ((words[6] >>> 8) & 0xff) === 0x7f;
    return isV4Mapped127;
  }
  return false;
}

function splitRuleHostPort(token) {
  const s = String(token || '').trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith('[')) {
    const closeIdx = s.indexOf(']');
    if (closeIdx === -1) return null;
    const host = s.slice(1, closeIdx);
    const rest = s.slice(closeIdx + 1);
    if (!rest) return { host, port: '' };
    if (!rest.startsWith(':')) return null;
    const port = rest.slice(1);
    return VALID_PORT_RE.test(port) ? { host, port } : null;
  }
  if (s.includes('/')) {
    return { host: s, port: '' };
  }
  const firstColon = s.indexOf(':');
  const lastColon = s.lastIndexOf(':');
  if (firstColon !== -1 && firstColon === lastColon) {
    const host = s.slice(0, firstColon);
    const port = s.slice(firstColon + 1);
    if (VALID_PORT_RE.test(port)) {
      return { host, port };
    }
  }
  return { host: s, port: '' };
}

function matchIpv4Cidr(targetHost, cidrRule) {
  const slashIdx = cidrRule.indexOf('/');
  if (slashIdx === -1) return false;
  const baseIp = cidrRule.slice(0, slashIdx);
  const bitsStr = cidrRule.slice(slashIdx + 1);
  if (!/^\d{1,2}$/.test(bitsStr)) return false;
  const prefixLen = Number(bitsStr);
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 32) return false;
  const targetInt = ipv4ToInt(targetHost);
  const baseInt = ipv4ToInt(baseIp);
  if (targetInt === null || baseInt === null) return false;
  if (prefixLen === 0) return true;
  const mask = (0xffffffff << (32 - prefixLen)) >>> 0;
  return (targetInt & mask) === (baseInt & mask);
}

/**
 * Determine whether a target URL must bypass proxies and connect directly.
 * Loopback targets (localhost, *.localhost, 127.0.0.0/8, ::1, ::ffff:7fxx:*) ALWAYS bypass.
 */
export function shouldBypassProxy(targetUrl, bypassCsv = 'localhost,127.0.0.1,::1') {
  let parsed;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || ''));
  } catch {
    return false;
  }
  const targetHost = stripHostBracketsAndDot(parsed.hostname);
  if (!targetHost) return false;

  // Hard un-overridable loopback direct-connect guarantee
  if (isLoopbackHost(targetHost)) return true;

  const targetPort = parsed.port || String(getDefaultPortForProtocol(parsed.protocol) || '');
  const rawCsv = String(bypassCsv ?? '').trim();
  if (!rawCsv) return false;

  const rules = rawCsv.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  for (const rawRule of rules) {
    if (rawRule === '*') return true;
    if (rawRule.toLowerCase() === '<local>') {
      if (!targetHost.includes('.') && !isIP(targetHost)) return true;
      continue;
    }

    const split = splitRuleHostPort(rawRule);
    if (!split || !split.host) continue;
    if (split.port && split.port !== targetPort) continue;

    const ruleHost = split.host.replace(/\.+$/, '');
    if (!ruleHost) continue;

    if (ruleHost.includes('/')) {
      if (matchIpv4Cidr(targetHost, ruleHost)) return true;
      continue;
    }
    if (ruleHost.startsWith('*.')) {
      const suffix = ruleHost.slice(1); // '.example.com'
      if (suffix.length > 1 && targetHost.endsWith(suffix)) return true;
      continue;
    }
    if (ruleHost.startsWith('.')) {
      const bare = ruleHost.slice(1);
      if (bare && (targetHost === bare || targetHost.endsWith(ruleHost))) return true;
      continue;
    }
    if (isIP(ruleHost) === 6 && isIP(targetHost) === 6) {
      const rw = expandIpv6Words(ruleHost);
      const tw = expandIpv6Words(targetHost);
      if (rw && tw && rw.every((w, i) => w === tw[i])) return true;
      continue;
    }
    if (targetHost === ruleHost) return true;
  }

  return false;
}

function readNoProxyCsv(env) {
  if (!env || typeof env !== 'object') return '';
  return String(env['NO_PROXY'] ?? env['no_proxy'] ?? '').trim();
}

/**
 * Read explicit proxy URL from environment using fixed key indexing (no Object.keys/entries).
 */
export function readEnvProxyUrl(env = process.env, protocol = 'https:') {
  if (!env || typeof env !== 'object') return '';
  const proto = String(protocol || 'https:').toLowerCase();
  const keys = proto === 'http:' ? HTTP_PROXY_ENV_KEYS : HTTPS_PROXY_ENV_KEYS;
  for (const key of keys) {
    const raw = env[key];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const normalized = normalizeProxyUrl(raw);
    if (normalized) return normalized;
  }
  return '';
}

function coerceProxyCandidateUrl(rawEntry, defaultScheme = 'http:') {
  const s = String(rawEntry || '').trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    return normalizeProxyUrl(s);
  }
  return normalizeProxyUrl(`${defaultScheme}//${s}`);
}

function parseProxyServerSpecString(spec, preferredProtocol = 'https:') {
  const raw = String(spec || '').trim();
  if (!raw) return [];
  const entries = raw.split(/[;\s,]+/).map((s) => s.trim()).filter(Boolean);
  const byProto = new Map();
  let bare = '';

  for (const item of entries) {
    const eqIdx = item.indexOf('=');
    if (eqIdx > 0) {
      const k = item.slice(0, eqIdx).trim().toLowerCase();
      const v = item.slice(eqIdx + 1).trim();
      // In Windows/WinHTTP specs, `https=` selects an HTTP CONNECT proxy for HTTPS targets, not TLS-wrapped proxy.
      const scheme = k === 'socks' || k === 'socks5' ? 'socks5h:' : 'http:';
      const norm = coerceProxyCandidateUrl(v, scheme);
      if (norm && !byProto.has(k)) byProto.set(k, norm);
    } else if (!bare) {
      bare = coerceProxyCandidateUrl(item, 'http:');
    }
  }

  const ordered = [];
  const pushUnique = (u) => {
    if (u && !ordered.includes(u)) ordered.push(u);
  };
  const wantProto = String(preferredProtocol || 'https:').toLowerCase();
  if (wantProto === 'http:') {
    pushUnique(byProto.get('http'));
    pushUnique(byProto.get('https'));
    pushUnique(byProto.get('socks'));
    pushUnique(byProto.get('socks5'));
  } else {
    pushUnique(byProto.get('https'));
    pushUnique(byProto.get('http'));
    pushUnique(byProto.get('socks'));
    pushUnique(byProto.get('socks5'));
  }
  pushUnique(bare);
  return ordered;
}

/**
 * Parse `reg.exe query "...\Internet Settings"` output into proxy candidate objects.
 */
export function parseWindowsInternetSettingsOutput(stdout, preferredProtocol = 'https:') {
  const text = String(stdout || '');
  if (!text.trim()) return [];
  const enableMatch = text.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im);
  if (!enableMatch) return [];
  const enabledVal = Number.parseInt(enableMatch[1], enableMatch[1].startsWith('0x') ? 16 : 10);
  if (enabledVal !== 1) return [];

  const serverMatch = text.match(/^\s*ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im);
  if (!serverMatch) return [];
  const bypassMatch = text.match(/^\s*ProxyOverride\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/im);
  const bypass = bypassMatch
    ? bypassMatch[1]
        .trim()
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .join(',')
    : '';

  const urls = parseProxyServerSpecString(serverMatch[1].trim(), preferredProtocol);
  return urls.map((url) => ({ url, bypass, source: 'win32_registry' }));
}

/**
 * Parse `netsh winhttp show proxy` output into proxy candidate objects.
 */
export function parseNetshWinhttpOutput(stdout, preferredProtocol = 'https:') {
  const text = String(stdout || '');
  if (!text.trim() || /Direct access\s*\(no proxy server\)/i.test(text)) {
    return [];
  }
  const serverMatch = text.match(/Proxy Server\(s\)\s*:\s*(.+)$/im);
  if (!serverMatch) return [];
  const rawServer = serverMatch[1].trim();
  if (!rawServer || /^none$/i.test(rawServer)) return [];
  const bypassMatch = text.match(/Bypass List\s*:\s*(.+)$/im);
  let bypass = bypassMatch ? bypassMatch[1].trim() : '';
  if (/^\(none\)$/i.test(bypass) || /^none$/i.test(bypass)) bypass = '';
  bypass = bypass
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(',');

  const urls = parseProxyServerSpecString(rawServer, preferredProtocol);
  return urls.map((url) => ({ url, bypass, source: 'win32_netsh' }));
}

/**
 * Parse macOS `scutil --proxy` output in order HTTPS -> HTTP -> SOCKS5.
 */
export function parseMacScutilProxyOutput(stdout, preferredProtocol = 'https:') {
  const text = String(stdout || '');
  if (!text.trim()) return [];
  const scalars = {};
  const lines = text.split(/\r?\n/);
  const exceptions = [];
  let inExceptions = false;

  for (const line of lines) {
    if (inExceptions) {
      if (/^\s*\}/.test(line)) {
        inExceptions = false;
        continue;
      }
      const exMatch = line.match(/^\s*\d+\s*:\s*(.+)$/);
      if (exMatch) exceptions.push(exMatch[1].trim());
      continue;
    }
    if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/.test(line)) {
      inExceptions = true;
      continue;
    }
    const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/);
    if (kv) {
      scalars[kv[1]] = kv[2].trim();
    }
  }

  const bypass = exceptions.join(',');
  const candidates = [];
  const addEntry = (enableKey, hostKey, portKey, scheme) => {
    if (scalars[enableKey] !== '1') return;
    const host = String(scalars[hostKey] || '').trim();
    const port = String(scalars[portKey] || '').trim();
    if (!host) return;
    const hostFmt = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const raw = port ? `${scheme}//${hostFmt}:${port}` : `${scheme}//${hostFmt}`;
    const norm = normalizeProxyUrl(raw);
    if (norm && !candidates.some((c) => c.url === norm)) {
      candidates.push({ url: norm, bypass, source: 'darwin_scutil' });
    }
  };

  if (String(preferredProtocol || '').toLowerCase() === 'http:') {
    addEntry('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http:');
    addEntry('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http:');
  } else {
    addEntry('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http:');
    addEntry('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http:');
  }
  addEntry('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5:');
  return candidates;
}

/**
 * Parse `/etc/resolv.conf` to extract the WSL Windows host IPv4 address.
 */
export function parseWslResolvConfNameserver(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const clean = line.replace(/#.*$/, '').trim();
    const m = clean.match(/^nameserver\s+(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (m && isIP(m[1]) === 4) {
      return m[1];
    }
  }
  return '';
}

function rewriteWslLoopbackCandidates(candidates, hostIp) {
  if (!hostIp || isIP(hostIp) !== 4) return candidates;
  return candidates.map((cand) => {
    const parsed = parseSafeProxyUrl(cand.url);
    if (!parsed) return cand;
    if (isLoopbackHost(parsed.hostname)) {
      parsed.hostname = hostIp;
      return {
        ...cand,
        url: formatNormalizedProxyFromParsed(parsed),
        source: 'wsl_registry',
      };
    }
    return cand;
  });
}

function parseGsettingsScalar(raw) {
  return String(raw || '').trim().replace(/^'+|'+$/g, '');
}

function parseGsettingsStringList(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^\[([\s\S]*)\]$/);
  if (!m) return [];
  const items = [];
  const re = /'([^']*)'/g;
  let match;
  while ((match = re.exec(m[1])) !== null) {
    if (match[1].trim()) items.push(match[1].trim());
  }
  return items;
}

async function probeWindowsProxyCandidates(execFn, timeoutMs, signal, preferredProtocol) {
  const startedAt = Date.now();
  try {
    const regOut = await execFn(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024, signal },
    );
    const regList = parseWindowsInternetSettingsOutput(regOut?.stdout || '', preferredProtocol);
    if (regList.length > 0) return regList;
  } catch {
    // Fall back to netsh within remaining probe budget
  }

  const elapsed = Date.now() - startedAt;
  const remaining = Math.max(50, timeoutMs - elapsed);
  if (elapsed >= timeoutMs) return [];

  try {
    const netshOut = await execFn('netsh', ['winhttp', 'show', 'proxy'], {
      timeout: remaining,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      signal,
    });
    return parseNetshWinhttpOutput(netshOut?.stdout || '', preferredProtocol);
  } catch {
    return [];
  }
}

async function probeDarwinProxyCandidates(execFn, timeoutMs, signal, preferredProtocol) {
  try {
    const out = await execFn('/usr/sbin/scutil', ['--proxy'], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      signal,
    });
    return parseMacScutilProxyOutput(out?.stdout || '', preferredProtocol);
  } catch {
    return [];
  }
}

async function probeLinuxGsettingsCandidates(execFn, timeoutMs, signal, preferredProtocol) {
  const readGsetting = async (schema, key, budget) => {
    const out = await execFn('gsettings', ['get', schema, key], {
      timeout: Math.max(50, budget),
      windowsHide: true,
      maxBuffer: 64 * 1024,
      signal,
    });
    return String(out?.stdout || '').trim();
  };

  const startedAt = Date.now();
  try {
    const mode = parseGsettingsScalar(await readGsetting('org.gnome.system.proxy', 'mode', timeoutMs));
    if (mode !== 'manual') return [];

    let bypass = '';
    try {
      const ignored = await readGsetting('org.gnome.system.proxy', 'ignore-hosts', timeoutMs / 2);
      bypass = parseGsettingsStringList(ignored).join(',');
    } catch {
      bypass = '';
    }

    const order =
      String(preferredProtocol || '').toLowerCase() === 'http:'
        ? [
            ['org.gnome.system.proxy.http', 'http:'],
            ['org.gnome.system.proxy.https', 'http:'],
            ['org.gnome.system.proxy.socks', 'socks5:'],
          ]
        : [
            ['org.gnome.system.proxy.https', 'http:'],
            ['org.gnome.system.proxy.http', 'http:'],
            ['org.gnome.system.proxy.socks', 'socks5:'],
          ];

    const out = [];
    for (const [schema, scheme] of order) {
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 40) break;
      try {
        const [hostRaw, portRaw] = await Promise.all([
          readGsetting(schema, 'host', remaining),
          readGsetting(schema, 'port', remaining),
        ]);
        const host = parseGsettingsScalar(hostRaw);
        const portNum = Number.parseInt(portRaw, 10);
        if (!host || !Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) continue;
        const hostFmt = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
        const norm = normalizeProxyUrl(`${scheme}//${hostFmt}:${portNum}`);
        if (norm && !out.some((c) => c.url === norm)) {
          out.push({ url: norm, bypass, source: 'linux_gsettings' });
        }
      } catch {
        // Continue probing next gsettings schema
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Probe OS system proxy settings with 30s cache and 750ms timeout guard.
 * Under NODE_TEST_CONTEXT without explicit `execFileImpl`, returns `[]` with 0 child spawns.
 */
export async function readSystemProxyCandidates({
  platform = process.platform,
  env = process.env,
  timeoutMs = DEFAULT_SYSTEM_PROXY_TIMEOUT_MS,
  signal = undefined,
  execFileImpl = undefined,
  readFileImpl = undefined,
  protocol = 'https:',
  nowFn = Date.now,
} = {}) {
  const hasExplicitExec = typeof execFileImpl === 'function';
  if (process.env.NODE_TEST_CONTEXT && !hasExplicitExec) {
    return [];
  }
  if (signal?.aborted) return [];

  const normProto = String(protocol || 'https:').toLowerCase();
  const now = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
  const cacheKey = `${platform}::${normProto}`;
  const cached = systemProxyCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.candidates.map((c) => ({ ...c }));
  }

  const execFn = hasExplicitExec ? execFileImpl : defaultExecFileAsync;
  const readFn = typeof readFileImpl === 'function' ? readFileImpl : defaultReadFileTextAsync;
  const effectiveTimeout = Math.max(50, Math.min(5000, Number(timeoutMs) || DEFAULT_SYSTEM_PROXY_TIMEOUT_MS));

  let candidates = [];
  if (platform === 'win32') {
    candidates = await probeWindowsProxyCandidates(execFn, effectiveTimeout, signal, normProto);
  } else if (platform === 'darwin') {
    candidates = await probeDarwinProxyCandidates(execFn, effectiveTimeout, signal, normProto);
  } else if (platform === 'linux') {
    let isWsl = Boolean(env && typeof env === 'object' && env['WSL_DISTRO_NAME']);
    if (!isWsl) {
      try {
        const procVer = await readFn('/proc/version');
        isWsl = /microsoft|wsl/i.test(String(procVer || ''));
      } catch {
        isWsl = false;
      }
    }
    if (isWsl) {
      try {
        const regOut = await execFn(
          'reg.exe',
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
          { timeout: effectiveTimeout, windowsHide: true, maxBuffer: 256 * 1024, signal },
        );
        const wslRaw = parseWindowsInternetSettingsOutput(regOut?.stdout || '', normProto);
        if (wslRaw.length > 0) {
          let hostIp = '';
          try {
            const resolvTxt = await readFn('/etc/resolv.conf');
            hostIp = parseWslResolvConfNameserver(resolvTxt);
          } catch {
            hostIp = '';
          }
          candidates = rewriteWslLoopbackCandidates(wslRaw, hostIp);
        }
      } catch {
        candidates = [];
      }
    }
    if (candidates.length === 0) {
      candidates = await probeLinuxGsettingsCandidates(execFn, effectiveTimeout, signal, normProto);
    }
  }

  systemProxyCache.set(cacheKey, {
    expiresAt: (typeof nowFn === 'function' ? Number(nowFn()) : Date.now()) + SYSTEM_PROXY_CACHE_TTL_MS,
    candidates: candidates.map((c) => ({ ...c })),
  });
  return candidates;
}

function makeNoFallbackError(message, code = 'PROXY_PROTOCOL_ERROR') {
  const err = new Error(message);
  err.code = code;
  err.noFallback = true;
  return err;
}

function makeAbortError(message = 'The operation was aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.noFallback = true;
  return err;
}

function connectRawTcp({ host, port, timeoutMs, signal }) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(makeAbortError());
      return;
    }
    let settled = false;
    const socket = netConnect({ host, port });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
      socket.removeListener('connect', onConnect);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        socket.destroy();
      } catch {
        // Ignore socket cleanup errors
      }
      rejectPromise(err);
    };
    const onError = (err) => fail(err);
    const onAbort = () => fail(makeAbortError());
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(socket);
    };
    const timer = setTimeout(() => {
      const err = new Error(`Proxy TCP connect timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      fail(err);
    }, Math.max(50, timeoutMs));
    timer.unref?.();

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', onError);
    socket.once('connect', onConnect);
  });
}

function upgradeToTls({ socket, host, port, servername, timeoutMs, signal }) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      try {
        socket.destroy();
      } catch {
        // Ignore destroy errors
      }
      rejectPromise(makeAbortError());
      return;
    }
    let settled = false;
    const tlsOpts = { socket };
    if (servername && !isIP(servername)) {
      tlsOpts.servername = servername;
    } else if (!socket && !isIP(host)) {
      tlsOpts.servername = host;
    }
    if (!socket) {
      tlsOpts.host = host;
      tlsOpts.port = port;
    }
    const tlsSocket = tlsConnect(tlsOpts);
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      tlsSocket.removeListener('error', onError);
      tlsSocket.removeListener('secureConnect', onSecureConnect);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        tlsSocket.destroy();
      } catch {
        // Ignore destroy errors
      }
      rejectPromise(err);
    };
    const onError = (err) => fail(err);
    const onAbort = () => fail(makeAbortError());
    const onSecureConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(tlsSocket);
    };
    const timer = setTimeout(() => {
      const err = new Error(`TLS handshake timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      fail(err);
    }, Math.max(50, timeoutMs));
    timer.unref?.();

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    tlsSocket.once('error', onError);
    tlsSocket.once('secureConnect', onSecureConnect);
  });
}

function createSocketByteReader(socket, timeoutMs, signal) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let streamError = null;
  let waiter = null;

  const wake = () => {
    if (waiter) {
      const fn = waiter;
      waiter = null;
      fn();
    }
  };
  const onData = (chunk) => {
    buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
    wake();
  };
  const onEnd = () => {
    ended = true;
    wake();
  };
  const onError = (err) => {
    streamError = err;
    wake();
  };
  const onAbort = () => {
    streamError = makeAbortError();
    wake();
  };

  socket.on('data', onData);
  socket.once('end', onEnd);
  socket.once('close', onEnd);
  socket.once('error', onError);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const deadline = Date.now() + Math.max(50, timeoutMs);

  async function readExact(n) {
    while (buf.length < n) {
      if (streamError) throw streamError;
      if (ended) throw new Error('Unexpected EOF during proxy handshake');
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const err = new Error('Proxy handshake timed out');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      await new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          waiter = null;
          const err = new Error('Proxy handshake timed out');
          err.code = 'ETIMEDOUT';
          rejectWait(err);
        }, remaining);
        timer.unref?.();
        waiter = () => {
          clearTimeout(timer);
          resolveWait();
        };
      });
    }
    const slice = buf.subarray(0, n);
    buf = buf.subarray(n);
    return Buffer.from(slice);
  }

  async function readUntil(delimiterBuf, maxBytes = 16384) {
    while (true) {
      const idx = buf.indexOf(delimiterBuf);
      if (idx !== -1) {
        const endIdx = idx + delimiterBuf.length;
        const out = Buffer.from(buf.subarray(0, endIdx));
        buf = buf.subarray(endIdx);
        return out;
      }
      if (buf.length > maxBytes) {
        throw new Error('Proxy CONNECT response header exceeded maximum size');
      }
      if (streamError) throw streamError;
      if (ended) throw new Error('Unexpected EOF while reading proxy CONNECT response');
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const err = new Error('Proxy CONNECT handshake timed out');
        err.code = 'ETIMEDOUT';
        throw err;
      }
      await new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          waiter = null;
          const err = new Error('Proxy CONNECT handshake timed out');
          err.code = 'ETIMEDOUT';
          rejectWait(err);
        }, remaining);
        timer.unref?.();
        waiter = () => {
          clearTimeout(timer);
          resolveWait();
        };
      });
    }
  }

  function detach() {
    socket.removeListener('data', onData);
    socket.removeListener('end', onEnd);
    socket.removeListener('close', onEnd);
    socket.removeListener('error', onError);
    if (signal) signal.removeEventListener('abort', onAbort);
    if (buf.length > 0) {
      socket.unshift(buf);
      buf = Buffer.alloc(0);
    }
  }

  return { readExact, readUntil, detach };
}

function writeSocketAsync(socket, data) {
  return new Promise((resolvePromise, rejectPromise) => {
    const onErr = (err) => rejectPromise(err);
    socket.once('error', onErr);
    socket.write(data, (err) => {
      socket.removeListener('error', onErr);
      if (err) rejectPromise(err);
      else resolvePromise();
    });
  });
}

function resolveDnsHostAsync(hostname) {
  return new Promise((resolvePromise, rejectPromise) => {
    dnsLookup(hostname, (err, address) => {
      if (err || !address) rejectPromise(err || new Error(`DNS lookup failed for ${hostname}`));
      else resolvePromise(address);
    });
  });
}

function encodeIpv4Bytes(ip) {
  return Buffer.from(ip.split('.').map((part) => Number(part) & 0xff));
}

function encodeIpv6Bytes(ip) {
  const words = expandIpv6Words(ip);
  if (!words) throw new Error(`Invalid IPv6 address: ${ip}`);
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt16BE(words[i], i * 2);
  }
  return out;
}

async function openHttpConnectTunnel({ proxyParsed, targetHost, targetPort, timeoutMs, signal }) {
  const proxyHost = stripHostBracketsAndDot(proxyParsed.hostname);
  const proxyPort = Number(proxyParsed.port) || getDefaultPortForProtocol(proxyParsed.protocol);
  const startedAt = Date.now();

  let socket = await connectRawTcp({ host: proxyHost, port: proxyPort, timeoutMs, signal });
  if (proxyParsed.protocol === 'https:') {
    const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
    socket = await upgradeToTls({
      socket,
      host: proxyHost,
      port: proxyPort,
      servername: proxyHost,
      timeoutMs: remaining,
      signal,
    });
  }

  const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
  const reader = createSocketByteReader(socket, remaining, signal);
  try {
    const authorityHost = targetHost.includes(':') && !targetHost.startsWith('[')
      ? `[${targetHost}]`
      : targetHost;
    const authority = `${authorityHost}:${targetPort}`;
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
    if (proxyParsed.username || proxyParsed.password) {
      const user = decodeURIComponent(proxyParsed.username || '');
      const pass = decodeURIComponent(proxyParsed.password || '');
      const token = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
      lines.push(`Proxy-Authorization: Basic ${token}`);
    }
    lines.push('Connection: keep-alive', '', '');
    await writeSocketAsync(socket, lines.join('\r\n'));

    const headBuf = await reader.readUntil(Buffer.from('\r\n\r\n'));
    const headText = headBuf.toString('latin1');
    const statusLine = headText.split('\r\n')[0] || '';
    const statusMatch = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})\b/i);
    const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
    if (statusCode !== 200) {
      throw new Error(`HTTP CONNECT proxy rejected tunnel with status ${statusCode || 'unknown'}`);
    }
    reader.detach();
    return socket;
  } catch (err) {
    reader.detach();
    try {
      socket.destroy();
    } catch {
      // Ignore destroy error
    }
    throw err;
  }
}

async function openSocks5Tunnel({ proxyParsed, targetHost, targetPort, timeoutMs, signal }) {
  const proxyHost = stripHostBracketsAndDot(proxyParsed.hostname);
  const proxyPort = Number(proxyParsed.port) || 1080;
  const startedAt = Date.now();
  const socket = await connectRawTcp({ host: proxyHost, port: proxyPort, timeoutMs, signal });
  const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
  const reader = createSocketByteReader(socket, remaining, signal);

  try {
    const hasAuth = Boolean(proxyParsed.username || proxyParsed.password);
    const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    await writeSocketAsync(socket, methods);

    const greeting = await reader.readExact(2);
    if (greeting[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 version byte: ${greeting[0]}`);
    }
    const chosenMethod = greeting[1];
    if (chosenMethod === 0xff) {
      throw new Error('SOCKS5 proxy rejected all authentication methods');
    }
    if (chosenMethod === 0x02) {
      const userBuf = Buffer.from(decodeURIComponent(proxyParsed.username || ''), 'utf8');
      const passBuf = Buffer.from(decodeURIComponent(proxyParsed.password || ''), 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw makeNoFallbackError('SOCKS5 credentials exceed 255 bytes', 'SOCKS5_BAD_AUTH');
      }
      const authReq = Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]);
      await writeSocketAsync(socket, authReq);
      const authResp = await reader.readExact(2);
      if (authResp[1] !== 0x00) {
        throw new Error('SOCKS5 username/password authentication failed');
      }
    } else if (chosenMethod !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${chosenMethod}`);
    }

    const cleanHost = stripHostBracketsAndDot(targetHost);
    let addrType;
    let addrBytes;
    const ipVer = isIP(cleanHost);
    if (ipVer === 4) {
      addrType = 0x01;
      addrBytes = encodeIpv4Bytes(cleanHost);
    } else if (ipVer === 6) {
      addrType = 0x04;
      addrBytes = encodeIpv6Bytes(cleanHost);
    } else if (proxyParsed.protocol === 'socks5:') {
      const resolvedIp = await resolveDnsHostAsync(cleanHost);
      if (isIP(resolvedIp) === 4) {
        addrType = 0x01;
        addrBytes = encodeIpv4Bytes(resolvedIp);
      } else {
        addrType = 0x04;
        addrBytes = encodeIpv6Bytes(resolvedIp);
      }
    } else {
      const domainBuf = Buffer.from(cleanHost, 'utf8');
      if (domainBuf.length > 255) {
        throw makeNoFallbackError('Target hostname exceeds 255 bytes for SOCKS5h', 'SOCKS5_BAD_HOST');
      }
      addrType = 0x03;
      addrBytes = Buffer.concat([Buffer.from([domainBuf.length]), domainBuf]);
    }

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const reqBuf = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, addrType]), addrBytes, portBuf]);
    await writeSocketAsync(socket, reqBuf);

    const head = await reader.readExact(4);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed with reply code 0x${head[1].toString(16)}`);
    }
    const repAtyp = head[3];
    if (repAtyp === 0x01) {
      await reader.readExact(4 + 2);
    } else if (repAtyp === 0x04) {
      await reader.readExact(16 + 2);
    } else if (repAtyp === 0x03) {
      const lenByte = await reader.readExact(1);
      await reader.readExact(lenByte[0] + 2);
    } else {
      throw new Error(`Invalid SOCKS5 reply ATYP: ${repAtyp}`);
    }

    reader.detach();
    return socket;
  } catch (err) {
    reader.detach();
    try {
      socket.destroy();
    } catch {
      // Ignore destroy errors
    }
    throw err;
  }
}

function sanitizeHeadersForRequest(rawHeaders, stripAuth) {
  const out = {};
  const src = rawHeaders && typeof rawHeaders === 'object' ? rawHeaders : {};
  const entries = typeof src.entries === 'function' ? [...src.entries()] : Object.entries(src);
  for (const [k, v] of entries) {
    const keyStr = String(k || '').trim();
    if (!keyStr) continue;
    const lower = keyStr.toLowerCase();
    if (stripAuth && (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization')) {
      continue;
    }
    out[keyStr] = v;
  }
  return out;
}

function wrapNodeHttpResponse(res, finalUrl, redirected, { signal = undefined, deadlineMs = 0 } = {}) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers || {})) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, String(item));
    } else if (v !== undefined) {
      headers.set(k, String(v));
    }
  }

  let bodyConsumed = false;
  let cachedBufferPromise = null;
  let terminalError = null;
  let rejectPendingRead = null;
  let streamSettled = Boolean(res.complete || res.destroyed);
  let bodyTimer = null;

  const cleanupGuards = () => {
    if (bodyTimer) {
      clearTimeout(bodyTimer);
      bodyTimer = null;
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    res.removeListener('end', markEnded);
    res.removeListener('close', markClosed);
    res.removeListener('error', markError);
  };

  const failStream = (err) => {
    if (!terminalError) terminalError = err;
    streamSettled = true;
    cleanupGuards();
    try {
      res.destroy(err);
    } catch {
      // Ignore destroy errors
    }
    if (typeof rejectPendingRead === 'function') {
      const rejectFn = rejectPendingRead;
      rejectPendingRead = null;
      rejectFn(err);
    }
  };

  const markEnded = () => {
    streamSettled = true;
    cleanupGuards();
  };
  const markClosed = () => {
    streamSettled = true;
    cleanupGuards();
  };
  const markError = (err) => {
    if (!terminalError) terminalError = err;
    streamSettled = true;
    cleanupGuards();
    if (typeof rejectPendingRead === 'function') {
      const rejectFn = rejectPendingRead;
      rejectPendingRead = null;
      rejectFn(err);
    }
  };

  const onAbort = () => failStream(makeAbortError());
  if (!streamSettled) {
    res.once('end', markEnded);
    res.once('close', markClosed);
    res.once('error', markError);
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    if (deadlineMs > 0 && !terminalError) {
      const remainMs = deadlineMs - Date.now();
      if (remainMs <= 0) {
        const timeoutErr = new Error('Proxy response body timed out');
        timeoutErr.code = 'ETIMEDOUT';
        failStream(timeoutErr);
      } else {
        bodyTimer = setTimeout(() => {
          const timeoutErr = new Error('Proxy response body timed out');
          timeoutErr.code = 'ETIMEDOUT';
          failStream(timeoutErr);
        }, remainMs);
        bodyTimer.unref?.();
      }
    }
  }

  const readBufferOnce = () => {
    if (cachedBufferPromise) return cachedBufferPromise;
    bodyConsumed = true;
    if (terminalError) {
      cachedBufferPromise = Promise.reject(terminalError);
      return cachedBufferPromise;
    }
    cachedBufferPromise = new Promise((resolvePromise, rejectPromise) => {
      rejectPendingRead = rejectPromise;
      const chunks = [];
      const finishOk = () => {
        rejectPendingRead = null;
        cleanupGuards();
        resolvePromise(Buffer.concat(chunks));
      };
      const finishErr = (err) => {
        rejectPendingRead = null;
        cleanupGuards();
        rejectPromise(err);
      };
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.once('end', finishOk);
      res.once('error', finishErr);
      res.once('close', () => {
        if (terminalError) finishErr(terminalError);
        else if (!res.complete) finishErr(new Error('Proxy response stream closed prematurely'));
        else finishOk();
      });
    });
    return cachedBufferPromise;
  };

  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    statusText: res.statusMessage || '',
    url: finalUrl,
    redirected: Boolean(redirected),
    headers,
    get bodyUsed() {
      return bodyConsumed;
    },
    body: res,
    async arrayBuffer() {
      const b = await readBufferOnce();
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    async text() {
      const b = await readBufferOnce();
      return b.toString('utf8');
    },
    async json() {
      const t = await this.text();
      return JSON.parse(t);
    },
  };
}

async function singleHopThroughProxy({
  targetParsed,
  proxyParsed,
  method,
  headers,
  body,
  timeoutMs,
  signal,
}) {
  const targetHost = stripHostBracketsAndDot(targetParsed.hostname);
  const targetPort = Number(targetParsed.port) || getDefaultPortForProtocol(targetParsed.protocol);
  const startedAt = Date.now();

  let tunnelSocket;
  if (proxyParsed.protocol === 'socks5:' || proxyParsed.protocol === 'socks5h:') {
    tunnelSocket = await openSocks5Tunnel({
      proxyParsed,
      targetHost,
      targetPort,
      timeoutMs,
      signal,
    });
  } else {
    tunnelSocket = await openHttpConnectTunnel({
      proxyParsed,
      targetHost,
      targetPort,
      timeoutMs,
      signal,
    });
  }

  let transportSocket = tunnelSocket;
  if (targetParsed.protocol === 'https:') {
    const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
    transportSocket = await upgradeToTls({
      socket: tunnelSocket,
      host: targetHost,
      port: targetPort,
      servername: targetHost,
      timeoutMs: remaining,
      signal,
    });
  }

  const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const reqModule = targetParsed.protocol === 'https:' ? https : http;
    const reqOptions = {
      protocol: targetParsed.protocol,
      hostname: targetHost,
      port: targetPort,
      path: `${targetParsed.pathname || '/'}${targetParsed.search || ''}`,
      method: String(method || 'GET').toUpperCase(),
      headers,
      agent: false,
      createConnection: () => transportSocket,
    };

    const req = reqModule.request(reqOptions, (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolvePromise(res);
    });

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      try {
        req.destroy();
      } catch {
        // Ignore destroy errors
      }
      try {
        transportSocket.destroy();
      } catch {
        // Ignore destroy errors
      }
      rejectPromise(err);
    };

    const onAbort = () => fail(makeAbortError());
    const timer = setTimeout(() => {
      const err = new Error(`Proxied HTTP request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      fail(err);
    }, remaining);
    timer.unref?.();

    if (signal) {
      if (signal.aborted) {
        fail(makeAbortError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.once('error', fail);
    if (body !== undefined && body !== null && reqOptions.method !== 'GET' && reqOptions.method !== 'HEAD') {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Perform an HTTP/HTTPS request through an HTTP CONNECT or SOCKS5/SOCKS5h proxy
 * with SNI support, redirect handling ('manual' | 'error' | 'follow'), cross-origin auth stripping,
 * and HTTPS->HTTP downgrade protection (`err.noFallback = true` on protocol/redirect violations).
 */
export async function httpsRequestThroughProxy(targetUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    proxyUrl = '',
    timeoutMs = 10_000,
    signal = undefined,
    redirect = 'follow',
    maxRedirects = MAX_REDIRECT_HOPS,
  } = options || {};

  if (signal?.aborted) throw makeAbortError();

  const proxyParsed = parseSafeProxyUrl(proxyUrl);
  if (!proxyParsed) {
    throw makeNoFallbackError(`Invalid proxy URL: ${maskProxyUrl(proxyUrl)}`, 'INVALID_PROXY_URL');
  }

  let currentUrl;
  try {
    currentUrl = new URL(String(targetUrl || ''));
  } catch {
    throw makeNoFallbackError('Invalid target URL', 'INVALID_TARGET_URL');
  }
  if (currentUrl.protocol !== 'https:' && currentUrl.protocol !== 'http:') {
    throw makeNoFallbackError(`Unsupported target protocol: ${currentUrl.protocol}`, 'UNSUPPORTED_PROTOCOL');
  }

  const initialProtocol = currentUrl.protocol;
  const initialOrigin = currentUrl.origin;
  let crossedOrigin = false;
  let currentMethod = String(method || 'GET').toUpperCase();
  let currentBody = body;
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 10_000);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const err = new Error(`Proxy request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      throw err;
    }

    if (currentUrl.origin !== initialOrigin) {
      crossedOrigin = true;
    }
    const reqHeaders = sanitizeHeadersForRequest(headers, crossedOrigin);
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'user-agent')) {
      reqHeaders['User-Agent'] = 'APT-Updater';
    }

    const rawRes = await singleHopThroughProxy({
      targetParsed: currentUrl,
      proxyParsed,
      method: currentMethod,
      headers: reqHeaders,
      body: currentBody,
      timeoutMs: remaining,
      signal,
    });

    const status = Number(rawRes.statusCode) || 0;
    const location = rawRes.headers?.location ? String(rawRes.headers.location).trim() : '';
    const isRedirect = status >= 300 && status < 400 && Boolean(location);

    if (!isRedirect || redirect === 'manual') {
      return wrapNodeHttpResponse(rawRes, currentUrl.toString(), hop > 0, {
        signal,
        deadlineMs: deadline,
      });
    }

    try {
      rawRes.destroy();
    } catch {
      // Ignore stream destroy errors
    }

    if (redirect === 'error') {
      throw makeNoFallbackError(`Redirect blocked by policy (status ${status})`, 'REDIRECT_ERROR');
    }

    if (hop >= maxRedirects) {
      throw makeNoFallbackError(`Too many redirects (>${maxRedirects})`, 'TOO_MANY_REDIRECTS');
    }

    let nextUrl;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw makeNoFallbackError('Invalid redirect location URL', 'INVALID_REDIRECT_URL');
    }

    if (initialProtocol === 'https:' && nextUrl.protocol !== 'https:') {
      throw makeNoFallbackError(
        `Refused HTTPS to ${nextUrl.protocol} downgrade redirect`,
        'PROTOCOL_DOWNGRADE_BLOCKED',
      );
    }
    if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
      throw makeNoFallbackError(`Blocked redirect protocol: ${nextUrl.protocol}`, 'UNSUPPORTED_PROTOCOL');
    }

    if (status === 301 || status === 302 || status === 303) {
      if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
        currentMethod = 'GET';
        currentBody = null;
      }
    }
    currentUrl = nextUrl;
  }

  throw makeNoFallbackError(`Too many redirects (>${maxRedirects})`, 'TOO_MANY_REDIRECTS');
}

function buildCombinedSignal(externalSignal, timeoutMs) {
  const stageController = new AbortController();
  const timer = setTimeout(() => stageController.abort(new Error('timeout')), Math.max(50, timeoutMs));
  timer.unref?.();

  let combinedSignal = stageController.signal;
  let forwardAbort = null;
  if (externalSignal && typeof AbortSignal.any === 'function') {
    combinedSignal = AbortSignal.any([externalSignal, stageController.signal]);
  } else if (externalSignal) {
    if (externalSignal.aborted) {
      stageController.abort(externalSignal.reason);
    } else {
      forwardAbort = () => stageController.abort(externalSignal.reason);
      externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }
  }
  return {
    signal: combinedSignal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal && forwardAbort) {
        externalSignal.removeEventListener('abort', forwardAbort);
      }
    },
  };
}

/**
 * Create a proxy-aware Fetch-compatible function with guaranteed >= 50% direct fallback budget.
 * When `fetchImpl` is explicitly provided, uses it directly for 100% existing unit-test compatibility.
 */
export function createUpdaterFetcher({
  fetchImpl = undefined,
  fallbackFetch = globalThis.fetch,
  env = process.env,
  platform = process.platform,
  totalTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  systemProxyTimeoutMs = DEFAULT_SYSTEM_PROXY_TIMEOUT_MS,
  readSystemProxyImpl = undefined,
  proxyRequestImpl = undefined,
  execFileImpl = undefined,
  readFileImpl = undefined,
} = {}) {
  if (typeof fetchImpl === 'function') {
    return fetchImpl;
  }

  const directFetch = typeof fallbackFetch === 'function' ? fallbackFetch : globalThis.fetch;
  const proxyTransport = typeof proxyRequestImpl === 'function' ? proxyRequestImpl : httpsRequestThroughProxy;
  const readSysProxies =
    typeof readSystemProxyImpl === 'function' ? readSystemProxyImpl : readSystemProxyCandidates;

  const invokeDirectFetch = async (targetStr, init, extSignal, stageTimeoutMs = 0) => {
    const { timeoutMs: _omitTimeout, ...cleanInit } = init && typeof init === 'object' ? init : {};
    if (stageTimeoutMs > 0) {
      const directStage = buildCombinedSignal(extSignal, stageTimeoutMs);
      try {
        return await directFetch(targetStr, {
          ...cleanInit,
          signal: directStage.signal,
        });
      } finally {
        directStage.cleanup();
      }
    }
    return directFetch(targetStr, cleanInit);
  };

  return async function updaterFetch(url, init = {}) {
    const extSignal = init?.signal || undefined;
    if (extSignal?.aborted) {
      throw makeAbortError();
    }

    const effectiveTotalMs = Math.max(100, Number(init?.timeoutMs) || Number(totalTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    let parsedTarget;
    try {
      parsedTarget = url instanceof URL ? url : new URL(String(url || ''));
    } catch {
      return invokeDirectFetch(url, init, extSignal, effectiveTotalMs);
    }

    const envNoProxy = readNoProxyCsv(env);
    if (shouldBypassProxy(parsedTarget, envNoProxy)) {
      return invokeDirectFetch(parsedTarget.toString(), init, extSignal, effectiveTotalMs);
    }

    const requestStartedAt = Date.now();
    // Always reserve at least 50% of total timeout budget for direct fallback
    const proxyBudgetMs = Math.min(MAX_PROXY_BUDGET_CAP_MS, Math.floor(effectiveTotalMs / 2));

    const envProxyUrl = readEnvProxyUrl(env, parsedTarget.protocol);
    let candidateList = [];
    if (envProxyUrl) {
      candidateList = [{ url: envProxyUrl, bypass: envNoProxy, source: 'env' }];
    } else {
      const probeTimeout = Math.min(
        Math.max(50, Number(systemProxyTimeoutMs) || DEFAULT_SYSTEM_PROXY_TIMEOUT_MS),
        Math.max(50, proxyBudgetMs),
      );
      const probeStage = buildCombinedSignal(extSignal, probeTimeout);
      let probeTimer = null;
      try {
        candidateList = await Promise.race([
          readSysProxies({
            platform,
            env,
            timeoutMs: probeTimeout,
            signal: probeStage.signal,
            execFileImpl,
            readFileImpl,
            protocol: parsedTarget.protocol,
          }),
          new Promise((resolveTimeout) => {
            probeTimer = setTimeout(() => resolveTimeout([]), probeTimeout);
            probeTimer.unref?.();
          }),
        ]);
      } catch {
        candidateList = [];
      } finally {
        if (probeTimer) clearTimeout(probeTimer);
        probeStage.cleanup();
      }
      if (extSignal?.aborted) throw makeAbortError();
    }

    const proxyDeadlineAt = requestStartedAt + proxyBudgetMs;
    for (const rawCand of Array.isArray(candidateList) ? candidateList : []) {
      const candUrl = typeof rawCand === 'string' ? normalizeProxyUrl(rawCand) : normalizeProxyUrl(rawCand?.url || rawCand?.proxyUrl || '');
      const candBypass = typeof rawCand === 'object' && rawCand ? String(rawCand.bypass || '') : '';
      if (!candUrl) continue;
      if (shouldBypassProxy(parsedTarget, [envNoProxy, candBypass].filter(Boolean).join(','))) {
        return invokeDirectFetch(parsedTarget.toString(), init, extSignal, effectiveTotalMs);
      }

      const remainingProxyMs = proxyDeadlineAt - Date.now();
      if (remainingProxyMs <= 40) break;

      try {
        return await proxyTransport(parsedTarget.toString(), {
          method: init?.method || 'GET',
          headers: init?.headers || {},
          body: init?.body ?? null,
          proxyUrl: candUrl,
          timeoutMs: remainingProxyMs,
          signal: extSignal,
          redirect: init?.redirect || 'follow',
        });
      } catch (err) {
        if (extSignal?.aborted || err?.noFallback === true) {
          throw err;
        }
        // Try next proxy candidate or fall back to direct fetch
      }
    }

    if (extSignal?.aborted) throw makeAbortError();

    const remainingDirectMs = Math.max(
      Math.floor(effectiveTotalMs * 0.5),
      requestStartedAt + effectiveTotalMs - Date.now(),
    );
    return invokeDirectFetch(parsedTarget.toString(), init, extSignal, remainingDirectMs);
  };
}

export { normalizeProxyUrl as normalizeProxyUrlStrict };

export function normalizeValidatedSlugSegments(rawOwner, rawRepo) {
  const owner = String(rawOwner || '').trim();
  const repo = String(rawRepo || '')
    .trim()
    .replace(/\.git$/i, '');
  if (!owner || !repo) return '';
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return '';
  if (!GITHUB_SLUG_SEGMENT_RE.test(owner) || !GITHUB_SLUG_SEGMENT_RE.test(repo)) return '';
  return `${owner}/${repo}`;
}

export function canonicalizeGithubRepoSlug(rawSlug) {
  const slug = String(rawSlug || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '');
  if (!slug) return '';
  const parts = slug.split('/');
  if (parts.length !== 2) return '';
  const validated = normalizeValidatedSlugSegments(parts[0], parts[1]);
  if (!validated) return '';
  const lower = validated.toLowerCase();
  if (lower === DEFAULT_GITHUB_REPO_SLUG.toLowerCase() || LEGACY_GITHUB_REPO_SLUGS.has(lower)) {
    return DEFAULT_GITHUB_REPO_SLUG;
  }
  return validated;
}

export function readResponseHeader(res, headerName) {
  if (!res?.headers) return '';
  if (typeof res.headers.get === 'function') {
    return String(res.headers.get(headerName) || '').trim();
  }
  const lower = String(headerName || '').toLowerCase();
  for (const [k, v] of Object.entries(res.headers)) {
    if (String(k).toLowerCase() === lower) {
      return Array.isArray(v) ? String(v[0] || '').trim() : String(v || '').trim();
    }
  }
  return '';
}

function hasUnsafePathTraversalSegments(pathname) {
  const segs = String(pathname || '').split('/').filter(Boolean);
  for (const seg of segs) {
    if (seg === '.' || seg === '..') return true;
    try {
      const dec = decodeURIComponent(seg);
      if (dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\')) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Verify a URL is an HTTPS github.com URL under `repoSlug` (no port, no credentials)
 * and optionally matches a required repository subpath (e.g. '/releases/tag/', '/releases.atom').
 */
export function isAllowedGithubRepoPathUrl(rawUrl, repoSlug, requiredSubpath = '') {
  const raw = String(rawUrl || '').trim();
  if (!raw || raw.length > 2048 || /[\x00-\x20\x7f"'<>\\]/.test(raw)) return false;
  const slug = canonicalizeGithubRepoSlug(repoSlug) || String(repoSlug || '').trim();
  const slugParts = slug.split('/');
  if (slugParts.length !== 2) return false;
  const [owner, repo] = slugParts;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.hostname.toLowerCase() !== 'github.com') return false;
  if (parsed.port || parsed.username || parsed.password) return false;
  if (hasUnsafePathTraversalSegments(parsed.pathname)) return false;

  const segs = parsed.pathname.split('/').filter(Boolean);
  if (segs.length < 2) return false;
  if (segs[0].toLowerCase() !== owner.toLowerCase() || segs[1].toLowerCase() !== repo.toLowerCase()) {
    return false;
  }
  if (!requiredSubpath) return true;

  const restPath = `/${segs.slice(2).join('/')}`;
  const reqSub = requiredSubpath.startsWith('/') ? requiredSubpath : `/${requiredSubpath}`;
  if (reqSub.endsWith('/')) {
    return restPath.startsWith(reqSub) && restPath.length > reqSub.length;
  }
  return restPath === reqSub || restPath.startsWith(`${reqSub}/`);
}

/**
 * Verify a URL is an HTTPS GitHub release asset URL or *.githubusercontent.com CDN URL
 * (no port, no credentials, no traversal segments).
 */
export function isAllowedGithubAssetUrl(rawUrl, repoSlug) {
  const raw = String(rawUrl || '').trim();
  if (!raw || raw.length > 2048 || /[\x00-\x20\x7f"'<>\\]/.test(raw)) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.port || parsed.username || parsed.password) return false;
  if (hasUnsafePathTraversalSegments(parsed.pathname)) return false;

  const host = parsed.hostname.toLowerCase();
  if (host === 'github.com') {
    if (!isAllowedGithubRepoPathUrl(raw, repoSlug, '/releases/download/')) return false;
    const segs = parsed.pathname.split('/').filter(Boolean);
    return segs.length >= 6;
  }
  if (/^[a-z0-9-]+\.githubusercontent\.com$/.test(host)) {
    const segs = parsed.pathname.split('/').filter(Boolean);
    return segs.length >= 1;
  }
  return false;
}
