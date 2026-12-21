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
  assert.equal(mainMod.SERVER_API_REVISION, 47);
  assert.ok(mainMod.SERVER_CAPABILITIES.includes('remote_access_gateway'));
  assert.ok(handlers.has('GET /api/remote_access_status'));
  assert.ok(handlers.has('POST /api/remote_access_save'));
  assert.ok(handlers.has('POST /api/remote_access_pair'));
  assert.ok(handlers.has('GET /api/remote_access_devices'));
  assert.ok(handlers.has('POST /api/remote_access_revoke'));
  assert.equal(handlers.has('GET /api/remote_access_save'), false, 'save route must be POST-only');
  assert.equal(handlers.has('GET /api/remote_access_pair'), false, 'pair route must be POST-only');
  assert.equal(handlers.has('GET /api/remote_access_revoke'), false, 'revoke route must be POST-only');
  assert.equal(handlers.has('POST /api/remote_access_status'), false, 'status route must be GET-only');
  assert.equal(handlers.has('POST /api/remote_access_devices'), false, 'devices route must be GET-only');
  for (const suffix of ['status_get', 'save_get', 'pair_get', 'devices_get', 'revoke_get']) {
    assert.equal(handlers.has(`GET /api/remote_access_${suffix}`), false, `no legacy _get route ${suffix}`);
  }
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
  assert.equal(pairCtrl.apiRev, 47);
  assert.match(pairCtrl.iosQrSvg, /^<svg\b/);
  assert.match(pairCtrl.webQrSvg, /^<svg\b/);
  assert.match(pairCtrl.pairUrl, /^http:\/\/127\.0\.0\.1:\d+\/_r\/pair#p=/);
  assert.match(String(pairCtrl.shortCode), /^[0-9A-Z]{8}$/);
  const expiresDeltaMs = Date.parse(pairCtrl.expiresAt) - Date.now();
  assert.ok(expiresDeltaMs > 240_000 && expiresDeltaMs <= 305_000);
  const qrPayload = JSON.parse(pairCtrl.qrPayloadJson);
  assert.equal(qrPayload.v, 1);
  assert.equal(qrPayload.hostName, 'Test-Workstation');
  assert.equal(qrPayload.apiRev, 47);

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
    if (assetPath === '/_r' || assetPath.startsWith('/_r/')) {
      assert.equal(res.headers['x-frame-options'], 'DENY', `${assetPath} must enforce X-Frame-Options: DENY`);
      const csp = String(res.headers['content-security-policy'] || '');
      assert.match(csp, /script-src 'self'(?!\s*'unsafe-inline')/);
      assert.match(csp, /frame-ancestors 'none'/);
      if (assetPath.startsWith('/_r/pair')) {
        assert.match(csp, /frame-src 'none'/, `${assetPath} must forbid all iframes (frame-src 'none')`);
      } else {
        assert.match(csp, /frame-src 'self'/, `${assetPath} must allow same-origin iframe panel`);
      }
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

  const webSession = await httpRequest({
    port: boundPort,
    path: '/_r/api/v1/auth/session',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(webSession.status, 200);
  assert.equal(webSession.json?.ok, true);
  assert.equal(webSession.json?.authenticated, true);
  assert.equal(webSession.json?.role, 'control');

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

  const pairReadonly = await invoke('POST', '/api/remote_access_pair', {
    role: 'readonly',
    enableShortCode: true,
  });
  const roRedeem = await httpRequest({
    port: boundPort,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'web',
    },
    body: { shortCode: pairReadonly.shortCode, deviceName: 'Readonly Viewer' },
  });
  assert.equal(roRedeem.status, 200);
  const roCookie = (
    Array.isArray(roRedeem.headers['set-cookie'])
      ? roRedeem.headers['set-cookie'][0]
      : String(roRedeem.headers['set-cookie'] || '')
  ).split(';')[0];
  const roCsrf = roRedeem.json.csrfToken;
  assert.ok(roCookie && roCsrf);

  // Authenticated GET / serves APT index.html
  const authedRoot = await httpRequest({
    port: boundPort,
    path: '/',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(authedRoot.status, 200);
  assert.match(authedRoot.text, /<script src="\/preload\.js"><\/script>/);

  // 8. Remote gateway MUST reject all /api/remote_access_* routes (including wrong methods, *_get aliases, readonly) and settings_save remoteAccess with 403
  const csrfToken = webRedeem.json.csrfToken;
  for (const [m, p, b] of [
    ['GET', '/api/remote_access_status', null],
    ['POST', '/api/remote_access_status', {}],
    ['GET', '/api/remote_access_status_get', null],
    ['POST', '/api/remote_access_save', { remoteAccess: { enabled: false } }],
    ['GET', '/api/remote_access_save', null],
    ['GET', '/api/remote_access_save_get', null],
    ['POST', '/api/remote_access_pair', { role: 'control' }],
    ['GET', '/api/remote_access_pair', null],
    ['GET', '/api/remote_access_pair_get', null],
    ['GET', '/api/remote_access_devices', null],
    ['POST', '/api/remote_access_devices', {}],
    ['GET', '/api/remote_access_devices_get', null],
    ['POST', '/api/remote_access_revoke', { all: true }],
    ['GET', '/api/remote_access_revoke', null],
    ['GET', '/api/remote_access_revoke_get', null],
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

    const blockedRoRes = await httpRequest({
      port: boundPort,
      method: m,
      path: p,
      headers: {
        Cookie: roCookie,
        ...(m === 'POST' ? { 'X-APT-Remote-CSRF': roCsrf, Origin: `http://127.0.0.1:${boundPort}` } : {}),
        ...(b ? { 'Content-Type': 'application/json' } : {}),
      },
      body: b,
    });
    assert.equal(blockedRoRes.status, 403, `Remote readonly request to ${m} ${p} must be 403`);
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

  // Readonly device may self-revoke via POST /_r/api/v1/auth/revoke { self: true } (clears cookie & subsequent /auth/session is 401)
  const roSelfRevoke = await httpRequest({
    port: boundPort,
    method: 'POST',
    path: '/_r/api/v1/auth/revoke',
    headers: {
      Cookie: roCookie,
      'X-APT-Remote-CSRF': roCsrf,
      Origin: `http://127.0.0.1:${boundPort}`,
      'Content-Type': 'application/json',
    },
    body: { self: true },
  });
  assert.equal(roSelfRevoke.status, 200);
  assert.equal(roSelfRevoke.json?.selfRevoked, true);
  assert.ok(roSelfRevoke.headers['set-cookie']);
  const roSessionAfter = await httpRequest({
    port: boundPort,
    path: '/_r/api/v1/auth/session',
    headers: { Cookie: roCookie },
  });
  assert.equal(roSessionAfter.status, 401);

  // 9. Host lists devices without exposing secrets, then revokes single & all
  const devList = await invoke('GET', '/api/remote_access_devices');
  assert.equal(devList.ok, true);
  assert.equal(devList.devices.length, 3);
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

  const revAll = await invoke('POST', '/api/remote_access_revoke', { revokeAll: true });
  assert.equal(revAll.ok, true);
  assert.equal(revAll.revokedAll, true);
  assert.ok(revAll.revokedCount >= 1);

  const iosAfterRevokeAll = await httpRequest({
    port: boundPort,
    path: '/_r/api/v1/projects',
    headers: { Authorization: `Bearer ${iosToken}` },
  });
  assert.equal(iosAfterRevokeAll.status, 401);

  // 10. P1-sec: Saving an invalid config while gateway IS running must stop old port immediately & fail closed
  const invalidWhileRunning = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      publicOrigin: '',
      trustedProxy: 'none',
      allowInsecureLoopbackHttp: false,
    },
  });
  assert.equal(invalidWhileRunning.ok, false);
  assert.equal(invalidWhileRunning.statusCode, 400);
  assert.equal(invalidWhileRunning.runtime.running, false);
  assert.equal(invalidWhileRunning.config.enabled, false);
  assert.equal(await checkPortClosed(boundPort), true, 'Old listening port must stop immediately on invalid save');

  // Re-enable briefly, then test /api/settings_save reset syncs & stops running gateway cleanly
  const restartSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      trustedProxy: 'none',
      allowInsecureLoopbackHttp: true,
      allowRewrittenLocalHost: true,
      hostName: 'Test-Workstation-2',
    },
  });
  assert.equal(restartSave.ok, true);
  assert.equal(restartSave.runtime.running, true);
  const restartPort = restartSave.runtime.port;
  const restartStartedAt = restartSave.runtime.startedAt;
  assert.ok(restartPort > 0);

  // O-1: Unrelated settings_save (or unchanged normalized remoteAccess) MUST NOT restart running gateway
  const unrelatedSave = await invoke('POST', '/api/settings_save', {
    scope: 'global',
    uiLanguage: 'en',
  });
  assert.equal(unrelatedSave.ok, true);
  const statusAfterUnrelated = await invoke('GET', '/api/remote_access_status');
  assert.equal(statusAfterUnrelated.runtime.running, true);
  assert.equal(statusAfterUnrelated.runtime.port, restartPort);
  assert.equal(statusAfterUnrelated.runtime.startedAt, restartStartedAt);

  const resetViaSettings = await invoke('POST', '/api/settings_save', {
    scope: 'global',
    reset: true,
    section: 'remote_access',
  });
  assert.equal(resetViaSettings.ok, true);
  assert.equal(await checkPortClosed(restartPort), true, 'Resetting remote_access via settings_save must stop gateway');

  const statusAfterReset = await invoke('GET', '/api/remote_access_status');
  assert.equal(statusAfterReset.runtime.running, false);
  assert.equal(statusAfterReset.config.enabled, false);

  // Explicit disable via remote_access_save also keeps port closed & auth.db readable while stopped
  const disableRes = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: { enabled: false },
  });
  assert.equal(disableRes.ok, true);
  assert.equal(disableRes.config.enabled, false);
  assert.equal(disableRes.runtime.running, false);
  assert.equal(await checkPortClosed(restartPort), true, 'Gateway TCP port must close cleanly when disabled');

  const devicesWhenStopped = await invoke('GET', '/api/remote_access_devices');
  assert.equal(devicesWhenStopped.ok, true);
  assert.equal(devicesWhenStopped.devices.length, 3);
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

  // Reject protocol-relative //evil.example/x, /\evil.example/x, and cross-origin URLs without invoking fetch
  const fetchCountBeforeBadUrls = fetchCalls.length;
  for (const badUrl of ['//evil.example/x', '/\\evil.example/x', 'https://evil.example/api']) {
    await assert.rejects(() => browserWin.sidecar.fetch(badUrl, { method: 'GET' }));
  }
  assert.equal(fetchCalls.length, fetchCountBeforeBadUrls);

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

  // B. Native iOS WKWebView Bridge mode (strict dec-405 only; legacy non-dec-405 bridge/aptRemote ignored)
  const nativeCalls = [];
  const nativeEvents = [];
  const iosWin = {
    location: { origin: 'https://apt.example.ts.net', href: 'https://apt.example.ts.net/', search: '', pathname: '/' },
    __APT_NATIVE_BRIDGE__: {
      version: 1,
      platform: 'ios-wkwebview',
      async invoke(type, payload) {
        if (type === 'fetch') {
          nativeCalls.push({ url: payload.url, init: { headers: payload.headers, method: payload.method } });
          return {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ok: true, viaNativeBridge: true }),
          };
        }
        nativeEvents.push({ type, ...payload });
        return { ok: true };
      },
    },
    addEventListener() {},
    fetch: async () => {
      throw new Error('Browser fetch should not run when dec-405 native bridge handles request');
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

  // Legacy non-dec-405 objects (aptRemote / bridge.fetch / bridge.postMessage) must NOT trigger native bridge
  const legacyCalled = [];
  const legacyWin = {
    location: { origin: 'https://apt.example.ts.net', href: 'https://apt.example.ts.net/', search: '', pathname: '/' },
    history: { replaceState() {} },
    __APT_NATIVE_BRIDGE__: {
      fetch: async () => { legacyCalled.push('legacyFetch'); return { status: 200, body: '{}' }; },
      postMessage: (m) => legacyCalled.push(m),
    },
    webkit: { messageHandlers: { aptRemote: { postMessage: (m) => legacyCalled.push(m) } } },
    addEventListener() {},
    fetch: async (url) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => (url === '/_r/api/v1/auth/session' ? { ok: true, authenticated: true, role: 'control' } : { ok: true }),
      clone() { return this; },
    }),
  };
  legacyWin.window = legacyWin;
  vm.runInNewContext(shimCode, {
    window: legacyWin,
    document: docMock,
    navigator: {},
    fetch: legacyWin.fetch,
    Headers,
    Response,
    Request,
    URL,
    URLSearchParams,
    Set,
    setTimeout,
    clearTimeout,
  });
  assert.equal(legacyWin.sidecar.remote.getClientMode(), 'web');
  await legacyWin.sidecar.fetch('/api/threads', { method: 'GET' });
  legacyWin.sidecar.ui.toggleConversation('coord-legacy-ignore');
  assert.deepEqual(legacyCalled, []);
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
  assert.ok(
    pairJs.indexOf("history.replaceState(null, '', '/_r/pair')") < pairJs.indexOf('extractTokenFromHash('),
    'pair.js must scrub hash history via replaceState BEFORE decoding/parsing',
  );
  assert.match(pairJs, /X-APT-Remote-Client'\s*:\s*'web'/);
  assert.match(pairJs, /apt_remote_shell_theme/);

  const pairHtml = readFileSync(join(remoteDir, 'pair.html'), 'utf8');
  assert.ok(pairHtml.includes('id="pair-theme-btn"'));

  const shellJs = readFileSync(join(remoteDir, 'shell.js'), 'utf8');
  assert.match(shellJs, /visualViewport/);
  assert.match(shellJs, /event\.origin\s*!==\s*window\.location\.origin/);
  assert.match(shellJs, /is-mobile-hidden/);
  assert.match(shellJs, /\/_r\/api\/v1\/auth\/revoke/);
  assert.match(shellJs, /self:\s*true/);
  assert.match(shellJs, /data\.liveState/);
  assert.match(shellJs, /WAITING_FOR_USER/);
  assert.match(shellJs, /isChatPaneHidden/);
  assert.equal(/\bwindow\.(alert|confirm|prompt)\b/.test(shellJs), false);

  const shellCss = readFileSync(join(remoteDir, 'shell.css'), 'utf8');
  assert.match(shellCss, /^[\s\S]*\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(shellCss, /100dvh/);
  assert.match(shellCss, /#131416/);
  assert.match(shellCss, /:focus-visible/);
  assert.equal(/transition\s*:\s*all\b/i.test(shellCss), false);
  assert.match(shellCss, /is-mobile-hidden[\s\S]*display:\s*none\s*!important/);

  const shellHtml = readFileSync(join(remoteDir, 'shell.html'), 'utf8');
  assert.match(shellHtml, /id="mobile-tab-chat"[\s\S]*<svg\b/);
  assert.match(shellHtml, /id="mobile-tab-panel"[\s\S]*<svg\b/);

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
  assert.equal(/\belModalDesc\b/.test(appJs), false, 'app.js must never reference undefined elModalDesc');

  const indexHtml = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  assert.equal(/[\u00B7\u25C6]/.test(indexHtml), false);
  assert.ok(indexHtml.includes('id="settings-remote-access-card"'));
  assert.match(indexHtml, /id="settings-remote-access-card"\s+class="pt-card settings-remote-card"/);
  assert.match(indexHtml, /class="settings-card-hdr settings-remote-hdr"/);
  assert.match(indexHtml, /<\/div>\s*<p id="lbl-remote-access-desc"/, 'Remote description must span full width below header row');
  assert.match(indexHtml, /id="remote-access-switch-label"\s+class="pt-switch"/);
  assert.ok(indexHtml.includes('id="pt-modal-remote-pair-box"'));
  assert.match(themeCss, /\.remote-actions-row\s+\.toast:not\(:empty\)\s*\{[^}]*white-space:\s*normal/);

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

  // Runtime VM checks for pair.js malformed hash & single-listener theme toggle across setMode() switches
  const pairReplacedOrder = [];
  const makePairEl = (extra = {}) => ({
    listeners: {},
    addEventListener(t, fn) {
      (this.listeners[t] ||= []).push(fn);
    },
    trigger(t, evt = {}) {
      for (const fn of this.listeners[t] || []) fn(evt);
    },
    ...extra,
  });
  const pairEls = {
    'pair-theme-btn': makePairEl(),
    'tab-pair-token': makePairEl({ classList: { toggle() {} }, setAttribute() {} }),
    'tab-pair-code': makePairEl({ classList: { toggle() {} }, setAttribute() {} }),
    'pair-token-panel': makePairEl(),
    'pair-code-panel': makePairEl(),
    'pair-token-status': makePairEl({ classList: { add() {}, remove() {} } }),
    'pair-manual-token-row': makePairEl(),
    'pair-token-input': makePairEl({ value: '' }),
    'pair-short-code': makePairEl({ value: '', focus() {} }),
    'pair-device-name': makePairEl({ value: '' }),
    'pair-error': makePairEl(),
    'pair-submit-btn': makePairEl(),
    'pair-form': makePairEl(),
  };
  const pairStore = new Map();
  const pairWin = {
    location: { hash: '#p=&%zz', href: 'https://apt.example.ts.net/_r/pair#p=&%zz' },
    history: {
      replaceState(_s, _t, u) {
        pairReplacedOrder.push(u);
        pairWin.location.hash = '';
      },
    },
    localStorage: {
      getItem: (k) => pairStore.get(k) || null,
      setItem: (k, v) => pairStore.set(k, String(v)),
    },
    matchMedia: () => ({ matches: true }),
    addEventListener() {},
  };
  pairWin.window = pairWin;
  const pairDoc = {
    documentElement: { dataset: {}, classList: { toggle() {} } },
    getElementById: (id) => pairEls[id] || null,
  };
  vm.runInNewContext(pairJs, {
    window: pairWin,
    document: pairDoc,
    navigator: { userAgent: 'Chrome' },
    URLSearchParams,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
  });
  assert.deepEqual(pairReplacedOrder, ['/_r/pair']);
  assert.equal(pairDoc.documentElement.dataset.theme, 'light');
  // Switching pairing mode multiple times MUST NOT stack duplicate listeners on #pair-theme-btn
  pairEls['tab-pair-code'].trigger('click');
  pairEls['tab-pair-token'].trigger('click');
  pairEls['tab-pair-code'].trigger('click');
  pairEls['tab-pair-token'].trigger('click');
  assert.equal(pairEls['pair-theme-btn'].listeners.click.length, 1);
  pairEls['pair-theme-btn'].trigger('click');
  assert.equal(pairDoc.documentElement.dataset.theme, 'dark');
  assert.equal(pairStore.get('apt_remote_shell_theme'), 'dark');
  pairEls['pair-theme-btn'].trigger('click');
  assert.equal(pairDoc.documentElement.dataset.theme, 'light');
});

test('dec-405 native iOS WKWebView bridge (aptBridge), readonly getConversationMetadata fallback, and zero token-in-JS', async () => {
  const shimCode = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'remote', 'preload-shim.js'), 'utf8');

  const nativeInvokes = [];
  const postMessages = [];
  const listeners = new Map();
  const domCssProps = [];
  const domClasses = [];

  const iosBridgeWin = {
    location: {
      origin: 'https://home.example.ts.net',
      href: 'https://home.example.ts.net/',
      search: '',
      pathname: '/',
    },
    history: {
      replaceState(_s, _t, u) {
        iosBridgeWin.location.href = `https://home.example.ts.net${u}`;
      },
    },
    webkit: {
      messageHandlers: {
        aptBridge: {
          async postMessage(msg) {
            nativeInvokes.push(msg);
            if (msg.type === 'fetch') {
              const payload = { ok: true, isBase64Decoded: true };
              return {
                status: 200,
                statusText: 'OK',
                headers: { 'content-type': 'application/json' },
                body: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'),
                isBase64: true,
              };
            }
            if (msg.type === 'getConversationMetadata') {
              return { conversationId: msg.payload.conversationId, workspaceUris: ['/repo/ios'], title: 'Host Coord', readonlyFallback: true };
            }
            if (msg.type === 'copyText') {
              return { ok: true };
            }
            return { ok: true };
          },
        },
      },
    },
    postMessage(data, origin) {
      postMessages.push({ data, origin });
      for (const listener of winMsgListeners) {
        listener({ origin, source: iosBridgeWin, data });
      }
    },
    addEventListener(type, fn) {
      if (type === 'message') winMsgListeners.push(fn);
    },
    fetch: async () => {
      throw new Error('Browser fetch must NOT execute when dec-405 iOS native bridge is active');
    },
  };
  const winMsgListeners = [];
  iosBridgeWin.window = iosBridgeWin;

  const nativeBridgeObj = Object.freeze({
    version: 1,
    platform: 'ios-wkwebview',
    hostId: 'host-uuid-1',
    hostName: 'Home-PC',
    role: 'readonly',
    initialWorkspace: '/repo/init',
    initialConversationId: 'coord-init',
    theme: { scheme: 'dark', background: '#16161A', foreground: '#ECEEF4' },
    invoke(type, payload) {
      return iosBridgeWin.webkit.messageHandlers.aptBridge.postMessage({
        v: 1,
        type: String(type || ''),
        payload: payload && typeof payload === 'object' ? payload : {},
      });
    },
    on(eventName, fn) {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
    _dispatchFromNative(eventName, detail) {
      const set = listeners.get(eventName);
      if (!set) return;
      for (const fn of [...set]) fn(detail);
    },
  });
  Object.defineProperty(iosBridgeWin, '__APT_NATIVE_BRIDGE__', {
    value: nativeBridgeObj,
    writable: false,
    configurable: false,
  });

  const docEvents = [];
  const docMock = {
    documentElement: {
      dataset: {},
      style: { setProperty: (k, v) => domCssProps.push([k, v]) },
      classList: { toggle: (k, v) => domClasses.push([k, v]) },
    },
    body: { appendChild() {} },
    getElementById() { return null; },
    createElement() { return { style: {}, setAttribute() {}, select() {}, remove() {} }; },
    addEventListener() {},
    dispatchEvent(evt) { docEvents.push(evt.type); },
  };

  vm.runInNewContext(shimCode, {
    window: iosBridgeWin,
    document: docMock,
    navigator: {},
    fetch: iosBridgeWin.fetch,
    Headers,
    Response,
    Request,
    URL,
    URLSearchParams,
    Set,
    Event: class MockEvent { constructor(type) { this.type = type; } },
    CustomEvent: class MockCustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
  });

  assert.deepEqual([...iosBridgeWin.sidecar.getWorkspaceUris()], ['/repo/init']);
  assert.equal(iosBridgeWin.sidecar.conversationId, 'coord-init');
  assert.ok(domCssProps.some(([k, v]) => k === '--background' && v === '#16161A'));

  // 1. invoke('fetch') decodes base64 JSON cleanly and zero aptr_ tokens exist on window/sidecar
  const fRes = await iosBridgeWin.sidecar.fetch('/api/state', { method: 'GET' });
  assert.equal(fRes.status, 200);
  assert.equal((await fRes.json()).isBase64Decoded, true);
  assert.equal(JSON.stringify(iosBridgeWin.sidecar.remote.getSessionMeta()).includes('aptr_'), false);

  // 2. invoke('getConversationMetadata'), invoke('openAuxFile') + copyText + haptic, invoke('toggleConversation'), invoke('boardReady')
  const meta = await iosBridgeWin.sidecar.agent.getConversationMetadata('coord-init');
  assert.equal(meta.readonlyFallback, true);
  assert.equal(meta.title, 'Host Coord');
  await iosBridgeWin.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: 'file:///repo/init/a.md' });
  iosBridgeWin.sidecar.ui.toggleConversation('coord-init');
  iosBridgeWin.sidecar.ui.boardReady({ apiRevision: 47, activeTab: 'board' });
  iosBridgeWin.sidecar.ui.haptic('success');

  const invokedTypes = nativeInvokes.map((m) => m.type);
  for (const reqType of ['fetch', 'getConversationMetadata', 'openAuxFile', 'copyText', 'toggleConversation', 'boardReady', 'haptic']) {
    assert.ok(invokedTypes.includes(reqType), `Expected dec-405 bridge.invoke("${reqType}")`);
  }

  // 3. _dispatchFromNative for workspaceChange, conversationChange, themeChange (wakes theme-change postMessage), visibilityChange
  const wsObserved = [];
  const convObserved = [];
  const themeObserved = [];
  const visObserved = [];
  iosBridgeWin.sidecar.onWorkspaceChange((uris) => wsObserved.push([...uris]));
  iosBridgeWin.sidecar.onConversationChange((cid) => convObserved.push(cid));
  iosBridgeWin.sidecar.onThemeChange((th) => themeObserved.push(th));
  iosBridgeWin.sidecar.onVisibilityChange((v) => visObserved.push(v));

  iosBridgeWin.__APT_NATIVE_BRIDGE__._dispatchFromNative('workspaceChange', {
    uris: ['/repo/next'],
    scopeKey: 'next-key',
    coordinatorId: 'coord-next',
  });
  iosBridgeWin.__APT_NATIVE_BRIDGE__._dispatchFromNative('conversationChange', { conversationId: 'coord-final' });
  iosBridgeWin.__APT_NATIVE_BRIDGE__._dispatchFromNative('themeChange', {
    scheme: 'light',
    background: '#FFFFFF',
    foreground: '#111827',
  });
  iosBridgeWin.__APT_NATIVE_BRIDGE__._dispatchFromNative('visibilityChange', { visible: false });

  assert.deepEqual(wsObserved, [['/repo/next']]);
  assert.deepEqual(convObserved, ['coord-next', 'coord-final']);
  assert.equal(themeObserved.length, 1, 'themeChange self-postMessage nonce must deduplicate async echo');
  assert.ok(domCssProps.some(([k, v]) => k === '--background' && v === '#FFFFFF'));
  assert.ok(
    postMessages.some(
      (p) =>
        p.origin === 'https://home.example.ts.net' &&
        p.data?.type === 'theme-change' &&
        typeof p.data.__aptRemoteThemeNonce === 'string',
    ),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(visObserved)), [{ visible: false }]);
  assert.ok(docEvents.includes('apt-remote:visibility-change'));

  // 4. Browser-mode readonly role avoids POST /_sidecar/get-conversation-metadata and falls back to /_r/api/v1/projects
  const roBrowserCalls = [];
  const roWin = {
    location: { origin: 'https://apt.example.ts.net', href: 'https://apt.example.ts.net/', search: '', pathname: '/' },
    history: { replaceState() {} },
    addEventListener() {},
    fetch: async (url) => {
      roBrowserCalls.push(url);
      if (url === '/_r/api/v1/auth/session') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, authenticated: true, role: 'readonly', csrfToken: 'c-ro', hostName: 'H' }),
          clone() { return this; },
        };
      }
      if (url === '/_r/api/v1/projects') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            ok: true,
            projects: [{ coordinatorId: 'coord-ro-1', workspacePath: '/repo/ro', projectName: 'Readonly Project' }],
          }),
          clone() { return this; },
        };
      }
      throw new Error(`Unexpected call in readonly fallback: ${url}`);
    },
  };
  roWin.window = roWin;
  vm.runInNewContext(shimCode, {
    window: roWin,
    document: docMock,
    navigator: {},
    fetch: roWin.fetch,
    Headers,
    Response,
    Request,
    URL,
    URLSearchParams,
    Set,
    setTimeout,
    clearTimeout,
  });
  const roMeta = await roWin.sidecar.agent.getConversationMetadata('coord-ro-1');
  assert.equal(roMeta.readonlyFallback, true);
  assert.equal(roMeta.title, 'Readonly Project');
  assert.deepEqual(JSON.parse(JSON.stringify(roMeta.workspaceUris)), ['/repo/ro']);
  assert.equal(roBrowserCalls.includes('/_sidecar/get-conversation-metadata'), false);
});

