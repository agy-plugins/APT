import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  buildTestChildEnv,
  makeTestTempDir,
  removeTestTempDir,
} from './helpers/test-tmp.mjs';

import {
  applyPluginUpdate,
  resetUpdateCache,
  resolveDefaultPluginDir,
} from '../lib/updater.mjs';
import {
  createDriftMonitor,
  DEFAULT_DRIFT_WATCH_FILES,
  getMcpRuntimeSnapshotPath,
  getPendingReloadPath,
  readPendingReload,
} from '../lib/version-drift.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeManifest(dir, version, extra = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    `${JSON.stringify(
      {
        name: 'project-threads',
        displayName: 'Project Threads',
        version,
        repository: 'https://github.com/agy-plugins/APT',
        ...extra,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

function seedSandboxCoreFiles(dir, version = '1.2.0') {
  writeManifest(dir, version);
  const files = {
    'sidecars/threads/main.mjs': '// stub main\n',
    'sidecars/threads/app.js': '// stub app\n',
    'sidecars/threads/index.html': '<!doctype html><title>Stub</title>\n',
    'sidecars/threads/theme.css': 'body {}\n',
    'lib/store.mjs': 'export const stub = 1;\n',
    'lib/updater.mjs': 'export const stub = 1;\n',
    'lib/ls-client.mjs': 'export const stub = 1;\n',
    'lib/transcript.mjs': 'export const stub = 1;\n',
    'lib/watchdog.mjs': 'export const stub = 1;\n',
    'lib/memory.mjs': 'export const stub = 1;\n',
    'lib/model-format.mjs': 'export const stub = 1;\n',
    'lib/version-drift.mjs': 'export const stub = 1;\n',
    'mcp/server.mjs': 'export const stub = 1;\n',
    'scripts/hook-handler.mjs': 'export const stub = 1;\n',
    'scripts/run-hook.cmd': '@echo off\n',
    'scripts/run-hook.sh': '#!/usr/bin/env sh\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

function createSameCommitChannelSandbox(tempRoot, version = '1.2.0') {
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

  seedSandboxCoreFiles(upstreamWork, version);
  git(['add', '.'], upstreamWork);
  git(['commit', '-m', `chore(release): v${version}`], upstreamWork);
  git(['tag', `v${version}`], upstreamWork);
  git(['tag', 'stable'], upstreamWork);
  // Create dev at the exact same commit SHA as main
  git(['branch', 'dev'], upstreamWork);
  git(['push', '-u', 'origin', 'main', 'dev', '--tags'], upstreamWork);

  git(['clone', '--branch', 'main', bareRepo, pluginSandbox], tempRoot);
  git(['config', 'user.email', 'local@example.com'], pluginSandbox);
  git(['config', 'user.name', 'Local User'], pluginSandbox);

  const headSha = git(['rev-parse', 'HEAD'], pluginSandbox);
  return { bareRepo, upstreamWork, pluginSandbox, headSha };
}

async function startStubLsServer(t) {
  const server = http.createServer((req, res) => {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  t.after(async () => {
    await new Promise((resolveClose) => server.close(resolveClose));
  });
  return `127.0.0.1:${addr.port}`;
}

async function startSidecarMainBridge(t, { pluginRoot, throttleMs = '0', prefix = 'pt-reload-' }) {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const lsAddress = await startStubLsServer(t);
  const actualPluginRoot = pluginRoot || join(tempRoot, 'plugin-root');
  if (!pluginRoot) {
    seedSandboxCoreFiles(actualPluginRoot, '1.2.0');
  }

  const sdkShimPath = join(tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response {
  constructor(body, init) {
    this.body = body;
    this.init = init;
  }
}
export class SidecarApp {
  constructor() {
    this.routes = [];
    this.pages = [];
    globalThis.__PT_ROUTES = this.routes;
    globalThis.__PT_PAGES = this.pages;
  }
  page(path, handler) {
    this.pages.push({ path, handler });
  }
  api(path, handler, method) {
    this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() });
  }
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

  const driverPath = join(tempRoot, 'driver.mjs');
  writeFileSync(
    driverPath,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);

const routes = globalThis.__PT_ROUTES || [];
const pages = globalThis.__PT_PAGES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const route = routes.find((r) => r.path === u.pathname && r.method === method);
  if (!route) {
    const page = method === 'GET' ? pages.find((p) => p.path === u.pathname) : null;
    if (page) {
      try {
        const out = await page.handler({});
        res.statusCode = 200;
        const headers = out?.init?.headers || {};
        for (const [k, v] of Object.entries(headers)) {
          res.setHeader(k, v);
        }
        if (out?.init?.contentType) {
          res.setHeader('Content-Type', out.init.contentType);
        }
        res.end(String(out?.body || ''));
        return;
      } catch (err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(err?.message || 'Page error');
        return;
      }
    }
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) {
      data = { ...data, ...JSON.parse(raw) };
    }
  }
  try {
    const out = await route.handler(data);
    if (out && typeof out === 'object' && typeof out.body === 'string' && out.init) {
      res.statusCode = Number(out.init.status) || 200;
      const contentType =
        out.init?.headers?.['Content-Type'] ||
        out.init?.headers?.['content-type'] ||
        'application/json; charset=utf-8';
      res.setHeader('Content-Type', contentType);
      res.end(out.body);
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(out));
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal error' }));
  }
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('READY ' + addr.port + '\\n');
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.stdin.resume();
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driverPath], {
    cwd: tempRoot,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
        PROJECT_THREADS_PLUGIN_ROOT: actualPluginRoot,
        PROJECT_THREADS_DRIFT_THROTTLE_MS: String(throttleMs),
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf8');
  });

  const port = await new Promise((resolvePort, rejectPort) => {
    let stdoutBuf = '';
    const timer = setTimeout(() => {
      rejectPort(new Error(`Timed out waiting for Sidecar bridge READY. stderr=${stderrBuf}`));
    }, 10_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`Sidecar bridge exited early (${code}). stderr=${stderrBuf}`));
    });
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/^READY (\d+)$/);
        if (m) {
          clearTimeout(timer);
          resolvePort(Number(m[1]));
          return;
        }
      }
    });
  });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolveExit) => {
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore kill errors
          }
          resolveExit();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(killTimer);
          resolveExit();
        });
        try {
          child.stdin.end();
        } catch {
          child.kill();
        }
      });
    }
    removeTestTempDir(tempRoot);
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    tempRoot,
    geminiDir,
    appDataDir,
    stateDir,
    pluginRoot: actualPluginRoot,
    baseUrl,
    async getText(path) {
      const res = await fetch(`${baseUrl}${path}`);
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        text: await res.text(),
      };
    },
    async getJson(path) {
      const res = await fetch(`${baseUrl}${path}`);
      return res.json();
    },
    async postJson(path, body = {}) {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return res.json();
    },
    fetchBridge: (url, opts) => fetch(`${baseUrl}${url}`, opts),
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
  };
}

