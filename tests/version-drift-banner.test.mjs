import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  DEFAULT_DRIFT_WATCH_FILES,
  clearPendingReload,
  createDriftMonitor,
  detectMcpRuntimeDrift,
  evaluatePluginDriftState,
  formatChangedFilesPreview,
  getMcpRuntimeSnapshotPath,
  getPendingReloadPath,
  normalizePluginRootPath,
  readMcpRuntimeSnapshots,
  readPendingReload,
  removeMcpRuntimeSnapshot,
  resolveSystemBootTimeMs,
  writeMcpRuntimeSnapshot,
  writePendingReload,
} from '../lib/version-drift.mjs';
import { applyPluginUpdate, getPluginUpdateStatus, resetUpdateCache } from '../lib/updater.mjs';
import { normalizeKey, saveRegistry, loadRegistry } from '../lib/store.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function createTempEnv(t, prefix = 'pt-drift-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function createFakePluginTree(rootDir, version = '1.2.0-rc.1') {
  for (const rel of DEFAULT_DRIFT_WATCH_FILES) {
    const abs = join(rootDir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    if (rel === 'plugin.json') {
      writeFileSync(abs, JSON.stringify({ name: 'project-threads', version }, null, 2), 'utf8');
    } else {
      writeFileSync(abs, `// initial ${rel} v${version}\n`, 'utf8');
    }
  }
}

function makeMockElement(id = '') {
  const cls = new Set();
  const attrs = new Map();
  const listeners = new Map();
  return {
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    title: '',
    value: '',
    href: '',
    className: '',
    scrolledIntoView: 0,
    options: [],
    classList: {
      add: (...names) => names.forEach((n) => cls.add(n)),
      remove: (...names) => names.forEach((n) => cls.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (cls.has(name)) cls.delete(name);
          else cls.add(name);
        } else if (force) {
          cls.add(name);
        } else {
          cls.delete(name);
        }
      },
      contains: (name) => cls.has(name),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    click: () => {
      for (const fn of listeners.get('click') || []) {
        fn({ currentTarget: null, target: null, preventDefault: () => {}, stopPropagation: () => {} });
      }
    },
    scrollIntoView: () => {
      // Track calls in test harness
    },
  };
}

function loadBoardDriftUiHarness({ locale = 'zh-CN' } = {}) {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const constStart = appJs.indexOf('const EXPECTED_SERVER_API_REVISION');
  const constEnd = appJs.indexOf('const params =', constStart);
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const apiStart = appJs.indexOf('function createApiError(');
  const apiEnd = appJs.indexOf('// ---------- Rich Markdown', apiStart);
  const updStart = appJs.indexOf('// ---------- Plugin Version & Update Checker ----------');
  const updEnd = appJs.indexOf('function openPluginUpdateModal(', updStart);
  const bindStart = appJs.indexOf('const boardDriftDomInit = getBoardDriftDom();');
  const bindEnd = appJs.indexOf('// ---------- Boot & Reactive Polling ----------', bindStart);

  assert.notEqual(constStart, -1);
  assert.notEqual(constEnd, -1);
  assert.notEqual(i18nStart, -1);
  assert.notEqual(i18nEnd, -1);
  assert.notEqual(apiStart, -1);
  assert.notEqual(apiEnd, -1);
  assert.notEqual(updStart, -1);
  assert.notEqual(updEnd, -1);
  assert.notEqual(bindStart, -1);
  assert.notEqual(bindEnd, -1);

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const el = makeMockElement(id);
      if (id === 'settings-update-card') {
        el.scrollIntoView = () => {
          el.scrolledIntoView += 1;
        };
      }
      elements.set(id, el);
    }
    return elements.get(id);
  };

  let openSettingsCalls = 0;

  const ctx = {
    console,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Math,
    JSON,
    doFetch: async () => {
      throw new Error('not needed');
    },
    fetch: async () => {
      throw new Error('not needed');
    },
    document: {
      getElementById: getEl,
      activeElement: null,
    },
    flashToast: () => {},
    applyLocale: () => {},
    esc: (s) => String(s ?? ''),
    relTimeAgo: () => 'just now',
    syncHostConversationScope: async () => false,
    buildScopePayload: (extra = {}) => ({ workspace: '/demo/repo', ...extra }),
    populateDispatchModelSelect: () => {},
    renderSettingsScreen: () => {},
    syncSettingsActionState: () => {},
    readSettingsSlotValue: () => 'inherit',
    loadSettingsData: async () => true,
  };

  vm.runInNewContext(
    `
    ${appJs.slice(constStart, constEnd)}
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = ${JSON.stringify(locale)};
    const L = () => I18N[curLocale] || I18N.en;

    let settingsScreenOpen = false;
    let sidecarFetchSupportsSignal = null;
    let pluginUpdateState = null;
    let pluginUpdateChecking = false;
    let pluginUpdateApplying = false;
    let pluginUpdateAppliedVersion = '';
    let pluginUpdatePollTimer = null;
    let backendVersionMismatch = null;
    let serverCapabilities = new Set();
    let updateCardError = '';
    let updateStatusTimer = null;
    let updateStatusNotice = { text: '', tone: 'ok' };

    const elBtnSettings = document.getElementById('btn-settings');
    const elSettingsUpdateDot = document.getElementById('settings-update-dot');
    const elBoardDriftPill = document.getElementById('btn-board-drift-pill');
    const elLblBoardDriftPill = document.getElementById('lbl-board-drift-pill');
    const elBoardDriftBanner = document.getElementById('board-drift-banner');
    const elBoardDriftTitle = document.getElementById('board-drift-title');
    const elBoardDriftDesc = document.getElementById('board-drift-desc');
    const elBtnBoardDriftDetails = document.getElementById('btn-board-drift-details');
    const elBtnBoardDriftCollapse = document.getElementById('btn-board-drift-collapse');
    const elUpdateCard = document.getElementById('settings-update-card');
    const elUpdateBadge = document.getElementById('update-status-badge');
    const elBtnChannelStable = document.getElementById('btn-channel-stable');
    const elBtnChannelDev = document.getElementById('btn-channel-dev');
    const elBtnUpdateCheck = document.getElementById('btn-update-check');
    const elBtnUpdateApply = document.getElementById('btn-update-apply');
    const elBtnUpdateRelease = document.getElementById('btn-update-release');
    const elUpdateDirtyWarn = document.getElementById('update-dirty-warn');
    const elUpdateNonGitHint = document.getElementById('update-nongit-hint');
    const elUpdateReloadBanner = document.getElementById('update-reload-banner');
    const elUpdateErr = document.getElementById('update-err');
    const elUpdateStatusMsg = document.getElementById('update-status-msg');

    function openSettingsScreen() {
      settingsScreenOpen = true;
      renderUpdateCard();
    }

    ${appJs.slice(apiStart, apiEnd)}
    ${appJs.slice(updStart, updEnd)}
    ${bindStart >= 0 ? appJs.slice(bindStart, bindEnd) : ''}

    renderBoardDriftNotice();
    syncSettingsUpdateDot();

    this.api = {
      I18N,
      EXPECTED_SERVER_API_REVISION,
      inspectServerInfo,
      markStaleBackendMismatch,
      renderBoardDriftNotice,
      setBoardDriftCollapsed,
      syncSettingsUpdateDot,
      renderUpdateCard,
      setLocale(next) { curLocale = next; renderBoardDriftNotice(); syncSettingsUpdateDot(); },
      setAppliedVersion(ver) {
        pluginUpdateAppliedVersion = ver;
        syncSettingsUpdateDot();
        renderBoardDriftNotice();
        if (settingsScreenOpen) renderUpdateCard();
      },
      setSettingsOpen(v) { settingsScreenOpen = Boolean(v); },
      getState() {
        return {
          settingsScreenOpen,
          backendVersionMismatch,
          boardDriftCollapsed,
          lastBoardDriftKey,
          pluginUpdateAppliedVersion,
        };
      },
    };
    `,
    ctx,
  );

  // Track openSettingsScreen triggers cleanly via details button
  const origClick = getEl('btn-board-drift-details').click;
  getEl('btn-board-drift-details').click = () => {
    openSettingsCalls += 1;
    origClick();
  };

  return { api: ctx.api, getEl, getOpenSettingsCalls: () => openSettingsCalls };
}

