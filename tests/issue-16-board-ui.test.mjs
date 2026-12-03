import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');

function loadAppJsLf() {
  return readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
}

function extractI18nSource(appJsLf) {
  const start = appJsLf.indexOf('const I18N = {');
  assert.ok(start > 0, 'Expected const I18N in app.js');
  const end = appJsLf.indexOf('\n  };\n', start);
  assert.ok(end > start, 'Expected closing of const I18N in app.js');
  return appJsLf.slice(start, end + 5);
}

function extractFunctionSource(appJsLf, fnName) {
  let start = appJsLf.indexOf(`async function ${fnName}(`);
  if (start === -1) start = appJsLf.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `Expected ${fnName} in app.js`);
  const bodyStart = appJsLf.indexOf('{', appJsLf.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Expected body of ${fnName}`);
  let depth = 0;
  for (let i = bodyStart; i < appJsLf.length; i++) {
    const ch = appJsLf[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return appJsLf.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function createMockElement(id = '') {
  const classes = new Set();
  const attrs = {};
  let _innerHTML = '';
  const el = {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    placeholder: '',
    title: '',
    textContent: '',
    className: '',
    dataset: {},
    attrs,
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(val) {
      _innerHTML = String(val ?? '');
      el.textContent = _innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    getAttribute: (k) => attrs[k],
    focus: () => {},
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  return el;
}

test('Issue #16 (1): #goal-sub renders semantic status chips with tabular numerals and clean empty state across 3 locales', () => {
  const appJsLf = loadAppJsLf();
  const elements = new Map();
  const doc = {
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, createMockElement(id));
      return elements.get(id);
    },
  };

  const fnNames = [
    'renderGoalSummary',
    'stripCoordinatorPrefix',
    'resolveBoardHeaderDisplay',
    'renderRunningCard',
    'renderTasksCard',
    'renderTasksProgressRingSvg',
    'renderO2ThreadsSection',
    'renderBoard',
  ];
  const fnsCode = fnNames.map((fn) => extractFunctionSource(appJsLf, fn)).join('\n');

  const sandbox = {
    document: doc,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
  };

  vm.runInNewContext(
    `
    ${extractI18nSource(appJsLf)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const ICONS = { chevronUp: '', chevronDown: '', chevronRight: '', check: '', doneCheck: '', archCheck: '', rowSpinner: '', waitAlert: '' };
    let lastSnap = null;
    let cachedThreads = [];
    let lastHasGitRepo = true;
    let dispatchThreadMode = 'worktree';
    let sortMode = 'priority';
    let openThreadId = '';
    let workspace = '/repo';
    let memorySnapshot = { topics: [] };
    let tasksCardCollapsed = false;
    const updateCoordinatorControls = () => {};
    const renderBoardWatchdogChip = () => {};
    const populateDispatchModelSelect = () => {};
    const renderDecisionsPanel = () => {};
    const bindOverviewEvents = () => {};
    const renderSwarmRow = () => '';
    const renderO2ThreadCard = () => '';
    const renderWorktreeCard = () => '';
    const copyText = () => {};
    const popoutThreadToMain = () => {};
    const openThreadDrawer = () => {};
    ${fnsCode}
    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      renderGoalSummary,
      renderBoard,
    };
  `,
    sandbox,
  );

  const goalSub = doc.getElementById('goal-sub');

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    sandbox.api.setLocale(loc);

    // Mixed active buckets -> 3 semantic chips, zero ASCII pipes, zero middle dots
    sandbox.api.renderBoard({
      projectName: 'Demo',
      coordinator: { conversationId: 'conv-coord', title: '[Coordinator] Demo' },
      threads: [
        { threadId: 'thr-001', bucket: 'waiting', archived: false },
        { threadId: 'thr-002', bucket: 'working', archived: false },
        { threadId: 'thr-003', bucket: 'working', archived: false },
        { threadId: 'thr-004', bucket: 'idle', archived: false },
      ],
    });
    assert.equal(goalSub.classList.contains('is-empty'), false);
    assert.match(goalSub.innerHTML, /class="goal-stat-chip is-waiting" data-stat="waiting"/);
    assert.match(goalSub.innerHTML, /class="goal-stat-chip is-working" data-stat="working"/);
    assert.match(goalSub.innerHTML, /class="goal-stat-chip is-idle" data-stat="idle"/);
    assert.match(goalSub.innerHTML, /<span class="goal-stat-dot" aria-hidden="true"><\/span>/);
    assert.match(goalSub.innerHTML, /<span class="goal-stat-num">1<\/span>/);
    assert.match(goalSub.innerHTML, /<span class="goal-stat-num">2<\/span>/);
    assert.equal(goalSub.innerHTML.includes(' | '), false);
    assert.equal(goalSub.innerHTML.includes('\u00B7'), false);
    assert.equal(goalSub.attrs['aria-label'].includes(' | '), false);
    assert.equal(goalSub.attrs['aria-label'].includes('\u00B7'), false);

    // Partial buckets (only working > 0) -> only working chip rendered
    const partial = sandbox.api.renderGoalSummary(0, 3, 0);
    assert.equal(partial.isEmpty, false);
    assert.match(partial.html, /is-working/);
    assert.doesNotMatch(partial.html, /is-waiting|is-idle|goal-sub-empty/);

    // Empty buckets (0, 0, 0) -> clean low-contrast text without pill chips
    sandbox.api.renderBoard({
      projectName: 'Demo',
      coordinator: { conversationId: 'conv-coord', title: '[Coordinator] Demo' },
      threads: [],
    });
    assert.equal(goalSub.classList.contains('is-empty'), true);
    assert.match(goalSub.innerHTML, /class="goal-sub-empty"/);
    assert.doesNotMatch(goalSub.innerHTML, /goal-stat-chip/);
    assert.equal(goalSub.textContent, sandbox.api.I18N[loc].triageStats.empty);
  }
});

test('Issue #16 (2): structured inline subtitles (.qrow-sub & .o2-thn) eliminate ASCII pipes, preserve truncation & hierarchy', () => {
  const appJsLf = loadAppJsLf();
  const fnNames = [
    'normalizeActivityText',
    'formatToolLabel',
    'cleanGoalSnippet',
    'computeInlineSubtitleParts',
    'computeInlineSubtitle',
    'renderInlineSubtitleHtml',
    'renderSwarmRow',
    'renderO2ThreadCard',
  ];
  const fnsCode = fnNames.map((fn) => extractFunctionSource(appJsLf, fn)).join('\n');

  const sandbox = {
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
  };

  vm.runInNewContext(
    `
    ${extractI18nSource(appJsLf)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const ICONS = { doneCheck: '', archCheck: '', rowSpinner: '', waitAlert: '', check: '', popout: '', chevronRight: '' };
    const serverCapabilities = new Set(['watchdog_patrol']);
    const wdBusyThreadIds = new Set();
    const lastSnap = { watchdog: { defaultSnoozeMin: 30 } };
    const getActiveMainWorkerConvId = () => '';
    const relTime = () => '4m';
    const renderSegmentedMbar = () => '';
    const renderThreadUsageRow = () => '';
    const formatModelDisplay = (m) => m || 'Gemini Pro';
    const isThreadCardOpen = () => true;
    ${fnsCode}
    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      computeInlineSubtitleParts,
      computeInlineSubtitle,
      renderInlineSubtitleHtml,
      renderSwarmRow,
      renderO2ThreadCard,
    };
  `,
    sandbox,
  );

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    sandbox.api.setLocale(loc);
    const t = sandbox.api.I18N[loc];

    // 1. Waiting review -> primary status + muted hint fragments
    const reviewTh = {
      threadId: 'thr-001',
      localId: 'thr-001',
      title: 'Review UI polish',
      bucket: 'waiting',
      waitingReason: 'review',
    };
    const reviewParts = sandbox.api.computeInlineSubtitleParts(reviewTh);
    assert.deepEqual(
      Array.from(reviewParts, (p) => p.kind),
      ['primary', 'hint'],
    );
    const reviewHtml = sandbox.api.renderInlineSubtitleHtml(reviewTh);
    assert.match(reviewHtml, /class="sub-frag is-primary"/);
    assert.match(reviewHtml, /class="sub-frag is-hint"/);
    assert.equal(reviewHtml.includes(' | '), false);
    assert.equal(reviewHtml.includes('\u00B7'), false);
    const reviewText = sandbox.api.computeInlineSubtitle(reviewTh);
    assert.equal(reviewText, t.subWaitingReview);
    assert.equal(reviewText.includes(' | '), false);

    // 2. Waiting confirm -> status-warn
    const confirmParts = sandbox.api.computeInlineSubtitleParts({
      threadId: 'thr-002',
      bucket: 'waiting',
      waitingReason: 'confirm',
    });
    assert.equal(confirmParts[0].kind, 'status-warn');

    // 3. Working -> activity (including fallback when focus activeToolObj target is empty)
    const emptyToolParts = sandbox.api.computeInlineSubtitleParts({
      threadId: 'thr-003',
      bucket: 'working',
      activeToolObj: { category: 'focus', target: '' },
    });
    assert.equal(emptyToolParts[0].kind, 'activity');
    assert.equal(emptyToolParts[0].text, t.subWorkingDefault);

    // 4. Idle git combinations: branch + synced, commits + branch, cherry-pick + dirty, etc.
    const longBranch = 'thread/thr-142-extremely-long-branch-name-for-ellipsis-protection-check';
    const cases = [
      {
        th: { bucket: 'idle', branch: longBranch, git: { aheadCount: 2, dirtyCount: 1, merged: false } },
        kinds: ['commits', 'dirty'],
      },
      {
        th: { bucket: 'idle', branch: longBranch, git: { aheadCount: 2, dirtyCount: 0, merged: false } },
        kinds: ['commits', 'branch'],
      },
      {
        th: { bucket: 'idle', branch: longBranch, git: { aheadCount: 0, dirtyCount: 3, merged: true, mergeMethod: 'cherry-pick' } },
        kinds: ['cherry', 'dirty'],
      },
      {
        th: { bucket: 'idle', branch: longBranch, git: { aheadCount: 0, dirtyCount: 3, merged: true } },
        kinds: ['dirty', 'branch'],
      },
      {
        th: { bucket: 'idle', branch: longBranch, git: { aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: 'cherry-pick' } },
        kinds: ['cherry', 'branch'],
      },
      {
        th: { bucket: 'idle', branch: longBranch, pushedToCoordinatorAt: '2026-11-29T00:00:00Z' },
        kinds: ['branch', 'synced'],
      },
      {
        th: { bucket: 'idle', pushedToCoordinatorAt: '2026-11-29T00:00:00Z' },
        kinds: ['synced'],
      },
      {
        th: { bucket: 'idle', branch: longBranch },
        kinds: ['branch'],
      },
      {
        th: { bucket: 'idle' },
        kinds: ['ready'],
      },
    ];

    for (const c of cases) {
      const parts = sandbox.api.computeInlineSubtitleParts(c.th);
      assert.deepEqual(Array.from(parts, (p) => p.kind), c.kinds);
      const html = sandbox.api.renderInlineSubtitleHtml(c.th);
      const text = sandbox.api.computeInlineSubtitle(c.th);
      assert.equal(html.includes(' | '), false, `${loc} subtitle html must not contain ASCII pipe`);
      assert.equal(html.includes('\u00B7'), false, `${loc} subtitle html must not contain middle dot`);
      assert.equal(text.includes(' | '), false, `${loc} subtitle text must not contain ASCII pipe`);
      assert.equal(text.includes('\u00B7'), false, `${loc} subtitle text must not contain middle dot`);
      if (c.kinds.includes('branch')) {
        assert.match(html, new RegExp(`class="sub-frag is-branch" title="${longBranch}"`));
        assert.match(html, /<span class="sub-frag-text">/);
      }
    }

    // 5. renderSwarmRow & renderO2ThreadCard integration
    const cardSample = {
      threadId: 'thr-142',
      localId: 'thr-142',
      title: 'Beautify board UI',
      bucket: 'idle',
      branch: longBranch,
      pushedToCoordinatorAt: '2026-11-29T00:00:00Z',
    };
    const rowHtml = sandbox.api.renderSwarmRow(cardSample);
    assert.match(rowHtml, /class="qrow-sub" aria-label="/);
    assert.match(rowHtml, /class="sub-frag is-branch"/);
    assert.match(rowHtml, /class="sub-frag is-synced"/);
    assert.equal(rowHtml.includes(' | '), false);
    assert.equal(rowHtml.includes('\u00B7'), false);

    const o2Html = sandbox.api.renderO2ThreadCard(cardSample);
    assert.match(o2Html, /class="o2-thn"><span>/);
    assert.match(o2Html, /class="o2-thn-val" aria-label="/);
    assert.match(o2Html, /class="sub-frag is-branch"/);
    assert.match(o2Html, /class="sub-frag is-synced"/);
    assert.equal(o2Html.includes(' | '), false);
    assert.equal(o2Html.includes('\u00B7'), false);
  }
});

test('Issue #16 (3): #wd-settings-meta renders structured items and highlights stalledCount > 0 across 3 locales', () => {
  const appJsLf = loadAppJsLf();
  const elements = new Map();
  const doc = {
    activeElement: null,
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, createMockElement(id));
      return elements.get(id);
    },
  };
  const wdDefaultsStart = appJsLf.indexOf('  const WD_DEFAULT_VALS = {');
  const wdDefaultsEnd = appJsLf.indexOf('\n  };\n', wdDefaultsStart);

  const sandbox = {
    document: doc,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
  };

  vm.runInNewContext(
    `
    ${extractI18nSource(appJsLf)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    ${appJsLf.slice(wdDefaultsStart, wdDefaultsEnd + 5)}
    ${extractFunctionSource(appJsLf, 'formatWatchdogPatrolTime')}
    ${extractFunctionSource(appJsLf, 'getWatchdogEffectiveForSettings')}
    ${extractFunctionSource(appJsLf, 'syncWatchdogEnabledButtons')}
    ${extractFunctionSource(appJsLf, 'renderWatchdogSettingsMeta')}
    ${extractFunctionSource(appJsLf, 'renderWatchdogSettingsCard')}
    const elWdCard = document.getElementById('settings-watchdog-card');
    const elWdStatusBadge = document.getElementById('wd-status-badge');
    const elBtnWdEnabledInherit = document.getElementById('btn-wd-enabled-inherit');
    const elBtnWdEnabledOn = document.getElementById('btn-wd-enabled-on');
    const elBtnWdEnabledOff = document.getElementById('btn-wd-enabled-off');
    const elSetWdInterval = document.getElementById('set-wd-interval');
    const elSetWdStall = document.getElementById('set-wd-stall');
    const elSetWdBgTask = document.getElementById('set-wd-bgtask');
    const elSetWdMismatch = document.getElementById('set-wd-mismatch');
    const elSetWdCooldown = document.getElementById('set-wd-cooldown');
    const elSetWdEscalated = document.getElementById('set-wd-escalated');
    const elWdUnsupportedHint = document.getElementById('wd-unsupported-hint');
    const elWdSettingsMeta = document.getElementById('wd-settings-meta');
    const elBtnWdSave = document.getElementById('btn-wd-save');
    const elBtnWdReset = document.getElementById('btn-wd-reset');
    const elBtnWdPatrolNow = document.getElementById('btn-wd-patrol-now');
    let serverCapabilities = new Set(['watchdog_patrol']);
    const supportsWatchdogPatrol = () => serverCapabilities.has('watchdog_patrol');
    const isWatchdogInputFocused = () => false;
    let wdPatrolling = false;
    let wdSaving = false;
    let wdDirtyByUser = false;
    let wdDraftEnabled = 'true';
    let settingsScope = 'global';
    let activeScopeKey = '/repo';
    let loadedSettingsData = {
      effective: {
        watchdog: { ...WD_DEFAULT_VALS, source: 'global', hasProjectOverride: false, global: { ...WD_DEFAULT_VALS }, project: {} },
      },
    };
    let lastSnap = null;
    this.api = {
      setLocale: (loc) => { curLocale = loc; },
      setLastSnap: (s) => { lastSnap = s; },
      renderWatchdogSettingsCard,
      renderWatchdogSettingsMeta,
    };
  `,
    sandbox,
  );

  const metaEl = doc.getElementById('wd-settings-meta');

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    sandbox.api.setLocale(loc);

    sandbox.api.setLastSnap({
      coordinator: { conversationId: 'conv-c' },
      watchdog: { enabled: true, patrolIntervalSec: 30, lastPatrolAt: '', stalledCount: 0 },
    });
    sandbox.api.renderWatchdogSettingsCard(false);
    assert.match(metaEl.innerHTML, /data-meta="source"/);
    assert.match(metaEl.innerHTML, /data-meta="interval"/);
    assert.match(metaEl.innerHTML, /data-meta="patrol"/);
    assert.doesNotMatch(metaEl.innerHTML, /is-stalled/);
    assert.equal(metaEl.innerHTML.includes(' | '), false);
    assert.equal(metaEl.innerHTML.includes('\u00B7'), false);

    sandbox.api.setLastSnap({
      coordinator: { conversationId: 'conv-c' },
      watchdog: { enabled: true, patrolIntervalSec: 30, lastPatrolAt: '', stalledCount: 2 },
    });
    sandbox.api.renderWatchdogSettingsCard(false);
    assert.match(metaEl.innerHTML, /class="wd-meta-item is-stalled" data-meta="stalled"/);
    assert.match(metaEl.innerHTML, /class="wd-meta-dot"/);
    assert.equal(metaEl.innerHTML.includes(' | '), false);
    assert.equal(metaEl.innerHTML.includes('\u00B7'), false);
    assert.equal(metaEl.attrs['aria-label'].includes(' | '), false);
  }
});

test('Issue #16 (4): archive modal cherry-pick pills, full I18N pipe/middle-dot audit, CSS responsive & theme tokens, and LF endings', () => {
  const appJsLf = loadAppJsLf();
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8').replace(/\r\n/g, '\n');

  // 1. Archive modal cherry-pick splits into 2 independent .wt-pill capsules
  const elements = new Map();
  const doc = {
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, createMockElement(id));
      return elements.get(id);
    },
  };
  const modalSandbox = {
    document: doc,
    Number,
    String,
    Boolean,
  };
  vm.runInNewContext(
    `
    ${extractI18nSource(appJsLf)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const ICONS = { branch: '<svg></svg>' };
    let activeModalCtx = null;
    const elModalRebindBox = document.getElementById('pt-modal-rebind-box');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
    const elLblModalRemoveWt = document.getElementById('lbl-modal-remove-wt');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalDelBranch = document.getElementById('pt-modal-del-branch');
    const elLblModalDelBranch = document.getElementById('lbl-modal-del-branch');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalForceWt = document.getElementById('pt-modal-force-wt');
    const elLblModalForceWt = document.getElementById('lbl-modal-force-wt');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const syncModalConfirmButton = () => {};
    ${extractFunctionSource(appJsLf, 'openWorktreeModal')}
    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      openWorktreeModal,
    };
  `,
    modalSandbox,
  );

  const modalWtInfo = doc.getElementById('pt-modal-wt-info');
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    modalSandbox.api.setLocale(loc);
    const t = modalSandbox.api.I18N[loc];
    modalSandbox.api.openWorktreeModal({
      mode: 'archive',
      thread: {
        threadId: 'thr-142',
        localId: 'thr-142',
        title: 'Cherry-picked task',
        branch: 'thread/thr-142-cherry',
        worktreePath: '/tmp/wt/thr-142',
        git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true, mergeMethod: 'cherry-pick' },
      },
    });
    assert.ok(modalWtInfo.innerHTML.includes(`<span class="wt-pill">${t.wtClean}</span>`));
    assert.ok(modalWtInfo.innerHTML.includes(`<span class="wt-pill">${t.wtCherryPicked}</span>`));
    assert.equal(modalWtInfo.innerHTML.includes(' | '), false);
    assert.equal(modalWtInfo.innerHTML.includes('\u00B7'), false);
  }

  // 2. Full I18N audit across all 3 locales: zero U+00B7 anywhere and zero ' | ' outside native usageDetailTip
  const i18n = modalSandbox.api.I18N;
  const sampleFnArgs = {
    rebindModalMigratePill: [2],
    rebindSuccessToast: [1],
    triageSummary: [1, 2, 3],
    tasksHdrHtml: [2, 5],
    waitingChip: [2],
    subheadWaiting: [1],
    subheadCompleted: [2],
    subheadRecent: [3],
    subheadArchived: [4],
    subCommits: [2],
    subDirty: [3],
    fmtDuration: [1, 20],
    workedFor: ['1m'],
    thoughtFor: ['20s'],
    stepsUnit: [4],
    archivedWtErrToast: ['locked'],
    modalWarnDirtyUnmerged: [1, 2],
    fModeHintWorktree: ['Gemini Pro'],
    fModeHintReadOnly: ['Gemini Flash'],
    fModeHintReview: ['Claude'],
    agoTime: [3, 'm'],
    popoutTitle: ['thr-142'],
    msgCount: [5],
    errSend: ['timeout'],
    memSizeBadge: [30, 1.5],
    memSizeBadgeWarn: [65, 4.5],
    memBudgetWarnText: [65, 'legacy', 4.5],
    memMigrateBadge: [80, 5.2],
    memTopicsCount: [6],
    memTopicStats: [12, 0.8],
    settingsDescProject: ['Demo'],
    decisionCardCount: [2],
    decisionAutoMergeTitle: ['thr-142'],
    decisionAutoMergeSummary: ['thr-142', 'branch', 2],
    decisionAutoArchiveTitle: ['thr-142'],
    decisionAutoArchiveSummary: ['thr-142', 'branch'],
    decisionAutoStallTitle: ['thr-142'],
    decisionAutoStallSummary: ['thr-142', '10m'],
    wdPatrolStalledBtn: [2],
    wdPatrolTip: [true, '10:00:00', 30, 10],
    wdPatrolOkToast: [2, 1],
    wdStallDetail: ['10m', true],
    wdSnoozeDetail: ['20m'],
    wdSnoozeBtn: [30],
    wdSnoozedToast: [30],
    wdEnabledFollow: ['Enabled'],
    wdDescProject: ['Demo'],
    wdMetaLine: ['Global defaults', '10:00:00', 1, 30],
  };

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18n[loc];
    for (const [key, val] of Object.entries(dict)) {
      if (typeof val === 'string') {
        assert.equal(val.includes('\u00B7'), false, `${loc}.${key} must not contain U+00B7`);
        assert.equal(val.includes(' | '), false, `${loc}.${key} must not contain ASCII pipe`);
      } else if (typeof val === 'function') {
        const args = sampleFnArgs[key];
        if (!args) continue;
        const out = String(val(...args));
        assert.equal(out.includes('\u00B7'), false, `${loc}.${key}() must not contain U+00B7`);
        if (key !== 'usageDetailTip') {
          assert.equal(out.includes(' | '), false, `${loc}.${key}() must not contain ASCII pipe`);
        }
      }
    }
  }

  // 3. CSS & HTML & JS static contracts for Issue #16
  for (const [name, content] of [
    ['app.js', appJsLf],
    ['theme.css', themeCss],
    ['index.html', indexHtml],
  ]) {
    assert.equal(content.includes('\u00B7'), false, `${name} must contain zero U+00B7 middle dots`);
  }
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJsLf), false);
  assert.match(appJsLf, /const EXPECTED_SERVER_API_REVISION = 24;/);

  // Semantic goal chips & light theme & tabular-nums
  assert.match(themeCss, /\.goal-stat-chip\.is-waiting\b/);
  assert.match(themeCss, /\.goal-stat-chip\.is-working\b/);
  assert.match(themeCss, /\.goal-stat-chip\.is-idle\b/);
  assert.match(themeCss, /:root\[data-theme="light"\] \.goal-stat-chip\.is-waiting/);
  assert.match(themeCss, /\.goal-stat-num\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);

  // Structured subtitle fragments, hairline separator, mono branch truncation
  assert.match(themeCss, /\.sub-frag\s*\+\s*\.sub-frag::before/);
  assert.match(themeCss, /\.sub-frag\.is-branch\s*\{[^}]*font-family:\s*var\(--pt-mono\);/);
  assert.match(themeCss, /\.sub-frag-text\s*\{[^}]*text-overflow:\s*ellipsis;/);
  assert.match(themeCss, /\.qrow-sub\s*\{[^}]*min-width:\s*0;/);
  assert.match(themeCss, /\.o2-thn\s*\{[^}]*display:\s*flex;/);

  // Watchdog meta flex wrap, stalled highlight & responsive media query
  assert.match(themeCss, /\.wd-status-meta\s*\{[^}]*flex-wrap:\s*wrap;/);
  assert.match(themeCss, /\.wd-meta-item\.is-stalled\b/);
  assert.match(themeCss, /:root\[data-theme="light"\] \.wd-meta-item\.is-stalled/);
  assert.match(themeCss, /@media\s*\(max-width:\s*400px\)/);

  // 4. Strict LF check on modified/added .mjs test files
  for (const rel of [
    'tests/issue-16-board-ui.test.mjs',
    'tests/project-scope-seq.test.mjs',
    'tests/ui-time-and-polish.test.mjs',
    'tests/watchdog.test.mjs',
  ]) {
    const buf = readFileSync(join(REPO_ROOT, rel));
    assert.equal(buf.includes(Buffer.from('\r')), false, `${rel} must use strict LF line endings`);
  }
});
