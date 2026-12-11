import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import {
  buildTestChildEnv,
  makeTestTempDir,
  removeTestTempDir,
} from './helpers/test-tmp.mjs';
import {
  deriveAptMcpExpectedName,
  getMcpServerStates,
  refreshMcpServer,
  resolveAptMcpServerName,
} from '../lib/ls-client.mjs';
import {
  applyPluginUpdate,
  hotReloadAptMcp,
  resetUpdateCache,
} from '../lib/updater.mjs';
import {
  createDriftMonitor,
  DEFAULT_DRIFT_WATCH_FILES,
  getMcpInflightStatePath,
  getMcpRuntimeSnapshotPath,
  getPendingReloadPath,
  readActiveMcpInflightStates,
  readPendingReload,
  removeMcpInflightState,
  resolveSystemBootTimeMs,
  writeMcpInflightState,
  writeMcpRuntimeSnapshot,
  writePendingReload,
} from '../lib/version-drift.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createFakePluginTree(rootDir, version = '2.8.0-rc.1', manifestName = 'apt') {
  for (const rel of DEFAULT_DRIFT_WATCH_FILES) {
    const abs = join(rootDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    if (rel === 'plugin.json') {
      writeFileSync(
        abs,
        `${JSON.stringify(
          {
            name: manifestName,
            displayName: 'APT',
            version,
            repository: 'https://github.com/agy-plugins/APT',
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    } else {
      writeFileSync(abs, `// stub ${rel} v${version}\n`, 'utf8');
    }
  }
  writeFileSync(
    join(rootDir, 'mcp_config.json'),
    `${JSON.stringify(
      {
        mcpServers: {
          coordinator: {
            command: 'node',
            args: ['${PLUGIN_ROOT}/mcp/server.mjs'],
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

function createTempEnv(t, prefix = 'pt-hr-') {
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
    'PROJECT_THREADS_PLUGIN_ROOT',
    'APT_PLUGIN_ROOT',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
  delete process.env.APT_PLUGIN_ROOT;

  t.after(() => {
    resetUpdateCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function createGitPluginSandbox(tempRoot, version = '2.8.0') {
  const bareRepo = join(tempRoot, 'origin.git');
  const upstreamWork = join(tempRoot, 'upstream-work');
  const pluginSandbox = join(tempRoot, 'plugin-sandbox');

  mkdirSync(bareRepo, { recursive: true });
  git(['init', '--bare', '-b', 'main'], bareRepo);

  mkdirSync(upstreamWork, { recursive: true });
  git(['init', '-b', 'main'], upstreamWork);
  git(['config', 'user.email', 'test@example.com'], upstreamWork);
  git(['config', 'user.name', 'Test Author'], upstreamWork);
  git(['remote', 'add', 'origin', bareRepo], upstreamWork);

  createFakePluginTree(upstreamWork, version);
  git(['add', '.'], upstreamWork);
  git(['commit', '-m', `chore(release): v${version}`], upstreamWork);
  git(['tag', `v${version}`], upstreamWork);
  git(['tag', 'stable'], upstreamWork);
  git(['branch', 'dev'], upstreamWork);
  git(['push', '-u', 'origin', 'main', 'dev', '--tags'], upstreamWork);

  git(['clone', '--branch', 'main', bareRepo, pluginSandbox], tempRoot);
  git(['config', 'user.email', 'local@example.com'], pluginSandbox);
  git(['config', 'user.name', 'Local User'], pluginSandbox);

  return { bareRepo, upstreamWork, pluginSandbox };
}

async function startMockLsServer(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsedBody = {};
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      parsedBody = { _raw: rawBody };
    }
    const entry = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: parsedBody,
    };
    requests.push(entry);

    const reply = await handler(entry, req, res);
    if (res.writableEnded) return;
    const status = Number(reply?.status) || 200;
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(reply?.body ?? {}));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  t.after(async () => {
    await new Promise((resolveClose) => server.close(resolveClose));
  });
  return {
    endpoint: {
      address: `127.0.0.1:${addr.port}`,
      csrfToken: 'mock-ls-csrf-tok',
    },
    requests,
  };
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
    addEventListener: (evt, fn) => {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    async trigger(evt, eventObj = {}) {
      const list = listeners.get(evt) || [];
      let lastRes;
      for (const fn of list) {
        lastRes = await fn(eventObj);
      }
      return lastRes;
    },
    focus: () => {},
    scrollIntoView: () => {},
  };
}

function createHotReloadFrontendVm({
  fetchImpl,
  locale = 'zh-CN',
  settingsScreenOpen = true,
  onReload = null,
} = {}) {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  const constStart = appJs.indexOf('const EXPECTED_SERVER_API_REVISION');
  const constEnd = appJs.indexOf('const params =', constStart);
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const apiStart = appJs.indexOf('function createApiError(');
  const apiEnd = appJs.indexOf('// ---------- Rich Markdown', apiStart);
  const modalConfirmStart = appJs.indexOf("elModalConfirm.addEventListener('click', async () => {");
  const modalConfirmEnd = appJs.indexOf('  // Composer auto-grow', modalConfirmStart);
  const updStart = appJs.indexOf('// ---------- Plugin Version & Update Checker ----------');
  const updEnd = appJs.indexOf('  // ---------- Boot & Reactive Polling ----------', updStart);

  for (const [label, pos] of [
    ['constStart', constStart],
    ['constEnd', constEnd],
    ['i18nStart', i18nStart],
    ['i18nEnd', i18nEnd],
    ['apiStart', apiStart],
    ['apiEnd', apiEnd],
    ['modalConfirmStart', modalConfirmStart],
    ['modalConfirmEnd', modalConfirmEnd],
    ['updStart', updStart],
    ['updEnd', updEnd],
  ]) {
    assert.notEqual(pos, -1, `Anchor ${label} must exist in sidecars/threads/app.js`);
  }

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeMockElement(id));
    return elements.get(id);
  };
  const toastCalls = [];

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
    Map,
    Math,
    JSON,
    window: {
      location: {
        reload: () => {
          if (typeof onReload === 'function') onReload();
        },
      },
    },
    fetch: () => {
      throw new Error('unexpected global fetch');
    },
    doFetch: fetchImpl,
    document: {
      getElementById: getEl,
      activeElement: null,
    },
    ICONS: { branch: '<svg/>' },
    flashToast: (msg, tone, ms) => toastCalls.push({ msg, tone, ms }),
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
    refreshBoard: async () => {},
    validateRebindTargetId: () => ({ ok: true, targetId: '' }),
    syncRebindModalPreview: () => {},
    setMemoryDirty: () => {},
    renderMemoryUi: () => {},
    showCleanupResultToast: () => {},
    syncModalConfirmButton: () => {},
  };

  vm.runInNewContext(
    `
    ${appJs.slice(constStart, constEnd)}
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = ${JSON.stringify(locale)};
    const L = () => I18N[curLocale] || I18N.en;

    let settingsScreenOpen = ${Boolean(settingsScreenOpen)};
    let settingsScope = 'global';
    let loadedSettingsData = null;
    let activeScopeKey = '/demo/repo';
    let manualPopoutConvId = '';
    let lastBoardKey = '';
    let lastSnap = null;
    let cachedDecisions = [];
    let lastDecisionsRenderKey = '';
    let memorySnapshot = null;
    let memoryActiveView = 'index';
    let memoryActiveTopicId = '';
    let memoryActiveTopicData = null;
    let lastMemoryTopicsKey = '';
    let openThreadObj = null;
    let settingsDirtyByUser = false;
    let mockSettingsDraftDirty = false;
    const composerDraftsByThread = new Map();
    const decisionCustomDrafts = new Map();
    let selectedComposerQuoteId = '';
    let pendingComposerAttachments = [];
    let activeSlashSkill = null;
    const composerInputEl = document.getElementById('composer-input');
    function getComposerInputEl() {
      return composerInputEl;
    }
    function isSettingsDraftDirty() {
      return Boolean(mockSettingsDraftDirty);
    }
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
    let activeModalCtx = null;

    const elBtnSettings = document.getElementById('btn-settings');
    const elSettingsUpdateDot = document.getElementById('settings-update-dot');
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

    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
    const elModalRebindInput = document.getElementById('pt-modal-rebind-input');
    const elModalRebindSelect = document.getElementById('pt-modal-rebind-select');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
    const elModalDelBranch = document.getElementById('pt-modal-del-branch');
    const elModalForceWt = document.getElementById('pt-modal-force-wt');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalConfirm = document.getElementById('pt-modal-confirm');

    function closePtModal() {
      activeModalCtx = null;
      elModalBackdrop.hidden = true;
    }

    ${appJs.slice(apiStart, apiEnd)}
    ${appJs.slice(modalConfirmStart, modalConfirmEnd)}
    ${appJs.slice(updStart, updEnd)}

    renderBoardDriftNotice();
    syncSettingsUpdateDot();

    this.api = {
      I18N,
      EXPECTED_SERVER_API_REVISION,
      supportsHotReloadMcp,
      hasUnsavedPanelDrafts,
      inspectServerInfo,
      renderBoardDriftNotice,
      renderUpdateCard,
      syncSettingsUpdateDot,
      triggerMcpHotReload,
      triggerPanelRefreshForHotReload,
      setLocale(loc) { curLocale = loc; renderBoardDriftNotice(); renderUpdateCard(); },
      setSettingsScreenOpen(v) { settingsScreenOpen = Boolean(v); },
      setSettingsDirtyByUser(v) { settingsDirtyByUser = Boolean(v); },
      setSettingsDraftDirty(v) { mockSettingsDraftDirty = Boolean(v); },
      setSelectedComposerQuoteId(v) { selectedComposerQuoteId = String(v || ''); },
      setPendingComposerAttachments(arr) { pendingComposerAttachments = Array.isArray(arr) ? arr : []; },
      setActiveSlashSkill(v) { activeSlashSkill = v || null; },
      setComposerInputText(v) { composerInputEl.value = String(v || ''); },
      composerDraftsByThread,
      decisionCustomDrafts,
      setActiveModalCtx(v) { activeModalCtx = v; },
      async triggerModalConfirm() { return elModalConfirm.trigger('click'); },
      getState() {
        return {
          pluginUpdateState,
          pluginUpdateAppliedVersion,
          backendVersionMismatch,
          updateCardError,
          updateStatusNotice,
          mcpHotReloadInFlight,
          mcpHotReloadPanelRefreshPending,
          hotReloadRefreshConfirmPending,
        };
      },
    };
    `,
    ctx,
  );

  return { api: ctx.api, getEl, toastCalls };
}

test('Inflight guard: atomic runtime inflight writes, symlink/stale/cross-boot cleanup, and live mcp/server.mjs tools/call refcounting', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir } = createTempEnv(t, 'pt-hr-inflight-');
  const pluginDir = join(tempRoot, 'plugin');
  createFakePluginTree(pluginDir, '2.8.0');
  const runtimeDir = join(stateDir, 'runtime');

  // 1. Atomic write/read/remove and symlink guard
  const nowMs = Date.now();
  const bootTimeMs = resolveSystemBootTimeMs({ nowMs, uptimeSec: 7200 });
  const alivePid = 51001;
  const deadPid = 51002;
  const staleTtlPid = 51003;
  const prevBootPid = 51004;
  const otherPluginPid = 51005;
  const aliveSet = new Set([alivePid, staleTtlPid, prevBootPid, otherPluginPid]);
  const isAlive = (p) => aliveSet.has(Number(p));

  const wr = writeMcpInflightState(stateDir, alivePid, {
    inFlightCount: 2,
    tools: ['dispatch_thread', 'list_threads'],
    startedAt: new Date(nowMs - 5000).toISOString(),
    updatedAt: new Date(nowMs - 1000).toISOString(),
    pluginRoot: pluginDir,
  });
  assert.equal(wr.ok, true);
  assert.equal(existsSync(getMcpInflightStatePath({ stateDir, pid: alivePid })), true);

  // Dead PID residue, expired TTL lock, cross-boot lock, and other plugin isolation
  writeMcpInflightState(stateDir, deadPid, {
    inFlightCount: 1,
    tools: ['archive_thread'],
    startedAt: new Date(nowMs - 1000).toISOString(),
    updatedAt: new Date(nowMs - 1000).toISOString(),
    pluginRoot: pluginDir,
  });
  writeMcpInflightState(stateDir, staleTtlPid, {
    inFlightCount: 1,
    tools: ['dispatch_thread'],
    startedAt: new Date(nowMs - 200_000).toISOString(),
    updatedAt: new Date(nowMs - 150_000).toISOString(),
    pluginRoot: pluginDir,
  });
  writeMcpInflightState(stateDir, prevBootPid, {
    inFlightCount: 1,
    tools: ['list_threads'],
    startedAt: new Date(bootTimeMs - 30_000).toISOString(),
    updatedAt: new Date(nowMs - 500).toISOString(),
    pluginRoot: pluginDir,
  });
  writeMcpInflightState(stateDir, otherPluginPid, {
    inFlightCount: 1,
    tools: ['list_threads'],
    startedAt: new Date(nowMs - 500).toISOString(),
    updatedAt: new Date(nowMs - 500).toISOString(),
    pluginRoot: join(tempRoot, 'other-plugin'),
  });

  // Symlink guard for inflight file & P3-6 dead-PID .tmp cleanup
  const outsideJson = join(tempRoot, 'outside-inflight.json');
  writeFileSync(
    outsideJson,
    JSON.stringify({ kind: 'mcp_inflight', pid: 51099, inFlightCount: 1 }),
    'utf8',
  );
  const deadTmpName = `mcp-${deadPid}.inflight.json.${deadPid}.1700000000000.dead01.tmp`;
  const liveTmpName = `mcp-${alivePid}.inflight.json.${alivePid}.1700000000000.live01.tmp`;
  writeFileSync(join(runtimeDir, deadTmpName), '{"stale":true}\n', 'utf8');
  writeFileSync(join(runtimeDir, liveTmpName), '{"live":true}\n', 'utf8');
  let symCreated = false;
  let symTmpCreated = false;
  try {
    symlinkSync(outsideJson, join(runtimeDir, 'mcp-51099.inflight.json'));
    symCreated = true;
    symlinkSync(
      outsideJson,
      join(runtimeDir, `mcp-${deadPid}.inflight.json.${deadPid}.1700000000001.sym01.tmp`),
    );
    symTmpCreated = true;
  } catch {
    // Windows without symlink privilege skips symlink creation cleanly
  }

  const readRes = readActiveMcpInflightStates(stateDir, {
    pluginRoot: pluginDir,
    nowMs,
    staleTtlMs: 120_000,
    isProcessAlive: isAlive,
    uptimeSec: 7200,
  });
  assert.deepEqual(readRes.activePids, [alivePid]);
  assert.equal(readRes.totalInFlightCount, 2);
  assert.deepEqual(readRes.states[0].tools, ['dispatch_thread', 'list_threads']);
  assert.equal(existsSync(join(runtimeDir, `mcp-${deadPid}.inflight.json`)), false);
  assert.equal(existsSync(join(runtimeDir, `mcp-${staleTtlPid}.inflight.json`)), false);
  assert.equal(existsSync(join(runtimeDir, `mcp-${prevBootPid}.inflight.json`)), false);
  assert.equal(existsSync(join(runtimeDir, `mcp-${otherPluginPid}.inflight.json`)), true);
  assert.equal(existsSync(join(runtimeDir, deadTmpName)), false, 'P3-6 dead-PID .tmp must be swept');
  assert.ok(readRes.cleanedFiles.includes(deadTmpName));
  assert.equal(existsSync(join(runtimeDir, liveTmpName)), true, 'P3-6 live-PID .tmp must be preserved');
  if (symCreated) {
    assert.equal(existsSync(outsideJson), true);
  }
  if (symTmpCreated) {
    assert.equal(existsSync(outsideJson), true);
  }

  // Legacy MCP without .inflight.json is treated as idle
  assert.equal(removeMcpInflightState(stateDir, alivePid), true);
  assert.equal(removeMcpInflightState(stateDir, alivePid), false);
  const idleRes = readActiveMcpInflightStates(stateDir, {
    pluginRoot: pluginDir,
    nowMs,
    isProcessAlive: isAlive,
    uptimeSec: 7200,
  });
  assert.equal(idleRes.totalInFlightCount, 0);
  assert.deepEqual(idleRes.activePids, []);

  // 2. Real mcp/server.mjs tools/call inflight tracking + P2-1 heartbeat refresh + clean timer stop
  const serverSrc = readFileSync(join(REPO_ROOT, 'mcp', 'server.mjs'), 'utf8');
  assert.match(serverSrc, /30_000/, 'Default MCP inflight heartbeat must be 30_000ms');
  assert.match(serverSrc, /\.unref\(\)/, 'Inflight heartbeat interval must call .unref()');
  const storeModuleUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href;
  const barrierDir = join(tempRoot, 'mcp-barrier');
  mkdirSync(barrierDir, { recursive: true });
  const releaseFile = join(barrierDir, 'release.flag');
  const entered1File = join(barrierDir, 'entered-1.flag');

  const hookLoader = join(tempRoot, 'mcp-inflight-loader.mjs');
  const stubStore = join(tempRoot, 'stub-store.mjs');
  writeFileSync(
    stubStore,
    `import { existsSync, writeFileSync } from 'node:fs';
export * from ${JSON.stringify(storeModuleUrl)};
let callCount = 0;
export async function syncThreads() {
  callCount += 1;
  writeFileSync(${JSON.stringify(entered1File)}, String(callCount), 'utf8');
  while (!existsSync(${JSON.stringify(releaseFile)})) {
    await new Promise((r) => setTimeout(r, 20));
  }
  return { coordinator: null, threads: [], workspacePath: '', key: 'mock' };
}
`,
    'utf8',
  );
  writeFileSync(
    hookLoader,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('/lib/store.mjs') && !String(context.parentURL || '').endsWith('stub-store.mjs')) {
    return { url: pathToFileURL(${JSON.stringify(stubStore)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`,
    'utf8',
  );
  const mcpDriver = join(tempRoot, 'mcp-driver.mjs');
  writeFileSync(
    mcpDriver,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(hookLoader)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'mcp', 'server.mjs'))}).href);