test('Remote API v1 tasks/dossier, tasks/action, and tasks/dossier/action enforce readonly guards, LS offline matrix, 409 sha256 conflicts, and cross-project rejection', async (t) => {
  const { tempRoot, stateDir } = setupPhase1BEnv(t);
  const { openStoreDb, upsertCoordinator, upsertThreadInDb } = await import('../lib/db.mjs');
  const { createRemoteGateway } = await import('../lib/remote/gateway.mjs');
  const { normalizeKey, executeTaskDossierAction: realExecuteTaskDossierAction } = await import('../lib/store.mjs');

  const db = openStoreDb(stateDir);
  const repoA = join(tempRoot, 'repo-task-a');
  const repoB = join(tempRoot, 'repo-task-b');
  for (const dir of [repoA, repoB]) {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  }
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const coordA = 'coord-v1-task-a';
  const coordB = 'coord-v1-task-b';
  const nowIso = new Date().toISOString();
  upsertCoordinator(db, keyA, {
    key: keyA,
    conversationId: coordA,
    projectId: 'proj-a',
    projectName: 'Repo A',
    workspacePath: repoA,
    repoRoot: repoA,
    defaultBranch: 'main',
    title: '[Coordinator] Repo A',
    boundAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  upsertCoordinator(db, keyB, {
    key: keyB,
    conversationId: coordB,
    projectId: 'proj-b',
    projectName: 'Repo B',
    workspacePath: repoB,
    repoRoot: repoB,
    defaultBranch: 'main',
    title: '[Coordinator] Repo B',
    boundAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const insertForeign = upsertThreadInDb(db, {
    threadId: 'thr-foreign-uuid-1',
    localId: 'thr-001',
    workspaceKey: keyB,
    projectId: 'proj-b',
    coordinatorId: coordB,
    title: 'Foreign Thread',
    runState: 'RUN_STATE_IDLE',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  assert.equal(insertForeign.ok, true);

  let lsOnline = false;
  const coordinatorActionCalls = [];
  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => lsOnline,
      sendUserCascadeMessage: async () => ({ ok: true }),
      probeCoordinatorLiveState: async (cid) => ({
        conversationId: cid,
        runState: 'RUN_STATE_IDLE',
        isRunning: false,
      }),
      executeTaskDossierAction: async (opts) => {
        if (opts.action === 'advance_todos' || opts.action === 'refresh_by_coordinator') {
          coordinatorActionCalls.push(opts);
          return {
            ok: true,
            action: opts.action,
            scopeKey: opts.workspaceKey,
            coordinatorId: opts.coordinatorId,
            sentCount: Array.isArray(opts.todoIndices) ? opts.todoIndices.length : 1,
          };
        }
        return realExecuteTaskDossierAction(opts);
      },
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pairCtrl = gateway.authStore.createPairingSession({
    hostName: 'Task-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'control',
  });
  const ctrlAuth = gateway.authStore.redeemPairing({ pairToken: pairCtrl.pairToken, deviceName: 'iOS Control' });
  const ctrlHeaders = {
    Authorization: `Bearer ${ctrlAuth.token}`,
    'X-APT-Remote-Client': 'ios',
  };

  const pairRo = gateway.authStore.createPairingSession({
    hostName: 'Task-Host',
    origin: addr.origin,
    apiRev: 45,
    role: 'readonly',
  });
  const roAuth = gateway.authStore.redeemPairing({ pairToken: pairRo.pairToken, deviceName: 'iOS Readonly' });
  const roHeaders = {
    Authorization: `Bearer ${roAuth.token}`,
    'X-APT-Remote-Client': 'ios',
  };

  // Readonly can load /preload.js
  const roPreload = await httpRequest({ port: addr.port, path: '/preload.js', headers: roHeaders });
  assert.equal(roPreload.status, 200);

  // 1. Offline POST /_r/api/v1/tasks/action create & update & reopen & complete work with lsOnline === false
  const createRes = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'create',
      workspaceKey: keyA,
      coordinatorId: coordA,
      title: 'Offline Task 1',
      issueRef: '#95',
      labels: ['v3.x'],
      summary: 'Test task summary',
    },
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.json.ok, true);
  assert.equal(createRes.json.task.localId, 'tsk-001');
  assert.equal(createRes.json.task.scopeKey, keyA);

  // Readonly cannot mutate tasks or dossiers
  const roTaskAction = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/action',
    headers: { ...roHeaders, 'Content-Type': 'application/json' },
    body: { action: 'complete', workspaceKey: keyA, coordinatorId: coordA, taskId: 'tsk-001' },
  });
  assert.equal(roTaskAction.status, 403);
  assert.equal(roTaskAction.json.errorCode, 'forbidden_readonly');

  const roDossierAction = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/dossier/action',
    headers: { ...roHeaders, 'Content-Type': 'application/json' },
    body: { action: 'add_todo', workspaceKey: keyA, coordinatorId: coordA, taskId: 'tsk-001', text: 'Hack' },
  });
  assert.equal(roDossierAction.status, 403);
  assert.equal(roDossierAction.json.errorCode, 'forbidden_readonly');

  // Cross-project threadId & worktreePath blocked 403
  const crossThread = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'link_thread',
      workspaceKey: keyA,
      coordinatorId: coordA,
      taskId: 'tsk-001',
      threadId: 'thr-foreign-uuid-1',
    },
  });
  assert.equal(crossThread.status, 403);
  assert.equal(crossThread.json.code, 'forbidden_cross_project');

  const worktreeForbidden = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'update',
      workspaceKey: keyA,
      coordinatorId: coordA,
      worktreePath: join(tempRoot, 'wt-fake'),
      taskId: 'tsk-001',
      title: 'Bad',
    },
  });
  assert.equal(worktreeForbidden.status, 403);

  // 2. GET /_r/api/v1/tasks/dossier works for readonly & control offline, and NEVER creates missing dossier
  const roDossier = await httpRequest({
    port: addr.port,
    path: `/_r/api/v1/tasks/dossier?workspaceKey=${encodeURIComponent(keyA)}&coordinatorId=${encodeURIComponent(coordA)}&taskId=tsk-001&createIfMissing=1`,
    headers: roHeaders,
  });
  assert.equal(roDossier.status, 200);
  assert.equal(roDossier.json.ok, true);
  assert.equal(roDossier.json.lsOnline, false);
  assert.equal(roDossier.json.task.localId, 'tsk-001');
  assert.equal(roDossier.json.dossier.exists, false, 'createIfMissing must stay forced false');

  // 3. Offline FS/DB dossier actions (init -> upsert_brief -> add_todo -> toggle_todo -> attach_doc -> conflict 409)
  const initDossierRes = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/dossier/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: { action: 'init', workspaceKey: keyA, coordinatorId: coordA, taskId: 'tsk-001' },
  });
  assert.equal(initDossierRes.status, 200);
  assert.equal(initDossierRes.json.dossier.exists, true);

  const briefRes = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/dossier/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'upsert_brief',
      workspaceKey: keyA,
      coordinatorId: coordA,
      taskId: 'tsk-001',
      content: 'Updated background notes offline',
    },
  });
  assert.equal(briefRes.status, 200);

  const addTodoRes = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/dossier/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'add_todo',
      workspaceKey: keyA,
      coordinatorId: coordA,
      taskId: 'tsk-001',
      text: 'Verify offline todo creation',
    },
  });
  assert.equal(addTodoRes.status, 200);
  assert.ok(addTodoRes.json.dossier.todos.some((td) => td.text === 'Verify offline todo creation'));
  const curSha = addTodoRes.json.dossier.contentSha256;

  // Stale expectedBaseSha256 must return 409 dossier_conflict with currentSha256
  const conflictRes = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/dossier/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'add_todo',
      workspaceKey: keyA,
      coordinatorId: coordA,
      taskId: 'tsk-001',
      expectedBaseSha256: '0'.repeat(64),
      text: 'Conflict todo',
    },
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.json.code, 'dossier_conflict');
  assert.equal(conflictRes.json.currentSha256, curSha);

  const attachDocRes = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/dossier/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'attach_doc',
      workspaceKey: keyA,
      coordinatorId: coordA,
      taskId: 'tsk-001',
      target: 'README.md',
      docKind: 'doc',
      title: 'Repo Readme',
    },
  });
  assert.equal(attachDocRes.status, 200);
  assert.ok(attachDocRes.json.dossier.docs.some((d) => d.target === 'README.md' && d.title === 'Repo Readme'));

  // 4. LS-dependent dossier actions return 503 LS_OFFLINE when offline, and succeed when online
  for (const actPayload of [
    { action: 'advance_todos', todoIndices: [0], note: '/plan' },
    { action: 'refresh_by_coordinator' },
  ]) {
    const offlineGuard = await httpRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/tasks/dossier/action',
      headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
      body: { workspaceKey: keyA, coordinatorId: coordA, taskId: 'tsk-001', ...actPayload },
    });
    assert.equal(offlineGuard.status, 503, `${actPayload.action} must return 503 when LS offline`);
    assert.equal(offlineGuard.json.code, 'LS_OFFLINE');
  }

  // archiveThreads: true on offline LS returns 503 LS_OFFLINE; archive without archiveThreads succeeds
  const archiveThreadsOffline = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'archive',
      workspaceKey: keyA,
      coordinatorId: coordA,
      taskId: 'tsk-001',
      archiveThreads: true,
    },
  });
  assert.equal(archiveThreadsOffline.status, 503);
  assert.equal(archiveThreadsOffline.json.code, 'LS_OFFLINE');
  assert.equal(coordinatorActionCalls.length, 0);

  lsOnline = true;
  const advOnline = await httpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/tasks/dossier/action',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: {
      action: 'advance_todos',
      workspaceKey: keyA,
      coordinatorId: coordA,
      taskId: 'tsk-001',
      todoIndices: [0],
      note: '/plan',
    },
  });
  assert.equal(advOnline.status, 200);
  assert.equal(advOnline.json.ok, true);
  assert.equal(coordinatorActionCalls.length, 1);
  assert.equal(coordinatorActionCalls[0].action, 'advance_todos');
  assert.deepEqual(coordinatorActionCalls[0].todoIndices, [0]);
  assert.equal(coordinatorActionCalls[0].note, '/plan');
});


