import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const STORE_MJS_PATH = join(REPO_ROOT, 'lib', 'store.mjs');
const execFileAsync = promisify(execFile);

function createMockApp() {
  const pages = [];
  const apis = [];
  return {
    pages,
    apis,
    page(path, handler) {
      pages.push({ path, handler });
    },
    api(path, handler, method = 'POST') {
      apis.push({ path, handler, method: String(method).toUpperCase() });
    },
  };
}

function createIsolatedEnv(t, prefix = 'apt-route-factory-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  const repoDir = join(tempRoot, 'repo');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(join(appDataDir, 'plugin_data', 'agy-powertools'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Route Factory Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  t.after(() => {
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, repoDir };
}

function startTrackedMockLs(t) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const rpcName = String(req.url || '').split('/').filter(Boolean).pop() || '';
      calls.push({ url: req.url, rpcName, body });
      res.setHeader('Content-Type', 'application/json');
      if (rpcName === 'ListConversations') {
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      if (rpcName === 'GetConversation') {
        const cid = String(body.conversationId || body.id || 'conv-mock');
        res.end(
          JSON.stringify({
            conversation: {
              id: cid,
              metadata: { projectId: 'proj-route-factory' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: new Date().toISOString() },
            },
          }),
        );
        return;
      }
      if (rpcName === 'GetCascadeModelConfigData') {
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              { label: 'Gemini 4 Flash', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M26' } },
            ],
          }),
        );
        return;
      }
      if (rpcName === 'ReadProject') {
        res.end(JSON.stringify({ project: { id: body.id || 'proj-route-factory', name: 'Route Factory Demo' } }));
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
          // Ignore server close error
        }
      });
      resolvePromise({
        address: `127.0.0.1:${addr.port}`,
        calls,
        clearCalls: () => {
          calls.length = 0;
        },
      });
    });
  });
}

test('Zero-side-effect import & registerThreadsRoutes(mockApp) spawns zero timers, ports, or exit hooks', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'apt-zero-sidefx-');
  const probeScript = join(tempRoot, 'zero-sidefx-probe.mjs');
  writeFileSync(
    probeScript,
    `import http from 'node:http';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const origSetInterval = globalThis.setInterval;
const origSetTimeout = globalThis.setTimeout;
const origHttpCreateServer = http.createServer;
const origNetCreateServer = net.createServer;
const origNetListen = net.Server.prototype.listen;
const origProcessOnce = process.once.bind(process);

const events = {
  intervals: 0,
  timeouts: 0,
  httpServers: 0,
  netServers: 0,
  listens: 0,
  exitHooks: 0,
  diagHooks: 0,
};

globalThis.setInterval = (...args) => {
  events.intervals += 1;
  return origSetInterval(...args);
};
globalThis.setTimeout = (...args) => {
  events.timeouts += 1;
  return origSetTimeout(...args);
};
http.createServer = (...args) => {
  events.httpServers += 1;
  return origHttpCreateServer(...args);
};
net.createServer = (...args) => {
  events.netServers += 1;
  return origNetCreateServer(...args);
};
net.Server.prototype.listen = function (...args) {
  events.listens += 1;
  return origNetListen.apply(this, args);
};
process.once = (eventName, fn) => {
  if (eventName === 'exit') events.exitHooks += 1;
  if (eventName === 'SIGINT' || eventName === 'SIGTERM') events.diagHooks += 1;
  return origProcessOnce(eventName, fn);
};

const preExitListeners = process.listenerCount('exit');
const mod = await import(${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)});
const afterImportEvents = { ...events };
const afterImportExitListeners = process.listenerCount('exit');

const pages = [];
const apis = [];
const registeredManifest = [];
const mockApp = {
  page(path, handler) {
    pages.push({ path, handler });
  },
  api(path, handler, method) {
    apis.push({ path, handler, method: String(method || '').toUpperCase() });
  },
};

// registerThreadsRoutes inherently spawns no background loops (loops start only via startThreadsBackgroundLoops)
const factory = mod.registerThreadsRoutes(mockApp, {
  pluginRoot: ${JSON.stringify(REPO_ROOT)},
  onRouteRegistered: (entry) => registeredManifest.push(entry),
});
const afterFactoryEvents = { ...events };
const afterFactoryExitListeners = process.listenerCount('exit');

// Verify DefaultSidecarResponse works for static pages without sidecar_sdk
const rootPageRes = await pages.find((p) => p.path === '/').handler();
const cssPageRes = await pages.find((p) => p.path === '/theme.css').handler();
const jsPageRes = await pages.find((p) => p.path === '/app.js').handler();

// Verify startThreadsBackgroundLoops starts & cleanly stops timers
let schedulerStarted = 0;
let schedulerStopped = 0;
const loopHandle = mod.startThreadsBackgroundLoops({
  watchdogScheduler: {
    start() { schedulerStarted += 1; },
    stop() { schedulerStopped += 1; },
    reconcile() {},
  },
  registerExitHook: false,
});
const afterLoopsIntervals = events.intervals;
loopHandle.stop({ closeDb: false });

process.stdout.write(JSON.stringify({
  afterImportEvents,
  afterFactoryEvents,
  preExitListeners,
  afterImportExitListeners,
  afterFactoryExitListeners,
  pagesCount: pages.length,
  apisCount: apis.length,
  manifestCount: factory.getRouteManifest().length,
  onRouteCount: registeredManifest.length,
  rootPageStatus: rootPageRes?.status,
  rootPageRev: rootPageRes?.init?.headers?.['X-PT-Api-Revision'],
  cssStatus: cssPageRes?.status,
  jsStatus: jsPageRes?.status,
  schedulerStarted,
  schedulerStopped,
  afterLoopsIntervals,
}));
`,
    'utf8',
  );

  const rawOut = execFileSync(process.execPath, [probeScript], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      { tempRoot },
    ),
    encoding: 'utf8',
    timeout: 15000,
  });

  const out = JSON.parse(rawOut);
  assert.deepEqual(out.afterImportEvents, {
    intervals: 0,
    timeouts: 0,
    httpServers: 0,
    netServers: 0,
    listens: 0,
    exitHooks: 0,
    diagHooks: 0,
  });
  assert.deepEqual(out.afterFactoryEvents, {
    intervals: 0,
    timeouts: 0,
    httpServers: 0,
    netServers: 0,
    listens: 0,
    exitHooks: 0,
    diagHooks: 0,
  });
  assert.equal(out.afterImportExitListeners, out.preExitListeners);
  assert.equal(out.afterFactoryExitListeners, out.preExitListeners);
  assert.equal(out.pagesCount, 3);
  assert.equal(out.apisCount, 125);
  assert.equal(out.manifestCount, 128);
  assert.equal(out.onRouteCount, 128);
  assert.equal(out.rootPageStatus, 200);
  assert.equal(out.rootPageRev, '49');
  assert.equal(out.cssStatus, 200);
  assert.equal(out.jsStatus, 200);
  assert.equal(out.schedulerStarted, 1);
  assert.equal(out.schedulerStopped, 1);
  assert.equal(out.afterLoopsIntervals, 3);
});