`,
    'utf8',
  );

  // Patch mcp/server.mjs check: dispatchRpc queues via rpcQueue, so let's verify single tools/call inflight lifecycle
  const child = spawn(process.execPath, [mcpDriver], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        PROJECT_THREADS_PLUGIN_ROOT: pluginDir,
        APT_MCP_INFLIGHT_HEARTBEAT_MS: '60',
      },
      { tempRoot },
    ),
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

  const callRpc = (id, method, params = {}) =>
    new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => rejectRpc(new Error(`RPC timeout ${method}`)), 8000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolveRpc(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  await callRpc(1, 'initialize', { protocolVersion: '2025-03-26' });
  const inflightPath = getMcpInflightStatePath({ stateDir, pid: child.pid });
  assert.equal(existsSync(inflightPath), false);

  const listPromise = callRpc(2, 'tools/call', {
    name: 'list_threads',
    arguments: { workspacePath: tempRoot, allWorkspaces: true },
  });

  const deadline = Date.now() + 5000;
  while (!existsSync(entered1File) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(entered1File), true);
  assert.equal(existsSync(inflightPath), true, 'mcp-<pid>.inflight.json must exist while tools/call executes');
  const midInflight1 = JSON.parse(readFileSync(inflightPath, 'utf8'));
  assert.equal(midInflight1.inFlightCount, 1);
  assert.deepEqual(midInflight1.tools, ['list_threads']);

  // P2-1: Hold barrier across multiple heartbeat intervals -> updatedAt advances while startedAt stays fixed
  await new Promise((r) => setTimeout(r, 240));
  const midInflight2 = JSON.parse(readFileSync(inflightPath, 'utf8'));
  assert.equal(midInflight2.startedAt, midInflight1.startedAt);
  assert.ok(
    Date.parse(midInflight2.updatedAt) > Date.parse(midInflight1.updatedAt),
    `Expected heartbeat updatedAt (${midInflight2.updatedAt}) > initial (${midInflight1.updatedAt})`,
  );
  const hbAliveRes = readActiveMcpInflightStates(stateDir, {
    pluginRoot: pluginDir,
    staleTtlMs: 140,
  });
  assert.equal(hbAliveRes.totalInFlightCount, 1, 'Fresh heartbeat must prevent false TTL expiry on long tools');

  // Release tool barrier -> finally must clean mcp-<pid>.inflight.json back to 0 / removed and stop timer
  writeFileSync(releaseFile, 'go', 'utf8');
  const listResp = await listPromise;
  assert.ok(listResp.result);
  assert.equal(existsSync(inflightPath), false, 'mcp-<pid>.inflight.json must be removed once inFlightToolCalls reaches 0');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(existsSync(inflightPath), false, 'Heartbeat timer must stay cleared after tool call completes');

  const exitDone = new Promise((resolveExit) => child.once('exit', resolveExit));
  child.stdin.end();
  await exitDone;
  assert.equal(existsSync(getMcpRuntimeSnapshotPath({ stateDir, pid: child.pid })), false);
});

test('LS client: GetMcpServerStates, fail-closed RefreshMcpServers, and strict resolveAptMcpServerName isolation', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-hr-ls-');
  const pluginDir = join(tempRoot, 'my-apt-plugin');
  const otherDir = join(tempRoot, 'other-apt-plugin');
  createFakePluginTree(pluginDir, '2.8.0', 'apt');
  createFakePluginTree(otherDir, '2.6.0', 'apt');

  const { endpoint, requests } = await startMockLsServer(t, async (entry) => {
    if (entry.url === '/exa.language_server_pb.LanguageServerService/GetMcpServerStates') {
      return {
        status: 200,
        body: {
          states: [
            {
              spec: {
                serverName: 'apt_coordinator',
                pluginRoot: otherDir,
              },
            },
            {
              spec: {
                serverName: 'apt_coordinator_local',
                pluginRoot: pluginDir,
              },
            },
          ],
        },
      };
    }
    if (entry.url === '/exa.language_server_pb.LanguageServerService/RefreshMcpServers') {
      return { status: 200, body: {} };
    }
    return { status: 404, body: { error: 'not found' } };
  });

  const statesResp = await getMcpServerStates(endpoint);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers['content-type'], 'application/json');
  assert.equal(requests[0].headers['connect-protocol-version'], '1');
  assert.equal(requests[0].headers['x-codeium-csrf-token'], 'mock-ls-csrf-tok');
  assert.deepEqual(requests[0].body, {});

  // 1. pluginRoot match wins over expectedName collision on otherDir
  const expectedName = deriveAptMcpExpectedName(pluginDir);
  assert.equal(expectedName, 'apt_coordinator');
  const variantRoot =
    process.platform === 'win32'
      ? `\\\\?\\${pluginDir.replace(/\//g, '\\').toUpperCase()}\\`
      : pathToFileURL(pluginDir).href;
  assert.equal(
    resolveAptMcpServerName(statesResp, variantRoot, expectedName),
    'apt_coordinator_local',
  );

  // 2. When another plugin owns otherDir with same serverName, MUST NOT match it when pluginDir is missing from states
  assert.equal(
    resolveAptMcpServerName(
      { states: [{ spec: { serverName: 'apt_coordinator', pluginRoot: otherDir } }] },
      pluginDir,
      'apt_coordinator',
    ),
    '',
  );

  // 3. Only when spec.pluginRoot (or pluginRoot arg) is missing may unique exact expectedName match (never fuzzy)
  assert.equal(
    resolveAptMcpServerName(
      { states: [{ spec: { serverName: 'apt_coordinator' } }] },
      pluginDir,
      'apt_coordinator',
    ),
    'apt_coordinator',
  );
  assert.equal(
    resolveAptMcpServerName(
      { states: [{ spec: { serverName: 'apt_coordinator_fuzzy' } }] },
      pluginDir,
      'apt_coordinator',
    ),
    '',
  );
  assert.equal(
    resolveAptMcpServerName(
      { states: [{ spec: { serverName: 'apt_coordinator' } }] },
      '',
      'apt_coordinator',
    ),
    'apt_coordinator',
  );

  // 4. refreshMcpServer strictly rejects empty/whitespace/control serverName without sending HTTP request
  const reqCountBeforeReject = requests.length;
  for (const badName of ['', '   ', null, undefined, 'apt\ncoord']) {
    await assert.rejects(
      () => refreshMcpServer(endpoint, badName),
      /non-empty string/i,
    );
  }
  assert.equal(requests.length, reqCountBeforeReject, 'Fail-closed check must send 0 HTTP requests on invalid serverName');

  await refreshMcpServer(endpoint, 'apt_coordinator_local');
  assert.equal(requests.length, reqCountBeforeReject + 1);
  assert.deepEqual(requests.at(-1).body, { serverName: 'apt_coordinator_local' });
});

