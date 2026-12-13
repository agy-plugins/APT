import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import {
  loadSettings,
  resetCoordinatorLiveCache,
  resetStorePerfCaches,
  saveSettings,
} from '../lib/store.mjs';
import { closeStoreDb, openStoreDb } from '../lib/db.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function setupPhase1BEnv(t) {
  const tempRoot = makeTestTempDir('pt-phase1b-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });

  const prev = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    APT_SIDECAR_NO_AUTOSTART: process.env.APT_SIDECAR_NO_AUTOSTART,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  process.env.APT_SIDECAR_NO_AUTOSTART = '1';
  resetLsEndpointCache();
  resetStorePerfCaches();
  resetCoordinatorLiveCache();

  t.after(async () => {
    try {
      const mainMod = await import('../sidecars/threads/main.mjs');
      if (typeof mainMod.stopRemoteGateway === 'function') {
        await mainMod.stopRemoteGateway();
      }
    } catch {
      // ignore teardown gateway errors
    }
    try {
      closeStoreDb(stateDir, { checkpoint: '' });
    } catch {
      // ignore close errors
    }
    resetLsEndpointCache();
    resetStorePerfCaches();
    resetCoordinatorLiveCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function createHarnessApp() {
  const handlers = new Map();
  const pages = new Map();
  const app = {
    api(path, fn, method = 'POST') {
      handlers.set(`${String(method).toUpperCase()} ${path}`, fn);
    },
    page(path, fn) {
      pages.set(path, fn);
    },
  };
  async function invoke(method, path, data = {}) {
    const key = `${String(method).toUpperCase()} ${path}`;
    const fn = handlers.get(key);
    assert.ok(fn, `Expected registered route ${key}`);
    return fn(data, { method: String(method).toUpperCase() });
  }
  return { app, handlers, pages, invoke };
}

function httpRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const bodyBuf =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body) || typeof body === 'string'
          ? Buffer.from(body)
          : Buffer.from(JSON.stringify(body), 'utf8');
    const reqHeaders = {
      Host: `127.0.0.1:${port}`,
      ...headers,
    };
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
          });
        });
      },
    );
    req.on('error', rejectPromise);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function checkPortClosed(port) {
  return new Promise((resolvePromise) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (closed) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolvePromise(closed);
    };
    sock.setTimeout(500);
    sock.on('connect', () => finish(false));
    sock.on('error', () => finish(true));
    sock.on('timeout', () => finish(true));
  });
}

