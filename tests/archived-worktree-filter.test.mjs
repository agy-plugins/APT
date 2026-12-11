import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { getDbPerfStats, resetDbPerfStats } from '../lib/db.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  cleanupThreadWorktree,
  getStorePerfCounters,
  hasPendingCleanupWorktree as storeHasPendingCleanupWorktree,
  inspectWorktreeGit,
  loadRegistry,
  normalizeKey,
  resetStorePerfCaches,
  saveRegistry,
  syncThreads,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const STORE_MJS_PATH = join(REPO_ROOT, 'lib', 'store.mjs');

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

function createTempEnv(t, prefix = 'pt-arch-filter-') {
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
    'ANTIGRAVITY_AGENTAPI_EXE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  resetLsEndpointCache();
  resetModelConfigCache();
  resetStorePerfCaches();
  resetTranscriptCaches();

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetStorePerfCaches();
    resetTranscriptCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(repoDir, initialBranch = 'main') {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', initialBranch], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

function startMockLs(t, { runStates = {} } = {}) {
  const getConvCalls = new Map();
  const genMetaCalls = new Map();

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const cid = String(payload.conversationId || '');
        getConvCalls.set(cid, (getConvCalls.get(cid) || 0) + 1);
        res.end(
          JSON.stringify({
            conversation: {
              id: cid,
              state: {
                runState: runStates[cid] || 'RUN_STATE_IDLE',
                updateTime: '2026-11-29T00:10:00Z',
              },
              annotations: { archived: false },
            },
          }),
        );
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
        const cid = String(payload.cascadeId || '');
        genMetaCalls.set(cid, (genMetaCalls.get(cid) || 0) + 1);
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      process.env.ANTIGRAVITY_LS_ADDRESS = address;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-arch-filter';
      resetLsEndpointCache();
      t.after(() => new Promise((r) => server.close(r)));
      resolveListen({ getConvCalls, genMetaCalls });
    });
  });
}

function createInteractiveMockElement(id = '', tag = 'div', ownerDoc = null) {
  const classes = new Set();
  const attrs = {};
  const listeners = new Map();
  let _innerHTML = '';
  const el = {
    id,
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    value: '',
    title: '',
    textContent: '',
    className: '',
    dataset: {},
    attrs,
    children: [],
    parentElement: null,
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(val) {
      _innerHTML = String(val ?? '');
      el.textContent = _innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      el._parsedButtons = [];
      const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
      let m;
      while ((m = btnRe.exec(_innerHTML))) {
        const rawAttrs = m[1];
        const btnEl = createInteractiveMockElement('', 'button', ownerDoc);
        const attrRe = /([a-z0-9-]+)="([^"]*)"/gi;
        let am;
        while ((am = attrRe.exec(rawAttrs))) {
          const k = am[1];
          const v = am[2];
          btnEl.attrs[k] = v;
          if (k === 'id') btnEl.id = v;
          else if (k === 'class') {
            btnEl.className = v;
            v.split(/\s+/).filter(Boolean).forEach((c) => btnEl.classList.add(c));
          } else if (k.startsWith('data-')) {
            const camel = k
              .slice(5)
              .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            btnEl.dataset[camel] = v;
          }
        }
        btnEl.innerHTML = m[2];
        btnEl.parentElement = el;
        el._parsedButtons.push(btnEl);
      }
    },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) =>
        force === undefined
          ? classes.has(c)
            ? (classes.delete(c), false)
            : (classes.add(c), true)
          : force
            ? (classes.add(c), true)
            : (classes.delete(c), false),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    getAttribute: (k) => attrs[k],
    focus: () => {
      if (ownerDoc) ownerDoc.activeElement = el;
    },
    closest: (selector) => {
      const mBtn = selector.match(/^button\[data-([a-z-]+)\]$/);
      if (mBtn && el.tagName === 'BUTTON') {
        const camel = mBtn[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (el.dataset[camel] !== undefined) return el;
      }
      if (el.parentElement) return el.parentElement.closest(selector);
      return null;
    },
    querySelectorAll: (selector) => {
      if (selector === 'button[data-arch-filter]') {
        return el.children.filter((c) => c.dataset?.archFilter !== undefined);
      }
      const mAct = selector.match(/^button\[data-action="([^"]+)"\]$/);
      if (mAct) {
        return (el._parsedButtons || []).filter((b) => b.dataset.action === mAct[1]);
      }
      return [];
    },
    querySelector: (selector) => {
      if (selector.startsWith('#') && ownerDoc) {
        return ownerDoc.getElementById(selector.slice(1));
      }
      return el.querySelectorAll(selector)[0] || null;
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: (ev) => {
      const eventObj = {
        type: ev.type,
        key: ev.key || '',
        target: ev.target || el,
        currentTarget: el,
        stopPropagation: () => {},
        preventDefault: () => {},
      };
      for (const fn of listeners.get(ev.type) || []) {
        fn(eventObj);
      }
      if (el.parentElement && ev.bubbles !== false) {
        el.parentElement.dispatchEvent({ ...eventObj, currentTarget: el.parentElement });
      }
    },
    click: () => {
      el.dispatchEvent({ type: 'click', target: el, bubbles: true });
    },
  };
  return el;
}

