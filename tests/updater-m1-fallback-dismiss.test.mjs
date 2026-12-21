import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  applyPluginUpdate,
  checkDevReleaseViaAtom,
  checkPluginUpdate,
  checkStableReleaseViaWeb,
  fetchChecksumText,
  getPluginUpdateStatus,
  isAllowedGithubAssetUrl,
  isAllowedGithubRepoPathUrl,
  parseSemver,
  probeAssetAvailable,
  readResponseTextLimited,
  resetUpdateCache,
  setPluginUpdateDismissed,
  stripCdata,
} from '../lib/updater.mjs';
import {
  DEFAULT_DRIFT_WATCH_FILES,
  writeMcpInflightState,
  removeMcpInflightState,
} from '../lib/version-drift.mjs';
import { REMOTE_BLOCKED_ROUTES } from '../lib/remote/gateway.mjs';
import {
  DefaultSidecarResponse,
  SERVER_API_REVISION,
  SERVER_CAPABILITIES,
  registerThreadsRoutes,
} from '../sidecars/threads/main.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

function isolateHostAppEnv(t, workDir) {
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevApp = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const geminiDir = join(workDir, 'iso-gemini');
  const appDir = join(workDir, 'iso-appdata');
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(join(appDir, 'apt'), { recursive: true });
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDir;
  resetLsEndpointCache();
  t.after(() => {
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevApp === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevApp;
    resetLsEndpointCache();
  });
  return join(appDir, 'apt');
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function createReleasePluginDir(rootDir, { version = '3.1.0', repoSlug = 'agy-plugins/APT' } = {}) {
  mkdirSync(rootDir, { recursive: true });
  writeFileSync(
    join(rootDir, 'plugin.json'),
    JSON.stringify({
      name: 'apt',
      version,
      repository: `https://github.com/${repoSlug}.git`,
    }, null, 2) + '\n',
    'utf8',
  );
  return rootDir;
}

function setupGitUpdaterSandbox(baseDir, { localVersion = '3.1.0', remoteVersion = '3.2.0', branch = 'main' } = {}) {
  const bareDir = join(baseDir, 'upstream.git');
  const seedDir = join(baseDir, 'seed');
  const pluginDir = join(baseDir, 'plugin');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  git(['init', '--bare'], bareDir);
  git(['init', '-b', branch], seedDir);
  git(['config', 'user.email', 'test@example.com'], seedDir);
  git(['config', 'user.name', 'Test User'], seedDir);
  writeFileSync(
    join(seedDir, 'plugin.json'),
    JSON.stringify({
      name: 'apt',
      version: localVersion,
      repository: 'https://github.com/agy-plugins/APT.git',
    }, null, 2) + '\n',
    'utf8',
  );
  git(['add', 'plugin.json'], seedDir);
  git(['commit', '-m', `release v${localVersion}`], seedDir);
  git(['remote', 'add', 'origin', bareDir], seedDir);
  git(['push', '-u', 'origin', branch], seedDir);
  git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], bareDir);
  const sha1 = git(['rev-parse', 'HEAD'], seedDir);

  git(['clone', bareDir, pluginDir], baseDir);
  git(['config', 'user.email', 'test@example.com'], pluginDir);
  git(['config', 'user.name', 'Test User'], pluginDir);
  git(['remote', 'set-url', 'origin', bareDir], pluginDir);

  // Advance remote to newer commit
  writeFileSync(
    join(seedDir, 'plugin.json'),
    JSON.stringify({
      name: 'apt',
      version: remoteVersion,
      repository: 'https://github.com/agy-plugins/APT.git',
    }, null, 2) + '\n',
    'utf8',
  );
  writeFileSync(join(seedDir, 'CHANGELOG.md'), `## ${remoteVersion}\n`, 'utf8');
  git(['add', 'plugin.json', 'CHANGELOG.md'], seedDir);
  git(['commit', '-m', `feat: bump v${remoteVersion}`], seedDir);
  git(['push', 'origin', branch], seedDir);
  const sha2 = git(['rev-parse', 'HEAD'], seedDir);

  return { bareDir, seedDir, pluginDir, sha1, sha2 };
}

function makeMockResponse({ status = 200, headers = {}, body = '', json = undefined } = {}) {
  const h = new Headers();
  for (const [k, v] of Object.entries(headers || {})) {
    h.set(k, String(v));
  }
  const textBody = json !== undefined ? JSON.stringify(json) : String(body || '');
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: h,
    async text() {
      return textBody;
    },
    async json() {
      if (json !== undefined) return json;
      return JSON.parse(textBody);
    },
    body: {
      async cancel() {},
    },
  };
}

function createFakeTimers() {
  let nextId = 1;
  let nowMs = 1_700_000_000_000;
  const timers = new Map();

  const setTimeoutFn = (fn, delayMs = 0) => {
    const id = nextId++;
    timers.set(id, {
      id,
      fn,
      delayMs: Number(delayMs) || 0,
      runAt: nowMs + Math.max(0, Number(delayMs) || 0),
      intervalMs: 0,
    });
    return id;
  };
  const clearTimeoutFn = (id) => {
    timers.delete(id);
  };
  const setIntervalFn = (fn, intervalMs = 1000) => {
    const id = nextId++;
    const step = Math.max(1, Number(intervalMs) || 1000);
    timers.set(id, {
      id,
      fn,
      delayMs: step,
      runAt: nowMs + step,
      intervalMs: step,
    });
    return id;
  };
  const clearIntervalFn = (id) => {
    timers.delete(id);
  };
  const advanceBy = async (deltaMs) => {
    const target = nowMs + Math.max(0, Number(deltaMs) || 0);
    while (true) {
      const due = [...timers.values()]
        .filter((item) => item.runAt <= target)
        .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
      if (!due) break;
      nowMs = due.runAt;
      if (due.intervalMs > 0) {
        due.runAt = nowMs + due.intervalMs;
      } else {
        timers.delete(due.id);
      }
      due.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    nowMs = target;
  };
  return {
    nowFn: () => nowMs,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    advanceBy,
    countTimeouts: () => [...timers.values()].filter((t) => t.intervalMs === 0).length,
    countIntervals: () => [...timers.values()].filter((t) => t.intervalMs > 0).length,
    hasDelayTimeout: (ms) => [...timers.values()].some((t) => t.intervalMs === 0 && t.delayMs === ms),
    cleanup: () => timers.clear(),
  };
}

function makeMockEl(id = '') {
  const listeners = new Map();
  const classes = new Set();
  let _className = '';
  return {
    id,
    hidden: false,
    disabled: false,
    href: '',
    title: '',
    textContent: '',
    innerHTML: '',
    dataset: {},
    attributes: new Map(),
    classList: {
      add: (...toks) => toks.forEach((t) => classes.add(t)),
      remove: (...toks) => toks.forEach((t) => classes.delete(t)),
      toggle: (tok, force) => {
        const next = force !== undefined ? Boolean(force) : !classes.has(tok);
        if (next) classes.add(tok);
        else classes.delete(tok);
        return next;
      },
      contains: (tok) => classes.has(tok),
    },
    get className() {
      return _className || [...classes].join(' ');
    },
    set className(val) {
      _className = String(val || '');
      classes.clear();
      for (const part of _className.split(/\s+/).filter(Boolean)) classes.add(part);
    },
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    },
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    },
    removeAttribute(k) {
      this.attributes.delete(k);
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent(evObj) {
      for (const fn of listeners.get(evObj?.type) || []) fn(evObj);
    },
  };
}