function createFrontendUpdateVm({
  fetchImpl,
  locale = 'en',
  settingsScreenOpen = true,
  bootMeta = null,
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
    fetch: () => {
      throw new Error('unexpected global fetch');
    },
    doFetch: fetchImpl,
    document: {
      getElementById: getEl,
      ...(bootMeta
        ? {
            querySelector: (selector) =>
              selector === 'meta[name="pt-client-boot"]'
                ? {
                    getAttribute: (name) =>
                      name === 'content' ? JSON.stringify(bootMeta) : null,
                  }
                : null,
          }
        : {}),
      activeElement: null,
    },
    ICONS: { branch: '<svg/>' },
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
    refreshBoard: async () => {},
    isSettingsDraftDirty: () => false,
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
      fetchJsonWithTimeout,
      postApi,
      inspectServerInfo,
      syncSettingsUpdateDot,
      renderBoardDriftNotice,
      renderUpdateCard,
      loadPluginUpdateStatus,
      runManualUpdateCheck,
      openPluginUpdateModal,
      setLocale(loc) { curLocale = loc; },
      setSettingsScreenOpen(v) { settingsScreenOpen = Boolean(v); },
      setActiveModalCtx(v) { activeModalCtx = v; },
      setFetch(fn) { doFetch = fn; sidecarFetchSupportsSignal = null; },
      async triggerModalConfirm() {
        return elModalConfirm.trigger('click');
      },
      getState() {
        return {
          pluginUpdateState,
          pluginUpdateAppliedVersion,
          backendVersionMismatch,
          updateCardError,
          updateStatusNotice,
          activeModalCtx,
        };
      },
    };
    `,
    ctx,
  );

  return { api: ctx.api, getEl };
}

test('PROJECT_THREADS_PLUGIN_ROOT dynamically isolates updater & Sidecar routes without ever touching real worktree branch/HEAD', async (t) => {
  const realBranchBefore = git(['symbolic-ref', '--short', 'HEAD'], REPO_ROOT);
  const realHeadBefore = git(['rev-parse', 'HEAD'], REPO_ROOT);

  const prevEnvRoot = process.env.PROJECT_THREADS_PLUGIN_ROOT;
  const tempSandbox = makeTestTempDir('pt-root-iso-');
  t.after(() => {
    resetUpdateCache();
    if (prevEnvRoot === undefined) delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
    else process.env.PROJECT_THREADS_PLUGIN_ROOT = prevEnvRoot;
    removeTestTempDir(tempSandbox);
  });

  // Dynamic resolveDefaultPluginDir() responds to runtime PROJECT_THREADS_PLUGIN_ROOT
  delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
  assert.equal(resolve(resolveDefaultPluginDir()), resolve(REPO_ROOT));

  const customDir = join(tempSandbox, 'custom-plugin');
  mkdirSync(customDir, { recursive: true });
  process.env.PROJECT_THREADS_PLUGIN_ROOT = customDir;
  assert.equal(resolve(resolveDefaultPluginDir()), resolve(customDir));

  // Sidecar bridge bound to isolated same-commit Git sandbox leaves real worktree untouched
  const { pluginSandbox } = createSameCommitChannelSandbox(tempSandbox, '1.2.0');
  const bridge = await startSidecarMainBridge(t, {
    pluginRoot: pluginSandbox,
    throttleMs: '0',
    prefix: 'pt-iso-bridge-',
  });

  const applyRes = await bridge.postJson('/api/update_apply', {
    channel: 'dev',
    persistChannel: true,
  });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.currentBranch, 'dev');
  assert.equal(git(['symbolic-ref', '--short', 'HEAD'], pluginSandbox), 'dev');

  // Assert real worktree branch & HEAD did not drift
  assert.equal(git(['symbolic-ref', '--short', 'HEAD'], REPO_ROOT), realBranchBefore);
  assert.equal(git(['rev-parse', 'HEAD'], REPO_ROOT), realHeadBefore);
});

test('Same-commit channel switch (main@sha -> dev@sha) keeps Reload Required badge, banner, and dot across /api/update_apply, /api/update_check, and simulated webview reload', async (t) => {
  const realBranchBefore = git(['symbolic-ref', '--short', 'HEAD'], REPO_ROOT);
  const realHeadBefore = git(['rev-parse', 'HEAD'], REPO_ROOT);

  const sandboxRoot = makeTestTempDir('pt-chan-switch-');
  t.after(() => {
    removeTestTempDir(sandboxRoot);
  });

  const { pluginSandbox, headSha } = createSameCommitChannelSandbox(sandboxRoot, '1.2.0');
  const bridge = await startSidecarMainBridge(t, {
    pluginRoot: pluginSandbox,
    throttleMs: '0',
    prefix: 'pt-chan-bridge-',
  });

  // 1. Fresh boot on main@sha: initial status is Not checked, then manual check on stable shows Up to date
  const vm1 = createFrontendUpdateVm({ fetchImpl: bridge.fetchBridge, settingsScreenOpen: true });
  await vm1.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vm1.getEl('update-status-badge').textContent, 'Not checked');
  await vm1.api.runManualUpdateCheck('stable');
  assert.equal(vm1.api.getState().pluginUpdateAppliedVersion, '');
  assert.equal(vm1.api.getState().backendVersionMismatch, null);
  assert.equal(vm1.getEl('update-status-badge').textContent, 'Up to date');
  assert.equal(vm1.getEl('update-status-badge').className, 'update-badge ok');
  assert.equal(vm1.getEl('update-reload-banner').hidden, true);
  assert.equal(vm1.getEl('settings-update-dot').hidden, true);

  // 2. Switch channel tab to dev -> Switch channel badge + Switch & Update CTA
  await vm1.api.runManualUpdateCheck('dev');
  assert.equal(vm1.api.getState().pluginUpdateState.channelMismatch, true);
  assert.equal(vm1.api.getState().pluginUpdateState.canApplyUpdate, true);
  assert.equal(vm1.getEl('update-status-badge').textContent, 'Switch channel');
  assert.equal(vm1.getEl('btn-update-apply').hidden, false);

  // 3. Confirm Switch & Update modal -> hits POST /api/update_apply on main.mjs
  vm1.api.openPluginUpdateModal();
  await vm1.api.triggerModalConfirm();

  const stAfterApply = vm1.api.getState();
  assert.equal(stAfterApply.pluginUpdateState.currentBranch, 'dev');
  assert.equal(stAfterApply.pluginUpdateState.currentSha, headSha);
  assert.equal(stAfterApply.pluginUpdateState.hasUpdate, false);
  assert.equal(stAfterApply.pluginUpdateState.channelMismatch, false);
  assert.equal(stAfterApply.pluginUpdateAppliedVersion, '1.2.0');
  assert.equal(stAfterApply.backendVersionMismatch?.kind, 'version_drifted');

  // Badge MUST be Reload required (warn), NEVER Up to date (ok), and board drift banner surfaces immediately
  assert.equal(vm1.getEl('update-status-badge').textContent, 'Reload required');
  assert.equal(vm1.getEl('update-status-badge').className, 'update-badge warn');
  assert.equal(vm1.getEl('update-reload-banner').hidden, false);
  assert.match(vm1.getEl('update-reload-banner').textContent, /v1\.2\.0/);
  assert.equal(vm1.getEl('board-drift-banner').hidden, false);
  assert.match(vm1.getEl('board-drift-title').textContent, /v1\.2\.0/);
  assert.match(vm1.getEl('board-drift-desc').textContent, /main -> dev/);
  assert.equal(vm1.getEl('settings-update-dot').hidden, false);
  assert.match(vm1.getEl('btn-settings').title, /Reload plugin/i);

  // Verify backend serverInfo directly
  const statusAfterApply = await bridge.getJson('/api/update_status?bg=0');
  assert.equal(statusAfterApply.serverInfo.apiRevision, 49);
  assert.equal(statusAfterApply.serverInfo.versionDrifted, true);
  assert.equal(statusAfterApply.serverInfo.driftReason, 'applied_update');
  assert.ok(statusAfterApply.serverInfo.appliedUpdate);
  assert.equal(statusAfterApply.serverInfo.appliedUpdate.previousVersion, '1.2.0');
  assert.equal(statusAfterApply.serverInfo.appliedUpdate.currentVersion, '1.2.0');
  assert.equal(statusAfterApply.serverInfo.appliedUpdate.previousBranch, 'main');
  assert.equal(statusAfterApply.serverInfo.appliedUpdate.currentBranch, 'dev');
  assert.equal(statusAfterApply.serverInfo.appliedUpdate.previousSha, headSha);
  assert.equal(statusAfterApply.serverInfo.appliedUpdate.currentSha, headSha);
  assert.equal(statusAfterApply.serverInfo.appliedUpdate.codeChanged, false);

  // 4. Subsequent manual update check before reload MUST preserve Reload required badge & board banner
  await vm1.api.runManualUpdateCheck('dev');
  assert.equal(vm1.getEl('update-status-badge').textContent, 'Reload required');
  assert.equal(vm1.getEl('update-status-badge').className, 'update-badge warn');
  assert.equal(vm1.getEl('update-reload-banner').hidden, false);
  assert.equal(vm1.getEl('board-drift-banner').hidden, false);
  assert.equal(vm1.getEl('settings-update-dot').hidden, false);

  // 5. Simulate closing & reopening sidebar (new VM with blank frontend memory) -> recovers via /api/state
  const vm2 = createFrontendUpdateVm({ fetchImpl: bridge.fetchBridge, settingsScreenOpen: false });
  assert.equal(vm2.api.getState().pluginUpdateAppliedVersion, '');
  const stateResp = await bridge.getJson('/api/state?includeArchived=1&allWorkspaces=0');
  assert.equal(stateResp.serverInfo.versionDrifted, true);
  assert.equal(stateResp.serverInfo.appliedUpdate?.currentVersion, '1.2.0');

  vm2.api.inspectServerInfo(stateResp, { fromState: true });
  assert.equal(vm2.api.getState().pluginUpdateAppliedVersion, '1.2.0');
  assert.equal(vm2.api.getState().backendVersionMismatch?.kind, 'version_drifted');
  assert.equal(vm2.getEl('board-drift-banner').hidden, false);
  assert.match(vm2.getEl('board-drift-desc').textContent, /main -> dev/);
  assert.equal(vm2.getEl('settings-update-dot').hidden, false);

  // Open settings in reopened webview and fetch /api/update_status -> badge & banner persist!
  vm2.api.setSettingsScreenOpen(true);
  await vm2.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vm2.getEl('update-status-badge').textContent, 'Reload required');
  assert.equal(vm2.getEl('update-status-badge').className, 'update-badge warn');
  assert.equal(vm2.getEl('update-reload-banner').hidden, false);
  assert.match(vm2.getEl('update-reload-banner').textContent, /v1\.2\.0/);
  assert.equal(vm2.getEl('settings-update-dot').hidden, false);
  assert.equal(vm2.getEl('btn-channel-dev').classList.contains('active'), true);

  // 6. Another fresh VM recovering directly via /api/update_status (without /api/state first)
  const vm3 = createFrontendUpdateVm({ fetchImpl: bridge.fetchBridge, settingsScreenOpen: true });
  await vm3.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vm3.api.getState().pluginUpdateAppliedVersion, '1.2.0');
  assert.equal(vm3.getEl('update-status-badge').textContent, 'Reload required');
  assert.equal(vm3.getEl('update-reload-banner').hidden, false);
  assert.equal(vm3.getEl('settings-update-dot').hidden, false);

  // Real worktree must be untouched
  assert.equal(git(['symbolic-ref', '--short', 'HEAD'], REPO_ROOT), realBranchBefore);
  assert.equal(git(['rev-parse', 'HEAD'], REPO_ROOT), realHeadBefore);
});

test('Modifying non-main.mjs core runtime files triggers versionDrifted === true, respects drift throttle, and shows Reload Required UI', async (t) => {
  // Part A: zero throttle detects non-main.mjs core file changes immediately
  const bridgeFast = await startSidecarMainBridge(t, {
    throttleMs: '0',
    prefix: 'pt-drift-fast-',
  });

  const initialState = await bridgeFast.getJson('/api/state');
  assert.equal(initialState.serverInfo.versionDrifted, false);
  assert.deepEqual(initialState.serverInfo.driftedFiles, []);
  assert.equal(initialState.serverInfo.appliedUpdate, null);

  // Modify ONLY lib/store.mjs (leaving plugin.json and main.mjs unchanged)
  const storePath = join(bridgeFast.pluginRoot, 'lib', 'store.mjs');
  writeFileSync(storePath, 'export const stub = 2;\n// updated core runtime\n', 'utf8');
  const future = new Date(Date.now() + 2000);
  utimesSync(storePath, future, future);

  const driftedState = await bridgeFast.getJson('/api/state');
  assert.equal(driftedState.serverInfo.versionDrifted, true);
  assert.equal(driftedState.serverInfo.appliedUpdate, null);
  assert.equal(driftedState.serverInfo.driftedFiles.includes('lib/store.mjs'), true);

  // Also modify sidecars/threads/app.js
  const appPath = join(bridgeFast.pluginRoot, 'sidecars', 'threads', 'app.js');
  writeFileSync(appPath, '// updated app.js\n', 'utf8');
  utimesSync(appPath, future, future);
  const driftedState2 = await bridgeFast.getJson('/api/update_status?bg=0');
  assert.equal(driftedState2.serverInfo.driftedFiles.includes('lib/store.mjs'), true);
  assert.equal(driftedState2.serverInfo.driftedFiles.includes('sidecars/threads/app.js'), true);

  // Feed drifted /api/update_status into fresh Frontend VM -> Reload required badge, warn banner, lit dot
  const vm = createFrontendUpdateVm({ fetchImpl: bridgeFast.fetchBridge, settingsScreenOpen: true });
  await vm.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vm.api.getState().pluginUpdateAppliedVersion, '');
  assert.equal(vm.api.getState().backendVersionMismatch?.kind, 'version_drifted');
  assert.equal(vm.getEl('update-status-badge').textContent, 'Reload required');
  assert.equal(vm.getEl('update-status-badge').className, 'update-badge warn');
  assert.equal(vm.getEl('update-reload-banner').hidden, false);
  assert.equal(vm.getEl('update-reload-banner').classList.contains('warn'), true);
  assert.equal(vm.getEl('settings-update-dot').hidden, false);

  // Part B: non-zero throttle caches probe result within window, while /api/update_apply forces refresh
  const bridgeThrottled = await startSidecarMainBridge(t, {
    throttleMs: '60000',
    prefix: 'pt-drift-throt-',
  });
  const primeRes = await bridgeThrottled.getJson('/api/state');
  assert.equal(primeRes.serverInfo.versionDrifted, false);

  const throttledAppPath = join(bridgeThrottled.pluginRoot, 'sidecars', 'threads', 'app.js');
  writeFileSync(throttledAppPath, '// throttled edit\n', 'utf8');
  utimesSync(throttledAppPath, future, future);

  const cachedRes = await bridgeThrottled.getJson('/api/state');
  assert.equal(cachedRes.serverInfo.versionDrifted, false, 'Throttled /api/state reuses recent stat probe');

  const forcedRes = await bridgeThrottled.postJson('/api/update_apply', { channel: 'stable' });
  assert.equal(forcedRes.serverInfo.versionDrifted, true, '/api/update_apply forces drift probe refresh');
  assert.equal(forcedRes.serverInfo.driftedFiles.includes('sidecars/threads/app.js'), true);
});

test('No-op apply (updated: false) does NOT set appliedUpdate, versionDrifted, or Reload Required', async (t) => {
  const sandboxRoot = makeTestTempDir('pt-noop-upd-');
  t.after(() => {
    removeTestTempDir(sandboxRoot);
  });

  const { pluginSandbox } = createSameCommitChannelSandbox(sandboxRoot, '1.2.0');
  const bridge = await startSidecarMainBridge(t, {
    pluginRoot: pluginSandbox,
    throttleMs: '0',
    prefix: 'pt-noop-bridge-',
  });

  // Backend direct /api/update_apply when already on main at latest commit
  const directApply = await bridge.postJson('/api/update_apply', {
    channel: 'stable',
    persistChannel: true,
  });
  assert.equal(directApply.ok, true);
  assert.equal(directApply.updated, false);
  assert.equal(directApply.needsReload, false);
  assert.equal(directApply.serverInfo.appliedUpdate, null);
  assert.equal(directApply.serverInfo.versionDrifted, false);

  // Frontend modal plugin_update callback when updated: false, needsReload: false
  const vm = createFrontendUpdateVm({ fetchImpl: bridge.fetchBridge, settingsScreenOpen: true });
  await vm.api.loadPluginUpdateStatus({ bg: false });
  vm.api.setActiveModalCtx({
    mode: 'plugin_update',
    channel: 'stable',
    busy: false,
  });
  await vm.api.triggerModalConfirm();

  assert.equal(vm.api.getState().pluginUpdateAppliedVersion, '');
  assert.equal(vm.api.getState().backendVersionMismatch, null);
  assert.equal(vm.getEl('update-status-badge').textContent, 'Up to date');
  assert.equal(vm.getEl('update-status-badge').className, 'update-badge ok');
  assert.equal(vm.getEl('update-reload-banner').hidden, true);
  assert.equal(vm.getEl('board-drift-banner').hidden, true);
  assert.equal(vm.getEl('btn-board-drift-pill').hidden, true);
  assert.equal(vm.getEl('settings-update-dot').hidden, true);
});

test('3-locale I18N reload/update prompts, zero middle dots (U+00B7), zero native dialogs, and strict LF line endings', () => {
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  const { api, getEl } = createFrontendUpdateVm({ fetchImpl: async () => ({}), settingsScreenOpen: true });

  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  // Trigger appliedUpdate + versionDrifted render in all 3 locales
  api.inspectServerInfo({
    threads: [],
    serverInfo: {
      startedVersion: '1.2.0',
      diskVersion: '1.2.0',
      apiRevision: 16,
      capabilities: ['update_status', 'update_check', 'update_apply'],
      versionDrifted: true,
      appliedUpdate: {
        currentVersion: '1.2.0',
      },
    },
  });

  const expectedBadge = {
    en: 'Reload required',
    'zh-CN': '需重载插件',
    'zh-TW': '需重新載入',
  };

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    api.setLocale(loc);
    api.syncSettingsUpdateDot();
    api.renderUpdateCard();

    assert.equal(getEl('update-status-badge').textContent, expectedBadge[loc]);
    assert.equal(getEl('update-reload-banner').hidden, false);
    assert.equal(getEl('settings-update-dot').hidden, false);

    const textsToCheck = [
      getEl('update-status-badge').textContent,
      getEl('update-reload-banner').textContent,
      getEl('btn-settings').title,
      api.I18N[loc].settingsTipReloadRequired,
      api.I18N[loc].updateBadgeReloadRequired,
      api.I18N[loc].updateReloadBanner('1.2.0'),
      api.I18N[loc].updateBackendMismatchBanner('1.2.0', '1.2.1'),
      api.I18N[loc].updateBackendMismatchBanner('1.2.0', '1.2.0'),
      api.I18N[loc].settingsTipWithUpdate('1.2.0'),
    ];
    for (const text of textsToCheck) {
      assert.equal(typeof text, 'string');
      assert.ok(text.length > 0, `Empty I18N text in ${loc}`);
      assert.equal(text.includes('\u00b7'), false, `${loc} text must not contain U+00B7: ${text}`);
    }
  }

  // Strict LF check on touched/new .mjs files and zero U+00B7 across modified files
  for (const rel of [
    '../lib/updater.mjs',
    '../lib/version-drift.mjs',
    '../sidecars/threads/main.mjs',
    '../tests/update-reload-prompt.test.mjs',
  ]) {
    const raw = readFileSync(new URL(rel, import.meta.url));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must use strict LF endings`);
    assert.equal(raw.toString('utf8').includes('\u00b7'), false, `${rel} must not contain U+00B7`);
  }
});