test('Issue #18: createDriftMonitor detects same-version core module changes, manifest bumps, throttling, and fingerprint updates', (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-drift-mon-');
  const pluginDir = join(tempRoot, 'plugin');
  createFakePluginTree(pluginDir, '1.2.0-rc.1');

  let clock = 1000;
  const monitor = createDriftMonitor({
    pluginRoot: pluginDir,
    throttleMs: 1500,
    nowFn: () => clock,
  });

  // 1. Clean baseline
  const r0 = monitor.check();
  assert.equal(r0.drifted, false);
  assert.equal(r0.versionChanged, false);
  assert.equal(r0.filesChanged, false);
  assert.equal(r0.driftReason, '');
  assert.deepEqual(r0.changedFiles, []);
  assert.equal(r0.diskFingerprint, r0.startedFingerprint);

  // 2. Same-version edit to lib/store.mjs + sidecars/threads/app.js + mcp/server.mjs
  writeFileSync(join(pluginDir, 'lib/store.mjs'), '// updated store logic v2\n', 'utf8');
  writeFileSync(join(pluginDir, 'sidecars/threads/app.js'), '// updated app UI v2\n', 'utf8');
  writeFileSync(join(pluginDir, 'mcp/server.mjs'), '// updated mcp server v2\n', 'utf8');

  // Within throttle window (clock = 1500, diff = 500 < 1500) -> cached result returned unless forced
  clock = 1500;
  const rThrottled = monitor.check();
  assert.equal(rThrottled.drifted, false, 'Within throttle window should return cached result');

  // Force check bypasses throttle immediately
  const rForced = monitor.check({ force: true });
  assert.equal(rForced.drifted, true);
  assert.equal(rForced.versionChanged, false);
  assert.equal(rForced.filesChanged, true);
  assert.equal(rForced.driftReason, 'modules_changed');
  assert.equal(rForced.startedVersion, '1.2.0-rc.1');
  assert.equal(rForced.diskVersion, '1.2.0-rc.1');
  assert.deepEqual(rForced.changedFiles, [
    'sidecars/threads/app.js',
    'mcp/server.mjs',
    'lib/store.mjs',
  ]);
  assert.notEqual(rForced.diskFingerprint, r0.startedFingerprint);
  assert.match(rForced.driftSummary, /sidecars\/threads\/app\.js/);

  // 3. Subsequent update to plugin.json version after throttle expires
  clock = 4000;
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'project-threads', version: '1.3.0' }, null, 2),
    'utf8',
  );
  const rVer = monitor.check();
  assert.equal(rVer.drifted, true);
  assert.equal(rVer.versionChanged, true);
  assert.equal(rVer.driftReason, 'version_and_modules_changed');
  assert.equal(rVer.startedVersion, '1.2.0-rc.1');
  assert.equal(rVer.diskVersion, '1.3.0');
  assert.notEqual(rVer.diskFingerprint, rForced.diskFingerprint);
  assert.match(rVer.driftSummary, /v1\.2\.0-rc\.1 -> v1\.3\.0/);

  // Preview helper formats cleanly without U+00B7
  assert.equal(formatChangedFilesPreview(['a.mjs', 'b.mjs', 'c.mjs'], 2), 'a.mjs, b.mjs (+1)');

  // 4. Backward clock jump (e.g. NTP adjustment) bypasses throttle rather than getting stuck on stale cache
  clock = 500;
  writeFileSync(join(pluginDir, 'lib/transcript.mjs'), '// updated after backward clock jump\n', 'utf8');
  writeFileSync(join(pluginDir, 'lib/memory.mjs'), '// updated memory module\n', 'utf8');
  writeFileSync(join(pluginDir, 'scripts/run-hook.cmd'), '@echo off\nREM updated hook\n', 'utf8');
  writeFileSync(join(pluginDir, 'scripts/run-hook.sh'), '#!/usr/bin/env sh\n# updated hook\n', 'utf8');
  const rBackwardClock = monitor.check();
  assert.equal(rBackwardClock.drifted, true);
  assert.ok(rBackwardClock.changedFiles.includes('lib/transcript.mjs'));
  assert.ok(rBackwardClock.changedFiles.includes('lib/memory.mjs'));
  assert.ok(rBackwardClock.changedFiles.includes('scripts/run-hook.cmd'));
  assert.ok(rBackwardClock.changedFiles.includes('scripts/run-hook.sh'));
  assert.notEqual(rBackwardClock.diskFingerprint, rVer.diskFingerprint);
});

test('Issue #18: sidecars/threads/main.mjs & lib/updater.mjs isolate PROJECT_THREADS_PLUGIN_ROOT, avoid touching REPO_ROOT git state, and expose rev 10 + force drift', async (t) => {
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-main-drift-');
  const fakePluginRoot = join(tempRoot, 'fake-plugin');
  createFakePluginTree(fakePluginRoot, '1.2.0-rc.1');
  assert.equal(existsSync(join(fakePluginRoot, '.git')), false, 'fakePluginRoot must be a pure non-git fixture');

  const repoBranchBefore = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  const repoHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();

  // Direct lib/updater.mjs isolation check when PROJECT_THREADS_PLUGIN_ROOT is set
  const prevPluginOverride = process.env.PROJECT_THREADS_PLUGIN_ROOT;
  process.env.PROJECT_THREADS_PLUGIN_ROOT = fakePluginRoot;
  resetUpdateCache();
  t.after(() => {
    resetUpdateCache();
    if (prevPluginOverride === undefined) delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
    else process.env.PROJECT_THREADS_PLUGIN_ROOT = prevPluginOverride;
  });
  const directStatus = await getPluginUpdateStatus({ backgroundRefresh: false, stateDir });
  assert.equal(directStatus.isGitInstall, false);
  const directApply = await applyPluginUpdate({ stateDir });
  assert.equal(directApply.ok, false);
  assert.equal(directApply.statusCode, 409);
  assert.equal(directApply.errorCode, 'unmanaged_install_path');

  const sdkShimPath = join(tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method }); globalThis.__PT_ROUTES = this.routes; }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  const loaderHookPath = join(tempRoot, 'loader.mjs');
  writeFileSync(
    loaderHookPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`,
    'utf8',
  );
  const driverPath = join(tempRoot, 'run-main-drift.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const stateRoute = routes.find((r) => r.path === '/api/state' && r.method === 'GET');
const updateStatusRoute = routes.find((r) => r.path === '/api/update_status' && r.method === 'GET');
const updateApplyRoute = routes.find((r) => r.path === '/api/update_apply' && r.method === 'POST');
const res0 = await stateRoute.handler({});
const updStatus = await updateStatusRoute.handler({ bg: '0' });

// Modify core modules (without changing plugin.json version!)
const root = process.env.PROJECT_THREADS_PLUGIN_ROOT;
writeFileSync(join(root, 'lib/store.mjs'), '// modified store in runtime test\\n', 'utf8');
writeFileSync(join(root, 'lib/transcript.mjs'), '// modified transcript in runtime test\\n', 'utf8');
const res1 = await stateRoute.handler({});

// Bump plugin.json version and verify forced check via handleUpdateApply (fast unmanaged local 409 guard)
writeFileSync(join(root, 'plugin.json'), JSON.stringify({ name: 'project-threads', version: '1.3.0' }), 'utf8');
const rawRes2 = await updateApplyRoute.handler({});
const res2 = typeof rawRes2?.body === 'string' ? JSON.parse(rawRes2.body) : rawRes2;

process.stdout.write(JSON.stringify({
  s0: res0.serverInfo,
  updStatus: { isGitInstall: updStatus.isGitInstall, currentVersion: updStatus.currentVersion },
  s1: res1.serverInfo,
  res2: { ok: res2.ok, statusCode: res2.statusCode, errorCode: res2.errorCode, isGitInstall: res2.isGitInstall, serverInfo: res2.serverInfo },
}));
process.exit(0);
`,
    'utf8',
  );

  const { stdout } = await execFileAsync(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      PROJECT_THREADS_PLUGIN_ROOT: fakePluginRoot,
      PROJECT_THREADS_DRIFT_THROTTLE_MS: '0',
    }),
    encoding: 'utf8',
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.s0.apiRevision, 47);
  assert.ok(parsed.s0.capabilities.includes('version_drift_details'));
  assert.equal(parsed.s0.versionDrifted, false);
  assert.deepEqual(parsed.s0.changedFiles, []);
  assert.equal(parsed.updStatus.isGitInstall, false);
  assert.equal(parsed.updStatus.currentVersion, '1.2.0-rc.1');

  // Same-version module update detected!
  assert.equal(parsed.s1.versionDrifted, true);
  assert.equal(parsed.s1.driftReason, 'modules_changed');
  assert.equal(parsed.s1.startedVersion, '1.2.0-rc.1');
  assert.equal(parsed.s1.diskVersion, '1.2.0-rc.1');
  assert.ok(parsed.s1.changedFiles.includes('lib/store.mjs'));
  assert.ok(parsed.s1.changedFiles.includes('lib/transcript.mjs'));

  // Version bump + handleUpdateApply isolated on fakePluginRoot (never touches REPO_ROOT git!)
  assert.equal(parsed.res2.ok, false);
  assert.equal(parsed.res2.statusCode, 409);
  assert.equal(parsed.res2.errorCode, 'unmanaged_install_path');
  assert.equal(parsed.res2.isGitInstall, false);
  assert.equal(parsed.res2.serverInfo.versionDrifted, true);
  assert.equal(parsed.res2.serverInfo.driftReason, 'version_and_modules_changed');
  assert.equal(parsed.res2.serverInfo.startedVersion, '1.2.0-rc.1');
  assert.equal(parsed.res2.serverInfo.diskVersion, '1.3.0');
  assert.notEqual(parsed.res2.serverInfo.diskFingerprint, parsed.s1.diskFingerprint);

  // Guardrail: REPO_ROOT branch & HEAD SHA MUST remain 100% untouched
  const repoBranchAfter = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  const repoHeadAfter = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  assert.equal(repoBranchAfter, repoBranchBefore);
  assert.equal(repoHeadAfter, repoHeadBefore);
});

