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
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeServerInfo(extraCaps = []) {
  return {
    apiRevision: 38,
    serverVersion: '3.0.0',
    capabilities: [
      'topic_memory',
      'legacy_topic_split',
      'coordinator_tasks',
      'coordinator_task_labels',
      'coordinator_task_archive_threads',
      'coordinator_task_dossier',
      'compact_state_payload',
      'external_codex_sessions',
      ...extraCaps,
    ],
  };
}

function extractBalancedFn(src, signaturePrefix) {
  const start = src.indexOf(signaturePrefix);
  assert.ok(start >= 0, `Could not find ${signaturePrefix}`);
  const parenStart = src.indexOf('(', start);
  assert.ok(parenStart >= 0);
  let scanFrom = parenStart;
  let parenDepth = 0;
  let pQuote = null;
  let pEscaped = false;
  for (let i = parenStart; i < src.length; i += 1) {
    const ch = src[i];
    if (pQuote) {
      if (pEscaped) pEscaped = false;
      else if (ch === '\\') pEscaped = true;
      else if (ch === pQuote) pQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      pQuote = ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        scanFrom = i + 1;
        break;
      }
    }
  }
  const bodyStart = src.indexOf('{', scanFrom);
  assert.ok(bodyStart >= 0);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = bodyStart; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl >= 0 ? nl : src.length;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end >= 0 ? end + 1 : src.length;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced function for ${signaturePrefix}`);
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
      this.readOnly = false;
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
      else if (key === 'readonly') this.readOnly = true;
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
      else if (key === 'readonly') this.readOnly = false;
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
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 400, bottom: 200, width: 400, height: 200 };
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
            : id.includes('input') || id === 'f-prompt' || id === 'mem-editor'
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

async function bootIssue91AppSandbox({
  onFetch,
  getConversationId = async () => 'conv-coord-alpha',
  getConversationMetadata = null,
  initialConversationId = '',
  workspaceUris = ['/repo-alpha'],
  disableAbortController = false,
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createMiniDom({ initialLocale: 'en', initialHtml: htmlSrc });

  let fakeNow = Date.now();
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
  const activeTimeouts = new Set();
  let curWorkspaceUris = [...workspaceUris];
  let wsListener = null;
  let convListener = null;

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `
  const __origBuildArchivedTaskLookupMaps = buildArchivedTaskLookupMaps;
  const __origSyncArchivedSearchToolbar = syncArchivedSearchToolbar;
  const __origCaptureUiLanguageHintToken = captureUiLanguageHintToken;
  const __perfStats = { lookupCalls: 0, toolbarCalls: 0, toolbarOpts: [] };
  let __throwOnCaptureUiLang = false;
  buildArchivedTaskLookupMaps = function (...args) {
    __perfStats.lookupCalls += 1;
    return __origBuildArchivedTaskLookupMaps.apply(this, args);
  };
  syncArchivedSearchToolbar = function (...args) {
    __perfStats.toolbarCalls += 1;
    __perfStats.toolbarOpts.push(args[1] || null);
    return __origSyncArchivedSearchToolbar.apply(this, args);
  };
  captureUiLanguageHintToken = function (...args) {
    if (__throwOnCaptureUiLang) {
      throw new Error('Injected captureUiLanguageHintToken failure');
    }
    return __origCaptureUiLanguageHintToken.apply(this, args);
  };

  globalThis.__PT_TEST_91 = {
    startPromise: start(),
    perfStats: __perfStats,
    resetPerfStats: () => {
      __perfStats.lookupCalls = 0;
      __perfStats.toolbarCalls = 0;
      __perfStats.toolbarOpts = [];
    },
    setThrowOnCaptureUiLang: (flag) => {
      __throwOnCaptureUiLang = Boolean(flag);
    },
    origBuildArchivedTaskLookupMaps: __origBuildArchivedTaskLookupMaps,
    origSyncArchivedSearchToolbar: __origSyncArchivedSearchToolbar,
    fetchJsonWithTimeout,
    openMemoryTopic,
    loadMemory,
    switchToThinIndexView,
    openNewMemoryTopic,
    abortInFlightMemoryRequest,
    renderMemoryUi,
    setMemoryDirty,
    loadArchivedThreads,
    abortArchivedThreadsLoad,
    renderArchivedPane,
    renderArchivedTasksSection,
    syncArchivedSearchToolbar,
    buildArchivedTaskLookupMaps,
    refreshBoard,
    resetScopeOnWorkspaceChange,
    resetScopeOnConversationChange,
    switchBoardTab,
    getMemoryState: () => ({
      memoryActiveView,
      memoryActiveTopicId,
      memoryActiveTopicData,
      memorySnapshot,
      memoryEditorDirty,
      memoryReqSeq: typeof memoryReqSeq !== 'undefined' ? memoryReqSeq : undefined,
      hasMemoryAbortCtrl: Boolean(typeof memoryAbortController !== 'undefined' && memoryAbortController),
      memoryAbortControllerRef:
        typeof memoryAbortController !== 'undefined' ? memoryAbortController : null,
      memorySaveInFlight: typeof memorySaveInFlight !== 'undefined' ? memorySaveInFlight : undefined,
      memorySaveSeq: typeof memorySaveSeq !== 'undefined' ? memorySaveSeq : undefined,
      scopeEpoch,
      workspace,
      lastSnap,
    }),
    setMemoryState: (patch = {}) => {
      if ('memoryActiveView' in patch) memoryActiveView = patch.memoryActiveView;
      if ('memoryActiveTopicId' in patch) memoryActiveTopicId = patch.memoryActiveTopicId;
      if ('memoryActiveTopicData' in patch) memoryActiveTopicData = patch.memoryActiveTopicData;
      if ('memorySnapshot' in patch) memorySnapshot = patch.memorySnapshot;
      if ('memoryEditorDirty' in patch) memoryEditorDirty = patch.memoryEditorDirty;
      if ('currentTab' in patch) currentTab = patch.currentTab;
    },
    getArchivedState: () => ({
      archivedLoadInFlight: typeof archivedLoadInFlight !== 'undefined' ? archivedLoadInFlight : undefined,
      archivedLoadReqSeq: typeof archivedLoadReqSeq !== 'undefined' ? archivedLoadReqSeq : undefined,
      hasArchivedAbortCtrl: Boolean(
        typeof archivedLoadAbortController !== 'undefined' && archivedLoadAbortController,
      ),
      archivedLoadInFlightKey:
        typeof archivedLoadInFlightKey !== 'undefined' ? archivedLoadInFlightKey : undefined,
      cachedArchivedThreads,
      cachedArchivedScopeKey,
      cachedArchivedDigest,
      cachedArchivedLoaded,
      archivedSubtab,
      archivedSearchQuery,
      archivedSelectedLabels,
      lastArchivedRenderKey,
      lastSnap,
      scopeEpoch,
      activeScopeKey,
      currentTab,
    }),
    setArchivedState: (patch = {}) => {
      if ('lastSnap' in patch) lastSnap = patch.lastSnap;
      if ('activeScopeKey' in patch) activeScopeKey = patch.activeScopeKey;
      if ('archivedSubtab' in patch) archivedSubtab = patch.archivedSubtab;
      if ('archivedSearchQuery' in patch) archivedSearchQuery = patch.archivedSearchQuery;
      if ('archivedSelectedLabels' in patch) archivedSelectedLabels = patch.archivedSelectedLabels;
      if ('cachedArchivedThreads' in patch) cachedArchivedThreads = patch.cachedArchivedThreads;
      if ('cachedArchivedLoaded' in patch) cachedArchivedLoaded = patch.cachedArchivedLoaded;
      if ('cachedArchivedScopeKey' in patch) cachedArchivedScopeKey = patch.cachedArchivedScopeKey;
      if ('cachedArchivedDigest' in patch) cachedArchivedDigest = patch.cachedArchivedDigest;
      if ('lastArchivedRenderKey' in patch) lastArchivedRenderKey = patch.lastArchivedRenderKey;
      if ('archivedVisibleLimit' in patch) archivedVisibleLimit = patch.archivedVisibleLimit;
      if ('archivedThreadsCollapsed' in patch) archivedThreadsCollapsed = patch.archivedThreadsCollapsed;
      if ('archivedFilterMode' in patch) archivedFilterMode = patch.archivedFilterMode;
      if ('archivedTaskFilter' in patch) archivedTaskFilter = patch.archivedTaskFilter;
      if ('cachedAllTasks' in patch) cachedAllTasks = patch.cachedAllTasks;
      if ('archivedTasksListLoaded' in patch) archivedTasksListLoaded = patch.archivedTasksListLoaded;
      if ('archivedTasksSectionExpanded' in patch) archivedTasksSectionExpanded = patch.archivedTasksSectionExpanded;
      if ('archivedTasksVisibleLimit' in patch) archivedTasksVisibleLimit = patch.archivedTasksVisibleLimit;
      if ('lastArchivedTasksSecRenderKey' in patch) lastArchivedTasksSecRenderKey = patch.lastArchivedTasksSecRenderKey;
      if ('archivedTasksListLoading' in patch) archivedTasksListLoading = patch.archivedTasksListLoading;
      if ('archivedTasksListError' in patch) archivedTasksListError = patch.archivedTasksListError;
      if ('currentTab' in patch) currentTab = patch.currentTab;
    },
  };
})();
`,
  );
  assert.ok(instrumentedAppSrc.includes('__PT_TEST_91'), 'Failed to instrument sidecars/threads/app.js');

  const storageMap = new Map();
  const localStorageObj = {
    getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
    setItem: (k, v) => storageMap.set(String(k), String(v)),
    removeItem: (k) => storageMap.delete(String(k)),
  };

  const fetchImpl = async (rawUrl, init = {}) => {
    const url = String(rawUrl || '');
    const method = String(init?.method || 'GET').toUpperCase();
    const res = await onFetch({ url, method, init, signal: init?.signal || null });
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

  const winListeners = new Map();
  const windowObj = {
    location: { search: '' },
    innerWidth: 480,
    innerHeight: 760,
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
    dispatchEvent() {},
    getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', display: 'block' }),
    sidecar: {
      conversationId: initialConversationId,
      getWorkspaceUris: async () => curWorkspaceUris,
      getConversationId,
      onWorkspaceChange: (fn) => {
        wsListener = fn;
      },
      onConversationChange: (fn) => {
        convListener = fn;
      },
      ...(typeof getConversationMetadata === 'function'
        ? { agent: { getConversationMetadata } }
        : {}),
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
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
    CSS: { escape: (s) => String(s) },
    fetch: fetchImpl,
    Date: FakeDate,
    AbortController: disableAbortController ? undefined : AbortController,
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
    setTimeout: (fn, ms, ...args) => {
      const h = setTimeout(() => {
        activeTimeouts.delete(h);
        if (typeof fn === 'function') fn(...args);
      }, ms);
      activeTimeouts.add(h);
      return h;
    },
    clearTimeout: (h) => {
      activeTimeouts.delete(h);
      clearTimeout(h);
    },
    requestAnimationFrame: (fn) => fn(),
    console,
    globalThis: null,
  };
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;

  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const api = sandbox.__PT_TEST_91;
  await api.startPromise;

  return {
    api,
    doc,
    docEl,
    setHostConversationId: (id) => {
      windowObj.sidecar.conversationId = String(id || '');
    },
    triggerWorkspaceChange: (uris) => {
      curWorkspaceUris = [...uris];
      if (wsListener) wsListener(uris);
    },
    triggerConversationChange: (convId) => {
      if (convListener) convListener(convId);
    },
    cleanup: () => {
      for (const id of activeIntervals.keys()) activeIntervals.delete(id);
      for (const h of activeTimeouts) clearTimeout(h);
      activeTimeouts.clear();
    },
  };
}

test('Static hygiene & slice fallback guards for Issue #91 in sidecars/threads/app.js', () => {
  const appRaw = readFileSync(APP_JS_PATH);
  assert.equal(appRaw.includes('\u00B7'), false, 'sidecars/threads/app.js must contain zero U+00B7');
  const appSrc = appRaw.toString('utf8').replace(/\r\n/g, '\n');
  assert.doesNotThrow(() => new vm.Script(appSrc, { filename: 'sidecars/threads/app.js' }));

  const testRaw = readFileSync(__filename);
  assert.equal(testRaw.includes(13), false, 'test file must use pure LF');
  assert.equal(
    testRaw.toString('utf8').includes('\u00B7'),
    false,
    'test file must contain zero U+00B7',
  );

  // Verify topic-memory slice and issue19 slice both parse cleanly without outer optional globals
  const memStart = appSrc.indexOf('  function isMemoryInputFocused() {');
  const memEnd = appSrc.indexOf('  async function refreshBoard(', memStart);
  assert.ok(memStart >= 0 && memEnd > memStart);
  const memSlice = appSrc.slice(memStart, memEnd);
  assert.doesNotThrow(() => new vm.Script(memSlice));

  const archStart = appSrc.indexOf('  async function refreshBoard(');
  const archEnd = appSrc.indexOf('  function setDrawerOpen(', archStart);
  assert.ok(archStart >= 0 && archEnd > archStart);
  const archSlice = appSrc.slice(archStart, archEnd);
  assert.doesNotThrow(() => new vm.Script(archSlice));

  // Verify fetchJsonWithTimeout accepts external signal and cleans up listener
  const fetchFnSrc = extractBalancedFn(appSrc, '  async function fetchJsonWithTimeout(');
  assert.match(fetchFnSrc, /cleanupExternalAbort/);
  assert.match(fetchFnSrc, /removeEventListener\('abort'/);
});

test('Issue #91 (1/4): rapid topic-a -> topic-b & switch to new_topic / thin index abort in-flight topic GET and protect drafts', async () => {
  const memoryGets = [];
  const initStateResp = () => ({
    ok: true,
    scopeKey: '/repo-alpha|conv-coord-alpha',
    workspace: '/repo-alpha',
    coordinator: { conversationId: 'conv-coord-alpha' },
    threads: [],
    archivedCount: 0,
    tasks: [],
    stateTasks: [],
    serverInfo: makeServerInfo(),
  });

  // Pass 1: With real AbortController -> verifies controller.abort() fires immediately & late resolution/error is ignored
  const sb = await bootIssue91AppSandbox({
    onFetch: async ({ url, signal }) => {
      if (url.startsWith('/api/state')) return initStateResp();
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) return { ok: true, serverInfo: makeServerInfo() };
      if (url.startsWith('/api/memory')) {
        const u = new URL(`http://localhost${url}`);
        const topic = u.searchParams.get('topic') || '';
        if (!topic) {
          return {
            ok: true,
            path: '/repo-alpha/.agents/rules/project-memory.md',
            content: '# Thin Index',
            topics: [{ id: 'topic-a' }, { id: 'topic-b' }],
            budget: { overBudget: false, lines: 10, bytes: 120 },
            serverInfo: makeServerInfo(),
          };
        }
        const d = createDeferred();
        memoryGets.push({ topic, deferred: d, signal });
        return d.promise;
      }
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api, doc } = sb;
    await api.loadMemory({ forceSyncEditor: true });

    // Trigger topic-a GET (remains pending)
    const pA = api.openMemoryTopic('topic-a');
    await flushMicrotasks();
    assert.equal(memoryGets.length, 1);
    const reqA = memoryGets[0];
    assert.equal(reqA.topic, 'topic-a');
    assert.equal(reqA.signal.aborted, false);

    // Immediately switch to topic-b before topic-a responds
    const pB = api.openMemoryTopic('topic-b');
    await flushMicrotasks();
    assert.equal(memoryGets.length, 2);
    const reqB = memoryGets[1];
    assert.equal(reqB.topic, 'topic-b');
    assert.equal(reqA.signal.aborted, true, 'Switching topic-a -> topic-b must abort in-flight topic-a signal');
    assert.equal(reqB.signal.aborted, false);

    // Resolve topic-b first
    reqB.deferred.resolve({
      ok: true,
      topic: { id: 'topic-b', title: 'Topic B', keywords: 'kb', summary: 'sb', content: 'BODY_B' },
      topics: [{ id: 'topic-a' }, { id: 'topic-b' }],
      serverInfo: makeServerInfo(),
    });
    await pB;

    // Also resolve stale reqA late (and confirm it does not clobber topic-b or show error)
    reqA.deferred.resolve({
      ok: true,
      topic: { id: 'topic-a', title: 'Topic A', keywords: 'ka', summary: 'sa', content: 'STALE_BODY_A' },
      topics: [{ id: 'topic-a' }, { id: 'topic-b' }],
      serverInfo: makeServerInfo(),
    });
    await pA;

    const st1 = api.getMemoryState();
    assert.equal(st1.memoryActiveView, 'topic');
    assert.equal(st1.memoryActiveTopicId, 'topic-b');
    assert.equal(st1.memoryActiveTopicData?.content, 'BODY_B');
    assert.equal(doc.getElementById('mem-editor').value, 'BODY_B');
    assert.equal(doc.getElementById('mem-topic-title').value, 'Topic B');
    assert.equal(doc.getElementById('mem-err').hidden, true);

    // Switching to new_topic while topic-a is in flight aborts request & protects user draft
    const pA2 = api.openMemoryTopic('topic-a');
    await flushMicrotasks();
    const reqA2 = memoryGets[memoryGets.length - 1];
    api.openNewMemoryTopic();
    doc.getElementById('mem-topic-id').value = 'fresh-draft-id';
    doc.getElementById('mem-editor').value = 'NEW_TOPIC_DRAFT';
    assert.equal(reqA2.signal.aborted, true, 'openNewMemoryTopic must abort in-flight topic GET');
    reqA2.deferred.resolve({
      ok: true,
      topic: { id: 'topic-a', title: 'Topic A', content: 'OVERWRITE_ATTEMPT' },
      serverInfo: makeServerInfo(),
    });
    await pA2;
    assert.equal(api.getMemoryState().memoryActiveView, 'new_topic');
    assert.equal(doc.getElementById('mem-editor').value, 'NEW_TOPIC_DRAFT');

    // Switching to thin index while topic-a is in flight aborts request & preserves thin-index draft
    const pA3 = api.openMemoryTopic('topic-a');
    await flushMicrotasks();
    const reqA3 = memoryGets[memoryGets.length - 1];
    api.switchToThinIndexView();
    doc.getElementById('mem-editor').value = 'THIN_INDEX_DRAFT';
    assert.equal(reqA3.signal.aborted, true, 'switchToThinIndexView must abort in-flight topic GET');
    reqA3.deferred.resolve({
      ok: true,
      topic: { id: 'topic-a', title: 'Topic A', content: 'STALE_A3' },
      serverInfo: makeServerInfo(),
    });
    await pA3;
    assert.equal(api.getMemoryState().memoryActiveView, 'index');
    assert.equal(doc.getElementById('mem-editor').value, 'THIN_INDEX_DRAFT');
  } finally {
    sb.cleanup();
  }

  // Pass 2: Without AbortController (tests pure reqSeq / target-view defense even when slow response/error arrives intact)
  const noAbortGets = [];
  const sbNoAbort = await bootIssue91AppSandbox({
    disableAbortController: true,
    onFetch: async ({ url }) => {
      if (url.startsWith('/api/state')) return initStateResp();
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) return { ok: true, serverInfo: makeServerInfo() };
      if (url.startsWith('/api/memory')) {
        const u = new URL(`http://localhost${url}`);
        const topic = u.searchParams.get('topic') || '';
        if (!topic) {
          return {
            ok: true,
            path: '/repo-alpha/.agents/rules/project-memory.md',
            content: '# Index',
            topics: [{ id: 'topic-a' }, { id: 'topic-b' }],
            serverInfo: makeServerInfo(),
          };
        }
        const d = createDeferred();
        noAbortGets.push({ topic, deferred: d });
        return d.promise;
      }
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api, doc } = sbNoAbort;
    await api.loadMemory({ forceSyncEditor: true });

    const pSlowA = api.openMemoryTopic('topic-a');
    await flushMicrotasks();
    const pSlowAError = api.openMemoryTopic('topic-a');
    await flushMicrotasks();
    const pFastB = api.openMemoryTopic('topic-b');
    await flushMicrotasks();

    const [reqAOk, reqAErr, reqB] = noAbortGets;
    reqB.deferred.resolve({
      ok: true,
      topic: { id: 'topic-b', title: 'B', keywords: 'kb', summary: 'sb', content: 'FRESH_B' },
      topics: [{ id: 'topic-a' }, { id: 'topic-b' }],
      serverInfo: makeServerInfo(),
    });
    await pFastB;

    // Now late resolution AND late network error from older topic-a requests arrive
    reqAOk.deferred.resolve({
      ok: true,
      topic: { id: 'topic-a', title: 'A', content: 'LATE_CLOBBER_A' },
      serverInfo: makeServerInfo(),
    });
    reqAErr.deferred.reject(new Error('Late network failure from topic-a'));
    await Promise.all([pSlowA, pSlowAError]);

    assert.equal(api.getMemoryState().memoryActiveView, 'topic');
    assert.equal(api.getMemoryState().memoryActiveTopicId, 'topic-b');
    assert.equal(doc.getElementById('mem-editor').value, 'FRESH_B');
    assert.equal(doc.getElementById('mem-err').hidden, true, 'Late stale topic-a failure must not pollute topic-b error banner');
  } finally {
    sbNoAbort.cleanup();
  }
});

