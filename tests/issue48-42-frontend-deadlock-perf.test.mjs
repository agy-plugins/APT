import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = fileURLToPath(new URL('.', import.meta.url));
const WORKTREE_ROOT = join(__dirname, '..');
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function createMiniDom({ initialLocale = 'en', initialHtml = '' } = {}) {
  const elementsById = new Map();
  let parseFragment;

  class MockClassList {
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
      if (force === true) {
        this._set.add(name);
        this._syncToOwner();
        return true;
      }
      if (force === false) {
        this._set.delete(name);
        this._syncToOwner();
        return false;
      }
      if (this._set.has(name)) {
        this._set.delete(name);
        this._syncToOwner();
        return false;
      }
      this._set.add(name);
      this._syncToOwner();
      return true;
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

  function matchesSimpleSelector(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((part) => matchesSimpleSelector(el, part));
    }
    if (trimmed.includes('>')) {
      const parts = trimmed.split('>').map((x) => x.trim()).filter(Boolean);
      let cur = el;
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (!cur || !matchesSimpleSelector(cur, parts[i])) return false;
        cur = cur.parentNode;
      }
      return true;
    }
    let rest = trimmed;
    const attrMatches = [];
    rest = rest.replace(/\[([^\]=]+)(?:="([^"]*)")?\]/g, (_, attrName, attrVal) => {
      attrMatches.push([attrName.trim(), attrVal]);
      return '';
    });
    const idMatches = [];
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, idVal) => {
      idMatches.push(idVal);
      return '';
    });
    const clsMatches = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      clsMatches.push(cls);
      return '';
    });
    const tag = rest.trim().toUpperCase();
    if (tag && el.tagName !== tag) return false;
    for (const idVal of idMatches) {
      if (el.id !== idVal) return false;
    }
    for (const cls of clsMatches) {
      if (!el.classList.contains(cls)) return false;
    }
    for (const [k, v] of attrMatches) {
      const has = el.hasAttribute(k);
      if (!has) return false;
      if (v !== undefined && el.getAttribute(k) !== v) return false;
    }
    return true;
  }

  class MockFragment {
    constructor() {
      this.nodeType = 11;
      this.children = [];
    }
    appendChild(node) {
      if (!node) return node;
      if (node.nodeType === 11) {
        for (const ch of [...node.children]) this.appendChild(ch);
        node.children = [];
        return node;
      }
      if (node.parentNode && typeof node.parentNode._removeChild === 'function') {
        node.parentNode._removeChild(node);
      }
      node.parentNode = this;
      this.children.push(node);
      return node;
    }
  }

  class MockElement {
    constructor(tagName = 'DIV', ownerDoc = null) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.nodeName = this.tagName;
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this._ownerDoc = ownerDoc;
      this._id = '';
      this._className = '';
      this.classList = new MockClassList(this);
      this._attrs = new Map();
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            return this._attrs.get(attrKey);
          },
          set: (_t, prop, val) => {
            if (typeof prop !== 'string') return true;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this._attrs.set(attrKey, String(val));
            return true;
          },
          deleteProperty: (_t, prop) => {
            if (typeof prop !== 'string') return true;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this._attrs.delete(attrKey);
            return true;
          },
        },
      );
      this.children = [];
      this.parentNode = null;
      this._textContent = '';
      this._value = '';
      this._selectedIndex = 0;
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.open = false;
      this.style = {};
      this.title = '';
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.offsetWidth = 100;
      this._listeners = [];
      this._lastRawHtml = '';
    }

    get attributes() {
      const list = [];
      for (const [name, value] of this._attrs.entries()) {
        list.push({ name, value });
      }
      return list;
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
        if (!elementsById.has(next)) elementsById.set(next, this);
      } else {
        this._attrs.delete('id');
      }
    }

    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    get nextElementSibling() {
      if (!this.parentNode || !Array.isArray(this.parentNode.children)) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v || '');
      this.classList._syncFromString(this._className);
      if (this._className) this._attrs.set('class', this._className);
      else this._attrs.delete('class');
    }
    get value() {
      if (this.tagName === 'SELECT' && !this._value && this.options.length > 0) {
        return this.options[this._selectedIndex]?.value ?? this.options[0].value ?? '';
      }
      return this._value;
    }
    set value(v) {
      this._value = String(v ?? '');
      if (this.tagName === 'SELECT') {
        const idx = this.options.findIndex((o) => o.value === this._value);
        if (idx >= 0) this._selectedIndex = idx;
      }
    }
    get selectedIndex() {
      return this._selectedIndex;
    }
    set selectedIndex(idx) {
      this._selectedIndex = Number(idx) || 0;
      if (this.options[this._selectedIndex]) {
        this._value = this.options[this._selectedIndex].value;
      }
    }
    get options() {
      return this.querySelectorAll('option');
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      const parts = [];
      if (this._textContent) parts.push(this._textContent);
      for (const ch of this.children) {
        const sub = ch.textContent;
        if (sub) parts.push(sub);
      }
      return parts.join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
      this._lastRawHtml = '';
    }
    get innerHTML() {
      if (this.children.length === 0) {
        return this._lastRawHtml || this._textContent;
      }
      return this.children.map((c) => c.outerHTML).join('');
    }
    set innerHTML(html) {
      const raw = String(html ?? '');
      this._lastRawHtml = raw;
      this._textContent = '';
      this.children = [];
      const nodes = parseFragment(raw, this._ownerDoc);
      for (const n of nodes) this.appendChild(n);
    }
    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrParts = [];
      if (this._id) attrParts.push(`id="${this._id}"`);
      if (this._className) attrParts.push(`class="${this._className}"`);
      if (this.open) attrParts.push('open');
      if (this.hidden) attrParts.push('hidden');
      for (const [k, v] of this._attrs.entries()) {
        if (k === 'id' || k === 'class' || k === 'open' || k === 'hidden') continue;
        attrParts.push(`${k}="${v}"`);
      }
      const openTag = attrParts.length ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
      const inner = this.children.length > 0 ? this.children.map((c) => c.outerHTML).join('') : this._textContent;
      return `${openTag}${inner}</${tag}>`;
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v ?? '');
      this._attrs.set(key, val);
      if (key === 'id') this.id = val;
      else if (key === 'class') this.className = val;
      else if (key === 'hidden') this.hidden = true;
      else if (key === 'open') this.open = true;
      else if (key === 'value') this._value = val;
      else if (key === 'title') this.title = val;
      else if (key === 'disabled') this.disabled = true;
    }
    removeAttribute(k) {
      const key = String(k);
      this._attrs.delete(key);
      if (key === 'class') {
        this._className = '';
        this.classList._syncFromString('');
      } else if (key === 'hidden') this.hidden = false;
      else if (key === 'open') this.open = false;
      else if (key === 'disabled') this.disabled = false;
    }
    getAttribute(k) {
      return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
    }
    hasAttribute(k) {
      return this._attrs.has(String(k));
    }
    _removeChild(node) {
      const idx = this.children.indexOf(node);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }
    removeChild(node) {
      return this._removeChild(node);
    }
    appendChild(node) {
      if (!node) return node;
      if (node.nodeType === 11) {
        for (const ch of [...node.children]) this.appendChild(ch);
        node.children = [];
        return node;
      }
      if (node.parentNode && typeof node.parentNode._removeChild === 'function') {
        node.parentNode._removeChild(node);
      }
      node.parentNode = this;
      this.children.push(node);
      return node;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode && typeof newNode.parentNode._removeChild === 'function') {
        newNode.parentNode._removeChild(newNode);
      }
      const nextIdx = this.children.indexOf(refNode);
      newNode.parentNode = this;
      this.children.splice(nextIdx >= 0 ? nextIdx : this.children.length, 0, newNode);
      return newNode;
    }
    replaceChild(newNode, oldNode) {
      const idx = this.children.indexOf(oldNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode && typeof newNode.parentNode._removeChild === 'function') {
        newNode.parentNode._removeChild(newNode);
      }
      oldNode.parentNode = null;
      newNode.parentNode = this;
      this.children[idx] = newNode;
      return oldNode;
    }
    replaceChildren(...nodes) {
      for (const ch of this.children) ch.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentNode && typeof this.parentNode._removeChild === 'function') {
        this.parentNode._removeChild(this);
      }
    }
    insertAdjacentHTML(pos, html) {
      if (pos === 'beforeend') {
        const nodes = parseFragment(String(html || ''), this._ownerDoc);
        for (const n of nodes) this.appendChild(n);
      }
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (matchesSimpleSelector(ch, selector)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    addEventListener(type, fn, capture = false) {
      const cap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
      this._listeners.push({ type, fn, capture: cap });
    }
    dispatchEvent(evOrType) {
      const ev = typeof evOrType === 'string' ? { type: evOrType } : { ...evOrType };
      const type = ev.type;
      ev.target = ev.target || this;
      let stopped = false;
      ev.stopPropagation = () => {
        stopped = true;
      };
      ev.preventDefault = () => {};
      const chain = [];
      let cur = this;
      while (cur && cur.nodeType === 1) {
        chain.unshift(cur);
        cur = cur.parentNode;
      }
      for (const node of chain) {
        if (stopped) break;
        ev.currentTarget = node;
        for (const item of node._listeners) {
          if (item.type === type && item.capture) item.fn(ev);
          if (stopped) break;
        }
      }
      const bubbles = type === 'toggle' ? false : ev.bubbles !== false;
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        if (stopped) break;
        if (!bubbles && i < chain.length - 1) break;
        const node = chain[i];
        ev.currentTarget = node;
        for (const item of node._listeners) {
          if (item.type === type && !item.capture) item.fn(ev);
          if (stopped) break;
        }
      }
    }
    click() {
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
    }
    setSelectionRange() {}
    scrollIntoView() {}
  }

  const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);

  parseFragment = function parseFragmentImpl(html, ownerDoc) {
    const root = new MockFragment();
    const stack = [root];
    const tokenRe = /<(\/?)([A-Za-z0-9-]+)((?:\s+[^>]*?)?)\s*(\/?)>/g;
    let lastIdx = 0;
    let m;
    while ((m = tokenRe.exec(html))) {
      const textBefore = html.slice(lastIdx, m.index);
      if (textBefore) {
        const parent = stack[stack.length - 1];
        if (parent && parent.nodeType === 1 && parent.children.length === 0) {
          parent._textContent += decodeEntities(textBefore);
        }
      }
      lastIdx = m.index + m[0].length;
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || '';
      const selfClose = m[4] === '/' || VOID_TAGS.has(tag);
      if (isClose) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName === tag.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = new MockElement(tag, ownerDoc);
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs))) {
        const ak = am[1];
        const av = am[2] !== undefined ? decodeEntities(am[2]) : '';
        el.setAttribute(ak, av);
      }
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
    const tailText = html.slice(lastIdx);
    if (tailText) {
      const parent = stack[stack.length - 1];
      if (parent && parent.nodeType === 1 && parent.children.length === 0) {
        parent._textContent += decodeEntities(tailText);
      }
    }
    return root.children;
  };

  const bodyEl = new MockElement('BODY', null);
  const docEl = new MockElement('HTML', null);
  docEl.lang = initialLocale;

  const doc = {
    hidden: false,
    visibilityState: 'visible',
    activeElement: null,
    documentElement: docEl,
    body: bodyEl,
    _docListeners: [],
    createElement: (tag) => new MockElement(tag, doc),
    createElementNS: (_ns, tag) => new MockElement(tag, doc),
    createDocumentFragment: () => new MockFragment(),
    getElementById: (id) => {
      if (!id) return null;
      const walked = bodyEl.querySelector(`#${id}`);
      if (walked) return walked;
      if (!elementsById.has(id)) {
        const tag = id.startsWith('btn-')
          ? 'button'
          : id.startsWith('f-model') || id.startsWith('f-tier')
            ? 'select'
            : id.includes('input') || id === 'f-prompt'
              ? 'textarea'
              : 'div';
        const el = new MockElement(tag, doc);
        el.id = id;
        elementsById.set(id, el);
      }
      return elementsById.get(id);
    },
    querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
    querySelector: (sel) => bodyEl.querySelector(sel),
    addEventListener: (type, fn, cap = false) => {
      doc._docListeners.push({ type, fn, capture: Boolean(cap) });
    },
    dispatchEvent: (evOrType) => {
      const ev = typeof evOrType === 'string' ? { type: evOrType } : { ...evOrType };
      for (const item of doc._docListeners) {
        if (item.type === ev.type) item.fn(ev);
      }
    },
  };
  bodyEl._ownerDoc = doc;
  docEl._ownerDoc = doc;

  if (initialHtml) {
    const bodyMatch = initialHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
      bodyEl.innerHTML = bodyMatch[1];
      const registerIds = (node) => {
        for (const ch of node.children || []) {
          if (ch.id) elementsById.set(ch.id, ch);
          registerIds(ch);
        }
      };
      registerIds(bodyEl);
    }
  }

  return { doc, docEl };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function flushPromises(rounds = 24) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function bootAppSandbox({ onFetch, initialFakeNow = Date.UTC(2026, 11, 2, 12, 0, 0), workspaceUris = ['/repo-48-42'] } = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createMiniDom({ initialLocale: 'en', initialHtml: htmlSrc });

  let fakeNow = initialFakeNow;
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNow]));
    }
    static now() {
      return fakeNow;
    }
  };

  let nextIntervalId = 1;
  const activeIntervals = new Map();
  const winListeners = new Map();
  let conversationListener = null;

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_TEST_48_42 = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    constants: {\n` +
      `      BOARD_POLL_MS,\n` +
      `      BOARD_POLL_IDLE_MS: typeof BOARD_POLL_IDLE_MS !== 'undefined' ? BOARD_POLL_IDLE_MS : undefined,\n` +
      `      BOARD_POLL_BLURRED_MS: typeof BOARD_POLL_BLURRED_MS !== 'undefined' ? BOARD_POLL_BLURRED_MS : undefined,\n` +
      `      BOARD_POLL_BLURRED_IDLE_MS: typeof BOARD_POLL_BLURRED_IDLE_MS !== 'undefined' ? BOARD_POLL_BLURRED_IDLE_MS : undefined,\n` +
      `      BOARD_POLL_HIDDEN_MS: typeof BOARD_POLL_HIDDEN_MS !== 'undefined' ? BOARD_POLL_HIDDEN_MS : undefined,\n` +
      `      CHAT_POLL_MS,\n` +
      `      CHAT_POLL_IDLE_MS: typeof CHAT_POLL_IDLE_MS !== 'undefined' ? CHAT_POLL_IDLE_MS : undefined,\n` +
      `      CHAT_POLL_BLURRED_MS: typeof CHAT_POLL_BLURRED_MS !== 'undefined' ? CHAT_POLL_BLURRED_MS : undefined,\n` +
      `      CHAT_POLL_BLURRED_IDLE_MS: typeof CHAT_POLL_BLURRED_IDLE_MS !== 'undefined' ? CHAT_POLL_BLURRED_IDLE_MS : undefined,\n` +
      `      CHAT_POLL_HIDDEN_MS: typeof CHAT_POLL_HIDDEN_MS !== 'undefined' ? CHAT_POLL_HIDDEN_MS : undefined,\n` +
      `    },\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    refreshOpenThread,\n` +
      `    openThreadDrawer,\n` +
      `    closeThreadDrawer,\n` +
      `    switchBoardTab,\n` +
      `    loadCoordTaskDetail,\n` +
      `    loadAllTasksForArchivedScope,\n` +
      `    renderArchivedTasksSection,\n` +
      `    hasActiveRunningThreads: typeof hasActiveRunningThreads === 'function' ? hasActiveRunningThreads : null,\n` +
      `    isWindowUnfocused: typeof isWindowUnfocused === 'function' ? isWindowUnfocused : null,\n` +
      `    getEffectiveBoardPollMs: typeof getEffectiveBoardPollMs === 'function' ? getEffectiveBoardPollMs : null,\n` +
      `    getEffectiveChatPollMs: typeof getEffectiveChatPollMs === 'function' ? getEffectiveChatPollMs : null,\n` +
      `    syncPanelMotionState: typeof syncPanelMotionState === 'function' ? syncPanelMotionState : null,\n` +
      `    syncLiveDurationTimer: typeof syncLiveDurationTimer === 'function' ? syncLiveDurationTimer : null,\n` +
      `    shouldRunLiveDurationTimer: typeof shouldRunLiveDurationTimer === 'function' ? shouldRunLiveDurationTimer : null,\n` +
      `    bumpScopeEpoch: () => { scopeEpoch += 1; return scopeEpoch; },\n` +
      `    bumpTaskMutationToken: () => { taskMutationToken += 1; return taskMutationToken; },\n` +
      `    setCurrentTab: (tab) => { currentTab = tab; },\n` +
      `    setLastBoardKey: (k) => { lastBoardKey = k; },\n` +
      `    setThreadsCardsDirty: (v) => { threadsCardsDirty = v; },\n` +
      `    addExpandedArchivedTask: (k) => { expandedArchivedTaskThreadIds.add(k); },\n` +
      `    setArchivedTasksSectionExpanded: (v) => { archivedTasksSectionExpanded = Boolean(v); },\n` +
      `    getTaskDetailEntry: (k) => cachedTaskDetailByKey.get(k) || null,\n` +
      `    getState: () => ({\n` +
      `      scopeEpoch,\n` +
      `      taskMutationToken,\n` +
      `      currentTab,\n` +
      `      lastBoardKey,\n` +
      `      threadsCardsDirty,\n` +
      `      archivedTasksListLoading,\n` +
      `      archivedTasksListLoaded,\n` +
      `      archivedTasksListError,\n` +
      `      archivedTasksInFlightPromise,\n` +
      `      archivedTasksSectionExpanded,\n` +
      `      cachedAllTasks,\n` +
      `      openThreadId,\n` +
      `      isWindowBlurred: typeof isWindowBlurred !== 'undefined' ? isWindowBlurred : undefined,\n` +
      `      lastBoardRefreshAt,\n` +
      `      lastThreadRefreshAt: typeof lastThreadRefreshAt !== 'undefined' ? lastThreadRefreshAt : undefined,\n` +
      `      liveDurationTimer,\n` +
      `    }),\n` +
      `  };\n})();\n`,
  );

  const storageMap = new Map();
  const localStorageObj = {
    getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
    setItem: (k, v) => storageMap.set(String(k), String(v)),
    removeItem: (k) => storageMap.delete(String(k)),
  };

  const fetchImpl = async (rawUrl, init = {}) => {
    const url = String(rawUrl || '');
    const method = String(init?.method || 'GET').toUpperCase();
    const res = await onFetch({ url, method, init });
    if (res instanceof Error) throw res;
    const payload = res?.json ?? res ?? { ok: true };
    const status = res?.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  };

  const windowObj = {
    location: { search: '' },
    innerWidth: 420,
    innerHeight: 720,
    localStorage: localStorageObj,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent(evOrType) {
      const ev = typeof evOrType === 'string' ? { type: evOrType } : { ...evOrType };
      for (const fn of [...(winListeners.get(ev.type) || [])]) {
        fn(ev);
      }
    },
    getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', display: 'block' }),
    sidecar: {
      getWorkspaceUris: async () => workspaceUris,
      getConversationId: async () => 'conv-coord-1',
      onWorkspaceChange: () => {},
      onConversationChange: (fn) => {
        conversationListener = fn;
      },
    },
    marked: { parse: (md) => `<p>${md}</p>`, use: () => {} },
    DOMPurify: { sanitize: (h) => h },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  };

  const sandbox = {
    window: windowObj,
    document: doc,
    location: windowObj.location,
    localStorage: localStorageObj,
    navigator: { clipboard: { writeText: async () => {} }, language: 'en-US' },
    getComputedStyle: windowObj.getComputedStyle,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CSS: { escape: (s) => String(s) },
    fetch: fetchImpl,
    Date: FakeDate,
    AbortController,
    URL,
    URLSearchParams,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Error,
    Promise,
    RegExp,
    Uint32Array,
    encodeURIComponent,
    decodeURIComponent,
    setInterval: (fn, ms) => {
      const id = nextIntervalId++;
      activeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => {
      activeIntervals.delete(id);
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    console,
    globalThis: null,
  };
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;

  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const api = sandbox.__PT_TEST_48_42;
  await api.startPromise;

  return {
    api,
    doc,
    docEl,
    windowObj,
    advanceClock: (ms) => {
      fakeNow += ms;
    },
    getNow: () => fakeNow,
    countIntervalsAtMs: (ms) => {
      let n = 0;
      for (const item of activeIntervals.values()) {
        if (item.ms === ms) n += 1;
      }
      return n;
    },
    getIntervalCallbacksAtMs: (ms) => {
      const fns = [];
      for (const item of activeIntervals.values()) {
        if (item.ms === ms) fns.push(item.fn);
      }
      return fns;
    },
    triggerConversationChange: (cid) => {
      if (conversationListener) conversationListener(cid);
    },
    cleanup: () => {
      activeIntervals.clear();
    },
  };
}

function makeBaseStateSnap({
  tasksDigest = 'dig-1',
  archivedDigest = 'arch-dig-1',
  archivedTasksCount = 1,
  archivedCount = 1,
  threads = null,
} = {}) {
  return {
    ok: true,
    locale: 'en',
    scopeKey: 'ws:/repo-48-42',
    projectId: 'proj-48-42',
    workspacePath: '/repo-48-42',
    workspaceName: 'repo-48-42',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator] Repo', runState: 'RUN_STATE_IDLE' },
    tasks: [
      {
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: 'Task One',
        status: 'active',
        updatedAt: '2026-12-02T10:00:00.000Z',
        counts: { active: 1, archived: 1, total: 2 },
      },
    ],
    tasksDigest,
    archivedTasksCount,
    threads: threads || [
      {
        threadId: 'th-act-1',
        localId: 'thr-001',
        title: 'Active Idle Worker',
        bucket: 'idle',
        status: 'IDLE',
        runState: 'RUN_STATE_IDLE',
        taskId: 'tsk-001',
        taskLocalId: 'tsk-001',
        archived: false,
        updatedAt: '2026-12-02T10:00:00.000Z',
      },
    ],
    archivedCount,
    archivedDigest,
    decisions: [],
    serverInfo: {
      startedVersion: '2.3.0-rc.1',
      diskVersion: '2.3.0-rc.1',
      apiRevision: 24,
      capabilities: [
        'compact_state_payload',
        'coordinator_tasks',
        'coordinator_task_archive_threads',
        'batch_archive_worktrees',
      ],
    },
  };
}

test('Group 1 (#48): loadCoordTaskDetail resolves/rejects across scopeEpoch bump without zombie loading lock, rolls back existing cache, and marks dirty flags on non-threads catch', async () => {
  const archivedRow = {
    threadId: 'th-arch-1',
    localId: 'thr-010',
    title: 'Recovered Archived Thread',
    archived: true,
    bucket: 'archived',
    taskId: 'tsk-001',
    updatedAt: '2026-12-02T09:00:00.000Z',
  };
  let curSnap = makeBaseStateSnap();
  let pendingResolvers = [];
  let detailMode = 'deferred';
  let detailCalls = 0;

  const env = await bootAppSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state')) {
        return { json: curSnap };
      }
      if (url.startsWith('/api/tasks') && url.includes('taskId=tsk-001')) {
        detailCalls += 1;
        if (detailMode === 'deferred') {
          return new Promise((resolve) => {
            pendingResolvers.push(resolve);
          });
        }
        if (detailMode === 'reject') {
          return new Error('network boom on detail');
        }
        return {
          json: {
            ok: true,
            scopeKey: curSnap.scopeKey,
            task: {
              ...curSnap.tasks[0],
              threads: [archivedRow],
            },
            serverInfo: curSnap.serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo: curSnap.serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    const cardsEl = doc.getElementById('threads-cards');

    // 1a. Fresh load (no existing cache, not expanded): scopeEpoch bumps mid-flight on RESOLVE -> cleans zombie entry
    const p1 = api.loadCoordTaskDetail('tsk-001', { force: false });
    await flushMicrotasks(2);
    assert.equal(detailCalls, 1);
    assert.equal(api.getTaskDetailEntry('tsk-001')?.loading, true);

    api.bumpScopeEpoch();
    const res1Resolver = pendingResolvers.shift();
    res1Resolver({
      json: {
        ok: true,
        scopeKey: curSnap.scopeKey,
        task: { ...curSnap.tasks[0], threads: [archivedRow] },
        serverInfo: curSnap.serverInfo,
      },
    });
    const r1 = await p1;
    assert.equal(r1, null);
    assert.equal(
      api.getTaskDetailEntry('tsk-001'),
      null,
      'Stale resolve with no prior task cache must delete zombie loading:true entry',
    );

    // Subsequent expand + load succeeds immediately instead of deadlocking on resolved null promise
    detailMode = 'deferred';
    const p2 = api.loadCoordTaskDetail('tsk-001', { force: false });
    await flushMicrotasks(2);
    assert.equal(detailCalls, 2);

    // 1b. Fresh load: scopeEpoch bumps mid-flight on REJECT -> cleans zombie entry & triggers retry if expanded
    api.addExpandedArchivedTask('tsk-001');
    api.bumpScopeEpoch();
    const res2Resolver = pendingResolvers.shift();
    detailMode = 'ok';
    res2Resolver(new Error('stale mid-flight reject'));
    const r2 = await p2;
    assert.equal(r2, null);
    // Allow microtask non-recursive retry to settle
    await flushMicrotasks(6);
    assert.equal(detailCalls, 3, 'Expanded task must non-recursively re-fetch under new epoch after stale cleanup');
    assert.equal(api.getTaskDetailEntry('tsk-001')?.loaded, true);
    assert.equal(api.getTaskDetailEntry('tsk-001')?.loading, false);
    assert.ok(cardsEl.querySelector('.pt-ctask-arch-list').innerHTML.includes('Recovered Archived Thread'));

    // 1c. Existing cached task during background refresh: scopeEpoch bump rolls back existing with loading:false, promise:null
    curSnap = makeBaseStateSnap({ archivedDigest: 'arch-dig-2' });
    await api.refreshBoard(true);
    await flushMicrotasks(4);
    detailMode = 'deferred';
    const p3 = api.loadCoordTaskDetail('tsk-001', { force: true });
    await flushMicrotasks(2);
    const epochCallsBefore = detailCalls;
    // Collapse before stale resolve so rollback stays observable without auto-retry
    doc.getElementById('threads-cards').querySelector('button[data-action="coord-task-arch-toggle"]').click();
    api.bumpScopeEpoch();
    const res3Resolver = pendingResolvers.shift();
    res3Resolver(new Error('stale reject during refresh'));
    await p3;
    const rolledBack = api.getTaskDetailEntry('tsk-001');
    assert.ok(rolledBack && rolledBack.task, 'Existing cached task must be rolled back on same-token epoch change');
    assert.equal(rolledBack.loading, false);
    assert.equal(rolledBack.promise, null);
    assert.equal(detailCalls, epochCallsBefore);

    // 1d. Catch branch when currentTab !== 'threads' must clear lastBoardKey and set threadsCardsDirty = true
    api.setCurrentTab('archived');
    api.setLastBoardKey('stale-board-key');
    api.setThreadsCardsDirty(false);
    detailMode = 'reject';
    await api.loadCoordTaskDetail('tsk-001', { force: true });
    assert.equal(api.getState().lastBoardKey, '', 'catch branch must clear lastBoardKey');
    assert.equal(api.getState().threadsCardsDirty, true, 'catch branch on non-threads tab must set threadsCardsDirty = true');
  } finally {
    env.cleanup();
  }
});

test('Group 2 (#48): loadAllTasksForArchivedScope unconditionally releases lock when archivedTasksInFlightPromise === p across scopeEpoch bump (resolve & reject)', async () => {
  let curSnap = makeBaseStateSnap({ archivedTasksCount: 1 });
  const archivedTask = {
    taskKey: 'tsk-arch-1',
    localId: 'tsk-002',
    title: 'Archived Task Recovered',
    status: 'archived',
    archivedAt: '2026-12-01T12:00:00.000Z',
    counts: { active: 0, archived: 1, total: 1 },
  };
  let listMode = 'deferred';
  let listResolvers = [];
  let listCalls = 0;

  const env = await bootAppSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state')) {
        return { json: curSnap };
      }
      if (url.startsWith('/api/tasks') && !url.includes('taskId=')) {
        listCalls += 1;
        if (listMode === 'deferred') {
          return new Promise((resolve) => {
            listResolvers.push(resolve);
          });
        }
        return {
          json: {
            ok: true,
            scopeKey: curSnap.scopeKey,
            tasksDigest: curSnap.tasksDigest,
            tasks: [...curSnap.tasks, archivedTask],
            serverInfo: curSnap.serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo: curSnap.serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    api.switchBoardTab('archived');
    await flushMicrotasks(3);
    api.setArchivedTasksSectionExpanded(true);

    // 2a. Resolve after scopeEpoch bump must NOT leave archivedTasksListLoading stuck true
    const p1 = api.loadAllTasksForArchivedScope({ force: false });
    await flushMicrotasks(2);
    assert.equal(listCalls, 1);
    assert.equal(api.getState().archivedTasksListLoading, true);

    api.setArchivedTasksSectionExpanded(false);
    api.bumpScopeEpoch();
    listResolvers.shift()({
      json: {
        ok: true,
        scopeKey: curSnap.scopeKey,
        tasks: [...curSnap.tasks, archivedTask],
        serverInfo: curSnap.serverInfo,
      },
    });
    await p1;
    assert.equal(api.getState().archivedTasksListLoading, false, 'finally must clear archivedTasksListLoading even when reqEpoch !== scopeEpoch');
    assert.equal(api.getState().archivedTasksInFlightPromise, null, 'finally must clear archivedTasksInFlightPromise even when reqEpoch !== scopeEpoch');

    // 2b. Reject after scopeEpoch bump while section stays expanded -> clears lock and re-fetches under new epoch
    api.setArchivedTasksSectionExpanded(true);
    listMode = 'deferred';
    const p2 = api.loadAllTasksForArchivedScope({ force: false });
    await flushMicrotasks(2);
    assert.equal(listCalls, 2);
    api.bumpScopeEpoch();
    listMode = 'ok';
    listResolvers.shift()(new Error('stale reject on archived tasks'));
    await p2;
    await flushMicrotasks(6);
    assert.equal(listCalls, 3, 'Expanded archived tasks section must recover via new-epoch fetch');
    assert.equal(api.getState().archivedTasksListLoading, false);
    assert.equal(api.getState().archivedTasksInFlightPromise, null);
    assert.equal(api.getState().archivedTasksListLoaded, true);
    assert.ok(doc.getElementById('coord-tasks-arch-sec-body').innerHTML.includes('Archived Task Recovered'));

    // 2c. Superseded in-flight request: force:true starts newer request -> stale earlier resolve must NOT clear newer loading lock
    listMode = 'deferred';
    const pOld = api.loadAllTasksForArchivedScope({ force: true });
    await flushMicrotasks(2);
    const pNew = api.loadAllTasksForArchivedScope({ force: true });
    await flushMicrotasks(2);
    assert.equal(listCalls, 5);
    assert.equal(api.getState().archivedTasksListLoading, true);
    listResolvers.shift()({
      json: { ok: true, scopeKey: curSnap.scopeKey, tasks: [...curSnap.tasks], serverInfo: curSnap.serverInfo },
    });
    await pOld;
    assert.equal(api.getState().archivedTasksListLoading, true, 'Stale superseded call must not clear active newer loading state');
    assert.ok(api.getState().archivedTasksInFlightPromise !== null);
    listResolvers.shift()({
      json: {
        ok: true,
        scopeKey: curSnap.scopeKey,
        tasks: [...curSnap.tasks, archivedTask],
        serverInfo: curSnap.serverInfo,
      },
    });
    await pNew;
    assert.equal(api.getState().archivedTasksListLoading, false);
    assert.equal(api.getState().archivedTasksInFlightPromise, null);
  } finally {
    env.cleanup();
  }
});

test('Group 3 (#48): Stale-While-Revalidate keeps cached archived threads visible in Threads & Archived tabs across unrelated stamp bumps', async () => {
  let curSnap = makeBaseStateSnap({
    tasksDigest: 'dig-swr-1',
    archivedDigest: 'arch-dig-1',
    archivedTasksCount: 1,
  });
  const archivedTask = {
    taskKey: 'tsk-arch-1',
    localId: 'tsk-002',
    title: 'Archived Task SWR',
    status: 'archived',
    archivedAt: '2026-12-01T12:00:00.000Z',
    counts: { active: 0, archived: 1, total: 1 },
  };
  let detailLabel = 'Archived Thread Cached v1';
  let holdDetailResolve = null;

  const env = await bootAppSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return {
          json: {
            ok: true,
            scopeKey: curSnap.scopeKey,
            archivedThreads: [],
            archivedCount: 0,
            archivedDigest: curSnap.archivedDigest,
            serverInfo: curSnap.serverInfo,
          },
        };
      }
      if (url.startsWith('/api/state')) {
        return { json: curSnap };
      }
      if (url.startsWith('/api/tasks') && url.includes('taskId=')) {
        const tidParam = new URLSearchParams(url.split('?')[1] || '').get('taskId');
        const makeTaskPayload = () => ({
          ok: true,
          scopeKey: curSnap.scopeKey,
          task: {
            ...(tidParam === 'tsk-arch-1' ? archivedTask : curSnap.tasks[0]),
            threads: [
              {
                threadId: `th-arch-${tidParam}`,
                localId: 'thr-088',
                title: detailLabel,
                archived: true,
                bucket: 'archived',
                taskId: tidParam,
                updatedAt: '2026-12-02T09:00:00.000Z',
              },
            ],
          },
          serverInfo: curSnap.serverInfo,
        });
        if (holdDetailResolve) {
          return new Promise((resolve) => {
            holdDetailResolve = () => resolve({ json: makeTaskPayload() });
          });
        }
        return { json: makeTaskPayload() };
      }
      if (url.startsWith('/api/tasks')) {
        return {
          json: {
            ok: true,
            scopeKey: curSnap.scopeKey,
            tasksDigest: curSnap.tasksDigest,
            tasks: [...curSnap.tasks, archivedTask],
            serverInfo: curSnap.serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo: curSnap.serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    const cardsEl = doc.getElementById('threads-cards');
    const loadingText = api.I18N.en.coordTaskArchLoading;

    // Expand tsk-001 archived threads on Threads tab -> initial load caches detail
    cardsEl.querySelector('button[data-action="coord-task-arch-toggle"]').click();
    await flushMicrotasks(4);
    assert.ok(cardsEl.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Thread Cached v1'));

    // Unrelated heartbeat bumps archivedDigest while background detail refresh is held in-flight
    holdDetailResolve = true;
    detailLabel = 'Archived Thread Fresh v2';
    curSnap = makeBaseStateSnap({
      tasksDigest: 'dig-swr-1',
      archivedDigest: 'arch-dig-unrelated-bump',
      archivedTasksCount: 1,
    });
    api.renderBoard(curSnap);
    assert.equal(
      cardsEl.querySelector('.pt-ctask-arch-list').innerHTML.includes(loadingText),
      false,
      'Threads tab must NOT flash loading text on stamp mismatch when cached task exists',
    );
    assert.ok(
      cardsEl.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Thread Cached v1'),
      'Threads tab must keep rendering stale cached archived threads before background refresh starts',
    );

    await flushMicrotasks(2);
    assert.equal(api.getTaskDetailEntry('tsk-001')?.loading, true);
    assert.equal(
      cardsEl.querySelector('.pt-ctask-arch-list').innerHTML.includes(loadingText),
      false,
      'Threads tab must NOT flash loading text while SWR background refresh is loading',
    );
    assert.ok(
      cardsEl.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Thread Cached v1'),
    );

    holdDetailResolve();
    holdDetailResolve = null;
    await flushMicrotasks(4);
    assert.ok(cardsEl.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Thread Fresh v2'));

    // Archived tab: expand archived tasks section & tsk-arch-1 archived threads -> SWR on stamp change
    detailLabel = 'Archived Sec Cached v1';
    api.switchBoardTab('archived');
    await flushMicrotasks(3);
    doc.getElementById('coord-tasks-arch-sec-toggle').click();
    await flushMicrotasks(4);
    const archSecBody = doc.getElementById('coord-tasks-arch-sec-body');
    archSecBody.querySelector('button[data-action="coord-arch-task-threads"]').click();
    await flushMicrotasks(4);
    assert.ok(archSecBody.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Sec Cached v1'));

    holdDetailResolve = true;
    detailLabel = 'Archived Sec Fresh v2';
    curSnap = makeBaseStateSnap({
      tasksDigest: 'dig-swr-1',
      archivedDigest: 'arch-dig-unrelated-bump-2',
      archivedTasksCount: 1,
    });
    await api.refreshBoard(true);
    api.renderArchivedTasksSection(curSnap);
    assert.equal(
      archSecBody.querySelector('.pt-ctask-arch-list').innerHTML.includes(loadingText),
      false,
      'Archived tab must NOT flash loading text on stamp mismatch when cached task exists',
    );
    assert.ok(archSecBody.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Sec Cached v1'));

    await flushMicrotasks(2);
    assert.equal(api.getTaskDetailEntry('tsk-arch-1')?.loading, true);
    assert.equal(
      archSecBody.querySelector('.pt-ctask-arch-list').innerHTML.includes(loadingText),
      false,
      'Archived tab must NOT flash loading text while SWR refresh is in-flight',
    );
    assert.ok(archSecBody.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Sec Cached v1'));
    holdDetailResolve();
    holdDetailResolve = null;
    await flushMicrotasks(4);
    assert.ok(archSecBody.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Sec Fresh v2'));
  } finally {
    env.cleanup();
  }
});

test('Group 4 (#42): blur/focus & idle poll throttling (>=80% reduction), focus catch-up refresh, 1s timer & root CSS motion classes, and 19 infinite CSS pause coverage', async () => {
  const cssSrc = readLf(CSS_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const selfSrc = readFileSync(__filename, 'utf8');

  assert.equal(selfSrc.includes('\r\n'), false, 'Test file must use strict LF');
  assert.equal(selfSrc.endsWith('\n\n'), false, 'Test file must not have trailing blank line');
  assert.equal(selfSrc.includes('\u00B7'), false, 'Test file must not contain U+00B7');
  assert.equal(cssSrc.includes('\u00B7'), false, 'theme.css must not contain U+00B7');
  assert.equal(appSrc.includes('\u00B7'), false, 'app.js must not contain U+00B7');

  // 4a. Static CSS audit: all 19 infinite rules in theme.css are paused under :root.pt-anim-paused
  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  const ruleBlocks = [];
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let bm;
  while ((bm = blockRe.exec(cssNoComments)) !== null) {
    const sel = bm[1].trim();
    const body = bm[2];
    if (/\binfinite\b/.test(body)) {
      ruleBlocks.push(sel);
    }
  }
  assert.equal(ruleBlocks.length, 19, `Expected 19 infinite animation blocks in theme.css, got ${ruleBlocks.length}`);

  const pausedMatch = cssNoComments.match(/(:root\.pt-anim-paused[\s\S]*?)\{([^}]*animation-play-state:\s*paused\s*!important;[^}]*)\}/);
  assert.ok(pausedMatch, 'theme.css must define :root.pt-anim-paused selector group with animation-play-state: paused !important');
  const pausedSelectors = pausedMatch[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const rawSel of ruleBlocks) {
    for (const part of rawSel.split(',').map((s) => s.trim()).filter(Boolean)) {
      const expected = `:root.pt-anim-paused ${part}`;
      assert.ok(
        pausedSelectors.includes(expected),
        `Missing paused CSS selector "${expected}" in :root.pt-anim-paused block`,
      );
    }
  }
  assert.match(
    cssSrc,
    /:root\.pt-all-idle\s+\.live-dot::after\s*\{\s*animation:\s*none;\s*opacity:\s*0;\s*\}/,
    'theme.css must disable .live-dot::after ping animation when :root.pt-all-idle',
  );

  // 4b. Runtime VM tests for poll tiers, blur/focus, 1s timer, and root CSS classes
  const runningThread = {
    threadId: 'th-run-1',
    localId: 'thr-001',
    title: 'Running Thread',
    bucket: 'working',
    status: 'RUNNING',
    runState: 'RUN_STATE_RUNNING',
    duration: { completedMs: 1000, activeRunStartedAt: '2026-12-02T11:59:50.000Z', turns: 1 },
    archived: false,
    updatedAt: '2026-12-02T11:59:55.000Z',
  };
  const idleThread = {
    threadId: 'th-run-1',
    localId: 'thr-001',
    title: 'Idle Thread',
    bucket: 'idle',
    status: 'IDLE',
    runState: 'RUN_STATE_IDLE',
    duration: { completedMs: 5000, turns: 1 },
    archived: false,
    updatedAt: '2026-12-02T12:00:00.000Z',
  };

  let curSnap = makeBaseStateSnap({ threads: [runningThread], archivedTasksCount: 0, archivedCount: 0 });
  let stateFetchCount = 0;
  let threadFetchCount = 0;

  const env = await bootAppSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state')) {
        stateFetchCount += 1;
        return { json: curSnap };
      }
      if (url.startsWith('/api/thread_messages')) {
        threadFetchCount += 1;
        const activeTh = curSnap.threads[0] || idleThread;
        return {
          json: {
            ok: true,
            stamp: `st-${threadFetchCount}`,
            thread: activeTh,
            items: [{ id: 'm1', kind: 'assistant', text: 'Done', createdAt: '2026-12-02T12:00:00.000Z' }],
            serverInfo: curSnap.serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo: curSnap.serverInfo } };
    },
  });

  try {
    const { api, doc, docEl, windowObj } = env;

    assert.equal(api.constants.BOARD_POLL_IDLE_MS, 6000);
    assert.equal(api.constants.BOARD_POLL_BLURRED_MS, 4400);
    assert.equal(api.constants.BOARD_POLL_BLURRED_IDLE_MS, 30_000);
    assert.equal(api.constants.BOARD_POLL_HIDDEN_MS, 12_000);
    assert.equal(api.constants.CHAT_POLL_IDLE_MS, 6000);
    assert.equal(api.constants.CHAT_POLL_BLURRED_MS, 2400);
    assert.equal(api.constants.CHAT_POLL_BLURRED_IDLE_MS, 30_000);
    assert.equal(api.constants.CHAT_POLL_HIDDEN_MS, 10_000);

    // Booted with running thread & focused window: active motion state, 1s timer running
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(docEl.classList.contains('pt-all-idle'), false);
    assert.equal(env.countIntervalsAtMs(1000), 1);
    assert.equal(api.getEffectiveBoardPollMs(), 2200);
    assert.equal(api.getEffectiveChatPollMs(), 1200);

    // Visible + window blur -> keeps pt-anim-paused false & 1s timer running, uses responsive blurred active cadence
    windowObj.dispatchEvent({ type: 'blur' });
    assert.equal(api.getState().isWindowBlurred, true);
    assert.equal(docEl.classList.contains('pt-anim-paused'), false, 'Visible blurred panel must NOT set pt-anim-paused');
    assert.equal(docEl.classList.contains('pt-all-idle'), false);
    assert.equal(env.countIntervalsAtMs(1000), 1, 'Visible blurred active panel must keep 1s live duration timer running');
    assert.equal(api.getEffectiveBoardPollMs(), 4400);
    assert.equal(api.getEffectiveChatPollMs(), 2400);

    // Simulate 60s of 2200ms board poll ticks while visible+blurred+running -> responsive 4.4s cadence (~52% savings, 13 reqs vs 27)
    const boardPollFn = env.getIntervalCallbacksAtMs(2200)[0];
    const chatPollFn = env.getIntervalCallbacksAtMs(1200)[0];
    assert.ok(typeof boardPollFn === 'function' && typeof chatPollFn === 'function');

    stateFetchCount = 0;
    const totalActiveBoardTicks60s = Math.floor(60_000 / 2200); // 27
    for (let t = 2200; t <= 60_000; t += 2200) {
      env.advanceClock(2200);
      boardPollFn();
      await flushPromises();
    }
    assert.equal(
      stateFetchCount,
      13,
      `Expected 13 visible+blurred active board polls (4400ms cadence) in 60s, got ${stateFetchCount}`,
    );

    // Focus window -> keeps pt-anim-paused false, keeps 1s timer running, resets throttle timestamps, triggers single catch-up refresh
    const stateBeforeFocus = stateFetchCount;
    windowObj.dispatchEvent({ type: 'focus' });
    await flushMicrotasks(4);
    assert.equal(api.getState().isWindowBlurred, false);
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(env.countIntervalsAtMs(1000), 1, 'Window focus must keep 1s timer active when running thread active');
    assert.equal(stateFetchCount, stateBeforeFocus + 1, 'Window focus must trigger immediate single catch-up board refresh');

    // Open thread drawer, visible+blur while active, simulate 60s of 1200ms chat ticks -> responsive 2.4s cadence (25 vs 50)
    await api.openThreadDrawer('th-run-1');
    await flushMicrotasks(3);
    windowObj.dispatchEvent({ type: 'blur' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false, 'Visible blurred thread drawer must NOT set pt-anim-paused');
    threadFetchCount = 0;
    const totalActiveChatTicks60s = Math.floor(60_000 / 1200); // 50
    for (let t = 1200; t <= 60_000; t += 1200) {
      env.advanceClock(1200);
      chatPollFn();
      await flushPromises();
    }
    assert.equal(
      threadFetchCount,
      25,
      `Expected 25 visible+blurred active chat polls (2400ms cadence) in 60s, got ${threadFetchCount}`,
    );

    const chatBeforeFocus = threadFetchCount;
    const boardBeforeFocus = stateFetchCount;
    windowObj.dispatchEvent({ type: 'focus' });
    await flushMicrotasks(4);
    assert.equal(threadFetchCount, chatBeforeFocus + 1, 'Focus with openThreadId must trigger immediate single thread catch-up');
    assert.equal(stateFetchCount, boardBeforeFocus + 1, 'Focus must trigger immediate single board catch-up');
    api.closeThreadDrawer({ refresh: false });

    // Page hidden via visibilityState='hidden' while active -> pauses all 19 CSS animations (pt-anim-paused=true), stops 1s timer, 0 polls (100% reduction)
    doc.visibilityState = 'hidden';
    doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), true, 'visibilityState="hidden" must add pt-anim-paused');
    assert.equal(env.countIntervalsAtMs(1000), 0, 'Hidden panel must stop 1s live duration timer');
    assert.equal(api.getEffectiveBoardPollMs(), 12_000);
    assert.equal(api.getEffectiveChatPollMs(), 10_000);
    const stateBeforeHiddenRun = stateFetchCount;
    for (let t = 2200; t <= 60_000; t += 2200) {
      env.advanceClock(2200);
      boardPollFn();
      await flushPromises();
    }
    assert.equal(stateFetchCount, stateBeforeHiddenRun, 'Hidden panel must suppress background board polls (100% reduction)');

    // Restore visibilityState='visible' -> removes pt-anim-paused immediately, restarts 1s timer, triggers catch-up
    doc.visibilityState = 'visible';
    doc.dispatchEvent({ type: 'visibilitychange' });
    await flushMicrotasks(4);
    assert.equal(docEl.classList.contains('pt-anim-paused'), false, 'visibilityState="visible" must remove pt-anim-paused');
    assert.equal(env.countIntervalsAtMs(1000), 1, 'Visible active board must resume 1s live duration timer');
    assert.equal(stateFetchCount, stateBeforeHiddenRun + 1);

    // Switch to all-IDLE snapshot -> pt-all-idle added, 1s timer stopped, idle poll rates applied (6s focused / 30s blurred)
    curSnap = makeBaseStateSnap({ threads: [idleThread], archivedTasksCount: 0, archivedCount: 0 });
    await api.refreshBoard(true);
    assert.equal(docEl.classList.contains('pt-all-idle'), true);
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(env.countIntervalsAtMs(1000), 0);
    assert.equal(api.getEffectiveBoardPollMs(), 6000);
    assert.equal(api.getEffectiveChatPollMs(), 6000);

    // Focused + all-idle over 60s: board <= 10 (6s), chat <= 10 (6s, 80% reduction from 50)
    stateFetchCount = 0;
    for (let t = 2200; t <= 60_000; t += 2200) {
      env.advanceClock(2200);
      boardPollFn();
      await flushPromises();
    }
    assert.ok(stateFetchCount >= 9 && stateFetchCount <= 10, `Expected 9..10 focused idle board polls in 60s, got ${stateFetchCount}`);

    await api.openThreadDrawer('th-run-1');
    await flushMicrotasks(4);
    threadFetchCount = 0;
    for (let t = 1200; t <= 60_000; t += 1200) {
      env.advanceClock(1200);
      chatPollFn();
      await flushPromises();
    }
    assert.equal(threadFetchCount, 10, `Expected 10 focused idle chat polls in 60s, got ${threadFetchCount}`);
    assert.ok(1 - threadFetchCount / totalActiveChatTicks60s >= 0.8);
    api.closeThreadDrawer({ refresh: false });
    await flushMicrotasks(4);

    // Visible + Blurred + all-idle over 60s: keeps pt-anim-paused=false, pt-all-idle=true, board <= 2 (30s, >=92% reduction) & chat 30s
    windowObj.dispatchEvent({ type: 'blur' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false, 'Visible blurred all-idle panel must NOT set pt-anim-paused');
    assert.equal(docEl.classList.contains('pt-all-idle'), true);
    assert.equal(api.getEffectiveBoardPollMs(), 30_000);
    assert.equal(api.getEffectiveChatPollMs(), 30_000);
    stateFetchCount = 0;
    for (let t = 2200; t <= 60_000; t += 2200) {
      env.advanceClock(2200);
      boardPollFn();
      await flushPromises();
    }
    assert.ok(stateFetchCount <= 2, `Expected <=2 blurred idle board polls in 60s, got ${stateFetchCount}`);
    assert.ok(1 - stateFetchCount / totalActiveBoardTicks60s >= 0.9);

    // visibilitychange hidden -> visible (even while window stays blurred, and after focus) updates pt-anim-paused cleanly
    doc.hidden = true;
    doc.visibilityState = 'hidden';
    doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), true);
    assert.equal(api.getEffectiveBoardPollMs(), 30_000);
    assert.equal(api.getEffectiveChatPollMs(), 30_000);
    doc.hidden = false;
    doc.visibilityState = 'visible';
    doc.dispatchEvent({ type: 'visibilitychange' });
    await flushMicrotasks(3);
    assert.equal(docEl.classList.contains('pt-anim-paused'), false, 'Restoring visible while window blurred must still clear pt-anim-paused');

    windowObj.dispatchEvent({ type: 'focus' });
    await flushMicrotasks(3);
    doc.hidden = true;
    doc.visibilityState = 'hidden';
    doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), true);
    const stateBeforeVisible = stateFetchCount;
    doc.hidden = false;
    doc.visibilityState = 'visible';
    doc.dispatchEvent({ type: 'visibilitychange' });
    await flushMicrotasks(3);
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(stateFetchCount, stateBeforeVisible + 1);
  } finally {
    env.cleanup();
  }
});