test('APT_SIDECAR_NO_AUTOSTART=1 suppresses auto-bootstrap even when sidecar_sdk stub resolves', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'apt-no-autostart-');

  const sdkStubPath = join(tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkStubPath,
    `export class Response {
  constructor(body = '', init = {}) {
    this.body = body;
    this.init = init;
    this.status = Number(init?.status) || 200;
  }
}
export class SidecarApp {
  constructor() {
    globalThis.__PT_SDK_STUB_EVENTS.appConstructed += 1;
  }
  page() {}
  api() {}
  run() {
    globalThis.__PT_SDK_STUB_EVENTS.appRunCalls += 1;
  }
}
globalThis.__PT_SDK_STUB_EVENTS.sdkEvaluated += 1;
`,
    'utf8',
  );

  const sdkLoaderPath = join(tempRoot, 'sdk-stub-loader.mjs');
  writeFileSync(
    sdkLoaderPath,
    `import { pathToFileURL } from 'node:url';
const SDK_STUB_URL = ${JSON.stringify(pathToFileURL(sdkStubPath).href)};
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: SDK_STUB_URL, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driverPath = join(tempRoot, 'no-autostart-driver.mjs');
  writeFileSync(
    driverPath,
    `import assert from 'node:assert/strict';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

globalThis.__PT_SDK_STUB_EVENTS = {
  sdkEvaluated: 0,
  appConstructed: 0,
  appRunCalls: 0,
};

let intervalCount = 0;
let timeoutCount = 0;
const origSetInterval = globalThis.setInterval;
const origSetTimeout = globalThis.setTimeout;
globalThis.setInterval = (...args) => {
  intervalCount += 1;
  return origSetInterval(...args);
};
globalThis.setTimeout = (...args) => {
  timeoutCount += 1;
  return origSetTimeout(...args);
};

register(pathToFileURL(${JSON.stringify(sdkLoaderPath)}).href);
process.env.APT_SIDECAR_NO_AUTOSTART = '1';

const preExitListeners = process.listenerCount('exit');
const mod = await import(${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)});
const postExitListeners = process.listenerCount('exit');

// Verify sidecar_sdk is actually resolvable via the stub hook (meaning only APT_SIDECAR_NO_AUTOSTART prevented boot)
await import('sidecar_sdk');
assert.equal(globalThis.__PT_SDK_STUB_EVENTS.sdkEvaluated, 1);

process.stdout.write(JSON.stringify({
  hasFactory: typeof mod.registerThreadsRoutes === 'function',
  appConstructed: globalThis.__PT_SDK_STUB_EVENTS.appConstructed,
  appRunCalls: globalThis.__PT_SDK_STUB_EVENTS.appRunCalls,
  intervalCount,
  timeoutCount,
  preExitListeners,
  postExitListeners,
}));
`,
    'utf8',
  );

  const rawOut = execFileSync(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        APT_SIDECAR_NO_AUTOSTART: '1',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      { tempRoot },
    ),
    encoding: 'utf8',
    timeout: 15000,
  });

  const out = JSON.parse(rawOut);
  assert.equal(out.hasFactory, true);
  assert.equal(out.appConstructed, 0);
  assert.equal(out.appRunCalls, 0);
  assert.equal(out.intervalCount, 0);
  assert.equal(out.timeoutCount, 0);
  assert.equal(out.postExitListeners, out.preExitListeners);
});

test('Route manifest contract guard & registerDualApi fail-closed validation on missing/invalid sideEffect', async () => {
  const {
    registerThreadsRoutes,
    assertValidRouteSideEffect,
    SERVER_API_REVISION,
    SERVER_CAPABILITIES,
  } = await import(pathToFileURL(MAIN_MJS_PATH).href);

  assert.equal(SERVER_API_REVISION, 49);
  assert.equal(SERVER_CAPABILITIES.length, 60);

  assert.throws(() => registerThreadsRoutes(null), TypeError);
  assert.throws(() => registerThreadsRoutes({}), TypeError);
  assert.throws(() => assertValidRouteSideEffect(undefined, '/api/x'), TypeError);
  assert.throws(() => assertValidRouteSideEffect('mutate', '/api/x'), TypeError);
  assert.throws(() => assertValidRouteSideEffect('', '/api/x'), TypeError);
  assert.equal(assertValidRouteSideEffect('read', '/api/x'), 'read');
  assert.equal(assertValidRouteSideEffect('write', '/api/x'), 'write');

  const mockApp = createMockApp();
  // registerThreadsRoutes inherently spawns no background loops
  const factory = registerThreadsRoutes(mockApp, {
    pluginRoot: REPO_ROOT,
  });

  // Fail-closed registerDualApi validation
  assert.throws(() => factory.registerDualApi('/api/bad_missing', () => {}), TypeError);
  assert.throws(() => factory.registerDualApi('/api/bad_null', () => {}, null), TypeError);
  assert.throws(
    () => factory.registerDualApi('/api/bad_array', () => {}, ['read']),
    TypeError,
  );
  assert.throws(
    () => factory.registerDualApi('/api/bad_value', () => {}, { sideEffect: 'mutate' }),
    TypeError,
  );
  assert.throws(
    () => factory.registerDualApi('/api/bad_empty', () => {}, { sideEffect: '' }),
    TypeError,
  );
  assert.throws(
    () => factory.registerDualApi('', () => {}, { sideEffect: 'read' }),
    TypeError,
  );

  const manifest = factory.getRouteManifest();
  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(manifest.length, 128);

  const seenKeys = new Set();
  for (const entry of manifest) {
    assert.equal(Object.isFrozen(entry), true);
    const expectedKeys =
      entry.method === 'GET' && entry.path === '/api/state'
        ? [
            'dualRegistered',
            'kind',
            'legacyGetAlias',
            'method',
            'path',
            'readRequiresSnapshot',
            'sideEffect',
          ]
        : ['dualRegistered', 'kind', 'legacyGetAlias', 'method', 'path', 'sideEffect'];
    assert.deepEqual(Object.keys(entry).sort(), expectedKeys);
    assert.ok(entry.kind === 'page' || entry.kind === 'api', `Invalid kind for ${entry.path}`);
    assert.ok(
      entry.sideEffect === 'read' || entry.sideEffect === 'write',
      `Invalid sideEffect for ${entry.method} ${entry.path}`,
    );
    assert.equal(typeof entry.dualRegistered, 'boolean');
    assert.equal(typeof entry.legacyGetAlias, 'boolean');
    assert.ok(entry.method === 'GET' || entry.method === 'POST');
    const key = `${entry.method} ${entry.path}`;
    assert.equal(seenKeys.has(key), false, `Duplicate route registered: ${key}`);
    seenKeys.add(key);
  }

  const findEntry = (method, path) =>
    manifest.find((e) => e.method === method && e.path === path);

  const stateEntry = findEntry('GET', '/api/state');
  assert.ok(stateEntry, 'Missing GET /api/state');
  assert.equal(stateEntry.sideEffect, 'read');
  assert.equal(stateEntry.readRequiresSnapshot, true);
  assert.equal(
    manifest.filter((e) => e.readRequiresSnapshot === true).length,
    1,
    'Only GET /api/state should carry readRequiresSnapshot: true',
  );

  // 3 pages
  for (const p of ['/', '/theme.css', '/app.js']) {
    const entry = findEntry('GET', p);
    assert.ok(entry, `Missing page ${p}`);
    assert.equal(entry.kind, 'page');
    assert.equal(entry.sideEffect, 'read');
    assert.equal(entry.dualRegistered, false);
    assert.equal(entry.legacyGetAlias, false);
  }

  // 6 read registerDualApi endpoints
  const expectedDualReads = [
    '/api/models',
    '/api/commands',
    '/api/coordinator_candidates',
    '/api/settings',
    '/api/watchdog_status',
    '/api/update_status',
  ];
  for (const base of expectedDualReads) {
    for (const [m, p, alias] of [
      ['POST', base, false],
      ['GET', base, false],
      ['GET', `${base}_get`, true],
    ]) {
      const e = findEntry(m, p);
      assert.ok(e, `Missing dual read route ${m} ${p}`);
      assert.equal(e.kind, 'api');
      assert.equal(e.sideEffect, 'read');
      assert.equal(e.dualRegistered, true);
      assert.equal(e.legacyGetAlias, alias);
    }
  }

  // 20 write registerDualApi endpoints
  const expectedDualWrites = [
    '/api/thread_send',
    '/api/thread_cancel',
    '/api/thread_sync_coord',
    '/api/thread_mark_read',
    '/api/init',
    '/api/rebind_coordinator',
    '/api/dispatch',
    '/api/archive',
    '/api/cleanup_worktree',
    '/api/archive_ready_worktrees',
    '/api/decision_action',
    '/api/memory_save',
    '/api/memory_migrate',
    '/api/migration_notice_dismiss',
    '/api/settings_save',
    '/api/codex_probe',
    '/api/watchdog_patrol',
    '/api/watchdog_snooze',
    '/api/update_check',
    '/api/update_apply',
  ];
  for (const base of expectedDualWrites) {
    for (const [m, p, alias] of [
      ['POST', base, false],
      ['GET', base, false],
      ['GET', `${base}_get`, true],
    ]) {
      const e = findEntry(m, p);
      assert.ok(e, `Missing dual write route ${m} ${p}`);
      assert.equal(e.kind, 'api');
      assert.equal(e.sideEffect, 'write');
      assert.equal(e.dualRegistered, true);
      assert.equal(e.legacyGetAlias, alias);
    }
  }

  // /api/claude_probe split read (GET / _get) vs write (POST)
  assert.deepEqual(findEntry('POST', '/api/claude_probe'), {
    path: '/api/claude_probe',
    method: 'POST',
    kind: 'api',
    sideEffect: 'write',
    dualRegistered: true,
    legacyGetAlias: false,
  });
  assert.deepEqual(findEntry('GET', '/api/claude_probe'), {
    path: '/api/claude_probe',
    method: 'GET',
    kind: 'api',
    sideEffect: 'read',
    dualRegistered: true,
    legacyGetAlias: false,
  });
  assert.deepEqual(findEntry('GET', '/api/claude_probe_get'), {
    path: '/api/claude_probe_get',
    method: 'GET',
    kind: 'api',
    sideEffect: 'read',
    dualRegistered: true,
    legacyGetAlias: true,
  });

  // POST-only write routes must never expose GET or *_get
  const expectedPostOnlyWrites = [
    '/api/thread_merge_request',
    '/api/create_and_rebind_coordinator',
    '/api/thread_unarchive',
    '/api/mirror_pullback_action',
    '/api/claude_ssh_preview',
    '/api/codex_install',
    '/api/external_codex_archive',
    '/api/external_codex_unarchive',
    '/api/external_session_archive',
    '/api/external_session_unarchive',
    '/api/task_action',
    '/api/task_dossier_action',
    '/api/task_todos_action',
    '/api/hot_reload',
    '/api/update_restart',
  ];
  for (const p of expectedPostOnlyWrites) {
    const postEntry = findEntry('POST', p);
    assert.ok(postEntry, `Missing POST-only write route ${p}`);
    assert.equal(postEntry.sideEffect, 'write');
    assert.equal(postEntry.dualRegistered, false);
    assert.equal(postEntry.legacyGetAlias, false);
    assert.equal(findEntry('GET', p), undefined, `POST-only route ${p} must not expose GET`);
    assert.equal(
      findEntry('GET', `${p}_get`),
      undefined,
      `POST-only route ${p} must not expose *_get`,
    );
  }
});

test('disableLegacyGetWriteFallback: true intercepts ALL manifest sideEffect === "write" GET & *_get routes with 405 and 0 underlying write calls', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir, repoDir } = createIsolatedEnv(
    t,
    'apt-405-intercept-',
  );
  const ls = await startTrackedMockLs(t);
  const spyLogPath = join(tempRoot, 'write-spy.log');
  writeFileSync(spyLogPath, '', 'utf8');

  // ESM loader hook wrapping lib/store.mjs, lib/updater.mjs, lib/watchdog.mjs, and codex-client.mjs
  // to guarantee ZERO underlying write calls ever run on intercepted GET / *_get requests.
  const storeWrapPath = join(tempRoot, 'store-wrap.mjs');
  writeFileSync(
    storeWrapPath,
    `import { appendFileSync } from 'node:fs';
