import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars/threads/app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars/threads/theme.css');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars/threads/index.html');

function extractBalancedFn(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `Expected function ${fnName} in app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Expected body for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = bodyStart; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1] || '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (!escaped && ch === "'") inSingle = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (inDouble) {
      if (!escaped && ch === '"') inDouble = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (inTemplate) {
      if (!escaped && ch === '`') inTemplate = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      escaped = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      escaped = false;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      escaped = false;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.notEqual(s, -1, `Expected start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.notEqual(e, -1, `Expected end marker: ${endMarker}`);
  return src.slice(s, e);
}

function makeFakeDom() {
  const elements = new Map();
  const docListeners = new Map();
  const winListeners = new Map();

  const makeEl = (id = '') => {
    const classes = new Set();
    const attrs = {};
    const listeners = new Map();
    const el = {
      id,
      hidden: false,
      disabled: false,
      value: '',
      title: '',
      textContent: '',
      dataset: {},
      style: {},
      isConnected: true,
      _innerHTML: '',
      _rect: { left: 180, right: 260, top: 640, bottom: 662, width: 80, height: 22 },
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => {
          if (force === undefined) {
            if (classes.has(n)) classes.delete(n);
            else classes.add(n);
            return classes.has(n);
          }
          if (force) classes.add(n);
          else classes.delete(n);
          return Boolean(force);
        },
        contains: (n) => classes.has(n),
      },
      setAttribute: (k, v) => {
        attrs[k] = String(v);
      },
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      removeAttribute: (k) => {
        delete attrs[k];
      },
      getBoundingClientRect: () => ({ ...el._rect }),
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent: (evtOrType) => {
        const evt =
          typeof evtOrType === 'string'
            ? { type: evtOrType, target: el, preventDefault() {}, stopPropagation() {} }
            : { target: el, preventDefault() {}, stopPropagation() {}, ...evtOrType };
        for (const fn of listeners.get(evt.type) || []) {
          fn(evt);
        }
      },
      contains: (node) => Boolean(node && (node === el || (node.id && el._innerHTML.includes(`id="${node.id}"`)))),
      closest: (sel) => {
        if (sel === `#${id}` || (id && sel.includes(`#${id}`))) return el;
        return null;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      focus: () => {
        doc.activeElement = el;
      },
    };
    Object.defineProperty(el, 'innerHTML', {
      get: () => el._innerHTML,
      set: (val) => {
        el.innerHtmlWriteCount = (el.innerHtmlWriteCount || 0) + 1;
        el._innerHTML = String(val || '');
      },
    });
    return el;
  };

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  const doc = {
    activeElement: null,
    documentElement: { lang: 'en' },
    getElementById: (id) => getEl(id),
    querySelector: (sel) => {
      if (sel === '.composer-wrap') return getEl('composer-wrap');
      return null;
    },
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent: (evt) => {
      for (const fn of docListeners.get(evt.type) || []) {
        fn(evt);
      }
    },
  };

  const win = {
    innerWidth: 480,
    innerHeight: 720,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent: (evt) => {
      for (const fn of winListeners.get(evt.type) || []) {
        fn(evt);
      }
    },
  };

  return { doc, win, getEl, makeEl };
}

