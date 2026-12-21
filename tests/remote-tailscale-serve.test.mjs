import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { closeStoreDb, openStoreDb } from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import {
  applyManagedTailscaleServe,
  cleanupManagedTailscaleServe,
  extractSafeTailscaleActionUrl,
  getManagedTailscaleServePath,
  parseServeStatusText,
  probeTailscaleEnvironment,
  readManagedTailscaleServeState,
  resolveTailscaleCliPath,
  sanitizeTailscaleActionUrl,
} from '../lib/remote/tailscale-serve.mjs';
import {
  defaultRemoteAccessConfig,
  loadSettings,
  normalizeRemoteAccessConfig,
  resetCoordinatorLiveCache,
  resetStorePerfCaches,
  saveSettings,
  validateRemoteAccessPatchInput,
} from '../lib/store.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function setupIsolatedEnv(t) {
  const tempRoot = makeTestTempDir('pt-ts-serve-');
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
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    APT_FORBID_HOST_TAILSCALE_CLI: process.env.APT_FORBID_HOST_TAILSCALE_CLI,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  process.env.APT_SIDECAR_NO_AUTOSTART = '1';
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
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
      // Ignore gateway shutdown error
    }
    try {
      closeStoreDb(stateDir, { checkpoint: '' });
    } catch {
      // Ignore DB close error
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
          resolvePromise({ status: res.statusCode, headers: res.headers, text, json });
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

test('Tailscale CLI path lookup, test isolation guard, and actionUrl whitelist sanitizer', async (t) => {
  const { stateDir } = setupIsolatedEnv(t);

  // 1. Static path resolution across platforms
  assert.equal(
    resolveTailscaleCliPath({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' },
      existsSyncFn: (p) => p === 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    }),
    'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
  );
  assert.equal(
    resolveTailscaleCliPath({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' },
      existsSyncFn: (p) => p === 'C:\\Users\\Demo\\AppData\\Local\\Tailscale\\tailscale.exe',
    }),
    'C:\\Users\\Demo\\AppData\\Local\\Tailscale\\tailscale.exe',
  );
  assert.equal(
    resolveTailscaleCliPath({
      platform: 'darwin',
      existsSyncFn: (p) => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    }),
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  );
  assert.equal(
    resolveTailscaleCliPath({
      platform: 'linux',
      existsSyncFn: (p) => p === '/usr/bin/tailscale',
    }),
    '/usr/bin/tailscale',
  );
  assert.equal(
    resolveTailscaleCliPath({ platform: 'linux', existsSyncFn: () => false }),
    'tailscale',
  );

  // 2. Test isolation guard: NEVER invokes real host tailscale CLI when APT_FORBID_DEFAULT_HOST_STATE_DIR=1 without mock
  const probeIso = await probeTailscaleEnvironment({ stateDir });
  assert.equal(probeIso.ok, false);
  assert.equal(probeIso.skippedInTestIsolation, true);
  assert.equal(probeIso.errorCode, 'skipped_in_test_isolation');

  const applyIso = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://host.tail8a674a.ts.net',
    stateDir,
  });
  assert.equal(applyIso.ok, false);
  assert.equal(applyIso.skippedInTestIsolation, true);
  assert.equal(applyIso.errorCode, 'skipped_in_test_isolation');

  // Seed managed state file then test cleanup isolation guard
  const ownershipPath = getManagedTailscaleServePath(stateDir);
  mkdirSync(join(stateDir, 'apt-remote'), { recursive: true });
  writeFileSync(
    ownershipPath,
    JSON.stringify({
      managed: true,
      httpsPort: 443,
      localTarget: 'http://127.0.0.1:47821',
      dnsName: 'host.tail8a674a.ts.net',
      publicOrigin: 'https://host.tail8a674a.ts.net',
      updatedAt: new Date().toISOString(),
    }),
    'utf8',
  );
  const cleanupIso = await cleanupManagedTailscaleServe({ stateDir });
  assert.equal(cleanupIso.ok, false);
  assert.equal(cleanupIso.skippedInTestIsolation, true);
  assert.equal(cleanupIso.errorCode, 'skipped_in_test_isolation');
  assert.equal(existsSync(ownershipPath), true);

  // 3. Action URL strict prefix/host sanitizer
  assert.equal(
    sanitizeTailscaleActionUrl('https://login.tailscale.com/admin/dns'),
    'https://login.tailscale.com/admin/dns',
  );
  assert.equal(
    extractSafeTailscaleActionUrl('Enable HTTPS at https://evil.example/phish or https://login.tailscale.com/f/serve?node=123', ''),
    'https://login.tailscale.com/f/serve?node=123',
  );
  for (const badUrl of [
    'https://evil.example/admin/dns',
    'https://login.tailscale.com.evil.com/admin/dns',
    'http://login.tailscale.com/admin/dns',
    'https://user:pass@login.tailscale.com/admin/dns',
    'https://login.tailscale.com:8443/admin/dns',
    'javascript:alert(1)',
  ]) {
    assert.equal(sanitizeTailscaleActionUrl(badUrl, ''), '', `Must reject untrusted actionUrl ${badUrl}`);
    assert.equal(extractSafeTailscaleActionUrl(`Visit ${badUrl}`, ''), '', `Must not extract ${badUrl}`);
  }
});