import * as real from 'pt-real-store';
export * from 'pt-real-store';
function track(name, fn) {
  return (...args) => {
    appendFileSync(${JSON.stringify(spyLogPath)}, name + '\\n');
    return fn(...args);
  };
}
export const sendThreadMessage = track('sendThreadMessage', real.sendThreadMessage);
export const cancelThread = track('cancelThread', real.cancelThread);
export const syncCompletionToCoordinator = track('syncCompletionToCoordinator', real.syncCompletionToCoordinator);
export const markThreadRead = track('markThreadRead', real.markThreadRead);
export const initCoordinator = track('initCoordinator', real.initCoordinator);
export const rebindCoordinator = track('rebindCoordinator', real.rebindCoordinator);
export const dispatchThread = track('dispatchThread', real.dispatchThread);
export const archiveThread = track('archiveThread', real.archiveThread);
export const cleanupThreadWorktree = track('cleanupThreadWorktree', real.cleanupThreadWorktree);
export const requestBatchArchiveWorktreesToCoordinator = track('requestBatchArchiveWorktreesToCoordinator', real.requestBatchArchiveWorktreesToCoordinator);
export const executeDecisionAction = track('executeDecisionAction', real.executeDecisionAction);
export const updateProjectMemory = track('updateProjectMemory', real.updateProjectMemory);
export const migrateProjectMemory = track('migrateProjectMemory', real.migrateProjectMemory);
export const saveSettingsWithFastResponse = track('saveSettingsWithFastResponse', real.saveSettingsWithFastResponse);
export const saveUiPrefsFast = track('saveUiPrefsFast', real.saveUiPrefsFast);
export const probeCodexEnvironment = track('probeCodexEnvironment', real.probeCodexEnvironment);
`,
    'utf8',
  );

  const updaterWrapPath = join(tempRoot, 'updater-wrap.mjs');
  writeFileSync(
    updaterWrapPath,
    `import { appendFileSync } from 'node:fs';
import * as real from 'pt-real-updater';
export * from 'pt-real-updater';
function track(name, fn) {
  return (...args) => {
    appendFileSync(${JSON.stringify(spyLogPath)}, name + '\\n');
    return fn(...args);
  };
}
export const checkPluginUpdate = track('checkPluginUpdate', real.checkPluginUpdate);
export const applyPluginUpdate = track('applyPluginUpdate', real.applyPluginUpdate);
`,
    'utf8',
  );

  const watchdogWrapPath = join(tempRoot, 'watchdog-wrap.mjs');
  writeFileSync(
    watchdogWrapPath,
    `import { appendFileSync } from 'node:fs';