test('Default-closed main.mjs NEVER statically imports lib/remote/*.mjs or opens a listening socket', async (t) => {
  const { geminiDir, appDataDir } = setupPhase1BEnv(t);
  const script = `
    import { readFileSync } from 'node:fs';
    import { registerThreadsRoutes } from './sidecars/threads/main.mjs';
    const loadedModules = [];
    const origLoad = process.moduleLoadList;
    const apis = new Map();
    const app = { api: (p, fn, m = 'POST') => apis.set(m + ' ' + p, fn), page: () => {} };
    registerThreadsRoutes(app, { disableLegacyGetWriteFallback: true });
    const status = await apis.get('GET /api/remote_access_status')({}, { method: 'GET' });
    const devRes = await apis.get('GET /api/remote_access_devices')({}, { method: 'GET' });
    const srcMain = readFileSync('./sidecars/threads/main.mjs', 'utf8');
    console.log(JSON.stringify({
      ok: status.ok,
      enabled: status.config.enabled,
      running: status.runtime.running,
      devices: devRes.devices,
      hasStaticRemoteImport: /^\\s*import\\s+[^;]*lib\\/remote\\//m.test(srcMain),
      loadedGatewayCount: origLoad.filter((s) => s.includes('lib/remote/')).length,
    }));
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      APT_SIDECAR_NO_AUTOSTART: '1',
    },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.enabled, false);
  assert.equal(parsed.running, false);
  assert.deepEqual(parsed.devices, []);
  assert.equal(parsed.hasStaticRemoteImport, false);
  assert.equal(parsed.loadedGatewayCount, 0);
});

test('Host remote access routes enforce fail-closed validation, lazy start/stop, dual SVG QR pairing, device revocation, and remote 403 block', async (t) => {
  const { stateDir } = setupPhase1BEnv(t);
  openStoreDb(stateDir);

  const mainMod = await import('../sidecars/threads/main.mjs');
  const { app, handlers, invoke } = createHarnessApp();
  const factory = mainMod.registerThreadsRoutes(app, { disableLegacyGetWriteFallback: true });
  assert.equal(mainMod.SERVER_API_REVISION, 42);
  assert.ok(mainMod.SERVER_CAPABILITIES.includes('remote_access_gateway'));
  assert.ok(handlers.has('GET /api/remote_access_status'));
  assert.ok(handlers.has('POST /api/remote_access_save'));
  assert.ok(handlers.has('POST /api/remote_access_pair'));
  assert.ok(handlers.has('GET /api/remote_access_devices'));
  assert.ok(handlers.has('POST /api/remote_access_revoke'));
  assert.equal(handlers.has('GET /api/remote_access_save'), false, 'save route must be POST-only');
  assert.equal(handlers.has('GET /api/remote_access_pair'), false, 'pair route must be POST-only');
  assert.equal(handlers.has('GET /api/remote_access_revoke'), false, 'revoke route must be POST-only');
  assert.ok(factory.buildServerInfo().capabilities.includes('remote_access_gateway'));

  // 1. store.mjs enforces global-only remoteAccess and preserves across sibling saves
  assert.throws(
    () => saveSettings({ scope: 'project', workspaceKey: 'demo', remoteAccess: { enabled: false } }),
    /global setting/i,
  );
  const initStatus = await invoke('GET', '/api/remote_access_status');
  assert.equal(initStatus.ok, true);
  assert.equal(initStatus.config.enabled, false);
  assert.equal(initStatus.config.port, 47821);
  assert.equal(initStatus.runtime.running, false);

  // 2. Pair fails 409 when gateway not running
  const pairStopped = await invoke('POST', '/api/remote_access_pair', { role: 'control' });
  assert.equal(pairStopped.ok, false);
  assert.equal(pairStopped.statusCode, 409);
  assert.equal(pairStopped.errorCode, 'remote_gateway_not_running');

  // 3. Invalid/insecure loopback HTTP config fails closed cleanly
  const badSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      trustedProxy: 'none',
      allowInsecureLoopbackHttp: false,
    },
  });
  assert.equal(badSave.ok, false);
  assert.equal(badSave.statusCode, 400);
  assert.equal(badSave.errorCode, 'remote_gateway_config_invalid');
  assert.equal(badSave.config.enabled, false);
  assert.equal(badSave.runtime.running, false);
  assert.equal(loadSettings().remoteAccess.enabled, false);

  // 4. Valid config lazy-loads gateway & binds ephemeral port cleanly
  const goodSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      trustedProxy: 'none',
      allowInsecureLoopbackHttp: true,
      allowRewrittenLocalHost: true,
      hostName: 'Test-Workstation',
    },
  });
  assert.equal(goodSave.ok, true);
  assert.equal(goodSave.config.enabled, true);
  assert.equal(goodSave.runtime.running, true);
  const boundPort = goodSave.runtime.port;
  assert.ok(boundPort > 0);

  // Sibling save must preserve persisted remoteAccess
  saveSettings({ scope: 'global', uiLanguage: 'zh-CN' });
  assert.equal(loadSettings().remoteAccess.enabled, true);
  assert.equal(loadSettings().remoteAccess.hostName, 'Test-Workstation');

  // 5. Generate dual QR SVGs + 8-char short code + 5-min expiry
  const pairCtrl = await invoke('POST', '/api/remote_access_pair', {
    role: 'control',
    enableShortCode: true,
  });
  assert.equal(pairCtrl.ok, true);
  assert.equal(pairCtrl.role, 'control');
  assert.equal(pairCtrl.apiRev, 42);
  assert.match(pairCtrl.iosQrSvg, /^<svg\b/);
  assert.match(pairCtrl.webQrSvg, /^<svg\b/);
  assert.match(pairCtrl.pairUrl, /^http:\/\/127\.0\.0\.1:\d+\/_r\/pair#p=/);
  assert.match(String(pairCtrl.shortCode), /^[0-9A-Z]{8}$/);
  const expiresDeltaMs = Date.parse(pairCtrl.expiresAt) - Date.now();
  assert.ok(expiresDeltaMs > 240_000 && expiresDeltaMs <= 305_000);
  const qrPayload = JSON.parse(pairCtrl.qrPayloadJson);
  assert.equal(qrPayload.v, 1);
  assert.equal(qrPayload.hostName, 'Test-Workstation');
  assert.equal(qrPayload.apiRev, 42);

  // 6. Unauthenticated public endpoints & strict CSP / zero-inline-script verification
  for (const [assetPath, expectedCt] of [
    ['/preload.js', /application\/javascript/i],
    ['/_r/pair', /text\/html/i],
    ['/_r/pair.html', /text\/html/i],
    ['/_r/pair.js', /application\/javascript/i],
    ['/_r/', /text\/html/i],
    ['/_r/shell', /text\/html/i],
    ['/_r/shell.html', /text\/html/i],
    ['/_r/shell.js', /application\/javascript/i],
    ['/_r/shell.css', /text\/css/i],
  ]) {
    const res = await httpRequest({ port: boundPort, path: assetPath });
    assert.equal(res.status, 200, `${assetPath} should return 200`);
    assert.match(String(res.headers['content-type'] || ''), expectedCt);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    if (assetPath.startsWith('/_r/')) {
      const csp = String(res.headers['content-security-policy'] || '');
      assert.match(csp, /script-src 'self'(?!\s*'unsafe-inline')/);
      assert.match(csp, /frame-src 'self'/);
      assert.match(csp, /frame-ancestors 'none'/);
    }
  }

  // Unauthenticated GET / with Accept: text/html shows HTML guidance (401), without text/html returns JSON (401)
  const unauthHtmlRoot = await httpRequest({
    port: boundPort,
    path: '/',
    headers: { Accept: 'text/html,application/xhtml+xml' },
  });
  assert.equal(unauthHtmlRoot.status, 401);
  assert.match(String(unauthHtmlRoot.headers['content-type'] || ''), /text\/html/i);
  assert.match(unauthHtmlRoot.text, /\/_r\/pair/);

  const unauthApiRoot = await httpRequest({
    port: boundPort,
    path: '/',
    headers: { Accept: 'application/json' },
  });
  assert.equal(unauthApiRoot.status, 401);
  assert.equal(unauthApiRoot.json?.errorCode, 'missing_credentials');

  // 7. Pair both a web browser (Cookie + CSRF) and an iOS client (Bearer)
  const webPairToken = decodeURIComponent(pairCtrl.pairUrl.split('#p=')[1]);
  const webRedeem = await httpRequest({
    port: boundPort,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'web',
    },
    body: { pairToken: webPairToken, deviceName: 'Desktop Chrome' },
  });
  assert.equal(webRedeem.status, 200);
  const setCookie = Array.isArray(webRedeem.headers['set-cookie'])
    ? webRedeem.headers['set-cookie'][0]
    : String(webRedeem.headers['set-cookie'] || '');
  const cookieHeader = setCookie.split(';')[0];
  assert.ok(cookieHeader.includes('='));

  const pairIos = await invoke('POST', '/api/remote_access_pair', {
    role: 'control',
    enableShortCode: true,
  });
  const iosRedeem = await httpRequest({
    port: boundPort,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'ios',
    },
    body: { shortCode: pairIos.shortCode, deviceName: 'My iPhone' },
  });
  assert.equal(iosRedeem.status, 200);
  const iosToken = iosRedeem.json.token;
  assert.ok(iosToken);

  // Authenticated GET / serves APT index.html
  const authedRoot = await httpRequest({
    port: boundPort,
    path: '/',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(authedRoot.status, 200);
  assert.match(authedRoot.text, /<script src="\/preload\.js"><\/script>/);

  // 8. Remote gateway MUST reject all 5 /api/remote_access_* routes and settings_save remoteAccess with 403
  const csrfToken = webRedeem.json.csrfToken;
  for (const [m, p, b] of [
    ['GET', '/api/remote_access_status', null],
    ['POST', '/api/remote_access_save', { remoteAccess: { enabled: false } }],
    ['POST', '/api/remote_access_pair', { role: 'control' }],
    ['GET', '/api/remote_access_devices', null],
    ['POST', '/api/remote_access_revoke', { all: true }],
    ['POST', '/api/settings_save', { scope: 'global', remoteAccess: { enabled: false } }],
  ]) {
    const blockedRes = await httpRequest({
      port: boundPort,
      method: m,
      path: p,
      headers: {
        Authorization: `Bearer ${iosToken}`,
        Origin: `http://127.0.0.1:${boundPort}`,
        ...(b ? { 'Content-Type': 'application/json' } : {}),
      },
      body: b,
    });
    assert.equal(blockedRes.status, 403, `Remote Bearer request to ${m} ${p} must be 403`);
  }

  // Also test Cookie + CSRF browser auth against remote blocked routes
  const cookieBlocked = await httpRequest({
    port: boundPort,
    method: 'POST',
    path: '/api/remote_access_pair',
    headers: {
      Cookie: cookieHeader,
      'X-APT-Remote-CSRF': csrfToken,
      Origin: `http://127.0.0.1:${boundPort}`,
      'Content-Type': 'application/json',
    },
    body: { role: 'control' },
  });
  assert.equal(cookieBlocked.status, 403);

  // 9. Host lists devices without exposing secrets, then revokes single & all
  const devList = await invoke('GET', '/api/remote_access_devices');
  assert.equal(devList.ok, true);
  assert.equal(devList.devices.length, 2);
  const devJsonText = JSON.stringify(devList.devices);
  assert.equal(devJsonText.includes(iosToken), false);
  assert.equal(devJsonText.includes('token_hash'), false);

  const webDevice = devList.devices.find((d) => d.name === 'Desktop Chrome');
  const revSingle = await invoke('POST', '/api/remote_access_revoke', { deviceId: webDevice.id });
  assert.equal(revSingle.ok, true);
  assert.equal(revSingle.revoked, true);

  const webAfterRevoke = await httpRequest({
    port: boundPort,
    path: '/_r/api/v1/auth/session',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(webAfterRevoke.status, 401);

  const revAll = await invoke('POST', '/api/remote_access_revoke', { all: true });
  assert.equal(revAll.ok, true);
  assert.equal(revAll.revokedAll, true);
  assert.ok(revAll.revokedCount >= 1);

  const iosAfterRevokeAll = await httpRequest({
    port: boundPort,
    path: '/_r/api/v1/projects',
    headers: { Authorization: `Bearer ${iosToken}` },
  });
  assert.equal(iosAfterRevokeAll.status, 401);

  // 10. Disabling remoteAccess releases bound port cleanly, and device list remains readable while stopped
  const disableRes = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: { enabled: false },
  });
  assert.equal(disableRes.ok, true);
  assert.equal(disableRes.config.enabled, false);
  assert.equal(disableRes.runtime.running, false);
  assert.equal(await checkPortClosed(boundPort), true, 'Gateway TCP port must close cleanly when disabled');

  const devicesWhenStopped = await invoke('GET', '/api/remote_access_devices');
  assert.equal(devicesWhenStopped.ok, true);
  assert.equal(devicesWhenStopped.devices.length, 2);
  assert.ok(existsSync(join(stateDir, 'apt-remote', 'auth.db')));
});