test('Issue #91 (2/4): loadMemory discards stale responses across all 3 scope switches & #btn-save-mem blocks cross-project POST after scope change', async () => {
  let curConvId = 'conv-coord-alpha';
  let curWs = '/repo-alpha';
  let metaDeferred = null;
  const memRequests = [];
  const postRequests = [];

  const sb = await bootIssue91AppSandbox({
    workspaceUris: ['/repo-alpha'],
    getConversationId: async () => curConvId,
    getConversationMetadata: async (id) => {
      if (metaDeferred) return metaDeferred.promise;
      return { projectId: id.includes('beta') ? 'proj-beta' : 'proj-alpha' };
    },
    onFetch: async ({ url, method, init, signal }) => {
      if (url.startsWith('/api/state')) {
        const u = new URL(`http://localhost${url}`);
        const ws = u.searchParams.get('workspace') ?? curWs;
        const resolvedWs = ws || '';
        return {
          ok: true,
          scopeKey: `${resolvedWs || 'proj'}|${curConvId}`,
          workspace: resolvedWs,
          coordinator: { conversationId: curConvId },
          threads: [],
          archivedCount: 0,
          tasks: [],
          stateTasks: [],
          serverInfo: makeServerInfo(),
        };
      }
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) {
        return { ok: true, serverInfo: makeServerInfo() };
      }
      if (url.startsWith('/api/memory_save')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const d = createDeferred();
        postRequests.push({ url, method, body, deferred: d });
        return d.promise;
      }
      if (url.startsWith('/api/memory')) {
        const u = new URL(`http://localhost${url}`);
        const ws = u.searchParams.get('workspace') || '';
        const topic = u.searchParams.get('topic') || '';
        const d = createDeferred();
        memRequests.push({ ws, topic, deferred: d, signal });
        return d.promise;
      }
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api, doc, setHostConversationId } = sb;

    // 2A: loadMemory in /repo-alpha -> resetScopeOnWorkspaceChange('/repo-beta') -> stale /repo-alpha GET aborted & discarded
    const pAlpha = api.loadMemory({ forceSyncEditor: true });
    await flushMicrotasks();
    assert.equal(memRequests.length, 1);
    const reqAlphaMem = memRequests[0];
    assert.equal(reqAlphaMem.ws, '/repo-alpha');

    curWs = '/repo-beta';
    curConvId = 'conv-coord-beta';
    api.resetScopeOnWorkspaceChange('/repo-beta');
    assert.equal(reqAlphaMem.signal.aborted, true, 'resetScopeOnWorkspaceChange must abort in-flight memory GET');

    const pBeta = api.loadMemory({ forceSyncEditor: true });
    await flushMicrotasks();
    const reqBetaMem = memRequests[1];
    assert.equal(reqBetaMem.ws, '/repo-beta');
    reqBetaMem.deferred.resolve({
      ok: true,
      path: '/repo-beta/.agents/rules/project-memory.md',
      content: 'BETA_INDEX_CONTENT',
      topics: [{ id: 'beta-topic' }],
      serverInfo: makeServerInfo(),
    });
    await pBeta;

    reqAlphaMem.deferred.resolve({
      ok: true,
      path: '/repo-alpha/.agents/rules/project-memory.md',
      content: 'STALE_ALPHA_CONTENT',
      topics: [{ id: 'alpha-topic' }],
      serverInfo: makeServerInfo(),
    });
    await pAlpha;
    assert.equal(api.getMemoryState().memorySnapshot?.content, 'BETA_INDEX_CONTENT');
    assert.equal(doc.getElementById('mem-editor').value, 'BETA_INDEX_CONTENT');

    // 2A-2: refreshBoard scopeChanged also aborts in-flight memory GET
    const pBeta2 = api.loadMemory({ forceSyncEditor: true });
    await flushMicrotasks();
    const reqBeta2 = memRequests[2];
    curConvId = 'conv-coord-beta-rebound';
    await api.refreshBoard(true);
    assert.equal(reqBeta2.signal.aborted, true, 'refreshBoard scopeChanged must abort in-flight memory GET');
    reqBeta2.deferred.resolve({
      ok: true,
      content: 'STALE_BEFORE_SCOPE_CHANGED',
      topics: [],
      serverInfo: makeServerInfo(),
    });
    await pBeta2;

    // 2B: Workspace-less conversation change while loadMemory awaits syncHostConversationScope prevents issuing GET
    curWs = '';
    api.resetScopeOnWorkspaceChange('');
    setHostConversationId('conv-ws-less-1');
    metaDeferred = createDeferred();
    const countBeforeConvSwitch = memRequests.length;
    const pConvRace = api.loadMemory({ forceSyncEditor: true });
    await flushMicrotasks();
    assert.equal(memRequests.length, countBeforeConvSwitch, 'loadMemory must still be paused inside syncHostConversationScope');
    api.resetScopeOnConversationChange('conv-ws-less-2');
    const metaRef1 = metaDeferred;
    metaDeferred = null;
    metaRef1.resolve({ projectId: 'proj-ws-less-1' });
    await pConvRace;
    assert.equal(memRequests.length, countBeforeConvSwitch, 'Stale loadMemory must exit before issuing GET when conversation scope changed');

    // 2C: #btn-save-mem pauses inside syncHostConversationScope -> workspace switch -> POST MUST NOT fire!
    curWs = '/repo-beta';
    curConvId = 'conv-coord-beta';
    api.resetScopeOnWorkspaceChange('/repo-beta');
    setHostConversationId('conv-save-pause-1');
    doc.getElementById('mem-editor').value = 'BETA_UNSAVED_PROJECT_DATA';
    api.setMemoryState({
      currentTab: 'library',
      memoryActiveView: 'topic',
      memoryActiveTopicId: 'beta-topic',
      memorySnapshot: {
        ok: true,
        path: '/repo-beta/.agents/rules/project-memory.md',
        content: 'BETA_INDEX_CONTENT',
        topics: [{ id: 'beta-topic' }],
      },
    });
    doc.getElementById('mem-topic-id').value = 'beta-topic';
    doc.getElementById('mem-topic-title').value = 'Beta Topic';

    metaDeferred = createDeferred();
    const saveBtn = doc.getElementById('btn-save-mem');
    saveBtn.click();
    await flushMicrotasks();
    assert.equal(saveBtn.disabled, true);
    assert.equal(postRequests.length, 0);

    // Switch project mid-syncHostConversationScope
    curWs = '/repo-gamma';
    curConvId = 'conv-coord-gamma';
    api.resetScopeOnWorkspaceChange('/repo-gamma');
    const metaRef2 = metaDeferred;
    metaDeferred = null;
    metaRef2.resolve({ projectId: 'proj-gamma' });
    await flushMicrotasks();

    assert.equal(postRequests.length, 0, '#btn-save-mem MUST NOT POST /api/memory_save after project switched during syncHostConversationScope');
    assert.equal(saveBtn.disabled, false, 'Save button must be restored in finally after aborted cross-project save');

    // 2D: #btn-save-mem starts POST -> workspace switch during in-flight POST -> late POST response must NOT clobber delta state
    api.setMemoryState({
      memoryActiveView: 'index',
      memoryActiveTopicId: '',
      memorySnapshot: { ok: true, content: 'GAMMA_OLD_INDEX', topics: [] },
    });
    doc.getElementById('mem-editor').value = 'GAMMA_LOCAL_EDIT';
    saveBtn.click();
    await flushMicrotasks();
    assert.equal(postRequests.length, 1);
    const postGamma = postRequests[0];
    assert.equal(postGamma.body.workspace, '/repo-gamma');

    // Switch away to /repo-delta before POST finishes
    curWs = '/repo-delta';
    curConvId = 'conv-coord-delta';
    api.resetScopeOnWorkspaceChange('/repo-delta');
    const pDeltaLoad = api.loadMemory({ forceSyncEditor: true });
    await flushMicrotasks();
    const reqDeltaMem = memRequests[memRequests.length - 1];
    reqDeltaMem.deferred.resolve({
      ok: true,
      path: '/repo-delta/.agents/rules/project-memory.md',
      content: 'DELTA_INDEX_LIVE',
      topics: [],
      serverInfo: makeServerInfo(),
    });
    await pDeltaLoad;

    postGamma.deferred.resolve({
      ok: true,
      action: 'save_index',
      content: 'GAMMA_SAVED_STALE',
      topics: [{ id: 'gamma-stale-topic' }],
      serverInfo: makeServerInfo(),
    });
    await flushMicrotasks();

    assert.equal(api.getMemoryState().memorySnapshot?.content, 'DELTA_INDEX_LIVE');
    assert.equal(doc.getElementById('mem-editor').value, 'DELTA_INDEX_LIVE');
  } finally {
    sb.cleanup();
  }

  // 2E: Successful save increments memoryReqSeq so an older still-in-flight GET cannot overwrite saved result
  const seqMemGets = [];
  let seqPost = null;
  const sbSeq = await bootIssue91AppSandbox({
    disableAbortController: true,
    onFetch: async ({ url, init }) => {
      if (url.startsWith('/api/state')) {
        return {
          ok: true,
          scopeKey: '/repo-seq|c1',
          workspace: '/repo-seq',
          coordinator: { conversationId: 'c1' },
          threads: [],
          archivedCount: 0,
          tasks: [],
          stateTasks: [],
          serverInfo: makeServerInfo(),
        };
      }
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) return { ok: true, serverInfo: makeServerInfo() };
      if (url.startsWith('/api/memory_save')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        seqPost = { body, deferred: createDeferred() };
        return seqPost.deferred.promise;
      }
      if (url.startsWith('/api/memory')) {
        const d = createDeferred();
        seqMemGets.push(d);
        return d.promise;
      }
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api, doc } = sbSeq;
    const pOldGet = api.loadMemory({ forceSyncEditor: true });
    await flushMicrotasks();
    assert.equal(seqMemGets.length, 1);

    doc.getElementById('mem-editor').value = 'NEWLY_SAVED_INDEX';
    api.setMemoryState({ memoryActiveView: 'index', memorySnapshot: { ok: true, content: 'BEFORE', topics: [] } });
    doc.getElementById('btn-save-mem').click();
    await flushMicrotasks();
    assert.ok(seqPost, 'POST /api/memory_save must be dispatched');
    seqPost.deferred.resolve({
      ok: true,
      action: 'save_index',
      content: 'NEWLY_SAVED_INDEX',
      topics: [],
      serverInfo: makeServerInfo(),
    });
    await flushMicrotasks();
    assert.equal(api.getMemoryState().memorySnapshot?.content, 'NEWLY_SAVED_INDEX');

    // Old in-flight GET completes AFTER save succeeded -> must be blocked by bumped memoryReqSeq
    seqMemGets[0].resolve({
      ok: true,
      content: 'STALE_BEFORE_SAVE_GET',
      topics: [],
      serverInfo: makeServerInfo(),
    });
    await pOldGet;
    assert.equal(api.getMemoryState().memorySnapshot?.content, 'NEWLY_SAVED_INDEX');
    assert.equal(doc.getElementById('mem-editor').value, 'NEWLY_SAVED_INDEX');
  } finally {
    sbSeq.cleanup();
  }
});