test('hotReloadAptMcp + POST /api/hot_reload: test-isolation skip, 409 busy/concurrency locks, poll-clear & pending-reload update, and fail-open fallbacks', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir } = createTempEnv(t, 'pt-hr-orch-');
  const pluginDir = join(tempRoot, 'plugin');
  createFakePluginTree(pluginDir, '2.8.0');

  // 1. Test isolation guard: APT_FORBID_DEFAULT_HOST_STATE_DIR=1 without explicit mock LS MUST skip live discovery/dial
  const isoSkip = await hotReloadAptMcp({ pluginRoot: pluginDir, stateDir });
  assert.equal(isoSkip.ok, false);
  assert.equal(isoSkip.fallbackManual, true);
  assert.equal(isoSkip.errorCode, 'skipped_in_test_isolation');

  // 2. 409 mcp_busy_inflight blocks hot-reload before contacting LS
  const oldPid = 62001;
  const newPid = 62002;
  const alivePids = new Set([oldPid]);
  const isAlive = (p) => alivePids.has(Number(p));

  const monOld = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0 });
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir,
    pid: oldPid,
    ppid: 1,
    driftMonitor: monOld,
  });
  // Update disk to trigger drift
  writeFileSync(join(pluginDir, 'mcp/server.mjs'), '// upgraded v2.8.1\n', 'utf8');
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'apt', displayName: 'APT', version: '2.8.1' }, null, 2),
    'utf8',
  );
  writePendingReload({
    pluginRoot: pluginDir,
    stateDir,
    fromVersion: '2.8.0',
    toVersion: '2.8.1',
    fromCommit: 'aaa1111',
    toCommit: 'bbb2222',
    codeChanged: true,
    appliedByPid: 61000,
    staleMcpPids: [oldPid],
    isProcessAlive: isAlive,
  });

  writeMcpInflightState(stateDir, oldPid, {
    inFlightCount: 1,
    tools: ['dispatch_thread'],
    pluginRoot: pluginDir,
  });
  let refreshCalls = 0;
  const busyRes = await hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: isAlive,
    lsClient: {
      getMcpServerStates: async () => ({ states: [] }),
      refreshMcpServer: async () => {
        refreshCalls += 1;
      },
    },
    resolveEndpoint: () => ({ address: '127.0.0.1:1', csrfToken: 't' }),
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.statusCode, 409);
  assert.equal(busyRes.errorCode, 'mcp_busy_inflight');
  assert.equal(busyRes.fallbackManual, false);
  assert.deepEqual(busyRes.busyPids, [oldPid]);
  assert.equal(busyRes.inFlightCount, 1);
  assert.equal(refreshCalls, 0);
  removeMcpInflightState(stateDir, oldPid);

  // 3. Concurrency lock returns 409 hot_reload_in_progress
  let releaseBarrier;
  const barrierPromise = new Promise((r) => {
    releaseBarrier = r;
  });
  const firstCall = hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: isAlive,
    resolveEndpoint: () => ({ address: '127.0.0.1:1', csrfToken: 't' }),
    lsClient: {
      getMcpServerStates: async () => {
        await barrierPromise;
        return { states: [] };
      },
      refreshMcpServer: async () => {},
    },
  });
  const secondCall = await hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: isAlive,
    resolveEndpoint: () => ({ address: '127.0.0.1:1', csrfToken: 't' }),
    lsClient: { getMcpServerStates: async () => ({ states: [] }), refreshMcpServer: async () => {} },
  });
  assert.equal(secondCall.ok, false);
  assert.equal(secondCall.statusCode, 409);
  assert.equal(secondCall.errorCode, 'hot_reload_in_progress');
  releaseBarrier();
  const firstDone = await firstCall;
  assert.equal(firstDone.ok, false);
  assert.equal(firstDone.errorCode, 'mcp_server_not_found');
  assert.equal(firstDone.fallbackManual, true);

  // 4. LS failure / 500 Fail-Open returns fallbackManual: true without throwing
  const failLs = await startMockLsServer(t, async () => ({
    status: 500,
    body: { error: 'unsupported RefreshMcpServers' },
  }));
  const failRes = await hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: isAlive,
    endpoint: failLs.endpoint,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.fallbackManual, true);
  assert.equal(failRes.errorCode, 'mcp_states_failed');

  // 4b. P3-5: driftMonitor.check throwing MUST NOT bubble uncaught exception
  const crashDriftRes = await hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: isAlive,
    endpoint: failLs.endpoint,
    driftMonitor: {
      check() {
        throw new Error('simulated drift monitor boom');
      },
    },
  });
  assert.equal(crashDriftRes.ok, false);
  assert.equal(crashDriftRes.errorCode, 'mcp_states_failed');

  // 4b-2. thr-701 P2: Outer catch MUST never throw ReferenceError and returns hot_reload_error safely
  writeMcpInflightState(stateDir, oldPid, {
    inFlightCount: 1,
    tools: ['list_threads'],
    pluginRoot: pluginDir,
  });
  const outerCatchRes = await hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: () => {
      throw new Error('simulated isProcessAlive probe explosion');
    },
    endpoint: failLs.endpoint,
  });
  assert.equal(outerCatchRes.ok, false);
  assert.equal(outerCatchRes.errorCode, 'hot_reload_error');
  assert.equal(outerCatchRes.fallbackManual, true);
  assert.equal(outerCatchRes.serverName, '');
  removeMcpInflightState(stateDir, oldPid);

  // 4c. P3-1: TOCTOU inflight emerging during GetMcpServerStates MUST abort before RefreshMcpServers (409)
  let toctouRefreshCalls = 0;
  const toctouRes = await hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: isAlive,
    resolveEndpoint: () => ({ address: '127.0.0.1:1', csrfToken: 't' }),
    lsClient: {
      getMcpServerStates: async () => {
        writeMcpInflightState(stateDir, oldPid, {
          inFlightCount: 1,
          tools: ['manage_tasks'],
          pluginRoot: pluginDir,
        });
        return {
          states: [{ spec: { serverName: 'apt_coordinator', pluginRoot: pluginDir } }],
        };
      },
      refreshMcpServer: async () => {
        toctouRefreshCalls += 1;
      },
    },
  });
  assert.equal(toctouRes.ok, false);
  assert.equal(toctouRes.statusCode, 409);
  assert.equal(toctouRes.errorCode, 'mcp_busy_inflight');
  assert.equal(toctouRes.fallbackManual, false);
  assert.equal(toctouRefreshCalls, 0);
  removeMcpInflightState(stateDir, oldPid);

  // 4d. P2-2: oldPid exits after RefreshMcpServers but NO new process starts (activeCount === 0)
  // MUST return mcp_reload_timeout + fallbackManual: true and MUST NOT clear pending-reload.json
  const crashLs = await startMockLsServer(t, async (entry) => {
    if (entry.url.endsWith('/GetMcpServerStates')) {
      return {
        status: 200,
        body: {
          states: [{ spec: { serverName: 'apt_coordinator', pluginRoot: pluginDir } }],
        },
      };
    }
    if (entry.url.endsWith('/RefreshMcpServers')) {
      setTimeout(() => {
        alivePids.delete(oldPid);
      }, 20);
      return { status: 200, body: {} };
    }
    return { status: 404, body: {} };
  });
  const crashTimeoutRes = await hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    isProcessAlive: isAlive,
    endpoint: crashLs.endpoint,
    maxWaitMs: 120,
    pollIntervalMs: 20,
  });
  assert.equal(crashTimeoutRes.ok, false);
  assert.equal(crashTimeoutRes.errorCode, 'mcp_reload_timeout');
  assert.equal(crashTimeoutRes.fallbackManual, true);
  assert.equal(crashTimeoutRes.mcpHotReloaded, false);
  assert.deepEqual(crashTimeoutRes.activePids, []);
  assert.ok(
    readPendingReload({ pluginRoot: pluginDir, stateDir }),
    'P2-2 MUST NOT clear pending-reload.json when new MCP process failed to appear (activeCount === 0)',
  );

  // Re-seed drifted oldPid before step 5 normal hot-reload
  alivePids.add(oldPid);
  writeMcpRuntimeSnapshot({
    pluginRoot: pluginDir,
    stateDir,
    pid: oldPid,
    ppid: 1,
    driftMonitor: monOld,
  });

  // 5. Success with mock HTTP LS + snapshot swap -> clears drift and pending-reload.json
  const otherPluginDir = join(tempRoot, 'other-plugin-collision');
  createFakePluginTree(otherPluginDir, '1.0.0', 'other');
  let nextSpawnedPid = newPid;
  const okLs = await startMockLsServer(t, async (entry) => {
    if (entry.url.endsWith('/GetMcpServerStates')) {
      return {
        status: 200,
        body: {
          states: [
            { spec: { serverName: 'other_plugin_mcp', pluginRoot: otherPluginDir } },
            { spec: { serverName: 'apt_coordinator', pluginRoot: pluginDir } },
          ],
        },
      };
    }
    if (entry.url.endsWith('/RefreshMcpServers')) {
      setTimeout(() => {
        alivePids.delete(oldPid);
        alivePids.add(nextSpawnedPid);
        const monNew = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 0 });
        writeMcpRuntimeSnapshot({
          pluginRoot: pluginDir,
          stateDir,
          pid: nextSpawnedPid,
          ppid: 1,
          driftMonitor: monNew,
        });
      }, 30);
      return { status: 200, body: {} };
    }
    return { status: 404, body: {} };
  });

  const okRes = await hotReloadAptMcp({
    pluginRoot: pluginDir,
    stateDir,
    serverName: 'other_plugin_mcp',
    isProcessAlive: isAlive,
    endpoint: okLs.endpoint,
    maxWaitMs: 1500,
    pollIntervalMs: 20,
  });
  assert.equal(okLs.requests.filter((r) => r.url.endsWith('/RefreshMcpServers')).at(-1).body.serverName, 'apt_coordinator');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.action, 'hot_reload');
  assert.equal(okRes.serverName, 'apt_coordinator');
  assert.deepEqual(okRes.previousPids, [oldPid]);
  assert.deepEqual(okRes.activePids, [newPid]);
  assert.equal(okRes.mcpHotReloaded, true);
  assert.equal(okRes.mcpDrifted, false);
  assert.equal(okRes.sidecarDrifted, false);
  assert.equal(okRes.versionDrifted, false);
  assert.equal(okRes.fallbackManual, false);
  assert.equal(readPendingReload({ pluginRoot: pluginDir, stateDir }), null);

  // 6. Sidecar POST /api/hot_reload strict POST-only + 405 GET + 404 _get + rev 38 / 48 caps
  const sdkShimPath = join(tempRoot, 'sdk-shim.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; this.pages = []; globalThis.__PT_ROUTES = this.routes; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
  run() {}
  start() {}
}`,
    'utf8',
  );
  const updaterUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'updater.mjs')).href;
  const stubUpdaterPath = join(tempRoot, 'stub-updater.mjs');
  writeFileSync(
    stubUpdaterPath,
    `import * as realUpdater from ${JSON.stringify(updaterUrl)};
