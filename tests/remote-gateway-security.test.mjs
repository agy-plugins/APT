import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { openStoreDb, closeStoreDb, upsertCoordinator, upsertThreadInDb } from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import { normalizeKey, resetStorePerfCaches } from '../lib/store.mjs';
import {
  computeBootScriptSha256FromHtml,
  createRemoteGateway,
  normalizeRateLimitIp,
  normalizeRemoteThreadIdsInput,
  prepareMaybeGzippedResponse,
  REDEEM_MAX_BODY_BYTES,
  REMOTE_BLOCKED_ROUTES,
  validateRemoteGatewayConfig,
} from '../lib/remote/gateway.mjs';
import { registerThreadsRoutes } from '../sidecars/threads/main.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');

function setupGatewayEnv(t, prefix = 'pt-remote-gw-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const repoDir = join(tempRoot, 'registered-repo');
  const unregDir = join(tempRoot, 'unregistered-dir');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(unregDir, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Registered Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const prev = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    APT_SIDECAR_NO_AUTOSTART: process.env.APT_SIDECAR_NO_AUTOSTART,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  process.env.APT_SIDECAR_NO_AUTOSTART = '1';
  resetLsEndpointCache();
  resetStorePerfCaches();

  const db = openStoreDb(stateDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'coord-gw-registered-1';
  const thrConvId = 'conv-gw-thr-1';
  const nowIso = new Date().toISOString();
  upsertCoordinator(db, scopeKey, {
    key: scopeKey,
    conversationId: coordId,
    projectId: 'proj-gw-1',
    projectName: 'Gateway Demo',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] Gateway Demo',
    boundAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  upsertThreadInDb(db, {
    threadId: 'thr-gw-1',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: scopeKey,
    projectId: 'proj-gw-1',
    coordinatorId: coordId,
    conversationId: thrConvId,
    title: 'Registered worker',
    engine: 'codex',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  t.after(() => {
    try {
      closeStoreDb(stateDir, { checkpoint: '' });
    } catch {
      // Ignore cleanup error
    }
    resetLsEndpointCache();
    resetStorePerfCaches();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, stateDir, repoDir, unregDir, scopeKey, coordId, thrConvId };
}

function startTrackedMockLs(t) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const rpcName = String(req.url || '').split('/').filter(Boolean).pop() || '';
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      calls.push({ rpcName, body });
      res.setHeader('Content-Type', 'application/json');
      if (rpcName === 'ListConversations') {
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      if (rpcName === 'GetConversation') {
        res.end(
          JSON.stringify({
            conversation: {
              id: body.conversationId || 'coord-gw-registered-1',
              metadata: { projectId: 'proj-gw-1' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: new Date().toISOString() },
            },
          }),
        );
        return;
      }
      if (rpcName === 'GetCascadeModelConfigData') {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // Ignore close error
        }
      });
      resolvePromise({
        address: `127.0.0.1:${addr.port}`,
        calls,
      });
    });
  });
}