test('Zero-Fork /preload.js shim supports browser closure CSRF, iOS native bridge, strict postMessage origin/source validation, and openFile fallback', async () => {
  const shimCode = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'remote', 'preload-shim.js'), 'utf8');

  // A. Browser mode: cookie + closure CSRF (no secret on window) + strict postMessage checks
  const postedToParent = [];
  const fetchCalls = [];
  const msgListeners = [];
  let failCsrfOnce = true;

  const browserWin = {
    location: {
      origin: 'https://apt.example.ts.net',
      href: 'https://apt.example.ts.net/?workspace=%2Frepo%2Fa&conversationId=coord-1',
      search: '?workspace=%2Frepo%2Fa&conversationId=coord-1',
      pathname: '/',
    },
    history: {
      replaceState(_state, _title, url) {
        browserWin.location.href = `https://apt.example.ts.net${url}`;
      },
    },
    parent: {
      postMessage(payload, targetOrigin) {
        postedToParent.push({ payload, targetOrigin });
      },
    },
    addEventListener(type, fn) {
      if (type === 'message') msgListeners.push(fn);
    },
    fetch: async (url, init = {}) => {
      fetchCalls.push({ url, init });
      if (url === '/_r/api/v1/auth/session') {
        const token = failCsrfOnce ? 'csrf-stale-1' : 'csrf-fresh-2';
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, authenticated: true, csrfToken: token, role: 'control', hostName: 'MacHost' }),
          clone() { return this; },
        };
      }
      if (url === '/api/dispatch') {
        const hdrs = new Headers(init.headers || {});
        const csrfHdr = hdrs.get('x-apt-remote-csrf');
        if (csrfHdr === 'csrf-stale-1') {
          failCsrfOnce = false;
          return {
            ok: false,
            status: 403,
            headers: new Headers(),
            json: async () => ({ ok: false, errorCode: 'forbidden_csrf' }),
            clone() { return this; },
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, csrfUsed: csrfHdr }),
          clone() { return this; },
        };
      }
      if (url === '/_sidecar/get-conversation-metadata') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ conversationId: 'coord-1', title: 'Mock' }),
          clone() { return this; },
        };
      }
      return { ok: false, status: 503, headers: new Headers(), json: async () => ({}), clone() { return this; } };
    },
  };

  const setCssCalls = [];
  const classListOps = [];
  const docMock = {
    documentElement: {
      dataset: {},
      style: { setProperty: (k, v) => setCssCalls.push([k, v]) },
      classList: { toggle: (k, v) => classListOps.push([k, v]) },
    },
    body: {
      appendChild() {},
    },
    getElementById() { return null; },
    createElement() {
      return { style: {}, setAttribute() {}, select() {}, remove() {} };
    },
  };

  const sandbox = {
    window: browserWin,
    document: docMock,
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: browserWin.fetch,
    Headers,
    Response,
    Request,
    URL,
    URLSearchParams,
    Set,
    setTimeout,
    clearTimeout,
  };
  browserWin.window = browserWin;
  vm.runInNewContext(shimCode, sandbox);

  assert.ok(browserWin.sidecar);
  assert.equal(browserWin.sidecar.__isAptRemoteShim, true);
  assert.equal('csrfToken' in browserWin, false);
  assert.equal('csrfToken' in browserWin.sidecar, false);
  assert.deepEqual([...browserWin.sidecar.getWorkspaceUris()], ['/repo/a']);
  assert.equal(browserWin.sidecar.conversationId, 'coord-1');

  const dispatchRes = await browserWin.sidecar.fetch('/api/dispatch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(dispatchRes.status, 200);
  const dispatchJson = await dispatchRes.json();
  assert.equal(dispatchJson.csrfUsed, 'csrf-fresh-2');

  const offlineRes = await browserWin.sidecar.fetch('/api/other', { method: 'GET' });
  assert.equal(offlineRes.status, 503);
  assert.ok(postedToParent.some((p) => p.payload.type === 'apt-remote:ls-offline'));

  // Reject cross-origin and untrusted-source postMessage; accept same-origin parent
  const wsEvents = [];
  const convEvents = [];
  browserWin.sidecar.onWorkspaceChange((ws) => wsEvents.push(ws));
  browserWin.sidecar.onConversationChange((cid) => convEvents.push(cid));

  for (const listener of msgListeners) {
    listener({
      origin: 'https://evil.example',
      source: browserWin.parent,
      data: { type: 'apt-remote:set-workspace', workspace: '/evil' },
    });
    listener({
      origin: 'https://apt.example.ts.net',
      source: {},
      data: { type: 'apt-remote:set-workspace', workspace: '/wrong-source' },
    });
    listener({
      origin: 'https://apt.example.ts.net',
      source: browserWin.parent,
      data: { type: 'apt-remote:set-workspace', workspace: '/repo/b' },
    });
    listener({
      origin: 'https://apt.example.ts.net',
      source: browserWin.parent,
      data: { type: 'apt-remote:set-conversation', conversationId: 'coord-2' },
    });
    listener({
      origin: 'https://apt.example.ts.net',
      source: browserWin.parent,
      data: { type: 'theme-change', theme: { mode: 'dark', background: '#111111' } },
    });
  }
  assert.deepEqual(JSON.parse(JSON.stringify(wsEvents)), [['/repo/b']]);
  assert.deepEqual(JSON.parse(JSON.stringify(convEvents)), ['coord-2']);
  assert.ok(setCssCalls.some(([k, v]) => k === '--background' && v === '#111111'));
  assert.ok(classListOps.some(([k, v]) => k === 'dark' && v === true));

  const openRes = await browserWin.sidecar.ui.openFile({ uri: 'file:///C:/repo/foo.txt' });
  assert.equal(openRes.isError, false);
  assert.equal(openRes.path, 'C:/repo/foo.txt');
  assert.ok(postedToParent.some((p) => p.payload.type === 'apt-remote:open-file' && p.payload.path === 'C:/repo/foo.txt'));

  browserWin.sidecar.ui.toggleConversation('thr-100');
  assert.ok(postedToParent.some((p) => p.payload.type === 'apt-remote:toggle-conversation' && p.payload.conversationId === 'thr-100'));

  // B. Native iOS WKWebView Bridge mode
  const nativeCalls = [];
  const nativeEvents = [];
  const iosWin = {
    location: { origin: 'https://apt.example.ts.net', href: 'https://apt.example.ts.net/', search: '', pathname: '/' },
    __APT_NATIVE_BRIDGE__: {
      async fetch(url, init) {
        nativeCalls.push({ url, init });
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true, viaNativeBridge: true }),
        };
      },
      postMessage(msg) {
        nativeEvents.push(msg);
      },
    },
    addEventListener() {},
    fetch: async () => {
      throw new Error('Browser fetch should not run when native bridge handles request');
    },
  };
  iosWin.window = iosWin;
  vm.runInNewContext(shimCode, {
    window: iosWin,
    document: docMock,
    navigator: {},
    fetch: iosWin.fetch,
    Headers,
    Response,
    Request,
    URL,
    URLSearchParams,
    Set,
    setTimeout,
    clearTimeout,
  });
  assert.equal(iosWin.sidecar.remote.getClientMode(), 'ios');
  const iosRes = await iosWin.sidecar.fetch('/api/threads', { method: 'GET' });
  assert.equal((await iosRes.json()).viaNativeBridge, true);
  assert.equal(nativeCalls[0].init.headers['X-APT-Remote-Client'], 'ios');
  iosWin.sidecar.ui.toggleConversation('coord-ios');
  assert.ok(nativeEvents.some((e) => e.type === 'toggleConversation' && e.conversationId === 'coord-ios'));
});