test('v1.3.1: DEFAULT_DRIFT_WATCH_FILES covers sidecars/threads/{package,sidecar}.json & lib/slash-commands.mjs, and /api/update_status + /api/update_check force drift check within throttle window', async (t) => {
  for (const rel of [
    'sidecars/threads/package.json',
    'sidecars/threads/sidecar.json',
    'lib/slash-commands.mjs',
  ]) {
    assert.equal(
      DEFAULT_DRIFT_WATCH_FILES.includes(rel),
      true,
      `DEFAULT_DRIFT_WATCH_FILES must include ${rel}`,
    );
  }

  const sandboxRoot = makeTestTempDir('pt-v131-watch-');
  t.after(() => {
    removeTestTempDir(sandboxRoot);
  });
  const pluginDir = join(sandboxRoot, 'plugin');
  for (const rel of DEFAULT_DRIFT_WATCH_FILES) {
    const abs = join(pluginDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(
      abs,
      rel === 'plugin.json' ? JSON.stringify({ name: 'project-threads', version: '1.3.0' }) : `// ${rel}\n`,
      'utf8',
    );
  }

  const monitor = createDriftMonitor({ pluginRoot: pluginDir, throttleMs: 60_000 });
  assert.equal(monitor.check().drifted, false);

  const future = new Date(Date.now() + 3000);
  for (const rel of [
    'sidecars/threads/package.json',
    'sidecars/threads/sidecar.json',
    'lib/slash-commands.mjs',
  ]) {
    writeFileSync(join(pluginDir, rel), `// updated ${rel}\n`, 'utf8');
    utimesSync(join(pluginDir, rel), future, future);
  }
  const forced = monitor.check({ force: true });
  assert.equal(forced.drifted, true);
  for (const rel of [
    'sidecars/threads/package.json',
    'sidecars/threads/sidecar.json',
    'lib/slash-commands.mjs',
  ]) {
    assert.equal(forced.changedFiles.includes(rel), true, `Expected drift for ${rel}`);
  }

  // Live sidecar bridge with 60s throttle: /api/state stays throttled while /api/update_status & /api/update_check bypass throttle
  const { pluginSandbox } = createSameCommitChannelSandbox(join(sandboxRoot, 'git-env'), '1.3.0');
  for (const rel of ['lib/slash-commands.mjs', 'sidecars/threads/sidecar.json']) {
    const abs = join(pluginSandbox, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, rel.endsWith('.json') ? '{"name":"Project Threads"}\n' : 'export const v = 1;\n', 'utf8');
  }
  const bridge = await startSidecarMainBridge(t, {
    pluginRoot: pluginSandbox,
    throttleMs: '60000',
    prefix: 'pt-v131-force-',
  });

  const s0 = await bridge.getJson('/api/state');
  assert.equal(s0.serverInfo.versionDrifted, false);
  assert.equal(s0.serverInfo.apiRevision, 49);
  assert.ok(s0.serverInfo.bootToken);

  const slashAbs = join(pluginSandbox, 'lib', 'slash-commands.mjs');
  writeFileSync(slashAbs, 'export const v = 2;\n', 'utf8');
  utimesSync(slashAbs, future, future);

  const sThrottled = await bridge.getJson('/api/state');
  assert.equal(sThrottled.serverInfo.versionDrifted, false, '/api/state remains throttled within 60s window');

  const updStatusRes = await bridge.getJson('/api/update_status?bg=0');
  assert.equal(updStatusRes.serverInfo.versionDrifted, true, '/api/update_status forces drift refresh');
  assert.equal(updStatusRes.serverInfo.driftedFiles.includes('lib/slash-commands.mjs'), true);

  const scAbs = join(pluginSandbox, 'sidecars', 'threads', 'sidecar.json');
  writeFileSync(scAbs, '{"name":"Project Threads","v":2}\n', 'utf8');
  utimesSync(scAbs, new Date(Date.now() + 5000), new Date(Date.now() + 5000));

  const updCheckRes = await bridge.postJson('/api/update_check', { force: false, persistChannel: false });
  assert.equal(updCheckRes.serverInfo.versionDrifted, true, '/api/update_check forces drift refresh');
  assert.equal(updCheckRes.serverInfo.driftedFiles.includes('sidecars/threads/sidecar.json'), true);

  // Verify GET / injects HTML-escaped pt-client-boot meta into <head> without leaking sensitive paths/tokens
  const pageRes = await bridge.getText('/');
  assert.equal(pageRes.status, 200);
  const metaMatch = pageRes.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(metaMatch, 'GET / must inject <meta name="pt-client-boot" content="...">');
  assert.ok(
    pageRes.text.indexOf(metaMatch[0]) < pageRes.text.indexOf('</head>'),
    'pt-client-boot meta must be inside <head>',
  );
  const unescaped = metaMatch[1]
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  const bootPayload = JSON.parse(unescaped);
  assert.equal(bootPayload.startedVersion, '1.3.0');
  assert.equal(bootPayload.apiRevision, 49);
  assert.equal(bootPayload.bootToken, s0.serverInfo.bootToken);
  assert.equal('pluginRoot' in bootPayload, false);
  assert.equal('workspacePath' in bootPayload, false);
  assert.equal('csrfToken' in bootPayload, false);
  assert.equal(metaMatch[0].includes('test-csrf-token'), false);
  assert.equal(metaMatch[0].includes(pluginSandbox), false);
});

test('v1.3.1: Frontend bidirectional stale_frontend detection, warn toast on manual check, running-vs-disk diff pills, 3-locale I18N, and settings card CSS', async () => {
  const makeCheckFetch = (payload) => async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(payload),
  });

  // Path 1: Backend API revision > EXPECTED_SERVER_API_REVISION (even with versionDrifted: false)
  const vmRev = createFrontendUpdateVm({
    fetchImpl: makeCheckFetch({
      ok: true,
      currentVersion: '1.4.0',
      isGitInstall: true,
      currentBranch: 'main',
      currentShortSha: 'eee5555',
      hasUpdate: false,
      checkedAt: '2026-11-29T08:00:00Z',
      serverInfo: {
        startedVersion: '1.4.0',
        diskVersion: '1.4.0',
        startedGitSha: 'eee5555',
        bootToken: 'tok-rev22',
        apiRevision: 49,
        capabilities: ['update_status', 'update_check', 'update_apply'],
        versionDrifted: false,
      },
    }),
    bootMeta: {
      startedVersion: '1.3.0',
      startedGitSha: 'aaa1111',
      apiRevision: 28,
      bootToken: 'tok-rev21',
    },
    settingsScreenOpen: true,
  });
  await vmRev.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vmRev.api.getState().backendVersionMismatch?.kind, 'stale_frontend');
  assert.equal(vmRev.getEl('board-drift-banner').hidden, false);
  assert.equal(vmRev.getEl('board-drift-banner').classList.contains('is-applied'), false);
  assert.equal(vmRev.getEl('settings-update-dot').hidden, false);
  assert.equal(vmRev.getEl('settings-update-dot').classList.contains('is-warn'), true);
  assert.equal(vmRev.getEl('update-status-badge').textContent, 'Reload required');
  assert.equal(vmRev.getEl('update-status-badge').className, 'update-badge warn');
  assert.equal(vmRev.getEl('update-reload-banner').hidden, false);
  assert.equal(vmRev.getEl('update-reload-banner').classList.contains('warn'), true);
  assert.match(vmRev.getEl('val-update-current').innerHTML, /update-pill warn.*v1\.3\.0 -&gt; v1\.4\.0|update-pill warn.*v1\.3\.0 -> v1\.4\.0/);

  // Path 2: Silent host restart on same API rev (versionDrifted: false), startedVersion / startedGitSha changed relative to pt-client-boot
  const vmRestart = createFrontendUpdateVm({
    fetchImpl: makeCheckFetch({
      ok: true,
      currentVersion: '1.3.1',
      isGitInstall: true,
      currentBranch: 'main',
      currentShortSha: 'bbb2222',
      hasUpdate: false,
      checkedAt: '2026-11-29T08:05:00Z',
      serverInfo: {
        startedVersion: '1.3.1',
        diskVersion: '1.3.1',
        startedGitSha: 'bbb2222',
        bootToken: 'tok-new-proc',
        apiRevision: vmRev.api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply'],
        versionDrifted: false,
      },
    }),
    bootMeta: {
      startedVersion: '1.3.0-rc.2',
      startedGitSha: 'aaa1111',
      apiRevision: 28,
      bootToken: 'tok-old-proc',
    },
    settingsScreenOpen: true,
  });
  await vmRestart.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vmRestart.api.getState().backendVersionMismatch?.kind, 'stale_frontend');
  assert.equal(vmRestart.getEl('board-drift-banner').hidden, false);
  assert.equal(vmRestart.getEl('settings-update-dot').hidden, false);
  assert.equal(vmRestart.getEl('update-status-badge').textContent, 'Reload required');
  assert.equal(vmRestart.getEl('update-status-badge').className, 'update-badge warn');
  assert.equal(vmRestart.getEl('update-reload-banner').hidden, false);
  assert.match(vmRestart.getEl('val-update-current').innerHTML, /v1\.3\.0-rc\.2 -> v1\.3\.1/);
  assert.match(vmRestart.getEl('val-update-current').innerHTML, /aaa1111 -> bbb2222/);

  // Manual check in stale_frontend state must pop WARN reload reminder toast, NEVER green Up to date!
  await vmRestart.api.runManualUpdateCheck('stable');
  assert.equal(vmRestart.api.getState().updateStatusNotice.tone, 'warn');
  assert.equal(vmRestart.getEl('update-status-msg').className, 'toast update-toast warn');
  assert.notEqual(vmRestart.api.getState().updateStatusNotice.text, vmRestart.api.I18N.en.updateToastUpToDate);
  assert.equal(vmRestart.getEl('update-status-badge').textContent, 'Reload required');

  // Path 2b: Same version & same SHA across bootToken restart + async empty->nonempty SHA backfill MUST NOT false-alarm
  const vmSame = createFrontendUpdateVm({
    fetchImpl: makeCheckFetch({
      ok: true,
      currentVersion: '1.3.0',
      isGitInstall: true,
      currentBranch: 'main',
      currentShortSha: 'AAA1111DEAD',
      hasUpdate: false,
      checkedAt: '2026-11-29T08:06:00Z',
      serverInfo: {
        startedVersion: '1.3.0',
        diskVersion: '1.3.0',
        startedGitSha: 'aaa1111',
        bootToken: 'tok-same-1',
        apiRevision: vmRev.api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply'],
        versionDrifted: false,
      },
    }),
    bootMeta: {
      startedVersion: '1.3.0',
      startedGitSha: '',
      apiRevision: 28,
      bootToken: 'tok-same-1',
    },
    settingsScreenOpen: true,
  });
  await vmSame.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vmSame.api.getState().backendVersionMismatch, null);
  // Backend restarts on exact same version & SHA
  vmSame.api.inspectServerInfo({
    threads: [],
    serverInfo: {
      startedVersion: '1.3.0',
      diskVersion: '1.3.0',
      startedGitSha: 'AAA1111',
      bootToken: 'tok-same-2',
      apiRevision: vmRev.api.EXPECTED_SERVER_API_REVISION,
      capabilities: ['update_status', 'update_check', 'update_apply'],
      versionDrifted: false,
    },
  });
  assert.equal(vmSame.api.getState().backendVersionMismatch, null);

  // Path 3: info.startedGitSha !== pluginUpdateState.currentShortSha (even with versionDrifted: false)
  const vmShaMismatch = createFrontendUpdateVm({
    fetchImpl: makeCheckFetch({
      ok: true,
      currentVersion: '1.3.0',
      isGitInstall: true,
      currentBranch: 'dev',
      currentShortSha: 'ccc3333',
      hasUpdate: false,
      checkedAt: '2026-11-29T08:10:00Z',
      serverInfo: {
        startedVersion: '1.3.0',
        diskVersion: '1.3.0',
        startedGitSha: 'aaa1111',
        bootToken: 'tok-sha-1',
        apiRevision: vmRev.api.EXPECTED_SERVER_API_REVISION,
        capabilities: ['update_status', 'update_check', 'update_apply'],
        versionDrifted: false,
      },
    }),
    settingsScreenOpen: true,
  });
  await vmShaMismatch.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vmShaMismatch.api.getState().backendVersionMismatch?.kind, 'stale_frontend');
  assert.equal(vmShaMismatch.getEl('board-drift-banner').hidden, false);
  assert.equal(vmShaMismatch.getEl('settings-update-dot').hidden, false);
  assert.equal(vmShaMismatch.getEl('update-status-badge').textContent, 'Reload required');
  assert.equal(vmShaMismatch.getEl('update-status-badge').className, 'update-badge warn');
  assert.equal(vmShaMismatch.getEl('update-reload-banner').hidden, false);
  assert.match(vmShaMismatch.getEl('val-update-current').innerHTML, /aaa1111 -> ccc3333/);

  // 3-locale I18N validation for stale_frontend (zero U+00B7, zero invalid pseudo-protocol links)
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    vmRestart.api.setLocale(loc);
    vmRestart.api.renderBoardDriftNotice();
    vmRestart.api.renderUpdateCard();
    const texts = [
      vmRestart.getEl('board-drift-title').textContent,
      vmRestart.getEl('board-drift-desc').textContent,
      vmRestart.getEl('update-reload-banner').textContent,
      vmRestart.api.I18N[loc].updateToastReloadRequired,
    ];
    for (const s of texts) {
      assert.ok(s.length > 0, `Empty stale_frontend copy in ${loc}`);
      assert.equal(s.includes('\u00b7'), false, `U+00B7 forbidden in ${loc}: ${s}`);
      assert.equal(/(?:command|vscode|antigravity):\/\//i.test(s), false, `Invalid pseudo-link in ${loc}: ${s}`);
    }
  }

  // CSS & scrollIntoView assertions for Settings Update Card bottom clipping fix
  const themeCss = readFileSync(new URL('../sidecars/threads/theme.css', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8');
  assert.match(themeCss, /\.update-detail-box\s*\{[^}]*padding:\s*10px 11px;[^}]*overflow:\s*visible;/);
  assert.match(themeCss, /\.update-detail-box\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0;[^}]*min-width:\s*0;/);
  assert.match(themeCss, /\.update-checked-meta\s*\{[^}]*line-height:\s*1\.5;[^}]*padding-bottom:\s*1px;/);
  assert.match(themeCss, /\.settings-body::after\s*\{[^}]*height:\s*12px;[^}]*flex-shrink:\s*0;/);
  assert.doesNotMatch(themeCss, /\.codex-card\s*\{[^}]*margin-bottom:\s*14px;/);
  assert.match(appJs, /elUpdateCard\?\.scrollIntoView\?\.\(\{\s*block:\s*'end',\s*behavior:\s*'smooth'\s*\}\)/);
  assert.equal(themeCss.includes('\u00b7'), false, 'theme.css must not contain U+00B7');
  assert.equal(appJs.includes('\u00b7'), false, 'app.js must not contain U+00B7');
});

