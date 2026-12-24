import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const APP_JS_PATH = new URL('../sidecars/threads/app.js', import.meta.url);
const HTML_PATH = new URL('../sidecars/threads/index.html', import.meta.url);
const CSS_PATH = new URL('../sidecars/threads/theme.css', import.meta.url);
const MAIN_MJS_PATH = new URL('../sidecars/threads/main.mjs', import.meta.url);

function extractSection(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

function createMockElement(id = '') {
  const attrs = new Map();
  const classes = new Set();
  const listeners = new Map();
  return {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    textContent: '',
    innerHTML: '',
    value: '',
    href: '',
    title: '',
    className: '',
    style: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    focus() {},
    querySelector: () => createMockElement(`${id}-child`),
  };
}

function extractAppI18n() {
  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  const i18nMatch = appSrc.match(/const I18N = (\{[\s\S]*?\n  \});/);
  assert.ok(i18nMatch, 'Missing I18N map in app.js');
  return vm.runInNewContext(`(${i18nMatch[1]})`, {});
}

function createM2UiVm({
  getResponder = async () => ({ ok: true, active: false, job: null }),
  postResponder = async () => ({ ok: true }),
  unsavedDrafts = false,
  locale = 'en',
  nowFn = () => Date.now(),
  useRealHasUnsavedDrafts = false,
} = {}) {
  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  const i18nMap = extractAppI18n();
  let currentLocale = locale;
  const checkerSlice = extractSection(
    appSrc,
    '  // ---------- Plugin Version & Update Checker ----------',
    '  // ---------- Boot & Reactive Polling ----------',
  );
  // Also extract real sidecar_restart branch from modal submit handler so modal checks real code
  const modalRestartSlice = extractSection(
    appSrc,
    "      if (ctx.mode === 'sidecar_restart') {",
    "      if (ctx.mode === 'archive') {",
  );
  const modalCatchSlice = extractSection(
    appSrc,
    "      if (ctx.mode === 'plugin_update' || ctx.mode === 'sidecar_restart') {",
    "      if (ctx.mode === 'batch_archive_worktrees'",
  );

  const ids = [
    'settings-update-card',
    'update-badge',
    'lbl-update-current',
    'val-update-current',
    'lbl-update-target',
    'val-update-target',
    'lbl-update-channel',
    'btn-channel-stable',
    'btn-channel-dev',
    'btn-update-check',
    'btn-update-apply',
    'btn-update-release',
    'btn-update-dismiss',
    'update-dirty-warn',
    'update-nongit-hint',
    'update-reload-banner',
    'update-hot-reload-row',
    'btn-update-hot-reload',
    'btn-update-sidecar-restart',
    'btn-update-refresh-panel',
    'update-job-progress',
    'update-job-dot',
    'update-job-stage-label',
    'update-job-pct',
    'update-job-fill',
    'update-job-meta',
    'update-job-detail',
    'btn-update-job-refresh',
    'update-err',
    'update-status-msg',
    'pt-modal-backdrop',
    'pt-modal-title',
    'pt-modal-close',
    'pt-modal-cancel',
    'pt-modal-confirm',
    'pt-modal-alt',
    'pt-modal-thread',
    'pt-modal-wt-info',
    'pt-modal-warn',
    'pt-modal-err',
    'pt-modal-remove-row',
    'pt-modal-branch-row',
    'pt-modal-force-row',
    'pt-modal-commits-list',
    'pt-modal-release-notes',
  ];
  const els = new Map(ids.map((id) => [id, createMockElement(id)]));
  const timers = [];
  let intervalCount = 0;
  let reloadCalls = 0;
  const fetchCalls = [];
  const postCalls = [];

  let draftsFlag = Boolean(unsavedDrafts);
  const serverCapabilities = new Set([
    'update_status',
    'update_check',
    'update_apply',
    'hot_reload_mcp',
    'update_dismiss_and_fallback',
    'detached_bundle_update',
    'controlled_sidecar_restart',
  ]);
  let lastServerInfoSnapshot = {
    startedVersion: '3.1.0',
    diskVersion: '3.1.0',
    bootToken: 'boot-1',
    versionDrifted: false,
    installGuard: {
      status: 'clean',
      hasConflict: false,
      installs: [{ isCurrent: true, dirName: 'apt', manifestName: 'apt', configKey: 'apt' }],
    },
  };
  let backendVersionMismatch = null;

  const DateShim = class extends Date {
    static now() {
      return Number(nowFn());
    }
  };

  const sandbox = {
    Date: DateShim,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Promise,
    Error,
    URLSearchParams,
    window: {
      location: {
        reload: () => {
          reloadCalls += 1;
        },
      },
    },
    document: {
      hidden: false,
      visibilityState: 'visible',
      getElementById: (id) => els.get(id) || null,
    },
    setTimeout: (fn, ms) => {
      const handle = { id: timers.length + 1, fn, ms, cleared: false, unreffed: false, unref() { this.unreffed = true; } };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle && typeof handle === 'object') handle.cleared = true;
    },
    setInterval: () => {
      intervalCount += 1;
      return intervalCount;
    },
    clearInterval: () => {},
    L: () => i18nMap[currentLocale] || i18nMap.en,
    relTimeAgo: () => 'just now',
    esc: (s) => String(s ?? ''),
    ICONS: { branch: 'BR' },
    serverCapabilities,
    get lastServerInfoSnapshot() {
      return lastServerInfoSnapshot;
    },
    set lastServerInfoSnapshot(v) {
      lastServerInfoSnapshot = v;
    },
    get backendVersionMismatch() {
      return backendVersionMismatch;
    },
    set backendVersionMismatch(v) {
      backendVersionMismatch = v;
    },
    clientBootAnchor: { bootToken: 'boot-1', startedVersion: '3.1.0' },
    activeModalCtx: null,
    settingsScreenOpen: true,
    pluginUpdateState: null,
    pluginUpdateChecking: false,
    pluginUpdateApplying: false,
    pluginUpdateAppliedVersion: '',
    pluginUpdatePollTimer: null,
    pluginUpdateStatusInFlight: null,
    updateCardError: '',
    updateStatusNotice: { text: '', tone: 'ok' },
    updateStatusTimer: null,
    updateCardNoticeTimer: null,
    hotReloadRefreshConfirmPending: false,
    mcpHotReloadInFlight: false,
    mcpHotReloadPanelRefreshPending: false,
    memoryEditorDirty: false,
    memoryDirty: false,
    remoteAccessDirtyByUser: false,
    settingsDirtyByUser: Boolean(unsavedDrafts),
    elUpdateCard: els.get('settings-update-card'),
    elUpdateBadge: els.get('update-badge'),
    elBtnChannelStable: els.get('btn-channel-stable'),
    elBtnChannelDev: els.get('btn-channel-dev'),
    elBtnUpdateCheck: els.get('btn-update-check'),
    elBtnUpdateApply: els.get('btn-update-apply'),
    elBtnUpdateRelease: els.get('btn-update-release'),
    elUpdateDirtyWarn: els.get('update-dirty-warn'),
    elUpdateNonGitHint: els.get('update-nongit-hint'),
    elUpdateReloadBanner: els.get('update-reload-banner'),
    elUpdateErr: els.get('update-err'),
    elUpdateStatusMsg: els.get('update-status-msg'),
    elModalBackdrop: els.get('pt-modal-backdrop'),
    elModalTitle: els.get('pt-modal-title'),
    elModalClose: els.get('pt-modal-close'),
    elModalCancel: els.get('pt-modal-cancel'),
    elModalConfirm: els.get('pt-modal-confirm'),
    elModalThread: els.get('pt-modal-thread'),
    elModalWtInfo: els.get('pt-modal-wt-info'),
    elModalWarn: els.get('pt-modal-warn'),
    elModalErr: els.get('pt-modal-err'),
    elModalRemoveRow: els.get('pt-modal-remove-row'),
    elModalBranchRow: els.get('pt-modal-branch-row'),
    elModalForceRow: els.get('pt-modal-force-row'),
    supportsDetachedBundleUpdate: () => serverCapabilities.has('detached_bundle_update'),
    supportsControlledSidecarRestart: () => serverCapabilities.has('controlled_sidecar_restart'),
    supportsHotReloadMcp: () => serverCapabilities.has('hot_reload_mcp'),
    supportsUpdateDismissAndFallback: () => serverCapabilities.has('update_dismiss_and_fallback'),
    resetExtraModalBoxes: () => {},
    syncModalConfirmButton: () => {
      const t = i18nMap[currentLocale] || i18nMap.en;
      if (sandbox.activeModalCtx?.mode === 'sidecar_restart') {
        els.get('pt-modal-confirm').textContent = t.sidecarRestartModalConfirm;
      } else if (sandbox.activeModalCtx?.mode === 'plugin_update') {
        els.get('pt-modal-confirm').textContent = t.updateModalConfirm;
      }
    },
    renderUpdateStatusNotice: () => {},
    setUpdateCardNotice: () => {},
    clearUpdateCardNotice: () => {},
    clearHotReloadRefreshConfirm: () => {},
    syncSettingsUpdateDot: () => {},
    syncSettingsTabIndicators: () => {},
    closePtModal: () => {
      els.get('pt-modal-backdrop').hidden = true;
      sandbox.activeModalCtx = null;
    },
    getBackendMismatchState: () => backendVersionMismatch,
    selectLocalizedReleaseNotes: () => ({ hasNotes: false }),
    renderReleaseNotesSection: () => false,
    sanitizeGithubReleaseUrl: (u) => String(u || ''),
    inspectServerInfo: (res) => {
      if (res?.serverInfo) lastServerInfoSnapshot = res.serverInfo;
    },
    fetchJsonWithTimeout: async (url, options, opts) => {
      fetchCalls.push({ url, options, opts });
      const data = await getResponder(url, options, opts);
      return { fallbackToGet: false, status: 200, data };
    },
    postApi: async (url, getFallback, body, opts) => {
      postCalls.push({ url, body, opts });
      return postResponder(url, body, opts);
    },
    API_UPDATE_TIMEOUT_MS: 30_000,
    API_WRITE_TIMEOUT_MS: 10_000,
    isPanelHidden: () => false,
    isWindowBlurred: false,
  };
  vm.runInNewContext(
    `${checkerSlice}
    const __realHasUnsavedPanelDrafts = hasUnsavedPanelDrafts;
    ${useRealHasUnsavedDrafts ? '' : 'hasUnsavedPanelDrafts = () => Boolean(__realHasUnsavedPanelDrafts() || globalThis.__testDraftsFlag);'}
    globalThis.__testDraftsFlag = ${JSON.stringify(Boolean(unsavedDrafts))};
    async function submitSidecarRestartModalForTest(ctx) {
      let pluginUpdateModalErrMsg = '';
      const errFallback = () => {};
      try {
        ${modalRestartSlice}
      } catch (err) {
        ${modalCatchSlice}
        return { caught: true, pluginUpdateModalErrMsg, err };
      }
      return { caught: false };
    }
    globalThis.__m2Api = {
      renderUpdateCard,
      renderUpdateJobProgress,
      openPluginUpdateModal,
      openSidecarRestartModal,
      renderSidecarRestartModalContent,
      handleUpdateJobAccepted,
      pollUpdateJobStatus,
      stopUpdateJobPolling,
      formatPluginUpdateApplyError,
      canShowControlledSidecarRestart,
      isManagedPluginInstallForRestart,
      isUpdateJobActive,
      hasUnsavedPanelDrafts,
      triggerScheduledAutoPluginUpdateCheck,
      runManualUpdateCheck,
      togglePluginUpdateDismiss,
      submitSidecarRestartModalForTest,
      setJobState: (v) => { updateJobState = v; },
      getJobState: () => updateJobState,
      setRecoveryPending: (v) => { updateJobRecoveryPending = Boolean(v); },
      setDisconnectAt: (v) => { updateJobDisconnectStartedAt = v; },
      setUpdateCardError: (v) => { updateCardError = String(v || ''); },
    };`,
    sandbox,
  );

  return {
    sandbox,
    els,
    timers,
    getIntervalCount: () => intervalCount,
    getReloadCalls: () => reloadCalls,
    setLocale: (loc) => {
      currentLocale = loc;
    },
    setDrafts: (v) => {
      draftsFlag = Boolean(v);
      sandbox.__testDraftsFlag = Boolean(v);
      sandbox.settingsDirtyByUser = Boolean(v);
    },
    setServerInfo: (info) => {
      lastServerInfoSnapshot = info;
    },
    setMismatch: (m) => {
      backendVersionMismatch = m;
    },
    api: sandbox.__m2Api,
    fetchCalls,
    postCalls,
  };
}