test('Issue #91 (3/4): loadArchivedThreads coalesces identical key, aborts lock across project switch, aborts d1 -> d2, and blocks stale d1 digest backfill', async () => {
  const archivedFetches = [];
  let curWs = '/repo-A';
  let curConv = 'coord-A';

  const makeArchThread = (id, title) => ({
    id,
    title,
    archived: true,
    status: 'completed',
    updatedAt: new Date(Date.now() - 5000).toISOString(),
  });

  const sb = await bootIssue91AppSandbox({
    workspaceUris: ['/repo-A'],
    getConversationId: async () => curConv,
    onFetch: async ({ url, signal }) => {
      if (url.startsWith('/api/state')) {
        const u = new URL(`http://localhost${url}`);
        if (u.searchParams.get('archivedOnly') === '1') {
          const d = createDeferred();
          archivedFetches.push({
            ws: u.searchParams.get('workspace') || curWs,
            deferred: d,
            signal,
          });
          return d.promise;
        }
        return {
          ok: true,
          scopeKey: `${curWs}|${curConv}`,
          workspace: curWs,
          coordinator: { conversationId: curConv },
          threads: [],
          archivedCount: 1,
          archivedDigest: 'd1',
          tasks: [],
          stateTasks: [],
          serverInfo: makeServerInfo(),
        };
      }
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) return { ok: true, serverInfo: makeServerInfo() };
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api } = sb;

    // 3A: Same (scopeEpoch, scopeKey, expectedDigest) coalesces
    api.setArchivedState({ activeScopeKey: '/repo-A|coord-A' });
    const pSame1 = api.loadArchivedThreads({ scopeKey: '/repo-A|coord-A', expectedDigest: 'd1' });
    const pSame2 = api.loadArchivedThreads({ scopeKey: '/repo-A|coord-A', expectedDigest: 'd1' });
    await flushMicrotasks();
    assert.equal(archivedFetches.length, 1, 'Identical archived load key must coalesce into 1 fetch');

    // 3B: Cross-project switch while d1 is in-flight aborts old lock & immediately issues new project fetch
    const reqA1 = archivedFetches[0];
    assert.equal(reqA1.signal.aborted, false);
    curWs = '/repo-B';
    curConv = 'coord-B';
    api.resetScopeOnWorkspaceChange('/repo-B');
    api.setArchivedState({
      activeScopeKey: '/repo-B|coord-B',
      lastSnap: {
        ok: true,
        scopeKey: '/repo-B|coord-B',
        archivedCount: 1,
        archivedDigest: 'dB1',
        archivedThreads: [],
      },
    });
    assert.equal(reqA1.signal.aborted, true, 'Cross-project workspace switch must abort stale archived fetch');
    assert.equal(api.getArchivedState().archivedLoadInFlight, false, 'Old archived lock must clear immediately on workspace reset');

    const pB1 = api.loadArchivedThreads({ scopeKey: '/repo-B|coord-B', expectedDigest: 'dB1' });
    await flushMicrotasks();
    assert.equal(archivedFetches.length, 2, 'New project archived load must start immediately without being blocked by old lock');
    const reqB1 = archivedFetches[1];
    assert.equal(reqB1.ws, '/repo-B');

    reqB1.deferred.resolve({
      ok: true,
      scopeKey: '/repo-B|coord-B',
      archivedDigest: 'dB1',
      archivedCount: 1,
      archivedThreads: [makeArchThread('thr-B1', 'Archived B')],
      serverInfo: makeServerInfo(),
    });
    await pB1;

    // Late repo-A resolution must not contaminate repo-B cache
    reqA1.deferred.resolve({
      ok: true,
      scopeKey: '/repo-A|coord-A',
      archivedDigest: 'd1',
      archivedCount: 1,
      archivedThreads: [makeArchThread('thr-A1', 'Stale A')],
      serverInfo: makeServerInfo(),
    });
    await Promise.all([pSame1, pSame2]);

    const afterCross = api.getArchivedState();
    assert.equal(afterCross.cachedArchivedScopeKey, '/repo-B|coord-B');
    assert.deepEqual(
      afterCross.cachedArchivedThreads.map((t) => t.id),
      ['thr-B1'],
    );
    assert.equal(afterCross.lastSnap?.archivedDigest, 'dB1');

    // 3C: Same-project digest change d1 -> d2 aborts d1 and starts d2 immediately
    const pD1 = api.loadArchivedThreads({ scopeKey: '/repo-B|coord-B', expectedDigest: 'dB1' });
    await flushMicrotasks();
    assert.equal(archivedFetches.length, 3);
    const reqD1 = archivedFetches[2];
    api.setArchivedState({
      lastSnap: {
        ok: true,
        scopeKey: '/repo-B|coord-B',
        archivedCount: 2,
        archivedDigest: 'dB2',
        archivedThreads: [],
      },
    });
    const pD2 = api.loadArchivedThreads({ scopeKey: '/repo-B|coord-B', expectedDigest: 'dB2' });
    await flushMicrotasks();
    assert.equal(archivedFetches.length, 4, 'Digest upgrade d1 -> d2 must supersede old lock and fire d2 request');
    const reqD2 = archivedFetches[3];
    assert.equal(reqD1.signal.aborted, true, 'd1 -> d2 must abort superseded d1 signal');
    assert.equal(api.getArchivedState().archivedLoadInFlight, true);

    reqD2.deferred.resolve({
      ok: true,
      scopeKey: '/repo-B|coord-B',
      archivedDigest: 'dB2',
      archivedCount: 2,
      archivedThreads: [makeArchThread('thr-B1', 'B1'), makeArchThread('thr-B2', 'B2')],
      serverInfo: makeServerInfo(),
    });
    await pD2;
    reqD1.deferred.resolve({
      ok: true,
      scopeKey: '/repo-B|coord-B',
      archivedDigest: 'dB1',
      archivedCount: 1,
      archivedThreads: [makeArchThread('thr-B1', 'Only B1')],
      serverInfo: makeServerInfo(),
    });
    await pD1;

    assert.equal(api.getArchivedState().lastSnap?.archivedDigest, 'dB2');
    assert.equal(api.getArchivedState().cachedArchivedThreads.length, 2);
  } finally {
    sb.cleanup();
  }

  // 3D: Without AbortController -> verify late d1 response arriving AFTER lastSnap.archivedDigest advanced to d2 never backfills d1
  const noAbortArchFetches = [];
  const sbNoAbort = await bootIssue91AppSandbox({
    disableAbortController: true,
    workspaceUris: ['/repo-backfill'],
    onFetch: async ({ url }) => {
      if (url.startsWith('/api/state')) {
        const u = new URL(`http://localhost${url}`);
        if (u.searchParams.get('archivedOnly') === '1') {
          const d = createDeferred();
          noAbortArchFetches.push(d);
          return d.promise;
        }
        return {
          ok: true,
          scopeKey: '/repo-backfill|c1',
          workspace: '/repo-backfill',
          coordinator: { conversationId: 'c1' },
          threads: [],
          archivedCount: 1,
          archivedDigest: 'd1',
          tasks: [],
          stateTasks: [],
          serverInfo: makeServerInfo(),
        };
      }
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) return { ok: true, serverInfo: makeServerInfo() };
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api } = sbNoAbort;
    const seedThreads = [makeArchThread('thr-new-1', 'Newest D2')];
    api.setArchivedState({
      activeScopeKey: '/repo-backfill|c1',
      cachedArchivedLoaded: true,
      cachedArchivedScopeKey: '/repo-backfill|c1',
      cachedArchivedDigest: 'd2',
      cachedArchivedThreads: seedThreads,
      lastSnap: {
        ok: true,
        scopeKey: '/repo-backfill|c1',
        archivedCount: 2,
        archivedDigest: 'd1',
        archivedThreads: [],
      },
    });
    // Start d1 request, then before d1 resolves, another poll advances lastSnap.archivedDigest -> d2 (not equal to d1!)
    const pOldD1 = api.loadArchivedThreads({ scopeKey: '/repo-backfill|c1', expectedDigest: 'd1' });
    await flushMicrotasks();
    assert.equal(noAbortArchFetches.length, 1);

    api.setArchivedState({
      lastSnap: {
        ok: true,
        scopeKey: '/repo-backfill|c1',
        archivedCount: 3,
        archivedDigest: 'd2',
        archivedThreads: [],
      },
    });

    noAbortArchFetches[0].resolve({
      ok: true,
      scopeKey: '/repo-backfill|c1',
      archivedDigest: 'd1',
      archivedCount: 1,
      archivedThreads: [makeArchThread('thr-stale-d1', 'Stale D1')],
      serverInfo: makeServerInfo(),
    });
    await pOldD1;

    const st = api.getArchivedState();
    assert.equal(st.lastSnap?.archivedDigest, 'd2', 'Late d1 response must NEVER backfill lastSnap.archivedDigest');
    assert.equal(st.cachedArchivedDigest, 'd2', 'Late d1 response must NEVER overwrite cachedArchivedDigest');
    assert.deepEqual(
      st.cachedArchivedThreads.map((t) => t.id),
      ['thr-new-1'],
      'Late d1 response must NEVER overwrite newer cachedArchivedThreads',
    );
  } finally {
    sbNoAbort.cleanup();
  }
});