test('Issue #18: Board header drift banner & compact pill render immediately, support collapse without vanishing, survive polling, re-expand on new drift, and jump to settings', () => {
  const { api, getEl, getOpenSettingsCalls } = loadBoardDriftUiHarness({ locale: 'zh-CN' });

  // 1. Clean state keeps both banner & pill hidden
  api.inspectServerInfo(
    {
      threads: [],
      serverInfo: {
        startedVersion: '1.2.0-rc.1',
        diskVersion: '1.2.0-rc.1',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: false,
        changedFiles: [],
        diskFingerprint: 'fp-clean',
      },
    },
    { fromState: true },
  );
  assert.equal(getEl('board-drift-banner').hidden, true);
  assert.equal(getEl('btn-board-drift-pill').hidden, true);
  assert.equal(getEl('settings-update-dot').hidden, true);

  // 2. Same-version core module drift surfaces immediately on board header (with settings closed!)
  api.inspectServerInfo(
    {
      threads: [],
      serverInfo: {
        startedVersion: '1.2.0-rc.1',
        diskVersion: '1.2.0-rc.1',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: true,
        driftReason: 'modules_changed',
        changedFiles: ['lib/store.mjs', 'mcp/server.mjs'],
        diskFingerprint: 'fp-mod-1',
      },
    },
    { fromState: true },
  );
  assert.equal(getEl('board-drift-banner').hidden, false);
  assert.equal(getEl('btn-board-drift-pill').hidden, true);
  assert.equal(getEl('settings-update-dot').hidden, false);
  assert.equal(getEl('settings-update-dot').classList.contains('is-warn'), true);
  assert.match(getEl('board-drift-title').textContent, /版本漂移|重载/);
  assert.match(getEl('board-drift-desc').textContent, /lib\/store\.mjs, mcp\/server\.mjs/);

  // 3. Collapse banner -> turns into compact header pill (never silently vanishes!)
  getEl('btn-board-drift-collapse').click();
  assert.equal(getEl('board-drift-banner').hidden, true);
  assert.equal(getEl('btn-board-drift-pill').hidden, false);
  assert.equal(getEl('lbl-board-drift-pill').textContent, '需重载');

  // 4. Subsequent polling with same fingerprint preserves collapsed pill state
  api.inspectServerInfo(
    {
      threads: [],
      serverInfo: {
        startedVersion: '1.2.0-rc.1',
        diskVersion: '1.2.0-rc.1',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: true,
        driftReason: 'modules_changed',
        changedFiles: ['lib/store.mjs', 'mcp/server.mjs'],
        diskFingerprint: 'fp-mod-1',
      },
    },
    { fromState: true },
  );
  assert.equal(getEl('board-drift-banner').hidden, true);
  assert.equal(getEl('btn-board-drift-pill').hidden, false);

  // 5. Clicking pill expands banner again
  getEl('btn-board-drift-pill').click();
  assert.equal(getEl('board-drift-banner').hidden, false);
  assert.equal(getEl('btn-board-drift-pill').hidden, true);

  // 6. Collapse again, then detect NEW disk fingerprint -> auto-expands banner for new update
  getEl('btn-board-drift-collapse').click();
  assert.equal(getEl('btn-board-drift-pill').hidden, false);
  api.inspectServerInfo(
    {
      threads: [],
      serverInfo: {
        startedVersion: '1.2.0-rc.1',
        diskVersion: '1.3.0',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: true,
        driftReason: 'version_and_modules_changed',
        changedFiles: ['lib/store.mjs', 'mcp/server.mjs', 'lib/transcript.mjs'],
        diskFingerprint: 'fp-mod-2',
      },
    },
    { fromState: true },
  );
  assert.equal(getEl('board-drift-banner').hidden, false);
  assert.equal(getEl('btn-board-drift-pill').hidden, true);
  assert.match(getEl('board-drift-desc').textContent, /v1\.2\.0-rc\.1 -> v1\.3\.0/);

  // 7. Locale switch updates banner & pill text cleanly across en / zh-TW / zh-CN
  api.setLocale('en');
  assert.match(getEl('board-drift-title').textContent, /Plugin files updated/);
  assert.equal(getEl('lbl-board-drift-pill').textContent, 'Reload');
  api.setLocale('zh-TW');
  assert.match(getEl('board-drift-title').textContent, /偵測到外掛版本漂移/);
  assert.equal(getEl('lbl-board-drift-pill').textContent, '需重載');

  // 8. Clicking Details jumps to settings screen and scrolls update card into view
  getEl('btn-board-drift-details').click();
  assert.equal(getOpenSettingsCalls(), 1);
  assert.equal(api.getState().settingsScreenOpen, true);
  assert.equal(getEl('settings-update-card').scrolledIntoView, 1);
  assert.equal(getEl('update-reload-banner').hidden, false);
  assert.match(getEl('update-reload-banner').textContent, /v1\.2\.0-rc\.1.*v1\.3\.0/);

  // 9. Stale backend (rev 9 < 10) immediately surfaces reload banner on board, and subsequent route 404 preserves versions + collapsed pill
  api.setSettingsOpen(false);
  api.inspectServerInfo(
    {
      threads: [],
      serverInfo: {
        startedVersion: '1.2.0-rc.1',
        diskVersion: '1.3.0',
        apiRevision: 9,
        capabilities: ['update_status', 'update_check', 'update_apply'],
        versionDrifted: false,
      },
    },
    { fromState: true },
  );
  assert.equal(api.getState().backendVersionMismatch?.kind, 'stale_backend');
  assert.equal(getEl('board-drift-banner').hidden, false);
  getEl('btn-board-drift-collapse').click();
  assert.equal(getEl('btn-board-drift-pill').hidden, false);
  api.markStaleBackendMismatch('sidecar_route_not_found');
  assert.equal(api.getState().backendVersionMismatch?.startedVersion, '1.2.0-rc.1');
  assert.equal(api.getState().backendVersionMismatch?.diskVersion, '1.3.0');
  assert.equal(getEl('btn-board-drift-pill').hidden, false, 'Collapsed pill must NOT pop open on stale_backend reason transition');
  assert.equal(getEl('board-drift-banner').hidden, true);

  // 10. One-click update applied version (including same-commit branch switch via serverInfo.appliedUpdate) marks .is-applied & Reload required badge
  api.inspectServerInfo(
    {
      threads: [],
      serverInfo: {
        startedVersion: '1.2.0-rc.1',
        diskVersion: '1.2.0-rc.1',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: true,
        driftReason: 'applied_update',
        changedFiles: [],
        diskFingerprint: 'fp-clean-2',
        appliedUpdate: {
          currentVersion: '1.3.0',
          previousBranch: 'main',
          currentBranch: 'dev',
        },
      },
    },
    { fromState: true },
  );
  assert.equal(api.getState().pluginUpdateAppliedVersion, '1.3.0');
  assert.equal(getEl('board-drift-banner').hidden, false);
  assert.equal(getEl('board-drift-banner').classList.contains('is-applied'), true);
  assert.match(getEl('board-drift-title').textContent, /v1\.3\.0/);
  assert.match(getEl('board-drift-desc').textContent, /main -> dev/);
  api.setSettingsOpen(true);
  api.renderUpdateCard();
  assert.equal(getEl('update-status-badge').textContent, '需重新載入');
  assert.equal(getEl('update-status-badge').className, 'update-badge warn');
  assert.equal(getEl('update-reload-banner').hidden, false);
  assert.match(getEl('update-reload-banner').textContent, /v1\.3\.0/);
});