test('app.js remote modal fixes (P0-1 elModalWtInfo, P2-11 strict QR SVG sanitizer, P2-14 credential DOM cleanup, P1-ui-5 deduplicated save error)', async () => {
  const appJsLf = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8').replace(/\r\n/g, '\n');

  const extractFn = (name) => {
    let start = appJsLf.indexOf(`async function ${name}(`);
    if (start === -1) start = appJsLf.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `Expected ${name} in app.js`);
    const bodyStart = appJsLf.indexOf('{', appJsLf.indexOf(')', start));
    let depth = 0;
    for (let i = bodyStart; i < appJsLf.length; i++) {
      const ch = appJsLf[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return appJsLf.slice(start, i + 1);
      }
    }
    throw new Error(`Unclosed ${name}`);
  };

  const i18nStart = appJsLf.indexOf('const I18N = {');
  const i18nEnd = appJsLf.indexOf('\n  };\n', i18nStart);
  const i18nSource = appJsLf.slice(i18nStart, i18nEnd + 5);

  const makeMockNode = (tagName = 'div', attrsInit = {}) => {
    const classes = new Set();
    const attrs = { ...attrsInit };
    const children = [];
    let _text = '';
    const node = {
      tagName: tagName.toUpperCase(),
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      children,
      attributes: [],
      style: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      get textContent() {
        return _text;
      },
      set textContent(v) {
        _text = String(v ?? '');
        if (_text === '') children.length = 0;
      },
      set innerHTML(v) {
        _text = String(v ?? '');
        if (_text === '') children.length = 0;
      },
      get innerHTML() {
        return _text;
      },
      setAttribute: (k, v) => {
        attrs[k] = String(v);
      },
      getAttribute: (k) => attrs[k],
      removeAttribute: (k) => {
        delete attrs[k];
      },
      appendChild: (c) => {
        children.push(c);
        return c;
      },
      closest: () => null,
      _attrs: attrs,
    };
    return node;
  };

  // Minimal XML element parser for testing renderSafeQrSvgMarkup DOM sanitization logic
  function parseMiniXml(xmlText) {
    const stack = [];
    let root = null;
    const tagRe = /<(\/?)([A-Za-z0-9:_-]+)([^>]*?)(\/?)>/g;
    let m;
    while ((m = tagRe.exec(xmlText))) {
      const isClose = m[1] === '/';
      const tagName = m[2];
      const rawAttrs = m[3] || '';
      const selfClose = m[4] === '/';
      if (isClose) {
        stack.pop();
        continue;
      }
      const el = makeMockNode(tagName);
      const attrRe = /([A-Za-z0-9:_-]+)\s*=\s*"([^"]*)"/g;
      let am;
      while ((am = attrRe.exec(rawAttrs))) {
        el.attributes.push({ name: am[1], value: am[2] });
      }
      if (!root) root = el;
      if (stack.length > 0) {
        stack[stack.length - 1].children.push(el);
      }
      if (!selfClose) {
        stack.push(el);
      }
    }
    return { documentElement: root };
  }

  const elsById = new Map([
    ['pt-modal-backdrop', makeMockNode('div')],
    ['pt-modal-title', makeMockNode('span')],
    ['pt-modal-close', makeMockNode('button')],
    ['pt-modal-thread', makeMockNode('div')],
    ['pt-modal-wt-info', makeMockNode('div')],
    ['pt-modal-warn', makeMockNode('div')],
    ['pt-modal-remove-row', makeMockNode('label')],
    ['pt-modal-branch-row', makeMockNode('label')],
    ['pt-modal-force-row', makeMockNode('label')],
    ['pt-modal-confirm', makeMockNode('button')],
    ['pt-modal-cancel', makeMockNode('button')],
    ['pt-modal-err', makeMockNode('div')],
    ['pt-modal-remote-pair-box', makeMockNode('div')],
    ['btn-pt-modal-pair-tab-ios', makeMockNode('button')],
    ['btn-pt-modal-pair-tab-web', makeMockNode('button')],
    ['pt-modal-remote-pair-svg', makeMockNode('div')],
    ['pt-modal-remote-pair-meta', makeMockNode('div')],
    ['pt-modal-remote-pair-shortcode-row', makeMockNode('div')],
    ['pt-modal-remote-pair-shortcode', makeMockNode('code')],
    ['pt-modal-remote-pair-url', makeMockNode('code')],
    ['pt-modal-remote-pair-countdown', makeMockNode('span')],
    ['pt-modal-remote-pair-bar', makeMockNode('div')],
    ['btn-pt-modal-remote-copy-code', makeMockNode('button')],
    ['btn-pt-modal-remote-copy-url', makeMockNode('button')],
    ['remote-access-err', makeMockNode('div')],
    ['remote-access-status-msg', makeMockNode('span')],
    ['remote-access-card', makeMockNode('div')],
  ]);

  const toastCalls = [];
  let saveErrorMode = true;
  const mockDoc = {
    getElementById: (id) => elsById.get(id) || null,
    createElementNS: (_ns, tag) => makeMockNode(tag),
    createElement: (tag) => makeMockNode(tag),
  };

  const remoteApiCalls = [];
  let revokeMockFail = false;
  const sandbox = {
    document: mockDoc,
    DOMParser: class MockDOMParser {
      parseFromString(str) {
        return parseMiniXml(str);
      }
    },
    window: {
      sidecar: {
        fetch: async (path, init) => {
          remoteApiCalls.push({ path, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
          if (path === '/api/remote_access_save' && saveErrorMode) {
            return {
              ok: false,
              status: 400,
              json: async () => ({ ok: false, error: 'Simulated full wrapped error text' }),
            };
          }
          if (path === '/api/remote_access_revoke') {
            if (revokeMockFail) {
              return { ok: false, status: 500, json: async () => ({ ok: false, error: 'Revoke boom' }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true, revokedAll: true, revokedCount: 2, devices: [] }) };
          }
          if (path === '/api/remote_access_status') {
            return { ok: true, status: 200, json: async () => ({ ok: true, config: { enabled: true }, runtime: { running: true } }) };
          }
          if (path === '/api/remote_access_devices') {
            return { ok: true, status: 200, json: async () => ({ ok: true, devices: [] }) };
          }
          if (path === '/api/remote_access_pair') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                role: 'control',
                origin: 'https://apt.example.ts.net',
                pairUrl: 'https://apt.example.ts.net/_r/pair#p=tok',
                shortCode: 'ABCD1234',
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
                iosQrSvg: '<svg viewBox="0 0 29 29"><rect width="100%" height="100%" fill="#fff"/></svg>',
                webQrSvg: '<svg viewBox="0 0 29 29"><rect width="100%" height="100%" fill="#fff"/></svg>',
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, config: { enabled: false }, runtime: {} }) };
        },
      },
    },
    AbortController,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };

  const code = `
    ${i18nSource}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalRemotePairBox = document.getElementById('pt-modal-remote-pair-box');
    const elBtnModalPairTabIos = document.getElementById('btn-pt-modal-pair-tab-ios');
    const elBtnModalPairTabWeb = document.getElementById('btn-pt-modal-pair-tab-web');
    const elModalRemotePairSvg = document.getElementById('pt-modal-remote-pair-svg');
    const elModalRemotePairMeta = document.getElementById('pt-modal-remote-pair-meta');
    const elModalRemotePairShortCodeRow = document.getElementById('pt-modal-remote-pair-shortcode-row');
    const elModalRemotePairShortCode = document.getElementById('pt-modal-remote-pair-shortcode');
    const elModalRemotePairUrl = document.getElementById('pt-modal-remote-pair-url');
    const elModalRemotePairCountdown = document.getElementById('pt-modal-remote-pair-countdown');
    const elModalRemotePairBar = document.getElementById('pt-modal-remote-pair-bar');
    const elBtnModalRemoteCopyCode = document.getElementById('btn-pt-modal-remote-copy-code');
    const elBtnModalRemoteCopyUrl = document.getElementById('btn-pt-modal-remote-copy-url');
    const elRemoteAccessErr = document.getElementById('remote-access-err');
    const elRemoteAccessStatusMsg = document.getElementById('remote-access-status-msg');
    const elRemoteAccessCard = document.getElementById('settings-remote-access-card');
    let elRemoteAccessEnabled = null;
    let elRemoteAccessPublicOrigin = null;
    let elRemoteAccessTrustedProxy = null;
    let elRemoteAccessPort = null;
    let elRemoteAccessHostName = null;
    let elRemoteAccessBindHost = null;
    let elRemoteAccessAllowLoopbackHttp = null;
    let elRemoteAccessAllowRewrittenHost = null;
    let elRemoteAccessAllowUntrustedProxy = null;
    let elRemoteAccessPairRole = null;
    let elRemoteAccessPairShortCode = null;
    let elBtnRemoteAccessSave = null;
    let elBtnRemoteAccessPair = null;
    let activeModalCtx = null;
    let remotePairCountdownTimer = null;
    let activeRemotePairTab = 'ios';
    let remoteAccessSaving = false;
    let remoteAccessPairingLoading = false;
    let remoteAccessDirtyByUser = false;
    let remoteAccessStatusData = { config: { enabled: false }, runtime: { running: true } };
    const supportsRemoteAccessGateway = () => true;
    const renderRemoteAccessCard = () => {};
    const syncRemoteAccessCardLocale = () => {};
    const flashRemoteAccessCardStatus = (msg, tone) => { toastCalls.push({ msg, tone }); };
    ${extractFn('clearRemotePairCountdownTimer')}
    ${extractFn('formatRemotePairCountdown')}
    ${extractFn('renderSafeQrSvgMarkup')}
    ${extractFn('requestRemoteAccessApi')}
    ${extractFn('setRemoteAccessCardError')}
    ${extractFn('collectRemoteAccessFormPayload')}
    ${extractFn('saveRemoteAccessSettings')}
    ${extractFn('renderRemotePairModalContent')}
    ${extractFn('updateRemotePairModalCountdown')}
    ${extractFn('syncModalConfirmButton')}
    ${extractFn('syncRemoteAccessModalLocale')}
    ${extractFn('resetSharedRemoteAccessModalNodes')}
    ${extractFn('openRemoteAccessPairModal')}
    ${extractFn('openRevokeAllRemoteDevicesModal')}
    ${extractFn('resetExtraModalBoxes')}
    ${extractFn('clearRemotePairModalDom')}
    ${extractFn('closePtModal')}
    globalThis.__api = {
      setCtx: (c) => { activeModalCtx = c; },
      getCtx: () => activeModalCtx,
      renderSafeQrSvgMarkup,
      syncRemoteAccessModalLocale,
      openRemoteAccessPairModal,
      openRevokeAllRemoteDevicesModal,
      resetExtraModalBoxes,
      closePtModal,
      saveRemoteAccessSettings,
    };
  `;

  sandbox.toastCalls = toastCalls;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);

  // 1. P2-11: Strict QR SVG whitelist sanitizer
  const svgContainer = elsById.get('pt-modal-remote-pair-svg');
  sandbox.__api.renderSafeQrSvgMarkup(
    svgContainer,
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" onload="alert(1)" href="javascript:alert(2)"><rect width="100%" height="100%" fill="#fff" onclick="evil()"/><path d="M4 4h1v1h-1z" fill="#000" xlink:href="#bad"/></svg>',
  );
  assert.equal(svgContainer.children.length, 1);
  const renderedSvg = svgContainer.children[0];
  assert.equal(renderedSvg.tagName, 'SVG');
  assert.equal(renderedSvg._attrs.onload, undefined);
  assert.equal(renderedSvg._attrs.href, undefined);
  assert.equal(renderedSvg.children[0]._attrs.onclick, undefined);
  assert.equal(renderedSvg.children[1]._attrs['xlink:href'], undefined);

  for (const evilTag of [
    '<svg viewBox="0 0 10 10"><foreignObject><div>xss</div></foreignObject></svg>',
    '<svg viewBox="0 0 10 10"><animate attributeName="x" from="0" to="1"/></svg>',
    '<svg viewBox="0 0 10 10"><set attributeName="fill" to="red"/></svg>',
    '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>',
  ]) {
    sandbox.__api.renderSafeQrSvgMarkup(svgContainer, evilTag);
    assert.equal(svgContainer.children.length, 0, `SVG sanitizer must reject ${evilTag}`);
  }

  // 2. P0-1: syncRemoteAccessModalLocale works for remote_pair and remote_revoke_all with zero ReferenceError
  elsById.get('pt-modal-wt-info').hidden = true;
  sandbox.__api.setCtx({
    mode: 'remote_pair',
    openedAtMs: Date.now(),
    busy: false,
    pairing: {
      role: 'control',
      origin: 'https://apt.example.ts.net',
      shortCode: 'A7K9M2QX',
      pairUrl: 'https://apt.example.ts.net/_r/pair#p=secret-token-xyz',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      iosQrSvg: '<svg viewBox="0 0 29 29"><rect width="100%" height="100%" fill="#fff"/><path d="M4 4h1v1h-1z" fill="#000"/></svg>',
      webQrSvg: '<svg viewBox="0 0 29 29"><rect width="100%" height="100%" fill="#fff"/></svg>',
    },
  });
  assert.doesNotThrow(() => sandbox.__api.syncRemoteAccessModalLocale());
  assert.equal(elsById.get('pt-modal-wt-info').hidden, false);
  assert.ok(elsById.get('pt-modal-wt-info').textContent.length > 0);
  assert.equal(elsById.get('pt-modal-remote-pair-url').textContent, 'https://apt.example.ts.net/_r/pair#p=secret-token-xyz');
  assert.equal(elsById.get('pt-modal-remote-pair-shortcode').textContent, 'A7K9M2QX');

  // 3. P2-14: closePtModal wipes secret URL, short code, and QR SVG DOM completely
  sandbox.__api.closePtModal(true);
  assert.equal(elsById.get('pt-modal-remote-pair-box').hidden, true);
  assert.equal(elsById.get('pt-modal-remote-pair-url').textContent, '');
  assert.equal(elsById.get('pt-modal-remote-pair-shortcode').textContent, '');
  assert.equal(elsById.get('pt-modal-remote-pair-svg').textContent, '');
  assert.equal(elsById.get('pt-modal-remote-pair-svg').children.length, 0);

  // Re-populate & test remote_revoke_all + resetExtraModalBoxes + P1-NEW-2 L().fCancel + P0-NEW-1 confirm handler
  sandbox.__api.setCtx({ mode: 'remote_revoke_all', busy: false });
  assert.doesNotThrow(() => sandbox.__api.syncRemoteAccessModalLocale());
  assert.equal(elsById.get('pt-modal-wt-info').hidden, false);
  assert.equal(elsById.get('pt-modal-cancel').textContent, '取消');
  assert.equal(/\bL\s*\(\s*\)\s*\.cancel\b/.test(appJsLf), false, 'app.js must use L().fCancel instead of undefined L().cancel');

  // Static + runtime verification of try/catch around remote_revoke_all confirm handler in app.js
  const tryIdx = appJsLf.indexOf("if (ctx.mode === 'remote_revoke_all') {\n        const res = await requestRemoteAccessApi('/api/remote_access_revoke'");
  assert.ok(tryIdx > 0, 'P0-NEW-1: try block for remote_revoke_all must call /api/remote_access_revoke');
  const catchIdx = appJsLf.indexOf('} catch (err) {', tryIdx);
  const trySegment = appJsLf.slice(tryIdx, catchIdx);
  assert.equal(/\berr\b/.test(trySegment.slice(0, 650)), false, 'try branch of remote_revoke_all must not reference catch variable err');
  const afterCatchIdx = appJsLf.indexOf("if (ctx.mode === 'remote_revoke_all')", catchIdx);
  assert.ok(afterCatchIdx > catchIdx, 'catch block for remote_revoke_all must also exist after try');

  // Extract confirm try/catch section for remote_revoke_all and execute both success & failure paths
  const tryRevokeBranch = appJsLf.slice(tryIdx, appJsLf.indexOf("if (ctx.mode === 'dossier_todo_delete')", tryIdx));
  const catchRevokeBranch = appJsLf.slice(afterCatchIdx, appJsLf.indexOf("if (ctx.mode === 'dossier_todo_delete')", afterCatchIdx));
  const confirmRunner = vm.runInNewContext(
    `(async function runRevokeConfirm(apiCtx, errCtx, fnDeps) {
      const ctx = apiCtx;
      const modalStillActive = true;
      const { requestRemoteAccessApi, L, renderRemoteAccessDevicesList, closePtModal, loadRemoteAccessSettingsData, flashRemoteAccessCardStatus, flashToast, setRemoteAccessCardError, elModalErr, elModalClose, syncModalConfirmButton, setRemoteAccessDevicesData, getActiveModalCtx } = fnDeps;
      const activeModalCtx = getActiveModalCtx();
      try {
        ${tryRevokeBranch}
      } catch (err) {
        ${catchRevokeBranch}
      }
    })`,
    sandbox,
  );
  let mockRemoteDevices = [{ id: 'dev-1' }];
  const appToasts = [];
  sandbox.__api.setCtx({ mode: 'remote_revoke_all', busy: false });
  elsById.get('pt-modal-backdrop').hidden = false;
  revokeMockFail = false;
  await confirmRunner(
    sandbox.__api.getCtx(),
    null,
    {
      requestRemoteAccessApi: (p, o) => sandbox.window.sidecar.fetch(p, { method: o.method, body: JSON.stringify(o.body) }).then(async (r) => ({ ok: r.ok, status: r.status, json: await r.json() })),
      L: () => ({ remoteAccessRevokeErr: 'err', remoteAccessRevokeAllDoneToast: (c) => `ok-${c}` }),
      renderRemoteAccessDevicesList: () => {},
      closePtModal: sandbox.__api.closePtModal,
      loadRemoteAccessSettingsData: async () => {},
      flashRemoteAccessCardStatus: (m, tone) => toastCalls.push({ msg: m, tone }),
      flashToast: (m, tone) => appToasts.push({ m, tone }),
      setRemoteAccessCardError: () => {},
      elModalErr: elsById.get('pt-modal-err'),
      elModalClose: elsById.get('pt-modal-close'),
      syncModalConfirmButton: () => {},
      setRemoteAccessDevicesData: (d) => { mockRemoteDevices = d; },
      getActiveModalCtx: sandbox.__api.getCtx,
    },
  );
  const revokeAllReq = remoteApiCalls.find((c) => c.path === '/api/remote_access_revoke');
  assert.ok(revokeAllReq);
  assert.equal(revokeAllReq.body.revokeAll, true);
  assert.equal(revokeAllReq.body.all, true);
  assert.equal(elsById.get('pt-modal-backdrop').hidden, true);
  assert.ok(appToasts.some((t) => t.m === 'ok-2' && t.tone === 'ok'));

  // Failure path in confirmRunner displays error safely in catch and restores elModalClose.disabled = false
  revokeMockFail = true;
  const failCtx = { mode: 'remote_revoke_all', busy: true };
  sandbox.__api.setCtx(failCtx);
  elsById.get('pt-modal-backdrop').hidden = false;
  elsById.get('pt-modal-close').disabled = true;
  await confirmRunner(
    failCtx,
    null,
    {
      requestRemoteAccessApi: (p, o) => sandbox.window.sidecar.fetch(p, { method: o.method, body: JSON.stringify(o.body) }).then(async (r) => ({ ok: r.ok, status: r.status, json: await r.json() })),
      L: () => ({ remoteAccessRevokeErr: 'err', remoteAccessRevokeAllDoneToast: (c) => `ok-${c}` }),
      renderRemoteAccessDevicesList: () => {},
      closePtModal: sandbox.__api.closePtModal,
      loadRemoteAccessSettingsData: async () => {},
      flashRemoteAccessCardStatus: () => {},
      flashToast: () => {},
      setRemoteAccessCardError: (m) => { elsById.get('remote-access-err').textContent = m; },
      elModalErr: elsById.get('pt-modal-err'),
      elModalClose: elsById.get('pt-modal-close'),
      syncModalConfirmButton: () => { failCtx.busy = false; },
      setRemoteAccessDevicesData: () => {},
      getActiveModalCtx: sandbox.__api.getCtx,
    },
  );
  assert.equal(elsById.get('pt-modal-err').textContent, 'Revoke boom');
  assert.equal(elsById.get('pt-modal-err').hidden, false);
  assert.equal(elsById.get('pt-modal-close').disabled, false, 'P2-1: catch must restore elModalClose.disabled = false');

  // thr-987 P2-1 & P2-2: Dirty modal close/warn/checkbox rows from prior worktree archive modal are wiped on openRemoteAccessPairModal & openRevokeAllRemoteDevicesModal
  const seedDirtyWorktreeModalState = () => {
    elsById.get('pt-modal-close').disabled = true;
    elsById.get('pt-modal-warn').hidden = false;
    elsById.get('pt-modal-warn').textContent = 'Dirty worktree warning leaked!';
    elsById.get('pt-modal-remove-row').hidden = false;
    elsById.get('pt-modal-branch-row').hidden = false;
    elsById.get('pt-modal-force-row').hidden = false;
  };
  seedDirtyWorktreeModalState();
  await sandbox.__api.openRemoteAccessPairModal();
  assert.equal(elsById.get('pt-modal-close').disabled, false);
  assert.equal(elsById.get('pt-modal-warn').hidden, true);
  assert.equal(elsById.get('pt-modal-warn').textContent, '');
  assert.equal(elsById.get('pt-modal-remove-row').hidden, true);
  assert.equal(elsById.get('pt-modal-branch-row').hidden, true);
  assert.equal(elsById.get('pt-modal-force-row').hidden, true);
  sandbox.__api.closePtModal(true);

  seedDirtyWorktreeModalState();
  sandbox.__api.openRevokeAllRemoteDevicesModal();
  assert.equal(elsById.get('pt-modal-close').disabled, false);
  assert.equal(elsById.get('pt-modal-warn').hidden, true);
  assert.equal(elsById.get('pt-modal-warn').textContent, '');
  assert.equal(elsById.get('pt-modal-remove-row').hidden, true);
  assert.equal(elsById.get('pt-modal-branch-row').hidden, true);
  assert.equal(elsById.get('pt-modal-force-row').hidden, true);

  sandbox.__api.resetExtraModalBoxes();
  assert.equal(elsById.get('pt-modal-wt-info').textContent, '');
  assert.equal(elsById.get('pt-modal-remote-pair-box').hidden, true);

  // 4. P1-ui-5: saveRemoteAccessSettings error displays #remote-access-err ONLY without duplicate toast error
  toastCalls.length = 0;
  await sandbox.__api.saveRemoteAccessSettings();
  assert.equal(elsById.get('remote-access-err').textContent, 'Simulated full wrapped error text');
  assert.equal(elsById.get('remote-access-err').hidden, false);
  assert.equal(toastCalls.some((c) => c.tone === 'err'), false);
});