test('Issue #91 (4/4): 600 archived threads renderArchivedPane constructs lookupMaps once, hits cache & filters accurately, skips scans on external_codex', async () => {
  const now = Date.now();
  const tasks = [];
  const labelPool = ['bug', 'enhancement', 'frontend', 'perf', 'v3.x'];
  for (let i = 1; i <= 20; i += 1) {
    const pad = String(i).padStart(3, '0');
    const tkKey = `tsk-perf-${pad}`;
    const localId = `tsk-${pad}`;
    tasks.push({
      taskKey: tkKey,
      localId,
      id: localId,
      projectSeq: i,
      workspaceKey: '/repo-perf|coord-perf',
      title: `Archived Task ${i}`,
      status: 'archived',
      labels: [labelPool[i % labelPool.length], i % 2 === 0 ? 'ui' : 'api'],
      issueRef: `#${80 + i}`,
      createdAt: new Date(now - i * 60_000).toISOString(),
      archivedAt: new Date(now - i * 30_000).toISOString(),
      updatedAt: new Date(now - i * 30_000).toISOString(),
      counts: { total: 30, active: 0, running: 0, waiting: 0, idle: 0, archived: 30, pendingWorktree: 10 },
    });
  }

  const archived600 = [];
  for (let i = 1; i <= 600; i += 1) {
    const hasTask = i <= 540;
    const taskIdx = ((i - 1) % 20) + 1;
    const taskPad = String(taskIdx).padStart(3, '0');
    const tid = `thr-${String(i).padStart(3, '0')}`;
    archived600.push({
      threadId: tid,
      id: tid,
      localId: tid,
      projectSeq: i,
      title: `Thread item ${i} ${i % 5 === 0 ? 'alpha-match' : 'routine'}`,
      taskId: hasTask ? `tsk-perf-${taskPad}` : '',
      taskLocalId: hasTask ? `tsk-${taskPad}` : '',
      archived: true,
      runState: 'RUN_STATE_IDLE',
      bucket: 'archived',
      status: 'COMPLETED',
      worktreePath: i % 3 === 0 ? `/tmp/wt-${i}` : '',
      git: { exists: i % 3 === 0, clean: true, aheadCount: 0, dirtyCount: 0 },
      archivedAt: new Date(now - i * 1000).toISOString(),
      updatedAt: new Date(now - i * 1000).toISOString(),
    });
  }

  const fullSnap = {
    ok: true,
    scopeKey: '/repo-perf|coord-perf',
    scopeKind: 'workspace',
    workspace: '/repo-perf',
    workspacePath: '/repo-perf',
    hasGitRepo: true,
    coordinator: { conversationId: 'coord-perf' },
    threads: [],
    archivedCount: 600,
    archivedDigest: 'digest-600',
    archivedThreads: archived600,
    tasks,
    stateTasks: tasks,
    archivedTasks: tasks,
    archivedTasksCount: tasks.length,
    serverInfo: makeServerInfo(),
  };

  const sb = await bootIssue91AppSandbox({
    workspaceUris: ['/repo-perf'],
    getConversationId: async () => 'coord-perf',
    onFetch: async ({ url }) => {
      if (url.startsWith('/api/state')) {
        return {
          ...fullSnap,
          archivedThreads: [],
        };
      }
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) return { ok: true, serverInfo: makeServerInfo() };
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api, doc } = sb;
    api.setArchivedState({
      currentTab: 'archived',
      activeScopeKey: '/repo-perf|coord-perf',
      cachedArchivedLoaded: true,
      cachedArchivedScopeKey: '/repo-perf|coord-perf',
      cachedArchivedDigest: 'digest-600',
      cachedArchivedThreads: archived600,
      cachedAllTasks: tasks,
      archivedTasksListLoaded: true,
      archivedTasksSectionExpanded: true,
      archivedTasksVisibleLimit: 15,
      lastArchivedTasksSecRenderKey: '',
      lastSnap: {
        ...fullSnap,
        archivedThreads: [],
      },
      archivedSubtab: 'threads',
      archivedSearchQuery: '',
      archivedSelectedLabels: [],
      archivedVisibleLimit: 20,
      lastArchivedRenderKey: '',
    });

    // Branch 1: Normal 600-item archived render -> non-empty archived task body + 1x lookup + 1x toolbar
    api.resetPerfStats();
    api.renderArchivedPane(archived600, 600, api.getArchivedState().lastSnap);
    assert.equal(api.perfStats.lookupCalls, 1, 'Normal render must build lookupMaps strictly 1 time');
    assert.equal(api.perfStats.toolbarCalls, 1, 'Normal render must call syncArchivedSearchToolbar strictly 1 time');
    assert.ok(api.perfStats.toolbarOpts[0]?.lookupMaps, 'Toolbar must receive shared lookupMaps');
    const renderedNormalHtml = doc.getElementById('archived-list').innerHTML;
    const statsNormalText = doc.getElementById('archived-search-stats').textContent;
    const tasksSecBody = doc.getElementById('coord-tasks-arch-sec-body');
    const tasksSectionNormalHtml = tasksSecBody.innerHTML;
    assert.ok(tasksSectionNormalHtml.length > 0, '#coord-tasks-arch-sec-body must render non-empty archived tasks');
    assert.match(tasksSectionNormalHtml, /Archived Task 1/, 'Must render seeded archived task title');
    assert.match(tasksSectionNormalHtml, /tsk-001/, 'Must render seeded archived task localId');
    assert.match(renderedNormalHtml, /btn-arch-load-more/);

    // Verify 100% byte-for-byte equivalence against fresh standalone unbatched calls (force rebuild by clearing render key & DOM)
    api.origSyncArchivedSearchToolbar(api.getArchivedState().lastSnap);
    assert.equal(doc.getElementById('archived-search-stats').textContent, statsNormalText);
    tasksSecBody.innerHTML = '';
    api.setArchivedState({ lastArchivedTasksSecRenderKey: '' });
    api.renderArchivedTasksSection(api.getArchivedState().lastSnap);
    assert.equal(tasksSecBody.innerHTML, tasksSectionNormalHtml, 'Batched and standalone #coord-tasks-arch-sec-body HTML must match byte-for-byte');

    // Branch 2: Cache hit (second frame with unchanged state must preserve DOM nodes without rebuild)
    const archListEl = doc.getElementById('archived-list');
    const firstRenderedChildBefore = archListEl.children[0];
    assert.ok(firstRenderedChildBefore);
    api.resetPerfStats();
    api.renderArchivedPane(archived600, 600, api.getArchivedState().lastSnap);
    assert.equal(api.perfStats.lookupCalls, 1, 'Cache-hit branch must build lookupMaps strictly 1 time');
    assert.equal(api.perfStats.toolbarCalls, 1, 'Cache-hit branch must call syncArchivedSearchToolbar strictly 1 time');
    assert.equal(
      archListEl.children[0],
      firstRenderedChildBefore,
      'Branch 2 must genuinely hit renderKey cache and keep existing DOM node identity',
    );

    // Branch 3: Active search query + label filter across 600 threads & 20 archived tasks
    api.setArchivedState({
      archivedSearchQuery: 'label:bug alpha-match',
      archivedSelectedLabels: ['bug'],
      lastArchivedRenderKey: '',
      lastArchivedTasksSecRenderKey: '',
    });
    api.resetPerfStats();
    api.renderArchivedPane(archived600, 600, api.getArchivedState().lastSnap);
    assert.equal(api.perfStats.lookupCalls, 1, 'Filtered render must build lookupMaps strictly 1 time');
    assert.equal(api.perfStats.toolbarCalls, 1, 'Filtered render must call syncArchivedSearchToolbar strictly 1 time');
    const filteredListHtml = doc.getElementById('archived-list').innerHTML;
    const filteredTasksHtml = tasksSecBody.innerHTML;
    assert.match(filteredListHtml, /thr-005|thr-025|thr-045/, 'Filtered threads must include bug-task alpha-match threads');
    assert.equal(/thr-001\b/.test(filteredListHtml), false, 'Filtered threads must exclude non-matching routine/non-bug threads');
    assert.match(filteredTasksHtml, /Archived Task 5\b/, 'Filtered archived tasks must include bug-labeled task');
    assert.equal(/Archived Task 1\b/.test(filteredTasksHtml), false, 'Filtered archived tasks must exclude non-bug tasks');

    // Branch 4: Loading state (!isLoadedForScope && displayCount > 0)
    api.setArchivedState({
      cachedArchivedLoaded: false,
      cachedArchivedThreads: [],
      archivedSearchQuery: '',
      archivedSelectedLabels: [],
      lastArchivedRenderKey: '',
      lastSnap: {
        ...fullSnap,
        archivedThreads: [],
        archivedCount: 600,
      },
    });
    api.resetPerfStats();
    api.renderArchivedPane([], 600, api.getArchivedState().lastSnap);
    assert.equal(api.perfStats.lookupCalls, 1, 'Loading branch must build lookupMaps strictly 1 time');
    assert.equal(api.perfStats.toolbarCalls, 1, 'Loading branch must call syncArchivedSearchToolbar strictly 1 time');

    // Branch 5: external_codex subtab exit -> ZERO buildArchivedTaskLookupMaps scans!
    api.setArchivedState({
      archivedSubtab: 'external_codex',
      lastArchivedRenderKey: '',
    });
    api.resetPerfStats();
    api.renderArchivedPane(archived600, 600, api.getArchivedState().lastSnap);
    assert.equal(api.getArchivedState().archivedSubtab, 'external_codex', 'Must stay on external_codex subtab');
    assert.equal(api.perfStats.lookupCalls, 0, 'external_codex branch must perform ZERO buildArchivedTaskLookupMaps scans');
    assert.equal(api.perfStats.toolbarCalls, 1, 'external_codex branch must call syncArchivedSearchToolbar strictly 1 time');
    assert.equal(doc.getElementById('archived-search-toolbar').hidden, true);
    assert.equal(doc.getElementById('archived-tasks-section').hidden, true);
  } finally {
    sb.cleanup();
  }
});