test('probeTailscaleEnvironment covers Running/free, CertDomains:null, port conflicts, text fallback, already-mapped, offline, missing CLI, and zero secret leaks', async (t) => {
  const { stateDir } = setupIsolatedEnv(t);

  // 1. Running + 443 free + redaction of Peer/Keys/IPs/AuthURL
  const probeFree = await probeTailscaleEnvironment({
    localPort: 47821,
    publicOrigin: '',
    stateDir,
    deps: {
      runTailscale: async (args) => {
        if (args[0] === 'status') {
          return {
            ok: true,
            stdout: JSON.stringify({
              BackendState: 'Running',
              AuthURL: 'https://login.tailscale.com/a/private-auth-token',
              Self: {
                HostName: 'Shawn-PC',
                DNSName: 'shawn-pc.tail8a674a.ts.net.',
                TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::10'],
                PublicKey: 'nodekey:SECRET_SELF_KEY',
              },
              User: { '1': { LoginName: 'secret-user@example.com' } },
              Peer: {
                'nodekey:PEER_SECRET': {
                  HostName: 'SecretPeer',
                  TailscaleIPs: ['100.64.0.99'],
                },
              },
              MagicDNSSuffix: 'tail8a674a.ts.net',
              CertDomains: ['shawn-pc.tail8a674a.ts.net'],
            }),
          };
        }
        return { ok: true, stdout: '{}' };
      },
    },
  });
  assert.equal(probeFree.ok, true);
  assert.equal(probeFree.installed, true);
  assert.equal(probeFree.running, true);
  assert.equal(probeFree.hostName, 'Shawn-PC');
  assert.equal(probeFree.dnsName, 'shawn-pc.tail8a674a.ts.net');
  assert.equal(probeFree.magicDnsSuffix, 'tail8a674a.ts.net');
  assert.equal(probeFree.httpsCertsEnabled, true);
  assert.equal(probeFree.portConflict, false);
  assert.equal(probeFree.alreadyMappedByApt, false);
  assert.equal(probeFree.suggestedPort, 443);
  assert.equal(probeFree.suggestedOrigin, 'https://shawn-pc.tail8a674a.ts.net');
  const serializedProbe = JSON.stringify(probeFree);
  for (const sensitive of ['100.64.0.10', '100.64.0.99', 'SECRET_SELF_KEY', 'PEER_SECRET', 'secret-user@example.com', 'private-auth-token', 'SecretPeer']) {
    assert.equal(serializedProbe.includes(sensitive), false, `Probe output must NOT leak ${sensitive}`);
  }

  // 2. CertDomains: null -> httpsCertsEnabled: false + official admin URL
  const probeNoCerts = await probeTailscaleEnvironment({
    stateDir,
    deps: {
      runTailscale: async (args) => {
        if (args[0] === 'status') {
          return {
            ok: true,
            stdout: JSON.stringify({
              BackendState: 'Running',
              Self: { HostName: 'Work', DNSName: 'work.tail8a674a.ts.net.' },
              CertDomains: null,
            }),
          };
        }
        return { ok: true, stdout: '{}' };
      },
    },
  });
  assert.equal(probeNoCerts.ok, true);
  assert.equal(probeNoCerts.httpsCertsEnabled, false);
  assert.equal(probeNoCerts.httpsCertsAdminUrl, 'https://login.tailscale.com/admin/dns');

  // 3. Port 443 occupied by foreign service -> conflict + suggests :8443; text fallback when --json unsupported
  const probeConflict = await probeTailscaleEnvironment({
    localPort: 47821,
    publicOrigin: 'https://work.tail8a674a.ts.net',
    stateDir,
    deps: {
      runTailscale: async (args) => {
        if (args[0] === 'status') {
          return {
            ok: true,
            stdout: JSON.stringify({
              BackendState: 'Running',
              Self: { HostName: 'Work', DNSName: 'work.tail8a674a.ts.net.' },
              CertDomains: ['work.tail8a674a.ts.net'],
            }),
          };
        }
        if (args[0] === 'serve' && args.includes('--json')) {
          return { ok: false, exitCode: 1, stderr: 'unknown flag: --json' };
        }
        return {
          ok: true,
          stdout: [
            'https://work.tail8a674a.ts.net (tailnet only)',
            '|-- / proxy http://127.0.0.1:3000',
          ].join('\n'),
        };
      },
    },
  });
  assert.equal(probeConflict.ok, true);
  assert.equal(probeConflict.targetHttpsPort, 443);
  assert.equal(probeConflict.portConflict, true);
  assert.equal(probeConflict.existingTarget, 'http://127.0.0.1:3000');
  assert.equal(probeConflict.alreadyMappedByApt, false);
  assert.equal(probeConflict.suggestedPort, 8443);
  assert.equal(probeConflict.suggestedOrigin, 'https://work.tail8a674a.ts.net:8443');

  // 4. Port 443 already cleanly mapped by APT at / -> alreadyMappedByApt: true
  const probeMapped = await probeTailscaleEnvironment({
    localPort: 47821,
    publicOrigin: 'https://work.tail8a674a.ts.net',
    stateDir,
    deps: {
      runTailscale: async (args) => {
        if (args[0] === 'status') {
          return {
            ok: true,
            stdout: JSON.stringify({
              BackendState: 'Running',
              Self: { HostName: 'Work', DNSName: 'work.tail8a674a.ts.net.' },
              CertDomains: ['work.tail8a674a.ts.net'],
            }),
          };
        }
        return {
          ok: true,
          stdout: JSON.stringify({
            TCP: { '443': { HTTPS: true } },
            Web: {
              'work.tail8a674a.ts.net:443': {
                Handlers: { '/': { Proxy: 'http://127.0.0.1:47821' } },
              },
            },
          }),
        };
      },
    },
  });
  assert.equal(probeMapped.ok, true);
  assert.equal(probeMapped.alreadyMappedByApt, true);
  assert.equal(probeMapped.portConflict, false);
  assert.equal(probeMapped.suggestedPort, 443);

  // 5. Stopped / NeedsLogin and Not Installed
  const probeStopped = await probeTailscaleEnvironment({
    stateDir,
    deps: {
      runTailscale: async () => ({
        ok: true,
        stdout: JSON.stringify({ BackendState: 'NeedsLogin' }),
      }),
    },
  });
  assert.equal(probeStopped.ok, true);
  assert.equal(probeStopped.installed, true);
  assert.equal(probeStopped.running, false);
  assert.equal(probeStopped.backendState, 'NeedsLogin');

  const probeMissing = await probeTailscaleEnvironment({
    stateDir,
    deps: {
      runTailscale: async () => ({ ok: false, code: 'ENOENT', notInstalled: true }),
    },
  });
  assert.equal(probeMissing.ok, false);
  assert.equal(probeMissing.installed, false);
  assert.equal(probeMissing.running, false);
  assert.equal(probeMissing.errorCode, 'tailscale_not_installed');

  // 6. P1-2: root Redirect handler pointing to identical target URL is NOT APT-managed
  const probeRedirect = await probeTailscaleEnvironment({
    localPort: 47821,
    publicOrigin: 'https://work.tail8a674a.ts.net',
    stateDir,
    deps: {
      runTailscale: async (args) => {
        if (args[0] === 'status') {
          return {
            ok: true,
            stdout: JSON.stringify({
              BackendState: 'Running',
              Self: { HostName: 'Work', DNSName: 'work.tail8a674a.ts.net.' },
              CertDomains: ['work.tail8a674a.ts.net'],
            }),
          };
        }
        return {
          ok: true,
          stdout: JSON.stringify({
            TCP: { '443': { HTTPS: true } },
            Web: {
              'work.tail8a674a.ts.net:443': {
                Handlers: { '/': { Redirect: 'http://127.0.0.1:47821' } },
              },
            },
          }),
        };
      },
    },
  });
  assert.equal(probeRedirect.ok, true);
  assert.equal(probeRedirect.alreadyMappedByApt, false);
  assert.equal(probeRedirect.portConflict, true);

  // 7. P2-1: text fallback handles IPv6 brackets, http:// schemes, and unknown non-empty handler lines fail-closed
  const parsedEdgeText = parseServeStatusText([
    'https://[fd7a:115c:a1e0::1]:8443 (tailnet only)',
    '|-- / proxy http://127.0.0.1:3001',
    'http://work.tail8a674a.ts.net:8080',
    '|-- / proxy http://127.0.0.1:8081',
    'https://work.tail8a674a.ts.net (tailnet only)',
    '|-- / proxy http://127.0.0.1:47821',
    '|-- /custom some-future-handler http://127.0.0.1:9000',
  ].join('\n'));
  assert.ok(parsedEdgeText.has(8443), 'IPv6 bracket HTTPS port must be parsed');
  assert.ok(parsedEdgeText.has(8080), 'http:// scheme port must be conservatively tracked');
  assert.equal(parsedEdgeText.get(8080).hasHttpScheme, true);
  assert.equal(parsedEdgeText.get(443).hasUnknownRule, true);

  const probeUnknownHandler = await probeTailscaleEnvironment({
    localPort: 47821,
    publicOrigin: 'https://work.tail8a674a.ts.net',
    stateDir,
    deps: {
      runTailscale: async (args) => {
        if (args[0] === 'status') {
          return {
            ok: true,
            stdout: JSON.stringify({
              BackendState: 'Running',
              Self: { HostName: 'Work', DNSName: 'work.tail8a674a.ts.net.' },
              CertDomains: ['work.tail8a674a.ts.net'],
            }),
          };
        }
        if (args[0] === 'serve' && args.includes('--json')) {
          return { ok: false, exitCode: 1, stderr: 'unknown flag: --json' };
        }
        return {
          ok: true,
          stdout: [
            'https://work.tail8a674a.ts.net (tailnet only)',
            '|-- / proxy http://127.0.0.1:47821',
            '|-- /api custom-directive foo',
          ].join('\n'),
        };
      },
    },
  });
  assert.equal(probeUnknownHandler.ok, true);
  assert.equal(probeUnknownHandler.alreadyMappedByApt, false);
  assert.equal(probeUnknownHandler.portConflict, true);
});

