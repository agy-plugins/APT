import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');

function createSlashMenuMiniDom() {
  const elementsById = new Map();

  class MiniClassList {
    constructor(owner) {
      this.owner = owner;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _syncToOwner() {
      this.owner._className = [...this._set].join(' ');
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
      this._syncToOwner();
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._syncToOwner();
    }
    toggle(name, force) {
      const next = force === undefined ? !this._set.has(name) : Boolean(force);
      if (next) this._set.add(name);
      else this._set.delete(name);
      this._syncToOwner();
      return next;
    }
    contains(name) {
      return this._set.has(name);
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

  function matchesSelector(el, sel) {
    if (!el || !sel) return false;
    const trimmed = sel.trim();
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((p) => matchesSelector(el, p));
    }
    let rest = trimmed;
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
    return true;
  }

  class MiniElement {
    constructor(tagName = 'DIV') {
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this._id = '';
      this._className = '';
      this.classList = new MiniClassList(this);
      this._attrs = new Map();
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            const key = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            return this._attrs.get(key);
          },
          set: (_t, prop, val) => {
            if (typeof prop !== 'string') return true;
            const key = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this._attrs.set(key, String(val));
            return true;
          },
          deleteProperty: (_t, prop) => {
            if (typeof prop !== 'string') return true;
            const key = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this._attrs.delete(key);
            return true;
          },
        },
      );
      this.children = [];
      this.parentNode = null;
      this._textContent = '';
      this._rawHtml = '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.focused = false;
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.clientWidth = 300;
      this.style = {};
      this.title = '';
      this._listeners = [];
      this._innerHTMLWrites = 0;
      this._scrollIntoViewCalls = 0;
      this._scrollOnIntoView = false;
    }

    get id() {
      return this._id;
    }
    set id(v) {
      const next = String(v || '');
      if (this._id && this._id !== next && elementsById.get(this._id) === this) {
        elementsById.delete(this._id);
      }
      this._id = next;
      if (next) {
        this._attrs.set('id', next);
        elementsById.set(next, this);
      } else {
        this._attrs.delete('id');
      }
    }

    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v || '');
      this.classList._syncFromString(this._className);
      this._attrs.set('class', this._className);
    }

    setAttribute(k, v) {
      const key = String(k);
      const val = String(v);
      this._attrs.set(key, val);
      if (key === 'id') this.id = val;
      if (key === 'class') this.className = val;
    }
    getAttribute(k) {
      return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
    }
    removeAttribute(k) {
      this._attrs.delete(String(k));
    }

    setSelectionRange(s, e) {
      this.selectionStart = s;
      this.selectionEnd = e;
    }

    focus() {
      this.focused = true;
    }

    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }

    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.children) {
          if (matchesSelector(ch, sel)) out.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return out;
    }

    scrollIntoView() {
      this._scrollIntoViewCalls += 1;
      const listEl = this.closest('.pt-slash-list');
      if (listEl && listEl._scrollOnIntoView) {
        listEl.scrollTop += 38;
      }
    }

    addEventListener(type, fn, opts = false) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      this._listeners.push({ type, fn, capture });
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
      this._rawHtml = '';
    }

    get innerHTML() {
      if (this.children.length === 0) return this._rawHtml || this._textContent;
      return this.children.map((c) => c.outerHTML).join('');
    }

    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrs = [];
      for (const [k, v] of this._attrs.entries()) {
        if (k === 'class') continue;
        attrs.push(`${k}="${String(v).replace(/"/g, '&quot;')}"`);
      }
      if (this._className) {
        attrs.push(`class="${this._className.replace(/"/g, '&quot;')}"`);
      }
      const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';
      return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
    }

    set innerHTML(html) {
      this._innerHTMLWrites += 1;
      this.children = [];
      this._textContent = '';
      this._rawHtml = String(html || '');
      const stack = [this];
      const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
      const voidTags = new Set(['br', 'hr', 'img', 'input', 'svg', 'line', 'polyline', 'path']);
      let m;
      while ((m = tokenRe.exec(this._rawHtml))) {
        if (m[4] !== undefined) {
          const cur = stack[stack.length - 1];
          if (cur && cur.children.length === 0) cur._textContent += decodeEntities(m[4]);
          continue;
        }
        const closing = m[1] === '/';
        const tag = m[2].toLowerCase();
        const attrRaw = m[3] || '';
        if (closing) {
          if (stack.length > 1) stack.pop();
          continue;
        }
        const el = new MiniElement(tag);
        const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(attrRaw))) {
          el.setAttribute(am[1], am[2] !== undefined ? decodeEntities(am[2]) : '');
        }
        stack[stack.length - 1].appendChild(el);
        if (!voidTags.has(tag) && !attrRaw.trim().endsWith('/')) {
          stack.push(el);
        }
      }
    }
  }

  const docListeners = [];
  const docEl = {
    addEventListener(type, fn, opts = false) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      docListeners.push({ type, fn, capture });
    },
    getElementById(id) {
      if (!elementsById.has(id)) {
        const tag = id === 'chat-input' ? 'TEXTAREA' : id.startsWith('btn-') ? 'BUTTON' : 'DIV';
        const created = new MiniElement(tag);
        created.id = id;
      }
      return elementsById.get(id);
    },
    createElement(tag) {
      return new MiniElement(tag);
    },
  };

  function dispatchDomEvent(target, type, props = {}, { bubbles = true } = {}) {
    const chain = [];
    let cur = target;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    let stopped = false;
    let defaultPrevented = false;
    const evt = {
      type,
      target,
      currentTarget: target,
      isComposing: false,
      keyCode: 0,
      shiftKey: false,
      ...props,
      get defaultPrevented() {
        return defaultPrevented;
      },
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    const runPass = (list, capturePhase) => {
      for (const l of list) {
        if (l.type === type && l.capture === capturePhase) l.fn(evt);
      }
    };
    // Capture phase: document -> ancestors -> target
    runPass(docListeners, true);
    for (let i = chain.length - 1; i >= 0 && !stopped; i--) {
      evt.currentTarget = chain[i];
      runPass(chain[i]._listeners, true);
    }
    // Bubble phase: target -> ancestors -> document
    if (bubbles) {
      for (let i = 0; i < chain.length && !stopped; i++) {
        evt.currentTarget = chain[i];
        runPass(chain[i]._listeners, false);
      }
      if (!stopped) {
        evt.currentTarget = docEl;
        runPass(docListeners, false);
      }
    } else if (!stopped) {
      evt.currentTarget = target;
      runPass(target._listeners, false);
    }
    return evt;
  }

  return { document: docEl, dispatchDomEvent, getEl: (id) => docEl.getElementById(id) };
}