test('Issue #18: mcp/server.mjs detects disk drift and attaches deduplicated one-time reload notice per snapshot fingerprint', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createTempEnv(t, 'pt-mcp-drift-');
  const fakePluginRoot = join(tempRoot, 'fake-mcp-plugin');
  createFakePluginTree(fakePluginRoot, '1.2.0-rc.1');

  const repoDir = join(tempRoot, 'demo-repo');
  mkdirSync(repoDir, { recursive: true });
  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-mcp-drift-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] DemoRepo',
  };
  reg.threads['pt-demo-thr-001'] = {
    threadId: 'pt-demo-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-worker-mcp-1',
    coordinatorId: 'coord-mcp-drift-1',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Sample worker',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  saveRegistry(reg);

  const child = spawn(process.execPath, ['mcp/server.mjs'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      PROJECT_THREADS_PLUGIN_ROOT: fakePluginRoot,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  let stdoutBuf = '';
  const pendingWaiters = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pendingWaiters.get(msg.id);
      if (resolver) {
        pendingWaiters.delete(msg.id);
        resolver(msg);
      }
    }
  });

  let nextRpcId = 1;
  const callRpc = (method, params = {}) => {
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWaiters.delete(id);
        reject(new Error(`MCP RPC timeout for id=${id} (${method})`));
      }, 8000);
      pendingWaiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  // 1. Handshake & baseline calls without disk drift -> NO notice
  const initResp = await callRpc('initialize', { protocolVersion: '2025-03-26' });
  assert.equal(initResp.result?.serverInfo?.name, 'apt-coordinator');

  const listClean = await callRpc('tools/call', {
    name: 'list_threads',
    arguments: { workspacePath: repoDir, coordinatorId: 'coord-mcp-drift-1' },
  });
  assert.equal(listClean.result?.structuredContent?.pluginDriftNotice, undefined);
  assert.doesNotMatch(listClean.result?.content?.[0]?.text || '', /Plugin Version Drift/);

  // 2. Modify lib/store.mjs on disk (same version) -> first coordination call emits notice ONCE
  writeFileSync(join(fakePluginRoot, 'lib/store.mjs'), '// updated buildWorkerPrompt on disk\n', 'utf8');
  const listDrifted1 = await callRpc('tools/call', {
    name: 'list_threads',
    arguments: { workspacePath: repoDir, coordinatorId: 'coord-mcp-drift-1' },
  });
  const text1 = listDrifted1.result?.content?.[0]?.text || '';
  assert.match(text1, /Plugin Version Drift/);
  assert.match(text1, /lib\/store\.mjs/);
  assert.match(text1, /buildWorkerPrompt/);
  assert.equal(listDrifted1.result?.structuredContent?.pluginDriftNotice?.drifted, true);
  assert.ok(listDrifted1.result?.structuredContent?.pluginDriftNotice?.changedFiles?.includes('lib/store.mjs'));
  const fp1 = listDrifted1.result?.structuredContent?.pluginDriftNotice?.diskFingerprint;
  assert.ok(fp1);

  // 3. Subsequent calls under the SAME disk snapshot are deduplicated (silent)
  const listDedup = await callRpc('tools/call', {
    name: 'list_threads',
    arguments: { workspacePath: repoDir, coordinatorId: 'coord-mcp-drift-1' },
  });
  assert.equal(listDedup.result?.structuredContent?.pluginDriftNotice, undefined);
  assert.doesNotMatch(listDedup.result?.content?.[0]?.text || '', /Plugin Version Drift/);

  const decDedup = await callRpc('tools/call', {
    name: 'manage_decisions',
    arguments: { action: 'list', workspacePath: repoDir, coordinatorId: 'coord-mcp-drift-1' },
  });
  assert.equal(decDedup.result?.structuredContent?.pluginDriftNotice, undefined);
  assert.doesNotMatch(decDedup.result?.content?.[0]?.text || '', /Plugin Version Drift/);

  // 4. Subsequent disk update -> get_thread_detail preserves pure JSON and does NOT consume markdown notice
  writeFileSync(
    join(fakePluginRoot, 'plugin.json'),
    JSON.stringify({ name: 'project-threads', version: '1.3.0' }, null, 2),
    'utf8',
  );
  writeFileSync(join(fakePluginRoot, 'mcp/server.mjs'), '// updated mcp/server.mjs v1.3.0\n', 'utf8');

  const detailResp = await callRpc('tools/call', {
    name: 'get_thread_detail',
    arguments: { threadId: 'thr-001', workspacePath: repoDir, coordinatorId: 'coord-mcp-drift-1' },
  });
  const parsedDetailJson = JSON.parse(detailResp.result?.content?.[0]?.text || '{}');
  assert.equal(parsedDetailJson.localId, 'thr-001');
  assert.equal(detailResp.result?.structuredContent?.pluginDriftNotice, undefined);

  // Next coordinator tool call triggers the new snapshot notice once
  const coordDrifted2 = await callRpc('tools/call', {
    name: 'init_project_coordinator',
    arguments: { workspacePath: repoDir, conversationId: 'coord-mcp-drift-1' },
  });
  const text2 = coordDrifted2.result?.content?.[0]?.text || '';
  assert.match(text2, /Plugin Version Drift/);
  assert.match(text2, /started v1\.2\.0-rc\.1 -> disk v1\.3\.0/);
  assert.equal(coordDrifted2.result?.structuredContent?.pluginDriftNotice?.drifted, true);
  assert.notEqual(coordDrifted2.result?.structuredContent?.pluginDriftNotice?.diskFingerprint, fp1);

  // And deduplicates again immediately afterward
  const listDedup2 = await callRpc('tools/call', {
    name: 'list_threads',
    arguments: { workspacePath: repoDir, coordinatorId: 'coord-mcp-drift-1' },
  });
  assert.equal(listDedup2.result?.structuredContent?.pluginDriftNotice, undefined);
  assert.doesNotMatch(listDedup2.result?.content?.[0]?.text || '', /Plugin Version Drift/);

  child.stdin.end();
});