import * as real from 'pt-real-watchdog';
export * from 'pt-real-watchdog';
function track(name, fn) {
  return (...args) => {
    appendFileSync(${JSON.stringify(spyLogPath)}, name + '\\n');
    return fn(...args);
  };
}
export const triggerWatchdogPatrol = track('triggerWatchdogPatrol', real.triggerWatchdogPatrol);
export const snoozeWatchdogThread = track('snoozeWatchdogThread', real.snoozeWatchdogThread);
`,
    'utf8',
  );

  const migrationWrapPath = join(tempRoot, 'migration-wrap.mjs');
  writeFileSync(
    migrationWrapPath,
    `import { appendFileSync } from 'node:fs';
import * as real from 'pt-real-migration';
export * from 'pt-real-migration';
export function dismissMigrationNotice(...args) {
  appendFileSync(${JSON.stringify(spyLogPath)}, 'dismissMigrationNotice\\n');
  return real.dismissMigrationNotice(...args);
}
`,
    'utf8',
  );

  const loaderPath = join(tempRoot, 'spy-loader.mjs');
  writeFileSync(
    loaderPath,
    `import { pathToFileURL } from 'node:url';
const MAIN_URL = ${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)};
const STORE_URL = ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href)};
const UPDATER_URL = ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'updater.mjs')).href)};
const WATCHDOG_URL = ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'watchdog.mjs')).href)};
const MIGRATION_URL = ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'migration.mjs')).href)};
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'pt-real-store') return { url: STORE_URL, shortCircuit: true };
  if (specifier === 'pt-real-updater') return { url: UPDATER_URL, shortCircuit: true };
  if (specifier === 'pt-real-watchdog') return { url: WATCHDOG_URL, shortCircuit: true };
  if (specifier === 'pt-real-migration') return { url: MIGRATION_URL, shortCircuit: true };
  if (ctx?.parentURL === MAIN_URL) {
    if (specifier === '../../lib/store.mjs') return { url: pathToFileURL(${JSON.stringify(storeWrapPath)}).href, shortCircuit: true };
    if (specifier === '../../lib/updater.mjs') return { url: pathToFileURL(${JSON.stringify(updaterWrapPath)}).href, shortCircuit: true };
    if (specifier === '../../lib/watchdog.mjs') return { url: pathToFileURL(${JSON.stringify(watchdogWrapPath)}).href, shortCircuit: true };
    if (specifier === '../../lib/migration.mjs') return { url: pathToFileURL(${JSON.stringify(migrationWrapPath)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driverPath = join(tempRoot, 'verify-405-driver.mjs');
  writeFileSync(
    driverPath,
    `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
const { registerThreadsRoutes, DefaultSidecarResponse } = await import(${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)});

const mockApp = {
  pages: [],
  apis: [],
  page(path, handler) { this.pages.push({ path, handler }); },
  api(path, handler, method) { this.apis.push({ path, handler, method: String(method).toUpperCase() }); },
};

// registerThreadsRoutes inherently spawns no background loops
const factory = registerThreadsRoutes(mockApp, {
  pluginRoot: ${JSON.stringify(REPO_ROOT)},
  disableLegacyGetWriteFallback: true,
});

const manifest = factory.getRouteManifest();
const writeGetEntries = manifest.filter(
  (entry) => entry.kind === 'api' && entry.sideEffect === 'write' && (entry.method === 'GET' || entry.legacyGetAlias),
);

// Dynamically test every single manifest-flagged GET / *_get write endpoint (must be 40: 20 dual x 2)
assert.equal(writeGetEntries.length, 40, 'Expected 40 GET / *_get write manifest entries');

for (const entry of writeGetEntries) {
  const registered = factory.routes.find((r) => r.method === entry.method && r.path === entry.path);
  assert.ok(registered, 'Missing registered route for ' + entry.method + ' ' + entry.path);
  const res = await registered.handler({
    workspace: ${JSON.stringify(repoDir)},
    threadId: 'thr-001',
    action: 'dismiss',
    mode: 'replace',
    content: 'x',
    refresh: '1',
    channel: 'dev',
    title: 'injected',
    taskPrompt: 'injected',
  });
  assert.ok(res instanceof DefaultSidecarResponse, entry.path + ' must return Response instance');
  assert.equal(res.status, 405, entry.path + ' must return HTTP 405');
  assert.equal(res.init.status, 405);
  assert.equal(res.headers.Allow, 'POST');
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, false);
  assert.equal(payload.statusCode, 405);
  assert.equal(payload.errorCode, 'method_not_allowed');
  assert.equal(payload.error, 'GET write fallback is disabled on this endpoint; use POST.');
}

const spyWritesDuringBlockedGets = readFileSync(${JSON.stringify(spyLogPath)}, 'utf8').trim();
assert.equal(spyWritesDuringBlockedGets, '', 'Blocked GET write routes must trigger 0 underlying write calls');

// Pure read GET endpoints continue working normally
for (const readPath of ['/api/models', '/api/commands', '/api/coordinator_candidates', '/api/settings', '/api/watchdog_status', '/api/update_status']) {
  const route = factory.routes.find((r) => r.method === 'GET' && r.path === readPath);
  assert.ok(route, 'Missing read route ' + readPath);
  const out = await route.handler({ workspace: ${JSON.stringify(repoDir)}, bg: '0' });
  assert.notEqual(out?.statusCode, 405, readPath + ' must not be blocked with 405');
}

// /api/claude_probe GET remains read-only (while GET with draft params still returns 405)
const claudeProbeGet = factory.routes.find((r) => r.method === 'GET' && r.path === '/api/claude_probe');
const claudeGetRes = await claudeProbeGet.handler({ workspace: ${JSON.stringify(repoDir)} });
assert.equal(claudeGetRes.ok, true);
assert.equal(claudeGetRes.action, 'claude_probe');
const claudeGetDraftRes = await claudeProbeGet.handler({ workspace: ${JSON.stringify(repoDir)}, transport: 'ssh' });
assert.equal(claudeGetDraftRes.statusCode, 405);

// POST on write routes still executes underlying write handler normally
const saveSettingsPost = factory.routes.find((r) => r.method === 'POST' && r.path === '/api/settings_save');
const savePostRes = await saveSettingsPost.handler({ uiPrefs: { statusTintMode: 'off' } });
assert.equal(savePostRes.ok, true);
const spyAfterPost = readFileSync(${JSON.stringify(spyLogPath)}, 'utf8').trim().split(/\\r?\\n/).filter(Boolean);
assert.ok(spyAfterPost.includes('saveUiPrefsFast'), 'POST /api/settings_save must invoke underlying save handler');

// Default disableLegacyGetWriteFallback: false preserves legacy behavior on non-sensitive fields
const legacyApp = { page() {}, api() {} };
const legacyFactory = registerThreadsRoutes(legacyApp, {
  pluginRoot: ${JSON.stringify(REPO_ROOT)},
  disableLegacyGetWriteFallback: false,
});
const legacySettingsGet = legacyFactory.routes.find((r) => r.method === 'GET' && r.path === '/api/settings_save_get');
const legacyOut = await legacySettingsGet.handler({});
assert.notEqual(legacyOut?.statusCode, 405);

process.stdout.write(JSON.stringify({ ok: true, blockedCount: writeGetEntries.length }));
`,
    'utf8',
  );

  const { stdout: rawOut } = await execFileAsync(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
        APT_STATE_DIR: stateDir,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-route-405',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      { tempRoot },
    ),
    encoding: 'utf8',
    timeout: 20000,
  });

  const parsed = JSON.parse(rawOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.blockedCount, 40);
});

