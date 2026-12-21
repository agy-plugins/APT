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

function createM2UiVm({
  getResponder = async () => ({ ok: true, active: false, job: null }),
  postResponder = async () => ({ ok: true }),
  unsavedDrafts = false,
} = {}) {
  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  const checkerSlice = extractSection(
    appSrc,
    '  // ---------- Plugin Version & Update Checker ----------',
    '  // ---------- Boot & Reactive Polling ----------',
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
  const getCalls = [];
  const postCalls = [];

  const I18N_EN = {
    updateApplyingBtn: 'Updating...',
    updateCheckingBtn: 'Checking...',
    updateCheckBtn: 'Check for Updates',
    updateApplyBtn: 'One-Click Update',
    updateSwitchApplyBtn: 'Switch & Update',
    updateReleaseBtn: 'Open GitHub Releases',
    updateCurrentLabel: 'Current',
    updateTargetLabel: 'Target',
    updateChannelLabel: 'Channel',
    updateBranchDetached: 'detached',
    updateInstallRelease: 'Release Package',
    updateBadgeChecking: 'Checking',
    updateBadgeReloadRequired: 'Reload Required',
    updateBadgeDirty: 'Dirty',
    updateBadgeOffline: 'Offline',
    updateBadgeRateLimited: 'Rate Limited',
    updateBadgeDismissed: 'Dismissed',
    updateBadgeAvailable: 'Update Available',
    updateBadgeSwitch: 'Channel Switch',
    updateBadgeUpToDate: 'Up to Date',
    updateBadgeUnchecked: 'Not Checked',
    updateDirtyWarn: (n) => `${n} dirty files`,
    updateNonGitHint: 'Manual release download',
    updateNonGitBundleHint: 'Bundle auto-update ready',
    updateToastApplyErr: 'Update failed',
    updateModalTitle: 'Confirm Plugin Update',
    updateModalConfirm: 'Update',
    updateModalNote: 'Git update note',
    updateModalBundleNote: 'Bundle atomic update with auto rollback',
    updateBundleAssetBadge: (n, s) => (s ? `${n} (${s})` : n),
    updateBehindCommits: (n) => `${n} commits behind`,
    updateJobStagePreparing: 'Preparing...',
    updateJobStageDownloading: 'Downloading...',
    updateJobStageVerifying: 'Verifying...',
    updateJobStageInstalling: 'Installing...',
    updateJobStageRestarting: 'Restarting...',
    updateJobStageRollingBack: 'Rolling back...',
    updateJobStageCompleted: 'Completed',
    updateJobStageRolledBack: 'Rolled back',
    updateJobStageFailed: 'Failed',
    updateJobReconnecting: (s) => `Reconnecting (${s}s)...`,
    updateJobReconnectTimeoutErr: 'Reconnect timed out',
    updateJobDraftsReloadPrompt: 'Drafts saved; click Refresh Panel',
    updateJobStartedToast: 'Job started',
    updateJobRecoveryPendingHint: 'Recovery pending',
    sidecarRestartBtn: 'Hot Restart Panel',
    sidecarRestartBtnTip: 'Restart panel',
    sidecarRestartModalTitle: 'Hot Restart Panel Process',
    sidecarRestartModalConfirm: 'Restart Panel',
    sidecarRestartWorking: 'Restarting...',
    sidecarRestartModalLabel: 'APT Managed Sidecar',
    sidecarRestartModalDesc: 'Controlled restart',
    sidecarRestartStartedToast: 'Restart initiated',
    sidecarRestartErrToast: 'Restart failed',
    updateMcpBusyErr: (c) => `MCP busy (${c})`,
    updateThreadsBusyErr: (c) => `Threads running (${c})`,
    hotReloadMcpBtn: 'Hot Reload MCP',
    hotReloadMcpBusyBtn: 'Reloading...',
    hotReloadMcpTip: 'Reload MCP',
    hotReloadRefreshPanelBtn: 'Refresh Panel',
    hotReloadRefreshPanelTip: 'Refresh',
    hotReloadRefreshConfirmBtn: 'Confirm Reload',
    hotReloadRefreshConfirmTip: 'Confirm',
    hotReloadRefreshConfirmToast: 'Click again',
    updateDismissBtn: 'Dismiss',
    updateUndismissBtn: 'Show',
    updateDismissingBtn: '...',
    fCancel: 'Cancel',
    closeTip: 'Close',
    updateReloadBanner: (v) => `Reload ${v}`,
    updateBackendMismatchBanner: (s, d) => `Mismatch ${s} -> ${d}`,
  };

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

  const sandbox = {
    Date,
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
    L: () => I18N_EN,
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
    settingsDirtyByUser: Boolean(unsavedDrafts),
    hasUnsavedPanelDrafts: () => draftsFlag,
    resetExtraModalBoxes: () => {},
    syncModalConfirmButton: () => {
      if (sandbox.activeModalCtx?.mode === 'sidecar_restart') {
        els.get('pt-modal-confirm').textContent = I18N_EN.sidecarRestartModalConfirm;
      } else if (sandbox.activeModalCtx?.mode === 'plugin_update') {
        els.get('pt-modal-confirm').textContent = I18N_EN.updateModalConfirm;
      }
    },
    renderUpdateStatusNotice: () => {},
    setUpdateCardNotice: () => {},
    clearUpdateCardNotice: () => {},
    clearHotReloadRefreshConfirm: () => {},
    syncSettingsUpdateDot: () => {},
    syncSettingsTabIndicators: () => {},
    getBackendMismatchState: () => backendVersionMismatch,
    selectLocalizedReleaseNotes: () => ({ hasNotes: false }),
    renderReleaseNotesSection: () => false,
    sanitizeGithubReleaseUrl: (u) => String(u || ''),
    inspectServerInfo: (res) => {
      if (res?.serverInfo) lastServerInfoSnapshot = res.serverInfo;
    },
    getApi: async (url, opts) => {
      getCalls.push({ url, opts });
      return getResponder(url, opts);
    },
    postApi: async (url, getFallback, body, opts) => {
      postCalls.push({ url, body, opts });
      return postResponder(url, body, opts);
    },
    API_UPDATE_TIMEOUT_MS: 30_000,
    isPanelHidden: () => false,
    isWindowBlurred: false,
  };
  vm.runInNewContext(
    `${checkerSlice}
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
      setJobState: (v) => { updateJobState = v; },
      setDisconnectAt: (v) => { updateJobDisconnectStartedAt = v; },
    };`,
    sandbox,
  );

  return {
    sandbox,
    els,
    timers,
    getIntervalCount: () => intervalCount,
    getReloadCalls: () => reloadCalls,
    setDrafts: (v) => {
      draftsFlag = Boolean(v);
    },
    setServerInfo: (info) => {
      lastServerInfoSnapshot = info;
    },
    setMismatch: (m) => {
      backendVersionMismatch = m;
    },
    api: sandbox.__m2Api,
    getCalls,
  };
}

test('M2 UI static invariants: theme.css 19 infinite / 0 transition:all / 0 bare --pt-surface, zero U+00B7, symmetric trilingual I18N, zero setInterval added', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal((cssNoComments.match(/transition:\s*all\b/gi) || []).length, 0);
  assert.equal((cssNoComments.match(/var\(--pt-surface\)/g) || []).length, 0);
  // 4-state Style 1 rules exist for .update-job-progress
  assert.match(css, /:root\[data-theme="light"\]\s+\.update-job-progress\.is-running/);
  assert.match(css, /:root\[data-status-tint="off"\]\s+\.update-job-progress/);
  assert.match(css, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.update-job-progress/);

  const html = fs.readFileSync(HTML_PATH, 'utf8');
  assert.ok(html.includes('id="update-job-progress"'));
  assert.ok(html.includes('id="btn-update-sidecar-restart"'));
  assert.ok(html.includes('id="btn-update-job-refresh"'));

  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  const mainSrc = fs.readFileSync(MAIN_MJS_PATH, 'utf8');
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 47;/);
  assert.match(mainSrc, /const SERVER_API_REVISION = 47;/);
  assert.equal(appSrc.includes('\u00b7'), false);
  assert.equal(html.includes('\u00b7'), false);

  // Verify 1:1 I18N keys across en / zh-CN / zh-TW
  const i18nMatch = appSrc.match(/const I18N = (\{[\s\S]*?\n  \});/);
  assert.ok(i18nMatch);
  const i18nObj = vm.runInNewContext(`(${i18nMatch[1]})`, {});
  const enKeys = Object.keys(i18nObj.en).sort();
  const zhCnKeys = Object.keys(i18nObj['zh-CN']).sort();
  const zhTwKeys = Object.keys(i18nObj['zh-TW']).sort();
  assert.deepEqual(zhCnKeys, enKeys);
  assert.deepEqual(zhTwKeys, enKeys);
  // Zero middle dots in any string inside M2 keys
  for (const locale of ['en', 'zh-CN', 'zh-TW']) {
    for (const key of [
      'updateJobStagePreparing',
      'updateModalBundleNote',
      'sidecarRestartBtn',
      'sidecarRestartModalDesc',
    ]) {
      assert.equal(i18nObj[locale][key].includes('\u00b7'), false);
    }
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

  // Sidecar restart gate: hidden when not drifted, visible on managed Git install when drifted, hidden on dual_install
  vmUi.sandbox.pluginUpdateState = { ok: true, isGitInstall: true, currentVersion: '3.1.0', currentBranch: 'dev' };
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.els.get('btn-update-sidecar-restart').hidden, true);

  vmUi.setMismatch({ kind: 'stale_backend', startedVersion: '3.1.0', diskVersion: '3.1.0', driftSource: 'sidecar', changedFiles: ['lib/db.mjs'] });
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.els.get('btn-update-sidecar-restart').hidden, false);
  vmUi.api.openSidecarRestartModal();
  assert.equal(vmUi.sandbox.activeModalCtx.mode, 'sidecar_restart');
  assert.equal(vmUi.els.get('pt-modal-confirm').textContent, 'Restart Panel');

  // Dual install disables sidecar_restart button
  vmUi.setServerInfo({
    startedVersion: '3.1.0',
    installGuard: { status: 'dual_install', hasConflict: true, installs: [] },
  });
  vmUi.api.renderUpdateCard();
  assert.equal(vmUi.els.get('btn-update-sidecar-restart').hidden, true);

  // Progress polling state machine with disconnect grace & reload
  vmUi.api.handleUpdateJobAccepted({ ok: true, jobId: 'j1', status: 'preparing', fromVersion: '3.1.0', targetVersion: '3.2.0' });
  assert.equal(vmUi.els.get('update-job-pct').textContent, '15%');
  assert.equal(vmUi.getIntervalCount(), 0, 'Must use self-chaining setTimeout, never setInterval');

  await vmUi.api.pollUpdateJobStatus(); // preparing (15%)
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
  assert.match(vmDrafts.api.formatPluginUpdateApplyError({ errorCode: 'threads_busy_running', runningCount: 2 }), /Threads running \(2\)/);
  vmDrafts.api.stopUpdateJobPolling();
});