test('Issue #18 static hygiene: 3-locale I18N keys, HTML/CSS board drift hooks, zero middle dots, zero native dialogs, and strict LF', () => {
  const driftMjs = readFileSync(new URL('../lib/version-drift.mjs', import.meta.url), 'utf8');
  const mainMjs = readFileSync(new URL('../sidecars/threads/main.mjs', import.meta.url), 'utf8');
  const mcpMjs = readFileSync(new URL('../mcp/server.mjs', import.meta.url), 'utf8');
  const indexHtml = readFileSync(new URL('../sidecars/threads/index.html', import.meta.url), 'utf8');
  const themeCss = readFileSync(new URL('../sidecars/threads/theme.css', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');

  // HTML & CSS hooks
  assert.match(indexHtml, /id="btn-board-drift-pill"/);
  assert.match(indexHtml, /id="board-drift-banner"/);
  assert.match(indexHtml, /id="btn-board-drift-details"/);
  assert.match(indexHtml, /id="btn-board-drift-collapse"/);
  assert.match(themeCss, /\.board-drift-pill\s*\{/);
  assert.match(themeCss, /\.board-drift-banner\s*\{/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.board-drift-banner/);
  assert.match(themeCss, /\.settings-update-dot\.is-warn\s*\{/);

  // Backend & MCP integration
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*47\s*;/);
  assert.match(mainMjs, /['"]version_drift_details['"]/);
  assert.match(mainMjs, /createDriftMonitor/);
  assert.match(mcpMjs, /createDriftMonitor/);
  assert.match(mcpMjs, /maybeAttachDriftNotice/);
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*47\s*;/);
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  // Extract I18N and verify all Issue #18 keys in en / zh-CN / zh-TW with zero U+00B7
  const i18nStart = appJs.indexOf('const I18N = {');
  let depth = 0;
  let inBrace = false;
  let i18nEnd = -1;
  for (let i = i18nStart; i < appJs.length; i++) {
    if (appJs[i] === '{') {
      depth++;
      inBrace = true;
    } else if (appJs[i] === '}') {
      depth--;
      if (inBrace && depth === 0) {
        i18nEnd = i + 1;
        break;
      }
    }
  }
  const ctx = {};
  vm.runInNewContext(`${appJs.slice(i18nStart, i18nEnd)}; this.I18N = I18N;`, ctx);
  const { I18N } = ctx;

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of [
      'settingsTipReloadRequired',
      'boardDriftPillLabel',
      'boardDriftPillTip',
      'boardDriftDetailsBtn',
      'boardDriftCollapseTip',
    ]) {
      const val = I18N[loc][k];
      assert.equal(typeof val, 'string', `Missing I18N.${loc}.${k}`);
      assert.ok(val.length > 0);
      assert.equal(val.includes('\u00b7'), false, `I18N.${loc}.${k} must not contain U+00B7`);
    }
    const titleOut = I18N[loc].boardDriftBannerTitle({ kind: 'version_drifted' }, '');
    const descOut = I18N[loc].boardDriftBannerDesc({
      startedVersion: '1.2.0',
      diskVersion: '1.3.0',
      changedFiles: ['lib/store.mjs', 'mcp/server.mjs', 'sidecars/threads/app.js'],
    });
    const detailOut = I18N[loc].updateBackendMismatchBanner('1.2.0', '1.2.0', {
      changedFiles: ['lib/store.mjs'],
    });
    for (const s of [titleOut, descOut, detailOut]) {
      assert.ok(s.length > 0);
      assert.equal(s.includes('\u00b7'), false, `Rendered ${loc} string must not contain U+00B7`);
    }
  }

  for (const [name, content] of [
    ['lib/version-drift.mjs', driftMjs],
    ['sidecars/threads/main.mjs', mainMjs],
    ['mcp/server.mjs', mcpMjs],
    ['sidecars/threads/index.html', indexHtml],
    ['sidecars/threads/theme.css', themeCss],
    ['sidecars/threads/app.js', appJs],
  ]) {
    assert.equal(content.includes('\u00b7'), false, `${name} must not contain U+00B7`);
  }

  for (const rel of [
    '../lib/version-drift.mjs',
    '../sidecars/threads/main.mjs',
    '../mcp/server.mjs',
    '../tests/version-drift-banner.test.mjs',
  ]) {
    const raw = readFileSync(new URL(rel, import.meta.url));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must strictly use LF`);
  }
});

test('Issue #41: mcp/server.mjs writes & cleans runtime snapshot, and cross-process drift isolates pluginRoot, dead PIDs/PPIDs, symlinks & corrupt JSON', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir } = createTempEnv(t, 'pt-mcp-snap-');
  const pluginDir = join(tempRoot, 'plugin-v210');
  const otherPluginDir = join(tempRoot, 'other-plugin');
  createFakePluginTree(pluginDir, '2.0.1');
  createFakePluginTree(otherPluginDir, '9.9.9');

  const runtimeDir = join(stateDir, 'runtime');

  // 1. Spawn real mcp/server.mjs -> writes runtime/mcp-<pid>.json -> clean stdin.end() removes it idempotently
  const child = spawn(process.execPath, ['mcp/server.mjs'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      PROJECT_THREADS_PLUGIN_ROOT: pluginDir,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      if (child.exitCode === null) child.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  let stdoutBuf = '';
  const waiters = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = waiters.get(msg.id);
      if (resolver) {
        waiters.delete(msg.id);
        resolver(msg);
      }
    }
  });

  const initMsg = await new Promise((resolveInit, rejectInit) => {
    const timer = setTimeout(() => rejectInit(new Error('MCP init timeout')), 8000);
    waiters.set(1, (msg) => {
      clearTimeout(timer);
      resolveInit(msg);
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`,
    );
  });
  assert.equal(initMsg.result?.serverInfo?.name, 'apt-coordinator');

  const snapPath = getMcpRuntimeSnapshotPath({ stateDir, pid: child.pid });
  assert.equal(existsSync(snapPath), true, 'mcp/server.mjs must write runtime/mcp-<pid>.json on startup');
  const writtenSnap = JSON.parse(readFileSync(snapPath, 'utf8'));
  assert.equal(writtenSnap.kind, 'mcp');
  assert.equal(writtenSnap.pid, child.pid);
  assert.equal(writtenSnap.ppid, process.pid);
  assert.equal(writtenSnap.version, '2.0.1');
  assert.equal(writtenSnap.pluginRootNorm, normalizePluginRootPath(pluginDir));
  assert.equal(writtenSnap.baseline?.version, '2.0.1');
  assert.ok(writtenSnap.baseline?.fingerprint);

  // Disk unmodified -> detectMcpRuntimeDrift reports zero drift
  const cleanProbe = detectMcpRuntimeDrift({
    pluginRoot: pluginDir,
    stateDir,
  });
  assert.equal(cleanProbe.drifted, false);
  assert.equal(cleanProbe.activeCount, 1);
  assert.deepEqual(cleanProbe.activePids, [child.pid]);
  assert.deepEqual(cleanProbe.stalePids, []);

  // Graceful stdin end triggers idempotent cleanup of mcp-<pid>.json
  const exitDone = new Promise((resolveExit) => child.once('exit', resolveExit));
  child.stdin.end();
  await exitDone;
  assert.equal(existsSync(snapPath), false, 'mcp/server.mjs must remove runtime/mcp-<pid>.json on clean exit');

  // Calling removeMcpRuntimeSnapshot again is idempotent
  assert.equal(removeMcpRuntimeSnapshot({ stateDir, pid: child.pid }), false);

  // 2. Deterministic offline isolation, dead-parent preservation, cross-boot cleanup, corrupt/symlink guards
  const aliveMcpPid = 41001;
  const aliveParentPid = 41000;
  const deadPid = 41002;
  const deadParentAliveChildPid = 41003;
  const deadParentPid = 41999;
  const crossBootReusedPid = 41006;
  const otherRootPid = 41004;
  const corruptDeadPid = 41005;
  const aliveSet = new Set([aliveMcpPid, aliveParentPid, deadParentAliveChildPid, crossBootReusedPid, otherRootPid]);
  const isAlive = (p) => aliveSet.has(Number(p));

  const nowMs = Date.parse('2026-12-01T12:00:00.000Z');
  const uptimeSec = 3600; // Host booted at 11:00:00Z
  const bootTimeMs = resolveSystemBootTimeMs({ nowMs, uptimeSec });
  const currentBootStartedAt = '2026-12-01T11:30:00.000Z';
  const previousBootStartedAt = '2026-12-01T10:50:00.000Z'; // < bootTimeMs - 5000 (cross-boot PID reuse)

  const monOld = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0 });
  // Active MCP on pluginDir started at v2.0.1 in current boot
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir,
    pid: aliveMcpPid,
    ppid: aliveParentPid,
    startedAt: currentBootStartedAt,
    driftMonitor: monOld,
  });
  // Dead PID residue
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir,
    pid: deadPid,
    ppid: aliveParentPid,
    startedAt: currentBootStartedAt,
    driftMonitor: monOld,
  });
  // Alive MCP whose ppid exited (e.g. Windows wrapper/shim exit) -> MUST BE PRESERVED and detect drift!
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir,
    pid: deadParentAliveChildPid,
    ppid: deadParentPid,
    startedAt: currentBootStartedAt,
    driftMonitor: monOld,
  });
  // Cross-boot stale snapshot (even if pid happens to be alive after PID reuse) -> MUST BE CLEANED!
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir,
    pid: crossBootReusedPid,
    ppid: aliveParentPid,
    startedAt: previousBootStartedAt,
    driftMonitor: monOld,
  });
  // Different pluginRoot active MCP (must be isolated & NOT removed)
  const monOther = createDriftMonitor({ pluginRoot: otherPluginDir, throttleMs: 0 });
  writeMcpRuntimeSnapshot({
    pluginRoot: otherPluginDir,
    stateDir,
    pid: otherRootPid,
    ppid: aliveParentPid,
    startedAt: currentBootStartedAt,
    driftMonitor: monOther,
  });
  // Corrupt JSON with dead PID & invalid filename
  writeFileSync(join(runtimeDir, `mcp-${corruptDeadPid}.json`), '{not-valid-json', 'utf8');
  writeFileSync(join(runtimeDir, 'mcp-badname.json'), JSON.stringify({ kind: 'mcp', pid: 41099 }), 'utf8');

  // Symlink guard (create symlink if OS permits)
  const externalSecretPath = join(tempRoot, 'secret-outside.json');
  writeFileSync(
    externalSecretPath,
    JSON.stringify({ kind: 'mcp', pid: 41088, ppid: 1, pluginRoot: pluginDir, version: '0.0.1' }),
    'utf8',
  );
  let symlinkCreated = false;
  try {
    symlinkSync(externalSecretPath, join(runtimeDir, 'mcp-41088.json'));
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode / symlink privilege skips symlink creation cleanly
  }

  // Upgrade pluginDir on disk to v2.1.0 + modify mcp/server.mjs, while otherPluginDir stays at 9.9.9
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'apt', version: '2.1.0' }, null, 2), 'utf8');
  writeFileSync(join(pluginDir, 'mcp/server.mjs'), '// upgraded v2.1.0\n', 'utf8');

  // Case-insensitive & slash variant pluginRoot matching on Windows
  const variantRoot =
    process.platform === 'win32' ? pluginDir.toUpperCase().replace(/\\/g, '/') + '/' : pluginDir + '/';

  const probe = detectMcpRuntimeDrift({
    pluginRoot: variantRoot,
    stateDir,
    isProcessAlive: isAlive,
    nowFn: () => nowMs,
    bootTimeMs,
  });

  assert.equal(probe.drifted, true);
  assert.equal(probe.startedVersion, '2.0.1');
  assert.equal(probe.currentVersion, '2.1.0');
  assert.deepEqual(probe.activePids, [aliveMcpPid, deadParentAliveChildPid]);
  assert.deepEqual(probe.stalePids, [aliveMcpPid, deadParentAliveChildPid]);
  assert.ok(probe.changedFiles.includes('plugin.json'));
  assert.ok(probe.changedFiles.includes('mcp/server.mjs'));

  // Alive PID with dead PPID MUST remain intact; dead PID, cross-boot snapshot & dead corrupt JSON auto-cleaned
  assert.equal(existsSync(join(runtimeDir, `mcp-${deadParentAliveChildPid}.json`)), true, 'Alive MCP with dead PPID must NEVER be deleted');
  assert.equal(existsSync(join(runtimeDir, `mcp-${deadPid}.json`)), false);
  assert.equal(existsSync(join(runtimeDir, `mcp-${crossBootReusedPid}.json`)), false, 'Cross-boot stale snapshot must be cleaned');
  assert.equal(existsSync(join(runtimeDir, `mcp-${corruptDeadPid}.json`)), false);
  assert.equal(existsSync(join(runtimeDir, `mcp-${otherRootPid}.json`)), true);
  assert.equal(existsSync(externalSecretPath), true);
  if (symlinkCreated) {
    assert.equal(probe.activePids.includes(41088), false);
    assert.equal(probe.stalePids.includes(41088), false);
  }

  // Other pluginRoot stays 100% clean (zero cross-root contamination)
  const otherProbe = detectMcpRuntimeDrift({
    pluginRoot: otherPluginDir,
    stateDir,
    isProcessAlive: isAlive,
    nowFn: () => nowMs,
    bootTimeMs,
  });
  assert.equal(otherProbe.drifted, false);
  assert.deepEqual(otherProbe.activePids, [otherRootPid]);

  // Once all alive MCPs on pluginDir exit, drift returns false and snapshots clean up
  aliveSet.delete(aliveMcpPid);
  aliveSet.delete(deadParentAliveChildPid);
  const afterAllDead = detectMcpRuntimeDrift({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: isAlive,
    nowFn: () => nowMs,
    bootTimeMs,
  });
  assert.equal(afterAllDead.drifted, false);
  assert.equal(afterAllDead.activeCount, 0);
  assert.equal(existsSync(join(runtimeDir, `mcp-${aliveMcpPid}.json`)), false);
  assert.equal(existsSync(join(runtimeDir, `mcp-${deadParentAliveChildPid}.json`)), false);
});