test('applyManagedTailscaleServe & cleanupManagedTailscaleServe enforce ownership, fail-closed conflicts, port switch cleanup, and symlink guard', async (t) => {
  const { tempRoot, stateDir } = setupIsolatedEnv(t);
  const calls = [];
  let serveMap = {};
  let certsEnabled = true;

  const mockRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'status') {
      return {
        ok: true,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { HostName: 'Box', DNSName: 'box.tail8a674a.ts.net.' },
          CertDomains: certsEnabled ? ['box.tail8a674a.ts.net'] : null,
        }),
      };
    }
    if (args[0] === 'serve' && args[1] === 'status') {
      return { ok: true, stdout: JSON.stringify(serveMap) };
    }
    if (args[0] === 'serve' && args[1] === '--bg') {
      const httpsFlag = args.find((a) => a.startsWith('--https='));
      const portStr = httpsFlag.split('=')[1];
      const target = args[args.length - 1];
      serveMap.TCP = { ...(serveMap.TCP || {}), [portStr]: { HTTPS: true } };
      serveMap.Web = {
        ...(serveMap.Web || {}),
        [`box.tail8a674a.ts.net:${portStr}`]: { Handlers: { '/': { Proxy: target } } },
      };
      return { ok: true, stdout: '' };
    }
    if (args[0] === 'serve' && args[2] === 'off') {
      const portStr = args[1].split('=')[1];
      if (serveMap.TCP) delete serveMap.TCP[portStr];
      if (serveMap.Web) delete serveMap.Web[`box.tail8a674a.ts.net:${portStr}`];
      return { ok: true, stdout: '' };
    }
    return { ok: false, exitCode: 1, stderr: 'Unexpected args' };
  };

  // 1. Refuse invalid origin / mismatched DNS / non-HTTPS without invoking serve --bg
  const badScheme = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'http://box.tail8a674a.ts.net',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(badScheme.ok, false);
  assert.equal(badScheme.errorCode, 'invalid_public_origin');
  assert.equal(calls.some((c) => c.includes('--bg')), false);

  const mismatchHost = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://evil.tail8a674a.ts.net',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(mismatchHost.ok, false);
  assert.equal(mismatchHost.errorCode, 'tailscale_origin_mismatch');
  assert.equal(calls.some((c) => c.includes('--bg')), false);

  // 2. Refuse when HTTPS certs disabled
  certsEnabled = false;
  const noCertRes = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(noCertRes.ok, false);
  assert.equal(noCertRes.errorCode, 'tailscale_https_certs_disabled');
  assert.equal(noCertRes.actionUrl, 'https://login.tailscale.com/admin/dns');
  assert.equal(calls.some((c) => c.includes('--bg')), false);
  certsEnabled = true;

  // 3. Refuse to overwrite foreign target, multi-subpath, or Funnel on port 443
  serveMap = {
    TCP: { '443': { HTTPS: true } },
    Web: { 'box.tail8a674a.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
  };
  const conflictRes = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.errorCode, 'tailscale_serve_port_conflict');
  assert.equal(conflictRes.existingTarget, 'http://127.0.0.1:3000');
  assert.equal(conflictRes.suggestedPort, 8443);
  assert.equal(conflictRes.suggestedOrigin, 'https://box.tail8a674a.ts.net:8443');
  assert.equal(calls.some((c) => c.includes('--bg')), false);

  // Multi-subpath on 8443 also rejected
  serveMap.TCP['8443'] = { HTTPS: true };
  serveMap.Web['box.tail8a674a.ts.net:8443'] = {
    Handlers: {
      '/': { Proxy: 'http://127.0.0.1:47821' },
      '/other': { Proxy: 'http://127.0.0.1:9999' },
    },
  };
  const multiPathRes = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net:8443',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(multiPathRes.ok, false);
  assert.equal(multiPathRes.errorCode, 'tailscale_serve_port_conflict');
  assert.equal(calls.some((c) => c.includes('--bg')), false);

  // 4. Succeed on free port 9443, then switch to 47822 -> safely turns off 9443 ONLY
  const apply9443 = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net:9443',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(apply9443.ok, true);
  const state9443 = readManagedTailscaleServeState(stateDir);
  assert.equal(state9443?.managed, true);
  assert.equal(state9443?.httpsPort, 9443);
  assert.equal(state9443?.localTarget, 'http://127.0.0.1:47821');

  const apply47822 = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net:47822',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(apply47822.ok, true);
  assert.equal(serveMap.Web['box.tail8a674a.ts.net:9443'], undefined, 'Old APT port 9443 must be turned off');
  assert.equal(
    serveMap.Web['box.tail8a674a.ts.net:47822'].Handlers['/'].Proxy,
    'http://127.0.0.1:47821',
  );
  // Ensure 443 foreign rule was untouched
  assert.equal(serveMap.Web['box.tail8a674a.ts.net:443'].Handlers['/'].Proxy, 'http://127.0.0.1:3000');

  // 5. Cleanup turns off ONLY 47822 (never reset!)
  calls.length = 0;
  const cleanRes = await cleanupManagedTailscaleServe({ stateDir, deps: { runTailscale: mockRunner } });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.cleaned, true);
  assert.equal(calls.some((c) => c.includes('reset')), false);
  assert.equal(calls.some((c) => c.join(' ') === 'serve --https=47822 off'), true);
  assert.equal(readManagedTailscaleServeState(stateDir), null);
  assert.equal(serveMap.Web['box.tail8a674a.ts.net:443'].Handlers['/'].Proxy, 'http://127.0.0.1:3000');

  // 6. If user manually reassigned APT's port to a foreign target, cleanup skips `off` & clears record only
  await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net:47823',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  serveMap.Web['box.tail8a674a.ts.net:47823'].Handlers['/'].Proxy = 'http://127.0.0.1:9000';
  calls.length = 0;
  const skipForeignRes = await cleanupManagedTailscaleServe({ stateDir, deps: { runTailscale: mockRunner } });
  assert.equal(skipForeignRes.ok, true);
  assert.equal(skipForeignRes.cleaned, false);
  assert.equal(skipForeignRes.skippedForeignOwner, true);
  assert.equal(calls.some((c) => c.includes('off')), false, 'Must NEVER turn off foreign-owned port');
  assert.equal(readManagedTailscaleServeState(stateDir), null);
  assert.equal(serveMap.Web['box.tail8a674a.ts.net:47823'].Handlers['/'].Proxy, 'http://127.0.0.1:9000');

  // 7. Reject forged non-login.tailscale.com actionUrl in CLI error output
  const forgedRunner = async (args) => {
    if (args[0] === 'status') {
      return {
        ok: true,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { HostName: 'Box', DNSName: 'box.tail8a674a.ts.net.' },
          CertDomains: ['box.tail8a674a.ts.net'],
        }),
      };
    }
    if (args[0] === 'serve' && args[1] === 'status') return { ok: true, stdout: '{}' };
    return {
      ok: false,
      exitCode: 1,
      stderr: 'To enable serve visit https://evil.example/steal-creds',
    };
  };
  const forgedErrRes = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net',
    stateDir,
    deps: { runTailscale: forgedRunner },
  });
  assert.equal(forgedErrRes.ok, false);
  assert.equal(forgedErrRes.actionUrl, undefined);

  // 8. Symlink rejection on ownership file
  const outsideFile = join(tempRoot, 'outside.json');
  writeFileSync(outsideFile, '{}', 'utf8');
  const ownershipFile = getManagedTailscaleServePath(stateDir);
  try {
    symlinkSync(outsideFile, ownershipFile, 'file');
    assert.throws(() => readManagedTailscaleServeState(stateDir), /symbolic link/i);
  } catch (err) {
    // Windows without Developer Mode may forbid symlink creation with EPERM; skip only symlink creation in that case
    if (err?.code !== 'EPERM') throw err;
  }

  // 9. P1-1: Refuse non-127.0.0.1 bind host (::1 / [::1] / localhost) fail-closed before invoking CLI
  try {
    unlinkSync(ownershipFile);
  } catch {
    // Ignore missing test file
  }
  for (const badHost of ['::1', '[::1]', 'localhost', '0.0.0.0', '']) {
    calls.length = 0;
    const nonIpv4Res = await applyManagedTailscaleServe({
      localHost: badHost,
      localPort: 47821,
      publicOrigin: 'https://box.tail8a674a.ts.net',
      stateDir,
      deps: { runTailscale: mockRunner },
    });
    assert.equal(nonIpv4Res.ok, false);
    assert.equal(nonIpv4Res.errorCode, 'tailscale_serve_requires_ipv4_loopback');
    assert.equal(calls.length, 0);
  }

  // 10. P1-2: Refuse overwriting & cleaning up a Redirect rule sharing exact APT localTarget
  serveMap = {
    TCP: { '443': { HTTPS: true } },
    Web: { 'box.tail8a674a.ts.net:443': { Handlers: { '/': { Redirect: 'http://127.0.0.1:47821' } } } },
  };
  const redirectConflict = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(redirectConflict.ok, false);
  assert.equal(redirectConflict.errorCode, 'tailscale_serve_port_conflict');

  // 11. P1-3: Port switch aborts WITHOUT overwriting ownership if old port cleanup fails
  serveMap = {};
  const initPort9443 = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net:9443',
    stateDir,
    deps: { runTailscale: mockRunner },
  });
  assert.equal(initPort9443.ok, true);
  calls.length = 0;
  const failOldCleanupRunner = async (args) => {
    calls.push(args);
    if (args[0] === 'serve' && args[2] === 'off') {
      return { ok: false, exitCode: 1, stderr: 'Permission denied turning off 9443' };
    }
    return mockRunner(args);
  };
  const failedSwitch = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net:47822',
    stateDir,
    deps: { runTailscale: failOldCleanupRunner },
  });
  assert.equal(failedSwitch.ok, false);
  assert.equal(failedSwitch.uncleanedPort, 9443);
  assert.equal(calls.some((c) => c.includes('--bg')), false, 'Must NOT apply new port if old cleanup failed');
  const preservedState = readManagedTailscaleServeState(stateDir);
  assert.equal(preservedState?.httpsPort, 9443, 'Ownership file must remain at 9443 on old-port cleanup failure');
  await cleanupManagedTailscaleServe({ stateDir, deps: { runTailscale: mockRunner } });

  // 12. P2-3: Strict post-apply verification fails if target port is missing after serve --bg,
  // and CLI error text strips ANSI escapes / control chars and caps length <= 300
  const missingVerifyRunner = async (args) => {
    if (args[0] === 'serve' && args[1] === '--bg') {
      return { ok: true, stdout: '' };
    }
    return mockRunner(args);
  };
  const verifyMissingRes = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net:9443',
    stateDir,
    deps: { runTailscale: missingVerifyRunner },
  });
  assert.equal(verifyMissingRes.ok, false);
  assert.equal(verifyMissingRes.errorCode, 'tailscale_serve_verify_missing_port');
  assert.equal(readManagedTailscaleServeState(stateDir), null);

  const noisyAnsiStderr = `\u001b[31mError:\u001b[0m \u001b]8;;https://login.tailscale.com/f/serve?node=abc\u0007\u001b]8;;\u0007 Enable serve via https://login.tailscale.com/f/serve?node=abc ` + 'x'.repeat(450);
  const ansiRunner = async (args) => {
    if (args[0] === 'serve' && args[1] === '--bg') {
      return { ok: false, exitCode: 1, stderr: noisyAnsiStderr };
    }
    return mockRunner(args);
  };
  const ansiErrRes = await applyManagedTailscaleServe({
    localPort: 47821,
    publicOrigin: 'https://box.tail8a674a.ts.net:9443',
    stateDir,
    deps: { runTailscale: ansiRunner },
  });
  assert.equal(ansiErrRes.ok, false);
  assert.equal(ansiErrRes.actionUrl, 'https://login.tailscale.com/f/serve?node=abc');
  assert.ok(ansiErrRes.error.length <= 300);
  assert.equal(/[\u0000-\u001f\u007f]/.test(ansiErrRes.error), false);
});