export * from ${JSON.stringify(updaterUrl)};
export async function hotReloadAptMcp(opts = {}) {
  return realUpdater.hotReloadAptMcp({
    ...opts,
    resolveEndpoint: () => ({
      address: process.env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN,
    }),
  });
}
`,
    'utf8',
  );
  const loaderPath = join(tempRoot, 'sidecar-loader.mjs');
  writeFileSync(
    loaderPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
  }
  if (specifier.endsWith('/lib/updater.mjs') && !String(context.parentURL || '').endsWith('stub-updater.mjs')) {
    return { url: pathToFileURL(${JSON.stringify(stubUpdaterPath)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`,
    'utf8',
  );
  const driverPath = join(tempRoot, 'sidecar-driver.mjs');
  writeFileSync(
    driverPath,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const samePath = routes.filter((r) => r.path === u.pathname);
  if (samePath.length === 0) {
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, statusCode: 404 }));
    return;
  }
  const route = samePath.find((r) => r.method === method);
  if (!route) {
    res.statusCode = 405;
    res.end(JSON.stringify({ ok: false, statusCode: 405 }));
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }
  const out = await route.handler(data);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out));
});
server.listen(0, '127.0.0.1', () => process.stdout.write('READY ' + server.address().port + '\\n'));
process.stdin.resume();
process.stdin.on('end', () => server.close(() => process.exit(0)));
`,
    'utf8',
  );

  // Sidecar bridge runs against okLs
  const sidecarChild = spawn(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: okLs.endpoint.address,
        ANTIGRAVITY_CSRF_TOKEN: okLs.endpoint.csrfToken,
        PROJECT_THREADS_PLUGIN_ROOT: pluginDir,
        PROJECT_THREADS_DRIFT_THROTTLE_MS: '0',
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const sidecarPort = await new Promise((resolvePort, rejectPort) => {
    let buf = '';
    const timer = setTimeout(() => rejectPort(new Error('sidecar bridge timeout')), 10_000);
    sidecarChild.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const m = buf.match(/READY (\d+)/);
      if (m) {
        clearTimeout(timer);
        resolvePort(Number(m[1]));
      }
    });
  });
  t.after(() => {
    try {
      sidecarChild.stdin.end();
      sidecarChild.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  const baseUrl = `http://127.0.0.1:${sidecarPort}`;
  const getHotReload = await fetch(`${baseUrl}/api/hot_reload`, { method: 'GET' });
  assert.equal(getHotReload.status, 405, 'GET /api/hot_reload MUST return HTTP 405');
  const getSuffix = await fetch(`${baseUrl}/api/hot_reload_get`, { method: 'GET' });
  assert.equal(getSuffix.status, 404, 'GET /api/hot_reload_get MUST return HTTP 404');

  // Seed live inflight for current process PID -> POST /api/hot_reload returns busy 409
  writeMcpInflightState(stateDir, process.pid, {
    inFlightCount: 1,
    tools: ['list_threads'],
    pluginRoot: pluginDir,
  });
  const busyHttp = await fetch(`${baseUrl}/api/hot_reload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const busyJson = await busyHttp.json();
  assert.equal(busyHttp.status, 200);
  assert.equal(busyJson.ok, false);
  assert.equal(busyJson.statusCode, 409);
  assert.equal(busyJson.errorCode, 'mcp_busy_inflight');
  assert.equal(busyJson.action, 'hot_reload');
  assert.equal(busyJson.serverInfo.apiRevision, 39);
  assert.equal(busyJson.serverInfo.capabilities.length, 49);
  assert.ok(busyJson.serverInfo.capabilities.includes('hot_reload_mcp'));
  removeMcpInflightState(stateDir, process.pid);

  // Clean POST /api/hot_reload with a genuine alive OS process + P2-3 ignoring client serverName override
  const realLiveMcpDummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      if (realLiveMcpDummy.exitCode === null) realLiveMcpDummy.kill();
    } catch {
      // Ignore cleanup errors
    }
  });
  nextSpawnedPid = realLiveMcpDummy.pid;
  const refreshCountBeforeHttp = okLs.requests.filter((r) => r.url.endsWith('/RefreshMcpServers')).length;

  const okHttp = await fetch(`${baseUrl}/api/hot_reload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serverName: 'other_plugin_mcp' }),
  });
  const okJson = await okHttp.json();
  assert.equal(okJson.ok, true);
  assert.equal(okJson.action, 'hot_reload');
  assert.equal(
    okJson.serverName,
    'apt_coordinator',
    'P2-3: HTTP POST /api/hot_reload MUST ignore client-supplied serverName',
  );
  const httpRefreshReqs = okLs.requests.filter((r) => r.url.endsWith('/RefreshMcpServers')).slice(refreshCountBeforeHttp);
  assert.equal(httpRefreshReqs.length, 1);
  assert.deepEqual(httpRefreshReqs[0].body, { serverName: 'apt_coordinator' });
  assert.equal(okJson.mcpHotReloaded, true);
  assert.equal(okJson.versionDrifted, false);
  assert.equal(okJson.serverInfo.apiRevision, 39);
});