function createFrontendSandbox(
  appJsLf,
  { withStaticArchiveDom = true, initialLocale = 'zh-CN', initialStorage = {} } = {},
) {
  const storageMap = new Map(Object.entries(initialStorage || {}));
  const elements = new Map();
  const doc = {
    activeElement: null,
    documentElement: { lang: initialLocale },
    getElementById: (id) => {
      if (
        !withStaticArchiveDom &&
        [
          'archived-card',
          'archived-empty',
          'archived-subhead',
          'btn-archived-threads-toggle',
          'archived-card-title',
          'archived-card-count',
          'archived-filter-bar',
          'btn-arch-filter-all',
          'btn-arch-filter-wt',
          'lbl-arch-filter-all',
          'lbl-arch-filter-wt',
          'cnt-arch-pending-wt',
        ].includes(id)
      ) {
        return null;
      }
      if (!elements.has(id)) {
        elements.set(id, createInteractiveMockElement(id, id.startsWith('btn-') ? 'button' : 'div', doc));
      }
      return elements.get(id);
    },
  };

  if (withStaticArchiveDom) {
    const toggleBtn = doc.getElementById('btn-archived-threads-toggle');
    const subhead = doc.getElementById('archived-subhead');
    const cardTitle = doc.getElementById('archived-card-title');
    const cardCount = doc.getElementById('archived-card-count');
    toggleBtn.setAttribute('aria-expanded', 'true');
    subhead.parentElement = toggleBtn;
    cardTitle.parentElement = subhead;
    cardCount.parentElement = subhead;
    toggleBtn.children.push(subhead);
    subhead.children.push(cardTitle, cardCount);
    subhead.contains = (node) => node === cardTitle || node === cardCount;
    Object.defineProperty(subhead, 'textContent', {
      get: () => `${cardTitle.textContent} ${cardCount.textContent}`.trim(),
      set: (val) => {
        cardTitle.textContent = String(val ?? '');
        cardCount.textContent = '';
      },
      configurable: true,
    });

    const filterBar = doc.getElementById('archived-filter-bar');
    const btnAll = doc.getElementById('btn-arch-filter-all');
    const btnWt = doc.getElementById('btn-arch-filter-wt');
    const lblAll = doc.getElementById('lbl-arch-filter-all');
    const lblWt = doc.getElementById('lbl-arch-filter-wt');
    const cntWt = doc.getElementById('cnt-arch-pending-wt');
    btnAll.dataset.archFilter = 'all';
    btnWt.dataset.archFilter = 'pending_worktree';
    btnAll.parentElement = filterBar;
    btnWt.parentElement = filterBar;
    lblAll.parentElement = btnAll;
    lblWt.parentElement = btnWt;
    cntWt.parentElement = btnWt;
    filterBar.children.push(btnAll, btnWt);
  }

  const fnNames = [
    'getSafeLocalStorage',
    'readArchivedThreadsCollapsedPref',
    'writeArchivedThreadsCollapsedPref',
    'hasPendingCleanupWorktree',
    'filterArchivedThreads',
    'syncArchivedThreadsCollapsedUi',
    'setArchivedThreadsCollapsed',
    'syncArchivedFilterBar',
    'bindArchivedFilterEvents',
    'setArchivedFilterMode',
    'setArchivedTaskFilter',
    'renderArchivedPane',
    'buildArchivedRenderKey',
    'resetScopeOnWorkspaceChange',
    'applyLocale',
    'normalizeActivityText',
    'formatToolLabel',
    'cleanGoalSnippet',
    'computeInlineSubtitleParts',
    'computeInlineSubtitle',
    'renderInlineSubtitleHtml',
    'renderSwarmRow',
    'renderGoalSummary',
    'stripCoordinatorPrefix',
    'resolveBoardHeaderDisplay',
    'renderRunningCard',
    'renderTasksCard',
    'renderTasksProgressRingSvg',
    'renderO2ThreadsSection',
    'bindOverviewEvents',
    'renderBoard',
    'requestCleanWorktree',
  ];
  const fnsCode = fnNames.map((fn) => extractFunctionSource(appJsLf, fn)).join('\n');

  const cleanCalls = [];
  const boardRenderCalls = [];
  let fetchStub = async () => ({ ok: true, json: async () => ({}) });

  const sandbox = {
    document: doc,
    localStorage: {
      getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
      setItem: (k, v) => storageMap.set(String(k), String(v)),
      removeItem: (k) => storageMap.delete(String(k)),
    },
    window: { innerWidth: 320, innerHeight: 800 },
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    JSON,
    URLSearchParams,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };

  const refreshBoardStart = appJsLf.indexOf('async function refreshBoard(');
  const refreshBoardFn = extractFunctionSource(appJsLf, 'refreshBoard');
  assert.ok(refreshBoardStart > 0 && refreshBoardFn);

  vm.runInNewContext(
    `
    ${extractI18nSource(appJsLf)}
    const EXPECTED_SERVER_API_REVISION = 24;
    const API_READ_TIMEOUT_MS = 10000;
    const ARCHIVED_THREADS_COLLAPSED_STORAGE_KEY = 'pt_archived_threads_collapsed';
    let curLocale = ${JSON.stringify(initialLocale)};
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const ICONS = { chevronUp: '', chevronDown: '', chevronRight: '', check: '', doneCheck: '', archCheck: '', rowSpinner: '', waitAlert: '', popout: '', branch: '' };

    let workspace = '/repo-a';
    let lastHostConvId = 'coord-a';
    let manualPopoutConvId = '';
    let hostProjectId = '';
    let activeScopeKey = '/repo-a';
    let scopeEpoch = 1;
    let lastSnapScopeEpoch = 1;
    let lastHasGitRepo = true;
    let dispatchThreadMode = 'worktree';
    let isLiveOk = true;
    let currentTab = 'archived';
    let sortMode = 'priority';
    let archivedFilterMode = 'all';
    let archivedTaskFilter = 'all';
    let archivedThreadsCollapsed = false;
    let tasksCardCollapsed = true;
    let decisionsPanelCollapsed = false;
    let lastCoordinatorTurnStamp = '';
    let loadedSettingsData = { scopeKey: '/repo-a' };
    let settingsScreenOpen = false;
    let settingsDirtyByUser = false;
    let settingsNeedsRefresh = false;
    let lastSettingsAutoLoadAt = Date.now();
    let activeModalCtx = null;
    let openThreadId = '';
    let openThreadObj = null;
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let memoryActiveView = 'index';
    let memoryActiveTopicId = '';
    let memoryActiveTopicData = null;
    let memorySnapshot = { topics: [] };
    let memoryImeComposing = false;
    let lastMemoryTopicsKey = '';
    let modelMenuOpen = false;
    let slashMenuOpen = false;
    const boardToastState = { text: '' };
    let lastBoardKey = '';
    let lastSnap = null;
    let cachedThreads = [];
    let boardRefreshInFlight = false;
    let boardRefreshQueuedForce = false;
    let lastBoardRefreshAt = 0;

    const threadOpenState = new Map();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Set();
    let deferredDecisionsList = null;
    let lastDecisionsRenderKey = '';
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const cancelingThreadIds = new Set();

    const elDrawer = document.getElementById('dispatch-drawer');
    const elThreadScreen = document.getElementById('thread-screen');
    const elBoardScreen = document.getElementById('board-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elChatInput = document.getElementById('chat-input');
    const elBtnMemNewTopic = null;
    const elBtnMemBackIndex = null;
    const elBtnMemDelTopic = null;
    const elMemTopicId = null;
    const elMemTopicTitle = null;
    const elMemTopicKeywords = null;
    const elMemTopicSummary = null;
    const elMemDirtyPill = null;

    const getHostConvId = () => lastHostConvId;
    const getActiveMainWorkerConvId = () => '';
    const relTime = () => '1m';
    const isPanelHidden = () => false;
    const getEffectiveScopeProjectId = () => '';
    const buildScopePayload = (extra = {}) => ({ workspace, ...extra });
    const syncHostConversationScope = async () => false;
    const fetchJsonWithTimeout = async (url) => {
      const data = await _fetchHandler(url);
      return { data };
    };
    const inspectServerInfo = () => {};
    const setLiveStatus = () => {};
    const syncSettingsUpdateDot = () => {};
    const clearExpiredToastOnRecovery = () => {};
    const clearToast = () => {};
    const closePtModal = () => { activeModalCtx = null; };
    const closeThreadDrawer = () => { openThreadId = ''; };
    const abortOpenThreadRequest = () => {};
    const closeModelMenu = () => {};
    const loadMemory = () => {};
    const setMemoryDirty = () => {};
    const loadSettingsData = () => {};
    const isSettingsDraftDirty = () => false;
    const supportsTopicMemory = () => true;
    const supportsBatchArchiveWorktrees = () => false;
    const getArchivableWorktreeThreads = () => [];
    const updateCoordinatorControls = () => {};
    const renderBoardWatchdogChip = () => {};
    const populateDispatchModelSelect = () => {};
    const renderDecisionsPanel = () => {};
    const syncSendButtonState = () => {};
    const renderSettingsScreen = () => {};
    const renderUpdateCard = () => {};
    const renderThreadHeader = () => {};
    const renderModelMenu = () => {};
    const renderThreadItems = () => {};
    const renderBoardToast = () => {};
    const renderWorktreeCard = () => '';
    const renderO2ThreadCard = () => '';
    const copyText = () => {};
    const popoutThreadToMain = () => {};
    const openThreadDrawer = () => {};
    const openWorktreeModal = (opts) => { _cleanCalls.push(opts); };

    ${fnsCode}
    archivedThreadsCollapsed = readArchivedThreadsCollapsedPref();
    const _origRenderBoard = renderBoard;
    renderBoard = (snap) => {
      _boardRenderCalls.push(snap);
      return _origRenderBoard(snap);
    };
    ${refreshBoardFn}

    bindArchivedFilterEvents(document);

    this.api = {
      I18N,
      hasPendingCleanupWorktree,
      filterArchivedThreads,
      computeInlineSubtitleParts,
      computeInlineSubtitle,
      renderInlineSubtitleHtml,
      renderSwarmRow,
      setArchivedFilterMode,
      setArchivedTaskFilter,
      setArchivedThreadsCollapsed,
      syncArchivedThreadsCollapsedUi,
      renderArchivedPane,
      renderBoard,
      refreshBoard,
      resetScopeOnWorkspaceChange,
      applyLocale,
      getState: () => ({
        archivedFilterMode,
        archivedTaskFilter,
        archivedThreadsCollapsed,
        lastBoardKey,
        workspace,
        curLocale,
      }),
      setFetchHandler: (fn) => { _fetchHandler = fn; },
      setLastBoardKey: (k) => { lastBoardKey = k; },
    };
  `,
    Object.assign(sandbox, {
      _cleanCalls: cleanCalls,
      _boardRenderCalls: boardRenderCalls,
      _fetchHandler: fetchStub,
    }),
  );

  return { doc, api: sandbox.api, cleanCalls, boardRenderCalls, storageMap };
}