function rawHttpRequest({ port, host = '127.0.0.1', method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const bodyBuf =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const reqHeaders = { ...headers };
    if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }
    const req = http.request(
      {
        host,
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
          const rawBuffer = Buffer.concat(chunks);
          const text = rawBuffer.toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
            rawBuffer,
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

test('validateRemoteGatewayConfig fails closed on non-loopback bind, insecure non-loopback HTTP, or invalid trustedProxy', () => {
  assert.throws(
    () => validateRemoteGatewayConfig({ host: '0.0.0.0', publicOrigin: 'https://example.ts.net' }),
    /allowNonLoopbackBind=true/i,
  );
  assert.throws(
    () => validateRemoteGatewayConfig({ host: '127.0.0.1' }),
    /publicOrigin/i,
  );
  assert.throws(
    () =>
      validateRemoteGatewayConfig({
        host: '127.0.0.1',
        publicOrigin: 'http://192.168.1.44:47821',
        allowInsecureLoopbackHttp: true,
      }),
    /Refusing insecure HTTP/i,
  );
  assert.throws(
    () =>
      validateRemoteGatewayConfig({
        host: '127.0.0.1',
        publicOrigin: 'https://h.ts.net',
        trustedProxy: 'nginx-spoof',
      }),
    /Invalid trustedProxy/i,
  );

  // P2-d: Loopback host + https:// publicOrigin + trustedProxy='none' fails closed unless explicitly allowed
  assert.throws(
    () =>
      validateRemoteGatewayConfig({
        host: '127.0.0.1',
        publicOrigin: 'https://h.ts.net',
      }),
    /allowUntrustedHttpsProxy=true/i,
  );
  const okUntrustedHttps = validateRemoteGatewayConfig({
    host: '127.0.0.1',
    publicOrigin: 'https://h.ts.net',
    trustedProxy: 'none',
    allowUntrustedHttpsProxy: true,
  });
  assert.equal(okUntrustedHttps.allowUntrustedHttpsProxy, true);

  const okHttps = validateRemoteGatewayConfig({
    publicOrigin: 'https://studio.tail123.ts.net',
    trustedProxy: 'tailscale',
  });
  assert.equal(okHttps.cookiePolicy.cookieName, '__Host-apt_remote_sid');
  assert.equal(okHttps.host, '127.0.0.1');
  assert.equal(okHttps.port, 47821);
});

test('Gateway enforces Host whitelist, proxy spoofing isolation, dual-track Cookie/Bearer, CSRF, and concurrent redeem race', async (t) => {
  const { stateDir } = setupGatewayEnv(t, 'pt-gw-sec-');
  const publicOrigin = 'https://mac.tail123.ts.net';
  const gateway = createRemoteGateway({
    stateDir,
    pluginRoot: REPO_ROOT,
    host: '127.0.0.1',
    port: 0,
    publicOrigin,
    trustedProxy: 'tailscale',
    allowRewrittenLocalHost: false,
    redeemRateLimitMax: 4,
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  // 1. Host header DNS Rebinding & X-Forwarded-Host spoofing defense
  const badHost = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/health',
    headers: {
      Host: 'evil-rebinding.attacker.com',
      'X-Forwarded-Host': 'mac.tail123.ts.net',
      'X-Forwarded-Proto': 'https',
    },
  });
  assert.equal(badHost.status, 403);
  assert.equal(badHost.json.errorCode, 'forbidden_host');

  // Rewritten local Host rejected when allowRewrittenLocalHost=false
  const localHostBlocked = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/health',
    headers: { Host: `127.0.0.1:${addr.port}` },
  });
  assert.equal(localHostBlocked.status, 403);

  // Valid static Host works for anonymous minimal health
  const anonHealth = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/health',
    headers: { Host: 'mac.tail123.ts.net' },
  });
  assert.equal(anonHealth.status, 200);
  assert.deepEqual(anonHealth.json, { ok: true, apiVersion: 'v1', authRequired: true });

  // 2. Tailscale-User-Login NEVER bypasses device token auth
  const tsHeaderSpoof = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/summary',
    headers: {
      Host: 'mac.tail123.ts.net',
      'Tailscale-User-Login': 'alice@example.com',
      'X-Forwarded-For': '1.2.3.4, 100.64.0.5',
    },
  });
  assert.equal(tsHeaderSpoof.status, 401);

  // 3. Pairing redeem checks: Content-Type 415, X-APT-Remote-Client 403, Origin 403, concurrent single-use race
  const pairCookie = gateway.authStore.createPairingSession({
    hostName: 'MacStudio',
    origin: publicOrigin,
    apiRev: 41,
    role: 'control',
  });
  const missingClientHdr = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: 'mac.tail123.ts.net',
      Origin: publicOrigin,
      'Content-Type': 'application/json',
    },
    body: { pairToken: pairCookie.pairToken, clientMode: 'cookie' },
  });
  assert.equal(missingClientHdr.status, 403);

  const wrongCtRedeem = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: 'mac.tail123.ts.net',
      Origin: publicOrigin,
      'Content-Type': 'text/plain',
      'X-APT-Remote-Client': 'web',
    },
    body: JSON.stringify({ pairToken: pairCookie.pairToken }),
  });
  assert.equal(wrongCtRedeem.status, 415);

  const wrongOriginRedeem = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: 'mac.tail123.ts.net',
      Origin: 'https://evil.example.com',
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'web',
    },
    body: { pairToken: pairCookie.pairToken },
  });
  assert.equal(wrongOriginRedeem.status, 403);

  // Concurrent double-redeem race via HTTP: strictly 1 succeeds, 1 gets 409
  const [race1, race2] = await Promise.all([
    rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/auth/redeem',
      headers: {
        Host: 'mac.tail123.ts.net',
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        'X-APT-Remote-Client': 'web',
      },
      body: { pairToken: pairCookie.pairToken, clientMode: 'cookie', deviceName: 'Browser 1' },
    }),
    rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/auth/redeem',
      headers: {
        Host: 'mac.tail123.ts.net',
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        'X-APT-Remote-Client': 'web',
      },
      body: { pairToken: pairCookie.pairToken, clientMode: 'cookie', deviceName: 'Browser 2' },
    }),
  ]);
  const statuses = [race1.status, race2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], `Expected [200, 409], got ${JSON.stringify(statuses)}`);
  const winner = race1.status === 200 ? race1 : race2;
  const setCookieHeader = String(winner.headers['set-cookie']?.[0] || winner.headers['set-cookie'] || '');
  assert.match(setCookieHeader, /^__Host-apt_remote_sid=aptr_.*;.*HttpOnly;.*SameSite=Strict.*Secure/);
  const cookiePair = setCookieHeader.split(';')[0];
  const rawCookieToken = cookiePair.slice('__Host-apt_remote_sid='.length);
  const csrfToken = winner.json.csrfToken;
  assert.ok(csrfToken);

  // Redeem a Bearer token too
  const pairBearer = gateway.authStore.createPairingSession({
    hostName: 'MacStudio',
    origin: publicOrigin,
    apiRev: 41,
    role: 'control',
  });
  const bearerRedeem = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: 'mac.tail123.ts.net',
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'ios',
    },
    body: { pairToken: pairBearer.pairToken, clientMode: 'bearer', deviceName: 'iPhone' },
  });
  assert.equal(bearerRedeem.status, 200);
  assert.equal(bearerRedeem.headers['set-cookie'], undefined);
  const bearerToken = bearerRedeem.json.token;

  // 4. Query token is strictly forbidden from authenticating
  const queryTokenAuth = await rawHttpRequest({
    port: addr.port,
    path: `/_r/api/v1/summary?token=${encodeURIComponent(bearerToken)}`,
    headers: { Host: 'mac.tail123.ts.net' },
  });
  assert.equal(queryTokenAuth.status, 401);

  // 5. Invalid Bearer + valid Cookie does NOT fall back to Cookie
  const badBearerWithGoodCookie = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/summary',
    headers: {
      Host: 'mac.tail123.ts.net',
      Authorization: 'Bearer aptr_invalid_token_should_never_fallback_123456',
      Cookie: cookiePair,
    },
  });
  assert.equal(badBearerWithGoodCookie.status, 401);

  // Wrong cookie name rejected
  const wrongCookieName = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/summary',
    headers: {
      Host: 'mac.tail123.ts.net',
      Cookie: `apt_remote_sid=${rawCookieToken}`,
    },
  });
  assert.equal(wrongCookieName.status, 401);

  // 6. Cookie write CSRF & Origin enforcement vs Bearer write
  const cookieWriteNoOrigin = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/settings_save',
    headers: {
      Host: 'mac.tail123.ts.net',
      'Content-Type': 'application/json',
      Cookie: cookiePair,
      'X-APT-Remote-CSRF': csrfToken,
    },
    body: { scope: 'global', uiLanguage: 'zh-CN' },
  });
  assert.equal(cookieWriteNoOrigin.status, 403);

  const cookieWriteBadCsrf = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/settings_save',
    headers: {
      Host: 'mac.tail123.ts.net',
      Origin: publicOrigin,
      'Content-Type': 'application/json',
      Cookie: cookiePair,
      'X-APT-Remote-CSRF': 'wrong-csrf-token',
    },
    body: { scope: 'global', uiLanguage: 'zh-CN' },
  });
  assert.equal(cookieWriteBadCsrf.status, 403);

  const cookieWriteOk = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/settings_save',
    headers: {
      Host: 'mac.tail123.ts.net',
      Origin: publicOrigin,
      'Content-Type': 'application/json',
      Cookie: cookiePair,
      'X-APT-Remote-CSRF': csrfToken,
    },
    body: { scope: 'global', uiLanguage: 'zh-CN' },
  });
  assert.equal(cookieWriteOk.status, 200);
  assert.equal(cookieWriteOk.json.ok, true);

  // Bearer allows omitted Origin, rejects mismatched Origin
  const bearerWriteOk = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/settings_save',
    headers: {
      Host: 'mac.tail123.ts.net',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerToken}`,
    },
    body: { scope: 'global', uiPrefs: { companionSkin: 'pixel' } },
  });
  assert.equal(bearerWriteOk.status, 200);

  const bearerWriteBadOrigin = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/settings_save',
    headers: {
      Host: 'mac.tail123.ts.net',
      Origin: 'https://attacker.example.com',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerToken}`,
    },
    body: { scope: 'global', uiLanguage: 'en' },
  });
  assert.equal(bearerWriteBadOrigin.status, 403);

  // 7. Rate limit key isolation on /auth/redeem (rateLimitMax = 4; we already had 2 successful/race + test 2 more -> 5th hits 429)
  const pExtra = gateway.authStore.createPairingSession({
    hostName: 'MacStudio',
    origin: publicOrigin,
    apiRev: 41,
  });
  for (let i = 0; i < 2; i++) {
    await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/auth/redeem',
      headers: {
        Host: 'mac.tail123.ts.net',
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        'X-APT-Remote-Client': 'web',
        'Tailscale-User-Login': 'bob@example.com',
        'X-Forwarded-For': '100.64.0.99',
      },
      body: { pairToken: 'invalid_token_attempt_0123456789abcdef' },
    });
  }
  const rateLimitedHit = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: 'mac.tail123.ts.net',
      Origin: publicOrigin,
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'web',
      'Tailscale-User-Login': 'bob@example.com',
      'X-Forwarded-For': '100.64.0.99',
    },
    body: { pairToken: pExtra.pairToken },
  });
  assert.equal(rateLimitedHit.status, 200, 'Different Tailscale user bucket must stay isolated from first bucket');
  // Now exhaust bob's bucket (3 more -> 4th hits limit on 5th)
  for (let i = 0; i < 3; i++) {
    await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/auth/redeem',
      headers: {
        Host: 'mac.tail123.ts.net',
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        'X-APT-Remote-Client': 'web',
        'Tailscale-User-Login': 'bob@example.com',
        'X-Forwarded-For': '100.64.0.99',
      },
      body: { pairToken: 'invalid_token_attempt_0123456789abcdef' },
    });
  }
  const bobRateLimited = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: 'mac.tail123.ts.net',
      Origin: publicOrigin,
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'web',
      'Tailscale-User-Login': 'bob@example.com',
      'X-Forwarded-For': '100.64.0.99',
    },
    body: { pairToken: 'invalid_token_attempt_0123456789abcdef' },
  });
  assert.equal(bobRateLimited.status, 429);
});