function createM1FrontendVm({
  locale = 'en',
  panelHidden = false,
  blurred = false,
  fetchResponder = async () => ({ data: {} }),
  postResponder = async () => ({ ok: true, action: 'update_dismiss' }),
  capabilities = ['update_status', 'update_check', 'update_apply', 'update_dismiss_and_fallback'],
} = {}) {
  const appSrc = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const i18nStart = appSrc.indexOf('const I18N = {');
  const i18nEnd = appSrc.indexOf('\n  let curLocale =', i18nStart);
  assert.ok(i18nStart !== -1 && i18nEnd > i18nStart);
  const i18nSlice = appSrc.slice(i18nStart, i18nEnd);

  const checkerStart = appSrc.indexOf('// ---------- Plugin Version & Update Checker ----------');
  const checkerEnd = appSrc.indexOf('\n  function renderPluginUpdateModalContent(', checkerStart);
  assert.ok(checkerStart !== -1 && checkerEnd > checkerStart);
  const checkerSlice = appSrc.slice(checkerStart, checkerEnd);

  const timers = createFakeTimers();
  const els = new Map();
  for (const id of [
    'settings-update-card',
    'btn-settings',
    'settings-update-dot',
    'update-status-msg',
    'update-status-badge',
    'update-channel-seg',
    'btn-channel-stable',
    'btn-channel-dev',
    'desc-update-channel',
    'lbl-update-hdr',
    'lbl-update-channel',
    'update-install-pill',
    'lbl-update-current',
    'val-update-current',
    'lbl-update-target',
    'val-update-target',
    'update-release-notes',
    'update-release-notes-body',
    'update-release-notes-label',
    'update-release-notes-tag',
    'update-release-notes-pre',
    'update-release-notes-link',
    'update-summary-text',
    'update-commits-list',
    'update-checked-meta',
    'update-dirty-warn',
    'update-nongit-hint',
    'update-reload-banner',
    'update-hot-reload-row',
    'btn-update-hot-reload',
    'btn-update-refresh-panel',
    'update-err',
    'btn-update-check',
    'btn-update-apply',
    'btn-update-release',
    'btn-update-dismiss',
    'modal-remove-row',
    'modal-branch-row',
    'modal-force-row',
    'modal-err',
    'modal-confirm',
    'modal-cancel',
    'modal-close',
    'modal-backdrop',
  ]) {
    els.set(id, makeMockEl(id));
  }

  let curLocaleState = locale;
  let hiddenFlag = panelHidden;
  let blurredFlag = blurred;
  const fetchCalls = [];
  const postCalls = [];
  let tabSyncCalls = 0;

  const sandbox = {
    URL,
    URLSearchParams,
    Date: Object.assign(function FakeDate(...args) {
      return args.length ? new Date(...args) : new Date(timers.nowFn());
    }, {
      now: timers.nowFn,
      parse: Date.parse,
      UTC: Date.UTC,
    }),
    setTimeout: timers.setTimeoutFn,
    clearTimeout: timers.clearTimeoutFn,
    setInterval: timers.setIntervalFn,
    clearInterval: timers.clearIntervalFn,
    console,
    pluginUpdateState: null,
    pluginUpdateChecking: false,
    pluginUpdateApplying: false,
    pluginUpdateAppliedVersion: '',
    pluginUpdatePollTimer: null,
    pluginUpdateStatusInFlight: null,
    activeModalCtx: null,
    backendVersionMismatch: null,
    serverCapabilities: new Set(capabilities),
    updateCardError: '',
    updateStatusTimer: null,
    updateStatusNotice: { text: '', tone: 'ok' },
    settingsScreenOpen: false,
    lastServerInfoSnapshot: { startedVersion: '3.1.0', diskVersion: '3.1.0', apiRevision: SERVER_API_REVISION },
    clientBootAnchor: { startedVersion: '3.1.0' },
    API_READ_TIMEOUT_MS: 10_000,
    API_WRITE_TIMEOUT_MS: 12_000,
    API_UPDATE_TIMEOUT_MS: 30_000,
    document: {
      getElementById: (id) => els.get(id) || null,
    },
    elUpdateCard: els.get('settings-update-card'),
    elBtnSettings: els.get('btn-settings'),
    elSettingsUpdateDot: els.get('settings-update-dot'),
    elUpdateStatusMsg: els.get('update-status-msg'),
    elUpdateBadge: els.get('update-status-badge'),
    elUpdateChanSeg: els.get('update-channel-seg'),
    elBtnChannelStable: els.get('btn-channel-stable'),
    elBtnChannelDev: els.get('btn-channel-dev'),
    elUpdateDirtyWarn: els.get('update-dirty-warn'),
    elUpdateNonGitHint: els.get('update-nongit-hint'),
    elUpdateReloadBanner: els.get('update-reload-banner'),
    elUpdateErr: els.get('update-err'),
    elBtnUpdateCheck: els.get('btn-update-check'),
    elBtnUpdateApply: els.get('btn-update-apply'),
    elBtnUpdateRelease: els.get('btn-update-release'),
    elModalRemoveRow: els.get('modal-remove-row'),
    elModalBranchRow: els.get('modal-branch-row'),
    elModalForceRow: els.get('modal-force-row'),
    elModalErr: els.get('modal-err'),
    elModalConfirm: els.get('modal-confirm'),
    elModalCancel: els.get('modal-cancel'),
    elModalClose: els.get('modal-close'),
    elModalBackdrop: els.get('modal-backdrop'),
    resetExtraModalBoxes: () => {},
    renderPluginUpdateModalContent: () => {},
    isPanelHidden: () => hiddenFlag,
    get isWindowBlurred() {
      return blurredFlag;
    },
    captureUiLanguageHintToken: () => 0,
    applyServerLocaleHint: () => {},
    applyLocale: (l) => { curLocaleState = l; },
    inspectServerInfo: () => {},
    markStaleBackendMismatch: (code) => {
      sandbox.backendVersionMismatch = { kind: 'stale_frontend', code };
    },
    syncSettingsTabIndicators: () => { tabSyncCalls += 1; },
    syncBoardDriftBanner: () => {},
    renderBoardDriftNotice: () => {},
    getHotReloadMcpUiState: () => ({ showHotReload: false, showRefreshPanel: false, busy: false }),
    selectLocalizedReleaseNotes: () => null,
    renderReleaseNotesSection: () => false,
    relTimeAgo: () => 'just now',
    esc: (s) => String(s ?? ''),
    fetchJsonWithTimeout: async (url, init) => {
      fetchCalls.push({ url, init });
      return fetchResponder(url, init);
    },
    postApi: async (postPath, getFallbackPath, payload, opts) => {
      postCalls.push({ postPath, getFallbackPath, payload, opts });
      return postResponder(postPath, payload, opts);
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(
    `${i18nSlice}\nfunction L() { return I18N[__getLocale()]; }\n`,
    Object.assign(sandbox, { __getLocale: () => curLocaleState }),
  );
  vm.runInContext(
    `${checkerSlice}\nthis.__m1Api = {
      pluginUpdateAutoState,
      supportsUpdateDismissAndFallback,
      formatPluginUpdateApplyError,
      loadPluginUpdateStatus,
      togglePluginUpdateDismiss,
      runManualUpdateCheck,
      openPluginUpdateModal,
      scheduleAutoPluginUpdateCheck,
      onHostFocusOrVisibleAutoUpdateCheck,
      renderUpdateCard,
      syncSettingsUpdateDot,
      setServerCapabilities: (next) => {
        serverCapabilities = next ? new Set(next) : new Set();
      },
      setState: (patch) => {
        if ('pluginUpdateState' in patch) pluginUpdateState = patch.pluginUpdateState;
        if ('pluginUpdateAppliedVersion' in patch) pluginUpdateAppliedVersion = patch.pluginUpdateAppliedVersion;
        if ('backendVersionMismatch' in patch) backendVersionMismatch = patch.backendVersionMismatch;
        if ('settingsScreenOpen' in patch) settingsScreenOpen = patch.settingsScreenOpen;
        if ('pluginUpdateChecking' in patch) pluginUpdateChecking = patch.pluginUpdateChecking;
        if ('pluginUpdateApplying' in patch) pluginUpdateApplying = patch.pluginUpdateApplying;
        if ('updateCardError' in patch) updateCardError = patch.updateCardError;
        if ('activeModalCtx' in patch) activeModalCtx = patch.activeModalCtx;
      },
      getState: () => ({
        pluginUpdateState,
        pluginUpdateAutoState: { ...pluginUpdateAutoState },
        pluginUpdateMutationSeq,
        updateStatusNotice: { ...updateStatusNotice },
        updateCardError,
        activeModalCtx,
        backendVersionMismatch,
      }),
    };`,
    sandbox,
  );

  return {
    api: sandbox.__m1Api,
    timers,
    els,
    fetchCalls,
    postCalls,
    setVisibility: ({ hidden, blurred: nextBlur }) => {
      if (hidden !== undefined) hiddenFlag = hidden;
      if (nextBlur !== undefined) blurredFlag = nextBlur;
    },
    setLocale: (loc) => {
      curLocaleState = loc;
    },
    getTabSyncCalls: () => tabSyncCalls,
  };
}

test('URL whitelists, bounded stream reader, probeAssetAvailable, fetchChecksumText, and stripCdata', async () => {
  assert.equal(
    isAllowedGithubRepoPathUrl('https://github.com/agy-plugins/APT/releases/tag/v3.2.0', 'agy-plugins/APT', '/releases/tag/'),
    true,
  );
  for (const evil of [
    'http://github.com/agy-plugins/APT/releases/tag/v3.2.0',
    'https://evil.com/agy-plugins/APT/releases/tag/v3.2.0',
    'https://github.com:8443/agy-plugins/APT/releases/tag/v3.2.0',
    'https://user:pw@github.com/agy-plugins/APT/releases/tag/v3.2.0',
    'https://github.com/other/repo/releases/tag/v3.2.0',
  ]) {
    assert.equal(isAllowedGithubRepoPathUrl(evil, 'agy-plugins/APT', '/releases/tag/'), false);
  }

  assert.equal(
    isAllowedGithubAssetUrl('https://objects.githubusercontent.com/github-production-release-asset/apt-v3.2.0.bundle.gz', 'agy-plugins/APT'),
    true,
  );
  assert.equal(
    isAllowedGithubAssetUrl('https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz', 'agy-plugins/APT'),
    true,
  );
  assert.equal(isAllowedGithubAssetUrl('https://evil.cdn.example/a.bundle.gz', 'agy-plugins/APT'), false);

  // readResponseTextLimited rejects oversized Content-Length or stream
  await assert.rejects(
    () =>
      readResponseTextLimited(
        makeMockResponse({ status: 200, headers: { 'content-length': '99999' }, body: 'tiny' }),
        100,
      ),
    (err) => err?.code === 'RESPONSE_TOO_LARGE',
  );
  await assert.rejects(
    () => readResponseTextLimited(makeMockResponse({ status: 200, body: 'x'.repeat(200) }), 100),
    (err) => err?.code === 'RESPONSE_TOO_LARGE',
  );

  // probeAssetAvailable: HEAD 405 -> GET Range bytes=0-0 fallback
  const seenMethods = [];
  const probed = await probeAssetAvailable(
    'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz',
    'agy-plugins/APT',
    async (_url, init) => {
      seenMethods.push(init.method);
      if (init.method === 'HEAD') return makeMockResponse({ status: 405 });
      assert.equal(init.headers?.Range, 'bytes=0-0');
      return makeMockResponse({ status: 206, body: 'x' });
    },
  );
  assert.equal(probed.ok, true);
  assert.equal(probed.available, true);
  assert.deepEqual(seenMethods, ['HEAD', 'GET']);

  // fetchChecksumText follows <= 3 whitelisted hops and blocks evil redirect target
  const validSha = 'a'.repeat(64);
  const checksumRes = await fetchChecksumText(
    'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz.sha256',
    'agy-plugins/APT',
    async (url) => {
      if (url.startsWith('https://github.com/')) {
        return makeMockResponse({
          status: 302,
          headers: {
            location: 'https://objects.githubusercontent.com/assets/apt-v3.2.0.bundle.gz.sha256',
          },
        });
      }
      return makeMockResponse({ status: 200, body: `${validSha}  apt-v3.2.0.bundle.gz\n` });
    },
    5000,
    'apt-v3.2.0.bundle.gz',
  );
  assert.equal(checksumRes.ok, true);
  assert.equal(checksumRes.sha256, validSha);

  const evilRedirect = await fetchChecksumText(
    'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz.sha256',
    'agy-plugins/APT',
    async () =>
      makeMockResponse({ status: 302, headers: { location: 'https://evil.example/evil.sha256' } }),
    5000,
    'apt-v3.2.0.bundle.gz',
  );
  assert.equal(evilRedirect.ok, false);
  assert.equal(evilRedirect.sha256, '');

  // stripCdata O(N) performance and CDATA-poisoning removal correctness
  assert.equal(stripCdata('Hello <![CDATA[<link href="evil"/>]]> World'), 'Hello  World');
  assert.equal(stripCdata('Prefix <![CDATA[unterminated'), 'Prefix ');
  const hugePoison = `${'<![CDATA[foo'.repeat(2000)}`;
  const t0 = Date.now();
  stripCdata(hugePoison);
  assert.ok(Date.now() - t0 < 50);
});

test('REST bundleAsset extraction & 403/429 fallback checkStableReleaseViaWeb / checkDevReleaseViaAtom preserve cache on dual limit', async (t) => {
  const workDir = makeTestTempDir('apt-m1-fallback-');
  t.after(() => removeTestTempDir(workDir));

  resetUpdateCache();
  const stateDir = isolateHostAppEnv(t, workDir);
  const pluginDir = createReleasePluginDir(join(workDir, 'plugin'), { version: '3.1.0' });
  const digestHex = 'b'.repeat(64);
  const shaUrl = 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz.sha256';
  const bundleUrl = 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz';

  // 1. Primary REST path extracts bundleAsset digest and sets bundleAvailable: true (non-Git M1 keeps canApplyUpdate: false)
  let now = 1_700_000_000_000;
  const restRes = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir,
    stateDir,
    nowFn: () => now,
    fetchFn: async () =>
      makeMockResponse({
        status: 200,
        json: [
          {
            tag_name: 'v3.2.0',
            name: 'APT v3.2.0',
            prerelease: false,
            draft: false,
            published_at: '2026-12-20T00:00:00Z',
            html_url: 'https://github.com/agy-plugins/APT/releases/tag/v3.2.0',
            body: '## Highlights\n- M1 feature\n\n## 中文说明\n- M1 特性\n',
            assets: [
              {
                name: 'apt-v3.2.0.bundle.gz',
                state: 'uploaded',
                size: 123456,
                digest: `sha256:${digestHex}`,
                browser_download_url: bundleUrl,
              },
              {
                name: 'apt-v3.2.0.bundle.gz.sha256',
                state: 'uploaded',
                size: 88,
                browser_download_url: shaUrl,
              },
            ],
          },
        ],
      }),
  });
  assert.equal(restRes.ok, true);
  assert.equal(restRes.hasUpdate, true);
  assert.equal(restRes.canApplyUpdate, false);
  assert.equal(restRes.bundleAvailable, true);
  assert.equal(restRes.bundleAsset?.sha256, digestHex);
  assert.equal(restRes.bundleAsset?.url, bundleUrl);
  assert.equal(restRes.releaseNotesSource, 'github_release');

  // 2. Stable REST 403 -> web 302 Location fallback preserves same-tag releaseBody and validates bundle assets
  now += 60_000;
  const stableFallback = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir,
    stateDir,
    nowFn: () => now,
    fetchFn: async (url, init) => {
      if (url.startsWith('https://api.github.com/')) {
        return makeMockResponse({ status: 403, body: '{"message":"API rate limit exceeded"}' });
      }
      if (url === 'https://github.com/agy-plugins/APT/releases/latest' && init?.method === 'HEAD') {
        assert.equal(init.redirect, 'manual');
        return makeMockResponse({
          status: 302,
          headers: { location: 'https://github.com/agy-plugins/APT/releases/tag/v3.2.0' },
        });
      }
      if (url === shaUrl) {
        return makeMockResponse({ status: 200, body: `${digestHex}  apt-v3.2.0.bundle.gz\n` });
      }
      if (url === bundleUrl) {
        return makeMockResponse({ status: 200 });
      }
      return makeMockResponse({ status: 404 });
    },
  });
  assert.equal(stableFallback.ok, true);
  assert.equal(stableFallback.checkSource, 'github_web_fallback');
  assert.equal(stableFallback.rateLimitedFallback, true);
  assert.equal(stableFallback.hasUpdate, true);
  assert.equal(stableFallback.bundleAvailable, true);
  assert.equal(stableFallback.bundleAsset?.sha256, digestHex);
  assert.match(stableFallback.releaseNotesByLang?.zh || '', /M1 特性/);

  // Reject prerelease tag in checkStableReleaseViaWeb
  const prereleaseStableWeb = await checkStableReleaseViaWeb({
    manifest: {
      version: '3.1.0',
      repoSlug: 'agy-plugins/APT',
      releasesPageUrl: 'https://github.com/agy-plugins/APT/releases',
    },
    fetchFn: async () =>
      makeMockResponse({
        status: 302,
        headers: { location: 'https://github.com/agy-plugins/APT/releases/tag/v3.2.0-rc.1' },
      }),
  });
  assert.equal(prereleaseStableWeb.hasUpdate, false);

  // R1 P1-4: Strict SemVer 2.0.0 leading-zero rejection & cli-v* non-plugin tag filtering (REST, Web 302, Atom)
  for (const invalidVer of ['01.2.3', '1.02.3', '1.2.03', 'v01.0.0', '1.2.3-rc.01', '1.2.3-01', '1.2.3-rc..1', 'cli-v3.5.0']) {
    assert.equal(parseSemver(invalidVer), null, `Must reject invalid SemVer: ${invalidVer}`);
  }
  assert.ok(parseSemver('3.3.0-rc.0'));
  assert.ok(parseSemver('3.3.0-01a'));

  const cliFilteredRest = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir,
    stateDir,
    nowFn: () => now + 5000,
    fetchFn: async () =>
      makeMockResponse({
        status: 200,
        json: [
          { tag_name: 'cli-v9.9.9', draft: false, prerelease: false, body: 'CLI', assets: [] },
          {
            tag_name: 'v3.2.0',
            draft: false,
            prerelease: false,
            body: 'Plugin',
            assets: [],
          },
        ],
      }),
  });
  assert.equal(cliFilteredRest.targetVersion, '3.2.0');

  for (const badWebLoc of [
    'https://github.com/agy-plugins/APT/releases/tag/cli-v9.9.9',
    'https://github.com/agy-plugins/APT/releases/tag/v03.2.0',
    'https://github.com/agy-plugins/APT/releases/tag/v3.2.0/extra',
  ]) {
    const badWebRes = await checkStableReleaseViaWeb({
      manifest: {
        version: '3.1.0',
        repoSlug: 'agy-plugins/APT',
        releasesPageUrl: 'https://github.com/agy-plugins/APT/releases',
      },
      fetchFn: async () =>
        makeMockResponse({
          status: 302,
          headers: { location: badWebLoc },
        }),
    });
    assert.equal(badWebRes.hasUpdate, false, `Must ignore web fallback location ${badWebLoc}`);
  }

  // R1 P1-2: Sub-stage timeoutMs forwarded & >=50% budget remains for fallback; body read respects stage timeout
  const recordedTimeouts = [];
  const subBudgetRes = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    httpTimeoutMs: 1200,
    pluginDir,
    stateDir,
    nowFn: () => now + 7000,
    fetchFn: async (url, init) => {
      recordedTimeouts.push({ url, timeoutMs: init?.timeoutMs });
      if (url.startsWith('https://api.github.com/')) {
        return makeMockResponse({ status: 403, body: '{}' });
      }
      if (url === 'https://github.com/agy-plugins/APT/releases/latest') {
        return makeMockResponse({
          status: 302,
          headers: { location: 'https://github.com/agy-plugins/APT/releases/tag/v3.2.0' },
        });
      }
      return makeMockResponse({ status: 404 });
    },
  });
  assert.equal(subBudgetRes.ok, true);
  assert.ok(recordedTimeouts.length >= 2);
  assert.ok(recordedTimeouts[0].timeoutMs > 0 && recordedTimeouts[0].timeoutMs <= 1200);
  assert.ok(recordedTimeouts[1].timeoutMs >= 200);

  // Atom slow-body timeout aborted cleanly by checkDevReleaseViaAtom timer (keeps timer across body read)
  const slowAtomRes = await checkDevReleaseViaAtom({
    manifest: {
      version: '3.1.0',
      repoSlug: 'agy-plugins/APT',
      releasesPageUrl: 'https://github.com/agy-plugins/APT/releases',
    },
    timeoutMs: 100,
    fetchFn: async (_url, init) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader() {
          return {
            read() {
              return new Promise((_resolve, reject) => {
                init.signal.addEventListener(
                  'abort',
                  () => {
                    const err = new Error('Aborted during stream read');
                    err.name = 'AbortError';
                    reject(err);
                  },
                  { once: true },
                );
              });
            },
            cancel: async () => {},
            releaseLock: () => {},
          };
        },
      },
    }),
  });
  assert.equal(slowAtomRes.ok, false);
  assert.equal(slowAtomRes.errorCode, 'github_timeout');

  // 3. Dev REST 429 -> releases.atom fallback chooses highest SemVer, ignores CDATA-poisoned fake link & cli-v*/leading-zero/extra-seg tags
  const atomSha = 'c'.repeat(64);
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/cli-v9.8.0</id>
    <updated>2026-12-21T02:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/agy-plugins/APT/releases/tag/cli-v9.8.0"/>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v3.3.0-rc.09</id>
    <updated>2026-12-21T01:30:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/agy-plugins/APT/releases/tag/v3.3.0-rc.09"/>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v3.3.0-rc.2</id>
    <updated>2026-12-21T01:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/agy-plugins/APT/releases/tag/v3.3.0-rc.2"/>
    <content><![CDATA[<link href="https://github.com/agy-plugins/APT/releases/tag/v9.9.9"/>poison]]></content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v3.2.0</id>
    <updated>2026-12-20T00:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/agy-plugins/APT/releases/tag/v3.2.0"/>
  </entry>