test('hasPendingCleanupWorktree() strictly matches archived threads with existing non-empty worktreePath in both store.mjs and app.js', () => {
  const appJsLf = loadAppJsLf();
  const { api } = createFrontendSandbox(appJsLf);

  const cases = [
    { input: null, expected: false, label: 'null' },
    { input: undefined, expected: false, label: 'undefined' },
    { input: {}, expected: false, label: 'empty object' },
    {
      input: { archived: true, worktreePath: '/tmp/wt/thr-001', git: { exists: true } },
      expected: true,
      label: 'archived with existing worktreePath',
    },
    {
      input: { archived: true, worktreePath: 'C:\\worktrees\\repo\\thr-002' },
      expected: true,
      label: 'archived with worktreePath and omitted git object',
    },
    {
      input: { archived: true, worktreePath: '/tmp/wt/thr-003', git: null },
      expected: true,
      label: 'archived with worktreePath and git: null',
    },
    {
      input: { archived: true, worktreePath: '/tmp/wt/thr-004', git: { exists: false } },
      expected: false,
      label: 'archived with externally deleted directory (git.exists === false)',
    },
    {
      input: { archived: true, worktreePath: '' },
      expected: false,
      label: 'archived with cleaned empty worktreePath',
    },
    {
      input: { archived: true, worktreePath: '   ' },
      expected: false,
      label: 'archived with whitespace-only worktreePath',
    },
    {
      input: { archived: true },
      expected: false,
      label: 'archived read-only thread without worktreePath',
    },
    {
      input: { archived: false, worktreePath: '/tmp/wt/thr-005', git: { exists: true } },
      expected: false,
      label: 'active unarchived thread with worktreePath',
    },
  ];

  for (const c of cases) {
    assert.equal(storeHasPendingCleanupWorktree(c.input), c.expected, `store: ${c.label}`);
    assert.equal(api.hasPendingCleanupWorktree(c.input), c.expected, `app.js: ${c.label}`);
  }
});

test('syncThreads(includeArchived=true) reflects git.exists=false for externally deleted archived worktrees with ZERO LS RPCs and ZERO extra Git spawns', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-arch-sync-');
  const repoDir = join(tempRoot, 'demo-repo');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  const ls = await startMockLs(t, {
    runStates: { 'conv-active-1': 'RUN_STATE_IDLE' },
  });

  // Create two real git worktrees for archived threads; delete the second directory externally
  const wtExisting = join(tempRoot, '.worktrees', 'demo-repo', 'thr-121');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-121-keep', wtExisting, 'main'], {
    cwd: repoDir,
  });
  const wtDeletedExternally = join(tempRoot, '.worktrees', 'demo-repo', 'thr-122');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-122-gone', wtDeletedExternally, 'main'], {
    cwd: repoDir,
  });
  removeTestTempDir(wtDeletedExternally);
  assert.equal(existsSync(wtExisting), true);
  assert.equal(existsSync(wtDeletedExternally), false);

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: 'conv-coord-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] Demo',
  };

  // Seed 120 read-only/cleaned archived threads without worktreePath
  for (let i = 1; i <= 120; i++) {
    const seq = String(i).padStart(3, '0');
    const tid = `thr-${seq}`;
    reg.threads[tid] = {
      threadId: tid,
      localId: tid,
      projectSeq: i,
      conversationId: `conv-ro-${seq}`,
      coordinatorId: 'conv-coord-1',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: '',
      title: `Readonly archived ${seq}`,
      archived: true,
      bucket: 'archived',
      runState: 'RUN_STATE_IDLE',
      createdAt: `2026-11-01T00:${String(i % 60).padStart(2, '0')}:00Z`,
      updatedAt: '2026-11-01T01:00:00Z',
    };
  }

  reg.threads['thr-121'] = {
    threadId: 'thr-121',
    localId: 'thr-121',
    projectSeq: 121,
    conversationId: 'conv-wt-121',
    coordinatorId: 'conv-coord-1',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtExisting,
    branch: 'thread/thr-121-keep',
    baseRef: 'main',
    title: 'Archived with existing worktree',
    archived: true,
    bucket: 'archived',
    runState: 'RUN_STATE_IDLE',
    git: { exists: true, branch: 'thread/thr-121-keep', dirtyCount: 1, aheadCount: 0 },
    createdAt: '2026-11-02T00:00:00Z',
    updatedAt: '2026-11-02T01:00:00Z',
  };

  reg.threads['thr-122'] = {
    threadId: 'thr-122',
    localId: 'thr-122',
    projectSeq: 122,
    conversationId: 'conv-wt-122',
    coordinatorId: 'conv-coord-1',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtDeletedExternally,
    branch: 'thread/thr-122-gone',
    baseRef: 'main',
    title: 'Archived with externally deleted worktree',
    archived: true,
    bucket: 'archived',
    runState: 'RUN_STATE_IDLE',
    git: { exists: true, branch: 'thread/thr-122-gone', dirtyCount: 0, aheadCount: 0 },
    createdAt: '2026-11-02T02:00:00Z',
    updatedAt: '2026-11-02T03:00:00Z',
  };
  saveRegistry(reg);

  resetStorePerfCaches();
  const snap1 = await syncThreads({ workspacePath: repoDir, includeArchived: true });
  const countersAfterFirst = getStorePerfCounters().repoInfoGitSpawns;

  // Second poll with warm repoInfo cache must spawn 0 Git processes
  const snap2 = await syncThreads({ workspacePath: repoDir, includeArchived: true });
  assert.equal(
    getStorePerfCounters().repoInfoGitSpawns,
    countersAfterFirst,
    'warm syncThreads(includeArchived=true) must spawn ZERO Git processes for archived threads',
  );

  // Zero LS RPCs on any archived thread
  for (let i = 1; i <= 120; i++) {
    const cid = `conv-ro-${String(i).padStart(3, '0')}`;
    assert.equal(ls.getConvCalls.get(cid) || 0, 0);
    assert.equal(ls.genMetaCalls.get(cid) || 0, 0);
  }
  assert.equal(ls.getConvCalls.get('conv-wt-121') || 0, 0);
  assert.equal(ls.getConvCalls.get('conv-wt-122') || 0, 0);

  const thExisting = snap1.threads.find((x) => x.threadId === 'thr-121');
  const thDeleted = snap2.threads.find((x) => x.threadId === 'thr-122');
  assert.ok(thExisting && thDeleted);
  assert.equal(storeHasPendingCleanupWorktree(thExisting), true);
  assert.equal(thExisting.git?.exists, true);

  // Externally deleted folder must reflect git.exists = false without clearing worktreePath (so prune remains available)
  assert.equal(thDeleted.worktreePath, wtDeletedExternally);
  assert.equal(thDeleted.git?.exists, false);
  assert.equal(storeHasPendingCleanupWorktree(thDeleted), false);

  // Persisted registry on disk was not mutated by lightweight read-time existsSync check
  const diskReg = loadRegistry();
  assert.equal(diskReg.threads['thr-122'].git.exists, true);

  // Clean up existing worktree -> syncThreads reflects empty worktreePath & pending=false
  const cleanRes = await cleanupThreadWorktree('thr-121', {
    workspacePath: repoDir,
    forceWorktree: true,
    deleteBranch: true,
  });
  assert.equal(cleanRes.ok, true);
  const snapAfterClean = await syncThreads({ workspacePath: repoDir, includeArchived: true });
  const thCleaned = snapAfterClean.threads.find((x) => x.threadId === 'thr-121');
  assert.equal(thCleaned.worktreePath, '');
  assert.equal(storeHasPendingCleanupWorktree(thCleaned), false);
});