function loadSlashUiVm() {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const dom = createSlashMenuMiniDom();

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
  const constStart = appJs.indexOf('const BOARD_POLL_MS');
  const constEnd = appJs.indexOf('const params =', constStart);
  const slashFnsStart = appJs.indexOf('// ---------- Inline Preview Slash Command & Skill Autocomplete ----------');
  const slashFnsEnd = appJs.indexOf('function isMemoryInputFocused(', slashFnsStart);
  const compMetaBindStart = appJs.indexOf("const elComposerMeta = document.getElementById('composer-meta');");
  const compMetaBindEnd = appJs.indexOf('if (elComposerSkillBar) {', compMetaBindStart);
  const docMoveBindStart = appJs.indexOf("  document.addEventListener(\n    'mousemove',") !== -1
    ? appJs.indexOf("  document.addEventListener(\n    'mousemove',")
    : appJs.indexOf("  document.addEventListener(\r\n    'mousemove',");
  const docClickEnd = appJs.indexOf('  if (elToast) {', docMoveBindStart);
  const chatHandlersStart = appJs.indexOf('  function handleChatInputKeydown(e) {');
  const chatHandlersEnd = appJs.indexOf('  // Dispatch drawer controls', chatHandlersStart);

  for (const idx of [
    i18nStart,
    i18nEnd,
    constStart,
    constEnd,
    slashFnsStart,
    slashFnsEnd,
    compMetaBindStart,
    compMetaBindEnd,
    docMoveBindStart,
    docClickEnd,
    chatHandlersStart,
    chatHandlersEnd,
  ]) {
    assert.notEqual(idx, -1, 'Required slice marker must exist in sidecars/threads/app.js');
  }

  const extractFn = (fnName) => {
    let start = appJs.indexOf(`async function ${fnName}(`);
    if (start === -1) start = appJs.indexOf(`function ${fnName}(`);
    assert.notEqual(start, -1, `${fnName} must exist`);
    const bodyStart = appJs.indexOf('{', appJs.indexOf(')', start));
    let d = 0;
    for (let i = bodyStart; i < appJs.length; i++) {
      if (appJs[i] === '{') d++;
      else if (appJs[i] === '}') {
        d--;
        if (d === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Unclosed ${fnName}`);
  };

  for (const id of [
    'chat-tid',
    'chat-title-text',
    'chat-engine-badge',
    'chat-sandbox-badge',
    'btn-copy-codex-resume',
    'btn-popout-cur',
    'chat-status-dot',
    'btn-archive-cur',
    'btn-clean-wt-cur',
    'composer-meta',
    'composer-model-banner',
    'composer-skill-bar',
    'composer-host-cmd-banner',
    'pt-slash-menu',
    'chat-input',
    'chat-stream',
    'btn-send',
    'live-bar',
  ]) {
    dom.getEl(id);
  }
  dom.getEl('pt-slash-menu').hidden = true;
  dom.getEl('composer-skill-bar').hidden = true;
  dom.getEl('composer-host-cmd-banner').hidden = true;

  const ctx = {
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    document: dom.document,
    fetchJsonWithTimeout: async () => ({
      data: {
        ok: true,
        locale: 'zh-CN',
        skills: [
          { command: '/coord', name: 'coord', description: 'Coordinate engineering work', kind: 'skill', source: 'workspace', pluginName: 'project-threads' },
          { command: '/code-review', name: 'code-review', description: 'Review diff thoroughly', kind: 'skill', source: 'plugin', pluginName: 'reviewer' },
          { command: '/commit-msg', name: 'commit-msg', description: 'Draft concise commit message', kind: 'skill', source: 'plugin', pluginName: 'git-tools' },
          { command: '/check-perf', name: 'check-perf', description: 'Inspect hot render loops', kind: 'skill', source: 'workspace', pluginName: 'perf-suite' },
        ],
        hostCommands: [
          { command: '/compact', name: 'compact', description: 'Compact context', descriptions: { 'zh-CN': '压缩上下文', en: 'Compact context' }, kind: 'host_command', source: 'host', pluginName: '' },
        ],
      },
    }),
  };

  vm.runInNewContext(
    `
    ${appJs.slice(constStart, constEnd)}
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const ICONS = { plus: '+', close: 'x', folder: 'f', chevronDown: 'v', copy: 'c', arrowUp: '^' };
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    let scopeEpoch = 1;
    let workspace = '/demo/repo';
    let activeScopeKey = '/demo/repo';
    let modelMenuOpen = false;
    let isImeComposing = false;
    let openThreadId = 'pt-ui-thr-001';
    let openThreadObj = {
      threadId: 'pt-ui-thr-001',
      localId: 'thr-001',
      conversationId: 'conv-ui-1',
      runState: 'RUN_STATE_RUNNING',
      toolStepCount: 1,
      archived: false,
      title: 'Demo',
      modelDisplayName: 'Gemini Pro',
    };
    let serverCapabilities = new Set(['thread_cancel', 'slash_commands']);
    const pendingModelByThread = new Map();
    const cancelingThreadIds = new Set();
    let sendFollowUpInFlight = false;
    let slashCatalogState = {
      key: JSON.stringify(['/demo/repo', 'pt-ui-thr-001', '', 'zh-CN']),
      loading: false,
      loadedAt: Date.now(),
      skills: [
        { command: '/coord', name: 'coord', description: 'Coordinate engineering work', kind: 'skill', source: 'workspace', pluginName: 'project-threads' },
        { command: '/code-review', name: 'code-review', description: 'Review diff thoroughly', kind: 'skill', source: 'plugin', pluginName: 'reviewer' },
        { command: '/commit-msg', name: 'commit-msg', description: 'Draft concise commit message', kind: 'skill', source: 'plugin', pluginName: 'git-tools' },
        { command: '/check-perf', name: 'check-perf', description: 'Inspect hot render loops', kind: 'skill', source: 'workspace', pluginName: 'perf-suite' },
      ],
      hostCommands: [
        { command: '/compact', name: 'compact', description: 'Compact context', descriptions: { 'zh-CN': '压缩上下文', en: 'Compact context' }, kind: 'host_command', source: 'host', pluginName: '' },
      ],
      error: '',
    };
    let slashCatalogPromise = null;
    let slashMenuOpen = false;
    let slashMenuQuery = '';
    let slashMenuReplaceRange = null;
    let slashMenuActiveIndex = 0;
    let slashMenuFilteredItems = [];
    let activeSlashSkill = null;
    let pendingHostCmdPrompt = null;
    const elChatInput = document.getElementById('chat-input');
    const elChatStream = document.getElementById('chat-stream');
    const elSendBtn = document.getElementById('btn-send');
    const elLiveBar = document.getElementById('live-bar');
    const elSlashMenu = document.getElementById('pt-slash-menu');
    const elComposerSkillBar = document.getElementById('composer-skill-bar');
    const elComposerHostCmdBanner = document.getElementById('composer-host-cmd-banner');
    let lastThreadStamp = '';
    const supportsSlashCommands = () => serverCapabilities.has('slash_commands');
    const isCodexThread = () => false;
    const closeModelMenu = () => {};
    const updateCoordinatorControls = () => {};
    const formatModelDisplay = (m) => m || 'Gemini Pro';
    const sanitizeModelDisplayText = (s) => String(s || '');
    const autoResizeInput = () => {};
    const syncSendButtonState = () => {};
    const applyLocale = (loc) => { if (loc) curLocale = loc; };
    const inspectServerInfo = () => {};
    const buildScopePayload = (extra = {}) => ({ workspace: '/demo/repo', ...extra });
    const copyText = async () => {};
    const popoutToMainCanvas = () => {};
    const flashToast = () => {};
    const clearToast = () => {};
    const postApi = async () => ({ ok: true, action: 'send', serverInfo: { apiRevision: 20 } });
    const refreshOpenThread = async () => {};
    const handleComposerPrimaryAction = () => {};
    const elNewBtn = { addEventListener: () => {} };
    const elBtnModeWorktree = null;
    const elBtnModeReadOnly = null;
    const elBtnModeReview = null;
    const elBtnEngineAgy = null;
    const elBtnEngineCodex = null;

    ${extractFn('renderThreadHeader')}
    ${extractFn('sendChatFollowUp')}
    ${appJs.slice(slashFnsStart, slashFnsEnd)}
    ${appJs.slice(compMetaBindStart, compMetaBindEnd)}
    ${appJs.slice(docMoveBindStart, docClickEnd)}
    ${appJs.slice(chatHandlersStart, chatHandlersEnd)}

    this.api = {
      renderThreadHeader,
      syncSlashMenuFromInput,
      renderSlashMenu,
      moveSlashMenuSelection,
      closeSlashMenu,
      sendChatFollowUp,
      setOpenThread: (th) => { openThreadObj = th; openThreadId = th?.threadId || ''; },
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      resetPointerPos: () => { slashMenuPointerPos = null; },
      setCatalogSkills: (skills, hostCommands = slashCatalogState.hostCommands) => {
        slashCatalogState = {
          ...slashCatalogState,
          loadedAt: Date.now(),
          loading: false,
          skills,
          hostCommands,
        };
      },
      getState: () => ({
        slashMenuOpen,
        slashMenuQuery,
        slashMenuActiveIndex,
        slashMenuKbNav,
        slashMenuPointerPos,
        activeSlashSkill,
        pendingHostCmdPrompt,
        filteredCount: slashMenuFilteredItems.length,
      }),
    };
    `,
    ctx,
  );

  ctx.api.renderThreadHeader(
    {
      threadId: 'pt-ui-thr-001',
      localId: 'thr-001',
      conversationId: 'conv-ui-1',
      runState: 'RUN_STATE_RUNNING',
      toolStepCount: 1,
      archived: false,
    },
  );

  return { dom, api: ctx.api };
}

test('Static CSS & hygiene checks: entrance animation gated by .is-entering, zero-reflow .pt-slash-opt, kb-nav hover suppression, light/narrow support, zero U+00B7, strict LF', () => {
  const css = readFileSync(CSS_PATH, 'utf8');
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const html = readFileSync(HTML_PATH, 'utf8');
  const selfSrc = readFileSync(fileURLToPath(import.meta.url));

  assert.equal(selfSrc.includes(Buffer.from('\r')), false, 'slash-skill-menu-ui.test.mjs must use strict LF');
  assert.equal(appJs.includes('\u00b7'), false);
  assert.equal(css.includes('\u00b7'), false);
  assert.equal(html.includes('\u00b7'), false);
  assert.match(css, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);\s*\}/);
  assert.match(appJs, /\[elToast,\s*elSettingsToast\]/);

  // .pt-slash-menu-card itself must NOT unconditionally play entrance animation on every rebuild
  const cardMatch = css.match(/\.pt-slash-menu-card\s*\{[^}]*\}/);
  assert.ok(cardMatch);
  assert.equal(/animation\s*:/.test(cardMatch[0]), false, '.pt-slash-menu-card must not animate unconditionally');
  assert.match(css, /\.pt-slash-menu\.is-entering\s+\.pt-slash-menu-card\s*\{[^}]*animation:\s*ptSlashMenuIn\b/);

  // .pt-slash-opt: zero layout shift, no click scale jitter, no slow fade lag, kb-nav hover suppression
  assert.match(css, /button\.pt-slash-opt\s*\{[^}]*flex:\s*0\s+0\s+auto;[^}]*border:\s*1px\s+solid\s+transparent;[^}]*transition:\s*none;/);
  assert.match(css, /button\.pt-slash-opt:active:not\(:disabled\)\s*\{\s*transform:\s*none;\s*\}/);
  assert.match(css, /\.pt-slash-menu\.is-kb-nav\s+button\.pt-slash-opt:hover:not\(\.active\):not\(:disabled\)/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.pt-slash-menu\.is-kb-nav\s+button\.pt-slash-opt:hover:not\(\.active\):not\(:disabled\)/);
  assert.match(css, /\.pt-slash-list\s*\{[^}]*overscroll-behavior:\s*contain;[^}]*scroll-padding-block:\s*4px;/);
  assert.match(css, /@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?\.pt-slash-plugin\s*\{\s*max-width:\s*84px;/);
});

test('Slash menu in-place selection updates reuse identical DOM option nodes without innerHTML rebuild or entrance re-trigger', () => {
  const { dom, api } = loadSlashUiVm();
  const chatInput = dom.getEl('chat-input');
  const slashMenu = dom.getEl('pt-slash-menu');

  chatInput.value = '/';
  chatInput.setSelectionRange(1, 1);
  dom.dispatchDomEvent(chatInput, 'input');

  assert.equal(api.getState().slashMenuOpen, true);
  assert.equal(slashMenu.hidden, false);
  assert.equal(slashMenu.classList.contains('is-entering'), true, 'Initial closed -> open sets .is-entering');
  assert.equal(chatInput.getAttribute('aria-controls'), 'pt-slash-menu');
  assert.equal(chatInput.getAttribute('aria-expanded'), 'true');

  const cardRef = slashMenu.querySelector('.pt-slash-menu-card');
  const listRef = slashMenu.querySelector('.pt-slash-list');
  const optRefs = slashMenu.querySelectorAll('.pt-slash-opt');
  assert.equal(optRefs.length, 5);
  assert.equal(optRefs[0].classList.contains('active'), true);
  assert.equal(optRefs[0].getAttribute('aria-selected'), 'true');
  assert.equal(chatInput.getAttribute('aria-activedescendant'), optRefs[0].id);

  // Entrance finishes -> .is-entering removed
  dom.dispatchDomEvent(cardRef, 'animationend', { animationName: 'ptSlashMenuIn' });
  assert.equal(slashMenu.classList.contains('is-entering'), false);

  const menuWritesAfterOpen = slashMenu._innerHTMLWrites;
  const listWritesAfterOpen = listRef._innerHTMLWrites;

  // ArrowDown / ArrowUp / wrap-around must update active option IN PLACE (zero innerHTML writes, same node refs)
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowDown' });
  assert.equal(api.getState().slashMenuActiveIndex, 1);
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowDown' });
  assert.equal(api.getState().slashMenuActiveIndex, 2);
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowUp' });
  assert.equal(api.getState().slashMenuActiveIndex, 1);

  assert.equal(slashMenu._innerHTMLWrites, menuWritesAfterOpen, 'Must NOT rewrite #pt-slash-menu innerHTML on selection change');
  assert.equal(listRef._innerHTMLWrites, listWritesAfterOpen, 'Must NOT rewrite .pt-slash-list innerHTML on selection change');
  assert.equal(slashMenu.classList.contains('is-entering'), false, 'Selection switch must NOT re-add .is-entering');
  assert.equal(slashMenu.querySelector('.pt-slash-menu-card'), cardRef);
  assert.equal(slashMenu.querySelector('.pt-slash-list'), listRef);

  const currentOpts = slashMenu.querySelectorAll('.pt-slash-opt');
  for (let i = 0; i < optRefs.length; i++) {
    assert.strictEqual(currentOpts[i], optRefs[i], `Option DOM node #${i} must be preserved in place`);
    assert.equal(currentOpts[i].classList.contains('active'), i === 1);
    assert.equal(currentOpts[i].getAttribute('aria-selected'), i === 1 ? 'true' : 'false');
  }
  assert.equal(chatInput.getAttribute('aria-activedescendant'), optRefs[1].id);

  // Wrap around from index 1 -> 0 -> last -> 0 resets scrollTop cleanly when landing on index 0
  listRef.scrollTop = 90;
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowUp' });
  assert.equal(api.getState().slashMenuActiveIndex, 0);
  assert.equal(listRef.scrollTop, 0, 'Returning to index 0 must scroll top group header into view');
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowUp' });
  assert.equal(api.getState().slashMenuActiveIndex, 4);
  assert.equal(slashMenu._innerHTMLWrites, menuWritesAfterOpen);
  assert.equal(listRef._innerHTMLWrites, listWritesAfterOpen);

  // Mouse hover over option 3 updates in place WITHOUT jumping scrollIntoView
  const opt3 = optRefs[3];
  const scrollCallsBeforeHover = opt3._scrollIntoViewCalls;
  dom.dispatchDomEvent(dom.getEl('chat-input'), 'mousemove', { clientX: 90, clientY: 340 });
  dom.dispatchDomEvent(opt3, 'mousemove', { clientX: 110, clientY: 220 });
  assert.equal(api.getState().slashMenuActiveIndex, 3);
  assert.equal(opt3._scrollIntoViewCalls, scrollCallsBeforeHover, 'Mouse hover must NOT trigger scrollIntoView jump');
  assert.equal(slashMenu._innerHTMLWrites, menuWritesAfterOpen);
  assert.equal(listRef._innerHTMLWrites, listWritesAfterOpen);
  assert.strictEqual(slashMenu.querySelectorAll('.pt-slash-opt')[3], opt3);
});

test('Keyboard navigation and initial open suppress synthetic mouseenter/mousemove focus stealing until real pointer displacement occurs', () => {
  const { dom, api } = loadSlashUiVm();
  const chatInput = dom.getEl('chat-input');
  const slashMenu = dom.getEl('pt-slash-menu');

  // Cursor was parked at (140, 210) BEFORE opening / menu
  dom.dispatchDomEvent(chatInput, 'mousemove', { clientX: 140, clientY: 210 });
  chatInput.value = '/';
  chatInput.setSelectionRange(1, 1);
  dom.dispatchDomEvent(chatInput, 'input');

  const listRef = slashMenu.querySelector('.pt-slash-list');
  const opts = slashMenu.querySelectorAll('.pt-slash-opt');

  // 1a. Initial open (!wasOpen) MUST enable is-kb-nav so stationary cursor over option 2 cannot steal index 0
  assert.equal(api.getState().slashMenuActiveIndex, 0);
  assert.equal(api.getState().slashMenuKbNav, true);
  assert.equal(slashMenu.classList.contains('is-kb-nav'), true);
  dom.dispatchDomEvent(opts[2], 'mouseenter', {}, { bubbles: false });
  dom.dispatchDomEvent(opts[2], 'mouseover', { clientX: 140, clientY: 210 });
  dom.dispatchDomEvent(opts[2], 'mousemove', { clientX: 140, clientY: 210 });
  assert.equal(api.getState().slashMenuActiveIndex, 0, 'Initial open stationary synthetic hover must not steal index 0');
  assert.equal(slashMenu.classList.contains('is-kb-nav'), true);

  // 1b. Startup null-pointer initial open also suppresses first synthetic hover within 120ms guard window
  api.closeSlashMenu();
  api.resetPointerPos();
  chatInput.value = '/';
  chatInput.setSelectionRange(1, 1);
  dom.dispatchDomEvent(chatInput, 'input');
  const optsNull = slashMenu.querySelectorAll('.pt-slash-opt');
  dom.dispatchDomEvent(optsNull[2], 'mouseenter', {}, { bubbles: false });
  dom.dispatchDomEvent(optsNull[2], 'mousemove', { clientX: 130, clientY: 195 });
  assert.equal(api.getState().slashMenuActiveIndex, 0, 'Null-pointer initial open synthetic mousemove must only seed pointerPos');
  assert.equal(slashMenu.classList.contains('is-kb-nav'), true);

  // 1c. Real pointer displacement after initial open immediately unlocks hover tracking
  dom.dispatchDomEvent(optsNull[0], 'mousemove', { clientX: 100, clientY: 100 });
  assert.equal(api.getState().slashMenuActiveIndex, 0);
  assert.equal(api.getState().slashMenuKbNav, false);
  assert.equal(slashMenu.classList.contains('is-kb-nav'), false);
  dom.dispatchDomEvent(optsNull[2], 'mousemove', { clientX: 100, clientY: 180 });
  assert.equal(api.getState().slashMenuActiveIndex, 2);
  assert.equal(api.getState().slashMenuKbNav, false);

  // 2. Keyboard ArrowDown moves from index 2 to 3 (simulate scrollIntoView scrolling listRef under stationary cursor)
  const listRef2 = slashMenu.querySelector('.pt-slash-list');
  listRef2._scrollOnIntoView = true;
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowDown' });
  assert.equal(api.getState().slashMenuActiveIndex, 3);
  assert.equal(api.getState().slashMenuKbNav, true);
  assert.equal(slashMenu.classList.contains('is-kb-nav'), true);

  // 3. Synthetic mouseenter / mouseover / zero-delta mousemove on option 2 must NOT steal focus
  dom.dispatchDomEvent(optsNull[2], 'mouseenter', {}, { bubbles: false });
  dom.dispatchDomEvent(optsNull[2], 'mouseover', { clientX: 100, clientY: 180 });
  dom.dispatchDomEvent(optsNull[2], 'mousemove', { clientX: 100, clientY: 180 });
  dom.dispatchDomEvent(optsNull[2], 'mousemove', {});
  assert.equal(api.getState().slashMenuActiveIndex, 3, 'Synthetic stationary hover must not steal keyboard selection');
  assert.equal(slashMenu.classList.contains('is-kb-nav'), true);

  // 4. Even when pointer position starts null before keyboard scroll, immediate scroll-induced mousemove only seeds pointer pos
  api.resetPointerPos();
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowDown' });
  assert.equal(api.getState().slashMenuActiveIndex, 4);
  dom.dispatchDomEvent(optsNull[0], 'mousemove', { clientX: 105, clientY: 115 });
  assert.equal(api.getState().slashMenuActiveIndex, 4, 'First scroll-induced mousemove when pointerPos was null must not steal focus');
  assert.equal(slashMenu.classList.contains('is-kb-nav'), true);

  // 5. Real pointer movement (coordinate displacement) restores hover tracking cleanly
  dom.dispatchDomEvent(optsNull[1], 'mousemove', { clientX: 125, clientY: 145 });
  assert.equal(api.getState().slashMenuKbNav, false);
  assert.equal(slashMenu.classList.contains('is-kb-nav'), false);
  assert.equal(api.getState().slashMenuActiveIndex, 1);

  api.closeSlashMenu();
});

test('Query filtering updates .pt-slash-list in place (card preserved, no entrance replay), polling does not interfere, and mousedown preventDefault prevents focus loss', () => {
  const { dom, api } = loadSlashUiVm();
  const chatInput = dom.getEl('chat-input');
  const slashMenu = dom.getEl('pt-slash-menu');
  const compMeta = dom.getEl('composer-meta');

  chatInput.value = '/c';
  chatInput.setSelectionRange(2, 2);
  dom.dispatchDomEvent(chatInput, 'input');

  const cardRef = slashMenu.querySelector('.pt-slash-menu-card');
  const listRef = slashMenu.querySelector('.pt-slash-list');
  dom.dispatchDomEvent(cardRef, 'animationend', { animationName: 'ptSlashMenuIn' });
  assert.equal(slashMenu.classList.contains('is-entering'), false);

  const initialCount = api.getState().filteredCount;
  assert.equal(initialCount, 5);
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowDown' });
  assert.equal(api.getState().slashMenuActiveIndex, 1);

  const menuWritesBeforeFilter = slashMenu._innerHTMLWrites;
  const listWritesBeforeFilter = listRef._innerHTMLWrites;

  // Narrow query to '/com' -> list updates inside existing .pt-slash-list; card stays mounted, no .is-entering
  chatInput.value = '/com';
  chatInput.setSelectionRange(4, 4);
  dom.dispatchDomEvent(chatInput, 'input');

  assert.equal(api.getState().filteredCount, 2);
  assert.equal(api.getState().slashMenuActiveIndex, 0, 'Active index converges safely when query changes');
  assert.equal(slashMenu._innerHTMLWrites, menuWritesBeforeFilter, 'Card wrapper must NOT be rebuilt when filtering');
  assert.equal(listRef._innerHTMLWrites, listWritesBeforeFilter + 1, 'Only .pt-slash-list updates on filtered list change');
  assert.strictEqual(slashMenu.querySelector('.pt-slash-menu-card'), cardRef);
  assert.strictEqual(slashMenu.querySelector('.pt-slash-list'), listRef);
  assert.equal(slashMenu.classList.contains('is-entering'), false, 'Filtering while open must NOT replay entrance animation');

  // Move to index 1 and simulate identical filter / catalog refresh + 1.2s polling renderThreadHeader
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowDown' });
  assert.equal(api.getState().slashMenuActiveIndex, 1);
  const opt1Ref = slashMenu.querySelectorAll('.pt-slash-opt')[1];
  const listWritesSteady = listRef._innerHTMLWrites;

  // Same matching items with repeated syncSlashMenuFromInput & catalog refresh -> zero DOM rebuild
  dom.dispatchDomEvent(chatInput, 'click');
  api.setCatalogSkills([
    { command: '/coord', name: 'coord', description: 'Coordinate engineering work', kind: 'skill', source: 'workspace', pluginName: 'project-threads' },
    { command: '/code-review', name: 'code-review', description: 'Review diff thoroughly', kind: 'skill', source: 'plugin', pluginName: 'reviewer' },
    { command: '/commit-msg', name: 'commit-msg', description: 'Draft concise commit message', kind: 'skill', source: 'plugin', pluginName: 'git-tools' },
    { command: '/check-perf', name: 'check-perf', description: 'Inspect hot render loops', kind: 'skill', source: 'workspace', pluginName: 'perf-suite' },
  ]);
  api.renderSlashMenu();
  api.renderThreadHeader({
    threadId: 'pt-ui-thr-001',
    localId: 'thr-001',
    conversationId: 'conv-ui-1',
    runState: 'RUN_STATE_RUNNING',
    toolStepCount: 9,
    archived: false,
  });

  assert.equal(api.getState().slashMenuOpen, true);
  assert.equal(api.getState().slashMenuActiveIndex, 1);
  assert.equal(slashMenu._innerHTMLWrites, menuWritesBeforeFilter);
  assert.equal(listRef._innerHTMLWrites, listWritesSteady, 'Identical refresh & 1.2s polling must NOT rebuild list DOM');
  assert.strictEqual(slashMenu.querySelectorAll('.pt-slash-opt')[1], opt1Ref);

  // Switch back to '/co' (4 items) to select skill #1 (commit-msg) cleanly via mousedown + click
  chatInput.value = '/co';
  chatInput.setSelectionRange(3, 3);
  dom.dispatchDomEvent(chatInput, 'input');
  dom.dispatchDomEvent(chatInput, 'keydown', { key: 'ArrowDown' });
  const optSkill1Ref = slashMenu.querySelectorAll('.pt-slash-opt')[1];

  // mousedown on option child calls preventDefault (prevents textarea blur flash); scrollbar gutter keeps default
  const cmdSpan = optSkill1Ref.querySelector('.pt-slash-cmd');
  const mdOptEvt = dom.dispatchDomEvent(cmdSpan, 'mousedown', { button: 0 });
  assert.equal(mdOptEvt.defaultPrevented, true, 'mousedown on slash option must preventDefault to keep input focused');

  const slashBtn = compMeta.querySelector('#btn-comp-slash');
  const mdBtnEvt = dom.dispatchDomEvent(slashBtn, 'mousedown', { button: 0 });
  assert.equal(mdBtnEvt.defaultPrevented, true, 'mousedown on / toggle button must preventDefault to avoid input blur');

  listRef.clientWidth = 220;
  const mdScrollbarEvt = dom.dispatchDomEvent(listRef, 'mousedown', { button: 0, offsetX: 224 });
  assert.equal(mdScrollbarEvt.defaultPrevented, false, 'mousedown on vertical scrollbar gutter must allow dragging');

  // Clicking option selects it, closes menu, clears aria-activedescendant, sets aria-expanded="false", and reopening plays entrance once
  dom.dispatchDomEvent(optSkill1Ref, 'click');
  assert.equal(api.getState().slashMenuOpen, false);
  assert.equal(slashMenu.hidden, true);
  assert.equal(slashMenu.classList.contains('is-entering'), false);
  assert.equal(chatInput.getAttribute('aria-activedescendant'), null);
  assert.equal(chatInput.getAttribute('aria-expanded'), 'false');
  assert.equal(chatInput.getAttribute('aria-controls'), 'pt-slash-menu');
  assert.equal(api.getState().activeSlashSkill?.name, 'commit-msg');

  chatInput.value = '/';
  chatInput.setSelectionRange(1, 1);
  dom.dispatchDomEvent(chatInput, 'input');
  assert.equal(slashMenu.hidden, false);
  assert.equal(slashMenu.classList.contains('is-entering'), true, 'Re-opening from closed state restores .is-entering once');
  assert.equal(chatInput.getAttribute('aria-expanded'), 'true');
  api.closeSlashMenu();
});

test('prefers-reduced-motion .is-entering 180ms timeout fallback, renderSlashMenu early-exit cleanup, and sendChatFollowUp header button sync', async () => {
  const { dom, api } = loadSlashUiVm();
  const chatInput = dom.getEl('chat-input');
  const slashMenu = dom.getEl('pt-slash-menu');
  const compMeta = dom.getEl('composer-meta');

  // 1. Reduced-motion fallback: without animationend, ~180ms timer clears .is-entering automatically
  chatInput.value = '/';
  chatInput.setSelectionRange(1, 1);
  dom.dispatchDomEvent(chatInput, 'input');
  assert.equal(slashMenu.classList.contains('is-entering'), true);
  assert.equal(compMeta.querySelector('#btn-comp-slash').classList.contains('open'), true);
  assert.equal(compMeta.querySelector('#btn-comp-slash').getAttribute('aria-expanded'), 'true');

  await new Promise((r) => setTimeout(r, 230));
  assert.equal(slashMenu.classList.contains('is-entering'), false, '180ms fallback must clear .is-entering without animationend');
  assert.equal(slashMenu.hidden, false);

  // 2. renderSlashMenu early-exit (e.g. thread becomes archived) clears kb-nav, entering, and ARIA state
  api.setOpenThread({
    threadId: 'pt-ui-thr-001',
    localId: 'thr-001',
    conversationId: 'conv-ui-1',
    runState: 'RUN_STATE_IDLE',
    archived: true,
  });
  api.renderSlashMenu();
  assert.equal(slashMenu.hidden, true);
  assert.equal(api.getState().slashMenuKbNav, false);
  assert.equal(slashMenu.classList.contains('is-kb-nav'), false);
  assert.equal(slashMenu.classList.contains('is-entering'), false);
  assert.equal(chatInput.getAttribute('aria-controls'), 'pt-slash-menu');
  assert.equal(chatInput.getAttribute('aria-expanded'), 'false');
  assert.equal(chatInput.getAttribute('aria-activedescendant'), null);

  // 3. sendChatFollowUp early-return (e.g. host command banner interception) closes slash menu AND restores #btn-comp-slash
  api.closeSlashMenu({ restoreHeader: false });
  api.setOpenThread({
    threadId: 'pt-ui-thr-001',
    localId: 'thr-001',
    conversationId: 'conv-ui-1',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  api.renderThreadHeader({
    threadId: 'pt-ui-thr-001',
    localId: 'thr-001',
    conversationId: 'conv-ui-1',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  chatInput.value = '/compact';
  chatInput.setSelectionRange(8, 8);
  dom.dispatchDomEvent(chatInput, 'input');
  assert.equal(api.getState().slashMenuOpen, true);
  assert.equal(compMeta.querySelector('#btn-comp-slash').classList.contains('open'), true);
  assert.equal(compMeta.querySelector('#btn-comp-slash').getAttribute('aria-expanded'), 'true');

  await api.sendChatFollowUp();
  assert.equal(api.getState().slashMenuOpen, false);
  assert.equal(api.getState().pendingHostCmdPrompt?.name, 'compact');
  assert.equal(compMeta.querySelector('#btn-comp-slash').classList.contains('open'), false, 'sendChatFollowUp early return must clear .open on #btn-comp-slash');
  assert.equal(compMeta.querySelector('#btn-comp-slash').getAttribute('aria-expanded'), 'false');
  assert.equal(chatInput.getAttribute('aria-expanded'), 'false');
});