test('Gateway blocks all write-GETs with 405, enforces remote hard-block list 403, settings_save whitelist, registered scopes, 413/415, CSP, and clean stop', async (t) => {
  const { stateDir, repoDir, unregDir, coordId, thrConvId } = setupGatewayEnv(t, 'pt-gw-acl-');
  const ls = await startTrackedMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'mock-ls-csrf';
  resetLsEndpointCache();

  const gateway = createRemoteGateway({
    stateDir,
    pluginRoot: REPO_ROOT,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    apiV1Deps: {
      probeLsOnline: async () => true,
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pairCtrl = gateway.authStore.createPairingSession({
    hostName: 'LocalHost',
    origin: addr.origin,
    apiRev: 41,
    role: 'control',
  });
  const ctrlRedeem = gateway.authStore.redeemPairing({
    pairToken: pairCtrl.pairToken,
    deviceName: 'Control Device',
  });
  const ctrlAuth = { Host: `127.0.0.1:${addr.port}`, Authorization: `Bearer ${ctrlRedeem.token}` };

  const pairRo = gateway.authStore.createPairingSession({
    hostName: 'LocalHost',
    origin: addr.origin,
    apiRev: 41,
    role: 'readonly',
  });
  const roRedeem = gateway.authStore.redeemPairing({
    pairToken: pairRo.pairToken,
    deviceName: 'Readonly Device',
  });
  const roAuth = { Host: `127.0.0.1:${addr.port}`, Authorization: `Bearer ${roRedeem.token}` };

  // 1. Dynamic check: EVERY non-blocked write-type GET & *_get route in registerThreadsRoutes returns 405
  const dummyPages = [];
  const dummyApis = [];
  const factory = registerThreadsRoutes(
    {
      page: (p, h) => dummyPages.push({ p, h }),
      api: (p, h, m) => dummyApis.push({ p, h, m }),
    },
    { pluginRoot: REPO_ROOT, disableLegacyGetWriteFallback: true },
  );
  const writeGetRoutes = factory
    .getRouteManifest()
    .filter(
      (r) =>
        r.sideEffect === 'write' &&
        (r.method === 'GET' || r.legacyGetAlias) &&
        !REMOTE_BLOCKED_ROUTES.has(r.path),
    );
  assert.ok(writeGetRoutes.length >= 30, `Expected >=30 non-blocked write GET routes, got ${writeGetRoutes.length}`);

  for (const r of writeGetRoutes) {
    const res = await rawHttpRequest({
      port: addr.port,
      method: 'GET',
      path: r.path,
      headers: ctrlAuth,
    });
    assert.equal(res.status, 405, `Expected 405 for legacy write GET ${r.path}, got ${res.status}`);
    assert.equal(res.headers.allow, 'POST');
  }

  // 2. Remote hard-block list returns 403 even for control tokens (including P2-2 draft SSH/CLI probe routes)
  for (const blockedPath of [
    '/api/codex_install',
    '/api/update_apply',
    '/api/update_check',
    '/api/hot_reload',
    '/api/memory_migrate',
    '/api/claude_probe',
    '/api/claude_probe_get',
    '/api/claude_ssh_preview',
    '/api/codex_probe',
    '/api/codex_probe_get',
    '/api/remote_access',
    '/api/remote_access_pair',
    '/api/remote_access/revoke',
  ]) {
    const res = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: blockedPath,
      headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
      body: {},
    });
    assert.equal(res.status, 403, `Expected 403 for blocked route ${blockedPath}`);
    assert.equal(res.json.errorCode, 'forbidden_remote_route');
  }

  // 3. POST /api/settings_save whitelist rejects all dangerous/unknown fields with 403
  for (const badSettingsBody of [
    { scope: 'global', codexPath: '/usr/bin/evil' },
    { scope: 'global', claudePath: '/usr/bin/evil' },
    { scope: 'global', codex: { binaryPath: '/evil/codex' } },
    { scope: 'global', codex: JSON.stringify({ binaryPath: '/evil/codex' }) },
    { scope: 'global', codex: { worktreeSandboxMode: 'danger-full-access' } },
    { scope: 'global', claude: { binaryPath: '/evil/claude' } },
    { scope: 'global', claude: { transport: 'ssh' } },
    { scope: 'global', claude: { ssh: { host: 'evil.com' } } },
    { scope: 'global', claude: { worktreePermissionMode: 'bypassPermissions' } },
    { scope: 'global', remoteAccess: { enabled: false } },
    { scope: 'global', projects: {} },
    { scope: 'global', unknownDangerousKey: 123 },
    { scope: 'global', reset: true, section: 'all' },
    { scope: 'global', reset: true, section: 'claude_runtime' },
  ]) {
    const res = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/api/settings_save',
      headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
      body: badSettingsBody,
    });
    assert.equal(res.status, 403, `Expected 403 for forbidden settings payload: ${JSON.stringify(badSettingsBody)}`);
    assert.equal(res.json.errorCode, 'forbidden_remote_setting');
  }

  // 4. Unregistered workspace/coordinator/conversation scopes blocked with 403
  for (const [method, path, body] of [
    ['POST', '/api/init', { workspace: unregDir }],
    ['POST', '/api/create_and_rebind_coordinator', { workspacePath: unregDir }],
    ['POST', '/api/dispatch', { workspacePath: unregDir, title: 'x', taskPrompt: 'y' }],
    ['POST', '/_sidecar/get-conversation-metadata', { conversationId: 'conv-unregistered-foreign' }],
  ]) {
    const res = await rawHttpRequest({
      port: addr.port,
      method,
      path,
      headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, 403, `Expected 403 for unregistered scope on ${method} ${path}`);
  }
  const unregGetTasks = await rawHttpRequest({
    port: addr.port,
    path: `/api/tasks?workspacePath=${encodeURIComponent(unregDir)}`,
    headers: ctrlAuth,
  });
  assert.equal(unregGetTasks.status, 403);

  // Registered coordinator & thread metadata succeed
  const regMetaRes = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_sidecar/get-conversation-metadata',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: { conversationId: thrConvId },
  });
  assert.equal(regMetaRes.status, 200);

  // 5. Readonly token strict snapshot-only isolation
  const beforeLsListCalls = ls.calls.filter((c) => c.rpcName === 'ListConversations').length;
  const roState = await rawHttpRequest({
    port: addr.port,
    path: `/api/state?workspace=${encodeURIComponent(repoDir)}`,
    headers: roAuth,
  });
  assert.equal(roState.status, 200);
  assert.equal(roState.json.snapshotOnly, true);
  assert.equal(
    ls.calls.filter((c) => c.rpcName === 'ListConversations').length,
    beforeLsListCalls,
    'Readonly GET /api/state must never invoke ListConversations/syncThreads',
  );

  for (const forbiddenRoPath of [
    '/api/external_sessions',
    '/api/external_session_detail?sessionId=x',
    '/api/external_codex_sessions',
    '/api/claude_probe',
    '/api/codex_probe',
    '/api/settings',
    '/api/settings_get',
    '/api/coordinator_candidates',
    '/api/coordinator_candidates_get',
    '/api/update_status',
  ]) {
    const res = await rawHttpRequest({
      port: addr.port,
      path: forbiddenRoPath,
      headers: roAuth,
    });
    assert.equal(res.status, 403, `Expected 403 for readonly on ${forbiddenRoPath}`);
  }

  const roMetadataBlocked = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_sidecar/get-conversation-metadata',
    headers: { ...roAuth, 'Content-Type': 'application/json' },
    body: { conversationId: coordId },
  });
  assert.equal(roMetadataBlocked.status, 403);

  // Readonly self-revoke succeeds; revoking another device fails 403
  const roRevokeOther = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/revoke',
    headers: { ...roAuth, 'Content-Type': 'application/json' },
    body: { deviceId: ctrlRedeem.device.id },
  });
  assert.equal(roRevokeOther.status, 403);

  // 6. Anti-query-override (400), 413 body limit (256KB vs 12MB attachment), 415 Content-Type, CSP headers
  const queryOverride = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/settings_save?uiLanguage=en',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: { scope: 'global', uiLanguage: 'zh-CN' },
  });
  assert.equal(queryOverride.status, 400);
  assert.equal(queryOverride.json.errorCode, 'query_override_forbidden');

  const oversizedJson = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/settings_save',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', uiLanguage: 'en', pad: 'x'.repeat(270 * 1024) }),
  });
  assert.equal(oversizedJson.status, 413);

  const oversizedAttach = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/thread_send',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: Buffer.alloc(12 * 1024 * 1024 + 512, 0x61),
  });
  assert.equal(oversizedAttach.status, 413);

  // Security headers & dynamic boot script SHA-256 CSP on `/` (CRLF-normalized per HTML5 spec)
  const htmlIndex = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  const scriptMatch = htmlIndex.match(/<script\s+id=["']pt-client-boot["'][^>]*>([\s\S]*?)<\/script>/i);
  const normalizedBootScript = scriptMatch[1].replace(/\r\n?/g, '\n');
  const expectedBootHash = createHash('sha256').update(normalizedBootScript, 'utf8').digest('base64');

  const rootPage = await rawHttpRequest({
    port: addr.port,
    path: '/',
    headers: ctrlAuth,
  });
  assert.equal(rootPage.status, 200);
  assert.equal(rootPage.headers['x-content-options'] ?? rootPage.headers['x-content-type-options'], 'nosniff');
  assert.equal(rootPage.headers['referrer-policy'], 'no-referrer');
  assert.equal(rootPage.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(rootPage.headers['cache-control'], 'no-store');
  assert.ok(
    String(rootPage.headers['content-security-policy'] || '').includes(`'sha256-${expectedBootHash}'`),
    'CSP must include dynamic SHA-256 hash of pt-client-boot inline script',
  );

  // 7. Clean shutdown with an open keep-alive socket (zero handle leaks)
  const keepAliveSock = await new Promise((resolveSock) => {
    const client = http.request({
      host: '127.0.0.1',
      port: addr.port,
      path: '/_r/api/v1/health',
      headers: { Host: `127.0.0.1:${addr.port}`, Connection: 'keep-alive' },
    });
    client.on('error', () => {
      // Expected once gateway.stop() forcibly tears down active sockets
    });
    client.on('response', (r) => {
      const sock = client.socket;
      sock?.on('error', () => {
        // Expected on forced server stop
      });
      r.resume();
      r.on('end', () => resolveSock(sock));
    });
    client.end();
  });
  assert.ok(keepAliveSock);
  const closedPromise = keepAliveSock.destroyed
    ? Promise.resolve()
    : new Promise((r) => keepAliveSock.once('close', r));
  await gateway.stop();
  await closedPromise;
  assert.equal(gateway.isRunning(), false);
  assert.equal(keepAliveSock.destroyed, true);
});

test('Red-team hardening: P0-1 scope alias bypass, P1-1 auth-before-body & unauth flood, P1-3 CRLF CSP, P2-1/P2-7/P2-8', async (t) => {
  const { tempRoot, stateDir, repoDir, unregDir, coordId, thrConvId } = setupGatewayEnv(t, 'pt-gw-r1-');
  const db = openStoreDb(stateDir);
  const repo2Dir = join(tempRoot, 'registered-repo-2');
  mkdirSync(repo2Dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo2Dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo2Dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo2Dir, stdio: 'ignore' });
  writeFileSync(join(repo2Dir, 'README.md'), '# Repo 2\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repo2Dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo2Dir, stdio: 'ignore' });

  const nowIso = new Date().toISOString();
  const scopeKey1 = normalizeKey(repoDir);
  const scopeKey2 = normalizeKey(repo2Dir);
  upsertCoordinator(db, scopeKey2, {
    key: scopeKey2,
    conversationId: 'coord-gw-registered-2',
    projectId: 'proj-gw-2',
    projectName: 'Gateway Demo 2',
    workspacePath: repo2Dir,
    repoRoot: repo2Dir,
    defaultBranch: 'main',
    title: '[Coordinator] Gateway Demo 2',
    boundAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  upsertThreadInDb(db, {
    threadId: 'thr-proj2-1',
    localId: 'thr-009',
    projectSeq: 1,
    workspaceKey: scopeKey2,
    projectId: 'proj-gw-2',
    coordinatorId: 'coord-gw-registered-2',
    conversationId: 'conv-proj2-thr-1',
    title: 'Project 2 worker',
    engine: 'codex',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  // Create fake pluginRoot with CRLF index.html to test P1-3 end-to-end
  const fakePluginRoot = join(tempRoot, 'fake-plugin');
  mkdirSync(join(fakePluginRoot, 'sidecars', 'threads'), { recursive: true });
  const lfHtml = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'index.html'), 'utf8').replace(/\r\n?/g, '\n');
  const crlfHtml = lfHtml.replace(/\n/g, '\r\n');
  writeFileSync(join(fakePluginRoot, 'sidecars', 'threads', 'index.html'), crlfHtml, 'utf8');
  assert.equal(
    computeBootScriptSha256FromHtml(lfHtml),
    computeBootScriptSha256FromHtml(crlfHtml),
    'CRLF vs LF index.html must produce identical CSP SHA-256 hash',
  );

  // Copy real assets so static page routes work cleanly
  const cssSrc = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
  const appSrc = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
  writeFileSync(join(fakePluginRoot, 'sidecars', 'threads', 'theme.css'), readFileSync(cssSrc));
  writeFileSync(join(fakePluginRoot, 'sidecars', 'threads', 'app.js'), readFileSync(appSrc));

  const ls = await startTrackedMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'mock-ls-csrf';
  resetLsEndpointCache();

  const gateway = createRemoteGateway({
    stateDir,
    pluginRoot: REPO_ROOT,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    unauthRateLimitMax: 25,
    apiV1Deps: {
      probeLsOnline: async () => true,
    },
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const statusInfo = gateway.getStatus();
  assert.equal(statusInfo.headersTimeoutMs, 15_000);
  assert.equal(statusInfo.requestTimeoutMs, 30_000);
  assert.equal(statusInfo.keepAliveTimeoutMs, 10_000);
  assert.equal(statusInfo.maxConnections, 128);

  const pairCtrl = gateway.authStore.createPairingSession({
    hostName: 'LocalHost',
    origin: addr.origin,
    apiRev: 41,
    role: 'control',
  });
  const ctrlRedeem = gateway.authStore.redeemPairing({ pairToken: pairCtrl.pairToken, deviceName: 'Control' });
  const ctrlAuth = { Host: `127.0.0.1:${addr.port}`, Authorization: `Bearer ${ctrlRedeem.token}` };

  const pairRo = gateway.authStore.createPairingSession({
    hostName: 'LocalHost',
    origin: addr.origin,
    apiRev: 41,
    role: 'readonly',
  });
  const roRedeem = gateway.authStore.redeemPairing({ pairToken: pairRo.pairToken, deviceName: 'Readonly' });
  const roAuth = { Host: `127.0.0.1:${addr.port}`, Authorization: `Bearer ${roRedeem.token}` };

  // P0-1: Conflicting workspace/workspacePath and workspaceKey/scopeKey rejected on BOTH /api/init & /api/state (control & readonly)
  for (const [method, path, hdrs, body] of [
    ['POST', '/api/init', { ...ctrlAuth, 'Content-Type': 'application/json' }, { workspacePath: repoDir, workspace: unregDir }],
    ['POST', '/api/init', { ...ctrlAuth, 'Content-Type': 'application/json' }, { workspace: repoDir, workspacePath: repo2Dir }],
    ['POST', '/api/init', { ...ctrlAuth, 'Content-Type': 'application/json' }, { workspaceKey: scopeKey1, scopeKey: scopeKey2 }],
    ['GET', `/api/state?workspace=${encodeURIComponent(unregDir)}&workspacePath=${encodeURIComponent(repoDir)}`, ctrlAuth, null],
    ['GET', `/api/state?workspace=${encodeURIComponent(unregDir)}&workspacePath=${encodeURIComponent(repoDir)}`, roAuth, null],
    ['GET', `/api/state?workspaceKey=${encodeURIComponent(scopeKey1)}&scopeKey=${encodeURIComponent(scopeKey2)}`, roAuth, null],
  ]) {
    const res = await rawHttpRequest({ port: addr.port, method, path, headers: hdrs, body });
    assert.equal(res.status, 403, `Expected 403 alias mismatch for ${method} ${path}`);
    assert.equal(res.json.errorCode, 'forbidden_scope_alias_mismatch');
  }

  // P0-1 canonical alias unification: passing workspacePath with empty workspace unifies both cleanly on POST /api/init
  const unifiedInit = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/init',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: { workspacePath: repoDir, workspace: '' },
  });
  assert.equal(unifiedInit.status, 200);
  assert.equal(unifiedInit.json.ok, true);

  // P2-1: Cross-project threadId rejected even with valid registered workspacePath, plus remote worktreePath rejected
  const crossThrSend = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/thread_send',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: { workspacePath: repoDir, threadId: 'thr-proj2-1', message: 'hi' },
  });
  assert.equal(crossThrSend.status, 403);
  assert.equal(crossThrSend.json.errorCode, 'forbidden_cross_project');

  const crossThrRead = await rawHttpRequest({
    port: addr.port,
    path: `/api/thread_messages?workspace=${encodeURIComponent(repoDir)}&threadId=thr-proj2-1`,
    headers: roAuth,
  });
  assert.equal(crossThrRead.status, 403);
  assert.equal(crossThrRead.json.errorCode, 'forbidden_cross_project');

  const wtPathBlocked = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/dispatch',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: { workspacePath: repoDir, title: 'x', taskPrompt: 'y', worktreePath: 'C:\\evil\\wt' },
  });
  assert.equal(wtPathBlocked.status, 403);
  assert.equal(wtPathBlocked.json.errorCode, 'forbidden_worktree_path');

  // P2-a: String threadIds forms (JSON array string, CSV, single string) normalized & checked cross-project
  for (const crossThreadIdsVal of [
    JSON.stringify(['thr-proj2-1']),
    'thr-gw-1,thr-proj2-1',
    'thr-proj2-1',
  ]) {
    const crossTaskRes = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/api/task_action',
      headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
      body: {
        action: 'create',
        workspacePath: repoDir,
        title: 'Cross-project check',
        threadIds: crossThreadIdsVal,
      },
    });
    assert.equal(
      crossTaskRes.status,
      403,
      `Expected 403 cross-project for string threadIds=${JSON.stringify(crossThreadIdsVal)}`,
    );
    assert.equal(crossTaskRes.json.errorCode, 'forbidden_cross_project');
  }

  const badThreadIdsJson = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/task_action',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: {
      action: 'create',
      workspacePath: repoDir,
      title: 'Malformed JSON threadIds',
      threadIds: '[bad-json',
    },
  });
  assert.equal(badThreadIdsJson.status, 400);
  assert.equal(badThreadIdsJson.json.errorCode, 'invalid_thread_ids');

  const okCsvTaskRes = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/task_action',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: {
      action: 'create',
      workspacePath: repoDir,
      title: 'Normalized CSV threadIds',
      threadIds: 'thr-gw-1, thr-gw-1',
    },
  });
  assert.equal(okCsvTaskRes.status, 200);
  assert.equal(okCsvTaskRes.json.ok, true);
  assert.deepEqual(okCsvTaskRes.json.task?.threadIds, ['thr-gw-1']);

  // P2-8: UNC & Windows device paths rejected before any filesystem access
  for (const unsafePath of [
    '\\\\192.168.1.99\\share\\repo',
    '//evil-smb.local/share/repo',
    '\\\\.\\pipe\\apt-pipe',
    '\\\\?\\C:\\Windows\\System32',
    'file://192.168.1.99/share/repo',
  ]) {
    const res = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/api/init',
      headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
      body: { workspacePath: unsafePath },
    });
    assert.equal(res.status, 403, `Expected 403 for unsafe UNC/device path ${unsafePath}`);
    assert.equal(res.json.errorCode, 'forbidden_unsafe_path');
  }

  // P2-7: Pre-normalization traversal / encoded dots / backslashes rejected directly
  for (const badRawPath of [
    '/%2e%2e/etc/passwd',
    '/api/%2E%2E/secret',
    '/api/%5c../state',
    '/api/../api/state',
  ]) {
    const res = await new Promise((resolvePromise, rejectPromise) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          method: 'GET',
          path: badRawPath,
          headers: ctrlAuth,
          agent: false,
        },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => resolvePromise({ status: r.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', rejectPromise);
      req.end();
    });
    assert.equal(res.status, 400, `Expected 400 for pre-norm traversal URL ${badRawPath}`);
  }

  // P1-1: Auth/role/blocked checks reject BEFORE buffering oversized body, and /auth/redeem caps at REDEEM_MAX_BODY_BYTES (16KB)
  const unauthBig = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/thread_send',
    headers: { Host: `127.0.0.1:${addr.port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(300 * 1024) }),
  });
  assert.equal(unauthBig.status, 401, 'Unauthenticated oversized request must reject 401 before buffering body');

  const roBig = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/thread_send',
    headers: { ...roAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(300 * 1024) }),
  });
  assert.equal(roBig.status, 403, 'Readonly oversized POST must reject 403 before 12MB attach limit');

  const blockedBig = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/api/hot_reload',
    headers: { ...ctrlAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(300 * 1024) }),
  });
  assert.equal(blockedBig.status, 403, 'Hard-blocked route must reject 403 before 256KB body read');

  assert.equal(REDEEM_MAX_BODY_BYTES, 16 * 1024);
  const bigRedeem = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: `127.0.0.1:${addr.port}`,
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'ios',
    },
    body: JSON.stringify({ pairToken: 'x'.repeat(40), pad: 'a'.repeat(20 * 1024) }),
  });
  assert.equal(bigRedeem.status, 413);

  // Also test genuine CRLF index.html served from fakePluginRoot passes CSP hash equality
  const gwCrlf = createRemoteGateway({
    stateDir,
    pluginRoot: fakePluginRoot,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
  });
  const crlfAddr = await gwCrlf.start();
  t.after(() => gwCrlf.stop());
  const crlfRoot = await rawHttpRequest({
    port: crlfAddr.port,
    path: '/',
    headers: { Host: `127.0.0.1:${crlfAddr.port}`, Authorization: `Bearer ${ctrlRedeem.token}` },
  });
  assert.equal(crlfRoot.status, 200);
  const expectedNormalizedCspHash = computeBootScriptSha256FromHtml(lfHtml);
  assert.ok(String(crlfRoot.headers['content-security-policy'] || '').includes(`'sha256-${expectedNormalizedCspHash}'`));

  // P1-1, P2-d & P2-9: Failed/anonymous flood rate limiter skips audit on 429 WITHOUT locking out valid tokens on the same IP
  const auditPath = gwCrlf.auditLogger.getPath();
  const auditBeforeFlood = readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).length;
  let verifyCalls = 0;
  const origVerify = gwCrlf.authStore.verifyDeviceToken;
  const spyGateway = createRemoteGateway({
    stateDir: join(tempRoot, 'flood-state'),
    pluginRoot: REPO_ROOT,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
    unauthRateLimitMax: 2,
    preAuthAuditRateLimitMax: 3,
    authStore: Object.assign(Object.create(gwCrlf.authStore), {
      verifyDeviceToken(...args) {
        verifyCalls += 1;
        return origVerify(...args);
      },
    }),
  });
  mkdirSync(join(tempRoot, 'flood-state'), { recursive: true });
  const floodAddr = await spyGateway.start();
  t.after(() => spyGateway.stop());
  const floodAuditPath = spyGateway.auditLogger.getPath();

  const b1 = await rawHttpRequest({
    port: floodAddr.port,
    path: '/_r/api/v1/summary',
    headers: { Host: `127.0.0.1:${floodAddr.port}`, Authorization: 'Bearer aptr_bad_token_123456789012345678901234' },
  });
  const b2 = await rawHttpRequest({
    port: floodAddr.port,
    path: '/_r/api/v1/summary',
    headers: { Host: `127.0.0.1:${floodAddr.port}`, Authorization: 'Bearer aptr_bad_token_123456789012345678901234' },
  });
  const b3 = await rawHttpRequest({
    port: floodAddr.port,
    path: '/_r/api/v1/summary',
    headers: { Host: `127.0.0.1:${floodAddr.port}`, Authorization: 'Bearer aptr_bad_token_123456789012345678901234' },
  });
  const b4 = await rawHttpRequest({
    port: floodAddr.port,
    path: '/_r/api/v1/summary',
    headers: { Host: `127.0.0.1:${floodAddr.port}` },
  });
  assert.equal(b1.status, 401);
  assert.equal(b2.status, 401);
  assert.equal(b3.status, 429);
  assert.equal(b4.status, 429);
  // Credentialed b1/b2/b3 invoke verifyDeviceToken (3); anonymous b4 is blocked before DB lookup
  assert.equal(verifyCalls, 3);
  const auditCountAfterFlood = readFileSync(floodAuditPath, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(auditCountAfterFlood, 2, '429 unauth/fail drops must not append lines to audit.jsonl');

  // P2-d: A valid Bearer token from the SAME flooded IP still succeeds (200)
  const validSameIp = await rawHttpRequest({
    port: floodAddr.port,
    path: '/_r/api/v1/summary',
    headers: { Host: `127.0.0.1:${floodAddr.port}`, Authorization: `Bearer ${ctrlRedeem.token}` },
  });
  assert.equal(validSameIp.status, 200);

  // P1-A: Pre-auth 4 early-reject branches (invalid_url, forbidden_host, forbidden_origin, query_override_forbidden)
  // are audit-rate-limited cleanly so floods cannot evict audit history
  const auditCountBeforePreAuthFlood = readFileSync(floodAuditPath, 'utf8').trim().split('\n').filter(Boolean).length;
  const preAuthRequests = [
    // round 1 (all 3 written up to preAuthAuditRateLimitMax=3)
    { method: 'GET', path: '/api/../secret', headers: { Host: `127.0.0.1:${floodAddr.port}` }, expectStatus: 400, expectCode: 'invalid_url' },
    { method: 'GET', path: '/_r/api/v1/health', headers: { Host: 'evil-flood.attacker.com' }, expectStatus: 403, expectCode: 'forbidden_host' },
    {
      method: 'POST',
      path: '/api/settings_save',
      headers: { Host: `127.0.0.1:${floodAddr.port}`, Origin: 'https://evil-flood.attacker.com' },
      expectStatus: 403,
      expectCode: 'forbidden_origin',
    },
    // round 2+ (must still return exact 400/403 + errorCode while skipping sync writeAudit)
    {
      method: 'POST',
      path: '/api/settings_save?x=1',
      headers: { Host: `127.0.0.1:${floodAddr.port}` },
      expectStatus: 400,
      expectCode: 'query_override_forbidden',
    },
    { method: 'GET', path: '/api/../secret2', headers: { Host: `127.0.0.1:${floodAddr.port}` }, expectStatus: 400, expectCode: 'invalid_url' },
    { method: 'GET', path: '/_r/api/v1/health', headers: { Host: 'evil2.attacker.com' }, expectStatus: 403, expectCode: 'forbidden_host' },
    {
      method: 'POST',
      path: '/api/settings_save',
      headers: { Host: `127.0.0.1:${floodAddr.port}`, Origin: 'https://evil2.attacker.com' },
      expectStatus: 403,
      expectCode: 'forbidden_origin',
    },
    {
      method: 'POST',
      path: '/api/settings_save?y=2',
      headers: { Host: `127.0.0.1:${floodAddr.port}` },
      expectStatus: 400,
      expectCode: 'query_override_forbidden',
    },
  ];
  for (const spec of preAuthRequests) {
    const r = await rawHttpRequest({
      port: floodAddr.port,
      method: spec.method,
      path: spec.path,
      headers: spec.headers,
    });
    assert.equal(r.status, spec.expectStatus);
    assert.equal(r.json?.errorCode, spec.expectCode);
  }
  const auditCountAfterPreAuthFlood = readFileSync(floodAuditPath, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(
    auditCountAfterPreAuthFlood - auditCountBeforePreAuthFlood,
    3,
    'Pre-auth reject flood audit writes must be strictly capped at preAuthAuditRateLimitMax=3',
  );
  void auditBeforeFlood;
  void coordId;
  void thrConvId;
});

test('R3 P2-NEW-1: IPv6 /64 prefix aggregation, global pre-auth/unauth audit budgets, and suppression rollup', async (t) => {
  // 1. Unit assertions for module-level exported helpers normalizeRateLimitIp & normalizeRemoteThreadIdsInput
  assert.equal(normalizeRateLimitIp('2001:db8:1:2::1'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeRateLimitIp('2001:db8:1:2::ffff'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeRateLimitIp('[2001:db8:1:2:abcd::42]'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeRateLimitIp('2001:db8:1:2::1%eth0'), '2001:0db8:0001:0002::/64');
  assert.equal(normalizeRateLimitIp('2001:db8:1:3::1'), '2001:0db8:0001:0003::/64');
  assert.equal(normalizeRateLimitIp('::ffff:192.168.1.5'), '192.168.1.5');
  assert.equal(normalizeRateLimitIp('::ffff:c0a8:0105'), '192.168.1.5');
  assert.equal(normalizeRateLimitIp('10.0.0.42'), '10.0.0.42');

  const normThreadIds = normalizeRemoteThreadIdsInput(' thr-001 , thr-002, thr-001 ');
  assert.equal(normThreadIds.ok, true);
  assert.deepEqual(normThreadIds.items, ['thr-001', 'thr-002']);

  // 2. HTTP integration over Cloudflare IPv6 /64 rotation + global audit budgets
  const { stateDir } = setupGatewayEnv(t, 'pt-gw-r3-ipv6-');
  const publicOrigin = 'https://edge.example.com';
  let nowMs = 1_780_000_000_000;

  const gateway = createRemoteGateway({
    stateDir,
    pluginRoot: REPO_ROOT,
    host: '127.0.0.1',
    port: 0,
    publicOrigin,
    trustedProxy: 'cloudflare',
    redeemRateLimitMax: 2,
    unauthRateLimitMax: 50,
    preAuthAuditRateLimitMax: 10,
    globalPreAuthAuditMax: 3,
    globalUnauthAuditMax: 4,
    rateLimitWindowMs: 60_000,
    nowFn: () => nowMs,
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());
  const auditPath = gateway.auditLogger.getPath();

  // Pair one valid Bearer device before flood tests
  const pairCtrl = gateway.authStore.createPairingSession({
    hostName: 'EdgeHost',
    origin: publicOrigin,
    apiRev: 41,
    role: 'control',
  });
  const validCtrl = gateway.authStore.redeemPairing({ pairToken: pairCtrl.pairToken, deviceName: 'iPhone' });

  // Same /64 IPv6 interface-ID rotation shares /auth/redeem bucket (max=2) -> 3rd hit with ::cafe gets 429
  for (const ip of ['2001:db8:aa:bb::1', '2001:db8:aa:bb::2']) {
    const r = await rawHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/_r/api/v1/auth/redeem',
      headers: {
        Host: 'edge.example.com',
        Origin: publicOrigin,
        'Content-Type': 'application/json',
        'X-APT-Remote-Client': 'ios',
        'Cf-Connecting-Ip': ip,
      },
      body: { pairToken: 'invalid_pair_token_abcdefghijklmnopqrstuvwxyz' },
    });
    assert.equal(r.status, 401);
  }
  const sameSlash64Third = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: 'edge.example.com',
      Origin: publicOrigin,
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'ios',
      'Cf-Connecting-Ip': '2001:db8:aa:bb::cafe',
    },
    body: { pairToken: 'invalid_pair_token_abcdefghijklmnopqrstuvwxyz' },
  });
  assert.equal(sameSlash64Third.status, 429, 'Different interface ID in same /64 must share rate limit bucket');

  // Different /64 remains independent -> not 429
  const diffSlash64 = await rawHttpRequest({
    port: addr.port,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: {
      Host: 'edge.example.com',
      Origin: publicOrigin,
      'Content-Type': 'application/json',
      'X-APT-Remote-Client': 'ios',
      'Cf-Connecting-Ip': '2001:db8:aa:bc::1',
    },
    body: { pairToken: 'invalid_pair_token_abcdefghijklmnopqrstuvwxyz' },
  });
  assert.equal(diffSlash64.status, 401);

  // Move to fresh window to test pure pre-auth & unauth global audit budgets across rotated /64 prefixes
  nowMs += 65_000;
  // Trigger window flush on one valid authenticated request first
  const seedOk = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/summary',
    headers: { Host: 'edge.example.com', Authorization: `Bearer ${validCtrl.token}` },
  });
  assert.equal(seedOk.status, 200);
  const baseAuditCount = readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).length;

  // Fire 10 pre-auth rejections across 10 DISTINCT /64 IPv6 subnets covering all 4 reject errorCodes
  const preAuthScenarios = [
    { method: 'GET', path: '/api/../bad', headers: { Host: 'edge.example.com' }, status: 400, code: 'invalid_url' },
    { method: 'GET', path: '/_r/api/v1/health', headers: { Host: 'rebinding.evil.com' }, status: 403, code: 'forbidden_host' },
    { method: 'POST', path: '/api/settings_save', headers: { Host: 'edge.example.com', Origin: 'https://evil.com' }, status: 403, code: 'forbidden_origin' },
    { method: 'POST', path: '/api/settings_save?x=1', headers: { Host: 'edge.example.com' }, status: 400, code: 'query_override_forbidden' },
  ];
  for (let i = 0; i < 10; i++) {
    const sc = preAuthScenarios[i % preAuthScenarios.length];
    const res = await rawHttpRequest({
      port: addr.port,
      method: sc.method,
      path: sc.path,
      headers: {
        ...sc.headers,
        'Cf-Connecting-Ip': `2001:db8:1:${(100 + i).toString(16)}::1`,
      },
    });
    assert.equal(res.status, sc.status);
    assert.equal(res.json?.errorCode, sc.code);
  }
  const afterPreAuthLines = readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(
    afterPreAuthLines - baseAuditCount,
    3,
    'Rotated /64 pre-auth flood must be capped strictly at globalPreAuthAuditMax=3',
  );

  // Fire 10 unauthenticated requests across 10 DISTINCT /64 IPv6 subnets
  for (let i = 0; i < 10; i++) {
    const res = await rawHttpRequest({
      port: addr.port,
      path: '/_r/api/v1/summary',
      headers: {
        Host: 'edge.example.com',
        'Cf-Connecting-Ip': `2001:db8:2:${(200 + i).toString(16)}::1`,
      },
    });
    assert.equal(res.status, 401);
  }
  const afterUnauthLines = readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(
    afterUnauthLines - afterPreAuthLines,
    4,
    'Rotated /64 unauth flood must be capped strictly at globalUnauthAuditMax=4',
  );

  // Valid authenticated request is NEVER suppressed by unauth global budget saturation
  const authWhileSaturated = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/summary',
    headers: {
      Host: 'edge.example.com',
      Authorization: `Bearer ${validCtrl.token}`,
      'Cf-Connecting-Ip': '2001:db8:9:9::1',
    },
  });
  assert.equal(authWhileSaturated.status, 200);

  // Advance window and send 1 pre-auth reject + 1 unauth request -> emits suppressed rollup summaries & resumes
  nowMs += 65_000;
  await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/health',
    headers: { Host: 'evil-next-win.com', 'Cf-Connecting-Ip': '2001:db8:3:1::1' },
  });
  await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/summary',
    headers: { Host: 'edge.example.com', 'Cf-Connecting-Ip': '2001:db8:3:2::1' },
  });

  const allAuditEntries = readFileSync(auditPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const preAuthSup = allAuditEntries.find(
    (e) => e.action === 'audit_suppressed' && e.scopeId === 'preauth',
  );
  const unauthSup = allAuditEntries.find(
    (e) => e.action === 'audit_suppressed' && e.scopeId === 'unauth',
  );
  assert.ok(preAuthSup, 'Window rollover must emit preauth audit_suppressed summary');
  assert.equal(preAuthSup.reason, 'suppressed_7');
  assert.ok(unauthSup, 'Window rollover must emit unauth audit_suppressed summary');
  assert.equal(unauthSup.reason, 'suppressed_6');
});

test('Gateway gzip compresses >= 1024-byte JSON & JS assets, skips /files/stream (200/206), HEAD, and small responses, and delivers >= 85% savings with compact=1', async (t) => {
  const { tempRoot, stateDir, repoDir, coordId } = setupGatewayEnv(t, 'pt-gw-gzip-');
  const appDataDir = join(tempRoot, '.gemini', 'antigravity');
  const sampleFilePath = join(repoDir, 'sample-stream.txt');
  writeFileSync(sampleFilePath, 'StreamLine-0123456789\n'.repeat(150), 'utf8');

  const txDir = join(appDataDir, 'brain', coordId, '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  const txEntries = [];
  for (let i = 0; i < 45; i++) {
    txEntries.push({
      step_index: i * 2,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>Turn ${i + 1}: analyze module status and report telemetry payload ${'X'.repeat(120)}</USER_REQUEST>`,
      created_at: new Date(Date.now() - (45 - i) * 4000).toISOString(),
    });
    txEntries.push({
      step_index: i * 2 + 1,
      type: 'PLANNER_RESPONSE',
      content: `Completed step ${i + 1}: verified modules, cache hits, and stream telemetry ${'Y'.repeat(160)}`,
      created_at: new Date(Date.now() - (45 - i) * 4000 + 1000).toISOString(),
    });
  }
  writeFileSync(join(txDir, 'transcript.jsonl'), `${txEntries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  const pair = gateway.authStore.createPairingSession({
    hostName: 'GzipHost',
    origin: addr.origin,
    apiRev: 45,
    role: 'control',
  });
  const authRes = gateway.authStore.redeemPairing({
    pairToken: pair.pairToken,
    deviceName: 'Gzip Test Client',
  });
  const token = authRes.token;
  const baseHeaders = { Host: `127.0.0.1:${addr.port}`, Authorization: `Bearer ${token}` };

  // 1. Small anonymous JSON response (< 1024 bytes) stays uncompressed, while >= 1024-byte authenticated /health compresses cleanly
  const anonHealthGzip = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/health',
    headers: { Host: `127.0.0.1:${addr.port}`, 'Accept-Encoding': 'gzip, deflate' },
  });
  assert.equal(anonHealthGzip.status, 200);
  assert.equal(anonHealthGzip.headers['content-encoding'], undefined, '< 1024-byte anonymous /health must not be gzipped');

  const authHealthGzip = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/health',
    headers: { ...baseHeaders, 'Accept-Encoding': 'gzip, deflate' },
  });
  assert.equal(authHealthGzip.status, 200);
  assert.equal(authHealthGzip.headers['content-encoding'], 'gzip', '>= 1024-byte authenticated /health should be gzipped');
  const authHealthDecoded = JSON.parse(gunzipSync(authHealthGzip.rawBuffer).toString('utf8'));
  assert.equal(authHealthDecoded.ok, true);
  assert.equal(authHealthDecoded.apiRevision, 49);

  // 2. Large coordinator/messages legacy uncompressed vs compact=1 + gzip -> dramatic ~89% savings & lossless roundtrip
  const legacyRaw = await rawHttpRequest({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=90`,
    headers: baseHeaders,
  });
  assert.equal(legacyRaw.status, 200);
  assert.equal(legacyRaw.headers['content-encoding'], undefined);
  assert.ok(legacyRaw.rawBuffer.length > 10_000);

  const compactGzip = await rawHttpRequest({
    port: addr.port,
    path: `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=90&compact=1`,
    headers: { ...baseHeaders, 'Accept-Encoding': 'gzip' },
  });
  assert.equal(compactGzip.status, 200);
  assert.equal(compactGzip.headers['content-encoding'], 'gzip');
  assert.match(String(compactGzip.headers['vary'] || ''), /Accept-Encoding/i);
  assert.equal(Number(compactGzip.headers['content-length']), compactGzip.rawBuffer.length);
  const decompressedJson = JSON.parse(gunzipSync(compactGzip.rawBuffer).toString('utf8'));
  assert.equal(decompressedJson.messages.length, legacyRaw.json.messages.length);
  assert.equal(Object.prototype.hasOwnProperty.call(decompressedJson, 'items'), false);
  const savingsRatio = 1 - compactGzip.rawBuffer.length / legacyRaw.rawBuffer.length;
  t.diagnostic(`coordinator/messages wire bytes: legacy=${legacyRaw.rawBuffer.length}B, compact+gzip=${compactGzip.rawBuffer.length}B, saved=${(savingsRatio * 100).toFixed(2)}%`);
  assert.ok(savingsRatio >= 0.85, `Expected >= 85% wire byte savings with compact=1+gzip, got ${(savingsRatio * 100).toFixed(1)}%`);

  // 3. Static JS asset /_r/shell.js gets gzipped cleanly
  const shellGzip = await rawHttpRequest({
    port: addr.port,
    path: '/_r/shell.js',
    headers: { Host: `127.0.0.1:${addr.port}`, 'Accept-Encoding': 'gzip' },
  });
  assert.equal(shellGzip.status, 200);
  assert.equal(shellGzip.headers['content-encoding'], 'gzip');
  const shellDecoded = gunzipSync(shellGzip.rawBuffer).toString('utf8');
  assert.ok(shellDecoded.includes('loadCoordinatorMessages'));

  // 4. /_r/api/v1/files/stream (HEAD, 200, and 206 Range) NEVER gets gzipped
  const streamPath = `/_r/api/v1/files/stream?coordinatorId=${coordId}&path=${encodeURIComponent(sampleFilePath)}`;
  const streamHead = await rawHttpRequest({
    port: addr.port,
    method: 'HEAD',
    path: streamPath,
    headers: { ...baseHeaders, 'Accept-Encoding': 'gzip' },
  });
  assert.equal(streamHead.status, 200);
  assert.equal(streamHead.headers['content-encoding'], undefined, 'HEAD responses must never include Content-Encoding: gzip');

  const stream200 = await rawHttpRequest({
    port: addr.port,
    path: streamPath,
    headers: { ...baseHeaders, 'Accept-Encoding': 'gzip' },
  });
  assert.equal(stream200.status, 200);
  assert.equal(stream200.headers['content-encoding'], undefined, '/files/stream 200 must never be gzipped');
  assert.ok(stream200.text.startsWith('StreamLine-0123456789'));

  const stream206 = await rawHttpRequest({
    port: addr.port,
    path: streamPath,
    headers: { ...baseHeaders, 'Accept-Encoding': 'gzip', Range: 'bytes=0-31' },
  });
  assert.equal(stream206.status, 206);
  assert.equal(stream206.headers['content-encoding'], undefined, '/files/stream 206 Range must never be gzipped');
  assert.equal(stream206.rawBuffer.length, 32);
});