test('Archived worktree filter bar: immediate filtering, dynamic K badge, clean-wt decrement, empty state, poll key stability, workspace reset, fallback DOM, and 3-locale I18N', async () => {
  const appJsLf = loadAppJsLf();
  const { doc, api, cleanCalls } = createFrontendSandbox(appJsLf, {
    withStaticArchiveDom: true,
    initialLocale: 'zh-CN',
  });

  const makeArchivedThreads = (pendingIds) => {
    const list = [];
    for (let i = 1; i <= 140; i++) {
      const tid = `thr-${String(i).padStart(3, '0')}`;
      list.push({
        threadId: tid,
        localId: tid,
        title: `Readonly task ${i}`,
        archived: true,
        bucket: 'archived',
        worktreePath: '',
        updatedAt: '2026-11-28T00:00:00Z',
      });
    }
    list.push({
      threadId: 'thr-141',
      localId: 'thr-141',
      title: 'Externally deleted worktree',
      archived: true,
      bucket: 'archived',
      worktreePath: 'C:/wt/thr-141-missing',
      git: { exists: false },
      updatedAt: '2026-11-28T01:00:00Z',
    });
    for (const pid of pendingIds) {
      list.push({
        threadId: pid,
        localId: pid,
        title: `Pending cleanup ${pid}`,
        branch: `thread/${pid}`,
        archived: true,
        bucket: 'archived',
        worktreePath: `C:/wt/${pid}`,
        git: { exists: true, dirtyCount: 0, aheadCount: 0, merged: true },
        updatedAt: '2026-11-29T00:00:00Z',
      });
    }
    return list;
  };

  let currentThreads = makeArchivedThreads(['thr-142', 'thr-143']);
  let fetchCount = 0;
  api.setFetchHandler(async () => {
    fetchCount += 1;
    return {
      scopeKey: '/repo-a',
      projectName: 'Demo',
      hasGitRepo: true,
      coordinator: { conversationId: 'coord-a', title: '[Coordinator] Demo' },
      threads: currentThreads,
      decisions: [],
    };
  });

  await api.refreshBoard(true);

  const archCard = doc.getElementById('archived-card');
  const archEmpty = doc.getElementById('archived-empty');
  const archSubhead = doc.getElementById('archived-subhead');
  const archList = doc.getElementById('archived-list');
  const btnAll = doc.getElementById('btn-arch-filter-all');
  const btnWt = doc.getElementById('btn-arch-filter-wt');
  const cntWt = doc.getElementById('cnt-arch-pending-wt');

  assert.equal(archCard.hidden, false);
  assert.equal(archEmpty.hidden, true);
  assert.equal(archSubhead.textContent, '已归档 143');
  assert.equal(cntWt.textContent, '2');
  assert.equal(cntWt.classList.contains('is-warn'), true);
  assert.equal(btnAll.classList.contains('active'), true);
  assert.equal(btnAll.getAttribute('aria-selected'), 'true');
  assert.equal(btnWt.classList.contains('active'), false);
  assert.equal(btnWt.getAttribute('aria-selected'), 'false');

  // Default "all" renders first batch of 20 archived rows + Load more button, and paginates up to 143 (#36/#76)
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 20);
  let loadMoreBtns = archList.querySelectorAll('button[data-action="arch-load-more"]');
  assert.equal(loadMoreBtns.length, 1);
  loadMoreBtns[0].click();
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 40);
  archList.querySelectorAll('button[data-action="arch-load-more"]')[0].click();
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 60);
  while (archList.querySelectorAll('button[data-action="arch-load-more"]').length > 0) {
    archList.querySelectorAll('button[data-action="arch-load-more"]')[0].click();
  }
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 143);
  assert.equal(archList.querySelectorAll('button[data-action="arch-load-more"]').length, 0);

  // Click filter button -> immediate re-render without polling
  const fetchCountBeforeClick = fetchCount;
  btnWt.click();
  assert.equal(fetchCount, fetchCountBeforeClick, 'filter switch must not trigger network poll');
  assert.equal(api.getState().archivedFilterMode, 'pending_worktree');
  assert.equal(btnWt.classList.contains('active'), true);
  assert.equal(btnWt.getAttribute('aria-selected'), 'true');
  assert.equal(btnAll.classList.contains('active'), false);
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 2);
  assert.match(archList.innerHTML, /data-tid="thr-142"/);
  assert.match(archList.innerHTML, /data-tid="thr-143"/);
  assert.doesNotMatch(archList.innerHTML, /data-tid="thr-141"/);

  // Clean button on filtered row works immediately
  const cleanBtns = archList.querySelectorAll('button[data-action="clean-wt"]');
  assert.equal(cleanBtns.length, 2);
  cleanBtns[0].click();
  assert.equal(cleanCalls.length, 1);
  assert.equal(cleanCalls[0].thread.threadId, 'thr-142');

  // Polling keeps selected pending_worktree filter and distinguishes lastBoardKey
  await api.refreshBoard(false);
  assert.equal(api.getState().archivedFilterMode, 'pending_worktree');
  const parsedKey = JSON.parse(api.getState().lastBoardKey);
  assert.equal(parsedKey.archivedFilterMode, 'pending_worktree');
  // Identical second poll skips render cleanly without clobbering filter
  await api.refreshBoard(false);
  assert.equal(api.getState().archivedFilterMode, 'pending_worktree');
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 2);

  // Simulate thr-142 cleaned -> count K decrements to 1 and list updates immediately
  currentThreads = makeArchivedThreads(['thr-143']);
  currentThreads.push({
    threadId: 'thr-142',
    localId: 'thr-142',
    title: 'Cleaned thr-142',
    archived: true,
    bucket: 'archived',
    worktreePath: '',
    updatedAt: '2026-11-29T01:00:00Z',
  });
  await api.refreshBoard(true);
  assert.equal(cntWt.textContent, '1');
  assert.equal(cntWt.classList.contains('is-warn'), true);
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 1);
  assert.match(archList.innerHTML, /data-tid="thr-143"/);

  // Simulate last pending worktree cleaned -> K=0 (is-warn cleared) and compact empty state rendered
  currentThreads = makeArchivedThreads([]);
  await api.refreshBoard(true);
  assert.equal(cntWt.textContent, '0');
  assert.equal(cntWt.classList.contains('is-warn'), false);
  assert.match(archList.innerHTML, /archived-filter-empty/);
  assert.equal(archList.textContent, api.I18N['zh-CN'].emptyArchivedPendingWt);

  // Keyboard ArrowLeft switches back to "all" (resets pagination window to 20, then paginates to 141)
  const filterBar = doc.getElementById('archived-filter-bar');
  btnWt.focus();
  filterBar.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', target: btnWt });
  assert.equal(api.getState().archivedFilterMode, 'all');
  assert.equal(btnAll.classList.contains('active'), true);
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 20);
  while (archList.querySelectorAll('button[data-action="arch-load-more"]').length > 0) {
    archList.querySelectorAll('button[data-action="arch-load-more"]')[0].click();
  }
  assert.equal((archList.innerHTML.match(/class="qrow /g) || []).length, 141);

  // Workspace change resets filter back to "all"
  btnWt.click();
  assert.equal(api.getState().archivedFilterMode, 'pending_worktree');
  const changed = api.resetScopeOnWorkspaceChange('/repo-b');
  assert.equal(changed, true);
  assert.equal(api.getState().archivedFilterMode, 'all');
  assert.equal(btnAll.classList.contains('active'), true);

  // Locale switching across en / zh-CN / zh-TW updates labels and empty text cleanly
  currentThreads = makeArchivedThreads([]);
  await api.refreshBoard(true);
  btnWt.click();
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    api.applyLocale(loc);
    const dict = api.I18N[loc];
    assert.equal(doc.getElementById('lbl-arch-filter-all').textContent, dict.archivedFilterAll);
    assert.equal(doc.getElementById('lbl-arch-filter-wt').textContent, dict.archivedFilterPendingWt);
    assert.equal(archList.textContent, dict.emptyArchivedPendingWt);
    assert.equal(doc.getElementById('archived-card-title').textContent, dict.archivedCardTitle);
    assert.equal(doc.getElementById('archived-card-count').textContent, '141');
  }

  // Zero archived threads hides card and shows emptyArchived
  currentThreads = [];
  await api.refreshBoard(true);
  assert.equal(archCard.hidden, true);
  assert.equal(archEmpty.hidden, false);

  // Minimal DOM stub fallback (no #archived-card) still renders #archived-filter-bar inside #archived-list
  const fallbackBox = createFrontendSandbox(appJsLf, {
    withStaticArchiveDom: false,
    initialLocale: 'en',
  });
  fallbackBox.api.renderBoard({
    projectName: 'Fallback',
    coordinator: { conversationId: 'c1', title: '[Coordinator] Fallback' },
    threads: [
      { threadId: 'thr-001', archived: true, worktreePath: '' },
      { threadId: 'thr-002', archived: true, worktreePath: '/wt/2', git: { exists: true } },
    ],
  });
  const fbList = fallbackBox.doc.getElementById('archived-list');
  assert.match(fbList.innerHTML, /id="archived-filter-bar"/);
  assert.match(fbList.innerHTML, /id="cnt-arch-pending-wt"[^>]*>1</);
});