test('M2 UI static invariants: theme.css 19 infinite / 0 transition:all / 0 bare --pt-surface, no undefined getApi(, zero U+00B7, symmetric trilingual I18N, zero setInterval added', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal((cssNoComments.match(/transition:\s*all\b/gi) || []).length, 0);
  assert.equal((cssNoComments.match(/var\(--pt-surface\)/g) || []).length, 0);
  // 4-state Style 1 rules exist for .update-job-progress and .update-job-meta responsiveness
  assert.match(css, /:root\[data-theme="light"\]\s+\.update-job-progress\.is-running/);
  assert.match(css, /:root\[data-status-tint="off"\]\s+\.update-job-progress/);
  assert.match(css, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.update-job-progress/);
  assert.match(css, /\.update-job-meta\s*\{[\s\S]*flex-wrap:\s*wrap;/);
  assert.match(css, /\.update-job-meta\[hidden\]\s*\{[\s\S]*display:\s*none;/);

  const html = fs.readFileSync(HTML_PATH, 'utf8');
  assert.ok(html.includes('id="update-job-progress"'));
  assert.ok(html.includes('id="update-job-meta"'));
  assert.ok(html.includes('id="btn-update-sidecar-restart"'));
  assert.ok(html.includes('id="btn-update-job-refresh"'));

  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  const mainSrc = fs.readFileSync(MAIN_MJS_PATH, 'utf8');
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 48;/);
  assert.match(mainSrc, /const SERVER_API_REVISION = 48;/);
  assert.equal(/\bgetApi\s*\(/.test(appSrc), false, 'app.js must never call undefined getApi()');
  assert.equal(appSrc.includes('\u00b7'), false);
  assert.equal(html.includes('\u00b7'), false);

  // Verify 1:1 I18N keys across en / zh-CN / zh-TW
  const i18nObj = extractAppI18n();
  const enKeys = Object.keys(i18nObj.en).sort();
  const zhCnKeys = Object.keys(i18nObj['zh-CN']).sort();
  const zhTwKeys = Object.keys(i18nObj['zh-TW']).sort();
  assert.deepEqual(zhCnKeys, enKeys);
  assert.deepEqual(zhTwKeys, enKeys);
  // Zero middle dots in all strings and check new R1 409 error & changed-files keys across all 3 locales
  for (const locale of ['en', 'zh-CN', 'zh-TW']) {
    for (const key of [
      'updateJobStagePreparing',
      'updateModalBundleNote',
      'sidecarRestartBtn',
      'sidecarRestartModalDesc',
      'updateErrDualInstall',
      'updateErrUnmanagedPath',
      'updateErrInProgress',
      'updateErrRecoveryPending',
      'updateErrBundleUnavailable',
      'updateErrNotGitInstall',
    ]) {
      assert.equal(typeof i18nObj[locale][key], 'string', `Missing ${locale}.${key}`);
      assert.equal(i18nObj[locale][key].includes('\u00b7'), false, `${locale}.${key} contains U+00B7`);
    }
    assert.equal(typeof i18nObj[locale].updateErrVersionChanged, 'function');
    assert.equal(typeof i18nObj[locale].sidecarRestartChangedFilesCount, 'function');
    assert.equal(i18nObj[locale].updateErrVersionChanged('3.1.0', '3.2.0').includes('\u00b7'), false);
    assert.equal(i18nObj[locale].sidecarRestartChangedFilesCount(3).includes('\u00b7'), false);
  }
});

test('M2 UI progress bar stages, reconnect grace window, auto-reload vs draft preservation, non-Git modal & sidecar_restart gate', async () => {
  let stepIdx = 0;
  const responses = [
    { ok: true, active: true, job: { jobId: 'j1', status: 'preparing', fromVersion: '3.1.0', targetVersion: '3.2.0', bootTokenBefore: 'boot-1', isTerminal: false } },
    { ok: true, active: true, job: { jobId: 'j1', status: 'downloading', fromVersion: '3.1.0', targetVersion: '3.2.0', bootTokenBefore: 'boot-1', isTerminal: false } },
    { ok: true, active: true, job: { jobId: 'j1', status: 'installing', fromVersion: '3.1.0', targetVersion: '3.2.0', bootTokenBefore: 'boot-1', isTerminal: false } },
    // Simulate sidecar temporary restart disconnect
    () => {
      throw new Error('fetch failed');
    },
    { ok: true, active: false, liveBootToken: 'boot-2', job: { jobId: 'j1', status: 'completed', fromVersion: '3.1.0', targetVersion: '3.2.0', bootTokenBefore: 'boot-1', bootTokenAfter: 'boot-2', isTerminal: true } },
  ];

  const vmUi = createM2UiVm({
    unsavedDrafts: false,
    getResponder: async () => {
      const next = responses[Math.min(stepIdx, responses.length - 1)];
      stepIdx += 1;
      if (typeof next === 'function') return next();
      return next;
    },
  });

  // Non-Git release package with bundleAsset displays One-Click Update and opens non-Git bundle modal
  vmUi.sandbox.pluginUpdateState = {
    ok: true,
    isGitInstall: false,
    currentVersion: '3.1.0',
    targetVersion: '3.2.0',
    hasUpdate: true,
    canApplyUpdate: true,
    bundleAvailable: true,
    bundleAsset: { name: 'apt-v3.2.0.bundle.gz', size: 512 * 1024 },
    releaseUrl: 'https://github.com/agy-plugins/APT/releases/tag/v3.2.0',
    checkedAt: '2026-12-21T00:00:00Z',
  };
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.els.get('btn-update-apply').hidden, false);
  vmUi.api.openPluginUpdateModal();
  assert.equal(vmUi.sandbox.activeModalCtx.mode, 'plugin_update');
  assert.equal(vmUi.sandbox.activeModalCtx.expectedVersion, '3.2.0');
  assert.match(vmUi.els.get('pt-modal-wt-info').innerHTML, /512 KB/);
  assert.match(vmUi.els.get('pt-modal-warn').textContent, /rollback/i);

  // Sidecar restart gate: hidden when not drifted, visible on managed Git install when drifted (localized files pill), hidden on dual_install
  vmUi.sandbox.pluginUpdateState = { ok: true, isGitInstall: true, currentVersion: '3.1.0', currentBranch: 'dev' };
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.els.get('btn-update-sidecar-restart').hidden, true);

  vmUi.setMismatch({ kind: 'stale_backend', startedVersion: '3.1.0', diskVersion: '3.1.0', driftSource: 'sidecar', changedFiles: ['lib/db.mjs', 'lib/updater.mjs'] });
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.els.get('btn-update-sidecar-restart').hidden, false);
  vmUi.setLocale('zh-CN');
  vmUi.api.openSidecarRestartModal();
  assert.equal(vmUi.sandbox.activeModalCtx.mode, 'sidecar_restart');
  assert.equal(vmUi.els.get('pt-modal-wt-info').innerHTML.includes('2 个变更文件'), true);
  vmUi.setLocale('en');
  vmUi.api.renderSidecarRestartModalContent();
  assert.equal(vmUi.els.get('pt-modal-confirm').textContent, 'Restart Panel');
  assert.equal(vmUi.els.get('pt-modal-wt-info').innerHTML.includes('2 changed files'), true);

  // Dual install disables sidecar_restart button
  vmUi.setServerInfo({
    startedVersion: '3.1.0',
    installGuard: { status: 'dual_install', hasConflict: true, installs: [] },
  });
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.els.get('btn-update-sidecar-restart').hidden, true);

  // Progress polling state machine uses fetchJsonWithTimeout, handles disconnect grace, and auto-reloads
  vmUi.api.handleUpdateJobAccepted({ ok: true, jobId: 'j1', status: 'preparing', fromVersion: '3.1.0', targetVersion: '3.2.0' });
  assert.equal(vmUi.els.get('update-job-pct').textContent, '15%');
  assert.equal(vmUi.getIntervalCount(), 0, 'Must use self-chaining setTimeout, never setInterval');

  await vmUi.api.pollUpdateJobStatus(); // preparing (15%)
  assert.equal(vmUi.fetchCalls[0].url, '/api/update_job_status');
  assert.equal(vmUi.fetchCalls[0].options.method, 'GET');
  assert.equal(vmUi.fetchCalls[0].opts.timeoutMs, 4000);
  assert.equal(vmUi.els.get('update-job-fill').style.width, '15%');
  await vmUi.api.pollUpdateJobStatus(); // downloading (40%)
  assert.equal(vmUi.els.get('update-job-fill').style.width, '40%');
  await vmUi.api.pollUpdateJobStatus(); // installing (80%)
  assert.equal(vmUi.els.get('update-job-fill').style.width, '80%');
  await vmUi.api.pollUpdateJobStatus(); // transient disconnect inside 35s grace!
  assert.equal(vmUi.els.get('update-job-progress').classList.contains('is-failed'), false);
  await vmUi.api.pollUpdateJobStatus(); // completed + new bootToken -> auto reload
  assert.equal(vmUi.getReloadCalls(), 1);
  vmUi.api.stopUpdateJobPolling();

  // When unsaved drafts exist, do NOT auto-reload; show Refresh Panel button instead!
  const vmDrafts = createM2UiVm({
    unsavedDrafts: true,
    getResponder: async () => ({
      ok: true,
      active: false,
      liveBootToken: 'boot-2',
      job: { jobId: 'j2', status: 'completed', fromVersion: '3.1.0', targetVersion: '3.2.0', bootTokenBefore: 'boot-1', bootTokenAfter: 'boot-2', isTerminal: true },
    }),
  });
  await vmDrafts.api.pollUpdateJobStatus();
  assert.equal(vmDrafts.getReloadCalls(), 0);
  assert.equal(vmDrafts.els.get('btn-update-job-refresh').hidden, false);
  assert.match(vmDrafts.api.formatPluginUpdateApplyError({ errorCode: 'threads_busy_running', runningCount: 2 }), /2 background thread/);
  vmDrafts.api.stopUpdateJobPolling();
});