test('Issue #41: applyPluginUpdate writes pending-reload.json immediately after git merge (before checkPluginUpdate), survives Sidecar hot-restart with stale MCP, and auto-clears after MCP restart', async (t) => {
  const sandboxRoot = makeTestTempDir('pt-issue41-e2e-');
  const geminiDir = join(sandboxRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  t.after(() => {
    resetUpdateCache();
    removeTestTempDir(sandboxRoot);
  });

  // 1. Create bare remote + pluginSandbox at v2.0.1, then push v2.1.0 to origin/main
  const { upstreamWork, pluginSandbox } = createSameCommitChannelSandbox(sandboxRoot, '2.0.1');
  writeManifest(upstreamWork, '2.1.0');
  writeFileSync(join(upstreamWork, 'mcp', 'server.mjs'), '// updated mcp server v2.1.0\n', 'utf8');
  writeFileSync(join(upstreamWork, 'sidecars', 'threads', 'main.mjs'), '// updated sidecar v2.1.0\n', 'utf8');
  git(['add', '.'], upstreamWork);
  git(['commit', '-m', 'chore(release): v2.1.0'], upstreamWork);
  git(['tag', 'v2.1.0'], upstreamWork);
  git(['tag', '-f', 'stable'], upstreamWork);
  git(['push', 'origin', 'main', '--tags', '--force'], upstreamWork);

  // 2. Start real old MCP process on v2.0.1 (simulating persistent stdio MCP left running across Sidecar hot-restart)
  const spawnMcp = (envExtra = {}) => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'mcp', 'server.mjs')], {
      cwd: REPO_ROOT,
      env: buildTestChildEnv(
        {
          ANTIGRAVITY_GEMINI_DIR: geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: appDataDir,
          PROJECT_THREADS_PLUGIN_ROOT: pluginSandbox,
          ...envExtra,
        },
        { tempRoot: sandboxRoot },
      ),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return child;
  };

  const oldMcp = spawnMcp();
  t.after(() => {
    try {
      if (oldMcp.exitCode === null) oldMcp.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  let oldMcpInitOut = '';
  oldMcp.stdout.setEncoding('utf8');
  await new Promise((resolveInit, rejectInit) => {
    const timer = setTimeout(() => rejectInit(new Error('old MCP init timeout')), 8000);
    oldMcp.stdout.on('data', (chunk) => {
      oldMcpInitOut += chunk;
      if (oldMcpInitOut.includes('\n')) {
        clearTimeout(timer);
        resolveInit();
      }
    });
    oldMcp.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`,
    );
  });
  const oldMcpSnapPath = getMcpRuntimeSnapshotPath({ stateDir, pid: oldMcp.pid });
  assert.equal(existsSync(oldMcpSnapPath), true, 'Old MCP snapshot must exist before update');

  // 3. Run applyPluginUpdate() and verify pending-reload.json is written synchronously right after git merge (before checkPluginUpdate)
  const applyRes = await applyPluginUpdate({
    channel: 'stable',
    pluginDir: pluginSandbox,
    stateDir,
  });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.updated, true);
  assert.equal(applyRes.currentVersion, '2.1.0');
  const pendingAfterApply = readPendingReload({
    pluginRoot: pluginSandbox,
    stateDir,
  });
  assert.ok(
    pendingAfterApply,
    'pending-reload.json MUST be persisted immediately after git merge',
  );
  assert.equal(pendingAfterApply.fromVersion, '2.0.1');
  assert.equal(pendingAfterApply.toVersion, '2.1.0');
  assert.deepEqual(pendingAfterApply.staleMcpPids, [oldMcp.pid]);
  if (applyRes.status?.checkedAt) {
    assert.ok(
      Date.parse(pendingAfterApply.appliedAt) <= Date.parse(applyRes.status.checkedAt),
      'pending-reload.json timestamp must not lag behind checkPluginUpdate completion',
    );
  }
  const updaterSrc = readFileSync(new URL('../lib/updater.mjs', import.meta.url), 'utf8');
  const applyStart = updaterSrc.indexOf('export async function applyPluginUpdate');
  const writeIdx = updaterSrc.indexOf('writePendingReload(', applyStart);
  const checkIdx = updaterSrc.indexOf('await checkPluginUpdate(', applyStart);
  assert.ok(writeIdx !== -1 && checkIdx !== -1 && writeIdx < checkIdx, 'writePendingReload must execute before checkPluginUpdate');

  // 4. Simulate Sidecar hot-restart onto v2.1.0 (fresh main.mjs process, empty appliedPluginUpdate memory)
  const bridgeEnv = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    PROJECT_THREADS_PLUGIN_ROOT: pluginSandbox,
    PROJECT_THREADS_DRIFT_THROTTLE_MS: '0',
  };
  const lsAddress = await startStubLsServer(t);

  const startBridgeOnExistingState = async (tag) => {
    const driverDir = join(sandboxRoot, `driver-${tag}`);
    mkdirSync(driverDir, { recursive: true });
    const sdkShimPath = join(driverDir, 'sidecar-sdk-stub.mjs');
    writeFileSync(
      sdkShimPath,
      `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; this.pages = []; globalThis.__PT_ROUTES = this.routes; globalThis.__PT_PAGES = this.pages; }
  page(path, handler) { this.pages.push({ path, handler }); }
  api(path, handler, method) { this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
  run() {}
  start() {}
}`,
      'utf8',
    );
    const loaderPath = join(driverDir, 'loader.mjs');
    writeFileSync(
      loaderPath,
      `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
  return nextResolve(specifier, context);
}`,
      'utf8',
    );
    const driverPath = join(driverDir, 'driver.mjs');
    writeFileSync(
      driverPath,
      `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const pages = globalThis.__PT_PAGES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const route = routes.find((r) => r.path === u.pathname && r.method === method);
  if (!route) {
    const page = method === 'GET' ? pages.find((p) => p.path === u.pathname) : null;
    if (page) {
      const out = await page.handler({});
      res.statusCode = 200;
      res.setHeader('Content-Type', out?.init?.contentType || 'text/html; charset=utf-8');
      res.end(String(out?.body || ''));
      return;
    }
    res.statusCode = 404;
    res.end('Not found');
    return;
  }
  const data = Object.fromEntries(u.searchParams.entries());
  const out = await route.handler(data);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(out));
});
server.listen(0, '127.0.0.1', () => process.stdout.write('READY ' + server.address().port + '\\n'));
process.stdin.resume();
process.stdin.on('end', () => server.close(() => process.exit(0)));`,
      'utf8',
    );
    const proc = spawn(process.execPath, [driverPath], {
      cwd: driverDir,
      env: buildTestChildEnv(
        { ...bridgeEnv, ANTIGRAVITY_LS_ADDRESS: lsAddress, ANTIGRAVITY_CSRF_TOKEN: 'tok' },
        { tempRoot: sandboxRoot },
      ),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const port = await new Promise((resolvePort, rejectPort) => {
      let buf = '';
      const timer = setTimeout(() => rejectPort(new Error('bridge start timeout')), 10_000);
      proc.stdout.on('data', (d) => {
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
        proc.stdin.end();
      } catch {
        // Ignore cleanup errors
      }
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    return {
      baseUrl,
      fetchBridge: (url, opts) => fetch(`${baseUrl}${url}`, opts),
      getJson: async (p) => (await fetch(`${baseUrl}${p}`)).json(),
      getText: async (p) => (await fetch(`${baseUrl}${p}`)).text(),
    };
  };

  const hotBridge = await startBridgeOnExistingState('hot-restarted');
  const htmlText = await hotBridge.getText('/');
  const metaMatch = htmlText.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(metaMatch);
  const hotBootMeta = JSON.parse(
    metaMatch[1]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&'),
  );
  assert.equal(hotBootMeta.startedVersion, '2.1.0');

  // New Webview + hot-restarted Sidecar STILL detects stale v2.0.1 MCP!
  const hotStatus = await hotBridge.getJson('/api/update_status?bg=0');
  assert.equal(hotStatus.serverInfo.versionDrifted, true);
  assert.equal(hotStatus.serverInfo.driftSource, 'mcp');
  assert.equal(hotStatus.serverInfo.startedVersion, '2.0.1');
  assert.equal(hotStatus.serverInfo.sidecarStartedVersion, '2.1.0');
  assert.equal(hotStatus.serverInfo.diskVersion, '2.1.0');
  assert.equal(hotStatus.serverInfo.appliedUpdate, null);
  assert.equal(hotStatus.serverInfo.mcpDrift?.drifted, true);
  assert.deepEqual(hotStatus.serverInfo.mcpDrift?.stalePids, [oldMcp.pid]);

  const hotVm = createFrontendUpdateVm({
    fetchImpl: hotBridge.fetchBridge,
    locale: 'zh-CN',
    bootMeta: hotBootMeta,
    settingsScreenOpen: true,
  });
  await hotVm.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(hotVm.api.getState().backendVersionMismatch?.kind, 'version_drifted', 'Must NOT misclassify MCP drift as stale_frontend');
  assert.equal(hotVm.api.getState().backendVersionMismatch?.driftSource, 'mcp');
  assert.equal(hotVm.getEl('update-status-badge').textContent, '需重载插件');
  assert.equal(hotVm.getEl('update-reload-banner').hidden, false);
  assert.match(hotVm.getEl('update-reload-banner').textContent, /MCP 协调器.*v2\.0\.1 -> v2\.1\.0/);
  assert.match(hotVm.getEl('val-update-current').innerHTML, /update-pill warn.*v2\.0\.1 -&gt; v2\.1\.0|update-pill warn.*v2\.0\.1 -> v2\.1\.0/);
  assert.equal(hotVm.getEl('settings-update-dot').hidden, false);

  // 5. Terminate old v2.0.1 MCP and launch new v2.1.0 MCP -> pending-reload.json auto-clears & status returns Up to date!
  const oldMcpDone = new Promise((resolveExit) => oldMcp.once('exit', resolveExit));
  oldMcp.stdin.end();
  await oldMcpDone;

  const newMcp = spawnMcp();
  t.after(() => {
    try {
      if (newMcp.exitCode === null) newMcp.kill();
    } catch {
      // Ignore cleanup errors
    }
  });
  let newMcpOut = '';
  newMcp.stdout.setEncoding('utf8');
  await new Promise((resolveInit, rejectInit) => {
    const timer = setTimeout(() => rejectInit(new Error('new MCP init timeout')), 8000);
    newMcp.stdout.on('data', (chunk) => {
      newMcpOut += chunk;
      if (newMcpOut.includes('\n')) {
        clearTimeout(timer);
        resolveInit();
      }
    });
    newMcp.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`,
    );
  });

  const cleanStatus = await hotBridge.getJson('/api/update_status?bg=0');
  assert.equal(cleanStatus.serverInfo.versionDrifted, false);
  assert.equal(cleanStatus.serverInfo.driftSource, 'none');
  assert.equal(cleanStatus.serverInfo.mcpDrift?.drifted, false);
  assert.deepEqual(cleanStatus.serverInfo.mcpDrift?.activePids, [newMcp.pid]);
  assert.equal(existsSync(getPendingReloadPath({ stateDir })), false, 'pending-reload.json must auto-clear once all processes align');

  await hotVm.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(hotVm.api.getState().backendVersionMismatch, null);
  assert.equal(hotVm.getEl('update-reload-banner').hidden, true);
  assert.equal(hotVm.getEl('settings-update-dot').hidden, true);

  const newMcpDone = new Promise((resolveExit) => newMcp.once('exit', resolveExit));
  newMcp.stdin.end();
  await newMcpDone;
});