test('applyPluginUpdate: auto fail-open MCP hot-reload succeeds, survives failure, and skips live LS in test isolation', async (t) => {
  const { tempRoot, stateDir } = createTempEnv(t, 'pt-hr-apply-');
  const { upstreamWork, pluginSandbox } = createGitPluginSandbox(tempRoot, '2.8.0');

  const pushRelease = (ver) => {
    createFakePluginTree(upstreamWork, ver);
    git(['add', '.'], upstreamWork);
    git(['commit', '-m', `chore(release): v${ver}`], upstreamWork);
    git(['tag', `v${ver}`], upstreamWork);
    git(['tag', '-f', 'stable'], upstreamWork);
    git(['push', 'origin', 'main', '--tags', '--force'], upstreamWork);
  };

  // 1. Success branch with injected mock hotReloadMcpImpl -> marks pending-reload.json mcpHotReloaded: true
  pushRelease('2.8.1');
  let invokedWith = null;
  const applyOk = await applyPluginUpdate({
    channel: 'stable',
    pluginDir: pluginSandbox,
    stateDir,
    hotReloadMcpImpl: async (opts) => {
      invokedWith = opts;
      return {
        ok: true,
        action: 'hot_reload',
        serverName: 'apt_coordinator',
        mcpHotReloaded: true,
        mcpDrifted: false,
        sidecarDrifted: true,
        versionDrifted: true,
        fallbackManual: false,
        errorCode: '',
      };
    },
  });
  assert.equal(applyOk.ok, true);
  assert.equal(applyOk.updated, true);
  assert.equal(applyOk.currentVersion, '2.8.1');
  assert.ok(invokedWith);
  assert.ok(
    invokedWith.getStatesTimeoutMs <= 1500 &&
      invokedWith.refreshTimeoutMs <= 2000 &&
      invokedWith.maxWaitMs <= 1200,
    'P3-3: auto hot-reload total budget must fit <= 5s',
  );
  assert.equal(applyOk.hotReloadResult?.ok, true);
  assert.equal(applyOk.hotReloadResult?.mcpHotReloaded, true);
  const pending1 = readPendingReload({ pluginRoot: pluginSandbox, stateDir });
  assert.ok(pending1);
  assert.equal(pending1.mcpHotReloaded, true);

  // 2. Failure branch (injected throwing hotReloadMcpImpl) -> applyPluginUpdate STILL returns ok: true!
  pushRelease('2.8.2');
  const applyFailHr = await applyPluginUpdate({
    channel: 'stable',
    pluginDir: pluginSandbox,
    stateDir,
    hotReloadMcpImpl: async () => {
      throw new Error('simulated LS crash');
    },
  });
  assert.equal(applyFailHr.ok, true);
  assert.equal(applyFailHr.updated, true);
  assert.equal(applyFailHr.currentVersion, '2.8.2');
  assert.equal(applyFailHr.hotReloadResult?.ok, false);
  assert.equal(applyFailHr.hotReloadResult?.fallbackManual, true);
  assert.equal(applyFailHr.hotReloadResult?.errorCode, 'hot_reload_exception');

  // 3. Test isolation branch (no mock LS injected) -> skips live LS safely
  pushRelease('2.8.3');
  const applyIso = await applyPluginUpdate({
    channel: 'stable',
    pluginDir: pluginSandbox,
    stateDir,
  });
  assert.equal(applyIso.ok, true);
  assert.equal(applyIso.updated, true);
  assert.equal(applyIso.hotReloadResult?.ok, false);
  assert.equal(applyIso.hotReloadResult?.fallbackManual, true);
  assert.equal(applyIso.hotReloadResult?.errorCode, 'skipped_in_test_isolation');
});