test('shell.js runtime fixes (P0-2 authenticated ?? ok & strict revoke-before-redirect logout, P1-ui-3 liveState & WAITING_FOR_USER, P2-16 polling throttle)', async () => {
  const shellJs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'remote', 'shell.js'), 'utf8');

  const makeEl = (id) => {
    const listeners = {};
    const classes = new Set();
    let html = '';
    return {
      id,
      hidden: false,
      disabled: false,
      value: '',
      textContent: '',
      get innerHTML() { return html; },
      set innerHTML(v) {
        html = String(v ?? '');
        if (!html) this.children = [];
      },
      placeholder: '',
      dataset: {},
      style: {},
      children: [],
      attributes: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      setAttribute: function (k, v) { this.attributes[k] = String(v); },
      getAttribute: function (k) { return this.attributes[k]; },
      removeAttribute: function (k) { delete this.attributes[k]; },
      appendChild: function (c) { this.children.push(c); return c; },
      addEventListener: (t, fn) => { listeners[t] = fn; },
      focus() {},
      _listeners: listeners,
    };
  };

  const elements = new Map();
  for (const id of [
    'shell-host-name', 'shell-ls-pill', 'shell-ls-text', 'shell-readonly-badge',
    'shell-project-select', 'shell-theme-btn', 'shell-logout-btn', 'shell-unauth-gate',
    'shell-retry-auth-btn', 'shell-workspace-main', 'shell-chat-pane', 'shell-panel-pane',
    'apt-panel-frame', 'chat-coord-state', 'chat-refresh-btn', 'chat-banner-ls-offline',
    'chat-banner-waiting', 'chat-emergency-cancel-btn', 'chat-messages', 'chat-input',
    'chat-send-form', 'chat-send-btn', 'chat-cancel-btn', 'chat-send-feedback',
    'shell-mobile-tabs', 'mobile-tab-chat', 'mobile-tab-panel', 'shell-modal-backdrop',
    'shell-modal-title', 'shell-modal-desc', 'shell-modal-error', 'shell-modal-cancel', 'shell-modal-confirm',
  ]) {
    elements.set(id, makeEl(id));
  }

  const fetchLog = [];
  const replacedUrls = [];
  const timers = [];
  let sessionMode = 'authenticated_flag'; // 'authenticated_flag' | 'ok_only'
  let messagesPayload = {
    ok: true,
    lsOnline: true,
    waitingForUserLocked: false,
    liveState: { runState: 'RUN_STATE_RUNNING', isRunning: true },
    items: [],
  };
  let revokeShouldFail = true;

  const docMock = {
    hidden: false,
    documentElement: {
      dataset: {},
      style: { setProperty() {} },
      classList: { toggle() {} },
    },
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    addEventListener(t, fn) {
      this._visListener = t === 'visibilitychange' ? fn : this._visListener;
    },
  };

  const winMock = {
    innerWidth: 1280,
    innerHeight: 800,
    location: {
      origin: 'https://apt.example.ts.net',
      replace(url) {
        replacedUrls.push(url);
      },
    },
    localStorage: {
      getItem: () => 'dark',
      setItem: () => {},
    },
    matchMedia: () => ({ matches: false }),
    visualViewport: null,
    addEventListener() {},
  };
  winMock.window = winMock;

  const mockFetch = async (url, init = {}) => {
    fetchLog.push({ url, method: init.method || 'GET', body: init.body || null });
    if (url === '/_r/api/v1/auth/session') {
      const body = sessionMode === 'ok_only'
        ? { ok: true, role: 'control', csrfToken: 'c-ok', hostName: 'MacA' }
        : { ok: true, authenticated: true, role: 'control', csrfToken: 'c-auth', hostName: 'MacA' };
      return { ok: true, status: 200, json: async () => body };
    }
    if (url.startsWith('/_r/api/v1/projects')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          lsOnline: true,
          projects: [{ coordinatorId: 'coord-1', projectName: 'Repo 1', workspacePath: '/repo/1' }],
        }),
      };
    }
    if (url.startsWith('/_r/api/v1/coordinator/messages')) {
      return { ok: true, status: 200, json: async () => messagesPayload };
    }
    if (url === '/_r/api/v1/auth/revoke') {
      if (revokeShouldFail) {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: 'DB locked' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, revoked: true, selfRevoked: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, lsOnline: true }) };
  };

  vm.runInNewContext(shellJs, {
    window: winMock,
    document: docMock,
    fetch: mockFetch,
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    setTimeout: (fn, delay) => {
      const h = { fn, delay, cleared: false };
      timers.push(h);
      return h;
    },
    clearTimeout: (h) => {
      if (h) h.cleared = true;
    },
  });

  const flushAsync = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setImmediate(r));
    }
  };

  // Drain microtasks for bootstrapSession -> loadProjects -> loadCoordinatorMessages
  await flushAsync();

  assert.equal(elements.get('shell-workspace-main').hidden, false);
  assert.equal(elements.get('shell-unauth-gate').hidden, true);
  assert.equal(elements.get('chat-coord-state').textContent, 'RUNNING');
  assert.equal(elements.get('chat-coord-state').dataset.state, 'running');
  // P2-16: bootstrap with active coordinator reuses messages.lsOnline instead of redundant /health
  assert.equal(fetchLog.some((c) => c.url === '/_r/api/v1/health'), false);

  // Verify waitingForUserLocked fallback -> WAITING_FOR_USER
  messagesPayload = {
    ok: true,
    lsOnline: true,
    waitingForUserLocked: true,
    liveState: {},
    items: [],
  };
  await elements.get('chat-refresh-btn')._listeners.click();
  await flushAsync();
  assert.equal(elements.get('chat-coord-state').textContent, 'WAITING_FOR_USER');
  assert.equal(elements.get('chat-coord-state').dataset.state, 'waiting');

  // Verify P2-16: switching to mobile panel tab pauses message polling (no active non-cleared timer)
  winMock.innerWidth = 393;
  elements.get('mobile-tab-panel')._listeners.click();
  const activeTimersInMobilePanel = timers.filter((t) => !t.cleared);
  assert.equal(activeTimersInMobilePanel.length, 0, 'Polling timer must pause when chat pane is hidden on mobile panel tab');

  // Verify P0-2 + P2-1 logout on mobile Panel tab: failure on /_r/api/v1/auth/revoke keeps error visible inside modal & never redirects
  elements.get('shell-logout-btn')._listeners.click();
  assert.equal(elements.get('shell-modal-backdrop').hidden, false);
  elements.get('shell-modal-confirm')._listeners.click();
  await flushAsync();
  assert.equal(replacedUrls.length, 0);
  assert.equal(elements.get('shell-modal-backdrop').hidden, false, 'Logout failure must keep modal open with visible error');
  assert.equal(elements.get('shell-modal-error').hidden, false);
  assert.match(elements.get('shell-modal-error').textContent, /DB locked/);
  assert.equal(elements.get('shell-modal-confirm').disabled, false);
  assert.equal(elements.get('chat-send-feedback').dataset.tone, 'error');

  // Re-clicking confirm directly while modal remains open succeeds & redirects to /_r/pair
  revokeShouldFail = false;
  elements.get('shell-modal-confirm')._listeners.click();
  await flushAsync();
  const revokeCall = fetchLog.filter((c) => c.url === '/_r/api/v1/auth/revoke').pop();
  assert.deepEqual(JSON.parse(revokeCall.body), { self: true });
  assert.equal(elements.get('shell-modal-backdrop').hidden, true);
  assert.deepEqual(replacedUrls, ['/_r/pair']);

  // Also test fallback data.ok when authenticated field is omitted
  sessionMode = 'ok_only';
  elements.get('shell-retry-auth-btn')._listeners.click();
  await flushAsync();
  assert.equal(elements.get('shell-workspace-main').hidden, false);
});