test('Remote HTML/JS/CSS & APT Settings static hygiene, zero inline scripts, I18N symmetry, and theme.css redlines', () => {
  const remoteDir = join(REPO_ROOT, 'sidecars', 'threads', 'remote');
  for (const htmlFile of ['pair.html', 'shell.html']) {
    const html = readFileSync(join(remoteDir, htmlFile), 'utf8');
    const inlineScripts = [...html.matchAll(/<script\b([^>]*)>/gi)].filter((m) => !/\bsrc\s*=/i.test(m[1]));
    assert.equal(inlineScripts.length, 0, `${htmlFile} must have ZERO inline <script> tags`);
    assert.equal(/\bon[a-z]+\s*=/i.test(html), false, `${htmlFile} must have ZERO inline event attributes`);
    assert.equal(/[\u00B7\u25C6]/.test(html), false);
  }

  const pairJs = readFileSync(join(remoteDir, 'pair.js'), 'utf8');
  assert.match(pairJs, /history\.replaceState\s*\(\s*null\s*,\s*''\s*,\s*'\/_r\/pair'\s*\)/);
  assert.match(pairJs, /X-APT-Remote-Client'\s*:\s*'web'/);

  const shellJs = readFileSync(join(remoteDir, 'shell.js'), 'utf8');
  assert.match(shellJs, /visualViewport/);
  assert.match(shellJs, /event\.origin\s*!==\s*window\.location\.origin/);
  assert.match(shellJs, /is-mobile-hidden/);
  assert.equal(/\bwindow\.(alert|confirm|prompt)\b/.test(shellJs), false);

  const shellCss = readFileSync(join(remoteDir, 'shell.css'), 'utf8');
  assert.match(shellCss, /100dvh/);
  assert.match(shellCss, /is-mobile-hidden[\s\S]*display:\s*none\s*!important/);

  // APT desktop files checks: theme.css 19 infinite / 0 transition: all, zero U+00B7/U+25C6
  const themeCss = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'theme.css'), 'utf8');
  const strippedCss = themeCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const infiniteMatches = strippedCss.match(/\binfinite\b/g) || [];
  assert.equal(infiniteMatches.length, 19, 'theme.css must maintain exactly 19 non-comment infinite rules');
  assert.equal(/transition\s*:\s*all\b/i.test(strippedCss), false, 'theme.css must keep 0 transition: all');
  assert.equal(/[\u00B7\u25C6]/.test(themeCss), false);

  const appJs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  assert.equal(/[\u00B7\u25C6]/.test(appJs), false);
  assert.equal(/\bwindow\.(alert|confirm|prompt)\s*\(/.test(appJs), false);

  const indexHtml = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  assert.equal(/[\u00B7\u25C6]/.test(indexHtml), false);
  assert.ok(indexHtml.includes('id="settings-remote-access-card"'));
  assert.ok(indexHtml.includes('id="pt-modal-remote-pair-box"'));

  // 3-locale I18N symmetry check for remoteAccess*/remotePair* keys across en, zh-CN, zh-TW
  const i18nMatch = appJs.match(/const I18N\s*=\s*(\{[\s\S]*?\n\s{2}\});\s*\n\s*const LOCALE_KEY_MAP|const I18N\s*=\s*(\{[\s\S]*?\n  \});/);
  const i18nLiteralMatch = appJs.match(/const I18N\s*=\s*\{([\s\S]*?)\n  \};/);
  assert.ok(i18nLiteralMatch || i18nMatch, 'Expected const I18N dictionary in app.js');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('\n  };', i18nStart);
  assert.ok(i18nStart > 0 && i18nEnd > i18nStart);
  const i18nObj = vm.runInNewContext(`(${appJs.slice(i18nStart + 'const I18N = '.length, i18nEnd + 4)})`);
  const enKeys = Object.keys(i18nObj.en).sort();
  const zhCnKeys = Object.keys(i18nObj['zh-CN']).sort();
  const zhTwKeys = Object.keys(i18nObj['zh-TW']).sort();
  assert.deepEqual(zhCnKeys, enKeys, 'zh-CN and en I18N keys must remain 100% symmetric');
  assert.deepEqual(zhTwKeys, enKeys, 'zh-TW and en I18N keys must remain 100% symmetric');
  assert.ok(enKeys.includes('remoteAccessTitle'));
  assert.ok(enKeys.includes('remotePairModalTitle'));
});