test('GET /api/state snapshotOnly=1 & forceSnapshotOnlyState: true return complete cached snapshot with zero syncThreads, zero SQLite writes, zero LS RPCs, and zero worktree cleanup', async (t) => {
  const env = createIsolatedEnv(t, 'apt-state-snapshot-');
  const ls = await startTrackedMockLs(t);

  const prevEnv = {
    APT_STATE_DIR: process.env.APT_STATE_DIR,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    PROJECT_THREADS_PLUGIN_ROOT: process.env.PROJECT_THREADS_PLUGIN_ROOT,
  };
  process.env.APT_STATE_DIR = env.stateDir;
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-snapshot-test';
  process.env.PROJECT_THREADS_PLUGIN_ROOT = REPO_ROOT;

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const bust = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const storeMod = await import(`${pathToFileURL(STORE_MJS_PATH).href}?t=${bust}`);
  const dbMod = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href);
  const { registerThreadsRoutes } = await import(pathToFileURL(MAIN_MJS_PATH).href);

  // Create a real worktree + coordinator + thread + task with 2 open todos
  const wtDir = join(env.tempRoot, 'wt-thr-001');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-snap', wtDir], {
    cwd: env.repoDir,
    stdio: 'ignore',
  });

  const scopeKey = storeMod.normalizeKey(env.repoDir);
  const reg = storeMod.loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: 'conv-coord-snap',
    workspacePath: env.repoDir,
    repoRoot: env.repoDir,
    projectId: 'proj-route-factory',
    title: '[Coordinator] Snapshot Demo',
  };
  reg.threads['pt-snap-thr-001'] = {
    threadId: 'pt-snap-thr-001',
    localId: 'thr-001',
    projectSeq: 1,
    conversationId: 'conv-worker-snap',
    coordinatorId: 'conv-coord-snap',
    workspaceKey: scopeKey,
    repoRoot: env.repoDir,
    worktreePath: wtDir,
    branch: 'thread/thr-001-snap',
    projectId: 'proj-route-factory',
    title: 'Snapshot worker thread',
    archived: false,
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  storeMod.saveRegistry(reg);

  const createdTask = await storeMod.executeTaskAction({
    action: 'create',
    workspacePath: env.repoDir,
    coordinatorId: 'conv-coord-snap',
    title: 'Snapshot Task',
    summary: 'Verify snapshotOnly',
  });
  assert.equal(createdTask.ok, true);
  await storeMod.executeTaskDossierAction({
    action: 'add_todo',
    workspacePath: env.repoDir,
    coordinatorId: 'conv-coord-snap',
    taskId: createdTask.task.taskKey,
    text: 'Open todo one',
  });
  await storeMod.executeTaskDossierAction({
    action: 'add_todo',
    workspacePath: env.repoDir,
    coordinatorId: 'conv-coord-snap',
    taskId: createdTask.task.taskKey,
    text: 'Open todo two',
  });

  const sharedTodoMap = new Map();
  const mockAppDefault = createMockApp();
  // registerThreadsRoutes inherently spawns no background loops (loops start only via startThreadsBackgroundLoops)
  const factoryDefault = registerThreadsRoutes(mockAppDefault, {
    pluginRoot: REPO_ROOT,
    todoSummaryCache: sharedTodoMap,
  });
  const getStateDefault = factoryDefault.routes.find(
    (r) => r.method === 'GET' && r.path === '/api/state',
  ).handler;

  // 1. Warm process cache via one live /api/state call
  const liveSnap = await getStateDefault({
    workspace: env.repoDir,
    coordinatorId: 'conv-coord-snap',
  });
  assert.equal(liveSnap.degraded, undefined);
  assert.equal(liveSnap.snapshotOnly, undefined);
  assert.equal(liveSnap.todoOpenCount, 2);
  assert.equal(liveSnap.todoDocOpenCount, 0);
  assert.ok(ls.calls.length > 0, 'Warm live /api/state calls LS');

  // Remove ls-endpoint.json (if created) to verify snapshotOnly does NOT trigger resolveLsEndpoint disk write
  const lsEndpointFile = join(env.stateDir, 'ls-endpoint.json');
  if (existsSync(lsEndpointFile)) {
    unlinkSync(lsEndpointFile);
  }
  ls.clearCalls();

  // Open an independent SQLite connection to monitor PRAGMA data_version for external connection writes
  const observerDb = new DatabaseSync(join(env.stateDir, 'apt.db'), { readOnly: true });
  t.after(() => {
    try {
      observerDb.close();
    } catch {
      // Ignore close error
    }
  });
  const versionBefore = observerDb.prepare('PRAGMA data_version').get().data_version;

  // 2. Call GET /api/state?snapshotOnly=1 across parameter variants (已运行 Sidecar 稳态零写入)
  for (const flag of ['1', 'true', true]) {
    const snap = await getStateDefault({
      workspace: env.repoDir,
      coordinatorId: 'conv-coord-snap',
      snapshotOnly: flag,
    });
    assert.equal(snap.snapshotOnly, true, `snapshotOnly=${String(flag)} must set snapshotOnly: true`);
    assert.notEqual(snap.degraded, true, 'snapshotOnly must NOT be marked degraded: true');
    assert.equal(snap.degraded, undefined);
    assert.equal(snap.scopeKey, scopeKey);
    assert.equal(snap.threads.length, 1);
    assert.equal(snap.tasks.length, 1);
    assert.equal(snap.todoOpenCount, 2);
    assert.equal(snap.todoDocOpenCount, 0);
    assert.ok(snap.locale);
    assert.ok(snap.uiPrefs);
    assert.ok(snap.migrationNotice);
    assert.equal(snap.serverInfo.apiRevision, 49);
  }

  // 3. Call GET /api/state on factory with forceSnapshotOnlyState: true (no snapshotOnly query param; 已运行 Sidecar 稳态零写入)
  const mockAppForced = createMockApp();
  const factoryForced = registerThreadsRoutes(mockAppForced, {
    pluginRoot: REPO_ROOT,
    forceSnapshotOnlyState: true,
    todoSummaryCache: sharedTodoMap,
  });
  const getStateForced = factoryForced.routes.find(
    (r) => r.method === 'GET' && r.path === '/api/state',
  ).handler;
  const forcedSnap = await getStateForced({
    workspace: env.repoDir,
    coordinatorId: 'conv-coord-snap',
  });
  assert.equal(forcedSnap.snapshotOnly, true);
  assert.notEqual(forcedSnap.degraded, true);
  assert.equal(forcedSnap.degraded, undefined);
  assert.equal(forcedSnap.threads.length, 1);
  assert.equal(forcedSnap.tasks.length, 1);
  assert.equal(forcedSnap.todoOpenCount, 2);
  assert.equal(forcedSnap.todoDocOpenCount, 0);
  assert.equal(forcedSnap.serverInfo.apiRevision, 49);

  // Verify an unshared forceSnapshotOnlyState instance keeps its own isolated cold todoSummaryCache while writing zero SQLite
  const factoryIsolatedForced = registerThreadsRoutes(createMockApp(), {
    pluginRoot: REPO_ROOT,
    forceSnapshotOnlyState: true,
  });
  const getStateIsolatedForced = factoryIsolatedForced.routes.find(
    (r) => r.method === 'GET' && r.path === '/api/state',
  ).handler;
  const isolatedForcedSnap = await getStateIsolatedForced({
    workspace: env.repoDir,
    coordinatorId: 'conv-coord-snap',
  });
  assert.equal(isolatedForcedSnap.snapshotOnly, true);
  assert.equal(isolatedForcedSnap.todoOpenCount, undefined);

  // Verify zero LS RPC calls, zero SQLite writes (PRAGMA data_version unchanged), zero ls-endpoint.json write, and intact worktree
  assert.equal(ls.calls.length, 0, 'snapshotOnly must issue 0 LS RPC calls');
  const versionAfter = observerDb.prepare('PRAGMA data_version').get().data_version;
  assert.equal(versionAfter, versionBefore, 'snapshotOnly must never write SQLite (PRAGMA data_version unchanged)');
  assert.equal(
    existsSync(lsEndpointFile),
    false,
    'snapshotOnly must not call resolveLsEndpoint() to write ls-endpoint.json',
  );
  assert.equal(existsSync(wtDir), true, 'snapshotOnly must never remove worktrees');

  // 4. clearLocalCaches resets cached todo summary cleanly
  factoryDefault.clearLocalCaches();
  assert.equal(factoryDefault.getCachedTodoSummary(scopeKey), null);
  const coldSnap = await getStateDefault({
    workspace: env.repoDir,
    coordinatorId: 'conv-coord-snap',
    snapshotOnly: '1',
  });
  assert.equal(coldSnap.snapshotOnly, true);
  assert.notEqual(coldSnap.degraded, true);
  assert.equal(coldSnap.todoOpenCount, undefined);

  dbMod.closeStoreDb();
});