test('Frontend UI VM & static hygiene: hot_reload_mcp gating, 4-state handling, anti-reentrancy, #update-reload-banner preserved, 19 CSS infinite, 3-locale symmetry', async () => {
  const mainJs = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8');
  const indexHtml = readFileSync(join(REPO_ROOT, 'sidecars/threads/index.html'), 'utf8');
  const themeCss = readFileSync(join(REPO_ROOT, 'sidecars/threads/theme.css'), 'utf8');
  const selfJs = readFileSync(new URL(import.meta.url), 'utf8');

  assert.match(mainJs, /const\s+SERVER_API_REVISION\s*=\s*39\s*;/);
  const capsMatch = mainJs.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const caps = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(caps.length, 49);
  assert.ok(caps.includes("'hot_reload_mcp'"));
  assert.match(mainJs, /app\.api\(\s*['"]\/api\/hot_reload['"]\s*,\s*handleHotReload\s*,\s*['"]POST['"]\s*\)/);
  assert.doesNotMatch(mainJs, /registerDualApi\(\s*['"]\/api\/hot_reload['"]/);
  assert.doesNotMatch(mainJs, /\bexecFileSync\b/);

  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*39\s*;/);
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  for (const id of [
    'btn-board-hot-reload',
    'btn-board-drift-refresh',
    'update-hot-reload-row',
    'btn-update-hot-reload',
    'btn-update-refresh-panel',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html missing #${id}`);
  }
  assert.equal(
    indexHtml.indexOf('id="update-reload-banner"') < indexHtml.indexOf('id="update-hot-reload-row"'),
    true,
    '#update-hot-reload-row must be a sibling element following #update-reload-banner',
  );

  const cssStripped = themeCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = cssStripped.match(/animation\s*:[^;\n]*\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19);
  assert.equal(/transition:\s*all\b/.test(cssStripped), false);
  for (const [name, src] of [
    ['main.mjs', mainJs],
    ['app.js', appJs],
    ['index.html', indexHtml],
    ['theme.css', themeCss],
    ['tests/hot-reload-mcp.test.mjs', selfJs],
  ]) {
    assert.equal(src.includes('\u00b7'), false, `${name} must not contain U+00B7`);
  }

  let postCount = 0;
  let reloadCount = 0;
  let deferredReply = null;
  const mockFetch = async (url, opts = {}) => {
    assert.equal(url, '/api/hot_reload');
    assert.equal(String(opts.method || '').toUpperCase(), 'POST');
    postCount += 1;
    if (deferredReply) {
      const payload = await deferredReply();
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(payload),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ ok: true }),
    };
  };

  const vmHarness = createHotReloadFrontendVm({
    fetchImpl: mockFetch,
    locale: 'zh-CN',
    settingsScreenOpen: true,
    onReload: () => {
      reloadCount += 1;
    },
  });
  const { api, getEl, toastCalls } = vmHarness;

  // 3-locale I18N symmetry for all hotReload* keys
  const hrKeys = Object.keys(api.I18N.en).filter((k) => k.startsWith('hotReload')).sort();
  assert.ok(hrKeys.length >= 10);
  assert.deepEqual(Object.keys(api.I18N['zh-CN']).filter((k) => k.startsWith('hotReload')).sort(), hrKeys);
  assert.deepEqual(Object.keys(api.I18N['zh-TW']).filter((k) => k.startsWith('hotReload')).sort(), hrKeys);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of hrKeys) {
      assert.equal(typeof api.I18N[loc][k], typeof api.I18N.en[k]);
      const sample = typeof api.I18N[loc][k] === 'function' ? api.I18N[loc][k]('timeout') : api.I18N[loc][k];
      assert.ok(sample.length > 0);
      assert.equal(sample.includes('\u00b7'), false);
    }
  }

  // Capability gating: without 'hot_reload_mcp', buttons remain hidden
  api.inspectServerInfo({
    threads: [],
    serverInfo: {
      startedVersion: '2.8.0',
      sidecarStartedVersion: '2.8.1',
      diskVersion: '2.8.1',
      apiRevision: 34,
      capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details'],
      versionDrifted: true,
      driftSource: 'mcp',
      mcpDrift: { drifted: true, startedVersion: '2.8.0', currentVersion: '2.8.1', staleCount: 1 },
    },
  });
  assert.equal(api.supportsHotReloadMcp(), false);
  assert.equal(getEl('btn-board-hot-reload').hidden, true);
  assert.equal(getEl('btn-update-hot-reload').hidden, true);

  // Enable 'hot_reload_mcp' -> buttons visible & #update-reload-banner text untouched
  api.inspectServerInfo({
    threads: [],
    serverInfo: {
      startedVersion: '2.8.0',
      sidecarStartedVersion: '2.8.1',
      diskVersion: '2.8.1',
      apiRevision: 39,
      capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details', 'hot_reload_mcp'],
      versionDrifted: true,
      driftSource: 'mcp',
      mcpDrift: { drifted: true, startedVersion: '2.8.0', currentVersion: '2.8.1', staleCount: 1 },
    },
  });
  assert.equal(api.supportsHotReloadMcp(), true);
  assert.equal(getEl('btn-board-hot-reload').hidden, false);
  assert.equal(getEl('btn-update-hot-reload').hidden, false);
  assert.equal(getEl('update-hot-reload-row').hidden, false);
  assert.match(getEl('update-reload-banner').textContent, /MCP/);

  // State 1: Anti-reentrancy disabled + full clear hides banners
  let resolveSlow;
  deferredReply = () =>
    new Promise((r) => {
      resolveSlow = r;
    });
  const firstClick = api.triggerMcpHotReload();
  assert.equal(getEl('btn-board-hot-reload').disabled, true);
  assert.equal(getEl('btn-update-hot-reload').disabled, true);
  await api.triggerMcpHotReload();
  assert.equal(postCount, 1, 'Re-entrant clicks must be blocked while in flight');
  resolveSlow({
    ok: true,
    action: 'hot_reload',
    mcpHotReloaded: true,
    sidecarDrifted: false,
    versionDrifted: false,
    serverInfo: {
      startedVersion: '2.8.1',
      sidecarStartedVersion: '2.8.1',
      diskVersion: '2.8.1',
      apiRevision: 39,
      capabilities: ['update_status', 'update_check', 'update_apply', 'version_drift_details', 'hot_reload_mcp'],
      versionDrifted: false,
      driftSource: 'none',
    },
  });
  await firstClick;
  assert.equal(getEl('board-drift-banner').hidden, true);
  assert.equal(getEl('update-reload-banner').hidden, true);
  assert.equal(getEl('update-hot-reload-row').hidden, true);
  assert.equal(toastCalls.at(-1).tone, 'ok');
  assert.equal(reloadCount, 0);

  // State 2: MCP busy inflight shows friendly retry toast and keeps buttons enabled
  api.inspectServerInfo({
    threads: [],
    serverInfo: {
      startedVersion: '2.8.0',
      sidecarStartedVersion: '2.8.1',
      diskVersion: '2.8.1',
      apiRevision: 39,
      capabilities: ['update_status', 'update_check', 'update_apply', 'hot_reload_mcp'],
      versionDrifted: true,
      driftSource: 'mcp',
      mcpDrift: { drifted: true, startedVersion: '2.8.0', currentVersion: '2.8.1', staleCount: 1 },
    },
  });
  deferredReply = async () => ({
    ok: false,
    action: 'hot_reload',
    statusCode: 409,
    errorCode: 'mcp_busy_inflight',
    fallbackManual: false,
    serverInfo: {
      startedVersion: '2.8.0',
      sidecarStartedVersion: '2.8.1',
      diskVersion: '2.8.1',
      apiRevision: 39,
      capabilities: ['update_status', 'update_check', 'update_apply', 'hot_reload_mcp'],
      versionDrifted: true,
      driftSource: 'mcp',
      mcpDrift: { drifted: true, startedVersion: '2.8.0', currentVersion: '2.8.1', staleCount: 1 },
    },
  });
  await api.triggerMcpHotReload();
  assert.equal(getEl('btn-board-hot-reload').disabled, false);
  assert.equal(toastCalls.at(-1).tone, 'warn');
  assert.match(toastCalls.at(-1).msg, /1-2/);

  // State 3: Fallback manual on unsupported/failure
  deferredReply = async () => ({
    ok: false,
    action: 'hot_reload',
    fallbackManual: true,
    errorCode: 'refresh_mcp_failed',
    message: 'LS rejected',
  });
  await api.triggerMcpHotReload();
  assert.equal(toastCalls.at(-1).tone, 'err');
  assert.match(toastCalls.at(-1).msg, /LS rejected/);
  assert.match(getEl('update-reload-banner').textContent, /插件管理器/);

  // State 4: MCP reloaded while sidecar still drifted -> shows Refresh Panel without silent reload
  const vmPartial = createHotReloadFrontendVm({
    fetchImpl: mockFetch,
    locale: 'zh-CN',
    settingsScreenOpen: true,
    onReload: () => {
      reloadCount += 1;
    },
  });
  vmPartial.api.inspectServerInfo({
    threads: [],
    serverInfo: {
      startedVersion: '2.8.0',
      sidecarStartedVersion: '2.8.0',
      diskVersion: '2.8.1',
      apiRevision: 39,
      capabilities: ['update_status', 'update_check', 'update_apply', 'hot_reload_mcp'],
      versionDrifted: true,
      driftSource: 'both',
      mcpDrift: { drifted: true, startedVersion: '2.8.0', currentVersion: '2.8.1', staleCount: 1 },
    },
  });
  deferredReply = async () => ({
    ok: true,
    action: 'hot_reload',
    mcpHotReloaded: true,
    sidecarDrifted: true,
    versionDrifted: true,
    serverInfo: {
      startedVersion: '2.8.0',
      sidecarStartedVersion: '2.8.0',
      diskVersion: '2.8.1',
      apiRevision: 39,
      capabilities: ['update_status', 'update_check', 'update_apply', 'hot_reload_mcp'],
      versionDrifted: true,
      driftSource: 'sidecar',
      mcpDrift: { drifted: false, staleCount: 0 },
    },
  });
  await vmPartial.api.triggerMcpHotReload();
  assert.equal(reloadCount, 0, 'Must never silently call location.reload()');
  assert.equal(vmPartial.getEl('btn-board-hot-reload').hidden, true);
  assert.equal(vmPartial.getEl('btn-board-drift-refresh').hidden, false);
  assert.equal(vmPartial.getEl('btn-update-refresh-panel').hidden, false);
  assert.equal(vmPartial.toastCalls.at(-1).tone, 'warn');

  // Explicit user click with NO unsaved drafts triggers panel reload immediately
  assert.equal(vmPartial.api.hasUnsavedPanelDrafts(), false);
  const directReloadRes = { ...vmPartial.api.triggerPanelRefreshForHotReload() };
  assert.equal(reloadCount, 1);
  assert.deepEqual(directReloadRes, { ok: true, confirmRequired: false, reloaded: true });

  // P2-4-1: Non-empty composerDraftsByThread requires 2-step in-DOM confirm (1st click warns & stays put, 2nd click reloads)
  vmPartial.api.composerDraftsByThread.set('thr-1', { segments: [{ type: 'text', text: 'unsent draft' }] });
  assert.equal(vmPartial.api.hasUnsavedPanelDrafts(), true);
  await vmPartial.getEl('btn-board-drift-refresh').trigger('click');
  assert.equal(reloadCount, 1, 'First click with composerDraftsByThread MUST NOT reload');
  assert.equal(vmPartial.api.getState().hotReloadRefreshConfirmPending, true);
  assert.equal(vmPartial.getEl('btn-board-drift-refresh').textContent, '确认刷新（将丢弃草稿）');
  assert.equal(vmPartial.getEl('btn-board-drift-refresh').classList.contains('is-confirm-discard'), true);
  assert.equal(vmPartial.getEl('btn-update-refresh-panel').textContent, '确认刷新（将丢弃草稿）');
  assert.equal(vmPartial.getEl('btn-update-refresh-panel').classList.contains('is-confirm-discard'), true);
  assert.equal(vmPartial.toastCalls.at(-1).tone, 'warn');
  // Polling re-render preserves confirm state
  vmPartial.api.renderBoardDriftNotice();
  vmPartial.api.renderUpdateCard();
  assert.equal(vmPartial.getEl('btn-board-drift-refresh').textContent, '确认刷新（将丢弃草稿）');
  await vmPartial.getEl('btn-board-drift-refresh').trigger('click');
  assert.equal(reloadCount, 2, 'Second click MUST proceed with reload');
  assert.equal(vmPartial.api.getState().hotReloadRefreshConfirmPending, false);
  vmPartial.api.composerDraftsByThread.clear();

  // P2-4-2: Non-empty decisionCustomDrafts + 3-locale button copy
  vmPartial.api.decisionCustomDrafts.set('dec-9', 'approve after rebase');
  vmPartial.api.setLocale('en');
  assert.equal(vmPartial.api.hasUnsavedPanelDrafts(), true);
  const decFirst = { ...vmPartial.api.triggerPanelRefreshForHotReload() };
  assert.deepEqual(decFirst, { ok: false, confirmRequired: true, reloaded: false });
  assert.equal(reloadCount, 2);
  assert.equal(vmPartial.getEl('btn-board-drift-refresh').textContent, 'Confirm Reload (Discard Drafts)');
  vmPartial.api.setLocale('zh-TW');
  assert.equal(vmPartial.getEl('btn-board-drift-refresh').textContent, '確認重新整理（將捨棄草稿）');
  const decSecond = { ...vmPartial.api.triggerPanelRefreshForHotReload() };
  assert.deepEqual(decSecond, { ok: true, confirmRequired: false, reloaded: true });
  assert.equal(reloadCount, 3);
  vmPartial.api.decisionCustomDrafts.clear();

  // P2-4-3: Dirty Settings draft guards panel refresh in Settings card button click
  vmPartial.api.setLocale('zh-CN');
  vmPartial.api.setSettingsDraftDirty(true);
  assert.equal(vmPartial.api.hasUnsavedPanelDrafts(), true);
  await vmPartial.getEl('btn-update-refresh-panel').trigger('click');
  assert.equal(reloadCount, 3, 'First click with dirty settings MUST NOT reload');
  assert.equal(vmPartial.getEl('btn-update-refresh-panel').textContent, '确认刷新（将丢弃草稿）');
  await vmPartial.getEl('btn-update-refresh-panel').trigger('click');
  assert.equal(reloadCount, 4, 'Second click with dirty settings confirms discard & reloads');
});