function createBoundSandbox(options = {}) {
  const appJs = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const i18nSlice = sliceBetween(appJs, 'const I18N = {', '\n  let curLocale =');
  const iconsSlice = sliceBetween(appJs, 'const ICONS = {', '\n  // ---------- Application State ----------');
  const ctxModuleSlice = sliceBetween(
    appJs,
    '// ---------- View B Context Window Ring & Detail Popover (#54) ----------',
    '\n  function setMemoryDirty(',
  );
  const escSlice = sliceBetween(appJs, 'const esc = (s) =>', '\n  const isPanelHidden =');
  const capSlice = extractBalancedFn(appJs, 'supportsThreadContextDetail');
  const extReadOnlySlice = extractBalancedFn(appJs, 'applyExternalReadOnlyUiState');
  const extHdrSlice = extractBalancedFn(appJs, 'renderExternalCodexHeader');
  const applyLocaleSlice = extractBalancedFn(appJs, 'applyLocale');
  const renderThreadHdrSlice = extractBalancedFn(appJs, 'renderThreadHeader');
  const openThreadSlice = extractBalancedFn(appJs, 'openThreadDrawer');
  const closeThreadSlice = extractBalancedFn(appJs, 'closeThreadDrawer');
  const openModelMenuSlice = extractBalancedFn(appJs, 'openModelMenu');
  const docKeyStart = appJs.indexOf("  document.addEventListener('keydown', (e) => {");
  const docKeyCloseRel = appJs.slice(docKeyStart).search(/\n  \}\);/);
  const docKeydownSlice = appJs.slice(docKeyStart, docKeyStart + docKeyCloseRel + 5);
  const compMetaBindStart = appJs.indexOf("const elComposerMeta = document.getElementById('composer-meta');");
  const compMetaBindEnd = appJs.indexOf('const elComposerModelBanner =', compMetaBindStart);
  const compMetaBindSlice = appJs.slice(compMetaBindStart, compMetaBindEnd);

  const { doc, win, getEl, makeEl } = makeFakeDom();
  const fetchCalls = [];
  let fetchHandler = options.fetchHandler || (async () => ({ data: { ok: true } }));

  const ctx = {
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Promise,
    Error,
    RegExp,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    document: doc,
    window: win,
    requestAnimationFrame: (fn) => fn(),
    sandboxFetch: async (url, fetchOpts, opts) => {
      fetchCalls.push({ url, fetchOpts, opts });
      return fetchHandler(url, fetchOpts, opts);
    },
  };

  vm.runInNewContext(
    `
    ${i18nSlice}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    ${iconsSlice}
    ${escSlice}
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    const THREAD_HISTORY_PAGE_SIZE = 40;
    const API_READ_TIMEOUT_MS = 10000;
    let scopeEpoch = 0;
    let workspace = '/repo/demo';
    let serverCapabilities = new Set(['thread_context_detail', 'slash_commands', 'external_codex_sessions', 'external_codex_archive']);
    let openThreadId = '';
    let openThreadObj = null;
    let openThreadEpochRetryCount = 0;
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let lastBoardKey = '';
    let boardScrollTop = 0;
    let briefExpanded = false;
    let settingsScreenOpen = false;
    let modelMenuOpen = false;
    let modelMenuFamilyKey = '';
    let modelMenuHoverFamilyKey = '';
    let selectableModels = [{ id: 'm1', label: 'Gemini' }];
    let selectableModelsLoadedAt = Date.now();
    const elModelMenu = document.getElementById('pt-model-menu');
    let slashMenuOpen = false;
    let pendingHostCmdPrompt = null;
    let activeModalCtx = null;
    let isImeComposing = false;
    let openExternalCodexSessionId = '';
    let openExternalCodexSessionObj = null;
    let openExternalCodexStamp = '';
    let externalCodexArchiveMutationInFlight = false;
    const externalCodexBusySessionIds = new Set();
    let lastSnap = { threads: [] };
    let cachedThreads = [];
    let cachedArchivedThreads = [];
    const pendingModelByThread = new Map();
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const expandedUserMsgIds = new Set();
    let threadVisibleCount = 40;
    let ctxPopoverOpen = false;
    let ctxPopoverPinned = false;
    let ctxPopoverAnchorId = '';
    let ctxPopoverTargetKey = '';
    let ctxPopoverOpenTimer = null;
    let ctxPopoverCloseTimer = null;
    let ctxPopoverReqSeq = 0;
    let ctxPopoverAbortController = null;
    const ctxPopoverExpandedGroups = new Set();
    const ctxPopoverCache = new Map();

    const elBoardScreen = document.getElementById('board-screen');
    const elThreadScreen = document.getElementById('thread-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elBoardBody = document.getElementById('board-body');
    const elChatStream = document.getElementById('chat-stream');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('btn-send');
    const elLiveBar = document.getElementById('live-bar');
    const elComposerWrap = document.getElementById('composer-wrap');
    const elExtReadonlyFooter = document.getElementById('ext-readonly-footer');
    const elExtSessionMetaBar = document.getElementById('ext-session-meta-bar');
    const elBtnExtArchiveCur = document.getElementById('btn-ext-archive-cur');
    const elBtnExtDetailRefresh = document.getElementById('btn-ext-detail-refresh');
    const elCtxPopover = document.getElementById('pt-ctx-popover');
    elCtxPopover.hidden = true;

    const buildScopePayload = (extra = {}) => ({ workspacePath: workspace, coordinatorId: 'coord-1', ...extra });
    const fetchJsonWithTimeout = async (url, fetchOpts, opts) => sandboxFetch(url, fetchOpts, opts);
    const isCodexThread = (th) => Boolean(th && (String(th.engine || '').toLowerCase() === 'codex' || String(th.conversationId || '').startsWith('codex:')));
    const canOpenThreadInMain = (th) => Boolean(th?.conversationId && !isCodexThread(th));
    const formatModelDisplay = (m) => String(m || '').trim();
    const sanitizeModelDisplayText = (s) => String(s || '').trim();
    const matchesLiveThreadModel = () => false;
    const supportsSlashCommands = () => serverCapabilities.has('slash_commands');
    const supportsExternalCodexArchive = () => serverCapabilities.has('external_codex_archive');
    const updateCoordinatorControls = () => {};
    const syncSendButtonState = () => {};
    const abortOpenThreadRequest = () => {};
    const abortOpenExternalCodexRequest = () => {};
    const closeModelMenu = () => { modelMenuOpen = false; };
    const closeSlashMenu = () => { slashMenuOpen = false; };
    const resetSlashComposerState = () => {};
    const clearToast = () => {};
    const optimisticallyMarkThreadIdle = () => {};
    const renderSkeletonLoader = () => '<div class="skel"></div>';
    const refreshOpenThread = async () => {};
    const autoResizeInput = () => {};
    const refreshBoard = async () => {};
    const syncLiveDurationTimer = () => {};
    const refreshRelativeTimeElements = () => {};
    const clearModelSubmenuTimers = () => {};
    const resetModelMenuMainShift = () => {};
    const renderModelMenu = () => {};
    const loadSelectableModels = () => {};
    const loadSlashCatalog = () => {};
    const triggerSlashButtonEntry = () => {};
    const copyText = async () => {};
    const clearHostCommandBanner = () => {};
    const closePtModal = () => {};
    const toggleToastDetail = () => {};
    const closeSettingsScreen = () => {};
    let isLiveOk = true;
    let sortMode = 'priority';
    let memoryActiveView = 'index';
    let memorySnapshot = null;
    const elBtnMemNewTopic = null;
    const elBtnMemBackIndex = null;
    const elBtnMemDelTopic = null;
    const elMemTopicId = null;
    const elMemTopicTitle = null;
    const elMemTopicKeywords = null;
    const elMemTopicSummary = null;
    const elMemDirtyPill = null;
    const setLiveStatus = () => {};
    const syncSettingsUpdateDot = () => {};
    const supportsTopicMemory = () => true;
    const renderBoard = () => {};
    const renderBoardToast = () => {};
    const boardToastState = { text: '' };
    const threadToastState = { text: '' };
    const renderThreadItems = () => {};

    ${capSlice}
    ${ctxModuleSlice}
    ${extReadOnlySlice}
    ${extHdrSlice}
    ${applyLocaleSlice}
    ${renderThreadHdrSlice}
    ${openThreadSlice}
    ${closeThreadSlice}
    ${openModelMenuSlice}
    ${compMetaBindSlice}
    ${docKeydownSlice}
    bindThreadContextPopoverEvents();

    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      setScopeEpoch: (ep) => { scopeEpoch = ep; },
      setCachedThreads: (list) => { cachedThreads = Array.isArray(list) ? list : []; },
      setOpenThread: (th) => { openThreadId = th?.threadId || ''; openThreadObj = th || null; openExternalCodexSessionId = ''; openExternalCodexSessionObj = null; },
      setExternalSession: (sess) => { openThreadId = ''; openThreadObj = null; openExternalCodexSessionId = sess?.sessionId || ''; openExternalCodexSessionObj = sess || null; },
      supportsThreadContextDetail,
      extractThreadContextMetrics,
      buildThreadContextTriggerHtml,
      buildThreadContextFallbackDetail,
      buildThreadContextPopoverHtml,
      openThreadContextPopover,
      closeThreadContextPopover,
      toggleThreadContextPopover,
      resetThreadContextPopoverState,
      syncThreadContextPopoverOnUpdate,
      applyLocale,
      renderThreadHeader,
      renderExternalCodexHeader,
      applyExternalReadOnlyUiState,
      openThreadDrawer,
      closeThreadDrawer,
      openModelMenu,
      getCacheEntry: (key) => ctxPopoverCache.get(key) || null,
      getState: () => ({
        ctxPopoverOpen,
        ctxPopoverPinned,
        ctxPopoverAnchorId,
        ctxPopoverTargetKey,
        openThreadId,
        openExternalCodexSessionId,
        expandedGroups: [...ctxPopoverExpandedGroups],
        cacheSize: ctxPopoverCache.size,
      }),
    };
    `,
    ctx,
  );

  return {
    api: ctx.api,
    doc,
    win,
    getEl,
    makeEl,
    fetchCalls,
    setFetchHandler: (fn) => {
      fetchHandler = fn;
    },
  };
}