test('Sidecar integration: zero static import, probe host-only/remote 403, fail-closed rollback, unchanged skip, disable/proxy-switch/reset cleanup, exit persistence', async (t) => {
  const { geminiDir, appDataDir, stateDir } = setupIsolatedEnv(t);
  openStoreDb(stateDir);

  // 1. Default-closed zero static import / zero module load for tailscale-serve.mjs
  const probeImportScript = `
    import { readFileSync } from 'node:fs';
    import { registerThreadsRoutes } from './sidecars/threads/main.mjs';
    const apis = new Map();
    const app = { api: (p, fn, m = 'POST') => apis.set(m + ' ' + p, fn), page: () => {} };
    registerThreadsRoutes(app, { disableLegacyGetWriteFallback: true });
    const status = await apis.get('GET /api/remote_access_status')({}, { method: 'GET' });
    const srcMain = readFileSync('./sidecars/threads/main.mjs', 'utf8');
    console.log(JSON.stringify({
      ok: status.ok,
      managed: status.managedTailscaleServe,
      hasStaticTsImport: /^\\s*import\\s+[^;]*tailscale-serve/m.test(srcMain),
      loadedTsCount: process.moduleLoadList.filter((s) => s.includes('tailscale-serve')).length,
    }));
  `;
  const importOut = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', probeImportScript], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        APT_SIDECAR_NO_AUTOSTART: '1',
      },
      encoding: 'utf8',
    }).trim(),
  );
  assert.equal(importOut.ok, true);
  assert.equal(importOut.managed, null);
  assert.equal(importOut.hasStaticTsImport, false);
  assert.equal(importOut.loadedTsCount, 0);

  // 2. store.mjs schema & validation for autoManageTailscaleServe
  assert.equal(defaultRemoteAccessConfig().autoManageTailscaleServe, false);
  assert.equal(normalizeRemoteAccessConfig({ enabled: true }).autoManageTailscaleServe, false);
  assert.equal(
    validateRemoteAccessPatchInput({ autoManageTailscaleServe: 'yes' }).ok,
    false,
  );
  assert.equal(
    validateRemoteAccessPatchInput({ autoManageTailscaleServe: true }).value.autoManageTailscaleServe,
    true,
  );

  // 3. Full Sidecar route & lifecycle integration with mock tailscaleRunner
  const tsCalls = [];
  let serveRules = {
    TCP: { '443': { HTTPS: true } },
    Web: { 'mac.tail8a674a.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
  };
  const tailscaleRunner = async (args) => {
    tsCalls.push(args);
    if (args[0] === 'status') {
      return {
        ok: true,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { HostName: 'Mac', DNSName: 'mac.tail8a674a.ts.net.' },
          CertDomains: ['mac.tail8a674a.ts.net'],
        }),
      };
    }
    if (args[0] === 'serve' && args[1] === 'status') {
      return { ok: true, stdout: JSON.stringify(serveRules) };
    }
    if (args[0] === 'serve' && args[1] === '--bg') {
      const portStr = args.find((a) => a.startsWith('--https=')).split('=')[1];
      const target = args[args.length - 1];
      serveRules.TCP = { ...(serveRules.TCP || {}), [portStr]: { HTTPS: true } };
      serveRules.Web = {
        ...(serveRules.Web || {}),
        [`mac.tail8a674a.ts.net:${portStr}`]: { Handlers: { '/': { Proxy: target } } },
      };
      return { ok: true, stdout: '' };
    }
    if (args[0] === 'serve' && args[2] === 'off') {
      const portStr = args[1].split('=')[1];
      if (serveRules.TCP) delete serveRules.TCP[portStr];
      if (serveRules.Web) delete serveRules.Web[`mac.tail8a674a.ts.net:${portStr}`];
      return { ok: true, stdout: '' };
    }
    return { ok: false, exitCode: 1, stderr: 'unknown command' };
  };

  const mainMod = await import('../sidecars/threads/main.mjs');
  const { app, handlers, invoke } = createHarnessApp();
  mainMod.registerThreadsRoutes(app, {
    disableLegacyGetWriteFallback: true,
    tailscaleRunner,
  });
  assert.ok(handlers.has('GET /api/remote_access_tailscale_probe'));
  assert.equal(handlers.has('POST /api/remote_access_tailscale_probe'), false);
  assert.equal(handlers.has('GET /api/remote_access_tailscale_probe_get'), false);

  // Host probe works & reflects conflict on 443 -> suggests :8443
  const hostProbe = await invoke('GET', '/api/remote_access_tailscale_probe', {
    port: '47821',
    publicOrigin: 'https://mac.tail8a674a.ts.net',
  });
  assert.equal(hostProbe.ok, true);
  assert.equal(hostProbe.probe.portConflict, true);
  assert.equal(hostProbe.probe.suggestedPort, 8443);
  assert.equal(hostProbe.probe.suggestedOrigin, 'https://mac.tail8a674a.ts.net:8443');

  // Fail-closed rollback when enabling on conflicted 443
  const failSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      publicOrigin: 'https://mac.tail8a674a.ts.net',
      trustedProxy: 'tailscale',
      allowRewrittenLocalHost: true,
      autoManageTailscaleServe: true,
      hostName: 'Mac',
    },
  });
  assert.equal(failSave.ok, false);
  assert.equal(failSave.statusCode, 400);
  assert.equal(failSave.errorCode, 'tailscale_serve_port_conflict');
  assert.equal(failSave.suggestedOrigin, 'https://mac.tail8a674a.ts.net:8443');
  assert.equal(failSave.config.enabled, false);
  assert.equal(failSave.config.autoManageTailscaleServe, true);
  assert.equal(failSave.config.publicOrigin, 'https://mac.tail8a674a.ts.net');
  assert.equal(failSave.runtime.running, false);
  assert.equal(loadSettings().remoteAccess.enabled, false);
  assert.equal(loadSettings().remoteAccess.autoManageTailscaleServe, true);

  // Succeed on suggested :8443
  tsCalls.length = 0;
  const okSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      publicOrigin: 'https://mac.tail8a674a.ts.net:8443',
      trustedProxy: 'tailscale',
      allowRewrittenLocalHost: true,
      autoManageTailscaleServe: true,
      hostName: 'Mac',
    },
  });
  assert.equal(okSave.ok, true);
  assert.equal(okSave.config.enabled, true);
  assert.equal(okSave.runtime.running, true);
  const boundPort = okSave.runtime.port;
  assert.ok(boundPort >= 1024);
  assert.equal(okSave.managedTailscaleServe?.managed, true);
  assert.equal(okSave.managedTailscaleServe?.httpsPort, 8443);
  assert.equal(okSave.managedTailscaleServe?.localTarget, `http://127.0.0.1:${boundPort}`);
  assert.equal(
    tsCalls.some((c) => c.join(' ') === `serve --bg --https=8443 http://127.0.0.1:${boundPort}`),
    true,
  );

  // GET /api/remote_access_status reports managedTailscaleServe WITHOUT spawning tailscale CLI
  tsCalls.length = 0;
  const statusRes = await invoke('GET', '/api/remote_access_status');
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.managedTailscaleServe?.managed, true);
  assert.equal(statusRes.managedTailscaleServe?.httpsPort, 8443);
  assert.equal(tsCalls.length, 0, 'GET /api/remote_access_status must not spawn tailscale CLI');

  // Saving unchanged config skips gateway restart and skips CLI
  const sameSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: okSave.config,
  });
  assert.equal(sameSave.ok, true);
  assert.equal(tsCalls.length, 0, 'Unchanged remote_access_save must skip tailscale CLI');

  // Remote gateway MUST block GET /api/remote_access_tailscale_probe & autoManageTailscaleServe settings_save with 403
  const pairCtrl = await invoke('POST', '/api/remote_access_pair', { role: 'control' });
  const pairRo = await invoke('POST', '/api/remote_access_pair', { role: 'readonly' });
  const ctrlRedeem = await httpRequest({
    port: boundPort,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: { 'Content-Type': 'application/json', 'X-APT-Remote-Client': 'ios' },
    body: { pairToken: decodeURIComponent(pairCtrl.pairUrl.split('#p=')[1]), deviceName: 'iOS Ctrl' },
  });
  const roRedeem = await httpRequest({
    port: boundPort,
    method: 'POST',
    path: '/_r/api/v1/auth/redeem',
    headers: { 'Content-Type': 'application/json', 'X-APT-Remote-Client': 'ios' },
    body: { pairToken: decodeURIComponent(pairRo.pairUrl.split('#p=')[1]), deviceName: 'iOS RO' },
  });
  for (const tok of [ctrlRedeem.json.token, roRedeem.json.token]) {
    const blockedProbe = await httpRequest({
      port: boundPort,
      path: '/api/remote_access_tailscale_probe',
      headers: { Authorization: `Bearer ${tok}` },
    });
    assert.equal(blockedProbe.status, 403);
    const blockedSettings = await httpRequest({
      port: boundPort,
      method: 'POST',
      path: '/api/settings_save',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: { scope: 'global', remoteAccess: { autoManageTailscaleServe: false } },
    });
    assert.equal(blockedSettings.status, 403);
  }

  // Unchecking autoManageTailscaleServe cleans up managed mapping
  tsCalls.length = 0;
  const uncheckSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: { ...okSave.config, autoManageTailscaleServe: false },
  });
  assert.equal(uncheckSave.ok, true);
  assert.equal(uncheckSave.managedTailscaleServe, null);
  assert.equal(tsCalls.some((c) => c.join(' ') === 'serve --https=8443 off'), true);

  // Re-enable, then switch trustedProxy away from tailscale -> cleans up managed mapping
  await invoke('POST', '/api/remote_access_save', {
    remoteAccess: { ...okSave.config, autoManageTailscaleServe: true },
  });
  tsCalls.length = 0;
  const switchProxySave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: { ...okSave.config, trustedProxy: 'cloudflare', autoManageTailscaleServe: true },
  });
  assert.equal(switchProxySave.ok, true);
  assert.equal(switchProxySave.managedTailscaleServe, null);
  assert.equal(tsCalls.some((c) => c.join(' ') === 'serve --https=8443 off'), true);

  // Re-enable on tailscale, then test explicit disable via remote_access_save cleans up Serve mapping
  await invoke('POST', '/api/remote_access_save', {
    remoteAccess: { ...okSave.config, trustedProxy: 'tailscale', autoManageTailscaleServe: true },
  });
  tsCalls.length = 0;
  const disableSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: { enabled: false },
  });
  assert.equal(disableSave.ok, true);
  assert.equal(disableSave.config.enabled, false);
  assert.equal(disableSave.managedTailscaleServe, null);
  assert.equal(tsCalls.some((c) => c.join(' ') === 'serve --https=8443 off'), true);

  // Test /api/settings_save rollback on failed Serve enable (port 443 conflict)
  tsCalls.length = 0;
  const settingsFail = await invoke('POST', '/api/settings_save', {
    scope: 'global',
    remoteAccess: {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      publicOrigin: 'https://mac.tail8a674a.ts.net',
      trustedProxy: 'tailscale',
      allowRewrittenLocalHost: true,
      autoManageTailscaleServe: true,
      hostName: 'Mac',
    },
  });
  assert.equal(settingsFail.ok, false);
  assert.equal(settingsFail.errorCode, 'tailscale_serve_port_conflict');
  assert.equal(settingsFail.suggestedOrigin, 'https://mac.tail8a674a.ts.net:8443');
  assert.equal(loadSettings().remoteAccess.enabled, false);

  // Re-enable on tailscale, then verify stopRemoteGateway() (process exit / hot reload) does NOT clean mapping
  const reEnableSave = await invoke('POST', '/api/remote_access_save', {
    remoteAccess: { ...okSave.config, trustedProxy: 'tailscale', autoManageTailscaleServe: true },
  });
  assert.equal(reEnableSave.ok, true);
  const reBoundPort = reEnableSave.runtime.port;
  tsCalls.length = 0;
  await mainMod.stopRemoteGateway();
  assert.equal(await checkPortClosed(reBoundPort), true);
  assert.equal(tsCalls.length, 0, 'Process exit / stopRemoteGateway must NOT tear down Tailscale Serve');
  assert.ok(readManagedTailscaleServeState(stateDir), 'Ownership state survives gateway stop');

  // Reset remote_access via /api/settings_save cleans up persisted Serve mapping
  const resetRes = await invoke('POST', '/api/settings_save', {
    scope: 'global',
    reset: true,
    section: 'remote_access',
  });
  assert.equal(resetRes.ok, true);
  assert.equal(tsCalls.some((c) => c.join(' ') === 'serve --https=8443 off'), true);
  assert.equal(readManagedTailscaleServeState(stateDir), null);

  // P1-1 Sidecar: Refuse non-127.0.0.1 bind host (::1 & localhost) with fail-closed rollback
  for (const nonIpv4Host of ['::1', 'localhost']) {
    tsCalls.length = 0;
    const ipv6Fail = await invoke('POST', '/api/remote_access_save', {
      remoteAccess: {
        enabled: true,
        host: nonIpv4Host,
        port: 0,
        publicOrigin: 'https://mac.tail8a674a.ts.net:8443',
        trustedProxy: 'tailscale',
        allowRewrittenLocalHost: true,
        autoManageTailscaleServe: true,
        hostName: 'Mac',
      },
    });
    assert.equal(ipv6Fail.ok, false);
    assert.equal(ipv6Fail.statusCode, 400);
    assert.equal(ipv6Fail.errorCode, 'tailscale_serve_requires_ipv4_loopback');
    assert.equal(ipv6Fail.config.enabled, false);
    assert.equal(loadSettings().remoteAccess.enabled, false);
    assert.equal(tsCalls.some((c) => c.includes('--bg')), false);
  }
});