test('Issue #41: Sidecar hot-restarted on new version + stale MCP lights up board banner, settings dot, badge, vX -> vY pill, 3-locale MCP copy, and auto-recovers when MCP restarts', () => {
  const { api, getEl } = loadBoardDriftUiHarness({ locale: 'zh-CN' });

  // 1. Hot-restarted Sidecar (2.1.0) + reloaded Webview + stale MCP (2.0.1)
  api.inspectServerInfo(
    {
      threads: [],
      serverInfo: {
        startedVersion: '2.0.1',
        sidecarStartedVersion: '2.1.0',
        diskVersion: '2.1.0',
        currentVersion: '2.1.0',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: true,
        driftSource: 'mcp',
        driftReason: 'mcp_version_and_modules_changed',
        changedFiles: ['plugin.json', 'mcp/server.mjs'],
        diskFingerprint: 'fp-mcp-210',
        mcpDrift: {
          drifted: true,
          startedVersion: '2.0.1',
          currentVersion: '2.1.0',
          changedFiles: ['plugin.json', 'mcp/server.mjs'],
          stalePids: [52001],
          activePids: [52001],
          activeCount: 1,
          staleCount: 1,
        },
        appliedUpdate: null,
      },
    },
    { fromState: true },
  );

  assert.equal(api.getState().backendVersionMismatch?.kind, 'version_drifted');
  assert.equal(api.getState().backendVersionMismatch?.driftSource, 'mcp');
  assert.equal(getEl('board-drift-banner').hidden, false);
  assert.equal(getEl('board-drift-banner').classList.contains('is-applied'), false);
  assert.match(getEl('board-drift-title').textContent, /MCP/);
  assert.match(getEl('board-drift-desc').textContent, /v2\.0\.1 -> v2\.1\.0/);
  assert.equal(getEl('settings-update-dot').hidden, false);
  assert.equal(getEl('settings-update-dot').classList.contains('is-warn'), true);

  api.setSettingsOpen(true);
  api.renderUpdateCard();
  assert.equal(getEl('update-status-badge').textContent, '需重载插件');
  assert.equal(getEl('update-status-badge').className, 'update-badge warn');
  assert.match(getEl('val-update-current').innerHTML, /update-pill warn.*v2\.0\.1 -&gt; v2\.1\.0|update-pill warn.*v2\.0\.1 -> v2\.1\.0/);
  assert.equal(getEl('update-reload-banner').hidden, false);
  assert.equal(getEl('update-reload-banner').classList.contains('warn'), true);
  assert.match(getEl('update-reload-banner').textContent, /侧边栏已热更新.*MCP 协调器.*v2\.0\.1 -> v2\.1\.0/);

  // 2. Verify en & zh-TW MCP copy and pending_reload / both copy with zero U+00B7
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    api.setLocale(loc);
    api.renderBoardDriftNotice();
    api.renderUpdateCard();
    const bannerText = getEl('update-reload-banner').textContent;
    const titleText = getEl('board-drift-title').textContent;
    const descText = getEl('board-drift-desc').textContent;
    for (const s of [bannerText, titleText, descText]) {
      assert.match(s, /MCP/);
      assert.equal(s.includes('\u00b7'), false, `${loc} MCP copy must not contain U+00B7`);
    }
    const bothText = api.I18N[loc].updateBackendMismatchBanner('2.0.1', '2.1.0', {
      driftSource: 'both',
      changedFiles: ['mcp/server.mjs'],
    });
    const pendingText = api.I18N[loc].updateBackendMismatchBanner('2.0.1', '2.1.0', {
      driftSource: 'pending_reload',
      changedFiles: [],
    });
    for (const s of [bothText, pendingText]) {
      assert.match(s, /MCP/);
      assert.equal(s.includes('\u00b7'), false);
    }
  }

  // 3. MCP restarts on new version -> server returns driftSource: 'none', versionDrifted: false -> UI auto-recovers
  api.setLocale('zh-CN');
  api.inspectServerInfo(
    {
      threads: [],
      currentVersion: '2.1.0',
      checkedAt: '2026-12-01T00:00:00Z',
      serverInfo: {
        startedVersion: '2.1.0',
        sidecarStartedVersion: '2.1.0',
        diskVersion: '2.1.0',
        currentVersion: '2.1.0',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: false,
        driftSource: 'none',
        changedFiles: [],
        diskFingerprint: 'fp-mcp-210',
        mcpDrift: {
          drifted: false,
          startedVersion: '2.1.0',
          currentVersion: '2.1.0',
          changedFiles: [],
          stalePids: [],
          activePids: [52002],
          activeCount: 1,
          staleCount: 0,
        },
        appliedUpdate: null,
      },
    },
    { fromState: true },
  );
  assert.equal(api.getState().backendVersionMismatch, null);
  assert.equal(getEl('board-drift-banner').hidden, true);
  assert.equal(getEl('btn-board-drift-pill').hidden, true);
  assert.equal(getEl('settings-update-dot').hidden, true);
  assert.equal(getEl('update-reload-banner').hidden, true);
});