test('Static hygiene: trilingual I18N symmetry, zero U+00B7, strict LF, rev 23 preserved, exactly 19 CSS infinite blocks, light/dark & responsive rules', () => {
  const selfRaw = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfRaw.includes('\r\n'), false, 'Test file must use strict LF');
  assert.equal(selfRaw.charCodeAt(0) === 0xfeff, false, 'Test file must not have BOM');
  assert.equal(selfRaw.endsWith('\n'), true, 'Test file must end with trailing LF');
  assert.equal(selfRaw.endsWith('\n\n'), false, 'Test file must not end with blank line');
  assert.equal(selfRaw.includes('\u00B7'), false, 'Test file must not contain U+00B7');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const html = readFileSync(INDEX_HTML_PATH, 'utf8').replace(/\r\n/g, '\n');
  const css = readFileSync(THEME_CSS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const app = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');

  for (const [name, src] of [
    ['index.html', html],
    ['theme.css', css],
    ['app.js', app],
  ]) {
    assert.equal(src.charCodeAt(0) === 0xfeff, false, `${name} must not have BOM`);
    assert.equal(src.includes('\u00B7'), false, `${name} must not contain U+00B7`);
  }

  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 34;/);
  assert.doesNotMatch(app, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);

  // #pt-ctx-popover lives in #thread-screen outside .composer-wrap and #composer-meta
  const popIdx = html.indexOf('id="pt-ctx-popover"');
  const wrapIdx = html.indexOf('class="composer-wrap"');
  const footerIdx = html.indexOf('id="ext-readonly-footer"');
  const settingsIdx = html.indexOf('id="settings-screen"');
  assert.ok(popIdx > wrapIdx && popIdx > footerIdx && popIdx < settingsIdx, '#pt-ctx-popover must sit in #thread-screen after #ext-readonly-footer');

  // CSS infinite count MUST remain strictly 19
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const infSelectors = [];
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let bm;
  while ((bm = blockRe.exec(cssNoComments)) !== null) {
    if (/\binfinite\b/.test(bm[2])) {
      infSelectors.push(bm[1].trim());
    }
  }
  assert.equal(infSelectors.length, 19, `theme.css must have strictly 19 infinite blocks, got ${infSelectors.length}`);

  for (const marker of [
    'button.comp-ctx-btn',
    '.comp-speed-pill',
    '.pt-ctx-popover',
    ':root[data-theme="light"] .pt-ctx-popover',
    '@media (max-width: 410px)',
    '@media (max-width: 340px)',
  ]) {
    assert.ok(css.includes(marker), `theme.css missing ${marker}`);
  }

  // Trilingual I18N parity
  const i18nSlice = sliceBetween(app, 'const I18N = {', 'let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const newKeys = [
    'ctxWindowTitle',
    'ctxRingBtnTip',
    'ctxUsedPctLabel',
    'ctxUsedRawLabel',
    'ctxCompactsBadge',
    'ctxRemainingLabel',
    'ctxEstimatedNote',
    'ctxCacheReuseLabel',
    'ctxNewInputLabel',
    'ctxOutputLabel',
    'ctxTotalsLabel',
    'ctxTotalsSummary',
    'ctxSpeedLabel',
    'ctxSpeedTip',
    'ctxSpeedMeta',
    'ctxTtftLabel',
    'ctxOutputSplitLabel',
    'ctxStepsTelemetryLabel',
    'ctxLoadingHint',
    'ctxCloseTip',
    'ctxGroupSystemPrompt',
    'ctxGroupTools',
    'ctxGroupMcpTools',
    'ctxGroupRules',
    'ctxGroupSkills',
    'ctxGroupFiles',
    'ctxGroupChatMessages',
    'ctxGroupToolResults',
    'ctxGroupSubagents',
    'ctxGroupPlugins',
    'ctxGroupOther',
    'ctxTruncationNote',
    'ctxBasisCumulativeNote',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18nCtx.I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const k of newKeys) {
      assert.ok(k in dict, `Missing I18N.${loc}.${k}`);
      const sample =
        typeof dict[k] === 'function'
          ? k === 'ctxTotalsSummary'
            ? dict[k]('1k', '2k', '3k')
            : k === 'ctxRingBtnTip' || k === 'ctxSpeedMeta'
              ? dict[k]('15.7%', '80k / 512k')
              : k === 'ctxTruncationNote'
                ? dict[k]('max_turns')
                : dict[k](3)
          : String(dict[k]);
      assert.ok(sample.length > 0, `Empty I18N.${loc}.${k}`);
      assert.equal(sample.includes('\u00B7'), false, `U+00B7 in I18N.${loc}.${k}`);
    }
  }
  assert.match(css, /\.pt-ctx-children\s*\{[\s\S]*?max-height:\s*156px;[\s\S]*?overflow-y:\s*auto;/);
});