test('Frontend UI VM & static hygiene: Tailscale Serve Assistant, 3-locale symmetry, reqSeq race guard, actionUrl whitelist, and no innerHTML', async () => {
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  const appSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
  const htmlSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  const cssSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'theme.css'), 'utf8');

  assert.match(mainSrc, /const SERVER_API_REVISION = 47;/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 47;/);
  const capsMatch = mainSrc.match(/const SERVER_CAPABILITIES = \[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const capItems = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(capItems.length, 58);
  assert.ok(capItems.includes("'remote_access_tailscale_serve'"));
  assert.ok(capItems.includes("'remote_access_client_diagnostics'"));
  assert.ok(capItems.includes("'update_dismiss_and_fallback'"));
  assert.equal(capItems[capItems.length - 1], "'controlled_sidecar_restart'");
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 63);
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/remote/tailscale-serve.mjs'));

  const strippedCss = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((strippedCss.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*all\b/i.test(strippedCss), false);
  assert.equal(/[\u00B7\u25C6]/.test(appSrc), false);
  assert.equal(/[\u00B7\u25C6]/.test(htmlSrc), false);
  assert.equal(/[\u00B7\u25C6]/.test(cssSrc), false);

  for (const id of [
    'remote-tailscale-assist',
    'lbl-remote-ts-title',
    'remote-ts-badge',
    'btn-remote-tailscale-probe',
    'remote-ts-summary',
    'remote-ts-actions',
    'set-remote-auto-ts-serve',
    'remote-ts-managed-summary',
    'remote-ts-host-note',
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `index.html missing #${id}`);
  }

  const i18nStart = appSrc.indexOf('const I18N = {');
  const i18nEnd = appSrc.indexOf('\n  };', i18nStart);
  const i18nSource = appSrc.slice(i18nStart, i18nEnd + 5);
  const i18nObj = vm.runInNewContext(`(${appSrc.slice(i18nStart + 'const I18N = '.length, i18nEnd + 4)})`);
  const enKeys = Object.keys(i18nObj.en).sort();
  assert.deepEqual(Object.keys(i18nObj['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nObj['zh-TW']).sort(), enKeys);
  assert.ok(enKeys.includes('remoteTsAssistTitle'));
  assert.ok(enKeys.includes('remoteTsAutoManageLabel'));

  const extractFn = (name) => {
    let start = appSrc.indexOf(`async function ${name}(`);
    if (start === -1) start = appSrc.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `Expected ${name} in app.js`);
    const bodyStart = appSrc.indexOf('{', appSrc.indexOf(')', start));
    let depth = 0;
    for (let i = bodyStart; i < appSrc.length; i++) {
      if (appSrc[i] === '{') depth++;
      else if (appSrc[i] === '}') {
        depth--;
        if (depth === 0) return appSrc.slice(start, i + 1);
      }
    }
    throw new Error(`Unclosed ${name}`);
  };

  for (const fnName of ['renderRemoteTailscaleAssist', 'setRemoteAccessCardError']) {
    const fnSrc = extractFn(fnName);
    assert.equal(fnSrc.includes('innerHTML'), false, `${fnName} must never use innerHTML`);
  }
  const probeFnSrc = extractFn('probeRemoteTailscale');
  assert.match(probeFnSrc, /buildScopePayload\s*\([^)]*stripUnmatchedHostConv\s*:\s*true/);

  const makeMockEl = (tag = 'div') => {
    const classes = new Set();
    const listeners = {};
    const children = [];
    const attrs = {};
    let _text = '';
    return {
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      type: tag === 'input' ? 'checkbox' : '',
      children,
      options: [{ value: 'none', textContent: '' }, { value: 'tailscale', textContent: '' }, { value: 'cloudflare', textContent: '' }],
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, f) => (f === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => attrs[k],
      appendChild: (c) => { children.push(c); return c; },
      addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
      trigger: async (t, evt = {}) => {
        for (const fn of listeners[t] || []) await fn(evt);
      },
      get textContent() { return _text; },
      set textContent(v) {
        _text = String(v ?? '');
        if (_text === '') children.length = 0;
      },
      _classes: classes,
      _listeners: listeners,
    };
  };

  const els = new Map([
    ['settings-remote-access-card', makeMockEl('div')],
    ['lbl-remote-access-title', makeMockEl('span')],
    ['lbl-remote-access-desc', makeMockEl('p')],
    ['remote-access-status-pill', makeMockEl('span')],
    ['remote-access-enabled', makeMockEl('input')],
    ['lbl-remote-security-note', makeMockEl('span')],
    ['remote-access-public-origin', makeMockEl('input')],
    ['lbl-remote-public-origin', makeMockEl('span')],
    ['remote-access-trusted-proxy', makeMockEl('select')],
    ['lbl-remote-trusted-proxy', makeMockEl('span')],
    ['remote-access-port', makeMockEl('input')],
    ['lbl-remote-port', makeMockEl('span')],
    ['remote-access-host-name', makeMockEl('input')],
    ['lbl-remote-host-name', makeMockEl('span')],
    ['lbl-remote-advanced-summary', makeMockEl('summary')],
    ['remote-access-bind-host', makeMockEl('input')],
    ['lbl-remote-bind-host', makeMockEl('span')],
    ['lbl-remote-allow-loopback-http', makeMockEl('span')],
    ['remote-access-allow-rewritten-host', makeMockEl('input')],
    ['lbl-remote-allow-rewritten-host', makeMockEl('span')],
    ['remote-access-allow-untrusted-proxy', makeMockEl('input')],
    ['lbl-remote-allow-untrusted-proxy', makeMockEl('span')],
    ['remote-access-allow-loopback-http', makeMockEl('input')],
    ['remote-tailscale-assist', makeMockEl('div')],
    ['lbl-remote-ts-title', makeMockEl('span')],
    ['remote-ts-badge', makeMockEl('span')],
    ['btn-remote-tailscale-probe', makeMockEl('button')],
    ['remote-ts-summary', makeMockEl('div')],
    ['remote-ts-actions', makeMockEl('div')],
    ['set-remote-auto-ts-serve', makeMockEl('input')],
    ['lbl-remote-auto-ts-serve', makeMockEl('span')],
    ['remote-ts-managed-summary', makeMockEl('div')],
    ['remote-ts-host-note', makeMockEl('div')],
    ['remote-access-err', makeMockEl('div')],
    ['btn-remote-access-save', makeMockEl('button')],
    ['remote-access-pair-role', makeMockEl('select')],
    ['remote-access-pair-shortcode', makeMockEl('input')],
    ['lbl-remote-pair-shortcode', makeMockEl('span')],
    ['btn-remote-access-pair', makeMockEl('button')],
    ['remote-access-status-msg', makeMockEl('span')],
    ['lbl-remote-devices-title', makeMockEl('span')],
    ['btn-remote-access-refresh-devices', makeMockEl('button')],
    ['btn-remote-access-revoke-all', makeMockEl('button')],
    ['remote-access-devices-empty', makeMockEl('div')],
    ['remote-access-devices-list', makeMockEl('div')],
  ]);
  els.get('remote-access-port').value = '47821';
  els.get('remote-access-trusted-proxy').value = 'none';

  let probeCallCount = 0;
  let deferredFirstProbe = null;
  let nextSavePayload = null;
  const probeUrls = [];

  const mockDoc = {
    getElementById: (id) => els.get(id) || null,
    createElement: (tag) => makeMockEl(tag),
  };

  const sandbox = {
    document: mockDoc,
    window: {
      sidecar: {
        fetch: async (url, init) => {
          if (url.startsWith('/api/remote_access_tailscale_probe')) {
            probeUrls.push(url);
            probeCallCount++;
            const callIdx = probeCallCount;
            if (callIdx === 1 && deferredFirstProbe === 'DEFER') {
              return new Promise((resolve) => {
                deferredFirstProbe = (probeObj) =>
                  resolve({ ok: true, status: 200, json: async () => ({ ok: true, probe: probeObj }) });
              });
            }
            if (url.includes('8443')) {
              return {
                ok: true,
                status: 200,
                json: async () => ({
                  ok: true,
                  probe: {
                    ok: true,
                    installed: true,
                    running: true,
                    hostName: 'DemoPC',
                    dnsName: 'demopc.tail8a674a.ts.net',
                    httpsCertsEnabled: true,
                    portConflict: false,
                    alreadyMappedByApt: false,
                    suggestedPort: 8443,
                    suggestedOrigin: 'https://demopc.tail8a674a.ts.net:8443',
                  },
                }),
              };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                probe: {
                  ok: true,
                  installed: true,
                  running: true,
                  hostName: 'DemoPC',
                  dnsName: 'demopc.tail8a674a.ts.net',
                  httpsCertsEnabled: true,
                  portConflict: true,
                  existingTarget: 'http://127.0.0.1:3000',
                  alreadyMappedByApt: false,
                  suggestedPort: 8443,
                  suggestedOrigin: 'https://demopc.tail8a674a.ts.net:8443',
                },
              }),
            };
          }
          if (url === '/api/remote_access_save') {
            return {
              ok: false,
              status: 400,
              json: async () => nextSavePayload,
            };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
      },
    },
    AbortController,
    URL,
    URLSearchParams,
    Set,
    Array,
    Object,
    String,
    Boolean,
    Number,
    Math,
    Date,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;

  const vmCode = `
    ${i18nSource}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    let settingsScope = 'global';
    const serverCapabilities = new Set(['remote_access_gateway', 'remote_access_tailscale_serve']);
    const buildScopePayload = (extra = {}) => ({ workspace: '/repo/demo', workspaceKey: 'key-demo', ...extra });
    const elRemoteAccessCard = document.getElementById('settings-remote-access-card');
    const elRemoteAccessTitle = document.getElementById('lbl-remote-access-title');
    const elRemoteAccessDesc = document.getElementById('lbl-remote-access-desc');
    const elRemoteAccessStatusPill = document.getElementById('remote-access-status-pill');
    const elRemoteAccessEnabled = document.getElementById('remote-access-enabled');
    const elRemoteAccessSecurityNote = document.getElementById('lbl-remote-security-note');
    const elRemoteAccessPublicOrigin = document.getElementById('remote-access-public-origin');
    const elLblRemotePublicOrigin = document.getElementById('lbl-remote-public-origin');
    const elRemoteAccessTrustedProxy = document.getElementById('remote-access-trusted-proxy');
    const elLblRemoteTrustedProxy = document.getElementById('lbl-remote-trusted-proxy');
    const elRemoteAccessPort = document.getElementById('remote-access-port');
    const elLblRemotePort = document.getElementById('lbl-remote-port');
    const elRemoteAccessHostName = document.getElementById('remote-access-host-name');
    const elLblRemoteHostName = document.getElementById('lbl-remote-host-name');
    const elLblRemoteAdvSummary = document.getElementById('lbl-remote-advanced-summary');
    const elRemoteAccessBindHost = document.getElementById('remote-access-bind-host');
    const elLblRemoteBindHost = document.getElementById('lbl-remote-bind-host');
    const elRemoteAccessAllowLoopbackHttp = document.getElementById('remote-access-allow-loopback-http');
    const elLblRemoteAllowLoopbackHttp = document.getElementById('lbl-remote-allow-loopback-http');
    const elRemoteAccessAllowRewrittenHost = document.getElementById('remote-access-allow-rewritten-host');
    const elLblRemoteAllowRewrittenHost = document.getElementById('lbl-remote-allow-rewritten-host');
    const elRemoteAccessAllowUntrustedProxy = document.getElementById('remote-access-allow-untrusted-proxy');
    const elLblRemoteAllowUntrustedProxy = document.getElementById('lbl-remote-allow-untrusted-proxy');
    const elRemoteTsAssist = document.getElementById('remote-tailscale-assist');
    const elLblRemoteTsTitle = document.getElementById('lbl-remote-ts-title');
    const elRemoteTsBadge = document.getElementById('remote-ts-badge');
    const elBtnRemoteTsProbe = document.getElementById('btn-remote-tailscale-probe');
    const elRemoteTsSummary = document.getElementById('remote-ts-summary');
    const elRemoteTsActions = document.getElementById('remote-ts-actions');
    const elRemoteAutoTsServe = document.getElementById('set-remote-auto-ts-serve');
    const elLblRemoteAutoTsServe = document.getElementById('lbl-remote-auto-ts-serve');
    const elRemoteTsManagedSummary = document.getElementById('remote-ts-managed-summary');
    const elRemoteTsHostNote = document.getElementById('remote-ts-host-note');
    const elRemoteAccessErr = document.getElementById('remote-access-err');
    const elBtnRemoteAccessSave = document.getElementById('btn-remote-access-save');
    const elRemoteAccessPairRole = document.getElementById('remote-access-pair-role');
    const elRemoteAccessPairShortCode = document.getElementById('remote-access-pair-shortcode');
    const elLblRemotePairShortCode = document.getElementById('lbl-remote-pair-shortcode');
    const elBtnRemoteAccessPair = document.getElementById('btn-remote-access-pair');
    const elRemoteAccessStatusMsg = document.getElementById('remote-access-status-msg');
    const elLblRemoteDevicesTitle = document.getElementById('lbl-remote-devices-title');
    const elBtnRemoteAccessRefreshDevices = document.getElementById('btn-remote-access-refresh-devices');
    const elBtnRemoteAccessRevokeAll = document.getElementById('btn-remote-access-revoke-all');
    const elRemoteAccessDevicesEmpty = document.getElementById('remote-access-devices-empty');
    const elRemoteAccessDevicesList = document.getElementById('remote-access-devices-list');
    let remoteAccessStatusData = { config: { enabled: false, trustedProxy: 'none', autoManageTailscaleServe: false }, runtime: {}, managedTailscaleServe: null };
    let remoteAccessDevicesData = [];
    let remoteAccessDirtyByUser = false;
    let remoteAccessSaving = false;
    let remoteAccessPairingLoading = false;
    let remoteAccessStatusToastTimer = null;
    let remoteTailscaleProbeData = null;
    let remoteTailscaleProbeLoading = false;
    let remoteTailscaleProbeReqSeq = 0;
    let remoteTailscaleLastError = '';
    let remoteRewrittenHostTouchedByUser = false;
    const openRemoteAccessPairModal = () => {};
    const loadRemoteAccessSettingsData = () => {};
    const openRevokeAllRemoteDevicesModal = () => {};
    const elBtnModalPairTabIos = null;
    const elBtnModalPairTabWeb = null;
    const elBtnModalRemoteCopyCode = null;
    const elBtnModalRemoteCopyUrl = null;
    ${extractFn('supportsRemoteAccessGateway')}
    ${extractFn('supportsRemoteTailscaleServe')}
    ${extractFn('invalidateRemoteTailscaleProbeState')}
    ${extractFn('canAutoCheckRewrittenLocalHost')}
    ${extractFn('sanitizeTailscaleActionUrl')}
    ${extractFn('requestRemoteAccessApi')}
    ${extractFn('setRemoteAccessCardError')}
    ${extractFn('flashRemoteAccessCardStatus')}
    ${extractFn('formatRemoteDeviceTime')}
    ${extractFn('renderRemoteAccessStatusBadge')}
    ${extractFn('renderRemoteAccessDevicesList')}
    ${extractFn('syncRemoteAccessEnabledSwitchUi')}
    ${extractFn('extractOriginHostnameLower')}
    ${extractFn('applyTailscaleProbeAutoFill')}
    ${extractFn('renderRemoteTailscaleAssist')}
    ${extractFn('probeRemoteTailscale')}
    ${extractFn('syncRemoteAccessCardLocale')}
    ${extractFn('renderRemoteAccessCard')}
    ${extractFn('collectRemoteAccessFormPayload')}
    ${extractFn('saveRemoteAccessSettings')}
    ${extractFn('initSettingsRemoteAccessDomEvents')}
    initSettingsRemoteAccessDomEvents();
    renderRemoteAccessCard(true);
    globalThis.__ui = {
      probeRemoteTailscale,
      renderRemoteTailscaleAssist,
      renderRemoteAccessCard,
      saveRemoteAccessSettings,
      setRemoteAccessCardError,
      collectRemoteAccessFormPayload,
      sanitizeTailscaleActionUrl,
      invalidateRemoteTailscaleProbeState,
      supportsRemoteTailscaleServe,
      setStatusData: (next) => { remoteAccessStatusData = next; },
      setSettingsScope: (next) => { settingsScope = next; },
      setCapabilities: (caps) => {
        serverCapabilities.clear();
        for (const c of caps) serverCapabilities.add(c);
      },
      getProbeLoading: () => remoteTailscaleProbeLoading,
    };
  `;
  vm.runInNewContext(vmCode, sandbox);

  // Initially hidden when trustedProxy === 'none'
  assert.equal(els.get('remote-tailscale-assist').hidden, true);

  // 1. Switch trustedProxy to 'tailscale' -> opens assist, pre-checks allowRewrittenLocalHost, triggers probe & auto-fill
  els.get('remote-access-trusted-proxy').value = 'tailscale';
  await els.get('remote-access-trusted-proxy').trigger('change');
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(els.get('remote-tailscale-assist').hidden, false);
  assert.equal(els.get('remote-access-allow-rewritten-host').checked, true);
  assert.equal(els.get('remote-access-public-origin').value, 'https://demopc.tail8a674a.ts.net:8443');
  assert.equal(els.get('remote-access-host-name').value, 'DemoPC');
  assert.ok(probeUrls[0].includes('workspaceKey=key-demo'));
  assert.equal(els.get('remote-ts-badge').textContent, '端口冲突');

  // Clicking suggested origin button switches origin & clears conflict
  const suggestBtn = els.get('remote-ts-actions').children.find((c) => c.tagName === 'BUTTON');
  assert.ok(suggestBtn, 'Suggested origin button must render on port conflict');
  await suggestBtn.trigger('click');
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(els.get('remote-ts-badge').textContent, '已就绪');

  // 2. Monotonic reqSeq race guard: slow earlier probe MUST NOT overwrite newer probe result
  deferredFirstProbe = 'DEFER';
  probeCallCount = 0;
  const pSlow = sandbox.__ui.probeRemoteTailscale({ autoFill: false });
  assert.equal(sandbox.__ui.getProbeLoading(), true);
  const pFast = sandbox.__ui.probeRemoteTailscale({ autoFill: false });
  await pFast;
  assert.equal(sandbox.__ui.getProbeLoading(), false);
  assert.equal(els.get('remote-ts-badge').textContent, '已就绪');
  deferredFirstProbe({
    ok: true,
    installed: true,
    running: true,
    dnsName: 'demopc.tail8a674a.ts.net',
    httpsCertsEnabled: false,
    httpsCertsAdminUrl: 'https://login.tailscale.com/admin/dns',
  });
  await pSlow;
  assert.equal(els.get('remote-ts-badge').textContent, '已就绪', 'Stale slow probe must be ignored by reqSeq guard');

  // Verify CertDomains: null renders safe pure DOM <a> link in #remote-ts-actions
  deferredFirstProbe = null;
  const prevFetch = sandbox.window.sidecar.fetch;
  sandbox.window.sidecar.fetch = async (url) => {
    if (url.startsWith('/api/remote_access_tailscale_probe')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          probe: {
            ok: true,
            installed: true,
            running: true,
            hostName: 'DemoPC',
            dnsName: 'demopc.tail8a674a.ts.net',
            httpsCertsEnabled: false,
            httpsCertsAdminUrl: 'https://login.tailscale.com/admin/dns',
            portConflict: false,
          },
        }),
      };
    }
    return prevFetch(url);
  };
  await sandbox.__ui.probeRemoteTailscale({ autoFill: false });
  assert.equal(els.get('remote-ts-badge').textContent, '需开 HTTPS 证书');
  const certLink = els.get('remote-ts-actions').children.find((c) => c.tagName === 'A');
  assert.ok(certLink, 'HTTPS Certs disabled must render safe <a> link in #remote-ts-actions');
  assert.equal(certLink.getAttribute('href'), 'https://login.tailscale.com/admin/dns');
  assert.equal(certLink.getAttribute('target'), '_blank');
  assert.equal(certLink.getAttribute('rel'), 'noopener noreferrer');
  sandbox.window.sidecar.fetch = prevFetch;

  // 3. Save error with forged actionUrl vs trusted login.tailscale.com actionUrl
  els.get('set-remote-auto-ts-serve').checked = true;
  assert.equal(sandbox.__ui.collectRemoteAccessFormPayload().autoManageTailscaleServe, true);

  nextSavePayload = {
    ok: false,
    errorCode: 'tailscale_https_certs_disabled',
    error: 'Certs disabled',
    actionUrl: 'https://evil.example/steal',
    config: { enabled: false, trustedProxy: 'tailscale', autoManageTailscaleServe: true },
    runtime: { running: false },
  };
  await sandbox.__ui.saveRemoteAccessSettings();
  assert.equal(els.get('remote-access-err').children.length, 0, 'Forged non-tailscale actionUrl must be blocked');
  assert.equal(els.get('remote-access-err').textContent, 'Certs disabled');

  nextSavePayload = {
    ok: false,
    errorCode: 'tailscale_https_certs_disabled',
    error: 'Certs disabled',
    actionUrl: 'https://login.tailscale.com/admin/dns',
    config: { enabled: false, trustedProxy: 'tailscale', autoManageTailscaleServe: true },
    runtime: { running: false },
  };
  await sandbox.__ui.saveRemoteAccessSettings();
  const errLink = els.get('remote-access-err').children.find((c) => c.tagName === 'A');
  assert.ok(errLink, 'Trusted login.tailscale.com actionUrl must render safe <a> button');
  assert.equal(errLink.getAttribute('href'), 'https://login.tailscale.com/admin/dns');
  assert.equal(errLink.getAttribute('target'), '_blank');
  assert.equal(errLink.getAttribute('rel'), 'noopener noreferrer');

  // Visual polish checks: CSS overflow wrapping & generic admin link text & dropdown change clears error
  const managedCssBlock = cssSrc.match(/\.remote-ts-managed\s*\{[^}]*\}/)?.[0] || '';
  assert.equal(managedCssBlock.includes('word-break: break-all'), false);
  assert.equal(managedCssBlock.includes('overflow-wrap: anywhere'), true);
  assert.equal(i18nObj.en.remoteTsErrorActionLink, 'Open Tailscale Admin ↗');
  assert.equal(i18nObj['zh-CN'].remoteTsErrorActionLink, '前往 Tailscale 后台开启 ↗');
  assert.equal(i18nObj['zh-TW'].remoteTsErrorActionLink, '前往 Tailscale 後台啟用 ↗');

  els.get('remote-access-trusted-proxy').value = 'none';
  await els.get('remote-access-trusted-proxy').trigger('change');
  assert.equal(els.get('remote-access-err').hidden, true, 'Switching trustedProxy must clear stale save error');

  // 4. P1-4: Saved allowRewrittenLocalHost=false preference must NOT be overwritten; reqSeq invalidates stale in-flight response on scope/proxy switch
  sandbox.__ui.setStatusData({
    config: {
      enabled: false,
      trustedProxy: 'tailscale',
      publicOrigin: 'https://demopc.tail8a674a.ts.net',
      allowRewrittenLocalHost: false,
      autoManageTailscaleServe: true,
    },
    runtime: {},
    managedTailscaleServe: null,
  });
  els.get('remote-access-trusted-proxy').value = 'tailscale';
  els.get('remote-access-public-origin').value = 'https://demopc.tail8a674a.ts.net';
  els.get('remote-access-allow-rewritten-host').checked = false;
  sandbox.__ui.renderRemoteAccessCard(true);
  await sandbox.__ui.probeRemoteTailscale({ autoFill: true });
  assert.equal(
    els.get('remote-access-allow-rewritten-host').checked,
    false,
    'Explicitly saved allowRewrittenLocalHost=false must NOT be overwritten',
  );

  // Manual user uncheck on current form also blocks async autoFill re-check
  sandbox.__ui.setStatusData({ config: { enabled: false, trustedProxy: 'none', allowRewrittenLocalHost: false }, runtime: {}, managedTailscaleServe: null });
  sandbox.__ui.renderRemoteAccessCard(true);
  els.get('remote-access-allow-rewritten-host').checked = false;
  await els.get('remote-access-allow-rewritten-host').trigger('change');
  await sandbox.__ui.probeRemoteTailscale({ autoFill: true });
  assert.equal(els.get('remote-access-allow-rewritten-host').checked, false, 'Manual uncheck in form must be respected');

  // reqSeq invalidation cancels in-flight probe on scope switch
  deferredFirstProbe = 'DEFER';
  probeCallCount = 0;
  const pStaleBeforeSwitch = sandbox.__ui.probeRemoteTailscale({ autoFill: false });
  assert.equal(sandbox.__ui.getProbeLoading(), true);
  sandbox.__ui.invalidateRemoteTailscaleProbeState();
  assert.equal(sandbox.__ui.getProbeLoading(), false);
  deferredFirstProbe({
    ok: true,
    installed: true,
    running: true,
    dnsName: 'demopc.tail8a674a.ts.net',
    httpsCertsEnabled: false,
  });
  await pStaleBeforeSwitch;
  assert.notEqual(els.get('remote-ts-badge').textContent, '需开 HTTPS 证书');

  // 5. P2-2: Capability gating hides assist & prevents 404 probe; post-save clears stale port conflict badge
  deferredFirstProbe = null;
  const callsBeforeCapOff = probeUrls.length;
  sandbox.__ui.setCapabilities(['remote_access_gateway']);
  assert.equal(sandbox.__ui.supportsRemoteTailscaleServe(), false);
  sandbox.__ui.renderRemoteAccessCard(false);
  assert.equal(els.get('remote-tailscale-assist').hidden, true);
  assert.equal(await sandbox.__ui.probeRemoteTailscale({ autoFill: true }), null);
  assert.equal(probeUrls.length, callsBeforeCapOff);

  // Restore capability & simulate save succeeding on :8443 after an earlier :443 conflict
  sandbox.__ui.setCapabilities(['remote_access_gateway', 'remote_access_tailscale_serve']);
  els.get('remote-access-trusted-proxy').value = 'tailscale';
  els.get('remote-access-public-origin').value = 'https://demopc.tail8a674a.ts.net';
  await sandbox.__ui.probeRemoteTailscale({ autoFill: false });
  assert.equal(els.get('remote-ts-badge').textContent, '端口冲突');

  const okFetchPrev = sandbox.window.sidecar.fetch;
  sandbox.window.sidecar.fetch = async (url, init) => {
    if (url === '/api/remote_access_save') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          config: {
            enabled: true,
            host: '127.0.0.1',
            port: 47821,
            trustedProxy: 'tailscale',
            publicOrigin: 'https://demopc.tail8a674a.ts.net:8443',
            allowRewrittenLocalHost: true,
            autoManageTailscaleServe: true,
          },
          runtime: { running: true, origin: 'http://127.0.0.1:47821', host: '127.0.0.1', port: 47821 },
          managedTailscaleServe: {
            managed: true,
            httpsPort: 8443,
            localTarget: 'http://127.0.0.1:47821',
            publicOrigin: 'https://demopc.tail8a674a.ts.net:8443',
          },
        }),
      };
    }
    return okFetchPrev(url, init);
  };
  els.get('remote-access-enabled').checked = true;
  els.get('remote-access-public-origin').value = 'https://demopc.tail8a674a.ts.net:8443';
  await sandbox.__ui.saveRemoteAccessSettings();
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(els.get('remote-ts-badge').textContent, '已就绪', 'Successful save must sync badge & clear stale conflict');
  assert.equal(els.get('remote-ts-managed-summary').hidden, false);
});