test('Issue #91 (5/5): fetchJsonWithTimeout signal behavior + loadMemory focus/recursive ctrl + #btn-save-mem mutex/draft/unlock + loadArchivedThreads error/zero unlock', async () => {
  // Part A: fetchJsonWithTimeout signal handling, timeout vs abort distinction, and listener cleanup
  const pendingFetches = [];
  const sbFetch = await bootIssue91AppSandbox({
    onFetch: async ({ url, signal }) => {
      if (url.startsWith('/api/state')) {
        return { ok: true, scopeKey: '/repo-fetch|c1', threads: [], archivedCount: 0, serverInfo: makeServerInfo() };
      }
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) return { ok: true, serverInfo: makeServerInfo() };
      if (url.startsWith('/api/test-fetch')) {
        const d = createDeferred();
        pendingFetches.push({ url, signal, deferred: d });
        return d.promise;
      }
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });
  try {
    const { api } = sbFetch;
    // 1. Pre-aborted signal rejects immediately with code === 'aborted' and issues ZERO fetches
    const preCtrl = new AbortController();
    preCtrl.abort();
    await assert.rejects(
      () => api.fetchJsonWithTimeout('/api/test-fetch?case=pre', { method: 'GET' }, { signal: preCtrl.signal }),
      (err) => err?.code === 'aborted' && err?.name === 'AbortError',
    );
    assert.equal(pendingFetches.length, 0);

    const trackSpySignal = () => {
      const ctrl = new AbortController();
      const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal);
      const origRem = ctrl.signal.removeEventListener.bind(ctrl.signal);
      let adds = 0;
      let removes = 0;
      ctrl.signal.addEventListener = (t, fn, o) => {
        if (t === 'abort') adds += 1;
        return origAdd(t, fn, o);
      };
      ctrl.signal.removeEventListener = (t, fn, o) => {
        if (t === 'abort') removes += 1;
        return origRem(t, fn, o);
      };
      return { ctrl, counts: () => ({ adds, removes }) };
    };

    // 2. Normal resolve cleans up abort listener
    const sResolve = trackSpySignal();
    const pRes = api.fetchJsonWithTimeout('/api/test-fetch?case=ok', { method: 'GET' }, { timeoutMs: 5000, signal: sResolve.ctrl.signal });
    await flushMicrotasks();
    pendingFetches.pop().deferred.resolve({ ok: true, val: 1 });
    await pRes;
    assert.deepEqual(sResolve.counts(), { adds: 1, removes: 1 });

    // 3. Reject cleans up abort listener
    const sReject = trackSpySignal();
    const pRej = api.fetchJsonWithTimeout('/api/test-fetch?case=err', { method: 'GET' }, { timeoutMs: 5000, signal: sReject.ctrl.signal });
    await flushMicrotasks();
    pendingFetches.pop().deferred.reject(new Error('network boom'));
    await assert.rejects(() => pRej, /network boom/);
    assert.deepEqual(sReject.counts(), { adds: 1, removes: 1 });

    // 4. Internal timeout rejects with code === 'timeout' (NOT 'aborted') & cleans up listener
    const sTimeout = trackSpySignal();
    const pTo = api.fetchJsonWithTimeout('/api/test-fetch?case=to', { method: 'GET' }, { timeoutMs: 55, signal: sTimeout.ctrl.signal });
    await assert.rejects(
      () => pTo,
      (err) => err?.code === 'timeout',
    );
    pendingFetches.pop();
    assert.deepEqual(sTimeout.counts(), { adds: 1, removes: 1 });

    // 5. External abort rejects with code === 'aborted' (distinct from 'timeout') & cleans up listener
    const sAbort = trackSpySignal();
    const pExt = api.fetchJsonWithTimeout('/api/test-fetch?case=abort', { method: 'GET' }, { timeoutMs: 5000, signal: sAbort.ctrl.signal });
    await flushMicrotasks();
    sAbort.ctrl.abort();
    await assert.rejects(
      () => pExt,
      (err) => err?.code === 'aborted' && err?.name === 'AbortError',
    );
    pendingFetches.pop();
    assert.deepEqual(sAbort.counts(), { adds: 1, removes: 1 });
  } finally {
    sbFetch.cleanup();
  }

  // Part B: loadMemory recursive openMemoryTopic ctrl non-collision, focus not stuck blank, preserveDraft, #btn-save-mem mutex/new_topic/typing/instant-unlock, & archivedCount===0/sync-throw
  let curWs = '/repo-r1';
  let curConv = 'coord-r1';
  let metaDeferred = null;
  const memGets = [];
  const memPosts = [];
  const archGets = [];
  let archivedCountNow = 2;

  const sb = await bootIssue91AppSandbox({
    workspaceUris: ['/repo-r1'],
    getConversationId: async () => curConv,
    getConversationMetadata: async () => {
      if (metaDeferred) return metaDeferred.promise;
      return { projectId: 'proj-r1' };
    },
    onFetch: async ({ url, init, signal }) => {
      if (url.startsWith('/api/state')) {
        const u = new URL(`http://localhost${url}`);
        if (u.searchParams.get('archivedOnly') === '1') {
          const d = createDeferred();
          archGets.push({ deferred: d, signal });
          return d.promise;
        }
        return {
          ok: true,
          scopeKey: `${curWs}|${curConv}`,
          workspace: curWs,
          coordinator: { conversationId: curConv },
          threads: [],
          archivedCount: archivedCountNow,
          archivedDigest: archivedCountNow ? 'dig-r1' : '0:empty',
          tasks: [],
          stateTasks: [],
          serverInfo: makeServerInfo(),
        };
      }
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) return { ok: true, serverInfo: makeServerInfo() };
      if (url.startsWith('/api/memory_save')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const d = createDeferred();
        memPosts.push({ body, deferred: d });
        return d.promise;
      }
      if (url.startsWith('/api/memory')) {
        const u = new URL(`http://localhost${url}`);
        const d = createDeferred();
        memGets.push({ topic: u.searchParams.get('topic') || '', deferred: d, signal });
        return d.promise;
      }
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api, doc, setHostConversationId } = sb;

    // 1. Focus while topicDataMissing + loadMemory recursive openMemoryTopic keeps child controller & populates empty focused box
    api.setMemoryState({
      currentTab: 'library',
      memoryActiveView: 'topic',
      memoryActiveTopicId: 'topic-focus',
      memoryActiveTopicData: null,
      memoryEditorDirty: false,
      memorySnapshot: { ok: true, content: '# Index', topics: [{ id: 'topic-focus' }] },
    });
    const editorEl = doc.getElementById('mem-editor');
    editorEl.value = '';
    editorEl.focus();
    const pLoadFocus = api.loadMemory({ forceSyncEditor: false });
    await flushMicrotasks();
    const indexGet = memGets.pop();
    indexGet.deferred.resolve({
      ok: true,
      path: '/repo-r1/.agents/rules/project-memory.md',
      content: '# Index',
      topics: [{ id: 'topic-focus' }],
      serverInfo: makeServerInfo(),
    });
    await flushMicrotasks();
    // Recursive openMemoryTopic('topic-focus') must now hold an active controller!
    const topicGet = memGets.pop();
    assert.equal(topicGet.topic, 'topic-focus');
    assert.equal(api.getMemoryState().hasMemoryAbortCtrl, true, 'loadMemory finally must NOT clear child openMemoryTopic controller');
    topicGet.deferred.resolve({
      ok: true,
      topic: { id: 'topic-focus', title: 'Focus Topic', keywords: 'k', summary: 's', content: 'LOADED_EVEN_WHEN_FOCUSED' },
      topics: [{ id: 'topic-focus' }],
      serverInfo: makeServerInfo(),
    });
    await pLoadFocus;
    assert.equal(editorEl.value, 'LOADED_EVEN_WHEN_FOCUSED', 'Empty focused editor must not get stuck blank');

    // 2. preserveDraft when user DID type draft while topic was loading
    api.setMemoryState({
      memoryActiveView: 'topic',
      memoryActiveTopicId: 'topic-focus',
      memoryActiveTopicData: null,
      memoryEditorDirty: true,
    });
    editorEl.value = 'TYPED_WHILE_LOADING';
    editorEl.focus();
    const pLoadDraft = api.loadMemory({ forceSyncEditor: false });
    await flushMicrotasks();
    memGets.pop().deferred.resolve({
      ok: true,
      content: '# Index',
      topics: [{ id: 'topic-focus' }],
      serverInfo: makeServerInfo(),
    });
    await flushMicrotasks();
    memGets.pop().deferred.resolve({
      ok: true,
      topic: { id: 'topic-focus', title: 'Focus Topic', content: 'SERVER_WOULD_OVERWRITE' },
      topics: [{ id: 'topic-focus' }],
      serverInfo: makeServerInfo(),
    });
    await pLoadDraft;
    assert.equal(editorEl.value, 'TYPED_WHILE_LOADING', 'preserveDraft must keep typed content intact when dirty/focused with draft');

    // 3. #btn-save-mem concurrency mutex + typing during save preserves dirty & text
    const saveBtn = doc.getElementById('btn-save-mem');
    api.setMemoryState({
      memoryActiveView: 'topic',
      memoryActiveTopicId: 'topic-focus',
      memoryEditorDirty: true,
      memorySnapshot: { ok: true, content: '# Index', topics: [{ id: 'topic-focus' }] },
    });
    doc.getElementById('mem-topic-id').value = 'topic-focus';
    doc.getElementById('mem-topic-title').value = 'Title v1';
    editorEl.value = 'SAVED_SNAPSHOT_V1';

    saveBtn.click();
    saveBtn.click(); // rapid double click while in flight!
    await flushMicrotasks();
    assert.equal(memPosts.length, 1, '#btn-save-mem concurrency mutex must reject second click while save is in flight');

    // User types more while POST is in flight
    editorEl.value = 'SAVED_SNAPSHOT_V1 + NEW_CHAR';
    doc.getElementById('mem-topic-title').value = 'Title v1 + edit';
    memPosts.pop().deferred.resolve({
      ok: true,
      action: 'save_topic',
      topic: { id: 'topic-focus', title: 'Title v1', content: 'SAVED_SNAPSHOT_V1' },
      memory: { ok: true, content: '# Index', topics: [{ id: 'topic-focus' }] },
      serverInfo: makeServerInfo(),
    });
    await flushMicrotasks();
    assert.equal(api.getMemoryState().memoryEditorDirty, true, 'Typing during save must preserve dirty flag');
    assert.equal(editorEl.value, 'SAVED_SNAPSHOT_V1 + NEW_CHAR', 'Typing during save must not be clobbered');
    assert.equal(doc.getElementById('mem-topic-title').value, 'Title v1 + edit');

    // 4. new_topic changing #mem-topic-id mid syncHostConversationScope blocks POST
    api.openNewMemoryTopic();
    doc.getElementById('mem-topic-id').value = 'draft-new-a';
    editorEl.value = 'Draft A';
    setHostConversationId('conv-new-topic-pause');
    metaDeferred = createDeferred();
    saveBtn.click();
    await flushMicrotasks();
    assert.equal(memPosts.length, 0);
    doc.getElementById('mem-topic-id').value = 'draft-new-b';
    const mRef = metaDeferred;
    metaDeferred = null;
    mRef.resolve({ projectId: 'proj-r1' });
    await flushMicrotasks();
    assert.equal(memPosts.length, 0, 'Changing new_topic ID during syncHostConversationScope must abort save POST');
    assert.equal(saveBtn.disabled, false);

    // 5. Slow POST + resetScopeOnWorkspaceChange IMMEDIATELY unlocks #btn-save-mem, allows immediate save in new ws, and old POST settling does not unlock new save
    api.setMemoryState({
      memoryActiveView: 'index',
      memoryActiveTopicId: '',
      memorySnapshot: { ok: true, content: '# Old', topics: [] },
    });
    editorEl.value = 'SLOW_POST_OLD_WS';
    saveBtn.click();
    await flushMicrotasks();
    assert.equal(memPosts.length, 1);
    const slowOldPost = memPosts.pop();
    assert.equal(saveBtn.disabled, true);
    assert.equal(api.getMemoryState().memorySaveInFlight, true);

    curWs = '/repo-r2';
    api.resetScopeOnWorkspaceChange('/repo-r2');
    assert.equal(saveBtn.disabled, false, 'Workspace switch must IMMEDIATELY unlock #btn-save-mem');
    assert.equal(api.getMemoryState().memorySaveInFlight, false);

    // Start new save in /repo-r2 before slowOldPost fails
    api.setMemoryState({
      memoryActiveView: 'index',
      memorySnapshot: { ok: true, content: '# New', topics: [] },
    });
    editorEl.value = 'SAVE_IN_REPO_R2';
    saveBtn.click();
    await flushMicrotasks();
    assert.equal(memPosts.length, 1);
    const activeNewPost = memPosts.pop();
    assert.equal(saveBtn.disabled, true);

    // Stale old POST rejects now -> must NOT unlock new save in /repo-r2!
    slowOldPost.deferred.reject(new Error('old ws network error'));
    await flushMicrotasks();
    assert.equal(saveBtn.disabled, true, 'Stale save finally must not clobber active save in new workspace');
    assert.equal(api.getMemoryState().memorySaveInFlight, true);
    activeNewPost.deferred.resolve({ ok: true, action: 'save_index', content: 'SAVE_IN_REPO_R2', topics: [], serverInfo: makeServerInfo() });
    await flushMicrotasks();
    assert.equal(saveBtn.disabled, false);
    assert.equal(api.getMemoryState().memorySaveInFlight, false);

    // 6. loadArchivedThreads synchronous throw before/inside try never deadlocks archivedLoadInFlight, and archivedCount===0 aborts in-flight archived load
    api.setThrowOnCaptureUiLang(true);
    await api.loadArchivedThreads({ scopeKey: '/repo-r2|coord-r1', expectedDigest: 'd-sync-err' });
    api.setThrowOnCaptureUiLang(false);
    assert.equal(api.getArchivedState().archivedLoadInFlight, false, 'Sync throw inside loadArchivedThreads must never wedge lock');

    const pArchInFlight = api.loadArchivedThreads({ scopeKey: '/repo-r2|coord-r1', expectedDigest: 'd-live' });
    await flushMicrotasks();
    assert.equal(archGets.length, 1);
    const archReq1 = archGets.pop();
    archivedCountNow = 0;
    api.setArchivedState({ currentTab: 'archived' });
    await api.refreshBoard(true);
    assert.equal(archReq1.signal.aborted, true, 'refreshBoard seeing archivedCount === 0 must abort in-flight archived load');
    assert.equal(api.getArchivedState().archivedLoadInFlight, false);
    archReq1.deferred.resolve({ ok: true, archivedThreads: [], serverInfo: makeServerInfo() });
    await pArchInFlight;

    // Also switchBoardTab('archived') when lastSnap.archivedCount === 0 aborts in-flight archived load
    api.setArchivedState({
      currentTab: 'threads',
      cachedArchivedLoaded: false,
      lastSnap: { ok: true, scopeKey: '/repo-r2|coord-r1', archivedCount: 2, archivedDigest: 'dig-2', threads: [], tasks: [], stateTasks: [] },
    });
    const pArch2 = api.loadArchivedThreads({ scopeKey: '/repo-r2|coord-r1', expectedDigest: 'dig-2' });
    await flushMicrotasks();
    const archReq2 = archGets.pop();
    api.setArchivedState({
      lastSnap: { ok: true, scopeKey: '/repo-r2|coord-r1', archivedCount: 0, archivedDigest: '0:empty', threads: [], tasks: [], stateTasks: [] },
    });
    api.switchBoardTab('archived');
    assert.equal(archReq2.signal.aborted, true, 'switchBoardTab(archived) with archivedCount === 0 must abort in-flight archived load');
    assert.equal(api.getArchivedState().archivedLoadInFlight, false);
    await pArch2;
  } finally {
    sb.cleanup();
  }
});