test('Static hygiene: index.html IDs, API rev 10 preserved, light/dark CSS & <=320px responsive, 3-locale I18N, zero U+00B7, zero native dialogs, strict LF', () => {
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const appJsLf = loadAppJsLf();
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');
  const mainMjs = readFileSync(MAIN_MJS_PATH, 'utf8');
  const storeMjs = readFileSync(STORE_MJS_PATH, 'utf8');
  const selfTest = readFileSync(new URL(import.meta.url), 'utf8');

  // API revision & capabilities aligned to rev 30
  assert.match(mainMjs, /const SERVER_API_REVISION = 40;/);
  assert.match(appJsLf, /const EXPECTED_SERVER_API_REVISION = 40;/);

  // Required index.html DOM IDs & top-tasks / bottom-threads layout order
  for (const id of [
    'archived-pane',
    'archived-tasks-section',
    'archived-empty',
    'archived-card',
    'btn-archived-threads-toggle',
    'archived-card-title',
    'archived-card-count',
    'archived-subhead',
    'archived-filter-bar',
    'btn-arch-filter-all',
    'btn-arch-filter-wt',
    'lbl-arch-filter-all',
    'lbl-arch-filter-wt',
    'cnt-arch-pending-wt',
    'archived-list',
    'external-codex-section',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html must include #${id}`);
  }
  const subtabsPos = indexHtml.indexOf('id="archived-subtabs"');
  const archTasksPos = indexHtml.indexOf('id="archived-tasks-section"');
  const archEmptyPos = indexHtml.indexOf('id="archived-empty"');
  const archCardPos = indexHtml.indexOf('id="archived-card"');
  const extCodexPos = indexHtml.indexOf('id="external-codex-section"');
  assert.ok(
    subtabsPos > 0 &&
      archTasksPos > subtabsPos &&
      archEmptyPos > archTasksPos &&
      archCardPos > archEmptyPos &&
      extCodexPos > archCardPos,
    '#archived-pane order must be: #archived-subtabs -> #archived-tasks-section -> #archived-empty -> #archived-card -> #external-codex-section',
  );

  // CSS rules for dark, light, collapsed toggle & <=320px narrow sidebar
  for (const pattern of [
    /\.archived-card-hdr\b/,
    /\.archived-card-toggle\b/,
    /\.archived-card\.is-collapsed\b/,
    /\.archived-card-toggle\s+\.sec-chev\b/,
    /\.archived-filter-bar\b/,
    /\.arch-filter-btn\.active\b/,
    /\.arch-filter-count\.is-warn\b/,
    /\.archived-filter-empty\b/,
    /:root\[data-theme="light"\] \.archived-filter-bar\b/,
    /:root\[data-theme="light"\] \.arch-filter-btn\.active\b/,
    /:root\[data-theme="light"\] \.arch-filter-count\.is-warn\b/,
    /@media \(max-width: 320px\)[\s\S]*?\.arch-filter-btn\b/,
  ]) {
    assert.match(themeCss, pattern, `theme.css missing rule matching ${pattern}`);
  }

  // 3-locale I18N completeness for new keys
  const sandbox = {};
  vm.runInNewContext(`${extractI18nSource(appJsLf)}\nthis.I18N = I18N;`, sandbox);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const d = sandbox.I18N[loc];
    for (const k of [
      'archivedFilterLabel',
      'archivedFilterAll',
      'archivedFilterPendingWt',
      'emptyArchivedPendingWt',
      'archivedCardTitle',
      'archivedThreadsCollapseTip',
      'archivedThreadsExpandTip',
    ]) {
      assert.equal(typeof d[k], 'string', `${loc}.${k} must be a string`);
      assert.ok(d[k].trim().length > 0, `${loc}.${k} must be non-empty`);
      assert.equal(d[k].includes('\u00B7'), false, `${loc}.${k} must not contain U+00B7`);
    }
    for (const fk of ['archivedFilterAllTip', 'archivedFilterPendingTip']) {
      assert.equal(typeof d[fk], 'function', `${loc}.${fk} must be a function`);
      for (const n of [0, 1, 3]) {
        const out = d[fk](n);
        assert.ok(out.trim().length > 0);
        assert.equal(out.includes('\u00B7'), false, `${loc}.${fk}(${n}) must not contain U+00B7`);
      }
    }
  }

  // Zero U+00B7 middle dots and zero native dialogs
  for (const [name, content] of [
    ['sidecars/threads/index.html', indexHtml],
    ['sidecars/threads/app.js', appJsLf],
    ['sidecars/threads/theme.css', themeCss],
    ['lib/store.mjs', storeMjs],
    ['tests/archived-worktree-filter.test.mjs', selfTest],
  ]) {
    assert.equal(content.includes('\u00B7'), false, `${name} must contain zero U+00B7 middle dots`);
  }
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJsLf), false);

  // Strict LF line endings on modified/added .mjs files
  for (const rel of ['lib/store.mjs', 'tests/archived-worktree-filter.test.mjs']) {
    const raw = readFileSync(join(REPO_ROOT, rel));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must use strict LF line endings`);
  }
});

test('Archived threads list collapse toggle: localStorage persistence, poll/locale stability, load-more & filter-empty hiding, and auto-expand on filter click/change', async () => {
  const appJsLf = loadAppJsLf();
  const threads45 = [];
  for (let i = 1; i <= 45; i += 1) {
    threads45.push({
      threadId: `thr-${String(i).padStart(3, '0')}`,
      localId: `thr-${String(i).padStart(3, '0')}`,
      title: `Archived ${i}`,
      archived: true,
      bucket: 'archived',
      worktreePath: i === 45 ? '/wt/45' : '',
      git: i === 45 ? { exists: true, aheadCount: 1 } : undefined,
      updatedAt: `2026-12-01T00:${String(i % 60).padStart(2, '0')}:00Z`,
    });
  }

  const sb1 = createFrontendSandbox(appJsLf, { initialLocale: 'zh-CN' });
  sb1.api.setFetchHandler(async () => ({
    scopeKey: '/repo-a',
    projectName: 'Demo',
    hasGitRepo: true,
    coordinator: { conversationId: 'coord-a', title: '[Coordinator] Demo' },
    threads: threads45,
    decisions: [],
  }));

  await sb1.api.refreshBoard(true);
  const { doc, api, storageMap } = sb1;
  const archCard = doc.getElementById('archived-card');
  const archList = doc.getElementById('archived-list');
  const toggleBtn = doc.getElementById('btn-archived-threads-toggle');
  const loadMoreWrap = doc.getElementById('archived-load-more-wrap');

  assert.equal(api.getState().archivedThreadsCollapsed, false);
  assert.equal(archCard.classList.contains('is-collapsed'), false);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(archList.hidden, false);
  assert.equal(loadMoreWrap.hidden, false);

  // 1. Click toggle -> collapses #archived-list & #archived-load-more-wrap, adds .is-collapsed, persists to localStorage
  toggleBtn.click();
  assert.equal(api.getState().archivedThreadsCollapsed, true);
  assert.equal(storageMap.get('pt_archived_threads_collapsed'), '1');
  assert.equal(archCard.classList.contains('is-collapsed'), true);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(archList.hidden, true);
  assert.equal(loadMoreWrap.hidden, true);
  assert.equal(archCard.hidden, false);
  assert.equal(doc.getElementById('archived-card-count').textContent, '45');

  // 2. 1.2s polling & applyLocale keep collapsed state stable without bouncing back
  await api.refreshBoard(false);
  api.applyLocale('en');
  assert.equal(api.getState().archivedThreadsCollapsed, true);
  assert.equal(archCard.classList.contains('is-collapsed'), true);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(archList.hidden, true);
  assert.equal(toggleBtn.title, api.I18N.en.archivedThreadsExpandTip);
  api.applyLocale('zh-TW');
  assert.equal(api.getState().archivedThreadsCollapsed, true);
  assert.equal(toggleBtn.title, api.I18N['zh-TW'].archivedThreadsExpandTip);
  api.applyLocale('zh-CN');

  // 3. Clicking active "All" filter pill while collapsed auto-expands list immediately
  doc.getElementById('btn-arch-filter-all').click();
  assert.equal(api.getState().archivedThreadsCollapsed, false);
  assert.equal(storageMap.get('pt_archived_threads_collapsed'), '0');
  assert.equal(archCard.classList.contains('is-collapsed'), false);
  assert.equal(archList.hidden, false);
  assert.equal(loadMoreWrap.hidden, false);

  // 4. Collapse again, then click Pending Worktree -> auto-expands
  toggleBtn.click();
  assert.equal(api.getState().archivedThreadsCollapsed, true);
  doc.getElementById('btn-arch-filter-wt').click();
  assert.equal(api.getState().archivedThreadsCollapsed, false);
  assert.equal(api.getState().archivedFilterMode, 'pending_worktree');
  assert.equal(archList.hidden, false);

  // 5. Collapse while showing empty filtered state (#archived-filter-empty), then change task filter -> auto-expands
  sb1.api.setFetchHandler(async () => ({
    scopeKey: '/repo-a',
    projectName: 'Demo',
    hasGitRepo: true,
    coordinator: { conversationId: 'coord-a', title: '[Coordinator] Demo' },
    threads: threads45.slice(0, 10),
    decisions: [],
  }));
  await api.refreshBoard(true);
  const filterEmpty = doc.getElementById('archived-filter-empty');
  assert.match(archList.innerHTML, /id="archived-filter-empty"/);
  toggleBtn.click();
  assert.equal(api.getState().archivedThreadsCollapsed, true);
  assert.equal(filterEmpty.hidden, true);

  api.setArchivedTaskFilter('tsk-001');
  assert.equal(api.getState().archivedThreadsCollapsed, false);
  assert.equal(api.getState().archivedTaskFilter, 'tsk-001');
  assert.equal(archList.hidden, false);

  // 6. Fresh sandbox reads persisted 'pt_archived_threads_collapsed' === '1' on startup
  const sb2 = createFrontendSandbox(appJsLf, {
    initialLocale: 'zh-CN',
    initialStorage: { pt_archived_threads_collapsed: '1' },
  });
  sb2.api.setFetchHandler(async () => ({
    scopeKey: '/repo-a',
    projectName: 'Demo',
    hasGitRepo: true,
    coordinator: { conversationId: 'coord-a', title: '[Coordinator] Demo' },
    threads: threads45,
    decisions: [],
  }));
  await sb2.api.refreshBoard(true);
  assert.equal(sb2.api.getState().archivedThreadsCollapsed, true);
  assert.equal(sb2.doc.getElementById('archived-card').classList.contains('is-collapsed'), true);
  assert.equal(sb2.doc.getElementById('btn-archived-threads-toggle').getAttribute('aria-expanded'), 'false');
  assert.equal(sb2.doc.getElementById('archived-list').hidden, true);
});

test('Externally deleted archived worktree with stale git counts: backend zeroes aheadCount/dirtyCount (0 SQLite writes, 0 Git spawns) and frontend hides stale pills/buttons across row & View B', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-arch-stale-counts-');
  const repoDir = join(tempRoot, 'demo-stale-repo');
  initGitRepo(repoDir, 'main');
  const scopeKey = normalizeKey(repoDir);

  await startMockLs(t);

  const wtKeep = join(tempRoot, '.worktrees', 'demo-stale-repo', 'thr-201');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-201-keep', wtKeep, 'main'], {
    cwd: repoDir,
  });
  const wtGone = join(tempRoot, '.worktrees', 'demo-stale-repo', 'thr-202');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-202-gone', wtGone, 'main'], {
    cwd: repoDir,
  });
  removeTestTempDir(wtGone);
  assert.equal(existsSync(wtKeep), true);
  assert.equal(existsSync(wtGone), false);

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: 'conv-coord-stale',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] Stale Demo',
  };
  reg.threads['thr-201'] = {
    threadId: 'thr-201',
    localId: 'thr-201',
    projectSeq: 201,
    conversationId: 'conv-wt-201',
    coordinatorId: 'conv-coord-stale',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtKeep,
    branch: 'thread/thr-201-keep',
    baseRef: 'main',
    title: 'Archived existing worktree with counts',
    archived: true,
    bucket: 'archived',
    runState: 'RUN_STATE_IDLE',
    git: { exists: true, branch: 'thread/thr-201-keep', aheadCount: 1, dirtyCount: 2, merged: false },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };
  reg.threads['thr-202'] = {
    threadId: 'thr-202',
    localId: 'thr-202',
    projectSeq: 202,
    conversationId: 'conv-wt-202',
    coordinatorId: 'conv-coord-stale',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtGone,
    branch: 'thread/thr-202-gone',
    baseRef: 'main',
    title: 'Archived externally deleted worktree with stale counts',
    archived: true,
    bucket: 'archived',
    runState: 'RUN_STATE_IDLE',
    git: { exists: true, branch: 'thread/thr-202-gone', aheadCount: 1, dirtyCount: 2, merged: false },
    createdAt: '2026-12-01T01:00:00Z',
    updatedAt: '2026-12-01T01:00:00Z',
  };
  saveRegistry(reg);

  // Warm repoInfo cache once before measuring zero-Git-spawn / zero-SQLite-write invariant
  await syncThreads({ workspacePath: repoDir, includeArchived: true });
  resetStorePerfCaches();
  resetDbPerfStats();
  await syncThreads({ workspacePath: repoDir, includeArchived: true });
  const warmStoreBefore = getStorePerfCounters();
  const warmDbBefore = getDbPerfStats();

  const snap = await syncThreads({ workspacePath: repoDir, includeArchived: true });
  const warmStoreAfter = getStorePerfCounters();
  const warmDbAfter = getDbPerfStats();

  assert.equal(warmStoreAfter.worktreeGitSpawns, warmStoreBefore.worktreeGitSpawns);
  assert.equal(warmStoreAfter.repoInfoGitSpawns, warmStoreBefore.repoInfoGitSpawns);
  assert.equal(warmStoreAfter.dbFullSnapshotWrites, warmStoreBefore.dbFullSnapshotWrites);
  assert.equal(warmDbAfter.writeTxns, warmDbBefore.writeTxns);

  const thKeep = snap.threads.find((x) => x.threadId === 'thr-201');
  const thGone = snap.threads.find((x) => x.threadId === 'thr-202');
  assert.ok(thKeep && thGone);

  // Existing worktree keeps counts and pending flag
  assert.equal(thKeep.git?.exists, true);
  assert.equal(thKeep.git?.aheadCount, 1);
  assert.equal(thKeep.git?.dirtyCount, 2);
  assert.equal(storeHasPendingCleanupWorktree(thKeep), true);

  // Missing worktree reflects exists=false, aheadCount=0, dirtyCount=0 without mutating SQLite
  assert.equal(thGone.worktreePath, wtGone);
  assert.equal(thGone.git?.exists, false);
  assert.equal(thGone.git?.aheadCount, 0);
  assert.equal(thGone.git?.dirtyCount, 0);
  assert.equal(storeHasPendingCleanupWorktree(thGone), false);

  // archivedOnly sync path also sanitizes missing archived worktree counts with 0 writes & 0 Git spawns
  const snapArchOnly = await syncThreads({ workspacePath: repoDir, archivedOnly: true });
  const archOnlyGone = snapArchOnly.threads.find((x) => x.threadId === 'thr-202');
  assert.ok(archOnlyGone);
  assert.equal(archOnlyGone.git?.exists, false);
  assert.equal(archOnlyGone.git?.aheadCount, 0);
  assert.equal(archOnlyGone.git?.dirtyCount, 0);
  assert.equal(getStorePerfCounters().worktreeGitSpawns, warmStoreBefore.worktreeGitSpawns);
  assert.equal(getStorePerfCounters().repoInfoGitSpawns, warmStoreBefore.repoInfoGitSpawns);
  assert.equal(getStorePerfCounters().dbFullSnapshotWrites, warmStoreBefore.dbFullSnapshotWrites);
  assert.equal(getDbPerfStats().writeTxns, warmDbBefore.writeTxns);

  const diskReg = loadRegistry({ bypassCache: true });
  assert.equal(diskReg.threads['thr-202'].git.exists, true);
  assert.equal(diskReg.threads['thr-202'].git.aheadCount, 1);
  assert.equal(diskReg.threads['thr-202'].git.dirtyCount, 2);

  // Frontend verification: board list, inline subtitle, row buttons, and View B header/composer buttons
  const appJsLf = loadAppJsLf();
  const { doc, api } = createFrontendSandbox(appJsLf, {
    withStaticArchiveDom: true,
    initialLocale: 'zh-CN',
  });

  // Also test defense-in-depth when an object has git.exists === false with residual counts
  const thGoneResidualCounts = {
    ...thGone,
    git: { exists: false, branch: 'thread/thr-202-gone', aheadCount: 1, dirtyCount: 2, merged: false },
  };
  assert.equal(api.hasPendingCleanupWorktree(thGone), false);
  assert.equal(api.hasPendingCleanupWorktree(thGoneResidualCounts), false);

  const goneParts = api.computeInlineSubtitleParts(thGoneResidualCounts);
  assert.deepEqual(
    Array.from(goneParts, (p) => p.kind),
    ['branch'],
  );
  assert.equal(goneParts[0].text, 'thread/thr-202-gone');
  const goneSub = api.computeInlineSubtitle(thGoneResidualCounts);
  assert.doesNotMatch(goneSub, /\+1|\b1\s*提交|未提交/);

  const goneNoBranchParts = api.computeInlineSubtitleParts({
    ...thGoneResidualCounts,
    branch: '',
  });
  assert.deepEqual(
    Array.from(goneNoBranchParts, (p) => p.kind),
    ['ready'],
  );

  const goneRowHtml = api.renderSwarmRow(thGoneResidualCounts);
  assert.equal(goneRowHtml.includes('data-action="copy-wt"'), false, 'missing archived worktree must hide folder button');
  assert.equal(goneRowHtml.includes('data-action="clean-wt"'), false, 'missing archived worktree must hide clean-wt button');
  assert.equal(goneRowHtml.includes('arch-has-wt'), false, 'missing archived worktree must omit arch-has-wt class');
  assert.doesNotMatch(goneRowHtml, /\+1 次提交|2 处未提交/);

  const keepRowHtml = api.renderSwarmRow(thKeep);
  assert.equal(keepRowHtml.includes('data-action="copy-wt"'), true);
  assert.equal(keepRowHtml.includes('data-action="clean-wt"'), true);
  assert.equal(keepRowHtml.includes('arch-has-wt'), true);
  assert.match(keepRowHtml, /\+1 次提交/);

  api.setFetchHandler(async () => ({
    scopeKey,
    projectName: 'Stale Demo',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-stale', title: '[Coordinator] Stale Demo' },
    threads: [thKeep, thGone],
    decisions: [],
  }));
  await api.refreshBoard(true);
  assert.equal(doc.getElementById('cnt-arch-pending-wt').textContent, '1');
  doc.getElementById('btn-arch-filter-wt').click();
  const archListHtml = doc.getElementById('archived-list').innerHTML;
  assert.match(archListHtml, /data-tid="thr-201"/);
  assert.doesNotMatch(archListHtml, /data-tid="thr-202"/);

  // View B header & composer meta: btn-clean-wt-cur and #btn-comp-wt hide when archived and git.exists === false
  const viewBElements = new Map();
  const getViewBEl = (id) => {
    if (!viewBElements.has(id)) {
      viewBElements.set(id, createInteractiveMockElement(id, id.startsWith('btn-') ? 'button' : 'div', viewBDoc));
    }
    return viewBElements.get(id);
  };
  const viewBDoc = { getElementById: getViewBEl };
  const viewBCode = [
    extractFunctionSource(appJsLf, 'hasPendingCleanupWorktree'),
    extractFunctionSource(appJsLf, 'renderThreadHeader'),
  ].join('\n');
  const viewBSandbox = {
    document: viewBDoc,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
  };
  vm.runInNewContext(
    `
    ${extractI18nSource(appJsLf)}
    const curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const ICONS = { copy: '', folder: '', chevronDown: '', plus: '' };
    const pendingModelByThread = new Map();
    const modelMenuOpen = false;
    const slashMenuOpen = false;
    const attachMenuOpen = false;
    const elLiveBar = { hidden: false };
    let openThreadObj = null;
    const lastSnap = null;
    const formatModelDisplay = (m) => m || 'Flash';
    const formatDuration = () => '5s';
    const computeLiveDurationMs = () => 5000;
    const isCodexThread = () => false;
    const isClaudeThread = () => false;
    const canOpenThreadInMain = () => true;
    const updateCoordinatorControls = () => {};
    const syncSendButtonState = () => {};
    const closeModelMenu = () => {};
    const renderIco = () => '';
    ${viewBCode}
    this.api = { renderThreadHeader };
    `,
    viewBSandbox,
  );

  viewBSandbox.api.renderThreadHeader(thGoneResidualCounts);
  assert.equal(getViewBEl('btn-clean-wt-cur').hidden, true);
  assert.equal(getViewBEl('composer-meta').innerHTML.includes('id="btn-comp-wt"'), false);

  viewBSandbox.api.renderThreadHeader(thKeep);
  assert.equal(getViewBEl('btn-clean-wt-cur').hidden, false);
  assert.equal(getViewBEl('composer-meta').innerHTML.includes('id="btn-comp-wt"'), true);

  viewBSandbox.api.renderThreadHeader({
    ...thKeep,
    archived: false,
    bucket: 'idle',
  });
  assert.equal(getViewBEl('btn-clean-wt-cur').hidden, true);
  assert.equal(getViewBEl('composer-meta').innerHTML.includes('id="btn-comp-wt"'), true);
});

test('cleanupThreadWorktree() resolves raw SHA baseRef fallback against moving dev/main branches while keeping unmerged SHA worktrees and inspectWorktreeGit() strict priority intact', async (t) => {
  const { tempRoot } = createTempEnv(t, 'pt-arch-raw-sha-');
  const repoDir = join(tempRoot, 'demo-sha-repo');
  initGitRepo(repoDir, 'main');
  execFileSync('git', ['checkout', '-b', 'dev'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'base-dev.txt'), 'dev base\n', 'utf8');
  execFileSync('git', ['add', 'base-dev.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'Dev base commit'], { cwd: repoDir });

  const fullSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoDir,
    encoding: 'utf8',
  }).trim();
  const shortSha = fullSha.slice(0, 7);
  const wtBase = join(tempRoot, '.worktrees', 'demo-sha-repo');
  mkdirSync(wtBase, { recursive: true });

  // 1. Merged via --no-ff into dev with 7-char short SHA baseRef
  const wtMergedDev = join(wtBase, 'thr-301');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-301-merge', wtMergedDev, shortSha], {
    cwd: repoDir,
  });
  writeFileSync(join(wtMergedDev, 'feat-merge.txt'), 'merged feat\n', 'utf8');
  execFileSync('git', ['add', 'feat-merge.txt'], { cwd: wtMergedDev });
  execFileSync('git', ['commit', '-m', 'Feature merged into dev'], { cwd: wtMergedDev });
  execFileSync('git', ['merge', '--no-ff', 'thread/thr-301-merge', '-m', 'Merge thr-301'], {
    cwd: repoDir,
  });

  // 2. Cherry-picked into dev with full SHA baseRef while main repo HEAD is on main
  const wtCherryDev = join(wtBase, 'thr-302');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-302-cherry', wtCherryDev, shortSha], {
    cwd: repoDir,
  });
  writeFileSync(join(wtCherryDev, 'feat-cherry.txt'), 'cherry feat\n', 'utf8');
  execFileSync('git', ['add', 'feat-cherry.txt'], { cwd: wtCherryDev });
  execFileSync('git', ['commit', '-m', 'Feature cherry-picked into dev'], { cwd: wtCherryDev });
  const cherrySha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: wtCherryDev,
    encoding: 'utf8',
  }).trim();
  execFileSync('git', ['cherry-pick', cherrySha], { cwd: repoDir });
  execFileSync('git', ['checkout', 'main'], { cwd: repoDir });

  // 3. Unmerged commits with raw SHA baseRef -> must NOT be removed
  const wtUnmerged = join(wtBase, 'thr-303');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-303-unmerged', wtUnmerged, shortSha], {
    cwd: repoDir,
  });
  writeFileSync(join(wtUnmerged, 'unmerged.txt'), 'still pending\n', 'utf8');
  execFileSync('git', ['add', 'unmerged.txt'], { cwd: wtUnmerged });
  execFileSync('git', ['commit', '-m', 'Unmerged commit on raw SHA base'], { cwd: wtUnmerged });

  // 4. Externally missing folder whose branch was merged into dev -> prune and delete branch
  const wtMissingMerged = join(wtBase, 'thr-304');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-304-missing', wtMissingMerged, shortSha], {
    cwd: repoDir,
  });
  writeFileSync(join(wtMissingMerged, 'missing-merged.txt'), 'merged then gone\n', 'utf8');
  execFileSync('git', ['add', 'missing-merged.txt'], { cwd: wtMissingMerged });
  execFileSync('git', ['commit', '-m', 'Merged before folder deleted'], { cwd: wtMissingMerged });
  execFileSync('git', ['checkout', 'dev'], { cwd: repoDir });
  execFileSync('git', ['merge', '--no-ff', 'thread/thr-304-missing', '-m', 'Merge thr-304'], {
    cwd: repoDir,
  });
  execFileSync('git', ['checkout', 'main'], { cwd: repoDir });
  removeTestTempDir(wtMissingMerged);

  // Strict priority contract: inspectWorktreeGit() must still compare against frozen SHA (merged=false)
  const inspectMergedRes = await inspectWorktreeGit(wtMergedDev, {
    baseRef: shortSha,
    defaultBranch: 'dev',
    repoRoot: repoDir,
    force: true,
  });
  assert.equal(inspectMergedRes.aheadCount, 1);
  assert.equal(inspectMergedRes.merged, false);

  const scopeKey = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: 'conv-coord-sha',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'main',
    title: '[Coordinator] SHA Demo',
  };
  for (const [tid, wtPath, br, bRef] of [
    ['thr-301', wtMergedDev, 'thread/thr-301-merge', shortSha],
    ['thr-302', wtCherryDev, 'thread/thr-302-cherry', fullSha],
    ['thr-303', wtUnmerged, 'thread/thr-303-unmerged', shortSha],
    ['thr-304', wtMissingMerged, 'thread/thr-304-missing', shortSha],
  ]) {
    reg.threads[tid] = {
      threadId: tid,
      localId: tid,
      conversationId: `conv-${tid}`,
      coordinatorId: 'conv-coord-sha',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: wtPath,
      branch: br,
      baseRef: bRef,
      archived: true,
      bucket: 'archived',
      runState: 'RUN_STATE_IDLE',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    };
  }
  saveRegistry(reg);

  const resMerge = await cleanupThreadWorktree('thr-301', { workspacePath: repoDir });
  assert.equal(resMerge.ok, true);
  assert.equal(resMerge.worktreeRemoved, true);
  assert.equal(resMerge.branchDeleted, true);
  assert.equal(resMerge.skippedReason, '');
  assert.equal(existsSync(wtMergedDev), false);

  const resCherry = await cleanupThreadWorktree('thr-302', { workspacePath: repoDir });
  assert.equal(resCherry.ok, true);
  assert.equal(resCherry.worktreeRemoved, true);
  assert.equal(resCherry.branchDeleted, true);
  assert.equal(resCherry.skippedReason, '');
  assert.equal(existsSync(wtCherryDev), false);

  const resUnmerged = await cleanupThreadWorktree('thr-303', { workspacePath: repoDir });
  assert.equal(resUnmerged.ok, true);
  assert.equal(resUnmerged.worktreeRemoved, false);
  assert.equal(resUnmerged.branchDeleted, false);
  assert.equal(resUnmerged.skippedReason, 'unmerged_commits');
  assert.equal(existsSync(wtUnmerged), true);

  const resMissing = await cleanupThreadWorktree('thr-304', { workspacePath: repoDir });
  assert.equal(resMissing.ok, true);
  assert.equal(resMissing.pruned, true);
  assert.equal(resMissing.branchDeleted, true);
  assert.equal(resMissing.skippedReason, 'already_missing');

  const afterReg = loadRegistry({ bypassCache: true });
  assert.equal(afterReg.threads['thr-301'].worktreePath, '');
  assert.equal(afterReg.threads['thr-302'].worktreePath, '');
  assert.equal(afterReg.threads['thr-303'].worktreePath, wtUnmerged);
  assert.equal(afterReg.threads['thr-304'].worktreePath, '');
});