test('Issue #41: evaluatePluginDriftState handles pending-reload transition fallback (hotRestartedPid, >=2.1.1 fast-clear, sequential merge) and auto-clears safely', (t) => {
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-pending-trans-');
  const pluginDir = join(tempRoot, 'plugin');
  createFakePluginTree(pluginDir, '2.1.1');

  const sidecarPid1 = 60999;
  const sidecarPid2 = 61001;
  const sidecarPid3 = 61002;
  const hostPpid = 61000;
  let nowClock = Date.parse('2026-12-01T10:00:00.000Z');
  const alivePids = new Set([sidecarPid2, sidecarPid3, hostPpid]);
  const isAlive = (p) => alivePids.has(Number(p));

  // Transition scenario: v2.0.1 old MCP wrote NO snapshot, so staleMcpPids is []
  writePendingReload({
    pluginRoot: pluginDir,
    stateDir,
    fromVersion: '2.0.1',
    toVersion: '2.1.1',
    fromCommit: 'aaa1111',
    toCommit: 'bbb2222',
    codeChanged: true,
    appliedAt: new Date(nowClock).toISOString(),
    appliedByPid: sidecarPid1,
    appliedByPpid: hostPpid,
    staleMcpPids: [],
    isProcessAlive: isAlive,
  });
  const initialPending = readPendingReload({ pluginRoot: pluginDir, stateDir });
  assert.ok(initialPending);
  assert.equal(initialPending.hotRestartedPid, 0);

  // Hot-restarted Sidecar P2 (2.1.1) checks drift: stamps hotRestartedPid = P2 ONCE and keeps pending_reload
  const monSidecar = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0, nowFn: () => nowClock });
  const eval1 = evaluatePluginDriftState({
    pluginRoot: pluginDir,
    stateDir,
    driftMonitor: monSidecar,
    force: true,
    isProcessAlive: isAlive,
    nowFn: () => nowClock,
    currentPid: sidecarPid2,
  });
  assert.equal(eval1.versionDrifted, true);
  assert.equal(eval1.driftSource, 'pending_reload');
  assert.equal(eval1.startedVersion, '2.0.1');
  assert.equal(eval1.diskVersion, '2.1.1');
  assert.equal(eval1.sidecarStartedVersion, '2.1.1');
  assert.equal(eval1.pendingReload?.hotRestartedPid, sidecarPid2);

  // Even if host PPID exits on P2's subsequent polls, P2 MUST NOT prematurely clear or rewrite disk repeatedly
  alivePids.delete(hostPpid);
  const pendingPath = getPendingReloadPath({ stateDir });
  const mtimeAfterStamp = statSync(pendingPath).mtimeMs;
  const eval2 = evaluatePluginDriftState({
    pluginRoot: pluginDir,
    stateDir,
    driftMonitor: monSidecar,
    force: true,
    isProcessAlive: isAlive,
    nowFn: () => nowClock + 2000,
    currentPid: sidecarPid2,
  });
  assert.equal(eval2.versionDrifted, true);
  assert.equal(eval2.driftSource, 'pending_reload');
  assert.equal(statSync(pendingPath).mtimeMs, mtimeAfterStamp, 'P2 subsequent polls must not rewrite pending-reload.json');

  // Path A: New v2.1.1 MCP starts and writes aligned snapshot -> immediately clears pending-reload.json!
  const newMcpPid = 61005;
  alivePids.add(newMcpPid);
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir,
    pid: newMcpPid,
    ppid: hostPpid,
    startedAt: new Date(nowClock).toISOString(),
    driftMonitor: monSidecar,
  });
  const evalAfterNewMcp = evaluatePluginDriftState({
    pluginRoot: pluginDir,
    stateDir,
    driftMonitor: monSidecar,
    force: true,
    isProcessAlive: isAlive,
    nowFn: () => nowClock,
    uptimeSec: 3600,
    currentPid: sidecarPid2,
  });
  assert.equal(evalAfterNewMcp.versionDrifted, false);
  assert.equal(evalAfterNewMcp.driftSource, 'none');
  assert.equal(readPendingReload({ pluginRoot: pluginDir, stateDir }), null);

  // Path B: User manually toggles plugin / reloads window -> second restart P3 (P3 !== P1 && P3 !== P2) immediately clears!
  alivePids.delete(newMcpPid);
  removeMcpRuntimeSnapshot({ stateDir, pid: newMcpPid });
  writePendingReload({
    pluginRoot: pluginDir,
    stateDir,
    fromVersion: '2.0.1',
    toVersion: '2.1.1',
    fromCommit: 'aaa1111',
    toCommit: 'bbb2222',
    codeChanged: true,
    appliedAt: new Date(nowClock).toISOString(),
    appliedByPid: sidecarPid1,
    appliedByPpid: hostPpid,
    staleMcpPids: [],
    isProcessAlive: isAlive,
  });
  // P2 observes first hot-restart
  const evalP2 = evaluatePluginDriftState({
    pluginRoot: pluginDir,
    stateDir,
    driftMonitor: monSidecar,
    force: true,
    isProcessAlive: isAlive,
    nowFn: () => nowClock,
    currentPid: sidecarPid2,
  });
  assert.equal(evalP2.versionDrifted, true);
  // P3 restarts after user manually toggled APT -> immediately clears even without MCP snapshot
  const evalP3 = evaluatePluginDriftState({
    pluginRoot: pluginDir,
    stateDir,
    driftMonitor: monSidecar,
    force: true,
    isProcessAlive: isAlive,
    nowFn: () => nowClock + 3000,
    currentPid: sidecarPid3,
  });
  assert.equal(evalP3.versionDrifted, false);
  assert.equal(evalP3.driftSource, 'none');
  assert.equal(readPendingReload({ pluginRoot: pluginDir, stateDir }), null);

  // Path C: When fromVersion >= 2.1.1 (snapshot-capable) & activeCount === 0 at apply, P2 auto-clears immediately (no 15m lock!)
  createFakePluginTree(pluginDir, '2.1.2');
  const monSidecar212 = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0, nowFn: () => nowClock });
  writePendingReload({
    pluginRoot: pluginDir,
    stateDir,
    fromVersion: '2.1.1',
    toVersion: '2.1.2',
    fromCommit: 'bbb2222',
    toCommit: 'ccc3333',
    codeChanged: true,
    appliedAt: new Date(nowClock).toISOString(),
    appliedByPid: sidecarPid1,
    appliedByPpid: hostPpid,
    staleMcpPids: [],
    activeMcpCountAtApply: 0,
    isProcessAlive: isAlive,
  });
  const eval212 = evaluatePluginDriftState({
    pluginRoot: pluginDir,
    stateDir,
    driftMonitor: monSidecar212,
    force: true,
    isProcessAlive: isAlive,
    nowFn: () => nowClock + 1000,
    currentPid: sidecarPid2,
  });
  assert.equal(eval212.versionDrifted, false);
  assert.equal(eval212.driftSource, 'none');
  assert.equal(readPendingReload({ pluginRoot: pluginDir, stateDir }), null);

  // Path D: TTL expiration fallback auto-clears pending-reload.json for older transition builds
  createFakePluginTree(pluginDir, '2.1.1');
  const monSidecar211 = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0, nowFn: () => nowClock });
  writePendingReload({
    pluginRoot: pluginDir,
    stateDir,
    fromVersion: '2.0.1',
    toVersion: '2.1.1',
    fromCommit: 'aaa1111',
    toCommit: 'bbb2222',
    codeChanged: true,
    appliedAt: new Date(nowClock).toISOString(),
    appliedByPid: sidecarPid1,
    appliedByPpid: hostPpid,
    staleMcpPids: [],
    isProcessAlive: isAlive,
  });
  nowClock += 20 * 60 * 1000;
  const evalAfterTtl = evaluatePluginDriftState({
    pluginRoot: pluginDir,
    stateDir,
    driftMonitor: monSidecar211,
    force: true,
    isProcessAlive: isAlive,
    nowFn: () => nowClock,
    currentPid: sidecarPid2,
    pendingReloadTtlMs: 15 * 60 * 1000,
  });
  assert.equal(evalAfterTtl.versionDrifted, false);
  assert.equal(evalAfterTtl.driftSource, 'none');
  assert.equal(existsSync(getPendingReloadPath({ stateDir })), false);

  // Path E: Sequential updates merge preserves earliest fromVersion, fromCommit, previousBranch, codeChanged and resets hotRestartedPid
  createFakePluginTree(pluginDir, '2.1.0');
  const monSidecar210 = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0, nowFn: () => nowClock });
  writePendingReload({
    pluginRoot: pluginDir,
    stateDir,
    fromVersion: '2.0.1',
    toVersion: '2.1.0',
    fromCommit: 'aaa1111',
    toCommit: 'bbb2222',
    previousBranch: 'main',
    currentBranch: 'dev',
    codeChanged: true,
    appliedAt: new Date(nowClock).toISOString(),
    appliedByPid: sidecarPid1,
    staleMcpPids: [],
    isProcessAlive: isAlive,
  });
  // Simulate hot-restart stamp before second update arrives
  evaluatePluginDriftState({
    pluginRoot: pluginDir,
    stateDir,
    driftMonitor: monSidecar210,
    force: true,
    isProcessAlive: isAlive,
    nowFn: () => nowClock,
    currentPid: sidecarPid2,
  });
  assert.equal(readPendingReload({ pluginRoot: pluginDir, stateDir })?.hotRestartedPid, sidecarPid2);
  createFakePluginTree(pluginDir, '2.1.1');
  writePendingReload({
    pluginRoot: pluginDir,
    stateDir,
    fromVersion: '2.1.0',
    toVersion: '2.1.1',
    fromCommit: 'bbb2222',
    toCommit: 'ccc3333',
    previousBranch: 'dev',
    currentBranch: 'dev',
    codeChanged: false,
    appliedAt: new Date(nowClock + 5000).toISOString(),
    appliedByPid: sidecarPid2,
    staleMcpPids: [],
    isProcessAlive: isAlive,
  });
  const merged = readPendingReload({ pluginRoot: pluginDir, stateDir });
  assert.equal(merged?.fromVersion, '2.0.1');
  assert.equal(merged?.fromCommit, 'aaa1111');
  assert.equal(merged?.previousBranch, 'main');
  assert.equal(merged?.toVersion, '2.1.1');
  assert.equal(merged?.toCommit, 'ccc3333');
  assert.equal(merged?.codeChanged, true);
  assert.equal(merged?.hotRestartedPid, 0);
  clearPendingReload({ pluginRoot: pluginDir, stateDir });
});