test('Context ring SVG thresholds (<1%, <70%, 70-89%, >=90%, no maxTokens) and tok/s pill visibility', () => {
  const { api, getEl } = createBoundSandbox();

  // 1. Antigravity < 70% (15.7%) + tok/s
  api.renderThreadHeader({
    threadId: 'pt-ctx-1',
    localId: 'thr-001',
    title: 'Agy Context',
    engine: 'antigravity',
    modelDisplayName: 'Gemini 4 Neon',
    toolStepCount: 5,
    usage: {
      contextTokens: 80221,
      compactLimit: 512000,
      compactPercent: 15.7,
      windowTokPerSec: 151.8,
      latestTokPerSec: 154.2,
    },
  });
  let metaHtml = getEl('composer-meta').innerHTML;
  assert.ok(metaHtml.includes('id="btn-comp-ctx"'));
  assert.ok(metaHtml.includes('tone-ok'));
  assert.ok(metaHtml.includes('>15.7%<'));
  assert.ok(metaHtml.includes('stroke-dashoffset="35.75"'));
  assert.ok(metaHtml.includes('id="comp-speed-pill"'));
  assert.ok(metaHtml.includes('151.8 tok/s'));

  // 2. < 1% (0.8%)
  api.renderThreadHeader({
    threadId: 'pt-ctx-2',
    localId: 'thr-002',
    title: 'Small Context',
    engine: 'antigravity',
    usage: {
      contextTokens: 4096,
      compactLimit: 512000,
      compactPercent: 0.8,
      latestTokPerSec: 120.5,
    },
  });
  metaHtml = getEl('composer-meta').innerHTML;
  assert.ok(metaHtml.includes('tone-ok'));
  assert.ok(metaHtml.includes('>0.8%<'));
  assert.ok(metaHtml.includes('120.5 tok/s'));

  // 3. 70% - 89% warn
  api.renderThreadHeader({
    threadId: 'pt-ctx-3',
    localId: 'thr-003',
    title: 'Warn Context',
    engine: 'antigravity',
    usage: {
      contextTokens: 380000,
      compactLimit: 512000,
      compactPercent: 74.2,
    },
  });
  metaHtml = getEl('composer-meta').innerHTML;
  assert.ok(metaHtml.includes('tone-warn'));
  assert.ok(metaHtml.includes('>74.2%<'));

  // 4. >= 90% danger + Codex hides outer tok/s pill
  api.renderThreadHeader({
    threadId: 'pt-ctx-4',
    localId: 'thr-004',
    title: 'Danger Codex',
    engine: 'codex',
    usage: {
      contextTokens: 235000,
      compactLimit: 256000,
      compactPercent: 91.8,
      latestTokPerSec: 95.0,
    },
  });
  metaHtml = getEl('composer-meta').innerHTML;
  assert.ok(metaHtml.includes('tone-danger'));
  assert.ok(metaHtml.includes('>91.8%<'));
  assert.equal(metaHtml.includes('id="comp-speed-pill"'), false, 'Codex thread must not render Antigravity outer tok/s pill');

  // 5. No maxTokens but has usedTokens -> neutral ring + compact token label
  api.renderThreadHeader({
    threadId: 'pt-ctx-5',
    localId: 'thr-005',
    title: 'No Limit',
    engine: 'antigravity',
    usage: {
      contextTokens: 12400,
      compactLimit: 0,
    },
  });
  metaHtml = getEl('composer-meta').innerHTML;
  assert.ok(metaHtml.includes('tone-neutral'));
  assert.ok(metaHtml.includes('>12.4k<'));
});

