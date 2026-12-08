import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars/threads/app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars/threads/theme.css');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars/threads/index.html');
const TEST_SELF_PATH = fileURLToPath(import.meta.url);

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
  for (let i = bodyStart; i < source.length; i += 1) {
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

function createMergeDom() {
  const elementsById = new Map();

  class MiniClassList {
    constructor(owner) {
      this.owner = owner;
      this.set = new Set();
    }
    syncFrom(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    syncTo() {
      this.owner._className = [...this.set].join(' ');
    }
    add(...names) {
      for (const n of names) if (n) this.set.add(n);
      this.syncTo();
    }
    remove(...names) {
      for (const n of names) this.set.delete(n);
      this.syncTo();
    }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force);
      if (next) this.set.add(name);
      else this.set.delete(name);
      this.syncTo();
      return next;
    }
    contains(name) {
      return this.set.has(name);
    }
  }

  function decodeEntities(s) {
    return String(s || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }

  function matchesSingleSelector(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    const trimmed = sel.trim();
    if (!trimmed) return false;
    let rest = trimmed;
    const attrHits = [];
    rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g, (_, attr, val) => {
      attrHits.push({ attr, val });
      return '';
    });
    const idHits = [];
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, idVal) => {
      idHits.push(idVal);
      return '';
    });
    const clsHits = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      clsHits.push(cls);
      return '';
    });
    const tag = rest.trim().toUpperCase();
    if (tag && el.tagName !== tag) return false;
    for (const idVal of idHits) if (el.id !== idVal) return false;
    for (const cls of clsHits) if (!el.classList.contains(cls)) return false;
    for (const { attr, val } of attrHits) {
      const actual = el.getAttribute(attr);
      if (actual === null) return false;
      if (val !== undefined && actual !== val) return false;
    }
    return true;
  }

  function matchesSelector(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    return String(sel)
      .split(',')
      .some((part) => matchesSingleSelector(el, part));
  }

  function makeTextNode(val) {
    return {
      nodeType: 3,
      nodeValue: String(val ?? ''),
      textContent: String(val ?? ''),
      parentNode: null,
    };
  }

  function escapeAttr(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function escapeText(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function serializeNode(node) {
    if (!node) return '';
    if (node.nodeType === 3) return escapeText(node.nodeValue ?? node.textContent ?? '');
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    const attrs = [];
    for (const [k, v] of node._attrsMap.entries()) {
      attrs.push(
        v === '' && (k === 'open' || k === 'disabled' || k === 'hidden')
          ? k
          : `${k}="${escapeAttr(v)}"`,
      );
    }
    const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';
    const inner = node.childNodes.map(serializeNode).join('');
    return `<${tag}${attrStr}>${inner}</${tag}>`;
  }

  function parseHtmlIntoChildren(parent, html) {
    const src = String(html || '');
    const voidTags = new Set([
      'BR',
      'HR',
      'INPUT',
      'IMG',
      'LINE',
      'POLYLINE',
      'CIRCLE',
      'RECT',
      'POLYGON',
      'PATH',
    ]);
    const stack = [parent];
    const tagRe = /<\/?([a-zA-Z0-9-]+)([^>]*)>/g;
    let lastIdx = 0;
    let match;
    while ((match = tagRe.exec(src)) !== null) {
      if (match.index > lastIdx) {
        const textVal = decodeEntities(src.slice(lastIdx, match.index));
        if (textVal) stack[stack.length - 1].appendChild(makeTextNode(textVal));
      }
      lastIdx = tagRe.lastIndex;
      const rawTag = match[0];
      const tagName = match[1].toUpperCase();
      if (rawTag.startsWith('</')) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName === tagName) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = makeEl(tagName);
      const attrStr = match[2] || '';
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const k = am[1];
        const v = am[2] !== undefined ? decodeEntities(am[2]) : '';
        el.setAttribute(k, v);
      }
      stack[stack.length - 1].appendChild(el);
      if (!rawTag.endsWith('/>') && !voidTags.has(tagName)) {
        stack.push(el);
      }
    }
    if (lastIdx < src.length) {
      const tailText = decodeEntities(src.slice(lastIdx));
      if (tailText) stack[stack.length - 1].appendChild(makeTextNode(tailText));
    }
  }

  function makeEl(tagName = 'DIV', idVal = '') {
    let innerHtmlValue = '';
    const attrs = new Map();
    const listeners = [];
    const el = {
      nodeType: 1,
      tagName: String(tagName || 'DIV').toUpperCase(),
      _id: '',
      _className: '',
      _attrsMap: attrs,
      _htmlDirty: false,
      childNodes: [],
      children: [],
      options: null,
      parentNode: null,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      title: '',
      placeholder: '',
      style: {},
      classList: null,
      dataset: null,
      focused: false,
      get id() {
        return el._id;
      },
      set id(v) {
        const next = String(v || '');
        if (el._id && el._id !== next && elementsById.get(el._id) === el) {
          elementsById.delete(el._id);
        }
        el._id = next;
        if (next) {
          attrs.set('id', next);
          elementsById.set(next, el);
        } else {
          attrs.delete('id');
        }
      },
      get className() {
        return el._className;
      },
      set className(v) {
        el._className = String(v || '');
        el.classList.syncFrom(el._className);
        attrs.set('class', el._className);
      },
      get textContent() {
        return el.childNodes.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        el.childNodes = [];
        el.children = [];
        innerHtmlValue = '';
        el._htmlDirty = false;
        if (v !== '' && v !== null && v !== undefined) {
          el.appendChild(makeTextNode(String(v)));
        }
      },
      get innerHTML() {
        if (!el._htmlDirty && innerHtmlValue) return innerHtmlValue;
        return el.childNodes.map(serializeNode).join('');
      },
      set innerHTML(v) {
        innerHtmlValue = String(v || '');
        el._htmlDirty = false;
        el.childNodes = [];
        el.children = [];
        if (innerHtmlValue) parseHtmlIntoChildren(el, innerHtmlValue);
      },
      setAttribute(k, v) {
        const key = String(k);
        const val = String(v);
        attrs.set(key, val);
        if (key === 'id') el.id = val;
        if (key === 'class') el.className = val;
        if (key === 'hidden') el.hidden = val !== 'false';
        if (key === 'disabled') el.disabled = val !== 'false';
        if (key.startsWith('data-')) {
          const camel = key
            .slice(5)
            .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          el.dataset[camel] = val;
        }
      },
      getAttribute(k) {
        return attrs.has(String(k)) ? attrs.get(String(k)) : null;
      },
      removeAttribute(k) {
        const key = String(k);
        attrs.delete(key);
        if (key === 'hidden') el.hidden = false;
        if (key === 'disabled') el.disabled = false;
      },
      matches(sel) {
        return matchesSelector(el, sel);
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (cur.nodeType === 1 && matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      appendChild(child) {
        if (!child) return child;
        child.parentNode = el;
        el.childNodes.push(child);
        if (child.nodeType === 1) el.children.push(child);
        el._htmlDirty = true;
        return child;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (matchesSelector(child, sel)) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] || null;
      },
      addEventListener(type, fn) {
        listeners.push({ type, fn });
      },
      _listeners: listeners,
      async dispatchEvent(ev) {
        const event = {
          target: el,
          currentTarget: el,
          bubbles: true,
          _stopped: false,
          stopPropagation() {
            event._stopped = true;
          },
          preventDefault() {
            event._prevented = true;
          },
          ...ev,
        };
        let cur = el;
        while (cur) {
          event.currentTarget = cur;
          const curListeners = cur._listeners || (cur === el ? listeners : []);
          for (const item of curListeners) {
            if (item.type === event.type) {
              await item.fn(event);
            }
          }
          if (!event.bubbles || event._stopped) break;
          cur = cur.parentNode;
        }
        return event;
      },
      async click() {
        return el.dispatchEvent({ type: 'click', target: el });
      },
      focus() {
        el.focused = true;
      },
    };
    el.classList = new MiniClassList(el);
    el.dataset = new Proxy(
      {},
      {
        set(target, prop, val) {
          target[prop] = String(val);
          const attrName = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          attrs.set(attrName, String(val));
          return true;
        },
      },
    );
    if (idVal) el.id = idVal;
    return el;
  }

  const docEl = makeEl('HTML');
  docEl.lang = 'en';

  for (const [id, tag] of [
    ['btn-sync-coord', 'BUTTON'],
    ['btn-merge-wt-cur', 'BUTTON'],
    ['btn-clean-wt-cur', 'BUTTON'],
    ['btn-archive-cur', 'BUTTON'],
    ['btn-chat-coord', 'BUTTON'],
    ['btn-popout-cur', 'BUTTON'],
    ['btn-copy-codex-resume', 'BUTTON'],
    ['btn-ext-archive-cur', 'BUTTON'],
    ['btn-ext-detail-refresh', 'BUTTON'],
    ['chat-tid', 'SPAN'],
    ['chat-title-text', 'SPAN'],
    ['chat-engine-badge', 'SPAN'],
    ['chat-sandbox-badge', 'SPAN'],
    ['chat-status-dot', 'SPAN'],
    ['composer-meta', 'DIV'],
    ['composer-model-banner', 'DIV'],
    ['live-bar', 'DIV'],
    ['chat-input', 'TEXTAREA'],
    ['btn-send', 'BUTTON'],
    ['pt-modal-backdrop', 'DIV'],
    ['pt-modal', 'DIV'],
    ['pt-modal-title', 'SPAN'],
    ['pt-modal-close', 'BUTTON'],
    ['pt-modal-thread', 'DIV'],
    ['pt-modal-wt-info', 'DIV'],
    ['pt-modal-rebind-box', 'DIV'],
    ['pt-modal-batch-list', 'DIV'],
    ['pt-modal-media-box', 'DIV'],
    ['pt-modal-merge-box', 'DIV'],
    ['pt-modal-merge-route', 'DIV'],
    ['lbl-merge-source', 'SPAN'],
    ['val-merge-source', 'SPAN'],
    ['lbl-merge-target-preview', 'SPAN'],
    ['val-merge-target-preview', 'SPAN'],
    ['lbl-merge-target', 'LABEL'],
    ['pt-modal-merge-target', 'INPUT'],
    ['pt-modal-merge-presets', 'DIV'],
    ['pt-modal-merge-hint', 'DIV'],
    ['lbl-merge-strategy', 'LABEL'],
    ['pt-modal-merge-strategy', 'SELECT'],
    ['lbl-merge-note', 'LABEL'],
    ['pt-modal-merge-note', 'INPUT'],
    ['pt-modal-merge-guard', 'DIV'],
    ['pt-modal-warn', 'DIV'],
    ['pt-modal-remove-row', 'LABEL'],
    ['pt-modal-remove-wt', 'INPUT'],
    ['lbl-modal-remove-wt', 'SPAN'],
    ['pt-modal-branch-row', 'LABEL'],
    ['pt-modal-del-branch', 'INPUT'],
    ['lbl-modal-del-branch', 'SPAN'],
    ['pt-modal-force-row', 'LABEL'],
    ['pt-modal-force-wt', 'INPUT'],
    ['lbl-modal-force-wt', 'SPAN'],
    ['pt-modal-err', 'DIV'],
    ['pt-modal-codex-copy-row', 'DIV'],
    ['pt-modal-cancel', 'BUTTON'],
    ['pt-modal-alt', 'BUTTON'],
    ['pt-modal-confirm', 'BUTTON'],
    ['threads-cards', 'DIV'],
  ]) {
    makeEl(tag, id);
  }

  const strategySelect = elementsById.get('pt-modal-merge-strategy');
  const optAuto = makeEl('OPTION');
  optAuto.value = 'auto';
  optAuto.textContent = 'Auto';
  const optMerge = makeEl('OPTION');
  optMerge.value = 'merge';
  optMerge.textContent = 'Merge';
  const optCherry = makeEl('OPTION');
  optCherry.value = 'cherry-pick';
  optCherry.textContent = 'Cherry-pick';
  strategySelect.appendChild(optAuto);
  strategySelect.appendChild(optMerge);
  strategySelect.appendChild(optCherry);
  strategySelect.options = [optAuto, optMerge, optCherry];
  strategySelect.value = 'auto';

  const composerWrap = makeEl('DIV');
  composerWrap.className = 'composer-wrap';
  const modalBox = elementsById.get('pt-modal-merge-box');
  modalBox.hidden = true;
  elementsById.get('pt-modal-backdrop').hidden = true;
  elementsById.get('btn-merge-wt-cur').hidden = true;

  return {
    getEl: (id) => elementsById.get(id) || null,
    makeEl,
    composerWrap,
    document: {
      documentElement: docEl,
      activeElement: null,
      getElementById: (id) => elementsById.get(id) || null,
      querySelector: (sel) => (sel === '.composer-wrap' ? composerWrap : null),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
  };
}

function createMergeSandbox({
  capabilities = ['thread_worktree_merge_request', 'coordinator_tasks'],
  snap = null,
  locale = 'en',
  postApiHandler = null,
  hostConvId = 'conv-coord-1',
} = {}) {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const dom = createMergeDom();
  const postCalls = [];
  const toastCalls = [];
  const refreshBoardCalls = [];
  const staleMismatchCalls = [];
  const i18nSlice = sliceBetween(appJs, 'const I18N = {', '\n  let curLocale =');
  const iconsSlice = sliceBetween(appJs, 'const ICONS = {', '\n  // ---------- Application State ----------');
  const mergeSlice = sliceBetween(
    appJs,
    '  // ---------- Worktree Merge Request Helpers & Shared #pt-modal Mode ----------',
    '\n  // ---------- Coordinator Tasks UI Helpers & Modals ----------',
  );
  const confirmListenerSlice = sliceBetween(
    appJs,
    "  elModalConfirm.addEventListener('click', async () => {",
    '\n  function handleChatInputKeydown(e) {',
  );
  const mergeCurBtnListenerSlice = sliceBetween(
    appJs,
    "  const btnMergeWtCur = document.getElementById('btn-merge-wt-cur');",
    '\n  if (typeof bindWorktreeMergeModalEvents',
  );

  const defaultSnap = snap || {
    scopeKey: 'ws:demo',
    currentBranch: 'dev',
    coordinator: {
      conversationId: hostConvId,
      defaultBranch: 'main',
    },
    threads: [],
  };

  let postImpl = postApiHandler;

  const ctx = vm.createContext({
    console,
    Date,
    Math,
    Set,
    Map,
    JSON,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    setTimeout,
    clearTimeout,
    document: dom.document,
    window: { sidecar: {} },
  });

  vm.runInContext(
    `
    ${i18nSlice}
    ${iconsSlice}
    let curLocale = ${JSON.stringify(locale)};
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    let workspace = '/repo/demo';
    let scopeEpoch = 1;
    let lastSnap = ${JSON.stringify(defaultSnap)};
    let cachedThreads = Array.isArray(lastSnap?.threads) ? lastSnap.threads : [];
    let cachedArchivedThreads = [];
    let openThreadId = '';
    let openThreadObj = null;
    let openExternalCodexSessionId = '';
    let openExternalCodexSessionObj = null;
    let dossierReturnInternalThreadId = '';
    let lastBoardKey = 'prev-board-key';
    let lastThreadsCardsRenderKey = 'prev-cards-key';
    let activeModalCtx = null;
    let serverCapabilities = new Set(${JSON.stringify(capabilities)});
    let modelMenuOpen = false;
    let slashMenuOpen = false;
    let attachMenuOpen = false;
    let pendingModelByThread = new Map();
    const threadOpenState = new Map();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Map();
    let hostProjectId = '';
    let manualPopoutConvId = '';
    let lastSnapScopeEpoch = 1;
    let lastHasGitRepo = true;
    let deferredDecisionsList = null;
    let lastDecisionsRenderKey = '';
    const elModalCodexCopyRow = null;
    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalRemoveWt = document.getElementById('pt-modal-remove-wt');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalDelBranch = document.getElementById('pt-modal-del-branch');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalForceWt = document.getElementById('pt-modal-force-wt');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalAlt = document.getElementById('pt-modal-alt');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    const elModalRebindInput = null;
    const elModalRebindSelect = null;
    const elComposerWrap = document.querySelector('.composer-wrap');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('btn-send');
    const elLiveBar = document.getElementById('live-bar');

    const isCodexThread = (th) => Boolean(th && (String(th.engine || '').toLowerCase() === 'codex' || String(th.conversationId || '').startsWith('codex:')));
    const canOpenThreadInMain = (th) => Boolean(th?.conversationId && !isCodexThread(th));
    const isThreadCardOpen = () => true;
    const getActiveMainWorkerConvId = () => '';
    const relTime = () => 'now';
    const renderSegmentedMbar = () => '';
    const cleanGoalSnippet = () => '';
    const computeInlineSubtitle = () => '';
    const renderInlineSubtitleHtml = () => '';
    const formatModelDisplay = (m) => String(m || 'Gemini');
    const renderThreadUsageRow = () => '';
    const updateCoordinatorControls = () => {};
    const syncSendButtonState = () => {};
    const closeModelMenu = () => {};
    const closeSlashMenu = () => {};
    const closeThreadContextPopover = () => {};
    const closeAttachMenu = () => {};
    const resetSelectionQuoteState = () => {};
    const resetThreadAttachmentsState = () => {};
    const openThreadDrawer = () => {};
    const popoutThreadToMain = () => {};
    const syncThreadsBulkFoldButton = () => {};
    const closeThreadDrawer = () => {
      openThreadId = '';
      openThreadObj = null;
    };
    const resetSettingsRowDrafts = () => {};
    const flashToast = (msg, tone, duration) => __onToast(msg, tone, duration);
    const clearToast = () => {};
    const refreshBoard = (force) => __onRefreshBoard(force);
    const markStaleBackendMismatch = (reason) => __onStaleMismatch(reason);
    const getHostConvId = () => ${JSON.stringify(hostConvId)};
    const syncHostConversationScope = async () => false;
    const buildScopePayload = (extra = {}, opts = {}) => {
      const stripUnmatched = Boolean(opts?.stripUnmatchedHostConv);
      const coordId = String(lastSnap?.coordinator?.conversationId || '').trim();
      const rawHost = getHostConvId();
      const conversationId = stripUnmatched && coordId && rawHost && rawHost !== coordId ? '' : rawHost;
      return { workspace, scopeKey: lastSnap?.scopeKey || '', conversationId, ...extra };
    };
    const postApi = async (postPath, getFallbackPath, payload, options) => __onPostApi(postPath, getFallbackPath, payload, options);

    ${extractBalancedFn(appJs, 'supportsThreadWorktreeMergeRequest')}
    ${extractBalancedFn(appJs, 'resolveThreadDisplayId')}
    ${mergeSlice}
    ${extractBalancedFn(appJs, 'syncModalConfirmButton')}
    ${extractBalancedFn(appJs, 'resetExtraModalBoxes')}
    ${extractBalancedFn(appJs, 'closePtModal')}
    ${extractBalancedFn(appJs, 'resetScopeOnWorkspaceChange')}
    ${extractBalancedFn(appJs, 'renderO2ThreadCard')}
    ${extractBalancedFn(appJs, 'bindOverviewEvents')}
    ${extractBalancedFn(appJs, 'applyExternalReadOnlyUiState')}
    ${extractBalancedFn(appJs, 'applyInternalDossierReadOnlyUiState')}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${mergeCurBtnListenerSlice}
    ${confirmListenerSlice}

    const applyLocaleSubset = (nextLoc) => {
      curLocale = I18N[nextLoc] ? nextLoc : 'en';
      document.documentElement.lang = curLocale;
      if (activeModalCtx?.mode === 'worktree_merge_request' && !activeModalCtx.busy) {
        syncWorktreeMergeModalLocale();
      }
      if (openThreadObj) renderThreadHeader(openThreadObj);
    };

    bindWorktreeMergeModalEvents();

    this.api = {
      I18N,
      supportsThreadWorktreeMergeRequest,
      getThreadMergeButtonState,
      validateMergeTargetBranchClient,
      buildWorktreeMergePresets,
      openWorktreeMergeRequestModal,
      syncWorktreeMergeModalLocale,
      syncWorktreeMergeModalPreview,
      submitWorktreeMergeRequestModal,
      syncModalConfirmButton,
      resetExtraModalBoxes,
      closePtModal,
      resetScopeOnWorkspaceChange,
      renderO2ThreadCard,
      bindOverviewEvents,
      applyExternalReadOnlyUiState,
      applyInternalDossierReadOnlyUiState,
      renderThreadHeader,
      applyLocaleSubset,
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      setSnap: (nextSnap) => {
        lastSnap = nextSnap;
        cachedThreads = Array.isArray(nextSnap?.threads) ? nextSnap.threads : [];
      },
      setOpenThread: (th) => {
        openThreadObj = th;
        openThreadId = th?.threadId || '';
      },
      setInternalReturnId: (tid) => { dossierReturnInternalThreadId = tid; },
      bumpScopeEpoch: () => { scopeEpoch += 1; closePtModal(true); return scopeEpoch; },
      getState: () => ({
        curLocale,
        scopeEpoch,
        lastBoardKey,
        lastThreadsCardsRenderKey,
        activeModalCtx,
        openThreadObj,
        cachedThreads,
      }),
    };
    `,
    ctx,
  );

  ctx.__onToast = (msg, tone, duration) => toastCalls.push({ msg, tone, duration });
  ctx.__onRefreshBoard = (force) => refreshBoardCalls.push(Boolean(force));
  ctx.__onStaleMismatch = (reason) => staleMismatchCalls.push(reason);
  ctx.__onPostApi = async (postPath, getFallbackPath, payload, options) => {
    postCalls.push({ postPath, getFallbackPath, payload, options });
    if (typeof postImpl === 'function') {
      return await postImpl(postPath, getFallbackPath, payload, options);
    }
    return {
      ok: true,
      action: 'thread_worktree_merge_request',
      displayId: 'thr-410',
      sourceBranch: payload?.sourceBranch || 'thread/thr-410-feat',
      targetBranch: payload?.targetBranch || 'dev',
      dirtyCount: 0,
      aheadCount: 2,
      sentAt: '2026-12-03T06:00:00.000Z',
    };
  };

  return {
    dom,
    api: ctx.api,
    postCalls,
    toastCalls,
    refreshBoardCalls,
    staleMismatchCalls,
    setPostImpl: (fn) => {
      postImpl = fn;
    },
  };
}

test('Static hygiene: trilingual I18N parity, zero U+00B7, strict LF, rev 33, 19 CSS infinite blocks, HTML/CSS & regex contracts', () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const testSrc = readFileSync(TEST_SELF_PATH, 'utf8');

  for (const [label, content] of [
    ['app.js', appJs],
    ['theme.css', themeCss],
    ['index.html', indexHtml],
    ['thread-merge-request-ui.test.mjs', testSrc],
  ]) {
    if (label.endsWith('.mjs')) {
      assert.equal(content.includes('\r'), false, `${label} must use strict LF line endings`);
    }
    assert.equal(content.includes('\u00b7'), false, `${label} must not contain U+00B7 middle dot`);
  }

  // Zero native dialogs
  assert.equal(/\b(?:alert|confirm|prompt)\s*\(/.test(appJs), false, 'app.js must not call native dialogs');
  assert.equal(/window\.open\s*\(/.test(appJs), false, 'app.js must not call window.open');

  // Preserve EXPECTED_SERVER_API_REVISION = 32
  assert.match(appJs, /const EXPECTED_SERVER_API_REVISION = 33;/);

  // Preserve btn-sync-coord 320-char static window & usageHtml/o2-th-actions adjacency
  assert.match(
    appJs,
    /btn-sync-coord[\s\S]{0,320}postApi\(\s*['"]\/api\/thread_sync_coord['"][\s\S]{0,140}stripUnmatchedHostConv:\s*true/,
  );
  assert.match(appJs, /\$\{usageHtml\}\s*\n\s*<div class="o2-th-actions">/);

  // nextCardsKey includes merge button reactive fields
  assert.match(appJs, /mergeReqCap:/);
  assert.match(appJs, /x\.git\?\.exists !== false,/);
  assert.match(appJs, /x\.git\?\.baseRef \|\| x\.baseRef \|\| '',/);
  assert.match(appJs, /x\.runState \|\| '',/);
  assert.match(appJs, /Boolean\(x\.hasPendingBgTask\),/);

  // Strictly 19 infinite CSS blocks preserved
  const cssNoComments = themeCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `Expected strictly 19 infinite blocks in theme.css, got ${infMatches.length}`);

  // Light/dark CSS + narrow responsive styles
  assert.match(themeCss, /button\.row-act\.act-merge\s*\{/);
  assert.match(themeCss, /button\.row-act\.act-merge\.is-dirty\s*\{/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+button\.row-act\.act-merge\s*\{/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+button\.row-act\.act-merge\.is-dirty\s*\{/);
  assert.match(themeCss, /\.pt-modal-merge-box\s*\{/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.pt-merge-route/);
  assert.match(themeCss, /@media \(max-width:\s*400px\)\s*\{[\s\S]*?\.chat-hdr\s*\{/);
  assert.match(themeCss, /@media \(max-width:\s*360px\)\s*\{[\s\S]*?#thread-screen\s+\.chat-hdr\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
  assert.match(themeCss, /@media \(max-width:\s*360px\)\s*\{[\s\S]*?\.o2-th-actions\s*\{/);

  // HTML structure & order
  const syncPos = indexHtml.indexOf('id="btn-sync-coord"');
  const mergeCurPos = indexHtml.indexOf('id="btn-merge-wt-cur"');
  const cleanCurPos = indexHtml.indexOf('id="btn-clean-wt-cur"');
  assert.ok(syncPos > 0 && mergeCurPos > syncPos && cleanCurPos > mergeCurPos, '#btn-merge-wt-cur must sit between #btn-sync-coord and #btn-clean-wt-cur');
  const mediaBoxPos = indexHtml.indexOf('id="pt-modal-media-box"');
  const mergeBoxPos = indexHtml.indexOf('id="pt-modal-merge-box"');
  assert.ok(mediaBoxPos > 0 && mergeBoxPos > mediaBoxPos, '#pt-modal-merge-box must follow #pt-modal-media-box');
  for (const id of [
    'pt-modal-merge-route',
    'pt-modal-merge-target',
    'pt-modal-merge-presets',
    'pt-modal-merge-hint',
    'pt-modal-merge-strategy',
    'pt-modal-merge-note',
    'pt-modal-merge-guard',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing #${id} in index.html`);
  }

  // Trilingual I18N parity
  const sb = createMergeSandbox();
  const { I18N } = sb.api;
  const mergeKeys = Object.keys(I18N.en)
    .filter((k) => k === 'btnMergeWt' || k.startsWith('mergeWt') || k.startsWith('mergePreset'))
    .sort();
  assert.ok(mergeKeys.length >= 25);
  assert.deepEqual(
    Object.keys(I18N['zh-CN']).filter((k) => k === 'btnMergeWt' || k.startsWith('mergeWt') || k.startsWith('mergePreset')).sort(),
    mergeKeys,
  );
  assert.deepEqual(
    Object.keys(I18N['zh-TW']).filter((k) => k === 'btnMergeWt' || k.startsWith('mergeWt') || k.startsWith('mergePreset')).sort(),
    mergeKeys,
  );
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of mergeKeys) {
      assert.equal(typeof I18N[loc][k], typeof I18N.en[k], `Locale ${loc} key ${k} type mismatch`);
      if (typeof I18N[loc][k] === 'function') {
        const rendered = I18N[loc][k]('thr-410', 'dev');
        assert.ok(rendered && typeof rendered === 'string');
        assert.equal(rendered.includes('\u00b7'), false);
        assert.equal(rendered.includes('undefined'), false);
      } else {
        assert.equal(I18N[loc][k].includes('\u00b7'), false);
      }
    }
  }
});

test('getThreadMergeButtonState full matrix + card/header rendering & read-only hiding', () => {
  const sb = createMergeSandbox({ locale: 'zh-CN' });
  const baseSnap = {
    scopeKey: 'ws:demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-coord-1', defaultBranch: 'main' },
  };
  const baseThread = {
    threadId: 'thr-410',
    localId: 'thr-410',
    title: 'Worktree Merge UI',
    worktreePath: '/repo/.worktrees/thr-410',
    branch: 'thread/thr-410-feat',
    archived: false,
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    hasPendingBgTask: false,
    git: { exists: true, aheadCount: 2, dirtyCount: 0, merged: false, baseRef: 'dev' },
  };

  // 1. Missing capability -> hidden
  sb.api.setCapabilities([]);
  assert.equal(sb.api.supportsThreadWorktreeMergeRequest(), false);
  assert.equal(sb.api.getThreadMergeButtonState(baseThread, baseSnap).visible, false);
  assert.equal(sb.api.renderO2ThreadCard(baseThread).includes('data-action="merge-wt"'), false);

  sb.api.setCapabilities(['thread_worktree_merge_request']);
  assert.equal(sb.api.supportsThreadWorktreeMergeRequest(), true);

  // 2. Hidden cases: no worktree, archived, internal dossier, external codex, no coordinator, missing dir, clean merged/cherry-picked
  assert.equal(sb.api.getThreadMergeButtonState({ ...baseThread, worktreePath: '' }, baseSnap).visible, false);
  assert.equal(sb.api.getThreadMergeButtonState({ ...baseThread, archived: true }, baseSnap).visible, false);
  assert.equal(
    sb.api.getThreadMergeButtonState({ ...baseThread, purpose: 'task_dossier_refresh' }, baseSnap).visible,
    false,
  );
  sb.api.setInternalReturnId('thr-410');
  assert.equal(sb.api.getThreadMergeButtonState(baseThread, baseSnap).visible, false);
  sb.api.setInternalReturnId('');
  assert.equal(
    sb.api.getThreadMergeButtonState(
      { sessionId: '019a0000-0000-7000-8000-000000000101', worktreePath: '/wt/ext', git: baseThread.git },
      baseSnap,
    ).visible,
    false,
  );
  assert.equal(
    sb.api.getThreadMergeButtonState(baseThread, { ...baseSnap, coordinator: null }).visible,
    false,
  );
  assert.equal(
    sb.api.getThreadMergeButtonState({ ...baseThread, git: { ...baseThread.git, exists: false } }, baseSnap).visible,
    false,
  );
  assert.equal(
    sb.api.getThreadMergeButtonState(
      { ...baseThread, git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: false } },
      baseSnap,
    ).visible,
    false,
  );
  assert.equal(
    sb.api.getThreadMergeButtonState(
      { ...baseThread, git: { exists: true, aheadCount: 3, dirtyCount: 0, merged: true, mergeMethod: 'cherry-pick' } },
      baseSnap,
    ).visible,
    false,
  );

  // 3. Running states -> visible & disabled with running tooltip
  for (const runningPatch of [
    { runState: 'RUN_STATE_RUNNING' },
    { hasPendingBgTask: true },
    { bucket: 'working' },
  ]) {
    const st = sb.api.getThreadMergeButtonState({ ...baseThread, ...runningPatch }, baseSnap);
    assert.equal(st.visible, true);
    assert.equal(st.disabled, true);
    assert.match(st.title, /运行中/);
  }

  // 4. Dirty state (even when aheadCount=0 or merged=true) -> visible, enabled, isDirty=true
  const dirtySt = sb.api.getThreadMergeButtonState(
    { ...baseThread, git: { exists: true, aheadCount: 0, dirtyCount: 4, merged: true } },
    baseSnap,
  );
  assert.equal(dirtySt.visible, true);
  assert.equal(dirtySt.disabled, false);
  assert.equal(dirtySt.isDirty, true);
  assert.match(dirtySt.title, /4/);

  // 5. Clean unmerged commits (including managed Codex thread) -> visible, enabled, isDirty=false
  const cleanCodex = {
    ...baseThread,
    engine: 'codex',
    conversationId: 'codex:thr-410',
  };
  const cleanSt = sb.api.getThreadMergeButtonState(cleanCodex, baseSnap);
  assert.equal(cleanSt.visible, true);
  assert.equal(cleanSt.disabled, false);
  assert.equal(cleanSt.isDirty, false);

  // 6. Card renders after sync-th with .act-merge / .is-dirty / disabled
  const cardCleanHtml = sb.api.renderO2ThreadCard(baseThread);
  const syncIdx = cardCleanHtml.indexOf('data-action="sync-th"');
  const mergeIdx = cardCleanHtml.indexOf('data-action="merge-wt"');
  assert.ok(syncIdx > 0 && mergeIdx > syncIdx, 'merge-wt button must follow sync-th button');
  assert.match(cardCleanHtml, /class="row-act act-merge" data-action="merge-wt"/);

  const cardDirtyHtml = sb.api.renderO2ThreadCard({
    ...baseThread,
    git: { exists: true, aheadCount: 1, dirtyCount: 3, merged: false },
  });
  assert.match(cardDirtyHtml, /class="row-act act-merge is-dirty" data-action="merge-wt"/);

  // 7. View B header sync + External / Internal read-only symmetric hide
  const hdrBtn = sb.dom.getEl('btn-merge-wt-cur');
  sb.api.renderThreadHeader(baseThread);
  assert.equal(hdrBtn.hidden, false);
  assert.equal(hdrBtn.disabled, false);
  assert.equal(hdrBtn.className, 'row-act act-merge');
  assert.equal(hdrBtn.textContent, '合入');

  sb.api.renderThreadHeader({
    ...baseThread,
    git: { exists: true, aheadCount: 1, dirtyCount: 2, merged: false },
  });
  assert.equal(hdrBtn.className, 'row-act act-merge is-dirty');

  sb.api.applyExternalReadOnlyUiState(true);
  assert.equal(hdrBtn.hidden, true);
  sb.api.renderThreadHeader(baseThread);
  assert.equal(hdrBtn.hidden, false);
  sb.api.applyInternalDossierReadOnlyUiState(true);
  assert.equal(hdrBtn.hidden, true);
});

test('#pt-modal worktree_merge_request full lifecycle: priority, presets, validation, POST-only submit, nothing_to_merge, race, locale & slice safety', async () => {
  const sb = createMergeSandbox({
    locale: 'zh-CN',
    snap: {
      scopeKey: 'ws:demo',
      currentBranch: 'main',
      coordinator: { conversationId: 'conv-coord-1', defaultBranch: 'release' },
      threads: [
        {
          threadId: 'thr-410',
          localId: 'thr-410',
          title: 'Worktree 合入弹窗',
          worktreePath: '/repo/.worktrees/thr-410',
          branch: 'thread/thr-410-feat',
          archived: false,
          runState: 'RUN_STATE_IDLE',
          bucket: 'idle',
          git: {
            exists: true,
            branch: 'thread/thr-410-feat',
            baseRef: 'dev',
            aheadCount: 2,
            dirtyCount: 3,
            merged: false,
          },
        },
      ],
    },
  });
  const th = sb.api.getState().cachedThreads[0];

  // 1. Open via card delegated click (merge-wt)
  const cardsEl = sb.dom.getEl('threads-cards');
  sb.api.bindOverviewEvents(cardsEl);
  cardsEl.innerHTML = sb.api.renderO2ThreadCard(th);
  const cardMergeBtn = cardsEl.querySelector('button[data-action="merge-wt"]');
  assert.ok(cardMergeBtn);
  await cardMergeBtn.click();

  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, false);
  assert.equal(sb.dom.getEl('pt-modal-merge-box').hidden, false);
  // Default branch priority: baseRef ('dev') > currentBranch ('main') > defaultBranch ('release')
  const targetInput = sb.dom.getEl('pt-modal-merge-target');
  assert.equal(targetInput.value, 'dev');
  assert.equal(sb.dom.getEl('val-merge-source').textContent, 'thread/thr-410-feat');
  assert.equal(sb.dom.getEl('val-merge-target-preview').textContent, 'dev');

  // Dirty warning + safety guard + branch diff notice
  assert.equal(sb.dom.getEl('pt-modal-warn').hidden, false);
  assert.match(sb.dom.getEl('pt-modal-warn').textContent, /3 处未提交修改/);
  assert.match(sb.dom.getEl('pt-modal-merge-guard').textContent, /git push/);
  const hintEl = sb.dom.getEl('pt-modal-merge-hint');
  assert.equal(hintEl.hidden, false);
  assert.equal(hintEl.className, 'pt-merge-hint is-notice');
  assert.match(hintEl.textContent, /dev.*main/);

  // Preset pills deduplicated & exclude sourceBranch; clicking pill fills input
  const presetBtns = sb.dom.getEl('pt-modal-merge-presets').querySelectorAll('.pt-merge-preset-pill');
  assert.deepEqual(
    presetBtns.map((b) => b.dataset.branch),
    ['dev', 'main', 'release'],
  );
  await presetBtns[1].dispatchEvent({ type: 'click', target: presetBtns[1] });
  assert.equal(targetInput.value, 'main');
  assert.equal(sb.dom.getEl('val-merge-target-preview').textContent, 'main');

  // 2. Whitelist branch validation blocks all invalid inputs & disables Confirm via syncModalConfirmButton
  const confirmBtn = sb.dom.getEl('pt-modal-confirm');
  for (const invalid of [
    '',
    ' ',
    '-bad',
    'a'.repeat(121),
    'feat..bad',
    'feat//bad',
    'feat/.bad',
    'feat/',
    'feat.',
    'feat.lock',
    'HEAD',
    'refs/heads/main',
    'thread/thr-410-feat',
  ]) {
    targetInput.value = invalid;
    await targetInput.dispatchEvent({ type: 'input', target: targetInput });
    assert.equal(confirmBtn.disabled, true, `Confirm must be disabled for invalid branch "${invalid}"`);
    assert.equal(targetInput.classList.contains('is-invalid'), true);
    assert.equal(hintEl.className, 'pt-merge-hint is-error');
  }

  // Restore valid branch
  targetInput.value = 'dev';
  await targetInput.dispatchEvent({ type: 'input', target: targetInput });
  assert.equal(confirmBtn.disabled, false);
  assert.equal(targetInput.classList.contains('is-invalid'), false);

  // 3. Live applyLocale preserves user edits & updates modal text
  const strategySel = sb.dom.getEl('pt-modal-merge-strategy');
  strategySel.value = 'cherry-pick';
  await strategySel.dispatchEvent({ type: 'change', target: strategySel });
  const noteInput = sb.dom.getEl('pt-modal-merge-note');
  noteInput.value = 'Keep commit order';
  await noteInput.dispatchEvent({ type: 'input', target: noteInput });

  sb.api.applyLocaleSubset('en');
  assert.equal(sb.dom.getEl('pt-modal-title').textContent, 'Request Worktree Merge');
  assert.equal(targetInput.value, 'dev');
  assert.equal(strategySel.value, 'cherry-pick');
  assert.equal(noteInput.value, 'Keep commit order');
  sb.api.applyLocaleSubset('zh-TW');
  assert.equal(sb.dom.getEl('pt-modal-title').textContent, '發起 Worktree 合入請求');
  sb.api.applyLocaleSubset('zh-CN');

  // 4. POST-only submit succeeds & strips unmatched host conv
  sb.postCalls.length = 0;
  sb.toastCalls.length = 0;
  await confirmBtn.click();
  assert.equal(sb.postCalls.length, 1);
  assert.equal(sb.postCalls[0].postPath, '/api/thread_merge_request');
  assert.equal(sb.postCalls[0].getFallbackPath, '');
  assert.deepEqual(JSON.parse(JSON.stringify(sb.postCalls[0].options)), {
    timeoutMs: 0,
    allowGetFallback: false,
    expectServerInfo: true,
  });
  assert.equal(sb.postCalls[0].payload.threadId, 'thr-410');
  assert.equal(sb.postCalls[0].payload.targetBranch, 'dev');
  assert.equal(sb.postCalls[0].payload.mergeStrategy, 'cherry-pick');
  assert.equal(sb.postCalls[0].payload.note, 'Keep commit order');
  assert.equal(sb.postCalls[0].payload.locale, 'zh-CN');
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, true);
  assert.equal(sb.toastCalls.at(-1).tone, 'ok');

  // 4b. Open from View B header button #btn-merge-wt-cur & test action mismatch + deduplicated error + workspace switch close
  sb.api.setOpenThread(th);
  sb.api.renderThreadHeader(th);
  await sb.dom.getEl('btn-merge-wt-cur').click();
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, false);
  assert.equal(sb.dom.getEl('pt-modal-merge-box').hidden, false);

  sb.setPostImpl(async () => ({
    ok: true,
    action: 'unexpected_action',
  }));
  await confirmBtn.click();
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, false);
  assert.equal(sb.dom.getEl('pt-modal-err').hidden, false);
  assert.equal(targetInput.disabled, false);
  assert.equal(strategySel.disabled, false);
  assert.equal(noteInput.disabled, false);

  sb.setPostImpl(async () => ({
    ok: false,
    action: 'thread_worktree_merge_request',
    errorCode: 'deduplicated',
    deduplicated: true,
    inProgress: true,
    error: 'Merge request already queued for thr-410',
  }));
  await confirmBtn.click();
  assert.equal(sb.dom.getEl('pt-modal-err').hidden, false);
  assert.match(sb.dom.getEl('pt-modal-err').textContent, /already queued/);
  assert.equal(targetInput.disabled, false);

  // resetScopeOnWorkspaceChange auto-closes open worktree merge modal
  assert.equal(sb.api.resetScopeOnWorkspaceChange('/repo/other-workspace'), true);
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, true);
  assert.equal(sb.dom.getEl('pt-modal-merge-box').hidden, true);
  sb.api.resetScopeOnWorkspaceChange('/repo/demo');
  sb.api.setSnap({
    scopeKey: 'ws:demo',
    currentBranch: 'main',
    coordinator: { conversationId: 'conv-coord-1', defaultBranch: 'release' },
    threads: [th],
  });

  // 5. Preset fallback excludes sourceBranch when baseRef === sourceBranch
  const thSameBase = {
    ...th,
    git: { exists: true, branch: 'dev', baseRef: 'dev', aheadCount: 1, dirtyCount: 0, merged: false },
  };
  assert.equal(
    sb.api.openWorktreeMergeRequestModal({
      thread: thSameBase,
      snap: { scopeKey: 'ws:demo', currentBranch: 'dev', coordinator: { conversationId: 'conv-coord-1', defaultBranch: 'main' } },
    }),
    true,
  );
  assert.equal(sb.dom.getEl('pt-modal-merge-target').value, 'main');
  sb.api.closePtModal(true);

  // 6. Failure paths: nothing_to_merge (HTTP 200 ok:false & HTTP 409 throw) + mismatch + recovery
  sb.api.setOpenThread(th);
  sb.api.renderThreadHeader(th);
  assert.equal(sb.dom.getEl('btn-merge-wt-cur').hidden, false);

  sb.api.openWorktreeMergeRequestModal({ thread: th });
  sb.setPostImpl(async () => ({
    ok: false,
    action: 'thread_worktree_merge_request',
    errorCode: 'nothing_to_merge',
    error: 'Nothing left to merge',
    git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true },
  }));
  sb.refreshBoardCalls.length = 0;
  await confirmBtn.click();
  assert.equal(sb.dom.getEl('pt-modal-err').hidden, false);
  assert.match(sb.dom.getEl('pt-modal-err').textContent, /Nothing left to merge/);
  assert.equal(targetInput.disabled, false);
  assert.equal(confirmBtn.disabled, false);
  assert.equal(sb.refreshBoardCalls.length, 1);
  assert.equal(sb.dom.getEl('btn-merge-wt-cur').hidden, true);
  sb.api.closePtModal(true);

  // HTTP 409 error thrown by safeReadJson with err.data + err.errorCode === 'nothing_to_merge'
  th.git = { exists: true, branch: 'thread/thr-410-feat', baseRef: 'dev', aheadCount: 2, dirtyCount: 0, merged: false };
  sb.api.renderThreadHeader(th);
  assert.equal(sb.dom.getEl('btn-merge-wt-cur').hidden, false);
  sb.api.openWorktreeMergeRequestModal({ thread: th });
  sb.setPostImpl(async () => {
    const err = new Error('Worktree already merged');
    err.errorCode = 'nothing_to_merge';
    err.data = {
      ok: false,
      action: 'thread_worktree_merge_request',
      errorCode: 'nothing_to_merge',
      git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true },
    };
    throw err;
  });
  sb.refreshBoardCalls.length = 0;
  await confirmBtn.click();
  assert.equal(sb.refreshBoardCalls.length, 1);
  assert.equal(sb.dom.getEl('btn-merge-wt-cur').hidden, true);
  sb.api.closePtModal(true);

  // Reopen with HTTP 404 isBackendMismatch -> calls markStaleBackendMismatch
  th.git = { exists: true, branch: 'thread/thr-410-feat', baseRef: 'dev', aheadCount: 2, dirtyCount: 0, merged: false };
  sb.setPostImpl(async () => {
    const err = new Error('HTTP 404');
    err.isBackendMismatch = true;
    err.code = 'route_not_found';
    throw err;
  });
  sb.api.openWorktreeMergeRequestModal({ thread: th });
  await confirmBtn.click();
  assert.equal(sb.staleMismatchCalls.at(-1), 'route_not_found');
  assert.equal(targetInput.disabled, false);
  assert.equal(confirmBtn.disabled, false);

  // 7. scopeEpoch change mid-request closes modal safely
  let resolveSlow;
  sb.setPostImpl(
    () =>
      new Promise((resolve) => {
        resolveSlow = resolve;
      }),
  );
  const toastCountBeforeSlow = sb.toastCalls.length;
  const slowClickPromise = confirmBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(targetInput.disabled, true);
  sb.api.bumpScopeEpoch();
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, true);
  resolveSlow({ ok: true, action: 'thread_worktree_merge_request', displayId: 'thr-410', targetBranch: 'dev' });
  await slowClickPromise;
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, true);
  assert.equal(sb.toastCalls.length, toastCountBeforeSlow);

  // 8. Slice compatibility: isolated resetExtraModalBoxes without module-level modal refs
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const sliceDom = createMergeDom();
  sliceDom.getEl('pt-modal-merge-box').hidden = false;
  sliceDom.getEl('pt-modal-merge-target').value = 'dev';
  sliceDom.getEl('pt-modal-merge-target').classList.add('is-invalid');
  sliceDom.getEl('pt-modal-merge-note').value = 'note';
  sliceDom.getEl('pt-modal-merge-presets').hidden = false;
  sliceDom.getEl('pt-modal-merge-presets').innerHTML = '<button>dev</button>';
  sliceDom.getEl('pt-modal-merge-hint').hidden = false;
  sliceDom.getEl('pt-modal-merge-hint').textContent = 'err';
  sliceDom.getEl('val-merge-source').textContent = 'feat';
  sliceDom.getEl('val-merge-target-preview').textContent = 'dev';
  sliceDom.getEl('pt-modal-merge-guard').textContent = 'guard';

  const sliceCtx = vm.createContext({
    document: sliceDom.document,
    L: () => ({ fCancel: 'Cancel' }),
  });
  vm.runInContext(
    `${extractBalancedFn(appJs, 'resetExtraModalBoxes')}\nthis.resetExtraModalBoxes = resetExtraModalBoxes;`,
    sliceCtx,
  );
  sliceCtx.resetExtraModalBoxes();
  assert.equal(sliceDom.getEl('pt-modal-merge-box').hidden, true);
  assert.equal(sliceDom.getEl('pt-modal-merge-target').value, '');
  assert.equal(sliceDom.getEl('pt-modal-merge-target').classList.contains('is-invalid'), false);
  assert.equal(sliceDom.getEl('pt-modal-merge-note').value, '');
  assert.equal(sliceDom.getEl('pt-modal-merge-presets').hidden, true);
  assert.equal(sliceDom.getEl('pt-modal-merge-presets').innerHTML, '');
  assert.equal(sliceDom.getEl('pt-modal-merge-hint').hidden, true);
  assert.equal(sliceDom.getEl('pt-modal-merge-hint').textContent, '');
  assert.equal(sliceDom.getEl('val-merge-source').textContent, '');
  assert.equal(sliceDom.getEl('val-merge-target-preview').textContent, '');
  assert.equal(sliceDom.getEl('pt-modal-merge-guard').textContent, '');
});

test('Review thr-411 P2-1/P2-2/P2-3: preset validation skips HEAD/invalid refs, per-segment & case-insensitive refs/ checks, and inspectServerInfo capability flip refreshes board & View B header', () => {
  const sb = createMergeSandbox({ locale: 'en' });

  // P2-2: Per-segment checks (., .lock) & case-insensitive refs/
  for (const bad of [
    'feat.lock/sub',
    'feat./sub',
    'feat/.hidden',
    'a/b.lock/c',
    'REFS/heads/dev',
    'Refs/tags/v1',
    'refs/heads/main',
    'head',
    'HEAD',
  ]) {
    const res = sb.api.validateMergeTargetBranchClient(bad, 'thread/thr-412-p2');
    assert.equal(res.ok, false, `Expected invalid_branch for "${bad}"`);
    assert.equal(res.errorCode, 'invalid_branch');
  }
  assert.equal(sb.api.validateMergeTargetBranchClient('release/v2.4.0-rc.1', 'thread/thr-412-p2').ok, true);

  // P2-1: buildWorktreeMergePresets & openWorktreeMergeRequestModal filter invalid candidates like 'HEAD' / 'REFS/heads/dev' and fall back smoothly
  const presets = sb.api.buildWorktreeMergePresets({
    sourceBranch: 'thread/thr-412-p2',
    baseRef: 'HEAD',
    currentBranch: 'REFS/heads/dev',
    defaultBranch: 'dev',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(presets)), [{ branch: 'dev', roles: ['default'] }]);

  const thHeadBase = {
    threadId: 'thr-412',
    localId: 'thr-412',
    title: 'Head base test',
    worktreePath: '/repo/.worktrees/thr-412',
    branch: 'thread/thr-412-p2',
    archived: false,
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    git: { exists: true, branch: 'thread/thr-412-p2', baseRef: 'HEAD', aheadCount: 1, dirtyCount: 0, merged: false },
  };
  assert.equal(
    sb.api.openWorktreeMergeRequestModal({
      thread: thHeadBase,
      snap: {
        scopeKey: 'ws:demo',
        currentBranch: 'HEAD',
        coordinator: { conversationId: 'conv-coord-1', defaultBranch: 'dev' },
      },
    }),
    true,
  );
  assert.equal(sb.dom.getEl('pt-modal-merge-target').value, 'dev');
  sb.api.closePtModal(true);

  // P2-3: inspectServerInfo capability flip refreshes View A board & View B header
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const inspectFnSrc = extractBalancedFn(appJs, 'inspectServerInfo');
  const mergeCapFnSrc = extractBalancedFn(appJs, 'supportsThreadWorktreeMergeRequest');
  let boardRenderCount = 0;
  let headerRenderCount = 0;
  const headerObjs = [];
  const inspectCtx = vm.createContext({
    Set,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    document: { getElementById: () => null },
  });
  vm.runInContext(
    `
    const EXPECTED_SERVER_API_REVISION = 24;
    const REQUIRED_UPDATE_CAPABILITIES = [];
    let serverCapabilities = new Set();
    let backendVersionMismatch = null;
    let clientBootAnchor = null;
    let lastServerInfoSnapshot = null;
    let pluginUpdateAppliedVersion = '';
    let lastBoardKey = 'k1';
    let lastThreadsCardsRenderKey = 'k2';
    let lastSnap = { scopeKey: 'ws:demo', threads: [] };
    let openThreadObj = { threadId: 'thr-412', worktreePath: '/wt/412' };
    let settingsScreenOpen = false;
    let cachedDecisions = [];
    let memorySnapshot = null;
    let lastMemoryTopicsKey = '';
    const L = () => ({});
    const buildBackendMismatchSignature = (m) => JSON.stringify(m || null);
    const isSameGitShaPrefix = (a, b) => a === b;
    const supportsDecisionCustomReply = () => false;
    const supportsTopicMemory = () => false;
    const supportsLegacyTopicSplit = () => false;
    const supportsWatchdogPatrol = () => false;
    const supportsThreadCancel = () => false;
    const supportsSlashCommands = () => false;
    const supportsCompactStatePayload = () => false;
    const supportsBatchArchiveWorktrees = () => false;
    const supportsCodexEngine = () => false;
    const supportsExternalCodexSessions = () => false;
    const renderBoard = () => { __onBoard(); };
    const renderThreadHeader = (th) => { __onHeader(th); };
    ${mergeCapFnSrc}
    ${inspectFnSrc}
    this.inspectServerInfo = inspectServerInfo;
    this.supportsThreadWorktreeMergeRequest = supportsThreadWorktreeMergeRequest;
    `,
    Object.assign(inspectCtx, {
      __onBoard: () => { boardRenderCount += 1; },
      __onHeader: (th) => { headerRenderCount += 1; headerObjs.push(th); },
    }),
  );

  inspectCtx.inspectServerInfo({
    serverInfo: { apiRevision: 24, capabilities: ['thread_worktree_merge_request'] },
  });
  assert.equal(inspectCtx.supportsThreadWorktreeMergeRequest(), true);
  assert.equal(boardRenderCount, 1);
  assert.equal(headerRenderCount, 1);
  assert.equal(headerObjs.at(-1).threadId, 'thr-412');

  // Unchanged capability on next poll -> no redundant refresh
  inspectCtx.inspectServerInfo({
    serverInfo: { apiRevision: 24, capabilities: ['thread_worktree_merge_request'] },
  });
  assert.equal(boardRenderCount, 1);
  assert.equal(headerRenderCount, 1);

  // Hot-restart downgrade drops capability -> refreshes again
  inspectCtx.inspectServerInfo({
    serverInfo: { apiRevision: 24, capabilities: [] },
  });
  assert.equal(inspectCtx.supportsThreadWorktreeMergeRequest(), false);
  assert.equal(boardRenderCount, 2);
  assert.equal(headerRenderCount, 2);
});