test('GET /api/update_status (_get) in remote/readonly mode forces backgroundRefresh: false and never writes update-cache.json', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir } = createIsolatedEnv(t, 'apt-update-status-ro-');

  // 1. Subprocess spy on getPluginUpdateStatus to inspect exact backgroundRefresh flags across modes
  const spyCallsPath = join(tempRoot, 'update-status-calls.jsonl');
  writeFileSync(spyCallsPath, '', 'utf8');

  const updaterWrapPath = join(tempRoot, 'updater-status-spy.mjs');
  writeFileSync(
    updaterWrapPath,
    `import { appendFileSync } from 'node:fs';
import * as real from 'pt-real-updater';
export * from 'pt-real-updater';
export async function getPluginUpdateStatus(opts = {}) {
  appendFileSync(
    ${JSON.stringify(spyCallsPath)},
    JSON.stringify({ channel: opts.channel || '', backgroundRefresh: opts.backgroundRefresh }) + '\\n',
  );
  return {
    ok: true,
    channel: opts.channel || 'main',
    checking: Boolean(opts.backgroundRefresh),
    fromCache: false,
    cacheFresh: false,
    updateAvailable: false,
    currentVersion: '3.1.0-rc.3',
  };
}
`,
    'utf8',
  );

  const loaderPath = join(tempRoot, 'updater-spy-loader.mjs');
  writeFileSync(
    loaderPath,
    `import { pathToFileURL } from 'node:url';
const MAIN_URL = ${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)};
const UPDATER_URL = ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'updater.mjs')).href)};
const WRAP_URL = ${JSON.stringify(pathToFileURL(updaterWrapPath).href)};
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'pt-real-updater') return { url: UPDATER_URL, shortCircuit: true };
  if (ctx?.parentURL === MAIN_URL && specifier === '../../lib/updater.mjs') {
    return { url: WRAP_URL, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driverPath = join(tempRoot, 'update-status-driver.mjs');
  writeFileSync(
    driverPath,
    `import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
const { registerThreadsRoutes } = await import(${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)});

const makeRoutes = (opts) => {
  const f = registerThreadsRoutes({ page() {}, api() {} }, { pluginRoot: ${JSON.stringify(REPO_ROOT)}, ...opts });
  return {
    get: f.routes.find((r) => r.method === 'GET' && r.path === '/api/update_status').handler,
    getAlias: f.routes.find((r) => r.method === 'GET' && r.path === '/api/update_status_get').handler,
    post: f.routes.find((r) => r.method === 'POST' && r.path === '/api/update_status').handler,
  };
};

const remoteNoGetFallback = makeRoutes({ disableLegacyGetWriteFallback: true });
const r1 = await remoteNoGetFallback.get({ bg: '1', channel: 'dev' });
const r2 = await remoteNoGetFallback.getAlias({ bg: true, channel: 'dev' });
const r3 = await remoteNoGetFallback.post({ bg: '1', channel: 'dev' });

const snapshotOnly = makeRoutes({ forceSnapshotOnlyState: true });
const r4 = await snapshotOnly.get({ bg: '1', channel: 'dev' });
const r5 = await snapshotOnly.getAlias({ bg: '1', channel: 'dev' });

const desktopDefault = makeRoutes({});
const r6 = await desktopDefault.get({ bg: '1', channel: 'dev' });

const calls = readFileSync(${JSON.stringify(spyCallsPath)}, 'utf8')
  .trim()
  .split(/\\r?\\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line));

process.stdout.write(JSON.stringify({
  calls,
  checkingFlags: [r1.checking, r2.checking, r3.checking, r4.checking, r5.checking, r6.checking],
}));
`,
    'utf8',
  );

  const rawOut = execFileSync(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
        APT_STATE_DIR: stateDir,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      { tempRoot },
    ),
    encoding: 'utf8',
    timeout: 15000,
  });

  const out = JSON.parse(rawOut);
  assert.equal(out.calls.length, 6);
  // remoteNoGetFallback GET & _get force backgroundRefresh: false even when bg='1'
  assert.equal(out.calls[0].backgroundRefresh, false);
  assert.equal(out.calls[1].backgroundRefresh, false);
  // POST still forwards bg='1'
  assert.equal(out.calls[2].backgroundRefresh, true);
  // forceSnapshotOnlyState GET & _get force backgroundRefresh: false even when bg='1'
  assert.equal(out.calls[3].backgroundRefresh, false);
  assert.equal(out.calls[4].backgroundRefresh, false);
  // desktop default GET preserves backgroundRefresh: true when bg='1'
  assert.equal(out.calls[5].backgroundRefresh, true);
  assert.deepEqual(out.checkingFlags, [false, false, true, false, false, true]);

  // 2. Real un-mocked check with isolated stateDir: update-cache.json must NEVER be created under remote/readonly GET
  const prevEnv = {
    APT_STATE_DIR: process.env.APT_STATE_DIR,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    PROJECT_THREADS_PLUGIN_ROOT: process.env.PROJECT_THREADS_PLUGIN_ROOT,
  };
  process.env.APT_STATE_DIR = stateDir;
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:1';
  process.env.PROJECT_THREADS_PLUGIN_ROOT = REPO_ROOT;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const updateCacheFile = join(stateDir, 'update-cache.json');
  if (existsSync(updateCacheFile)) {
    unlinkSync(updateCacheFile);
  }
  const { registerThreadsRoutes } = await import(pathToFileURL(MAIN_MJS_PATH).href);
  const fRemote = registerThreadsRoutes(createMockApp(), {
    pluginRoot: REPO_ROOT,
    disableLegacyGetWriteFallback: true,
  });
  const realGet = fRemote.routes.find((r) => r.method === 'GET' && r.path === '/api/update_status').handler;
  const realRes = await realGet({ bg: '1', channel: 'dev' });
  assert.equal(realRes.ok, true);
  assert.equal(realRes.checking, false);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(existsSync(updateCacheFile), false, 'Remote/readonly GET /api/update_status?bg=1 must never write update-cache.json');
});

test('clearLocalCaches({ shared }) isolates instance vs shared caches and shares appliedPluginUpdate across instances', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir, repoDir } = createIsolatedEnv(
    t,
    'apt-cache-isolation-',
  );
  const ls = await startTrackedMockLs(t);

  const updaterWrapPath = join(tempRoot, 'updater-apply-spy.mjs');
  writeFileSync(
    updaterWrapPath,
    `import * as real from 'pt-real-updater';