test('Issue #41 review regressions: Windows extended/UNC/file URI normalization, safe runtime dir symlink guard, non-truncating atomic writes, startedAt sorting, signal exit codes, and same-version pending_reload SHA pills', (t) => {
  // 1. P1-3: normalizePluginRootPath handles \\?\C:\..., \\?\UNC\..., file:// URIs and rejects malformed/control URIs
  assert.equal(
    normalizePluginRootPath('\\\\?\\C:\\Users\\Demo\\APT\\'),
    normalizePluginRootPath('C:\\Users\\Demo\\APT'),
  );
  assert.equal(
    normalizePluginRootPath('\\\\?\\UNC\\Server\\Share\\APT\\'),
    '//server/share/apt',
  );
  assert.equal(
    normalizePluginRootPath('\\\\Server\\Share\\APT/'),
    '//server/share/apt',
  );
  assert.equal(
    normalizePluginRootPath('file:///C:/Users/Demo/APT/'),
    normalizePluginRootPath('C:\\Users\\Demo\\APT'),
  );
  assert.equal(
    normalizePluginRootPath('file://localhost/C:/Users/Demo/APT'),
    normalizePluginRootPath('C:\\Users\\Demo\\APT'),
  );
  assert.equal(normalizePluginRootPath('file:relative/path'), '');
  assert.equal(normalizePluginRootPath('file://relative/path'), '');
  assert.equal(normalizePluginRootPath('file:///C:/bad%ZZpath'), '');
  assert.equal(normalizePluginRootPath('file:///C:/valid?query=1'), '');
  assert.equal(normalizePluginRootPath('C:\\bad\u0007path'), '');

  // 2. P1-4: ensureSafeRuntimeDir blocks symlinked stateDir/runtime escape and writeJsonAtomicSafe never truncates target directly
  const { tempRoot } = createTempEnv(t, 'pt-safe-rt-');
  const outsideDir = join(tempRoot, 'outside-target');
  mkdirSync(outsideDir, { recursive: true });
  const linkStateDir = join(tempRoot, 'symlink-state');
  let dirSymlinkCreated = false;
  try {
    symlinkSync(outsideDir, linkStateDir, process.platform === 'win32' ? 'junction' : 'dir');
    dirSymlinkCreated = true;
  } catch {
    // Skip directory symlink test if OS blocks creation
  }
  const normalStateWithLinkRuntime = join(tempRoot, 'normal-state-link-rt');
  mkdirSync(normalStateWithLinkRuntime, { recursive: true });
  let rtSubSymlinkCreated = false;
  try {
    symlinkSync(
      outsideDir,
      join(normalStateWithLinkRuntime, 'runtime'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    rtSubSymlinkCreated = true;
  } catch {
    // Skip runtime symlink test if OS blocks creation
  }
  const pluginDir = join(tempRoot, 'plugin');
  createFakePluginTree(pluginDir, '2.0.1');
  if (dirSymlinkCreated) {
    const blockedWrite = writeMcpRuntimeSnapshot({
      pluginRoot: pluginDir,
      stateDir: linkStateDir,
      pid: 71001,
      ppid: 1,
    });
    assert.equal(blockedWrite.ok, false, 'Must refuse writing into symlink/junction stateDir');
    assert.equal(existsSync(join(outsideDir, 'runtime', 'mcp-71001.json')), false);
  }
  if (rtSubSymlinkCreated) {
    writeFileSync(
      join(outsideDir, 'mcp-71002.json'),
      JSON.stringify({ kind: 'mcp', pid: 71002, ppid: 1, pluginRoot: pluginDir, version: '1.0.0' }),
      'utf8',
    );
    const blockedRtWrite = writeMcpRuntimeSnapshot({
      pluginRoot: pluginDir,
      stateDir: normalStateWithLinkRuntime,
      pid: 71003,
      ppid: 1,
    });
    assert.equal(blockedRtWrite.ok, false, 'Must refuse writing into symlink/junction runtime subdir');
    assert.equal(existsSync(join(outsideDir, 'mcp-71003.json')), false);
    const blockedRtRead = readMcpRuntimeSnapshots({
      pluginRoot: pluginDir,
      stateDir: normalStateWithLinkRuntime,
      isProcessAlive: (p) => Number(p) === 71002,
    });
    assert.deepEqual(blockedRtRead.snapshots, [], 'Must refuse reading escaped symlink/junction runtime subdir');
  }
  const driftMjs = readFileSync(new URL('../lib/version-drift.mjs', import.meta.url), 'utf8');
  const atomicStart = driftMjs.indexOf('function writeJsonAtomicSafe(');
  const atomicEnd = driftMjs.indexOf('function readJsonRegularFileSafe(', atomicStart);
  const atomicBody = driftMjs.slice(atomicStart, atomicEnd);
  assert.equal(
    atomicBody.includes('writeFileSync(targetPath') || atomicBody.includes('writeFileSync(safeTarget'),
    false,
    'writeJsonAtomicSafe must NEVER fall back to truncating targetPath directly',
  );

  // 3. P2-8: Multi-stale MCP selection sorts by earliest startedAt (not smaller wrapped PID)
  const { stateDir: sortStateDir } = createTempEnv(t, 'pt-sort-mcp-');
  const aliveSortPids = new Set([10002, 50001]);
  const monSortOld = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0 });
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir: sortStateDir,
    pid: 10002,
    ppid: 1,
    startedAt: '2026-12-01T09:00:00.000Z',
    version: '2.0.1',
    driftMonitor: monSortOld,
  });
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir: sortStateDir,
    pid: 50001,
    ppid: 1,
    startedAt: '2026-12-01T08:00:00.000Z',
    version: '2.0.0',
    driftMonitor: monSortOld,
  });
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'apt', version: '2.1.0' }), 'utf8');
  const sortProbe = detectMcpRuntimeDrift({
    pluginRoot: pluginDir,
    stateDir: sortStateDir,
    isProcessAlive: (p) => aliveSortPids.has(Number(p)),
    nowFn: () => Date.parse('2026-12-01T10:00:00.000Z'),
    uptimeSec: 10800,
  });
  assert.deepEqual(sortProbe.activePids, [50001, 10002]);
  assert.equal(sortProbe.startedVersion, '2.0.0', 'Must pick earliest startedAt MCP version regardless of smaller wrapped PID');

  // 4. P2-5: mcp/server.mjs preserves exitCode and uses standard 130/143 signal exit codes
  const mcpSrc = readFileSync(new URL('../mcp/server.mjs', import.meta.url), 'utf8');
  assert.match(mcpSrc, /process\.once\('SIGINT'[\s\S]*?process\.exit\(process\.exitCode\s*\?\?\s*130\)/);
  assert.match(mcpSrc, /process\.once\('SIGTERM'[\s\S]*?process\.exit\(process\.exitCode\s*\?\?\s*143\)/);

  // 5. P2-6: Frontend same-version pending_reload renders SHA diff pills and same-version+same-SHA warn pill
  const { api, getEl } = loadBoardDriftUiHarness({ locale: 'zh-CN' });
  api.setSettingsOpen(true);
  api.inspectServerInfo(
    {
      threads: [],
      currentVersion: '2.1.0',
      isGitInstall: true,
      currentBranch: 'dev',
      currentShortSha: 'bbb2222',
      serverInfo: {
        startedVersion: '2.1.0',
        sidecarStartedVersion: '2.1.0',
        diskVersion: '2.1.0',
        currentVersion: '2.1.0',
        startedGitSha: 'bbb2222',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: true,
        driftSource: 'pending_reload',
        driftReason: 'pending_reload',
        changedFiles: [],
        pendingReload: {
          fromVersion: '2.1.0',
          toVersion: '2.1.0',
          fromCommit: 'aaa111199999',
          toCommit: 'bbb222288888',
          codeChanged: true,
        },
        appliedUpdate: null,
      },
    },
    { fromState: true },
  );
  assert.equal(api.getState().backendVersionMismatch?.startedGitSha, 'aaa1111');
  assert.match(getEl('board-drift-desc').textContent, /aaa1111 -> bbb2222/);
  api.renderUpdateCard();
  assert.match(getEl('val-update-current').innerHTML, /update-pill warn.*aaa1111 -&gt; bbb2222|update-pill warn.*aaa1111 -> bbb2222/);

  // Same-version + same-SHA (non-git or missing commit diff) pending_reload still shows warn pill
  api.inspectServerInfo(
    {
      threads: [],
      currentVersion: '2.1.0',
      serverInfo: {
        startedVersion: '2.1.0',
        sidecarStartedVersion: '2.1.0',
        diskVersion: '2.1.0',
        currentVersion: '2.1.0',
        apiRevision: api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
        versionDrifted: true,
        driftSource: 'pending_reload',
        driftReason: 'pending_reload',
        changedFiles: [],
        pendingReload: {
          fromVersion: '2.1.0',
          toVersion: '2.1.0',
          fromCommit: '',
          toCommit: '',
          codeChanged: true,
        },
        appliedUpdate: null,
      },
    },
    { fromState: true },
  );
  api.renderUpdateCard();
  assert.match(getEl('val-update-current').innerHTML, /update-pill warn.*需重载插件/);
});

test('tsk-083 Phase 1A: DEFAULT_DRIFT_WATCH_FILES includes all lib/remote/*.mjs modules and detects remote module drift', (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-remote-drift-');
  const remoteModules = [
    'lib/remote/auth.mjs',
    'lib/remote/audit.mjs',
    'lib/remote/qr-svg.mjs',
    'lib/remote/gateway.mjs',
    'lib/remote/api-v1.mjs',
    'lib/remote/tailscale-serve.mjs',
    'lib/remote/file-stream.mjs',
    'lib/remote/client-diagnostics.mjs',
  ];
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 63);
  for (const rel of remoteModules) {
    assert.equal(
      DEFAULT_DRIFT_WATCH_FILES.includes(rel),
      true,
      `DEFAULT_DRIFT_WATCH_FILES must include ${rel}`,
    );
  }

  const pluginDir = join(tempRoot, 'plugin');
  createFakePluginTree(pluginDir, '3.0.0');
  const monitor = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0 });
  assert.equal(monitor.check().drifted, false);

  writeFileSync(join(pluginDir, 'lib/remote/gateway.mjs'), '// updated remote gateway\n', 'utf8');
  const afterEdit = monitor.check({ force: true });
  assert.equal(afterEdit.drifted, true);
  assert.equal(afterEdit.driftReason, 'modules_changed');
  assert.ok(afterEdit.changedFiles.includes('lib/remote/gateway.mjs'));
});