</feed>`;
  const devAtom = await checkPluginUpdate({
    channel: 'dev',
    force: true,
    pluginDir,
    stateDir,
    nowFn: () => now,
    fetchFn: async (url) => {
      if (url.startsWith('https://api.github.com/')) {
        return makeMockResponse({ status: 429, body: 'rate limit' });
      }
      if (url === 'https://github.com/agy-plugins/APT/releases.atom') {
        return makeMockResponse({ status: 200, body: atomXml });
      }
      if (url.endsWith('apt-v3.3.0-rc.2.bundle.gz.sha256')) {
        return makeMockResponse({ status: 200, body: `${atomSha}  apt-v3.3.0-rc.2.bundle.gz\n` });
      }
      if (url.endsWith('apt-v3.3.0-rc.2.bundle.gz')) {
        return makeMockResponse({ status: 200 });
      }
      return makeMockResponse({ status: 404 });
    },
  });
  assert.equal(devAtom.ok, true);
  assert.equal(devAtom.checkSource, 'github_atom_fallback');
  assert.equal(devAtom.rateLimitedFallback, true);
  assert.equal(devAtom.targetVersion, '3.3.0-rc.2');
  assert.equal(devAtom.hasUpdate, true);
  assert.equal(devAtom.bundleAvailable, true);
  assert.equal(devAtom.bundleAsset?.sha256, atomSha);

  // Also test > 512KB atom protection directly
  const hugeAtomRes = await checkDevReleaseViaAtom({
    manifest: {
      version: '3.1.0',
      repoSlug: 'agy-plugins/APT',
      releasesPageUrl: 'https://github.com/agy-plugins/APT/releases',
    },
    fetchFn: async () =>
      makeMockResponse({
        status: 200,
        headers: { 'content-length': String(600 * 1024) },
        body: '<feed></feed>',
      }),
  });
  assert.equal(hugeAtomRes.ok, false);
  assert.equal(hugeAtomRes.errorCode, 'github_response_too_large');

  // 4. Dual 403/429 rate-limit does NOT clobber valid update-cache.json and sets 1h backoff in update-check.json
  const cacheBefore = readFileSync(join(stateDir, 'update-cache.json'), 'utf8');
  now += 60_000;
  const dualLimited = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir,
    stateDir,
    nowFn: () => now,
    fetchFn: async () => makeMockResponse({ status: 403, body: 'rate limit' }),
  });
  assert.equal(dualLimited.ok, false);
  assert.equal(dualLimited.errorCode, 'rate_limited');
  assert.equal(dualLimited.rateLimited, true);
  assert.equal(readFileSync(join(stateDir, 'update-cache.json'), 'utf8'), cacheBefore);

  const checkFileRaw = JSON.parse(readFileSync(join(stateDir, 'update-check.json'), 'utf8'));
  const stableSlotKey = Object.keys(checkFileRaw.entries).find((k) => k.endsWith('::stable'));
  assert.ok(stableSlotKey);
  assert.equal(checkFileRaw.entries[stableSlotKey].rateLimitBackoffUntilMs, now + 60 * 60 * 1000);
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(stateDir, 'update-check.json')).mode & 0o777, 0o600);
  }
});

test('autoPolicy 3-tier TTL (12h/1h/15m vs 10m manual), setPluginUpdateDismissed, and 3 self-healing clear rules', async (t) => {
  const workDir = makeTestTempDir('apt-m1-dismiss-ttl-');
  t.after(() => removeTestTempDir(workDir));
  resetUpdateCache();

  const stateDir = isolateHostAppEnv(t, workDir);
  const pluginDir = createReleasePluginDir(join(workDir, 'plugin'), { version: '3.1.0' });
  let now = 1_700_000_000_000;
  let fetchCount = 0;

  // 1. Non-Git missing bundle -> cacheKind = missing_bundle -> autoPolicy refreshes at 16m, hits cache at 14m
  await checkPluginUpdate({
    channel: 'stable',
    force: true,
    autoPolicy: true,
    pluginDir,
    stateDir,
    nowFn: () => now,
    fetchFn: async () => {
      fetchCount += 1;
      return makeMockResponse({
        status: 200,
        json: [
          {
            tag_name: 'v3.2.0',
            prerelease: false,
            draft: false,
            assets: [],
          },
        ],
      });
    },
  });
  assert.equal(fetchCount, 1);

  const hit14m = await getPluginUpdateStatus({
    channel: 'stable',
    backgroundRefresh: false,
    autoPolicy: true,
    pluginDir,
    stateDir,
    nowFn: () => now + 14 * 60 * 1000,
  });
  assert.equal(hit14m.cacheFresh, true);

  const stale16mAuto = await getPluginUpdateStatus({
    channel: 'stable',
    backgroundRefresh: false,
    autoPolicy: true,
    pluginDir,
    stateDir,
    nowFn: () => now + 16 * 60 * 1000,
  });
  assert.equal(stale16mAuto.cacheFresh, false);

  // 2. Normal cache with bundle -> autoPolicy normal = 12h vs manual = 10m
  const sha = 'd'.repeat(64);
  await checkPluginUpdate({
    channel: 'stable',
    force: true,
    autoPolicy: true,
    pluginDir,
    stateDir,
    nowFn: () => now,
    fetchFn: async () =>
      makeMockResponse({
        status: 200,
        json: [
          {
            tag_name: 'v3.2.0',
            prerelease: false,
            draft: false,
            assets: [
              {
                name: 'apt-v3.2.0.bundle.gz',
                state: 'uploaded',
                size: 500,
                digest: `sha256:${sha}`,
                browser_download_url: 'https://github.com/agy-plugins/APT/releases/download/v3.2.0/apt-v3.2.0.bundle.gz',
              },
            ],
          },
        ],
      }),
  });

  const at2hAuto = await getPluginUpdateStatus({
    channel: 'stable',
    backgroundRefresh: false,
    autoPolicy: true,
    pluginDir,
    stateDir,
    nowFn: () => now + 2 * 60 * 60 * 1000,
  });
  assert.equal(at2hAuto.cacheFresh, true);

  const at2hManual = await getPluginUpdateStatus({
    channel: 'stable',
    backgroundRefresh: false,
    autoPolicy: false,
    pluginDir,
    stateDir,
    nowFn: () => now + 2 * 60 * 60 * 1000,
  });
  assert.equal(at2hManual.cacheFresh, false);

  // 3. setPluginUpdateDismissed validation + persist + self-healing conditions 1 & 2
  const badVer = await setPluginUpdateDismissed({
    dismissed: true,
    version: 'not-semver',
    channel: 'stable',
    pluginDir,
    stateDir,
  });
  assert.equal(badVer.ok, false);
  assert.equal(badVer.statusCode, 400);

  const sameOrOlder = await setPluginUpdateDismissed({
    dismissed: true,
    version: '3.1.0',
    channel: 'stable',
    pluginDir,
    stateDir,
  });
  assert.equal(sameOrOlder.ok, false);
  assert.equal(sameOrOlder.errorCode, 'no_dismissable_update');

  const dismissedOk = await setPluginUpdateDismissed({
    dismissed: true,
    version: '3.2.0',
    channel: 'stable',
    pluginDir,
    stateDir,
    nowFn: () => now,
  });
  assert.equal(dismissedOk.ok, true);
  assert.equal(dismissedOk.isDismissed, true);
  assert.equal(dismissedOk.dismissedVersion, '3.2.0');

  // Self-heal rule (b): newer version 3.3.0 clears dismissal automatically
  const newerRes = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir,
    stateDir,
    nowFn: () => now + 1000,
    fetchFn: async () =>
      makeMockResponse({
        status: 200,
        json: [{ tag_name: 'v3.3.0', prerelease: false, draft: false, assets: [] }],
      }),
  });
  assert.equal(newerRes.isDismissed, false);
  assert.equal(newerRes.dismissedVersion, '');

  // Self-heal rule (a): local version reaches dismissedVersion
  await setPluginUpdateDismissed({
    dismissed: true,
    version: '3.3.0',
    channel: 'stable',
    pluginDir,
    stateDir,
    nowFn: () => now + 2000,
  });
  createReleasePluginDir(pluginDir, { version: '3.3.0' });
  const afterUpgrade = await getPluginUpdateStatus({
    channel: 'stable',
    backgroundRefresh: false,
    pluginDir,
    stateDir,
    nowFn: () => now + 3000,
  });
  assert.equal(afterUpgrade.isDismissed, false);
  assert.equal(afterUpgrade.dismissedVersion, '');

  // 4. Git install self-heal rule (c): new targetSha clears dismissed same-version update
  const gitSandbox = setupGitUpdaterSandbox(join(workDir, 'git-selfheal'), {
    localVersion: '3.1.0',
    remoteVersion: '3.1.0',
  });
  const gitCheck1 = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir: gitSandbox.pluginDir,
    stateDir,
    fetchFn: async () => makeMockResponse({ status: 404 }),
  });
  assert.equal(gitCheck1.hasUpdate, true);
  await setPluginUpdateDismissed({
    dismissed: true,
    version: '3.1.0',
    targetSha: gitCheck1.targetSha,
    channel: 'stable',
    pluginDir: gitSandbox.pluginDir,
    stateDir,
  });
  const dismissedGitSt = await getPluginUpdateStatus({
    channel: 'stable',
    backgroundRefresh: false,
    pluginDir: gitSandbox.pluginDir,
    stateDir,
  });
  assert.equal(dismissedGitSt.isDismissed, true);

  // Push another same-version commit to remote -> new targetSha self-heals dismiss
  writeFileSync(join(gitSandbox.seedDir, 'README.md'), '# Updated\n', 'utf8');
  git(['add', 'README.md'], gitSandbox.seedDir);
  git(['commit', '-m', 'chore: readme update'], gitSandbox.seedDir);
  git(['push', 'origin', 'main'], gitSandbox.seedDir);
  const gitCheck2 = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir: gitSandbox.pluginDir,
    stateDir,
    fetchFn: async () => makeMockResponse({ status: 404 }),
  });
  assert.notEqual(gitCheck2.targetSha, gitCheck1.targetSha);
  assert.equal(gitCheck2.isDismissed, false);

  // 5. R1 P1-7: Git same-version (`verCmp === 0`, `headSha !== dismissedTargetSha`) offline or unchecked MUST NOT wipe disk dismissal
  const gitOfflineSandbox = setupGitUpdaterSandbox(join(workDir, 'git-offline-keep'), {
    localVersion: '3.1.0',
    remoteVersion: '3.1.0',
  });
  const gitOnlineFirst = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir: gitOfflineSandbox.pluginDir,
    stateDir,
    fetchFn: async () => makeMockResponse({ status: 404 }),
  });
  assert.equal(gitOnlineFirst.hasUpdate, true);
  await setPluginUpdateDismissed({
    dismissed: true,
    version: '3.1.0',
    targetSha: gitOnlineFirst.targetSha,
    channel: 'stable',
    pluginDir: gitOfflineSandbox.pluginDir,
    stateDir,
  });
  resetUpdateCache();
  rmSync(join(stateDir, 'update-cache.json'), { force: true });
  // Unchecked initial status without cache (checkedAt === '') preserves update-check.json entry
  const uncheckedSt = await getPluginUpdateStatus({
    channel: 'stable',
    backgroundRefresh: false,
    pluginDir: gitOfflineSandbox.pluginDir,
    stateDir,
  });
  assert.equal(uncheckedSt.checkedAt, '');
  const metaAfterUnchecked = JSON.parse(readFileSync(join(stateDir, 'update-check.json'), 'utf8'));
  const gitOfflineKey = Object.keys(metaAfterUnchecked.entries).find(
    (k) => k.endsWith('::stable') && metaAfterUnchecked.entries[k].dismissedTargetSha === gitOnlineFirst.targetSha,
  );
  assert.ok(gitOfflineKey, 'Unchecked initial status must keep same-version dismissedTargetSha');

  // Offline check failure (`ok: false`) preserves same-version dismissedTargetSha; real checked up-to-date clears it
  await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir: gitOfflineSandbox.pluginDir,
    stateDir,
    remoteName: 'missing-remote-offline',
    fetchFn: async () => makeMockResponse({ status: 404 }),
  });
  const metaAfterOffline = JSON.parse(readFileSync(join(stateDir, 'update-check.json'), 'utf8'));
  assert.equal(metaAfterOffline.entries[gitOfflineKey]?.dismissedVersion, '3.1.0');
  assert.equal(metaAfterOffline.entries[gitOfflineKey]?.dismissedTargetSha, gitOnlineFirst.targetSha);

  // Once fast-forwarded locally to dismissedTargetSha and checked ok: true, dismissal clears automatically
  git(['merge', '--ff-only', gitOnlineFirst.targetSha], gitOfflineSandbox.pluginDir);
  const afterCatchup = await checkPluginUpdate({
    channel: 'stable',
    force: true,
    pluginDir: gitOfflineSandbox.pluginDir,
    stateDir,
    fetchFn: async () => makeMockResponse({ status: 404 }),
  });
  assert.equal(afterCatchup.ok, true);
  assert.equal(afterCatchup.isDismissed, false);
  const metaAfterCatchup = JSON.parse(readFileSync(join(stateDir, 'update-check.json'), 'utf8'));
  assert.equal(metaAfterCatchup.entries[gitOfflineKey]?.dismissedVersion || '', '');

  // readOnly: true never writes to update-check.json even when upgrade has caught up
  createReleasePluginDir(pluginDir, { version: '3.3.0' });
  await setPluginUpdateDismissed({
    dismissed: true,
    version: '3.4.0',
    channel: 'stable',
    pluginDir,
    stateDir,
  });
  createReleasePluginDir(pluginDir, { version: '3.4.0' });
  const beforeReadOnlyRaw = readFileSync(join(stateDir, 'update-check.json'), 'utf8');
  const readOnlyRes = await getPluginUpdateStatus({
    channel: 'stable',
    backgroundRefresh: false,
    readOnly: true,
    pluginDir,
    stateDir,
  });
  assert.equal(readOnlyRes.isDismissed, false);
  assert.equal(readFileSync(join(stateDir, 'update-check.json'), 'utf8'), beforeReadOnlyRaw);
});

test('applyPluginUpdate enforces Fail-Closed 409 mcp_busy_inflight gate and returns previousCommitSha + rollbackHint', async (t) => {
  const workDir = makeTestTempDir('apt-m1-mcp-gate-');
  t.after(() => removeTestTempDir(workDir));
  resetUpdateCache();

  const stateDir = isolateHostAppEnv(t, workDir);
  const sb = setupGitUpdaterSandbox(join(workDir, 'git-gate'), {
    localVersion: '3.1.0',
    remoteVersion: '3.2.0',
  });

  const fakePid = 912345;
  const nowMs = Date.now();
  writeMcpInflightState(stateDir, fakePid, {
    inFlightCount: 2,
    tools: ['dispatch_thread', 'manage_tasks'],
    startedAt: new Date(nowMs - 4000).toISOString(),
    updatedAt: new Date(nowMs - 500).toISOString(),
    pluginRoot: sb.pluginDir,
  });

  // Alive PID -> 409 Fail-Closed BEFORE checkout/merge
  const busyRes = await applyPluginUpdate({
    channel: 'stable',
    persistChannel: false,
    pluginDir: sb.pluginDir,
    stateDir,
    isProcessAlive: (pid) => pid === fakePid,
    fetchFn: async () => makeMockResponse({ status: 404 }),
    hotReloadMcpImpl: async () => ({ ok: true, mcpHotReloaded: true }),
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.statusCode, 409);
  assert.equal(busyRes.errorCode, 'mcp_busy_inflight');
  assert.deepEqual(busyRes.busyPids, [fakePid]);
  assert.equal(busyRes.inFlightCount, 2);
  assert.deepEqual(busyRes.activeTools, ['dispatch_thread', 'manage_tasks']);
  assert.equal(busyRes.previousCommitSha, sb.sha1);
  assert.equal(git(['rev-parse', 'HEAD'], sb.pluginDir), sb.sha1);

  // Clean inflight -> merge succeeds cleanly with previousCommitSha + rollbackHint
  removeMcpInflightState(stateDir, fakePid);
  const okRes = await applyPluginUpdate({
    channel: 'stable',
    persistChannel: false,
    pluginDir: sb.pluginDir,
    stateDir,
    fetchFn: async () => makeMockResponse({ status: 404 }),
    hotReloadMcpImpl: async () => ({ ok: true, mcpHotReloaded: true }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.updated, true);
  assert.equal(okRes.previousCommitSha, sb.sha1);
  assert.equal(okRes.currentSha, sb.sha2);
  assert.match(okRes.rollbackHint || '', /git checkout/);
  assert.equal(/reset\s+--hard/i.test(okRes.rollbackHint || ''), false);
});

test('Sidecar POST /api/update_dismiss, POST /api/update_apply 409 passthrough, and REMOTE_BLOCKED_ROUTES guard', async (t) => {
  const workDir = makeTestTempDir('apt-m1-sidecar-');
  t.after(() => removeTestTempDir(workDir));
  resetUpdateCache();

  const stateDir = isolateHostAppEnv(t, workDir);

  const sb = setupGitUpdaterSandbox(join(workDir, 'git-sidecar'), {
    localVersion: '3.1.0',
    remoteVersion: '3.2.0',
  });

  // Verify gateway hard-blocks update_dismiss routes remotely
  assert.equal(REMOTE_BLOCKED_ROUTES.has('/api/update_dismiss'), true);
  assert.equal(REMOTE_BLOCKED_ROUTES.has('/api/update_dismiss_get'), true);

  const routes = new Map();
  const mockApp = {
    page(path, handler) {
      routes.set(`GET ${path}`, handler);
    },
    api(path, handler, method = 'POST') {
      routes.set(`${String(method).toUpperCase()} ${path}`, handler);
    },
  };
  registerThreadsRoutes(mockApp, {
    pluginRoot: sb.pluginDir,
    disableLegacyGetWriteFallback: true,
    forceSnapshotOnlyState: true,
  });

  // Strictly POST-only: zero GET registration for /api/update_dismiss
  assert.equal(routes.has('POST /api/update_dismiss'), true);
  assert.equal(routes.has('GET /api/update_dismiss'), false);
  assert.equal(routes.has('GET /api/update_dismiss_get'), false);

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const handler = routes.get(`${req.method} ${u.pathname}`);
    if (!handler) {
      res.writeHead(routes.has(`POST ${u.pathname}`) ? 405 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, errorCode: 'method_not_allowed' }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let data = {};
    if (chunks.length) {
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    } else {
      for (const [k, v] of u.searchParams.entries()) data[k] = v;
    }
    const out = await handler(data);
    if (out instanceof DefaultSidecarResponse) {
      res.writeHead(out.status, out.init?.headers || { 'Content-Type': 'application/json' });
      res.end(out.body);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const port = server.address().port;

  // 1. GET /api/update_dismiss fails closed (405)
  const getDismiss = await fetch(`http://127.0.0.1:${port}/api/update_dismiss`);
  assert.equal(getDismiss.status, 405);

  // 2. POST /api/update_dismiss invalid version returns 400
  const badDismiss = await fetch(`http://127.0.0.1:${port}/api/update_dismiss`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dismissed: true, version: 'bad' }),
  });
  assert.equal(badDismiss.status, 400);

  // 3. POST /api/update_dismiss succeeds for 3.2.0
  const okDismiss = await fetch(`http://127.0.0.1:${port}/api/update_dismiss`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dismissed: true, version: '3.2.0', channel: 'stable' }),
  });
  assert.equal(okDismiss.status, 200);
  const okDismissJson = await okDismiss.json();
  assert.equal(okDismissJson.ok, true);
  assert.equal(okDismissJson.dismissed, true);

  // 4. Remote GET /api/update_status forces backgroundRefresh: false, autoPolicy: false, readOnly: true (zero disk write & checking: false)
  const checkFilePath = join(stateDir, 'update-check.json');
  const beforeRemoteRaw = readFileSync(checkFilePath, 'utf8');
  const beforeRemoteStat = statSync(checkFilePath);
  const statusGet = await fetch(`http://127.0.0.1:${port}/api/update_status?bg=1&autoPolicy=1`);
  assert.equal(statusGet.status, 200);
  const statusJson = await statusGet.json();
  assert.equal(statusJson.serverInfo.apiRevision, SERVER_API_REVISION);
  assert.equal(statusJson.checking, false);
  assert.equal(readFileSync(checkFilePath, 'utf8'), beforeRemoteRaw);
  assert.equal(statSync(checkFilePath).mtimeMs, beforeRemoteStat.mtimeMs);

  // 5. POST /api/update_apply passes HTTP 409 JSON when active MCP PID is inflight
  const alivePid = process.pid;
  writeMcpInflightState(stateDir, alivePid, {
    inFlightCount: 1,
    tools: ['dispatch_thread'],
    startedAt: new Date(Date.now() - 2000).toISOString(),
    updatedAt: new Date().toISOString(),
    pluginRoot: sb.pluginDir,
  });
  t.after(() => removeMcpInflightState(stateDir, alivePid));

  const busyApplyRes = await fetch(`http://127.0.0.1:${port}/api/update_apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'stable', persistChannel: false }),
  });
  assert.equal(busyApplyRes.status, 409);
  const busyApplyJson = await busyApplyRes.json();
  assert.equal(busyApplyJson.ok, false);
  assert.equal(busyApplyJson.errorCode, 'mcp_busy_inflight');
  assert.deepEqual(busyApplyJson.busyPids, [alivePid]);
});

test('Frontend M1 VM: 15s delay + 6h autoPolicy, hidden/focus catch-up, early cancel, dismiss dot suppression, needsReload priority & 409 i18n', async (t) => {
  let vmCtx = createM1FrontendVm({
    panelHidden: false,
    blurred: false,
    fetchResponder: async () => ({
      data: { ok: true, currentVersion: '3.1.0', targetVersion: '3.2.0', hasUpdate: true, isDismissed: false, isGitInstall: true, canApplyUpdate: true, checkedAt: '2026-12-21T00:00:00Z' },
    }),
  });
  t.after(() => vmCtx.timers.cleanup());

  // 1. Cold boot uses bg=0 and schedules ONLY 15s delay first (6h starts only after first tick; 0 extra intervals)
  await vmCtx.api.loadPluginUpdateStatus({ bg: false });
  assert.equal(vmCtx.fetchCalls[0].url, '/api/update_status?bg=0');
  vmCtx.api.scheduleAutoPluginUpdateCheck();
  assert.equal(vmCtx.timers.hasDelayTimeout(15_000), true);
  assert.equal(vmCtx.timers.hasDelayTimeout(6 * 60 * 60 * 1000), false);
  assert.equal(vmCtx.timers.countIntervals(), 0);

  await vmCtx.timers.advanceBy(15_000);
  assert.equal(vmCtx.fetchCalls.length, 2);
  assert.equal(vmCtx.fetchCalls[1].url, '/api/update_status?bg=1&autoPolicy=1');
  assert.equal(vmCtx.timers.hasDelayTimeout(6 * 60 * 60 * 1000), true);

  // 2. Hidden/blurred skips 6h tick, still schedules next 6h timer, and marks pendingCheckOnFocus -> catches up on focus & re-anchors 6h phase
  vmCtx.setVisibility({ hidden: true, blurred: true });
  await vmCtx.timers.advanceBy(6 * 60 * 60 * 1000);
  assert.equal(vmCtx.fetchCalls.length, 2, '6h tick must skip network call while hidden');
  assert.equal(vmCtx.api.getState().pluginUpdateAutoState.pendingCheckOnFocus, true);
  assert.equal(vmCtx.timers.hasDelayTimeout(6 * 60 * 60 * 1000), true);

  // Advance 5 minutes while hidden, then focus -> immediate catch-up & phase re-aligned (NO firing at old 6h phase 5m earlier)
  await vmCtx.timers.advanceBy(5 * 60 * 1000);
  vmCtx.setVisibility({ hidden: false, blurred: false });
  assert.equal(vmCtx.api.onHostFocusOrVisibleAutoUpdateCheck(), true);
  await new Promise((resolveTick) => setImmediate(resolveTick));
  assert.equal(vmCtx.fetchCalls.length, 3);
  assert.equal(vmCtx.fetchCalls[2].url, '/api/update_status?bg=1&autoPolicy=1');
  // 5h55m later -> old un-realigned timer would have fired, single phase-aligned timer must NOT fire yet!
  await vmCtx.timers.advanceBy(6 * 60 * 60 * 1000 - 5 * 60 * 1000 - 1000);
  assert.equal(vmCtx.fetchCalls.length, 3, 'Must NOT fire before full 6h from lastAttemptAtMs');
  // Advance remaining 5m + 1s (full 6h from focus catch-up at 15s+6h+5m) -> triggers #4 at exact phase!
  await vmCtx.timers.advanceBy(5 * 60 * 1000 + 1000);
  await new Promise((resolveTick) => setImmediate(resolveTick));
  assert.equal(vmCtx.fetchCalls.length, 4);

  // 2b. Pre-start() Settings bg=true skips 15s delay and schedules 6h directly
  const preStartCtx = createM1FrontendVm();
  t.after(() => preStartCtx.timers.cleanup());
  await preStartCtx.api.loadPluginUpdateStatus({ bg: true });
  preStartCtx.api.scheduleAutoPluginUpdateCheck();
  assert.equal(preStartCtx.timers.hasDelayTimeout(15_000), false);
  assert.equal(preStartCtx.timers.hasDelayTimeout(6 * 60 * 60 * 1000), true);

  // 3. Opening Settings early (bg=true) cancels pending 15s delay timer and continues 6h chain
  const earlyCtx = createM1FrontendVm();
  t.after(() => earlyCtx.timers.cleanup());
  earlyCtx.api.scheduleAutoPluginUpdateCheck();
  assert.equal(earlyCtx.timers.hasDelayTimeout(15_000), true);
  await earlyCtx.api.loadPluginUpdateStatus({ bg: true });
  assert.equal(earlyCtx.timers.hasDelayTimeout(15_000), false);
  assert.equal(earlyCtx.timers.hasDelayTimeout(6 * 60 * 60 * 1000), true);

  // 4. Dismiss suppresses red dot & renders .update-badge.dismissed while preserving manual update button
  vmCtx.api.setState({
    settingsScreenOpen: true,
    pluginUpdateState: {
      ok: true,
      currentVersion: '3.1.0',
      targetVersion: '3.2.0',
      hasUpdate: true,
      isDismissed: true,
      isGitInstall: true,
      canApplyUpdate: true,
      checkedAt: '2026-12-21T00:00:00Z',
    },
  });
  vmCtx.api.syncSettingsUpdateDot();
  vmCtx.api.renderUpdateCard();
  assert.equal(vmCtx.els.get('settings-update-dot').hidden, true);
  assert.equal(vmCtx.els.get('update-status-badge').className, 'update-badge dismissed');
  assert.equal(vmCtx.els.get('btn-update-dismiss').hidden, false);
  assert.equal(vmCtx.els.get('btn-update-dismiss').textContent, 'Resume reminders');
  assert.equal(vmCtx.els.get('btn-update-apply').hidden, false);

  // needsReload overrides dismiss suppression on dot & badge
  vmCtx.api.setState({ pluginUpdateAppliedVersion: '3.2.0' });
  vmCtx.api.syncSettingsUpdateDot();
  vmCtx.api.renderUpdateCard();
  assert.equal(vmCtx.els.get('settings-update-dot').hidden, false);
  assert.equal(vmCtx.els.get('settings-update-dot').classList.contains('is-warn'), true);
  assert.equal(vmCtx.els.get('update-status-badge').className, 'update-badge warn');

  // 5. togglePluginUpdateDismiss invokes POST /api/update_dismiss with allowGetFallback: false & aria-busy / res.action validation
  vmCtx.api.setState({ pluginUpdateAppliedVersion: '' });
  await vmCtx.api.togglePluginUpdateDismiss();
  assert.equal(vmCtx.postCalls.length, 1);
  assert.equal(vmCtx.postCalls[0].postPath, '/api/update_dismiss');
  assert.equal(vmCtx.postCalls[0].getFallbackPath, null);
  assert.equal(vmCtx.postCalls[0].opts.allowGetFallback, false);
  assert.equal(vmCtx.postCalls[0].payload.dismissed, false);
  assert.equal(vmCtx.els.get('btn-update-dismiss').getAttribute('aria-busy'), 'false');

  // 5b. R1 P1-5 & P2-2: pluginUpdateMutationSeq drops stale GET; dismissInFlight locks busy/check/apply + aria-busy='true'; capability & res.action gate
  let resolveSlowGet;
  let resolveSlowDismiss;
  let dismissResponsePayload = {
    ok: true,
    action: 'update_dismiss',
    currentVersion: '3.1.0',
    targetVersion: '3.2.0',
    hasUpdate: true,
    isDismissed: true,
    isGitInstall: true,
    canApplyUpdate: true,
    checkedAt: '2026-12-21T02:00:00Z',
  };
  const raceCtx = createM1FrontendVm({
    fetchResponder: () =>
      new Promise((resolvePromise) => {
        resolveSlowGet = resolvePromise;
      }),
    postResponder: () =>
      new Promise((resolvePromise) => {
        resolveSlowDismiss = resolvePromise;
      }),
  });
  t.after(() => raceCtx.timers.cleanup());
  raceCtx.api.setState({
    settingsScreenOpen: true,
    pluginUpdateState: {
      ok: true,
      currentVersion: '3.1.0',
      targetVersion: '3.2.0',
      hasUpdate: true,
      isDismissed: false,
      isGitInstall: true,
      canApplyUpdate: true,
      checkedAt: '2026-12-21T00:00:00Z',
    },
  });
  const staleGetPromise = raceCtx.api.loadPluginUpdateStatus({ bg: true });
  const dismissPromise = raceCtx.api.togglePluginUpdateDismiss();
  // While dismissInFlight === true: channel/check/apply/dismiss disabled, aria-busy='true', manual check & apply modal blocked
  assert.equal(raceCtx.api.getState().pluginUpdateAutoState.dismissInFlight, true);
  assert.equal(raceCtx.els.get('btn-update-dismiss').getAttribute('aria-busy'), 'true');
  assert.equal(raceCtx.els.get('btn-channel-stable').disabled, true);
  assert.equal(raceCtx.els.get('btn-update-check').disabled, true);
  assert.equal(raceCtx.els.get('btn-update-apply').disabled, true);
  assert.equal(raceCtx.els.get('btn-update-dismiss').disabled, true);
  await raceCtx.api.runManualUpdateCheck('dev');
  raceCtx.api.openPluginUpdateModal();
  assert.equal(raceCtx.postCalls.length, 1, 'runManualUpdateCheck must ignore while dismissInFlight');
  assert.equal(raceCtx.api.getState().activeModalCtx, null, 'openPluginUpdateModal must ignore while dismissInFlight');

  resolveSlowDismiss(dismissResponsePayload);
  await dismissPromise;
  assert.equal(raceCtx.api.getState().pluginUpdateAutoState.dismissInFlight, false);
  assert.equal(raceCtx.els.get('btn-update-dismiss').getAttribute('aria-busy'), 'false');
  assert.equal(raceCtx.api.getState().pluginUpdateState.isDismissed, true);

  // Late GET settles AFTER mutation -> must be discarded without overwriting isDismissed: true!
  resolveSlowGet({
    data: {
      ok: true,
      currentVersion: '3.1.0',
      targetVersion: '3.2.0',
      hasUpdate: true,
      isDismissed: false,
      isGitInstall: true,
      canApplyUpdate: true,
      checkedAt: '2026-12-21T00:00:00Z',
    },
  });
  await staleGetPromise;
  assert.equal(raceCtx.api.getState().pluginUpdateState.isDismissed, true);

  // Wrong res.action triggers error notice instead of success toast
  const badActionCtx = createM1FrontendVm({
    postResponder: async () => ({ ok: true, action: 'other_action' }),
  });
  t.after(() => badActionCtx.timers.cleanup());
  badActionCtx.api.setState({
    pluginUpdateState: {
      ok: true,
      currentVersion: '3.1.0',
      targetVersion: '3.2.0',
      hasUpdate: true,
      isDismissed: false,
      checkedAt: '2026-12-21T00:00:00Z',
    },
  });
  await badActionCtx.api.togglePluginUpdateDismiss();
  assert.ok(badActionCtx.api.getState().updateCardError.length > 0);
  assert.equal(badActionCtx.api.getState().updateStatusNotice.text, '');
  assert.equal(badActionCtx.els.get('update-err').hidden, false);

  // Capability gating: hiding update_dismiss_and_fallback hides #btn-update-dismiss & blocks toggle
  raceCtx.api.setServerCapabilities(['update_status']);
  assert.equal(raceCtx.api.supportsUpdateDismissAndFallback(), false);
  raceCtx.api.renderUpdateCard();
  assert.equal(raceCtx.els.get('btn-update-dismiss').hidden, true);
  await raceCtx.api.togglePluginUpdateDismiss();
  assert.equal(raceCtx.postCalls.length, 1);

  // Stub DOM alignment check: real IDs desc-update-channel / update-nongit-hint / update-err populated
  vmCtx.api.setState({
    settingsScreenOpen: true,
    pluginUpdateState: {
      ok: false,
      error: 'Test card err',
      currentVersion: '3.1.0',
      targetVersion: '3.2.0',
      channel: 'dev',
      hasUpdate: false,
      isGitInstall: false,
      checkedAt: '2026-12-21T00:00:00Z',
    },
  });
  vmCtx.api.renderUpdateCard();
  assert.match(vmCtx.els.get('desc-update-channel').textContent, /\S/);
  assert.equal(vmCtx.els.get('update-nongit-hint').hidden, false);
  assert.equal(vmCtx.els.get('update-err').textContent, 'Test card err');

  // 6. 409 mcp_busy_inflight trilingual error formatting
  const busyPayload = {
    status: 409,
    errorCode: 'mcp_busy_inflight',
    data: { errorCode: 'mcp_busy_inflight', inFlightCount: 2, activeTools: ['dispatch_thread', 'manage_tasks'] },
  };
  for (const [loc, expectedPat] of [
    ['en', /2 active tool call.*dispatch_thread, manage_tasks/],
    ['zh-CN', /2 个工具调用进行中.*dispatch_thread, manage_tasks/],
    ['zh-TW', /2 個工具呼叫進行中.*dispatch_thread, manage_tasks/],
  ]) {
    vmCtx.setLocale(loc);
    assert.match(vmCtx.api.formatPluginUpdateApplyError(busyPayload, 'fallback'), expectedPat);
  }
});

test('M1 static hygiene: rev 46, 56 capabilities, 58 drift files, trilingual I18N symmetry, theme.css & LF', () => {
  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appSrc = readFileSync(APP_JS_PATH, 'utf8');
  const htmlSrc = readFileSync(HTML_PATH, 'utf8');
  const cssSrc = readFileSync(CSS_PATH, 'utf8');
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');

  assert.equal(SERVER_API_REVISION, 46);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 46;/);
  assert.equal(SERVER_CAPABILITIES.length, 56);
  assert.equal(SERVER_CAPABILITIES.includes('update_dismiss_and_fallback'), true);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 58);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.includes('lib/net-proxy.mjs'), true);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.includes('lib/release-bundle.mjs'), true);

  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/update_dismiss['"]\s*,\s*handleUpdateDismiss\s*,\s*['"]POST['"]\s*\)/);
  assert.doesNotMatch(mainSrc, /registerDualApi\(\s*['"]\/api\/update_dismiss['"]/);
  assert.ok(htmlSrc.includes('id="btn-update-dismiss"'));

  const i18nMatch = appSrc.match(/const I18N = \{[\s\S]*?\n  \};/);
  assert.ok(i18nMatch);
  const i18nCtx = {};
  vm.runInNewContext(`${i18nMatch[0]}; this.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-TW']).sort(), enKeys);

  const cssStripped = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssStripped.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssStripped), false);
  assert.equal(/--pt-surface\b(?!-)/.test(cssStripped), false);
  assert.match(cssSrc, /\.update-badge\.dismissed\s*\{/);

  for (const [label, txt] of [
    ['sidecars/threads/main.mjs', mainSrc],
    ['sidecars/threads/app.js', appSrc],
    ['sidecars/threads/index.html', htmlSrc],
    ['sidecars/threads/theme.css', cssSrc],
    ['tests/updater-m1-fallback-dismiss.test.mjs', selfSrc],
  ]) {
    assert.equal(txt.includes('\u00B7'), false, `${label} contains U+00B7`);
    if (label.endsWith('.mjs')) {
      assert.equal(txt.includes('\r'), false, `${label} must use strict LF`);
    }
  }
});