test('Antigravity 9-group breakdown popover, child expansion, estimate note, cache bar, tok/s + TTFT telemetry, and 4s cache reuse', async () => {
  const { api, getEl, makeEl, fetchCalls, setFetchHandler } = createBoundSandbox();

  const detailPayload = {
    ok: true,
    engine: 'antigravity',
    modelName: 'Gemini 4 Neon (XHigh)',
    context: {
      usedTokens: 80221,
      estimatedTokensUsed: 89323,
      maxTokens: 512000,
      percent: 15.7,
      remainingTokens: 431779,
      remainingPercent: 84.3,
      compactCount: 7,
      truncationReason: '',
      basis: 'reported',
    },
    turnSplit: {
      cacheReadTokens: 77876,
      cacheReadPercent: 97.1,
      newInputTokens: 2345,
      newInputPercent: 2.9,
      outputTokens: 1240,
      thinkingOutputTokens: 620,
      responseOutputTokens: 620,
    },
    totals: {
      totalTokens: 1200000,
      inputTokens: 40000,
      cacheReadTokens: 1100000,
      outputTokens: 60000,
      reasoningOutputTokens: 0,
    },
    speed: {
      supported: true,
      latestTokPerSec: 154.2,
      avgTokPerSec: 148.6,
      windowTokPerSec: 151.8,
      latestTtftMs: 1820,
      latestStreamingMs: 8040,
      sampleCount: 12,
    },
    breakdown: {
      supported: true,
      totalTokens: 89323,
      groups: [
        { key: 'system_prompt', type: 'TOKEN_TYPE_SYSTEM_PROMPT', name: 'System Prompt', numTokens: 5100, percent: 1.0 },
        { key: 'tools', type: 'TOKEN_TYPE_TOOLS', name: 'Tool Definitions', numTokens: 4200, percent: 0.8 },
        { key: 'mcp_tools', type: 'TOKEN_TYPE_MCP_TOOLS', name: 'MCP Tools', numTokens: 2100, percent: 0.4 },
        { key: 'rules', type: 'TOKEN_TYPE_RULES', name: 'Rules', numTokens: 1800, percent: 0.4 },
        { key: 'skills', type: 'TOKEN_TYPE_SKILLS', name: 'Skills', numTokens: 1200, percent: 0.2 },
        { key: 'files', type: 'TOKEN_TYPE_FILES', name: 'Files', numTokens: 3400, percent: 0.7 },
        {
          key: 'chat_messages',
          type: 'TOKEN_TYPE_CHAT_MESSAGES',
          name: 'Chat Messages',
          numTokens: 65684,
          percent: 12.8,
          children: [{ name: '3648: CHECKPOINT', numTokens: 9214 }],
        },
        { key: 'tool_results', type: 'TOKEN_TYPE_TOOL_RESULTS', name: 'Tool Results', numTokens: 4939, percent: 1.0 },
        { key: 'other', type: 'TOKEN_TYPE_OTHER', name: 'Other', numTokens: 900, percent: 0.2 },
      ],
    },
    updatedAt: '2026-12-03T02:41:00.000Z',
  };

  setFetchHandler(async () => ({ data: detailPayload }));

  const th = {
    threadId: 'pt-agy-9',
    localId: 'thr-009',
    title: 'Breakdown Thread',
    engine: 'antigravity',
    modelDisplayName: 'Gemini 4 Neon (XHigh)',
    toolStepCount: 9,
    updatedAt: '2026-12-03T02:41:00.000Z',
    usage: {
      contextTokens: 80221,
      estimatedTokensUsed: 89323,
      compactLimit: 512000,
      compactPercent: 15.7,
      compactCount: 7,
      lastCacheReadTokens: 77876,
      lastInputTokens: 2345,
      thinkingOutputTokens: 620,
      responseOutputTokens: 620,
      latestTokPerSec: 154.2,
      windowTokPerSec: 151.8,
      avgTokPerSec: 148.6,
      latestTtftMs: 1820,
      speedSampleCount: 12,
    },
  };
  api.setOpenThread(th);
  api.renderThreadHeader(th);

  // Simulate click on #btn-comp-ctx inside #composer-meta
  const fakeBtn = makeEl('btn-comp-ctx');
  getEl('composer-meta').dispatchEvent({
    type: 'click',
    target: { closest: (sel) => (sel === '#btn-comp-ctx' ? fakeBtn : null) },
    stopPropagation() {},
  });

  // Immediately visible (zero blank flash) before fetch settles
  const pop = getEl('pt-ctx-popover');
  assert.equal(pop.hidden, false);
  assert.ok(pop.innerHTML.includes('上下文窗口'));
  assert.ok(pop.innerHTML.includes('已压缩 7 次'));

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].url.includes('/api/thread_context_detail?'));
  assert.ok(fetchCalls[0].url.includes('threadId=pt-agy-9'));

  const html = pop.innerHTML;
  assert.ok(html.includes('已使用 15.7%'));
  assert.ok(html.includes('80.2k / 512k'));
  for (const grpLabel of [
    '系统提示词',
    '工具定义',
    'MCP 工具',
    '规则与记忆',
    '技能与工作流',
    '关联文件',
    '对话消息',
    '工具调用与输出',
    '其他开销',
    '剩余空间',
  ]) {
    assert.ok(html.includes(grpLabel), `Missing breakdown label: ${grpLabel}`);
  }
  assert.ok(html.includes('分类按 LS 预估口径合计 89.3k'));
  assert.ok(html.includes('缓存复用上下文'));
  assert.ok(html.includes('97.1%'));
  assert.ok(html.includes('本步新增输入'));
  assert.ok(html.includes('2.9%'));
  assert.ok(html.includes('151.8 tok/s'));
  assert.ok(html.includes('1.82s'));
  assert.ok(html.includes('620 / 620'));
  assert.equal(html.includes('3648: CHECKPOINT'), false, 'Child items collapsed until clicked');

  // Expand chat_messages children
  const grpBtn = makeEl('grp-chat');
  grpBtn.dataset.ctxGroup = 'chat_messages';
  pop.dispatchEvent({
    type: 'click',
    target: { closest: (sel) => (sel === '[data-ctx-group]' ? grpBtn : null) },
    stopPropagation() {},
  });
  assert.ok(pop.innerHTML.includes('3648: CHECKPOINT'));
  assert.ok(pop.innerHTML.includes('9.2k'));

  // Close and reopen within 4s TTL -> reuses cache with 0 extra fetch
  api.closeThreadContextPopover();
  assert.equal(pop.hidden, true);
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalls.length, 1, 'Short-TTL cache hit must avoid duplicate GET');
  assert.equal(pop.hidden, false);
});

test('Legacy backend degradation (no thread_context_detail capability), Codex 4D fallback, and External Codex readonly ring', async () => {
  const { api, getEl, makeEl, fetchCalls, setFetchHandler } = createBoundSandbox();

  // 1. Legacy backend without thread_context_detail -> 0 fetches, renders 4D breakdown & totals
  api.setCapabilities(['slash_commands', 'external_codex_sessions']);
  const codexTh = {
    threadId: 'pt-codex-1',
    localId: 'thr-010',
    title: 'Codex Legacy',
    engine: 'codex',
    modelDisplayName: 'GPT-5.3 Codex',
    usage: {
      contextTokens: 48200,
      compactLimit: 256000,
      compactPercent: 18.8,
      compactCount: 2,
      inputTokens: 12000,
      cacheReadTokens: 160000,
      outputTokens: 8400,
      lastCacheReadTokens: 45000,
      lastInputTokens: 3200,
    },
  };
  api.setOpenThread(codexTh);
  api.renderThreadHeader(codexTh);
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(fetchCalls.length, 0, 'Must not call /api/thread_context_detail without capability');
  const pop = getEl('pt-ctx-popover');
  assert.equal(pop.hidden, false);
  assert.ok(pop.innerHTML.includes('已使用 18.8%'));
  assert.ok(pop.innerHTML.includes('缓存复用上下文'));
  assert.ok(pop.innerHTML.includes('本步新增输入'));
  assert.ok(pop.innerHTML.includes('模型输出'));
  assert.ok(pop.innerHTML.includes('剩余空间'));
  assert.ok(pop.innerHTML.includes('会话累计'));
  assert.ok(pop.innerHTML.includes('输入 12k / 缓存 160k / 输出 8.4k'));

  // 2. External Codex readonly footer ring + on-demand detail fetch with externalCodexSessionId
  api.setCapabilities(['thread_context_detail', 'external_codex_sessions', 'external_codex_archive']);
  setFetchHandler(async () => ({
    data: {
      ok: true,
      engine: 'external_codex',
      modelName: 'gpt-5.4-codex',
      context: {
        usedTokens: 64000,
        maxTokens: 256000,
        percent: 25,
        remainingTokens: 192000,
        remainingPercent: 75,
        compactCount: 1,
      },
      turnSplit: {
        cacheReadTokens: 60000,
        cacheReadPercent: 93.8,
        newInputTokens: 4000,
        newInputPercent: 6.2,
        outputTokens: 2100,
      },
      totals: {
        inputTokens: 9000,
        cacheReadTokens: 120000,
        outputTokens: 6500,
      },
      speed: { supported: false },
      breakdown: { supported: false, groups: [] },
    },
  }));

  const extSess = {
    sessionId: '019a0000-0000-7000-8000-000000000099',
    title: 'External Session',
    matchedVia: 'repo',
    usage: {
      contextTokens: 64000,
      compactLimit: 256000,
      compactPercent: 25,
      compactCount: 1,
    },
  };
  api.setExternalSession(extSess);
  api.renderExternalCodexHeader(extSess);

  const footer = getEl('ext-readonly-footer');
  assert.equal(footer.hidden, false);
  assert.ok(footer.innerHTML.includes('id="btn-ext-ctx"'));
  assert.ok(footer.innerHTML.includes('>25%<'));

  const extBtn = makeEl('btn-ext-ctx');
  footer.dispatchEvent({
    type: 'click',
    target: { closest: (sel) => (sel === '#btn-ext-ctx' ? extBtn : null) },
    stopPropagation() {},
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].url.includes('externalCodexSessionId=019a0000-0000-7000-8000-000000000099'));
  assert.ok(pop.innerHTML.includes('已使用 25%'));
  assert.ok(pop.innerHTML.includes('gpt-5.4-codex'));

  // Switching back to managed thread hides external footer & closes popover
  api.renderThreadHeader(codexTh);
  assert.equal(footer.hidden, true);
});