test('M2 UI R1 hardening: >=35s disconnect timeout, verifying/recoveryPending grace, busy guards, 409 i18n, sidecar_restart action/poll, draft guards & no duplicate err', async () => {
  let fakeNow = 1_000_000;
  let disconnectMode = true;
  const vmHard = createM2UiVm({
    nowFn: () => fakeNow,
    useRealHasUnsavedDrafts: true,
    getResponder: async () => {
      if (disconnectMode) throw new Error('network lost');
      return { ok: true, active: true, job: { jobId: 'j-live', status: 'verifying', isTerminal: false } };
    },
    postResponder: async (url) => {
      if (url === '/api/update_restart') {
        return { ok: true, action: 'unexpected_action', errorCode: 'update_in_progress' };
      }
      return { ok: true };
    },
  });

  // 1. Cross-stage 'verifying' and 'recoveryPending' both enter 35s reconnect grace, then >=35s transitions to failed without duplicating #update-err
  vmHard.api.setJobState({ jobId: 'j-verify', status: 'verifying', isTerminal: false });
  assert.equal(vmHard.api.isUpdateJobActive(), true);

  // Active job gates renderUpdateCard busy controls + blocks manual/auto check, dismiss, and modals
  vmHard.sandbox.pluginUpdateState = {
    ok: true,
    isGitInstall: true,
    currentVersion: '3.1.0',
    hasUpdate: true,
    canApplyUpdate: true,
  };
  vmHard.setMismatch({ kind: 'stale_backend', startedVersion: '3.1.0', diskVersion: '3.1.0', driftSource: 'sidecar', changedFiles: ['lib/db.mjs'] });
  vmHard.api.renderUpdateCard();
  assert.equal(vmHard.els.get('btn-channel-stable').disabled, true);
  assert.equal(vmHard.els.get('btn-channel-dev').disabled, true);
  assert.equal(vmHard.els.get('btn-update-check').disabled, true);
  assert.equal(vmHard.els.get('btn-update-apply').disabled, true);
  assert.equal(vmHard.els.get('btn-update-dismiss').disabled, true);
  assert.equal(vmHard.api.triggerScheduledAutoPluginUpdateCheck(), false);
  await vmHard.api.runManualUpdateCheck('dev');
  await vmHard.api.togglePluginUpdateDismiss();
  vmHard.api.openPluginUpdateModal();
  vmHard.api.openSidecarRestartModal();
  assert.equal(vmHard.sandbox.activeModalCtx, null);
  assert.equal(vmHard.postCalls.length, 0);

  // First disconnect at t=1_000_000 inside 35s grace -> reconnecting
  await vmHard.api.pollUpdateJobStatus();
  assert.equal(vmHard.els.get('update-job-progress').classList.contains('is-failed'), false);
  assert.match(vmHard.els.get('update-job-detail').textContent, /Reconnecting/);

  // Advance >= 35s -> converges to failed and suppresses duplicate #update-err
  fakeNow += 35_001;
  await vmHard.api.pollUpdateJobStatus();
  assert.equal(vmHard.api.getJobState().status, 'failed');
  assert.equal(vmHard.els.get('update-job-progress').classList.contains('is-failed'), true);
  assert.equal(vmHard.els.get('update-job-meta').hidden, false);
  assert.equal(vmHard.els.get('update-err').hidden, true, '#update-err must stay hidden when identical to #update-job-detail');

  // Empty detail + hidden refresh hides .update-job-meta
  vmHard.api.setJobState({ jobId: 'j-empty', status: 'preparing', isTerminal: false });
  vmHard.api.renderUpdateJobProgress();
  assert.equal(vmHard.els.get('update-job-meta').hidden, true);

  // recoveryPending allows reconnect grace while idle onceIfIdle stops immediately on disconnect
  vmHard.api.setJobState(null);
  vmHard.api.setRecoveryPending(true);
  fakeNow += 1000;
  await vmHard.api.pollUpdateJobStatus();
  assert.equal(vmHard.timers.some((t) => !t.cleared), true);
  vmHard.api.stopUpdateJobPolling();
  vmHard.api.setRecoveryPending(false);
  const timerCountBeforeIdle = vmHard.timers.filter((t) => !t.cleared).length;
  await vmHard.api.pollUpdateJobStatus({ onceIfIdle: true });
  assert.equal(vmHard.timers.filter((t) => !t.cleared).length, timerCountBeforeIdle);

  // 2. All 409 error codes across en / zh-CN / zh-TW
  const codeMatrix = [
    { errorCode: 'mcp_busy_inflight', inFlightCount: 2, activeTools: ['manage_tasks'] },
    { errorCode: 'threads_busy_running', runningCount: 3 },
    { errorCode: 'dual_install' },
    { errorCode: 'dual_install_conflict' },
    { errorCode: 'unmanaged_install_path' },
    { errorCode: 'version_changed', expectedVersion: '3.2.0', actualVersion: '3.2.1' },
    { errorCode: 'update_in_progress' },
    { errorCode: 'recovery_pending' },
    { errorCode: 'bundle_unavailable' },
    { errorCode: 'not_git_install' },
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    vmHard.setLocale(loc);
    for (const errPayload of codeMatrix) {
      const msg = vmHard.api.formatPluginUpdateApplyError(errPayload, 'GENERIC_FALLBACK');
      assert.notEqual(msg, 'GENERIC_FALLBACK', `${loc} missing handler for ${errPayload.errorCode}`);
      assert.equal(msg.includes('\u00b7'), false);
    }
  }
  vmHard.setLocale('en');

  // 3. #pt-modal sidecar_restart rejects invalid res.action, preserves errorCode, triggers single poll on update_in_progress, and resets pluginUpdateApplying
  disconnectMode = false;
  const fetchBeforeRestart = vmHard.fetchCalls.length;
  vmHard.sandbox.pluginUpdateState = { ok: true, isGitInstall: true, currentVersion: '3.1.0' };
  vmHard.api.openSidecarRestartModal();
  const restartCtx = vmHard.sandbox.activeModalCtx;
  assert.ok(restartCtx && restartCtx.mode === 'sidecar_restart');
  const submitRes = await vmHard.api.submitSidecarRestartModalForTest(restartCtx);
  assert.equal(submitRes.caught, true);
  assert.equal(vmHard.sandbox.pluginUpdateApplying, false, 'pluginUpdateApplying must reset cleanly after restart failure');
  assert.match(submitRes.pluginUpdateModalErrMsg, /already in progress/i);
  assert.ok(vmHard.fetchCalls.length > fetchBeforeRestart, '409 update_in_progress must trigger pollUpdateJobStatus onceIfIdle');
  vmHard.api.stopUpdateJobPolling();

  // 4. hasUnsavedPanelDrafts() protects memoryDirty/memoryEditorDirty & remoteAccessDirtyByUser
  vmHard.sandbox.settingsDirtyByUser = false;
  assert.equal(vmHard.api.hasUnsavedPanelDrafts(), false);
  vmHard.sandbox.memoryDirty = true;
  assert.equal(vmHard.api.hasUnsavedPanelDrafts(), true);
  vmHard.sandbox.memoryDirty = false;
  vmHard.sandbox.remoteAccessDirtyByUser = true;
  assert.equal(vmHard.api.hasUnsavedPanelDrafts(), true);
  vmHard.sandbox.remoteAccessDirtyByUser = false;
});