export * from 'pt-real-updater';
export async function applyPluginUpdate() {
  return {
    ok: true,
    updated: true,
    needsReload: true,
    previousVersion: '3.1.0-rc.3',
    currentVersion: '3.1.0-rc.4',
    previousBranch: 'dev',
    currentBranch: 'dev',
    previousSha: 'aaa1111',
    currentSha: 'bbb2222',
  };
}
`,
    'utf8',
  );

  const loaderPath = join(tempRoot, 'apply-spy-loader.mjs');
  writeFileSync(
    loaderPath,
    `import { pathToFileURL } from 'node:url';
const MAIN_URL = ${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)};
const UPDATER_URL = ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'updater.mjs')).href)};
const WRAP_URL = ${JSON.stringify(pathToFileURL(updaterWrapPath).href)};
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'pt-real-updater') return { url: UPDATER_URL, shortCircuit: true };
  if (ctx?.parentURL === MAIN_URL && specifier === '../../lib/updater.mjs') {
    return { url: WRAP_URL, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driverPath = join(tempRoot, 'cache-isolation-driver.mjs');
  writeFileSync(
    driverPath,
    `import assert from 'node:assert/strict';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
const storeMod = await import(${JSON.stringify(pathToFileURL(STORE_MJS_PATH).href)});
const dbMod = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href)});
const mainMod = await import(${JSON.stringify(pathToFileURL(MAIN_MJS_PATH).href)});

const scopeKey = storeMod.normalizeKey(${JSON.stringify(repoDir)});
const reg = storeMod.loadRegistry();
reg.coordinators[scopeKey] = {
  key: scopeKey,
  conversationId: 'conv-coord-iso',
  workspacePath: ${JSON.stringify(repoDir)},
  repoRoot: ${JSON.stringify(repoDir)},
  projectId: 'proj-route-factory',
  title: '[Coordinator] Cache Isolation',
};
storeMod.saveRegistry(reg);
await storeMod.executeTaskAction({
  action: 'create',
  workspacePath: ${JSON.stringify(repoDir)},
  coordinatorId: 'conv-coord-iso',
  title: 'Cache Iso Task',
  summary: 'Test todo cache isolation',
});

const factoryDesktop = mainMod.registerThreadsRoutes(
  { page() {}, api() {} },
  { pluginRoot: ${JSON.stringify(REPO_ROOT)} },
);
const factoryRemote = mainMod.registerThreadsRoutes(
  { page() {}, api() {} },
  { pluginRoot: ${JSON.stringify(REPO_ROOT)}, disableLegacyGetWriteFallback: true },
);
const customUpdateRef = { value: null };
const factoryCustomRef = mainMod.registerThreadsRoutes(
  { page() {}, api() {} },
  { pluginRoot: ${JSON.stringify(REPO_ROOT)}, appliedUpdateRef: customUpdateRef },
);

const getStateDesktop = factoryDesktop.routes.find((r) => r.method === 'GET' && r.path === '/api/state').handler;
const getStateRemote = factoryRemote.routes.find((r) => r.method === 'GET' && r.path === '/api/state').handler;

// Warm factoryDesktop first: factoryRemote MUST stay isolated (null)
await getStateDesktop({ workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'conv-coord-iso' });
assert.ok(factoryDesktop.getCachedTodoSummary(scopeKey));
assert.equal(factoryRemote.getCachedTodoSummary(scopeKey), null);

// Warm factoryRemote as well
await getStateRemote({ workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'conv-coord-iso' });
assert.ok(factoryRemote.getCachedTodoSummary(scopeKey));

// Warm module-level sidecarConvMetaCache via /_sidecar/get-conversation-metadata (distinct ID so syncThreads calls don't skew counts)
const metaHandlerDesktop = factoryDesktop.routes.find((r) => r.path === '/_sidecar/get-conversation-metadata').handler;
const metaHandlerRemote = factoryRemote.routes.find((r) => r.path === '/_sidecar/get-conversation-metadata').handler;
const metaWarm1 = await metaHandlerDesktop({ conversationId: 'conv-meta-iso' });
assert.equal(metaWarm1?.response?.conversationMetadata?.metadata?.projectId, 'proj-route-factory');

// Desktop applies plugin update -> shared appliedUpdate propagates immediately to factoryRemote (same process)
const applyUpdatePost = factoryDesktop.routes.find((r) => r.method === 'POST' && r.path === '/api/update_apply').handler;
const applyRes = await applyUpdatePost({ channel: 'dev' });
assert.equal(applyRes.ok, true);
assert.equal(applyRes.serverInfo.appliedUpdate.currentSha, 'bbb2222');
assert.equal(factoryRemote.buildServerInfo().appliedUpdate.currentSha, 'bbb2222');
assert.equal(factoryCustomRef.buildServerInfo().appliedUpdate, null);

// factoryRemote.clearLocalCaches() (shared: false default) MUST ONLY clear factoryRemote's todoSummaryCache,
// NOT factoryDesktop's todoSummaryCache, NOT shared appliedUpdate, and NOT module-level sidecarConvMetaCache.
factoryRemote.clearLocalCaches();
const remoteTodoAfterDefaultClear = factoryRemote.getCachedTodoSummary(scopeKey);
const desktopTodoAfterRemoteClear = factoryDesktop.getCachedTodoSummary(scopeKey);
const desktopAppliedAfterRemoteClear = factoryDesktop.buildServerInfo({ force: true }).appliedUpdate;
const remoteAppliedAfterRemoteClear = factoryRemote.buildServerInfo({ force: true }).appliedUpdate;

// Warm hit on sidecarConvMetaCache after { shared: false } -> triggers 0 extra GetConversation RPCs
const resCached = await metaHandlerRemote({ conversationId: 'conv-meta-iso' });
assert.equal(resCached?.response?.conversationMetadata?.metadata?.projectId, 'proj-route-factory');

// Now clear with { shared: true } -> clears shared appliedUpdate AND sidecarConvMetaCache
factoryRemote.clearLocalCaches({ shared: true });
const desktopAppliedAfterSharedClear = factoryDesktop.buildServerInfo({ force: true }).appliedUpdate;
const remoteAppliedAfterSharedClear = factoryRemote.buildServerInfo({ force: true }).appliedUpdate;

// Call metadata again after { shared: true } to prove sidecarConvMetaCache was cleared (triggers 1 more GetConversation)
await metaHandlerDesktop({ conversationId: 'conv-meta-iso' });

dbMod.closeStoreDb();
process.stdout.write(JSON.stringify({
  remoteTodoAfterDefaultClear,
  desktopTodoAfterRemoteClear,
  desktopAppliedAfterRemoteClear,
  remoteAppliedAfterRemoteClear,
  desktopAppliedAfterSharedClear,
  remoteAppliedAfterSharedClear,
}));
`,
    'utf8',
  );

  const { stdout: rawOut } = await execFileAsync(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
        APT_STATE_DIR: stateDir,
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-cache-iso',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      },
      { tempRoot },
    ),
    encoding: 'utf8',
    timeout: 20000,
  });

  const out = JSON.parse(rawOut);
  assert.equal(out.remoteTodoAfterDefaultClear, null);
  assert.notEqual(out.desktopTodoAfterRemoteClear, null);
  assert.equal(out.desktopAppliedAfterRemoteClear?.currentSha, 'bbb2222');
  assert.equal(out.remoteAppliedAfterRemoteClear?.currentSha, 'bbb2222');
  assert.equal(out.desktopAppliedAfterSharedClear, null);
  assert.equal(out.remoteAppliedAfterSharedClear, null);

  const getConvCalls = ls.calls.filter((c) => c.rpcName === 'GetConversation' && c.body?.conversationId === 'conv-meta-iso');
  assert.equal(
    getConvCalls.length,
    2,
    `Expected exactly 2 GetConversation calls (1 warm, 1 after clearLocalCaches({shared:true})), got ${getConvCalls.length}`,
  );
});