test('Auto-close triggers (Escape, outside click, openModelMenu, closeThreadDrawer) and thread-switch race guard', async () => {
  const { api, doc, getEl, setFetchHandler } = createBoundSandbox();

  // Delayed slow response for Thread A
  let resolveThreadA;
  setFetchHandler(
    () =>
      new Promise((resolve) => {
        resolveThreadA = resolve;
      }),
  );

  const thA = {
    threadId: 'pt-race-a',
    localId: 'thr-101',
    title: 'Thread A',
    engine: 'antigravity',
    usage: { contextTokens: 20000, compactLimit: 512000, compactPercent: 3.9 },
  };
  const thB = {
    threadId: 'pt-race-b',
    localId: 'thr-102',
    title: 'Thread B',
    engine: 'antigravity',
    usage: { contextTokens: 90000, compactLimit: 512000, compactPercent: 17.6 },
  };
  api.setCachedThreads([thA, thB]);
  api.setOpenThread(thA);
  api.renderThreadHeader(thA);

  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  const pop = getEl('pt-ctx-popover');
  assert.equal(pop.hidden, false);
  assert.ok(pop.innerHTML.includes('已使用 3.9%'));

  // Switch to Thread B before Thread A's response arrives
  await api.openThreadDrawer('pt-race-b');
  assert.equal(pop.hidden, true, 'Switching threads must close popover');

  // Open Thread B's popover with a newer instant response
  setFetchHandler(async () => ({
    data: {
      ok: true,
      engine: 'antigravity',
      context: { usedTokens: 90000, maxTokens: 512000, percent: 17.6, remainingTokens: 422000, remainingPercent: 82.4 },
      turnSplit: { cacheReadTokens: 80000, cacheReadPercent: 88.9, newInputTokens: 10000, newInputPercent: 11.1, outputTokens: 500 },
      totals: { inputTokens: 10000, cacheReadTokens: 80000, outputTokens: 500 },
      speed: { supported: false },
      breakdown: { supported: true, groups: [{ key: 'chat_messages', name: 'Chat Messages', numTokens: 90000, percent: 17.6 }] },
    },
  }));
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  await new Promise((r) => setTimeout(r, 10));

  // Now resolve stale Thread A response with distinctive fake number
  assert.ok(resolveThreadA);
  resolveThreadA({
    data: {
      ok: true,
      engine: 'antigravity',
      context: { usedTokens: 11111, maxTokens: 512000, percent: 2.2, remainingTokens: 500889, remainingPercent: 97.8 },
      turnSplit: { cacheReadTokens: 0, cacheReadPercent: 0, newInputTokens: 0, newInputPercent: 0, outputTokens: 0 },
      totals: {},
      speed: { supported: false },
      breakdown: { supported: true, groups: [{ key: 'other', name: 'STALE_THREAD_A', numTokens: 11111, percent: 2.2 }] },
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pop.innerHTML.includes('STALE_THREAD_A'), false, 'Stale Thread A detail MUST be discarded');
  assert.ok(pop.innerHTML.includes('已使用 17.6%'));

  // Escape closes popover
  doc.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(pop.hidden, true);

  // Reopen then openModelMenu closes popover
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  assert.equal(pop.hidden, false);
  api.openModelMenu();
  assert.equal(pop.hidden, true);

  // Reopen then outside click closes popover
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  assert.equal(pop.hidden, false);
  doc.dispatchEvent({ type: 'click', target: { closest: () => null } });
  assert.equal(pop.hidden, true);

  // Reopen then closeThreadDrawer closes popover
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  assert.equal(pop.hidden, false);
  api.closeThreadDrawer({ refresh: false });
  assert.equal(pop.hidden, true);
});

test('Hover delay (~160ms open, ~220ms close), hover-to-popover continuity, and disconnected button guard on polling', async () => {
  const { api, getEl, makeEl } = createBoundSandbox();
  api.setCapabilities([]);
  const th = {
    threadId: 'pt-hover-1',
    localId: 'thr-201',
    title: 'Hover Test',
    engine: 'antigravity',
    usage: { contextTokens: 50000, compactLimit: 512000, compactPercent: 9.8 },
  };
  api.setOpenThread(th);
  api.renderThreadHeader(th);

  const compMeta = getEl('composer-meta');
  const pop = getEl('pt-ctx-popover');
  const hoverBtn = makeEl('btn-comp-ctx');

  // mouseover opens after ~160ms
  compMeta.dispatchEvent({
    type: 'mouseover',
    target: { closest: (sel) => (sel === '#btn-comp-ctx' ? hoverBtn : null) },
    relatedTarget: null,
  });
  assert.equal(pop.hidden, true, 'Popover waits for hover delay before opening');
  await new Promise((r) => setTimeout(r, 190));
  assert.equal(pop.hidden, false, 'Popover opens after ~160ms hover');
  assert.equal(api.getState().ctxPopoverPinned, false);

  // Disconnected anchor button during 1.2s polling innerHTML replace must NOT trigger mouseout close
  hoverBtn.isConnected = false;
  compMeta.dispatchEvent({
    type: 'mouseout',
    target: { closest: (sel) => (sel === '#btn-comp-ctx' ? hoverBtn : null) },
    relatedTarget: null,
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(pop.hidden, false, 'Polling DOM rebuild must not prematurely close hovered popover');

  // Connected mouseout to popover keeps popover open
  hoverBtn.isConnected = true;
  compMeta.dispatchEvent({
    type: 'mouseout',
    target: { closest: (sel) => (sel === '#btn-comp-ctx' ? hoverBtn : null) },
    relatedTarget: pop,
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(pop.hidden, false);

  // Moving out of popover closes after ~220ms
  pop.dispatchEvent({
    type: 'mouseleave',
    target: pop,
    relatedTarget: null,
  });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(pop.hidden, true);
});

test('Viewport boundary clamp positioning and en / zh-CN / zh-TW live popover formatting', () => {
  const { api, win, getEl } = createBoundSandbox();
  api.setCapabilities([]);
  win.innerWidth = 320;
  win.innerHeight = 460;
  const anchor = getEl('btn-comp-ctx');
  anchor._rect = { left: 260, right: 315, top: 410, bottom: 432, width: 55, height: 22 };

  const th = {
    threadId: 'pt-pos-1',
    localId: 'thr-301',
    title: 'Locale & Clamp',
    engine: 'antigravity',
    toolStepCount: 4,
    usage: {
      contextTokens: 32000,
      compactLimit: 512000,
      compactPercent: 6.3,
      compactCount: 2,
      lastCacheReadTokens: 28000,
      lastInputTokens: 4000,
      latestTokPerSec: 162.4,
      latestTtftMs: 920,
      thinkingOutputTokens: 400,
      responseOutputTokens: 500,
    },
  };
  api.setOpenThread(th);
  api.renderThreadHeader(th);

  api.setLocale('en');
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  const pop = getEl('pt-ctx-popover');
  assert.equal(pop.hidden, false);
  assert.ok(pop.innerHTML.includes('Context window'));
  assert.ok(pop.innerHTML.includes('Compacted 2x'));
  assert.ok(pop.innerHTML.includes('Used 6.3%'));
  assert.ok(pop.innerHTML.includes('162.4 tok/s'));
  assert.ok(pop.innerHTML.includes('920ms'));
  const leftPx = parseInt(pop.style.left, 10);
  const bottomPx = parseInt(pop.style.bottom, 10);
  assert.ok(leftPx >= 10 && leftPx <= 310, `Clamped leftPx=${leftPx}`);
  assert.ok(bottomPx >= 10, `Positive upward bottomPx=${bottomPx}`);

  api.setLocale('zh-TW');
  api.renderThreadHeader(th);
  assert.ok(pop.innerHTML.includes('上下文視窗'));
  assert.ok(pop.innerHTML.includes('已壓縮 2 次'));
  assert.ok(pop.innerHTML.includes('快取重用上下文'));
});

test('Review thr-392 regressions (P1-1..P1-5, P2-2 & P2-5): subagents/plugins groups, loading unlock & 3s backoff, null-safe numbers, scalar fallbacks, footer diff guard, truncation/cumulative hints, and locale aria-label', async () => {
  const { api, getEl, makeEl, fetchCalls, setFetchHandler } = createBoundSandbox();

  // P1-1 + P2-5: subagents & plugins groups + Top 12 child slice
  const children14 = Array.from({ length: 14 }, (_, i) => ({
    name: `item-${i + 1}`,
    numTokens: (14 - i) * 100,
  }));
  const full9Detail = {
    ok: true,
    engine: 'antigravity',
    modelName: 'Gemini 4 Neon',
    context: {
      usedTokens: 100000,
      maxTokens: 500000,
      percent: 20,
      remainingTokens: null,
      remainingPercent: null,
      compactCount: 1,
      truncationReason: 'max_steps <script>alert(1)</script>',
      basis: 'turn_cumulative',
    },
    turnSplit: {
      cacheReadTokens: 80000,
      cacheReadPercent: null,
      newInputTokens: 20000,
      newInputPercent: null,
      outputTokens: 0,
      thinkingOutputTokens: 0,
      responseOutputTokens: 0,
    },
    totals: {
      inputTokens: 20000,
      cacheReadTokens: 80000,
      outputTokens: 12000,
      reasoningOutputTokens: 500,
    },
    speed: { supported: false },
    breakdown: {
      supported: true,
      totalTokens: 100000,
      groups: [
        { key: 'system_prompt', name: 'System Prompt', numTokens: 5000, percent: null },
        { key: 'tools', name: 'Tools', numTokens: 4000, percent: 0.8 },
        { key: 'mcp_tools', name: 'MCP Tools', numTokens: 3000, percent: 0.6 },
        { key: 'rules', name: 'Rules', numTokens: 2000, percent: 0.4 },
        { key: 'skills', name: 'Skills', numTokens: 1000, percent: 0.2 },
        { key: 'subagents', name: 'Subagents', numTokens: 6000, percent: 1.2 },
        { key: 'plugins', name: 'Plugins', numTokens: 2500, percent: 0.5 },
        { key: 'chat_messages', name: 'Chat Messages', numTokens: 70000, percent: 14, children: children14 },
        { key: 'other', name: 'Other', numTokens: 6500, percent: 1.3 },
      ],
    },
  };
  setFetchHandler(async () => ({ data: full9Detail }));

  const th1 = {
    threadId: 'pt-p1-1',
    localId: 'thr-401',
    title: 'Subagents & Nulls',
    engine: 'antigravity',
    usage: { contextTokens: 100000, compactLimit: 500000, compactPercent: 20 },
  };
  api.setOpenThread(th1);
  api.renderThreadHeader(th1);
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  await new Promise((r) => setTimeout(r, 15));

  const pop = getEl('pt-ctx-popover');
  const html = pop.innerHTML;
  // P1-1: subagents & plugins localized labels
  assert.ok(html.includes('子智能体'));
  assert.ok(html.includes('插件'));
  // P1-3: explicit null values fell back cleanly instead of becoming 0
  assert.ok(html.includes('400k'), 'remainingTokens null must fall back to 500000 - 100000 = 400k');
  assert.ok(html.includes('80%'), 'remainingPercent & cacheReadPercent null must fall back cleanly');
  assert.ok(html.includes('1%'), 'group.percent null (5000 / 500000) must fall back to 1%');
  // P2-2: escaped truncationReason & turn_cumulative hint
  assert.ok(html.includes('截断说明：max_steps &lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.ok(html.includes('当前按老会话累计口径回退估算'));

  // P2-5: expanding children shows Top 12 (item-12 present, item-13 excluded)
  const grpBtn = makeEl('grp-chat-top12');
  grpBtn.dataset.ctxGroup = 'chat_messages';
  pop.dispatchEvent({
    type: 'click',
    target: { closest: (sel) => (sel === '[data-ctx-group]' ? grpBtn : null) },
    stopPropagation() {},
  });
  assert.ok(pop.innerHTML.includes('item-12'));
  assert.equal(pop.innerHTML.includes('item-13'), false, 'Child list must cap at Top 12');

  // P2-5: applyLocale updates #pt-ctx-popover aria-label
  api.applyLocale('en');
  assert.equal(pop.getAttribute('aria-label'), 'Context window');
  assert.ok(pop.innerHTML.includes('Subagents'));
  assert.ok(pop.innerHTML.includes('Plugins'));
  api.applyLocale('zh-TW');
  assert.equal(pop.getAttribute('aria-label'), '上下文視窗');
  assert.ok(pop.innerHTML.includes('子代理'));
  assert.ok(pop.innerHTML.includes('外掛'));

  // P1-4: fallback scalar alignment (lastOutputTokens: 0 must NOT read cumulative outputTokens!)
  const fbZeroLast = api.buildThreadContextFallbackDetail({
    kind: 'thread',
    obj: {
      threadId: 'pt-p1-4a',
      engine: 'codex',
      usage: {
        contextTokens: 20000,
        compactLimit: 100000,
        outputTokens: 50000,
        lastOutputTokens: 0,
        lastReasoningOutputTokens: 0,
      },
    },
  });
  assert.equal(fbZeroLast.turnSplit.outputTokens, 0, 'lastOutputTokens=0 must never fall back to cumulative outputTokens');
  assert.equal(fbZeroLast.totals.outputTokens, 50000);

  const fbSplitFallback = api.buildThreadContextFallbackDetail({
    kind: 'external_codex',
    obj: {
      sessionId: '019a0000-0000-7000-8000-000000000104',
      usage: {
        contextTokens: 30000,
        compactLimit: 100000,
        lastOutputTokens: 1500,
        lastReasoningOutputTokens: 400,
        totalThinkingOutputTokens: 2800,
      },
    },
  });
  assert.equal(fbSplitFallback.turnSplit.outputTokens, 1500);
  assert.equal(fbSplitFallback.turnSplit.thinkingOutputTokens, 400);
  assert.equal(fbSplitFallback.turnSplit.responseOutputTokens, 1100);
  assert.equal(fbSplitFallback.totals.reasoningOutputTokens, 2800);

  // P1-2: switching away during pending fetch MUST still unlock loading=false when request settles,
  // and failed fetch activates 3000ms backoff to stop 1.2s polling storm
  api.setLocale('zh-CN');
  fetchCalls.length = 0;
  let rejectPendingA;
  setFetchHandler(
    () =>
      new Promise((_, reject) => {
        rejectPendingA = reject;
      }),
  );
  const thRaceA = {
    threadId: 'pt-p1-2-a',
    localId: 'thr-402',
    engine: 'antigravity',
    usage: { contextTokens: 15000, compactLimit: 100000, compactPercent: 15 },
  };
  const thRaceB = {
    threadId: 'pt-p1-2-b',
    localId: 'thr-403',
    engine: 'antigravity',
    usage: { contextTokens: 25000, compactLimit: 100000, compactPercent: 25 },
  };
  api.setCachedThreads([thRaceA, thRaceB]);
  api.setOpenThread(thRaceA);
  api.renderThreadHeader(thRaceA);
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  assert.equal(api.getCacheEntry('thread:pt-p1-2-a')?.loading, true);

  // Switch to Thread B while Thread A is still in-flight
  await api.openThreadDrawer('pt-p1-2-b');
  rejectPendingA(new Error('network timeout'));
  await new Promise((r) => setTimeout(r, 15));
  const entryAfterSwitch = api.getCacheEntry('thread:pt-p1-2-a');
  assert.equal(entryAfterSwitch?.loading, false, 'P1-2: loading lock must unconditionally clear after race');
  assert.ok(entryAfterSwitch?.failedAt > 0, 'P1-2: failure timestamp recorded');

  // Switch back to Thread A within 3000ms backoff -> opens gracefully with 0 immediate retry storm
  const callsBeforeReopen = fetchCalls.length;
  api.setOpenThread(thRaceA);
  api.renderThreadHeader(thRaceA);
  api.openThreadContextPopover('btn-comp-ctx', { pinned: true });
  api.syncThreadContextPopoverOnUpdate();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalls.length, callsBeforeReopen, 'P1-2: 3000ms failure backoff must suppress 1.2s polling retries');

  // P1-5: elExtReadonlyFooter skips redundant innerHTML rebuild when content unchanged
  const extSess = {
    sessionId: '019a0000-0000-7000-8000-000000000105',
    title: 'External Diff Guard',
    matchedVia: 'repo',
    usage: { contextTokens: 20000, compactLimit: 100000, compactPercent: 20 },
  };
  const footer = getEl('ext-readonly-footer');
  footer.innerHtmlWriteCount = 0;
  api.setExternalSession(extSess);
  api.renderExternalCodexHeader(extSess);
  const firstWriteCount = footer.innerHtmlWriteCount;
  assert.equal(firstWriteCount, 1);
  // Polling re-render with identical state must NOT rewrite innerHTML
  api.renderExternalCodexHeader(extSess);
  assert.equal(footer.innerHtmlWriteCount, firstWriteCount, 'P1-5: identical external footer must skip innerHTML rewrite');
  // Switching back to managed thread clears dataset.renderedHtml
  api.renderThreadHeader(thRaceA);
  assert.equal(footer.hidden, true);
  assert.equal(footer.dataset.renderedHtml, undefined);
});