test('thr-1038 P2-7/P2-9 & thr-1039 P1-1: Accept-Encoding RFC rules (q=0/x-gzip/wildcard), unified Vary, /auth/ BREACH exemption, 204/304, async >=32KB gzip, and static asset cache', async (t) => {
  const { tempRoot, stateDir, coordId } = setupGatewayEnv(t, 'pt-gw-gzip-edge-');
  const appDataDir = join(tempRoot, '.gemini', 'antigravity');
  const txDir = join(appDataDir, 'brain', coordId, '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  const bigEntries = [];
  for (let i = 0; i < 60; i++) {
    bigEntries.push({
      step_index: i * 2,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>Msg ${i}: ${'ABCD1234'.repeat(90)}</USER_REQUEST>`,
      created_at: new Date(Date.now() - (60 - i) * 1000).toISOString(),
    });
    bigEntries.push({
      step_index: i * 2 + 1,
      type: 'PLANNER_RESPONSE',
      content: `Reply ${i}: ${'EFGH5678'.repeat(110)}`,
      created_at: new Date(Date.now() - (60 - i) * 1000 + 500).toISOString(),
    });
  }
  writeFileSync(join(txDir, 'transcript.jsonl'), `${bigEntries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

  const gateway = createRemoteGateway({
    stateDir,
    host: '127.0.0.1',
    port: 0,
    allowInsecureLoopbackHttp: true,
    allowRewrittenLocalHost: true,
  });
  const addr = await gateway.start();
  t.after(() => gateway.stop());

  // Issue >= 25 devices so GET /_r/api/v1/auth/devices exceeds 1024 bytes (to assert BREACH /auth/ exemption!)
  let token = '';
  for (let d = 0; d < 25; d++) {
    const pair = gateway.authStore.createPairingSession({
      hostName: 'AuthBreachHost',
      origin: addr.origin,
      apiRev: 45,
      role: 'control',
    });
    const res = gateway.authStore.redeemPairing({
      pairToken: pair.pairToken,
      deviceName: `BreachGuard-Device-Padding-${String(d).padStart(2, '0')}-ExtraLongLabel`,
    });
    if (d === 0) token = res.token;
  }
  const baseHeaders = { Host: `127.0.0.1:${addr.port}`, Authorization: `Bearer ${token}` };

  // 1. /_r/api/v1/auth/* MUST be excluded from gzip even when payload > 1024B & Accept-Encoding: gzip
  const authDevices = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/auth/devices',
    headers: { ...baseHeaders, 'Accept-Encoding': 'gzip, x-gzip' },
  });
  assert.equal(authDevices.status, 200);
  assert.ok(authDevices.rawBuffer.length >= 2048, 'Test fixture /auth/devices payload must exceed 1024B');
  assert.equal(authDevices.headers['content-encoding'], undefined, '/_r/api/v1/auth/* must NEVER be gzipped (BREACH protection)');

  // 2. Compressible small response (< 1024B) & non-gzip client STILL include Vary: Accept-Encoding
  const anonNoGzip = await rawHttpRequest({
    port: addr.port,
    path: '/_r/api/v1/health',
    headers: { Host: `127.0.0.1:${addr.port}` },
  });
  assert.equal(anonNoGzip.status, 200);
  assert.equal(anonNoGzip.headers['content-encoding'], undefined);
  assert.match(String(anonNoGzip.headers['vary'] || ''), /Accept-Encoding/i, 'Uncompressed compressible JSON must still carry Vary: Accept-Encoding');

  // 3. RFC Accept-Encoding variants: gzip;q=0 rejects, *;q=0 rejects, x-gzip accepts, GZIP uppercase & *;q=0.5 accept
  const msgPath = `/_r/api/v1/coordinator/messages?coordinatorId=${coordId}&limit=120&compact=1`;
  const q0Res = await rawHttpRequest({
    port: addr.port,
    path: msgPath,
    headers: { ...baseHeaders, 'Accept-Encoding': 'gzip;q=0, br' },
  });
  assert.equal(q0Res.status, 200);
  assert.equal(q0Res.headers['content-encoding'], undefined, 'gzip;q=0 must NOT compress');
  assert.match(String(q0Res.headers['vary'] || ''), /Accept-Encoding/i);

  const xgzipRes = await rawHttpRequest({
    port: addr.port,
    path: msgPath,
    headers: { ...baseHeaders, 'Accept-Encoding': 'deflate;q=0.8, x-gzip;q=0.9' },
  });
  assert.equal(xgzipRes.status, 200);
  assert.equal(xgzipRes.headers['content-encoding'], 'gzip', 'x-gzip must trigger gzip');
  assert.equal(JSON.parse(gunzipSync(xgzipRes.rawBuffer).toString('utf8')).messages.length, 120);

  const wildRes = await rawHttpRequest({
    port: addr.port,
    path: msgPath,
    headers: { ...baseHeaders, 'Accept-Encoding': 'identity;q=0.5, *;q=0.1' },
  });
  assert.equal(wildRes.status, 200);
  assert.equal(wildRes.headers['content-encoding'], 'gzip', '*;q=0.1 must trigger gzip');

  // 4. Async >=32KB static /app.js compression & second-hit static cache reuse
  const appJs1 = await rawHttpRequest({
    port: addr.port,
    path: '/app.js',
    headers: { ...baseHeaders, 'Accept-Encoding': 'GZIP' },
  });
  assert.equal(appJs1.status, 200);
  assert.equal(appJs1.headers['content-encoding'], 'gzip');
  const decodedAppJs = gunzipSync(appJs1.rawBuffer).toString('utf8');
  assert.equal(decodedAppJs, readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8'));

  const appJs2 = await rawHttpRequest({
    port: addr.port,
    path: '/app.js',
    headers: { ...baseHeaders, 'Accept-Encoding': 'gzip' },
  });
  assert.equal(appJs2.status, 200);
  assert.equal(appJs2.headers['content-encoding'], 'gzip');
  assert.equal(appJs2.rawBuffer.length, appJs1.rawBuffer.length, 'Cached pre-compressed /app.js must serve identical gzip buffer');

  // 5. Direct helper verification for 204 / 304, custom Vary dedup, and gzip error fail-open fallback to plaintext
  const hugeText = Buffer.from('A'.repeat(4096), 'utf8');
  for (const noBodyStatus of [204, 304]) {
    const hOut = { 'Content-Type': 'text/html; charset=utf-8' };
    const r = await prepareMaybeGzippedResponse(
      { method: 'GET', headers: { 'accept-encoding': 'gzip' } },
      '/index.html',
      noBodyStatus,
      hugeText,
      hOut,
    );
    assert.equal(hOut['Content-Encoding'], undefined, `Status ${noBodyStatus} must never be gzipped`);
    assert.equal(r.gzBuf, null);
  }

  const hFallback = { 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin' };
  const rFail = await prepareMaybeGzippedResponse(
    { method: 'GET', headers: { 'accept-encoding': 'gzip' } },
    '/_r/api/v1/coordinator/messages',
    200,
    hugeText,
    hFallback,
    {
      compressFn: async () => {
        throw new Error('Injected zlib failure');
      },
    },
  );
  assert.equal(hFallback['Content-Encoding'], undefined, 'zlib failure must safely fall back to uncompressed plaintext');
  assert.equal(hFallback['Content-Length'], String(hugeText.length));
  assert.equal(hFallback.Vary, 'Origin, Accept-Encoding', 'Vary must deduplicate and append Accept-Encoding');
  assert.equal(rFail.outBuf.length, hugeText.length);
});