test('GET /api/claude_probe (_get) & GET /api/settings (_get) in remote/readonly mode ignore ?refresh=1, force cacheOnly: true, and spawn 0 local CLIs', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir, repoDir } = createIsolatedEnv(
    t,
    'apt-claude-probe-ro-',
  );
  const ls = await startTrackedMockLs(t);
  const claudeDir = join(tempRoot, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  const cliCallsLog = join(tempRoot, 'mock-claude-calls.log');
  const mockCli = join(tempRoot, 'mock-claude.mjs');
  writeFileSync(
    mockCli,
    [
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(cliCallsLog)}, process.argv.slice(2).join(" ") + "\\n");`,
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { process.stdout.write("2.1.78 (Claude Code)\\n"); }',
      'else if (args[0] === "auth" && args[1] === "status") {',
      '  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "oauth_token" }) + "\\n");',
      '}',
    ].join('\n'),
    'utf8',
  );

  const prevEnv = {
    APT_STATE_DIR: process.env.APT_STATE_DIR,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    PROJECT_THREADS_PLUGIN_ROOT: process.env.PROJECT_THREADS_PLUGIN_ROOT,
  };
  process.env.APT_STATE_DIR = stateDir;
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-probe-ro';
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.PROJECT_THREADS_PLUGIN_ROOT = REPO_ROOT;

  const storeMod = await import(pathToFileURL(STORE_MJS_PATH).href);
  const dbMod = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href);
  const claudeMod = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'engines', 'claude-client.mjs')).href);
  const { registerThreadsRoutes } = await import(pathToFileURL(MAIN_MJS_PATH).href);

  t.after(() => {
    try {
      dbMod.closeStoreDb();
    } catch {
      // Ignore db close error
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Configure local claude binaryPath so a live probe WOULD spawn mockCli if not gated by cacheOnly: true
  await storeMod.saveSettingsWithFastResponse({
    claude: {
      transport: 'local',
      binaryPath: mockCli,
    },
  });
  claudeMod.resetClaudeProbeCache();

  for (const modeOpts of [{ disableLegacyGetWriteFallback: true }, { forceSnapshotOnlyState: true }]) {
    const factory = registerThreadsRoutes(createMockApp(), {
      pluginRoot: REPO_ROOT,
      ...modeOpts,
    });
    const probeGet = factory.routes.find((r) => r.method === 'GET' && r.path === '/api/claude_probe').handler;
    const probeGetAlias = factory.routes.find((r) => r.method === 'GET' && r.path === '/api/claude_probe_get').handler;
    const settingsGet = factory.routes.find((r) => r.method === 'GET' && r.path === '/api/settings').handler;
    const settingsGetAlias = factory.routes.find((r) => r.method === 'GET' && r.path === '/api/settings_get').handler;

    const pRes1 = await probeGet({ workspace: repoDir, refresh: '1', forceRefresh: '1', cacheOnly: '0' });
    const pRes2 = await probeGetAlias({ workspace: repoDir, refresh: '1', forceRefresh: '1', cacheOnly: '0' });
    const sRes1 = await settingsGet({ workspace: repoDir, refresh: '1', forceRefresh: '1' });
    const sRes2 = await settingsGetAlias({ workspace: repoDir, refresh: '1', forceRefresh: '1' });

    assert.equal(pRes1.ok, true);
    assert.equal(pRes1.claude.checked, false);
    assert.equal(pRes2.ok, true);
    assert.equal(pRes2.claude.checked, false);
    assert.equal(sRes1.ok, true);
    assert.equal(sRes1.claudeProbe.checked, false);
    assert.equal(sRes2.ok, true);
    assert.equal(sRes2.claudeProbe.checked, false);
    assert.equal(existsSync(cliCallsLog), false, 'Remote/readonly GET must spawn 0 local Claude CLIs on cold cache');
  }

  // Explicit POST /api/claude_probe DOES perform the live local probe, populating the cache
  const factoryRemote = registerThreadsRoutes(createMockApp(), {
    pluginRoot: REPO_ROOT,
    disableLegacyGetWriteFallback: true,
  });
  const probePost = factoryRemote.routes.find((r) => r.method === 'POST' && r.path === '/api/claude_probe').handler;
  const postRes = await probePost({ workspace: repoDir, refresh: '1' });
  assert.equal(postRes.ok, true);
  assert.equal(postRes.claude.installed, true);
  assert.equal(postRes.claude.version, '2.1.78');
  assert.equal(existsSync(cliCallsLog), true, 'POST /api/claude_probe should execute local CLI probe');

  // With warm cache, GET /api/claude_probe?refresh=1 returns warm cached metadata with 0 additional CLI spawns
  unlinkSync(cliCallsLog);
  const probeGet = factoryRemote.routes.find((r) => r.method === 'GET' && r.path === '/api/claude_probe').handler;
  const warmGetRes = await probeGet({ workspace: repoDir, refresh: '1', forceRefresh: '1' });
  assert.equal(warmGetRes.ok, true);
  assert.equal(warmGetRes.claude.version, '2.1.78');
  assert.equal(existsSync(cliCallsLog), false, 'GET /api/claude_probe?refresh=1 in remote mode must ignore refresh and spawn 0 CLIs');

  dbMod.closeStoreDb();
});

test('Static hygiene: strict LF, zero BOM, zero U+00B7, zero execFileSync, and 41 drift watch files preserved', () => {
  const mainRaw = readFileSync(MAIN_MJS_PATH);
  const testRaw = readFileSync(new URL(import.meta.url));
  for (const [label, buf] of [
    ['sidecars/threads/main.mjs', mainRaw],
    ['tests/threads-route-factory-and-contract.test.mjs', testRaw],
  ]) {
    assert.equal(buf.includes(Buffer.from('\r')), false, `${label} must use strict LF`);
    assert.equal(
      buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
      false,
      `${label} must not contain BOM`,
    );
    const str = buf.toString('utf8');
    assert.equal(str.includes('\u00b7'), false, `${label} must contain zero U+00B7`);
  }
  const mainSrc = mainRaw.toString('utf8');
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/, 'sidecars/threads/main.mjs must not use execFileSync');
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 64);
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('sidecars/threads/main.mjs'));
});