test('Issue #91 R2 P2: workspace-less onConversationChange preserves dirty draft on same-board switch & force-syncs focused editor on cross-project switch', async () => {
  let memContent = 'SERVER_SAME_BOARD_INDEX';
  let curCoord = 'conv-coord-same';
  let curScopeKey = 'project:p-same';
  const sb = await bootIssue91AppSandbox({
    workspaceUris: [''],
    initialConversationId: 'conv-coord-same',
    onFetch: async ({ url }) => {
      if (url.startsWith('/api/state')) {
        return {
          ok: true,
          scopeKey: curScopeKey,
          scopeKind: 'project',
          workspace: '',
          coordinator: { conversationId: curCoord },
          threads: [
            { threadId: 'thr-same-1', conversationId: 'conv-worker-same', archived: false },
          ],
          archivedCount: 0,
          tasks: [],
          stateTasks: [],
          serverInfo: makeServerInfo(),
        };
      }
      if (url.startsWith('/api/models') || url.startsWith('/api/update')) {
        return { ok: true, serverInfo: makeServerInfo() };
      }
      if (url.startsWith('/api/memory')) {
        return {
          ok: true,
          path: '/state/memories/project_p-same.md',
          content: memContent,
          topics: [],
          budget: { overBudget: false, lines: 2, bytes: 32 },
          serverInfo: makeServerInfo(),
        };
      }
      return { ok: true, serverInfo: makeServerInfo() };
    },
  });

  try {
    const { api, doc, triggerConversationChange } = sb;
    const editorEl = doc.getElementById('mem-editor');

    // Switch to library tab and compose a dirty draft on the active same-board project
    api.setMemoryState({
      currentTab: 'library',
      memoryActiveView: 'index',
      memoryEditorDirty: true,
      memorySnapshot: { ok: true, content: 'SERVER_SAME_BOARD_INDEX', topics: [] },
    });
    editorEl.value = 'UNSAVED_SAME_BOARD_DRAFT';
    editorEl.focus();

    // 1. Same-board conversation switch (belongsToCurrentBoard === true) bumps scopeEpoch, NOT memoryScopeResetSeq -> draft MUST survive!
    triggerConversationChange('conv-worker-same');
    await flushMicrotasks(12);
    assert.equal(editorEl.value, 'UNSAVED_SAME_BOARD_DRAFT', 'Same-board conversation switch must preserve dirty draft');
    assert.equal(api.getMemoryState().memoryEditorDirty, true);

    // 2. Cross-project conversation switch (!belongsToCurrentBoard) bumps memoryScopeResetSeq -> forceSyncEditor overwrites even while focused!
    memContent = 'FOREIGN_PROJECT_INDEX';
    curCoord = 'conv-foreign-coord';
    curScopeKey = 'project:p-foreign';
    editorEl.value = 'OLD_PROJECT_STALE_DRAFT';
    editorEl.focus();
    api.setMemoryState({ memoryEditorDirty: true });

    triggerConversationChange('conv-foreign-conv');
    await flushMicrotasks(12);
    assert.equal(editorEl.value, 'FOREIGN_PROJECT_INDEX', 'Cross-project conversation switch must force-sync focused editor');
    assert.equal(api.getMemoryState().memoryEditorDirty, false);
  } finally {
    sb.cleanup();
  }
});