test('Issue #41: batch_archive_worktrees modal mismatch invokes markStaleBackendMismatch() and preserves mismatch state + lights dot/banner', async () => {
  const { api, getEl } = createFrontendUpdateVm({
    fetchImpl: async () => ({}),
    locale: 'zh-CN',
    settingsScreenOpen: false,
  });

  // Seed prior drift details so we prove markStaleBackendMismatch() preserves them instead of wiping to ''
  api.inspectServerInfo({
    threads: [],
    serverInfo: {
      startedVersion: '2.0.1',
      sidecarStartedVersion: '2.0.1',
      diskVersion: '2.1.0',
      apiRevision: api.EXPECTED_SERVER_API_REVISION,
      capabilities: ['update_status', 'update_check', 'update_apply'],
      versionDrifted: true,
      driftSource: 'sidecar',
      changedFiles: ['sidecars/threads/main.mjs'],
    },
  });

  // Override submitBatchArchiveWorktrees inside the VM via modal test using same-scope helper
  const appJs = readFileSync(new URL('../sidecars/threads/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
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

  const els = new Map();
  const getEl2 = (id) => {
    if (!els.has(id)) els.set(id, makeMockElement(id));
    return els.get(id);
  };
  const toastCalls = [];
  const ctx2 = {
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
    doFetch: async () => ({}),
    document: { getElementById: getEl2, activeElement: null },
    ICONS: { branch: '<svg/>' },
    flashToast: (msg, tone) => toastCalls.push({ msg, tone }),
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
    isSettingsDraftDirty: () => false,
    validateRebindTargetId: () => ({ ok: true, targetId: '' }),
    syncRebindModalPreview: () => {},
    setMemoryDirty: () => {},
    renderMemoryUi: () => {},
    showCleanupResultToast: () => {},
    syncModalConfirmButton: () => {},
    submitBatchArchiveWorktrees: async () => {
      const err = new Error('Sidecar route missing');
      err.isBackendMismatch = true;
      err.code = 'sidecar_route_not_found';
      throw err;
    },
  };

  vm.runInNewContext(
    `
    ${appJs.slice(constStart, constEnd)}
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'zh-CN';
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
    function closePtModal() { activeModalCtx = null; elModalBackdrop.hidden = true; }
    ${appJs.slice(apiStart, apiEnd)}
    ${appJs.slice(modalConfirmStart, modalConfirmEnd)}
    ${appJs.slice(updStart, updEnd)}
    this.testApi = {
      EXPECTED_SERVER_API_REVISION,
      inspectServerInfo,
      setActiveModalCtx(v) { activeModalCtx = v; },
      async triggerConfirm() { return elModalConfirm.trigger('click'); },
      getMismatch() { return backendVersionMismatch; },
    };
    `,
    ctx2,
  );

  ctx2.testApi.inspectServerInfo({
    threads: [],
    serverInfo: {
      startedVersion: '2.0.1',
      sidecarStartedVersion: '2.0.1',
      diskVersion: '2.1.0',
      apiRevision: ctx2.testApi.EXPECTED_SERVER_API_REVISION,
      capabilities: ['update_status', 'update_check', 'update_apply'],
      versionDrifted: true,
      driftSource: 'sidecar',
      changedFiles: ['sidecars/threads/main.mjs'],
    },
  });
  ctx2.testApi.setActiveModalCtx({ mode: 'batch_archive_worktrees', busy: false });
  await ctx2.testApi.triggerConfirm();

  const mm = ctx2.testApi.getMismatch();
  assert.equal(mm?.kind, 'stale_backend');
  assert.equal(mm?.reason, 'sidecar_route_not_found');
  assert.equal(mm?.startedVersion, '2.0.1', 'markStaleBackendMismatch must preserve startedVersion');
  assert.equal(mm?.diskVersion, '2.1.0', 'markStaleBackendMismatch must preserve diskVersion');
  assert.deepEqual(mm?.changedFiles, ['sidecars/threads/main.mjs']);
  assert.equal(getEl2('settings-update-dot').hidden, false);
  assert.equal(getEl2('board-drift-banner').hidden, false);
  assert.equal(toastCalls[0]?.tone, 'err');
  assert.ok(api.getState().backendVersionMismatch);
  assert.equal(getEl('settings-update-dot').hidden, false);
});