test('shell.js forwards sinceStamp, preserves rendered DOM on unchanged=true, and resets stamp on manual refresh', async () => {
  const shellJs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'remote', 'shell.js'), 'utf8');

  const makeEl = (id) => {
    const listeners = {};
    const classes = new Set();
    let html = '';
    return {
      id,
      hidden: false,
      disabled: false,
      value: '',
      textContent: '',
      get innerHTML() { return html; },
      set innerHTML(v) {
        html = String(v ?? '');
        if (!html) this.children = [];
      },
      placeholder: '',
      scrollHeight: 200,
      scrollTop: 0,
      clientHeight: 200,
      dataset: {},
      style: {},
      children: [],
      attributes: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      removeAttribute(k) { delete this.attributes[k]; },
      appendChild(c) { this.children.push(c); return c; },
      addEventListener: (t, fn) => { listeners[t] = fn; },
      focus() {},
      _listeners: listeners,
    };
  };

  const elements = new Map();
  for (const id of [
    'shell-host-name', 'shell-ls-pill', 'shell-ls-text', 'shell-readonly-badge',
    'shell-project-select', 'shell-theme-btn', 'shell-logout-btn', 'shell-unauth-gate',
    'shell-retry-auth-btn', 'shell-workspace-main', 'shell-chat-pane', 'shell-panel-pane',
    'apt-panel-frame', 'chat-coord-state', 'chat-refresh-btn', 'chat-banner-ls-offline',
    'chat-banner-waiting', 'chat-emergency-cancel-btn', 'chat-messages', 'chat-input',
    'chat-send-form', 'chat-send-btn', 'chat-cancel-btn', 'chat-send-feedback',
    'shell-mobile-tabs', 'mobile-tab-chat', 'mobile-tab-panel', 'shell-modal-backdrop',
    'shell-modal-title', 'shell-modal-desc', 'shell-modal-error', 'shell-modal-cancel', 'shell-modal-confirm',
  ]) {
    elements.set(id, makeEl(id));
  }

  const msgUrls = [];
  const timers = [];
  let msgStep = 0;
  let deferredSlowPollResolve = null;

  const docMock = {
    hidden: false,
    documentElement: {
      dataset: {},
      style: { setProperty() {} },
      classList: { toggle() {} },
    },
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
  };

  const winMock = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { origin: 'https://apt.example.ts.net', replace() {} },
    localStorage: { getItem: () => 'dark', setItem: () => {} },
    matchMedia: () => ({ matches: false }),
    visualViewport: null,
    addEventListener() {},
  };
  winMock.window = winMock;

  const mockFetch = async (url) => {
    if (url === '/_r/api/v1/auth/session') {
      return { ok: true, status: 200, json: async () => ({ ok: true, authenticated: true, role: 'control', csrfToken: 'c1', hostName: 'MacA' }) };
    }
    if (url.startsWith('/_r/api/v1/projects')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          lsOnline: true,
          projects: [{ coordinatorId: 'coord-1', projectName: 'Repo 1', workspacePath: '/repo/1' }],
        }),
      };
    }
    if (url.startsWith('/_r/api/v1/coordinator/messages')) {
      msgUrls.push(url);
      msgStep += 1;
      if (msgStep === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            unchanged: false,
            stamp: 'm1_initial_stamp',
            lsOnline: true,
            waitingForUserLocked: false,
            liveState: { runState: 'RUN_STATE_RUNNING', isRunning: true },
            messages: [
              { id: 'u1', kind: 'user', text: 'Initial message' },
              {
                id: 't1',
                kind: 'trace',
                activeHeader: '',
                lastFocus: '定位根因',
                entries: [
                  { kind: 'thought', text: 'Analyze stack' },
                  { kind: 'tool', label: 'Read', shortFile: 'api-v1.mjs', target: 'api-v1.mjs' },
                ],
                thinking: 'Checking remote route',
              },
            ],
          }),
        };
      }
      if (msgStep === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            unchanged: true,
            stamp: 'm1_initial_stamp',
            lsOnline: false,
            liveState: { runState: 'RUN_STATE_IDLE', isRunning: false, waitingForUserLocked: false },
          }),
        };
      }
      if (msgStep === 3) {
        // Hold step 3 in flight to test monotonic sequence against manual forceFull refresh (step 4)
        return await new Promise((resolve) => {
          deferredSlowPollResolve = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                unchanged: true,
                stamp: 'm1_stale_stamp',
                lsOnline: true,
                liveState: { runState: 'RUN_STATE_RUNNING', isRunning: true, waitingForUserLocked: false },
              }),
            });
        });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          unchanged: false,
          stamp: 'm1_refreshed_stamp',
          lsOnline: true,
          liveState: { runState: 'RUN_STATE_IDLE', isRunning: false, waitingForUserLocked: false },
          messages: [
            { id: 'u1', kind: 'user', text: 'Initial message' },
            {
              id: 't1',
              kind: 'trace',
              activeHeader: '',
              lastFocus: '定位根因',
              entries: [
                { kind: 'tool', label: 'Read', shortFile: 'api-v1.mjs', target: 'api-v1.mjs' },
              ],
            },
            {
              id: 's1',
              kind: 'steps_card',
              steps: [
                { title: '核对契约', status: 'done' },
                { title: '补齐单测', status: 'in_progress' },
              ],
            },
            { id: 'u-q', kind: 'user', text: '', quotes: [{ label: '引用', text: 'preFileStats' }] },
            { id: 'u2', kind: 'user', text: '', attachments: [{ name: 'pic.png' }] },
            { id: 'a1', kind: 'assistant', text: 'Done!' },
          ],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, lsOnline: true }) };
  };

  vm.runInNewContext(shellJs, {
    window: winMock,
    document: docMock,
    fetch: mockFetch,
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    setTimeout: (fn, delay) => {
      const h = { fn, delay, cleared: false };
      timers.push(h);
      return h;
    },
    clearTimeout: (h) => {
      if (h) h.cleared = true;
    },
  });

  const flushAsync = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setImmediate(r));
    }
  };

  await flushAsync();
  assert.equal(msgUrls.length, 1);
  assert.equal(msgUrls[0].includes('sinceStamp='), false);
  const renderedInitialChildren = elements.get('chat-messages').children;
  assert.equal(renderedInitialChildren.length, 2);
  assert.equal(renderedInitialChildren[0].className, 'pt-msg-item is-user');
  assert.equal(renderedInitialChildren[0].children[0].children[0].textContent, '用户');
  assert.equal(renderedInitialChildren[1].className, 'pt-msg-item is-tool');
  assert.equal(renderedInitialChildren[1].children[0].children[0].textContent, '定位根因');
  assert.notEqual(renderedInitialChildren[1].children[1].textContent, '(空消息)');
  assert.match(renderedInitialChildren[1].children[1].textContent, /api-v1\.mjs/);

  // Trigger poll timer -> must pass sinceStamp=m1_initial_stamp and keep existing chat-messages DOM intact on unchanged=true
  let nextTimer = timers.find((tm) => !tm.cleared);
  assert.ok(nextTimer);
  await nextTimer.fn();
  await flushAsync();

  assert.equal(msgUrls.length, 2);
  assert.match(msgUrls[1], /sinceStamp=m1_initial_stamp/);
  assert.equal(elements.get('chat-messages').children, renderedInitialChildren, 'unchanged=true must preserve existing DOM nodes');
  assert.equal(elements.get('chat-coord-state').textContent, 'IDLE');
  assert.equal(elements.get('shell-ls-text').textContent, 'LS 离线');

  // Start slow poll #3 without awaiting, then click manual refresh #4 (forceFull) while #3 is in flight
  nextTimer = timers.filter((tm) => !tm.cleared).pop();
  assert.ok(nextTimer);
  const slowPollPromise = nextTimer.fn();
  await flushAsync();
  assert.equal(typeof deferredSlowPollResolve, 'function');

  await elements.get('chat-refresh-btn')._listeners.click();
  await flushAsync();
  assert.equal(msgUrls.length, 4);
  assert.equal(msgUrls[3].includes('sinceStamp='), false);
  const refreshedCards = elements.get('chat-messages').children;
  assert.equal(refreshedCards.length, 6);
  assert.equal(refreshedCards[0].className, 'pt-msg-item is-user');
  assert.equal(refreshedCards[1].className, 'pt-msg-item is-tool');
  assert.match(refreshedCards[1].children[1].textContent, /Read api-v1\.mjs/);
  assert.equal(refreshedCards[2].className, 'pt-msg-item is-tool');
  assert.equal(refreshedCards[2].children[0].children[0].textContent, '执行步骤');
  assert.match(refreshedCards[2].children[1].textContent, /1\/2.*补齐单测/);
  assert.equal(refreshedCards[3].className, 'pt-msg-item is-user');
  assert.match(refreshedCards[3].children[1].textContent, /preFileStats/);
  assert.equal(refreshedCards[4].className, 'pt-msg-item is-user');
  assert.equal(refreshedCards[4].children[1].textContent, '[附件] pic.png');
  assert.equal(refreshedCards[5].className, 'pt-msg-item is-assistant');
  assert.equal(refreshedCards[5].children[0].children[0].textContent, '总控');

  // Now resolve stale slow poll #3 -> must NOT clobber m1_refreshed_stamp or IDLE state
  deferredSlowPollResolve();
  await slowPollPromise;
  await flushAsync();
  assert.equal(elements.get('chat-coord-state').textContent, 'IDLE');

  nextTimer = timers.filter((tm) => !tm.cleared).pop();
  assert.ok(nextTimer);
  await nextTimer.fn();
  await flushAsync();
  assert.match(msgUrls[msgUrls.length - 1], /sinceStamp=m1_refreshed_stamp/);
});
