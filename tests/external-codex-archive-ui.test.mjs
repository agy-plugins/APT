import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { closeStoreDb, openStoreDb, writeRegistrySnapshotToDb } from '../lib/db.mjs';

const WORKTREE_ROOT = join(import.meta.dirname, '..');
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  if (s < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  if (e < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

/**
 * Lightweight self-contained DOM implementation supporting capture/bubble,
 * closest, querySelector/All, insertAdjacentHTML, and mutation counters.
 */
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
      this._innerHTMLWrites = 0;
      this._listenerAddCount = 0;
      this._lastRawHtml = '';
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
      this._attrs.set('class', this._className);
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
      this._innerHTMLWrites += 1;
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
      if (this.disabled) attrParts.push('disabled');
      for (const [k, v] of this._attrs.entries()) {
        if (k === 'id' || k === 'class' || k === 'open' || k === 'hidden' || k === 'disabled') continue;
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
      if (newNode.nodeType === 11) {
        const list = [...newNode.children];
        newNode.children = [];
        let cursor = idx;
        for (const ch of list) {
          if (ch.parentNode && typeof ch.parentNode._removeChild === 'function') {
            ch.parentNode._removeChild(ch);
          }
          ch.parentNode = this;
          this.children.splice(cursor, 0, ch);
          cursor += 1;
        }
        return newNode;
      }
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
      const list = this.querySelectorAll(selector);
      return list[0] || null;
    }
    addEventListener(type, fn, capture = false) {
      this._listenerAddCount += 1;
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
      if (!selfClose) {
        stack.push(el);
      }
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
    activeElement: null,
    documentElement: docEl,
    body: bodyEl,
    _docListeners: [],
    createElement: (tag) => new MockElement(tag, doc),
    createDocumentFragment: () => new MockFragment(),
    getElementById: (id) => {
      if (!id) return null;
      const walked = bodyEl.querySelector(`#${id}`);
      if (walked) return walked;
      if (!elementsById.has(id)) {
        const tag = id.startsWith('btn-') ? 'button' : id.startsWith('f-model') || id.startsWith('f-tier') ? 'select' : id.includes('input') || id === 'f-prompt' ? 'textarea' : 'div';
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

  return { doc };
}

function bootFullAppSandbox({
  fetchHandler,
  workspaceUris = ['/repo-a'],
  conversationId = 'coord-a',
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc } = createMiniDom({ initialLocale: 'en', initialHtml: htmlSrc });

  let wsListener = null;
  let convListener = null;
  const activeIntervals = new Set();

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_UI_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    refreshBoard,\n` +
      `    applyLocale,\n` +
      `    inspectServerInfo,\n` +
      `    supportsExternalCodexArchive,\n` +
      `    switchBoardTab,\n` +
      `    setArchivedSubtab,\n` +
      `    renderExternalCodexSection,\n` +
      `    loadExternalCodexSessions,\n` +
      `    openExternalCodexSessionDrawer,\n` +
      `    refreshOpenExternalCodexSession,\n` +
      `    closeThreadDrawer,\n` +
      `    getState: () => ({\n` +
      `      scopeEpoch,\n` +
      `      curLocale,\n` +
      `      currentTab,\n` +
      `      archivedSubtab,\n` +
      `      externalCodexExpanded,\n` +
      `      externalCodexView,\n` +
      `      externalCodexLoaded,\n` +
      `      externalCodexArchivedLoaded,\n` +
      `      externalCodexSessions,\n` +
      `      externalCodexArchivedSessions,\n` +
      `      externalCodexActiveCount,\n` +
      `      externalCodexArchivedCount,\n` +
      `      externalCodexArchiveMutationInFlight,\n` +
      `      externalCodexMutationToken,\n` +
      `      externalCodexBusySessionIds: [...externalCodexBusySessionIds],\n` +
      `      openExternalCodexSessionId,\n` +
      `      openExternalCodexSessionObj,\n` +
      `      openExternalCodexStamp,\n` +
      `      activeModalCtx,\n` +
      `      lastRenderedItems,\n` +
      `    }),\n` +
      `  };\n})();\n`,
  );

  const sandbox = {
    window: {
      location: { search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', display: 'block' }),
      sidecar: {
        getWorkspaceUris: async () => workspaceUris,
        getConversationId: async () => conversationId,
        onWorkspaceChange: (fn) => {
          wsListener = fn;
        },
        onConversationChange: (fn) => {
          convListener = fn;
        },
      },
      marked: { parse: (md) => `<p>${md}</p>`, use: () => {} },
      DOMPurify: { sanitize: (h) => h },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    },
    document: doc,
    location: { search: '' },
    navigator: { clipboard: { writeText: async () => {} }, language: 'en-US' },
    getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', display: 'block' }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CSS: { escape: (s) => String(s) },
    fetch: fetchHandler,
    Date,
    AbortController,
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
      const id = setInterval(fn, ms);
      if (typeof id?.unref === 'function') id.unref();
      activeIntervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      activeIntervals.delete(id);
      clearInterval(id);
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
  return {
    doc,
    hooks: sandbox.__PT_UI_HOOKS,
    emitWorkspaceChange: (uris) => wsListener && wsListener(uris),
    emitConversationChange: (cid) => convListener && convListener(cid),
    cleanup: () => {
      for (const id of activeIntervals) clearInterval(id);
      activeIntervals.clear();
    },
  };
}

test('Issue #36 Part 3 static contracts: HTML/CSS anchors, write-API safety, 3-locale I18N, zero U+00B7, zero native dialogs, strict LF', () => {
  const htmlSrc = readLf(HTML_PATH);
  const cssSrc = readLf(CSS_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const selfRaw = readFileSync(new URL(import.meta.url), 'utf8');

  assert.equal(selfRaw.includes('\r\n'), false, 'external-codex-archive-ui.test.mjs must use strict LF');
  assert.equal(selfRaw.includes('\u00B7'), false, 'test file must contain zero U+00B7');
  assert.equal(appSrc.includes('\u00B7'), false, 'app.js must contain zero U+00B7');
  assert.equal(cssSrc.includes('\u00B7'), false, 'theme.css must contain zero U+00B7');

  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 30;/);
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);
  assert.match(appSrc, /\[elToast,\s*elSettingsToast\]/);

  // HTML anchors & CSS contracts
  assert.ok(htmlSrc.includes('id="btn-ext-archive-cur"'));
  assert.match(cssSrc, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);/);
  for (const cls of [
    '.ext-readonly-badge.is-local-archive',
    '.ext-archived-badge',
    '.ext-missing-badge',
    '.ext-codex-subbar',
    '.ext-codex-view-seg',
    '.ext-codex-seg-cnt',
    '.ext-codex-batch-archive-btn',
    '.row-act.act-ext-archive',
    '.row-act.act-ext-unarchive',
  ]) {
    assert.ok(cssSrc.includes(cls), `Missing ${cls} in sidecars/threads/theme.css`);
  }

  // Write-API discipline on external session archive/unarchive calls (unified rev 30 + legacy fallback)
  assert.match(
    appSrc,
    /const routeUrl = useHub \? '\/api\/external_session_archive' : '\/api\/external_codex_archive';[\s\S]{0,400}?const expectedAction = useHub \? 'external_session_archive' : 'external_codex_archive';[\s\S]{0,400}?postApi\(\s*routeUrl\s*,\s*''\s*,\s*buildScopePayload\([^)]*\{\s*stripUnmatchedHostConv:\s*true\s*\}\s*\)\s*,\s*\{\s*timeoutMs:\s*0\s*,\s*allowGetFallback:\s*false\s*,\s*expectServerInfo:\s*true\s*\}/,
  );
  assert.match(
    appSrc,
    /const routeUrl = useHub \? '\/api\/external_session_unarchive' : '\/api\/external_codex_unarchive';[\s\S]{0,400}?const expectedAction = useHub \? 'external_session_unarchive' : 'external_codex_unarchive';[\s\S]{0,400}?postApi\(\s*routeUrl\s*,\s*''\s*,\s*buildScopePayload\([^)]*\{\s*stripUnmatchedHostConv:\s*true\s*\}\s*\)\s*,\s*\{\s*timeoutMs:\s*0\s*,\s*allowGetFallback:\s*false\s*,\s*expectServerInfo:\s*true\s*\}/,
  );
  assert.match(appSrc, /res\.action !== expectedAction/);

  // 3-locale I18N completeness and zero U+00B7
  const i18nSrc = sliceBetween(appSrc, 'const I18N = {', 'let curLocale =');
  const ctx = { String, Number, Math };
  vm.runInNewContext(`${i18nSrc}; this.I18N = I18N;`, ctx);
  const strKeys = [
    'extCodexLocalArchiveBadge',
    'extCodexLocalArchiveBadgeTip',
    'extCodexViewActive',
    'extCodexViewArchived',
    'extCodexArchivedBadge',
    'extCodexArchivedLoading',
    'extCodexArchivedEmpty',
    'extCodexMissingOnDiskBadge',
    'extCodexMissingOnDiskTip',
    'extCodexArchiveBtn',
    'extCodexArchiveBtnTip',
    'extCodexBatchArchiveTip',
    'extCodexUnarchiveBtn',
    'extCodexUnarchiveBtnTip',
    'extCodexBatchUnarchiveTip',
    'extCodexArchiveModalTitleSingle',
    'extCodexArchiveModalTitleBatch',
    'extCodexLocalArchivePill',
    'extCodexArchiveModalNotice',
    'extCodexArchiveModalConfirmSingle',
    'extCodexArchiveSuccessSingleToast',
    'extCodexUnarchiveSuccessSingleToast',
    'extCodexArchiveErrToast',
    'extCodexUnarchiveErrToast',
    'extCodexArchiveUnsupportedErr',
    'extCodexMetaLocalArchiveNotice',
  ];
  const fnKeys = [
    ['extCodexBatchArchiveBtn', [5]],
    ['extCodexBatchArchiveBtn', [500, 782]],
    ['extCodexBatchArchiveCappedTip', [500, 782]],
    ['extCodexBatchUnarchiveBtn', [3]],
    ['extCodexBatchUnarchiveBtn', [500, 782]],
    ['extCodexBatchUnarchiveCappedTip', [500, 782]],
    ['extCodexArchiveModalHeadlineBatch', [5]],
    ['extCodexArchiveModalHeadlineBatch', [500, 782]],
    ['extCodexArchiveModalConfirmBatch', [5]],
    ['extCodexArchiveModalConfirmBatch', [500, 782]],
    ['extCodexArchiveModalOverflow', [4]],
    ['extCodexArchiveSuccessBatchToast', [5]],
    ['extCodexArchiveSuccessBatchToast', [500, 282]],
    ['extCodexUnarchiveSuccessBatchToast', [3]],
    ['extCodexUnarchiveSuccessBatchToast', [500, 282]],
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = ctx.I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const k of strKeys) {
      assert.equal(typeof dict[k], 'string', `Missing string ${loc}.${k}`);
      assert.ok(dict[k].length > 0, `Empty string ${loc}.${k}`);
      assert.equal(dict[k].includes('\u00B7'), false, `U+00B7 found in ${loc}.${k}`);
    }
    for (const [k, args] of fnKeys) {
      assert.equal(typeof dict[k], 'function', `Missing function ${loc}.${k}`);
      const rendered = dict[k](...args);
      assert.equal(typeof rendered, 'string');
      assert.ok(rendered.length > 0);
      assert.equal(rendered.includes('\u00B7'), false, `U+00B7 found in ${loc}.${k}(...)`);
    }
    // Single-arg backward compatibility & capped batch copy assertions
    assert.equal(dict.extCodexBatchArchiveBtn(500), dict.extCodexBatchArchiveBtn(500, 500));
    assert.equal(dict.extCodexBatchUnarchiveBtn(500), dict.extCodexBatchUnarchiveBtn(500, 500));
    assert.equal(dict.extCodexArchiveModalConfirmBatch(500), dict.extCodexArchiveModalConfirmBatch(500, 500));
    assert.equal(dict.extCodexArchiveModalHeadlineBatch(500), dict.extCodexArchiveModalHeadlineBatch(500, 500));
    assert.equal(dict.extCodexArchiveSuccessBatchToast(500), dict.extCodexArchiveSuccessBatchToast(500, 0));
    assert.equal(dict.extCodexUnarchiveSuccessBatchToast(500), dict.extCodexUnarchiveSuccessBatchToast(500, 0));
    assert.ok(dict.extCodexBatchArchiveBtn(500, 782).includes('500/782'));
    assert.ok(dict.extCodexBatchUnarchiveBtn(500, 782).includes('500/782'));
    assert.ok(dict.extCodexArchiveModalHeadlineBatch(500, 782).includes('500'));
    assert.ok(dict.extCodexArchiveModalHeadlineBatch(500, 782).includes('782'));
    assert.ok(dict.extCodexArchiveModalHeadlineBatch(500, 782).includes('282'));
    assert.ok(dict.extCodexArchiveSuccessBatchToast(500, 282).includes('500'));
    assert.ok(dict.extCodexArchiveSuccessBatchToast(500, 282).includes('282'));
    assert.ok(dict.extCodexUnarchiveSuccessBatchToast(500, 282).includes('500'));
    assert.ok(dict.extCodexUnarchiveSuccessBatchToast(500, 282).includes('282'));
  }
  assert.equal(ctx.I18N.en.extCodexBatchArchiveBtn(500, 782), 'Archive (500/782)');
  assert.equal(ctx.I18N['zh-CN'].extCodexBatchArchiveBtn(500, 782), '批量归档 (500/782)');
  assert.equal(ctx.I18N['zh-TW'].extCodexBatchArchiveBtn(500, 782), '批次歸檔 (500/782)');
  assert.equal(ctx.I18N.en.extCodexBatchUnarchiveBtn(500, 782), 'Restore (500/782)');
  assert.equal(ctx.I18N['zh-CN'].extCodexBatchUnarchiveBtn(500, 782), '恢复 (500/782)');
  assert.equal(ctx.I18N['zh-TW'].extCodexBatchUnarchiveBtn(500, 782), '復原 (500/782)');
  assert.equal(ctx.I18N.en.extCodexArchiveModalConfirmBatch(500, 782), 'Archive First 500');
  assert.equal(ctx.I18N['zh-CN'].extCodexArchiveModalConfirmBatch(500, 782), '确认归档前 500 个');
  assert.equal(ctx.I18N['zh-TW'].extCodexArchiveModalConfirmBatch(500, 782), '確認歸檔前 500 個');
});

test('Issue #36 Part 3 Frontend VM: capability badge upgrade, lazy includeArchived=1, #pt-modal archive/batch/restore, stamp short-circuit, and scopeEpoch race isolation', async () => {
  const sid1 = '019a0000-1111-7000-8000-000000000101';
  const sid2 = '019a0000-1111-7000-8000-000000000102';
  const sid3 = '019a0000-1111-7000-8000-000000000103';
  const sidArchivedInit = '019a0000-1111-7000-8000-000000000104';
  const sidMissingDisk = '019a0000-1111-7000-8000-000000000105';

  let capabilities = ['codex_engine', 'external_codex_sessions'];
  const activePool = [
    {
      sessionId: sid1,
      title: 'Fix auth redirect loop',
      cwd: '/repo-a',
      branch: 'feat/auth',
      matchedVia: 'repo',
      updatedAt: '2026-11-30T07:00:00Z',
    },
    {
      sessionId: sid2,
      title: 'Add metrics exporter',
      cwd: '/repo-a/.worktrees/wt-metrics',
      branch: 'feat/metrics',
      matchedVia: 'worktree',
      updatedAt: '2026-11-30T06:00:00Z',
    },
    {
      sessionId: sid3,
      title: 'Tune cache eviction',
      cwd: '/repo-a',
      branch: 'perf/cache',
      matchedVia: 'repo',
      updatedAt: '2026-11-30T05:00:00Z',
    },
  ];
  const archivedPool = [
    {
      sessionId: sidArchivedInit,
      title: 'Prior archived session',
      cwd: '/repo-a',
      branch: 'old/branch',
      matchedVia: 'repo',
      updatedAt: '2026-11-29T10:00:00Z',
      archived: true,
      archivedAt: '2026-11-29T12:00:00Z',
      missingOnDisk: false,
    },
    {
      sessionId: sidMissingDisk,
      title: 'Deleted rollout snapshot',
      cwd: '/repo-a',
      branch: 'old/deleted',
      matchedVia: 'repo',
      updatedAt: '2026-11-28T10:00:00Z',
      archived: true,
      archivedAt: '2026-11-28T12:00:00Z',
      missingOnDisk: true,
    },
  ];

  const requests = [];
  let nextArchiveOverride = null;
  let nextArchiveDeferred = null;
  let nextUnarchiveDeferred = null;
  let detailStampMode = 'full';
  let currentStamp = '1000:512:full';
  let detailArchivedFlag = false;

  const makeJsonRes = (obj, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  });

  const fetchHandler = async (rawUrl, opts = {}) => {
    const url = String(rawUrl || '');
    const method = String(opts.method || 'GET').toUpperCase();
    const bodyObj = opts.body ? JSON.parse(opts.body) : null;
    requests.push({ url, method, body: bodyObj, opts });

    const serverInfo = {
      startedVersion: '2.0.1',
      diskVersion: '2.0.1',
      apiRevision: 20,
      capabilities: [...capabilities],
    };

    if (url.startsWith('/api/state')) {
      return makeJsonRes({
        ok: true,
        scopeKey: bodyObj?.workspace || (url.includes('repo-b') ? '/repo-b' : '/repo-a'),
        scopeKind: 'workspace',
        workspacePath: url.includes('repo-b') ? '/repo-b' : '/repo-a',
        workspaceName: url.includes('repo-b') ? 'repo-b' : 'repo-a',
        hasGitRepo: true,
        locale: 'en',
        coordinator: { conversationId: 'coord-a', title: 'Coordinator', runState: 'RUN_STATE_IDLE' },
        threads: [],
        archivedCount: 0,
        archivedDigest: '0:',
        decisions: [],
        serverInfo,
      });
    }
    if (url.startsWith('/api/models')) {
      return makeJsonRes({ ok: true, locale: 'en', models: [], serverInfo });
    }
    if (url.startsWith('/api/settings')) {
      return makeJsonRes({ ok: true, scopeKey: '/repo-a', settings: { defaults: {}, projects: {} }, effective: {}, serverInfo });
    }
    if (url.startsWith('/api/plugin_update')) {
      return makeJsonRes({ ok: true, supported: true, channel: 'stable', serverInfo });
    }
    if (url.startsWith('/api/codex_probe')) {
      return makeJsonRes({ ok: true, installed: false, loginStatus: { loggedIn: false }, serverInfo });
    }
    if (url.startsWith('/api/external_codex_sessions')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const includeArchived = qs.get('includeArchived') === '1';
      return makeJsonRes({
        ok: true,
        scoped: true,
        hasGitRepo: true,
        scopeKey: '/repo-a',
        view: 'active',
        sessions: activePool.map((x) => ({ ...x, archived: false, archivedAt: '' })),
        ...(includeArchived ? { archivedSessions: archivedPool.map((x) => ({ ...x })) } : {}),
        activeCount: activePool.length,
        archivedCount: archivedPool.length,
        totalCount: activePool.length + archivedPool.length,
        locale: 'en',
        serverInfo,
      });
    }
    if (url.startsWith('/api/external_codex_session_detail')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const clientStamp = qs.get('stamp') || '';
      if (detailStampMode === 'unchanged' && clientStamp && clientStamp === currentStamp) {
        return makeJsonRes({
          ok: true,
          unchanged: true,
          stamp: currentStamp,
          indexHit: true,
          archived: detailArchivedFlag,
          archivedAt: detailArchivedFlag ? '2026-11-30T07:30:00Z' : '',
          scopeKey: '/repo-a',
          locale: 'en',
          serverInfo,
        });
      }
      return makeJsonRes({
        ok: true,
        unchanged: false,
        stamp: currentStamp,
        indexHit: true,
        archived: detailArchivedFlag,
        archivedAt: detailArchivedFlag ? '2026-11-30T07:30:00Z' : '',
        session: {
          sessionId: sid1,
          title: 'Fix auth redirect loop',
          cwd: '/repo-a',
          branch: 'feat/auth',
          matchedVia: 'repo',
          archived: detailArchivedFlag,
          archivedAt: detailArchivedFlag ? '2026-11-30T07:30:00Z' : '',
          truncated: false,
          fileSize: 512,
        },
        items: [
          { id: 'u1', kind: 'user', text: 'Investigate redirect loop' },
          { id: 'a1', kind: 'assistant', text: 'Found stale cookie check.', showFooter: true, createdAt: '2026-11-30T07:00:00Z' },
        ],
        locale: 'en',
        serverInfo,
      });
    }
    if (url === '/api/external_codex_archive') {
      if (nextArchiveDeferred) {
        return await nextArchiveDeferred();
      }
      if (nextArchiveOverride) {
        const out = nextArchiveOverride;
        nextArchiveOverride = null;
        return makeJsonRes({ ...out, serverInfo });
      }
      const reqIds = Array.isArray(bodyObj?.sessionIds)
        ? bodyObj.sessionIds
        : bodyObj?.sessionId
          ? [bodyObj.sessionId]
          : [];
      const archivedAll = [];
      const newlyArchived = [];
      const alreadyArchived = [];
      for (const id of reqIds) {
        const idx = activePool.findIndex((x) => x.sessionId === id);
        if (idx >= 0) {
          const [removed] = activePool.splice(idx, 1);
          archivedPool.unshift({
            ...removed,
            archived: true,
            archivedAt: '2026-11-30T07:30:00Z',
            missingOnDisk: false,
          });
          archivedAll.push(id);
          newlyArchived.push(id);
        } else if (archivedPool.some((x) => x.sessionId === id)) {
          archivedAll.push(id);
          alreadyArchived.push(id);
        }
      }
      return makeJsonRes({
        ok: true,
        action: 'external_codex_archive',
        scopeKey: '/repo-a',
        archivedIds: archivedAll,
        newlyArchivedIds: newlyArchived,
        alreadyArchivedIds: alreadyArchived,
        archivedCount: archivedPool.length,
        archivedAt: '2026-11-30T07:30:00Z',
        locale: 'en',
        serverInfo,
      });
    }
    if (url === '/api/external_codex_unarchive') {
      if (nextUnarchiveDeferred) {
        return await nextUnarchiveDeferred();
      }
      const reqIds = Array.isArray(bodyObj?.sessionIds)
        ? bodyObj.sessionIds
        : bodyObj?.sessionId
          ? [bodyObj.sessionId]
          : [];
      const restoredAll = [];
      const newlyRestored = [];
      const alreadyRestored = [];
      for (const id of reqIds) {
        const idx = archivedPool.findIndex((x) => x.sessionId === id);
        if (idx >= 0) {
          const [removed] = archivedPool.splice(idx, 1);
          if (!removed.missingOnDisk) {
            activePool.push({ ...removed, archived: false, archivedAt: '' });
          }
          restoredAll.push(id);
          newlyRestored.push(id);
        } else if (activePool.some((x) => x.sessionId === id)) {
          restoredAll.push(id);
          alreadyRestored.push(id);
        }
      }
      return makeJsonRes({
        ok: true,
        action: 'external_codex_unarchive',
        scopeKey: '/repo-a',
        unarchivedIds: restoredAll,
        newlyUnarchivedIds: newlyRestored,
        alreadyUnarchivedIds: alreadyRestored,
        archivedCount: archivedPool.length,
        locale: 'en',
        serverInfo,
      });
    }
    return makeJsonRes({ ok: true, serverInfo });
  };

  // Use a non-matching host conversationId ('conv-foreign-worker') to verify stripUnmatchedHostConv=true!
  const app = bootFullAppSandbox({
    fetchHandler,
    workspaceUris: ['/repo-a'],
    conversationId: 'conv-foreign-worker',
  });
  try {
    await app.hooks.startPromise;
    const { doc, hooks } = app;
    const extSec = doc.getElementById('external-codex-section');
    const archSubtabs = doc.getElementById('archived-subtabs');
    const btnSubThreads = doc.getElementById('btn-archived-subtab-threads');
    const btnSubExt = doc.getElementById('btn-archived-subtab-ext');
    const modalBackdrop = doc.getElementById('pt-modal-backdrop');
    const modalConfirm = doc.getElementById('pt-modal-confirm');
    const modalWarn = doc.getElementById('pt-modal-warn');
    const modalErr = doc.getElementById('pt-modal-err');
    const modalBatchList = doc.getElementById('pt-modal-batch-list');
    const boardToast = doc.getElementById('toast');
    const threadToast = doc.getElementById('thread-toast');

    // 1. Main Threads tab stays completely clean; Archived -> Archived Threads stays lazy with ZERO external fetches
    assert.equal(Boolean(doc.getElementById('threads-pane').querySelector('#external-codex-section')), false);
    assert.equal(Boolean(doc.getElementById('archived-pane').querySelector('#external-codex-section')), true);
    assert.equal(extSec.hidden, true);
    assert.equal(hooks.getState().currentTab, 'threads');
    assert.equal(hooks.getState().archivedSubtab, 'threads');
    assert.equal(hooks.getState().externalCodexExpanded, false);

    doc.getElementById('tab-archived').click();
    assert.equal(hooks.getState().currentTab, 'archived');
    assert.equal(hooks.getState().archivedSubtab, 'threads');
    assert.equal(archSubtabs.hidden, false);
    assert.equal(extSec.hidden, true);
    assert.equal(
      requests.some((r) => r.url.startsWith('/api/external_codex_sessions')),
      false,
      'Threads tab and Archived->Threads subtab must trigger ZERO /api/external_codex_sessions scans',
    );

    // Legacy backend without 'external_codex_archive': switching to External Codex subtab auto-expands, shows Read-only badge and zero write buttons
    btnSubExt.click();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(hooks.getState().archivedSubtab, 'external_codex');
    assert.equal(hooks.getState().externalCodexExpanded, true);
    assert.equal(extSec.hidden, false);
    assert.equal(doc.getElementById('archived-card').hidden, true);
    assert.equal(doc.getElementById('archived-empty').hidden, true);
    assert.equal(doc.getElementById('archived-tasks-section').hidden, true);
    assert.equal(extSec._listenerAddCount, 1, 'Must bind exactly 1 delegated click listener on #external-codex-section');
    assert.ok(extSec.innerHTML.includes('Read-only'), 'Legacy backend shows Read-only badge');
    assert.equal(Boolean(extSec.querySelector('#btn-ext-codex-batch-archive')), false);
    assert.equal(Boolean(extSec.querySelector('.ext-codex-subbar')), false);
    assert.equal(extSec.querySelectorAll('button[data-action="ext-archive"]').length, 0);

    // Initial expand must NOT include includeArchived=1
    const listReq1 = requests.find((r) => r.url.startsWith('/api/external_codex_sessions'));
    assert.ok(listReq1);
    assert.equal(listReq1.url.includes('includeArchived=1'), false, 'Default active scan must avoid archived payload');
    assert.equal(new URLSearchParams(listReq1.url.split('?')[1]).get('conversationId'), '', 'stripUnmatchedHostConv must clear unmatched host conversationId');

    // 2. Dynamic capability upgrade via inspectServerInfo -> upgrades badge to 'Local archive' and reveals write UI without full header tear-down
    capabilities = ['codex_engine', 'external_codex_sessions', 'external_codex_archive'];
    await hooks.refreshBoard(true);
    await new Promise((r) => setTimeout(r, 15));

    const badgeEl = extSec.querySelector('.ext-readonly-badge');
    assert.equal(badgeEl.textContent, 'Local archive');
    assert.ok(badgeEl.classList.contains('is-local-archive'));
    assert.ok(badgeEl.title.includes('~/.codex/'));
    const hdrEl = extSec.querySelector('.ext-codex-hdr');
    assert.ok(hdrEl);

    const batchArchBtn = extSec.querySelector('#btn-ext-codex-batch-archive');
    assert.ok(batchArchBtn && !batchArchBtn.hidden);
    assert.ok(batchArchBtn.textContent.includes('3'));
    assert.equal(extSec.querySelectorAll('button[data-action="ext-archive"]').length, 3);
    const archViewTabBtn = extSec.querySelector('#btn-ext-codex-view-archived');
    assert.ok(archViewTabBtn);
    assert.ok(archViewTabBtn.textContent.includes('2'), 'Archived badge shows count from initial active response without fetching archived list yet');
    assert.equal(
      requests.some(
        (r) => r.url.startsWith('/api/external_codex_sessions') && r.url.includes('includeArchived=1'),
      ),
      false,
      'Must remain zero archived payload until user clicks Archived view tab',
    );

    // Check zh-CN badge, title & subtabs upgrade cleanly
    hooks.applyLocale('zh-CN');
    hooks.renderExternalCodexSection();
    assert.equal(extSec.querySelector('.ext-readonly-badge').textContent, '仅本地归档');
    assert.equal(doc.getElementById('lbl-archived-subtab-threads').textContent, '已归档线程');
    assert.equal(doc.getElementById('lbl-archived-subtab-ext').textContent, '外部 Codex');
    assert.equal(extSec.querySelector('.ext-codex-hdr'), hdrEl, 'Header element preserved across locale/state updates');
    hooks.applyLocale('en');
    hooks.renderExternalCodexSection();
    assert.equal(doc.getElementById('lbl-archived-subtab-threads').textContent, 'Archived Threads');

    // 3. Single archive via #external-codex-section delegation + #pt-modal + res.action enforcement
    const archBtn1 = extSec.querySelector(`button[data-action="ext-archive"][data-sid="${sid1}"]`);
    assert.ok(archBtn1);
    archBtn1.click();
    assert.equal(modalBackdrop.hidden, false, 'Clicking Archive opens #pt-modal');
    assert.ok(modalWarn.textContent.includes('~/.codex/'), 'Modal warns ~/.codex/ files are never modified');
    assert.equal(modalBatchList.hidden, true);

    // Simulate backend returning wrong action -> rejected fail-closed without removing card
    nextArchiveOverride = { ok: true, action: 'wrong_action' };
    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(modalBackdrop.hidden, false, 'Mismatched res.action must keep modal open and abort state mutation');
    assert.equal(modalErr.hidden, false);
    assert.equal(hooks.getState().externalCodexSessions.length, 3);

    // Now confirm real archive -> verifies POST payload, zero fallback, action check, and isolated counters
    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 20));
    const archReq1 = requests.filter((r) => r.url === '/api/external_codex_archive').at(-1);
    assert.ok(archReq1);
    assert.equal(archReq1.method, 'POST');
    assert.equal(archReq1.body.sessionId, sid1);
    assert.equal(archReq1.body.conversationId, '', 'stripUnmatchedHostConv must strip mismatched host conversationId on POST');
    assert.equal(modalBackdrop.hidden, true);
    assert.deepEqual(
      Array.from(hooks.getState().externalCodexSessions, (x) => x.sessionId),
      [sid2, sid3],
    );
    assert.equal(hooks.getState().externalCodexArchivedCount, 3);
    assert.equal(doc.getElementById('cnt-archived').textContent, '', 'Managed #cnt-archived must stay isolated');
    assert.ok(boardToast.textContent.includes('Archived locally'));

    // 4. Switch to Archived subview -> lazy fetches includeArchived=1 once, displays missingOnDisk badge, supports single & batch restore
    extSec.querySelector('#btn-ext-codex-view-archived').click();
    await new Promise((r) => setTimeout(r, 20));
    const lazyArchReqs = requests.filter(
      (r) => r.url.startsWith('/api/external_codex_sessions') && r.url.includes('includeArchived=1'),
    );
    assert.equal(lazyArchReqs.length, 1, 'Clicking Archived view triggers lazy includeArchived=1 request');
    assert.equal(hooks.getState().externalCodexView, 'archived');
    assert.equal(extSec.querySelectorAll('.ext-codex-card').length, 3);

    // Verify missingOnDisk card disables preview but allows Restore
    const missingCard = extSec.querySelector(`.ext-codex-card[data-ext-sid="${sidMissingDisk}"]`);
    assert.ok(missingCard);
    assert.ok(missingCard.querySelector('.ext-missing-badge'));
    assert.equal(missingCard.querySelector('button[data-action="ext-preview"]').disabled, true);
    const missingRestoreBtn = missingCard.querySelector('button[data-action="ext-unarchive"]');
    assert.ok(missingRestoreBtn && !missingRestoreBtn.disabled);

    // Single restore sid1 -> returns to active list
    extSec.querySelector(`button[data-action="ext-unarchive"][data-sid="${sid1}"]`).click();
    await new Promise((r) => setTimeout(r, 20));
    const unarchReq1 = requests.filter((r) => r.url === '/api/external_codex_unarchive').at(-1);
    assert.equal(unarchReq1.body.sessionId, sid1);
    assert.equal(unarchReq1.body.conversationId, '');
    assert.equal(hooks.getState().externalCodexSessions.some((x) => x.sessionId === sid1), true);
    assert.equal(hooks.getState().externalCodexArchivedCount, 2);

    // Batch restore remaining archived sessions (sidArchivedInit + sidMissingDisk)
    const batchRestoreBtn = extSec.querySelector('#btn-ext-codex-batch-unarchive');
    assert.ok(batchRestoreBtn);
    batchRestoreBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    const unarchBatchReq = requests.filter((r) => r.url === '/api/external_codex_unarchive').at(-1);
    assert.deepEqual(unarchBatchReq.body.sessionIds, [sidArchivedInit, sidMissingDisk]);
    assert.equal(hooks.getState().externalCodexArchivedCount, 0);
    // sidArchivedInit was on disk -> added to active list; sidMissingDisk was missingOnDisk -> snapshot removed without polluting active list
    assert.equal(hooks.getState().externalCodexSessions.some((x) => x.sessionId === sidArchivedInit), true);
    assert.equal(hooks.getState().externalCodexSessions.some((x) => x.sessionId === sidMissingDisk), false);

    // 5. Switch back to Active view & test Batch Archive All modal
    extSec.querySelector('#btn-ext-codex-view-active').click();
    await new Promise((r) => setTimeout(r, 15));
    const activeBeforeBatch = hooks.getState().externalCodexSessions.length;
    assert.equal(activeBeforeBatch, 4);
    extSec.querySelector('#btn-ext-codex-batch-archive').click();
    assert.equal(modalBackdrop.hidden, false);
    assert.equal(modalBatchList.hidden, false);
    assert.equal(modalBatchList.querySelectorAll('.pt-batch-item').length, 4);
    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 20));
    const batchArchReq = requests.filter((r) => r.url === '/api/external_codex_archive').at(-1);
    assert.equal(batchArchReq.body.sessionIds.length, 4);
    assert.equal(hooks.getState().externalCodexSessions.length, 0);
    assert.equal(hooks.getState().externalCodexArchivedCount, 4);

    // 6. Restore sid1 from Archived view, open inline preview drawer -> verify stamp short-circuit & drawer archive/restore & #thread-toast routing
    extSec.querySelector('#btn-ext-codex-view-archived').click();
    await new Promise((r) => setTimeout(r, 15));
    extSec.querySelector(`button[data-action="ext-unarchive"][data-sid="${sid1}"]`).click();
    await new Promise((r) => setTimeout(r, 20));
    extSec.querySelector('#btn-ext-codex-view-active').click();
    await new Promise((r) => setTimeout(r, 15));

    detailStampMode = 'full';
    detailArchivedFlag = false;
    await hooks.openExternalCodexSessionDrawer(sid1);
    assert.equal(hooks.getState().openExternalCodexSessionId, sid1);
    assert.equal(hooks.getState().openExternalCodexStamp, currentStamp);
    const btnExtArchCur = doc.getElementById('btn-ext-archive-cur');
    assert.equal(btnExtArchCur.hidden, false);
    assert.equal(btnExtArchCur.textContent, 'Archive');
    assert.equal(doc.getElementById('btn-archive-cur').hidden, true);

    const chatStreamEl = doc.getElementById('chat-stream');
    chatStreamEl.scrollTop = 123;
    const writesAfterFirstRender = chatStreamEl._innerHTMLWrites;
    const firstMsgNode = chatStreamEl.firstElementChild;

    // Refresh with unchanged stamp -> passes stamp query, receives unchanged:true, skips DOM redraw & preserves scrollTop!
    detailStampMode = 'unchanged';
    doc.getElementById('btn-ext-detail-refresh').click();
    await new Promise((r) => setTimeout(r, 20));
    const detailRefreshReq = requests.filter((r) => r.url.startsWith('/api/external_codex_session_detail')).at(-1);
    assert.equal(
      new URLSearchParams(detailRefreshReq.url.split('?')[1]).get('stamp'),
      currentStamp,
      'Refresh must forward openExternalCodexStamp in GET query',
    );
    assert.equal(chatStreamEl._innerHTMLWrites, writesAfterFirstRender, 'unchanged:true must skip full message stream redraw');
    assert.equal(chatStreamEl.firstElementChild, firstMsgNode, 'Existing message DOM node must be preserved on unchanged:true');
    assert.equal(chatStreamEl.scrollTop, 123, 'Scroll position must be preserved on unchanged:true');

    // Refresh when unchanged:true also reports archived:true -> header updates to Restore without redrawing chat stream!
    detailArchivedFlag = true;
    doc.getElementById('btn-ext-detail-refresh').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chatStreamEl._innerHTMLWrites, writesAfterFirstRender, 'unchanged:true with archived change still skips message stream redraw');
    assert.equal(btnExtArchCur.textContent, 'Restore');

    // Click Restore inside preview drawer -> routes toast to #thread-toast (not board #toast)
    boardToast.textContent = '';
    btnExtArchCur.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(btnExtArchCur.textContent, 'Archive');
    assert.ok(threadToast.textContent.includes('Restored'), 'Preview drawer action must route toast to #thread-toast');
    assert.equal(boardToast.textContent, '', 'Board toast must stay clean while preview drawer is open');

    // Click Archive inside preview drawer -> opens #pt-modal -> confirm -> routes toast to #thread-toast and updates header to Restore
    btnExtArchCur.click();
    assert.equal(modalBackdrop.hidden, false);
    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(btnExtArchCur.textContent, 'Restore');
    assert.ok(threadToast.textContent.includes('Archived locally'));

    // Closing drawer via #btn-back resets openExternalCodexStamp and stays on Archived -> External Codex subtab!
    doc.getElementById('btn-back').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hooks.getState().openExternalCodexStamp, '');
    assert.equal(hooks.getState().currentTab, 'archived');
    assert.equal(hooks.getState().archivedSubtab, 'external_codex');
    assert.equal(extSec.hidden, false);
    assert.equal(btnSubExt.classList.contains('active'), true);
    assert.equal(btnSubThreads.classList.contains('active'), false);

    // 7. In-flight concurrency lock + scopeEpoch workspace switch discards stale archive/unarchive responses
    let resolveDeferredArch = null;
    nextArchiveDeferred = () =>
      new Promise((resolve) => {
        resolveDeferredArch = resolve;
      });
    // Restore sid1 first so it's active again
    extSec.querySelector('#btn-ext-codex-view-archived').click();
    await new Promise((r) => setTimeout(r, 15));
    extSec.querySelector(`button[data-action="ext-unarchive"][data-sid="${sid1}"]`).click();
    await new Promise((r) => setTimeout(r, 15));
    extSec.querySelector('#btn-ext-codex-view-active').click();
    await new Promise((r) => setTimeout(r, 15));

    extSec.querySelector(`button[data-action="ext-archive"][data-sid="${sid1}"]`).click();
    assert.equal(modalBackdrop.hidden, false);
    const archiveCountBeforeFlight = requests.filter((r) => r.url === '/api/external_codex_archive').length;
    modalConfirm.click();
    modalConfirm.click(); // Duplicate rapid click must be ignored
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      requests.filter((r) => r.url === '/api/external_codex_archive').length,
      archiveCountBeforeFlight + 1,
      'Duplicate confirm clicks must not fire second archive request',
    );

    // Switch workspace mid-flight -> closes modal, increments scopeEpoch, resets archivedSubtab to 'threads', clears mutation lock
    const epochBeforeSwitch = hooks.getState().scopeEpoch;
    app.emitWorkspaceChange(['/repo-b']);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(hooks.getState().scopeEpoch > epochBeforeSwitch);
    assert.equal(modalBackdrop.hidden, true);
    assert.equal(hooks.getState().externalCodexArchiveMutationInFlight, false);
    assert.equal(hooks.getState().archivedSubtab, 'threads');
    assert.equal(extSec.hidden, true);
    assert.equal(btnSubThreads.classList.contains('active'), true);

    // Resolve stale repo-a response -> MUST be ignored cleanly without touching repo-b state or toast
    boardToast.textContent = '';
    resolveDeferredArch(
      makeJsonRes({
        ok: true,
        action: 'external_codex_archive',
        scopeKey: '/repo-a',
        archivedIds: [sid1],
        newlyArchivedIds: [sid1],
        archivedCount: 99,
        serverInfo: { apiRevision: 20, capabilities },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hooks.getState().externalCodexArchivedCount, 0, 'Stale archive response after scopeEpoch switch must be discarded');
    assert.equal(boardToast.textContent, '', 'Stale archive toast must not appear on new workspace');
  } finally {
    app.cleanup();
  }
});

test('Issue #36 Part 3 E2E integration: real main.mjs routes + store.mjs + app.js full archive/includeArchived/stamp/unarchive roundtrip', async () => {
  const tempRoot = makeTestTempDir('pt-ext-ui-e2e-');
  try {
    const geminiDir = join(tempRoot, 'gemini');
    const appDataDir = join(tempRoot, 'appdata');
    const codexHome = join(tempRoot, 'codex-home');
    const sessionsRoot = join(codexHome, 'sessions', '2026', '11', '30');
    const repo = join(tempRoot, 'repo-e2e');
    mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
    mkdirSync(join(appDataDir, 'apt'), { recursive: true });
    mkdirSync(sessionsRoot, { recursive: true });
    mkdirSync(join(repo, '.git'), { recursive: true });

    const sidA = '019a0000-8888-7000-8000-000000000801';
    const sidB = '019a0000-8888-7000-8000-000000000802';
    const writeRollout = (sid, promptText) => {
      const p = join(sessionsRoot, `rollout-2026-11-30T01-00-00-${sid}.jsonl`);
      writeFileSync(
        p,
        [
          { timestamp: '2026-11-30T01:00:00Z', type: 'session_meta', payload: { id: sid, cwd: repo, git: { branch: 'dev' } } },
          { timestamp: '2026-11-30T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: promptText }] } },
          { timestamp: '2026-11-30T01:00:05Z', type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: `Reply for ${promptText}` }] } },
        ]
          .map((x) => JSON.stringify(x))
          .join('\n') + '\n',
        'utf8',
      );
    };
    writeRollout(sidA, 'E2E Task A');
    writeRollout(sidB, 'E2E Task B');

    const uiStateDir = join(appDataDir, 'apt');
    const seedDb = openStoreDb(uiStateDir);
    try {
      writeRegistrySnapshotToDb(
        seedDb,
        {
          coordinators: {
            [repo]: {
              coordinatorId: 'coord-e2e',
              conversationId: 'coord-e2e',
              key: repo,
              workspacePath: repo,
              repoRoot: repo,
              scopeKey: repo,
            },
          },
          threads: {},
        },
        { countPerf: false },
      );
    } finally {
      closeStoreDb(uiStateDir);
    }

    const sdkStub = join(tempRoot, 'sdk-stub.mjs');
    writeFileSync(
      sdkStub,
      `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; globalThis.__PT_ROUTES = this.routes; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method }); }
  run() {}
  start() {}
}
`,
      'utf8',
    );
    const loader = join(tempRoot, 'loader.mjs');
    writeFileSync(
      loader,
      `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  return nextResolve(specifier, ctx);
}
`,
      'utf8',
    );

    const driver = join(tempRoot, 'e2e-driver.mjs');
    writeFileSync(
      driver,
      `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(join(WORKTREE_ROOT, 'sidecars/threads/main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const callRoute = async (path, method, payload) => {
  const r = routes.find((x) => x.path === path && x.method === method);
  if (!r) throw new Error('Missing route ' + method + ' ' + path);
  return await r.handler(payload);
};
const scope = { workspace: ${JSON.stringify(repo)}, coordinatorId: 'coord-e2e' };
const listInit = await callRoute('/api/external_codex_sessions', 'GET', { ...scope, refresh: '1' });
const detail1 = await callRoute('/api/external_codex_session_detail', 'GET', { ...scope, sessionId: ${JSON.stringify(sidA)} });
const detailStampHit = await callRoute('/api/external_codex_session_detail', 'GET', { ...scope, sessionId: ${JSON.stringify(sidA)}, stamp: detail1.stamp });
const archRes = await callRoute('/api/external_codex_archive', 'POST', { ...scope, sessionId: ${JSON.stringify(sidA)} });
const listWithArch = await callRoute('/api/external_codex_sessions', 'GET', { ...scope, includeArchived: '1' });
const unarchRes = await callRoute('/api/external_codex_unarchive', 'POST', { ...scope, sessionId: ${JSON.stringify(sidA)} });
const listFinal = await callRoute('/api/external_codex_sessions', 'GET', { ...scope });
process.stdout.write(JSON.stringify({ listInit, detail1, detailStampHit, archRes, listWithArch, unarchRes, listFinal }));
process.exit(0);
`,
      'utf8',
    );

    const rawOut = execFileSync(process.execPath, [driver], {
      cwd: tempRoot,
      env: buildTestChildEnv({
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        CODEX_HOME: codexHome,
        PROJECT_THREADS_PLUGIN_ROOT: WORKTREE_ROOT,
      }),
      encoding: 'utf8',
    });
    const out = JSON.parse(rawOut);
    assert.equal(out.listInit.serverInfo.apiRevision, 30);
    assert.ok(out.listInit.serverInfo.capabilities.includes('external_codex_archive'));
    assert.equal(out.listInit.activeCount, 2);
    assert.equal(out.detail1.ok, true);
    assert.equal(out.detail1.unchanged, false);
    assert.equal(out.detailStampHit.ok, true);
    assert.equal(out.detailStampHit.unchanged, true);
    assert.equal(out.detailStampHit.stamp, out.detail1.stamp);
    assert.equal(out.archRes.action, 'external_codex_archive');
    assert.equal(out.listWithArch.activeCount, 1);
    assert.equal(out.listWithArch.archivedCount, 1);
    assert.equal(out.listWithArch.archivedSessions[0].sessionId, sidA);
    assert.equal(out.unarchRes.action, 'external_codex_unarchive');
    assert.equal(out.listFinal.activeCount, 2);
    assert.equal(out.listFinal.archivedCount, 0);
  } finally {
    removeTestTempDir(tempRoot);
  }
});

test('Issue #36 Part 3 edge guards: 45-item archived pagination, session switch stamp reset, and unarchive scopeEpoch race discard', async () => {
  const archived45 = Array.from({ length: 45 }, (_, i) => ({
    sessionId: `019a0000-2222-7000-8000-${String(i + 1).padStart(12, '0')}`,
    title: `Archived Session #${i + 1}`,
    cwd: '/repo-edge',
    branch: `feat/edge-${i + 1}`,
    matchedVia: 'repo',
    archived: true,
    archivedAt: '2026-11-30T04:00:00Z',
    updatedAt: '2026-11-30T03:00:00Z',
  }));
  const activeTwo = [
    {
      sessionId: '019a0000-2222-7000-8000-100000000001',
      title: 'Active One',
      cwd: '/repo-edge',
      branch: 'dev',
      matchedVia: 'repo',
      updatedAt: '2026-11-30T06:00:00Z',
    },
    {
      sessionId: '019a0000-2222-7000-8000-100000000002',
      title: 'Active Two',
      cwd: '/repo-edge',
      branch: 'dev',
      matchedVia: 'repo',
      updatedAt: '2026-11-30T05:00:00Z',
    },
  ];

  const reqLog = [];
  let resolveUnarchRace = null;

  const makeJson = (obj) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  });

  const caps = ['compact_state_payload', 'codex_engine', 'external_codex_sessions', 'external_codex_archive'];
  const serverInfo = { startedVersion: '2.0.1', diskVersion: '2.0.1', apiRevision: 20, capabilities: caps };

  const fetchHandler = async (rawUrl, opts = {}) => {
    const url = String(rawUrl || '');
    reqLog.push({ url, method: String(opts.method || 'GET').toUpperCase() });
    if (url.startsWith('/api/state')) {
      return makeJson({
        ok: true,
        scopeKey: url.includes('repo-next') ? '/repo-next' : '/repo-edge',
        scopeKind: 'workspace',
        workspacePath: url.includes('repo-next') ? '/repo-next' : '/repo-edge',
        hasGitRepo: true,
        locale: 'en',
        coordinator: { conversationId: 'coord-edge', title: 'Coordinator', runState: 'RUN_STATE_IDLE' },
        threads: [],
        archivedCount: 0,
        archivedDigest: '0:',
        decisions: [],
        serverInfo,
      });
    }
    if (url.startsWith('/api/external_codex_sessions')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const includeArch = qs.get('includeArchived') === '1';
      return makeJson({
        ok: true,
        scoped: true,
        hasGitRepo: true,
        scopeKey: '/repo-edge',
        sessions: activeTwo,
        ...(includeArch ? { archivedSessions: archived45 } : {}),
        activeCount: activeTwo.length,
        archivedCount: archived45.length,
        totalCount: activeTwo.length + archived45.length,
        locale: 'en',
        serverInfo,
      });
    }
    if (url.startsWith('/api/external_codex_session_detail')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const sid = qs.get('sessionId') || '';
      return makeJson({
        ok: true,
        unchanged: false,
        stamp: `stamp-${sid.slice(-4)}`,
        session: { sessionId: sid, title: `Detail ${sid}`, cwd: '/repo-edge', matchedVia: 'repo', archived: false },
        items: [{ id: `u-${sid}`, kind: 'user', text: `Msg for ${sid}` }],
        locale: 'en',
        serverInfo,
      });
    }
    if (url === '/api/external_codex_unarchive') {
      return await new Promise((resolve) => {
        resolveUnarchRace = resolve;
      });
    }
    return makeJson({ ok: true, serverInfo });
  };

  const app = bootFullAppSandbox({
    fetchHandler,
    workspaceUris: ['/repo-edge'],
    conversationId: 'coord-edge',
  });
  try {
    await app.hooks.startPromise;
    const { doc, hooks } = app;
    const extSec = doc.getElementById('external-codex-section');

    // 1. Switch to Archived -> External Codex & verify switching between active external sessions resets stamp cleanly
    doc.getElementById('tab-archived').click();
    doc.getElementById('btn-archived-subtab-ext').click();
    await new Promise((r) => setTimeout(r, 15));

    await hooks.openExternalCodexSessionDrawer(activeTwo[0].sessionId);
    assert.equal(hooks.getState().openExternalCodexStamp, 'stamp-0001');
    await hooks.openExternalCodexSessionDrawer(activeTwo[1].sessionId);
    const secondDetailReq = reqLog.filter((r) => r.url.startsWith('/api/external_codex_session_detail')).at(-1);
    assert.equal(
      new URLSearchParams(secondDetailReq.url.split('?')[1]).get('stamp'),
      null,
      'Switching to a different external session must NOT leak previous session stamp',
    );
    assert.equal(hooks.getState().openExternalCodexStamp, 'stamp-0002');
    hooks.closeThreadDrawer({ refresh: false });

    // 2. Archived list pagination (45 -> initial 40 + Load more -> 45 without rewriting .ext-codex-hdr)
    const hdrEl = extSec.querySelector('.ext-codex-hdr');
    extSec.querySelector('#btn-ext-codex-view-archived').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(extSec.querySelectorAll('.ext-codex-card').length, 40, 'Archived view initial batch capped at 40');
    const firstArchCard = extSec.querySelector('.ext-codex-card');
    const loadMoreBtn = extSec.querySelector('#btn-ext-codex-load-more');
    assert.ok(loadMoreBtn);
    loadMoreBtn.click();
    assert.equal(extSec.querySelectorAll('.ext-codex-card').length, 45);
    assert.equal(extSec.querySelector('.ext-codex-card'), firstArchCard, 'Incremental archived load-more preserves existing cards');
    assert.equal(extSec.querySelector('.ext-codex-hdr'), hdrEl);

    // 3. Mid-flight unarchive aborted cleanly on scopeEpoch workspace switch
    const targetArchivedSid = archived45[0].sessionId;
    extSec.querySelector(`button[data-action="ext-unarchive"][data-sid="${targetArchivedSid}"]`).click();
    await new Promise((r) => setTimeout(r, 10));
    app.emitWorkspaceChange(['/repo-next']);
    await new Promise((r) => setTimeout(r, 15));

    const boardToast = doc.getElementById('toast');
    boardToast.textContent = '';
    resolveUnarchRace(
      makeJson({
        ok: true,
        action: 'external_codex_unarchive',
        scopeKey: '/repo-edge',
        unarchivedIds: [targetArchivedSid],
        newlyUnarchivedIds: [targetArchivedSid],
        archivedCount: 44,
        serverInfo,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hooks.getState().externalCodexArchivedCount, 0, 'Stale unarchive response discarded after scopeEpoch switch');
    assert.equal(boardToast.textContent, '', 'Stale unarchive toast must not show after switching workspace');
  } finally {
    app.cleanup();
  }
});

test('Issue #36 P1-1 regression: concurrent single ext-unarchive clicks drain externalCodexBusySessionIds cleanly without locking subsequent archive actions', async () => {
  const sidA = '019a0000-3333-7000-8000-000000000001';
  const sidB = '019a0000-3333-7000-8000-000000000002';
  const sidC = '019a0000-3333-7000-8000-000000000003';

  const activePool = [
    {
      sessionId: sidC,
      title: 'Active C',
      cwd: '/repo-conc',
      branch: 'main',
      matchedVia: 'repo',
      updatedAt: '2026-11-30T08:00:00Z',
    },
  ];
  const archivedPool = [
    {
      sessionId: sidA,
      title: 'Archived A',
      cwd: '/repo-conc',
      branch: 'feat/a',
      matchedVia: 'repo',
      archived: true,
      archivedAt: '2026-11-30T07:00:00Z',
      updatedAt: '2026-11-30T06:00:00Z',
      missingOnDisk: false,
    },
    {
      sessionId: sidB,
      title: 'Archived B',
      cwd: '/repo-conc',
      branch: 'feat/b',
      matchedVia: 'repo',
      archived: true,
      archivedAt: '2026-11-30T07:10:00Z',
      updatedAt: '2026-11-30T06:10:00Z',
      missingOnDisk: false,
    },
  ];

  const caps = ['compact_state_payload', 'codex_engine', 'external_codex_sessions', 'external_codex_archive'];
  const serverInfo = { startedVersion: '2.0.1', diskVersion: '2.0.1', apiRevision: 20, capabilities: caps };
  const makeJson = (obj) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  });

  const pendingUnarchive = new Map();
  const archiveRequests = [];

  const fetchHandler = async (rawUrl, opts = {}) => {
    const url = String(rawUrl || '');
    const bodyObj = opts?.body ? JSON.parse(opts.body) : {};
    if (url.startsWith('/api/state')) {
      return makeJson({
        ok: true,
        scopeKey: '/repo-conc',
        scopeKind: 'workspace',
        workspacePath: '/repo-conc',
        hasGitRepo: true,
        locale: 'en',
        coordinator: { conversationId: 'coord-conc', title: 'Coordinator', runState: 'RUN_STATE_IDLE' },
        threads: [],
        archivedCount: 0,
        archivedDigest: '0:',
        decisions: [],
        serverInfo,
      });
    }
    if (url.startsWith('/api/external_codex_sessions')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const includeArch = qs.get('includeArchived') === '1';
      return makeJson({
        ok: true,
        scoped: true,
        hasGitRepo: true,
        scopeKey: '/repo-conc',
        sessions: activePool.map((x) => ({ ...x, archived: false })),
        ...(includeArch ? { archivedSessions: archivedPool.map((x) => ({ ...x })) } : {}),
        activeCount: activePool.length,
        archivedCount: archivedPool.length,
        totalCount: activePool.length + archivedPool.length,
        locale: 'en',
        serverInfo,
      });
    }
    if (url === '/api/external_codex_unarchive') {
      const targetId = String(bodyObj.sessionId || '');
      return await new Promise((resolve) => {
        pendingUnarchive.set(targetId, resolve);
      });
    }
    if (url === '/api/external_codex_archive') {
      archiveRequests.push(bodyObj);
      const reqIds = Array.isArray(bodyObj.sessionIds)
        ? bodyObj.sessionIds
        : bodyObj.sessionId
          ? [bodyObj.sessionId]
          : [];
      for (const id of reqIds) {
        const idx = activePool.findIndex((x) => x.sessionId === id);
        if (idx >= 0) {
          const [moved] = activePool.splice(idx, 1);
          archivedPool.unshift({ ...moved, archived: true, archivedAt: '2026-11-30T09:00:00Z' });
        }
      }
      return makeJson({
        ok: true,
        action: 'external_codex_archive',
        scopeKey: '/repo-conc',
        archivedIds: reqIds,
        newlyArchivedIds: reqIds,
        archivedCount: archivedPool.length,
        archivedAt: '2026-11-30T09:00:00Z',
        serverInfo,
      });
    }
    return makeJson({ ok: true, serverInfo });
  };

  const app = bootFullAppSandbox({
    fetchHandler,
    workspaceUris: ['/repo-conc'],
    conversationId: 'coord-conc',
  });
  try {
    await app.hooks.startPromise;
    const { doc, hooks } = app;
    const extSec = doc.getElementById('external-codex-section');

    doc.getElementById('tab-archived').click();
    doc.getElementById('btn-archived-subtab-ext').click();
    await new Promise((r) => setTimeout(r, 15));
    extSec.querySelector('#btn-ext-codex-view-archived').click();
    await new Promise((r) => setTimeout(r, 15));

    const initialToken = hooks.getState().externalCodexMutationToken;

    // Click single ext-unarchive on sidA first, then concurrently click sidB before sidA settles
    extSec.querySelector(`button[data-action="ext-unarchive"][data-sid="${sidA}"]`).click();
    extSec.querySelector(`button[data-action="ext-unarchive"][data-sid="${sidB}"]`).click();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(pendingUnarchive.size, 2, 'Both concurrent single ext-unarchive calls must stay in flight simultaneously');
    assert.deepEqual(
      Array.from(hooks.getState().externalCodexBusySessionIds).sort(),
      [sidA, sidB].sort(),
    );
    assert.equal(
      hooks.getState().externalCodexMutationToken,
      initialToken,
      'Mutation token must NOT increment during same-epoch concurrent requests',
    );

    // Resolve the SECOND request (sidB) first, then the FIRST request (sidA) — exercises out-of-order finally cleanup
    const settleUnarchive = (sid) => {
      const idx = archivedPool.findIndex((x) => x.sessionId === sid);
      if (idx >= 0) {
        const [moved] = archivedPool.splice(idx, 1);
        activePool.push({ ...moved, archived: false, archivedAt: '' });
      }
      pendingUnarchive.get(sid)(
        makeJson({
          ok: true,
          action: 'external_codex_unarchive',
          scopeKey: '/repo-conc',
          unarchivedIds: [sid],
          newlyUnarchivedIds: [sid],
          archivedCount: archivedPool.length,
          serverInfo,
        }),
      );
    };
    settleUnarchive(sidB);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(
      Array.from(hooks.getState().externalCodexBusySessionIds),
      [sidA],
      'Finishing sidB leaves only in-flight sidA busy',
    );

    settleUnarchive(sidA);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      Array.from(hooks.getState().externalCodexBusySessionIds),
      [],
      'Finishing both concurrent single ext-unarchive requests must completely drain externalCodexBusySessionIds',
    );

    // Switch back to Active view -> all restored sessions must NOT be stuck disabled, and single + batch archive work cleanly
    extSec.querySelector('#btn-ext-codex-view-active').click();
    await new Promise((r) => setTimeout(r, 15));

    const btnArchA = extSec.querySelector(`button[data-action="ext-archive"][data-sid="${sidA}"]`);
    const btnArchB = extSec.querySelector(`button[data-action="ext-archive"][data-sid="${sidB}"]`);
    assert.ok(btnArchA && btnArchB);
    assert.equal(btnArchA.disabled, false, 'sidA single Archive button must not stay disabled');
    assert.equal(btnArchB.disabled, false, 'sidB single Archive button must not stay disabled');

    // Single archive sidA via modal
    btnArchA.click();
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    doc.getElementById('pt-modal-confirm').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(archiveRequests.at(-1).sessionId, sidA);
    assert.equal(archiveRequests.at(-1).workspace, '/repo-conc');

    // Batch archive remaining [sidB, sidC] -> both collected without sidB being silently dropped
    extSec.querySelector('#btn-ext-codex-batch-archive').click();
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    doc.getElementById('pt-modal-confirm').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(Array.from(archiveRequests.at(-1).sessionIds).sort(), [sidB, sidC].sort());
    assert.equal(hooks.getState().externalCodexArchivedCount, 3);
  } finally {
    app.cleanup();
  }
});

test('tsk-021 Frontend VM E2E: 782-session two-stage capped batch archive & restore (500 + 282), post-archive button unlock, and 500-session exact boundary', async () => {
  const createBulkBatchHarness = (totalCount) => {
    const activePool = Array.from({ length: totalCount }, (_, i) => ({
      sessionId: `019d0000-1111-7000-8000-${String(i + 1).padStart(12, '0')}`,
      title: `Bulk Session #${i + 1}`,
      cwd: '/repo-bulk',
      branch: `feat/bulk-${(i % 10) + 1}`,
      matchedVia: i % 5 === 0 ? 'worktree' : 'repo',
      updatedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 0) - i * 1000).toISOString(),
    }));
    const archivedPool = [];
    const archiveRequests = [];
    const unarchiveRequests = [];
    let failNextArchive = false;

    const caps = ['compact_state_payload', 'codex_engine', 'external_codex_sessions', 'external_codex_archive'];
    const serverInfo = { startedVersion: '2.3.1-rc.1', diskVersion: '2.3.1-rc.1', apiRevision: 24, capabilities: caps };
    const makeJson = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });

    const fetchHandler = async (rawUrl, opts = {}) => {
      const url = String(rawUrl || '');
      const bodyObj = opts?.body ? JSON.parse(opts.body) : {};
      if (url.startsWith('/api/state')) {
        return makeJson({
          ok: true,
          scopeKey: '/repo-bulk',
          scopeKind: 'workspace',
          workspacePath: '/repo-bulk',
          hasGitRepo: true,
          locale: 'en',
          coordinator: { conversationId: 'coord-bulk', title: 'Coordinator', runState: 'RUN_STATE_IDLE' },
          threads: [],
          archivedCount: 0,
          archivedDigest: '0:',
          decisions: [],
          serverInfo,
        });
      }
      if (url.startsWith('/api/models')) {
        return makeJson({ ok: true, locale: 'en', models: [], serverInfo });
      }
      if (url.startsWith('/api/settings')) {
        return makeJson({ ok: true, scopeKey: '/repo-bulk', settings: { defaults: {}, projects: {} }, effective: {}, serverInfo });
      }
      if (url.startsWith('/api/plugin_update')) {
        return makeJson({ ok: true, supported: true, channel: 'stable', serverInfo });
      }
      if (url.startsWith('/api/codex_probe')) {
        return makeJson({ ok: true, installed: false, loginStatus: { loggedIn: false }, serverInfo });
      }
      if (url.startsWith('/api/external_codex_sessions')) {
        const qs = new URLSearchParams(url.split('?')[1] || '');
        const includeArch = qs.get('includeArchived') === '1';
        return makeJson({
          ok: true,
          scoped: true,
          hasGitRepo: true,
          scopeKey: '/repo-bulk',
          sessions: activePool.map((x) => ({ ...x, archived: false, archivedAt: '' })),
          ...(includeArch ? { archivedSessions: archivedPool.map((x) => ({ ...x })) } : {}),
          activeCount: activePool.length,
          archivedCount: archivedPool.length,
          totalCount: activePool.length + archivedPool.length,
          locale: 'en',
          serverInfo,
        });
      }
      if (url === '/api/external_codex_archive') {
        const reqIds = Array.isArray(bodyObj.sessionIds)
          ? bodyObj.sessionIds
          : bodyObj.sessionId
            ? [bodyObj.sessionId]
            : [];
        if (reqIds.length > 500) {
          return makeJson(
            {
              ok: false,
              action: 'external_codex_archive',
              statusCode: 400,
              errorCode: 'batch_limit_exceeded',
              error: 'Batch limit exceeded (max 500 session IDs).',
              serverInfo,
            },
            400,
          );
        }
        if (failNextArchive) {
          failNextArchive = false;
          return makeJson(
            {
              ok: false,
              action: 'external_codex_archive',
              statusCode: 500,
              error: 'Simulated archive error',
              serverInfo,
            },
            500,
          );
        }
        archiveRequests.push([...reqIds]);
        const reqSet = new Set(reqIds);
        const archivedNow = [];
        const remaining = [];
        for (const s of activePool) {
          if (reqSet.has(s.sessionId)) {
            archivedPool.push({
              ...s,
              archived: true,
              archivedAt: '2026-12-03T01:00:00Z',
              missingOnDisk: false,
            });
            archivedNow.push(s.sessionId);
          } else {
            remaining.push(s);
          }
        }
        activePool.length = 0;
        activePool.push(...remaining);
        return makeJson({
          ok: true,
          action: 'external_codex_archive',
          scopeKey: '/repo-bulk',
          archivedIds: archivedNow,
          newlyArchivedIds: archivedNow,
          alreadyArchivedIds: [],
          archivedCount: archivedPool.length,
          archivedAt: '2026-12-03T01:00:00Z',
          locale: 'en',
          serverInfo,
        });
      }
      if (url === '/api/external_codex_unarchive') {
        const reqIds = Array.isArray(bodyObj.sessionIds)
          ? bodyObj.sessionIds
          : bodyObj.sessionId
            ? [bodyObj.sessionId]
            : [];
        if (reqIds.length > 500) {
          return makeJson(
            {
              ok: false,
              action: 'external_codex_unarchive',
              statusCode: 400,
              errorCode: 'batch_limit_exceeded',
              error: 'Batch limit exceeded (max 500 session IDs).',
              serverInfo,
            },
            400,
          );
        }
        unarchiveRequests.push([...reqIds]);
        const reqSet = new Set(reqIds);
        const restoredNow = [];
        const remainingArch = [];
        for (const s of archivedPool) {
          if (reqSet.has(s.sessionId)) {
            activePool.push({ ...s, archived: false, archivedAt: '' });
            restoredNow.push(s.sessionId);
          } else {
            remainingArch.push(s);
          }
        }
        archivedPool.length = 0;
        archivedPool.push(...remainingArch);
        return makeJson({
          ok: true,
          action: 'external_codex_unarchive',
          scopeKey: '/repo-bulk',
          unarchivedIds: restoredNow,
          newlyUnarchivedIds: restoredNow,
          alreadyUnarchivedIds: [],
          archivedCount: archivedPool.length,
          locale: 'en',
          serverInfo,
        });
      }
      return makeJson({ ok: true, serverInfo });
    };

    const app = bootFullAppSandbox({
      fetchHandler,
      workspaceUris: ['/repo-bulk'],
      conversationId: 'coord-bulk',
    });
    return {
      app,
      activePool,
      archivedPool,
      archiveRequests,
      unarchiveRequests,
      setFailNextArchive: (v) => {
        failNextArchive = Boolean(v);
      },
    };
  };

  // Scenario A: 782 sessions two-stage batch archive (500 + 282) & two-stage batch restore (500 + 282)
  const h782 = createBulkBatchHarness(782);
  try {
    await h782.app.hooks.startPromise;
    const { doc, hooks } = h782.app;
    const extSec = doc.getElementById('external-codex-section');
    const modalBackdrop = doc.getElementById('pt-modal-backdrop');
    const modalTitle = doc.getElementById('pt-modal-title');
    const modalCancel = doc.getElementById('pt-modal-cancel');
    const modalThread = doc.getElementById('pt-modal-thread');
    const modalWtInfo = doc.getElementById('pt-modal-wt-info');
    const modalWarn = doc.getElementById('pt-modal-warn');
    const modalBatchList = doc.getElementById('pt-modal-batch-list');
    const modalConfirm = doc.getElementById('pt-modal-confirm');
    const boardToast = doc.getElementById('toast');

    doc.getElementById('tab-archived').click();
    doc.getElementById('btn-archived-subtab-ext').click();
    await new Promise((r) => setTimeout(r, 25));

    const batchArchBtnInit = extSec.querySelector('#btn-ext-codex-batch-archive');
    assert.ok(batchArchBtnInit && !batchArchBtnInit.hidden);
    assert.equal(batchArchBtnInit.textContent, 'Archive (500/782)');
    assert.ok(batchArchBtnInit.title.includes('500') && batchArchBtnInit.title.includes('782'));

    // Verify zh-CN & zh-TW entry button labels dynamically
    hooks.applyLocale('zh-CN');
    hooks.renderExternalCodexSection();
    assert.equal(extSec.querySelector('#btn-ext-codex-batch-archive').textContent, '批量归档 (500/782)');
    hooks.applyLocale('zh-TW');
    hooks.renderExternalCodexSection();
    assert.equal(extSec.querySelector('#btn-ext-codex-batch-archive').textContent, '批次歸檔 (500/782)');
    hooks.applyLocale('en');
    hooks.renderExternalCodexSection();
    assert.equal(extSec.querySelector('#btn-ext-codex-batch-archive').textContent, 'Archive (500/782)');

    // Open batch archive modal -> capped at first 500 of 782, preview shows 80 + overflow 420
    extSec.querySelector('#btn-ext-codex-batch-archive').click();
    assert.equal(modalBackdrop.hidden, false);
    assert.ok(modalThread.textContent.includes('500'));
    assert.ok(modalThread.textContent.includes('782'));
    assert.ok(modalThread.textContent.includes('282'));
    assert.ok(modalWtInfo.textContent.includes('500 / 782'));
    assert.equal(modalConfirm.textContent, 'Archive First 500');
    const batchItems1 = modalBatchList.querySelectorAll('.pt-batch-item');
    assert.equal(batchItems1.length, 81, 'Preview list must render 80 items + 1 overflow item');
    assert.ok(batchItems1[80].textContent.includes('420'), '500 - 80 = 420 overflow');
    assert.equal(hooks.getState().activeModalCtx.sessionIds.length, 500);
    assert.equal(hooks.getState().activeModalCtx.totalCount, 782);
    assert.equal(hooks.getState().activeModalCtx.remainingCount, 282);

    // P1 regression: live applyLocale() updates open 500/782 modal without losing count badge, 420 overflow, or confirm label
    hooks.applyLocale('zh-CN');
    assert.equal(modalTitle.textContent, '批量归档外部 Codex 会话');
    assert.equal(modalCancel.textContent, '取消');
    assert.ok(modalThread.textContent.includes('前 500 个') && modalThread.textContent.includes('782') && modalThread.textContent.includes('282'));
    assert.ok(modalWtInfo.textContent.includes('仅 APT 本地可逆软归档') && modalWtInfo.textContent.includes('500 / 782'));
    assert.equal(modalBatchList.querySelectorAll('.pt-batch-item').length, 81);
    assert.equal(modalBatchList.querySelectorAll('.pt-batch-item')[80].textContent, '另有 420 个外部 Codex 会话');
    assert.ok(modalWarn.textContent.includes('~/.codex/'));
    assert.equal(modalConfirm.textContent, '确认归档前 500 个');

    hooks.applyLocale('zh-TW');
    assert.equal(modalTitle.textContent, '批次封存外部 Codex 會話');
    assert.ok(modalThread.textContent.includes('前 500 個') && modalThread.textContent.includes('782') && modalThread.textContent.includes('282'));
    assert.ok(modalWtInfo.textContent.includes('僅 APT 本機可逆軟封存') && modalWtInfo.textContent.includes('500 / 782'));
    assert.equal(modalBatchList.querySelectorAll('.pt-batch-item').length, 81);
    assert.equal(modalBatchList.querySelectorAll('.pt-batch-item')[80].textContent, '另有 420 個外部 Codex 會話');
    assert.equal(modalConfirm.textContent, '確認歸檔前 500 個');

    hooks.applyLocale('en');
    assert.equal(modalTitle.textContent, 'Batch Archive External Codex Sessions');
    assert.ok(modalThread.textContent.includes('first 500 of 782') && modalThread.textContent.includes('282'));
    assert.ok(modalWtInfo.textContent.includes('APT local soft-archive only') && modalWtInfo.textContent.includes('500 / 782'));
    assert.equal(modalBatchList.querySelectorAll('.pt-batch-item').length, 81);
    assert.equal(modalBatchList.querySelectorAll('.pt-batch-item')[80].textContent, 'And 420 more external Codex sessions');
    assert.equal(modalConfirm.textContent, 'Archive First 500');

    // Stage 0 error check: failed request must close nothing and unlock buttons in finally
    h782.setFailNextArchive(true);
    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(modalBackdrop.hidden, false);
    assert.equal(hooks.getState().externalCodexArchiveMutationInFlight, false);
    assert.equal(extSec.querySelector('#btn-ext-codex-batch-archive').disabled, false);

    // Stage 1: Confirm first batch (exactly 500 IDs)
    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h782.archiveRequests.length, 1);
    assert.equal(h782.archiveRequests[0].length, 500);
    assert.equal(modalBackdrop.hidden, true);
    assert.equal(hooks.getState().externalCodexSessions.length, 282);
    assert.equal(hooks.getState().externalCodexArchivedCount, 500);
    assert.equal(hooks.getState().externalCodexArchiveMutationInFlight, false);
    assert.deepEqual([...hooks.getState().externalCodexBusySessionIds], []);
    assert.ok(boardToast.textContent.includes('500') && boardToast.textContent.includes('282'));

    // Crucial unlock assertions: header batch button and all rendered card Archive buttons MUST be enabled
    const batchArchBtnAfter1 = extSec.querySelector('#btn-ext-codex-batch-archive');
    assert.ok(batchArchBtnAfter1);
    assert.equal(batchArchBtnAfter1.disabled, false, '#btn-ext-codex-batch-archive must NOT remain disabled after batch 1');
    assert.equal(batchArchBtnAfter1.textContent, 'Archive All (282)');
    const cardArchBtnsAfter1 = extSec.querySelectorAll('button[data-action="ext-archive"]');
    assert.equal(cardArchBtnsAfter1.length, 40);
    assert.equal(
      cardArchBtnsAfter1.every((btn) => btn.disabled === false),
      true,
      'Remaining active card ext-archive buttons must NOT remain disabled after batch 1',
    );

    // Stage 2: Second click archives the remaining 282 sessions cleanly
    batchArchBtnAfter1.click();
    assert.equal(modalBackdrop.hidden, false);
    assert.ok(modalWtInfo.textContent.includes('282') && !modalWtInfo.textContent.includes('/'));
    assert.equal(modalConfirm.textContent, 'Archive All (282)');
    const batchItems2 = modalBatchList.querySelectorAll('.pt-batch-item');
    assert.equal(batchItems2.length, 81);
    assert.ok(batchItems2[80].textContent.includes('202'), '282 - 80 = 202 overflow');

    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h782.archiveRequests.length, 2);
    assert.equal(h782.archiveRequests[1].length, 282);
    assert.equal(hooks.getState().externalCodexSessions.length, 0);
    assert.equal(hooks.getState().externalCodexArchivedCount, 782);
    assert.equal(hooks.getState().externalCodexArchiveMutationInFlight, false);
    assert.equal(extSec.querySelector('#btn-ext-codex-batch-archive').hidden, true);
    assert.ok(boardToast.textContent.includes('282') && !boardToast.textContent.includes('remaining'));

    // Two-stage batch restore (500 + 282) on Archived tab
    extSec.querySelector('#btn-ext-codex-view-archived').click();
    await new Promise((r) => setTimeout(r, 25));
    const batchUnarchInit = extSec.querySelector('#btn-ext-codex-batch-unarchive');
    assert.ok(batchUnarchInit);
    assert.equal(batchUnarchInit.disabled, false);
    assert.equal(batchUnarchInit.textContent, 'Restore (500/782)');
    assert.ok(batchUnarchInit.title.includes('500') && batchUnarchInit.title.includes('782'));

    // Restore batch 1 (500 IDs)
    batchUnarchInit.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h782.unarchiveRequests.length, 1);
    assert.equal(h782.unarchiveRequests[0].length, 500);
    assert.equal(hooks.getState().externalCodexArchivedCount, 282);
    assert.equal(hooks.getState().externalCodexArchiveMutationInFlight, false);
    assert.ok(boardToast.textContent.includes('500') && boardToast.textContent.includes('282'));

    const batchUnarchAfter1 = extSec.querySelector('#btn-ext-codex-batch-unarchive');
    assert.ok(batchUnarchAfter1);
    assert.equal(batchUnarchAfter1.disabled, false, '#btn-ext-codex-batch-unarchive must unlock after batch 1');
    assert.equal(batchUnarchAfter1.textContent, 'Restore All (282)');
    const cardUnarchBtnsAfter1 = extSec.querySelectorAll('button[data-action="ext-unarchive"]');
    assert.equal(cardUnarchBtnsAfter1.length, 40);
    assert.equal(
      cardUnarchBtnsAfter1.every((btn) => btn.disabled === false),
      true,
      'Remaining archived card ext-unarchive buttons must be unlocked after batch 1',
    );

    // Restore batch 2 (remaining 282 IDs)
    batchUnarchAfter1.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h782.unarchiveRequests.length, 2);
    assert.equal(h782.unarchiveRequests[1].length, 282);
    assert.equal(hooks.getState().externalCodexArchivedCount, 0);
    assert.equal(hooks.getState().externalCodexSessions.length, 782);
    assert.equal(hooks.getState().externalCodexArchiveMutationInFlight, false);
    assert.ok(boardToast.textContent.includes('282') && !boardToast.textContent.includes('remaining'));
  } finally {
    h782.app.cleanup();
  }

  // Scenario B: Exact 500-session boundary -> no batch truncation UI, single archive & single restore of all 500
  const h500 = createBulkBatchHarness(500);
  try {
    await h500.app.hooks.startPromise;
    const { doc, hooks } = h500.app;
    const extSec = doc.getElementById('external-codex-section');
    const modalThread = doc.getElementById('pt-modal-thread');
    const modalWtInfo = doc.getElementById('pt-modal-wt-info');
    const modalBatchList = doc.getElementById('pt-modal-batch-list');
    const modalConfirm = doc.getElementById('pt-modal-confirm');
    const boardToast = doc.getElementById('toast');

    doc.getElementById('tab-archived').click();
    doc.getElementById('btn-archived-subtab-ext').click();
    await new Promise((r) => setTimeout(r, 25));

    const batchArchBtn500 = extSec.querySelector('#btn-ext-codex-batch-archive');
    assert.equal(batchArchBtn500.textContent, 'Archive All (500)');
    batchArchBtn500.click();
    assert.equal(modalThread.textContent, 'Soft-archive 500 active external Codex sessions for this project?');
    assert.ok(modalWtInfo.textContent.includes('500') && !modalWtInfo.textContent.includes('/'));
    assert.equal(modalConfirm.textContent, 'Archive All (500)');
    assert.equal(modalBatchList.querySelectorAll('.pt-batch-item').length, 81);
    assert.ok(modalBatchList.querySelectorAll('.pt-batch-item')[80].textContent.includes('420'));

    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h500.archiveRequests.length, 1);
    assert.equal(h500.archiveRequests[0].length, 500);
    assert.equal(hooks.getState().externalCodexSessions.length, 0);
    assert.equal(hooks.getState().externalCodexArchivedCount, 500);
    assert.ok(boardToast.textContent.includes('500') && !boardToast.textContent.includes('remaining'));

    extSec.querySelector('#btn-ext-codex-view-archived').click();
    await new Promise((r) => setTimeout(r, 25));
    const batchUnarchBtn500 = extSec.querySelector('#btn-ext-codex-batch-unarchive');
    assert.equal(batchUnarchBtn500.textContent, 'Restore All (500)');
    batchUnarchBtn500.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h500.unarchiveRequests.length, 1);
    assert.equal(h500.unarchiveRequests[0].length, 500);
    assert.equal(hooks.getState().externalCodexArchivedCount, 0);
    assert.equal(hooks.getState().externalCodexSessions.length, 500);
    assert.ok(boardToast.textContent.includes('500') && !boardToast.textContent.includes('remaining'));
  } finally {
    h500.app.cleanup();
  }
});

test('tsk-021 P2 regression: explicit empty archivedIds/unarchivedIds arrays preserve local lists, and unloaded archive adopts res.activeCount', async () => {
  const sid1 = '019e0000-1111-7000-8000-000000000001';
  const sid2 = '019e0000-1111-7000-8000-000000000002';
  const sid3 = '019e0000-1111-7000-8000-000000000003';
  const sid4 = '019e0000-1111-7000-8000-000000000004';

  const activePool = [
    { sessionId: sid1, title: 'Active 1', cwd: '/repo-p2', branch: 'dev', matchedVia: 'repo', updatedAt: '2026-12-03T01:00:00Z' },
    { sessionId: sid2, title: 'Active 2', cwd: '/repo-p2', branch: 'dev', matchedVia: 'repo', updatedAt: '2026-12-03T00:50:00Z' },
  ];
  const archivedPool = [
    { sessionId: sid3, title: 'Archived 3', cwd: '/repo-p2', branch: 'old', matchedVia: 'repo', archived: true, archivedAt: '2026-12-02T12:00:00Z', updatedAt: '2026-12-02T11:00:00Z' },
    { sessionId: sid4, title: 'Archived 4', cwd: '/repo-p2', branch: 'old', matchedVia: 'repo', archived: true, archivedAt: '2026-12-02T12:00:00Z', updatedAt: '2026-12-02T10:00:00Z' },
  ];

  const caps = ['compact_state_payload', 'codex_engine', 'external_codex_sessions', 'external_codex_archive'];
  const serverInfo = { startedVersion: '2.3.1-rc.1', diskVersion: '2.3.1-rc.1', apiRevision: 24, capabilities: caps };
  const makeJson = (obj, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  });

  let nextArchivePayload = null;
  let nextUnarchivePayload = null;

  const fetchHandler = async (rawUrl) => {
    const url = String(rawUrl || '');
    if (url.startsWith('/api/state')) {
      return makeJson({
        ok: true,
        scopeKey: '/repo-p2',
        scopeKind: 'workspace',
        workspacePath: '/repo-p2',
        hasGitRepo: true,
        locale: 'en',
        coordinator: { conversationId: 'coord-p2', title: 'Coordinator', runState: 'RUN_STATE_IDLE' },
        threads: [],
        archivedCount: 0,
        archivedDigest: '0:',
        decisions: [],
        serverInfo,
      });
    }
    if (url.startsWith('/api/models')) {
      return makeJson({ ok: true, locale: 'en', models: [], serverInfo });
    }
    if (url.startsWith('/api/settings')) {
      return makeJson({ ok: true, scopeKey: '/repo-p2', settings: { defaults: {}, projects: {} }, effective: {}, serverInfo });
    }
    if (url.startsWith('/api/plugin_update')) {
      return makeJson({ ok: true, supported: true, channel: 'stable', serverInfo });
    }
    if (url.startsWith('/api/codex_probe')) {
      return makeJson({ ok: true, installed: false, loginStatus: { loggedIn: false }, serverInfo });
    }
    if (url.startsWith('/api/external_codex_sessions')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const includeArch = qs.get('includeArchived') === '1';
      return makeJson({
        ok: true,
        scoped: true,
        hasGitRepo: true,
        scopeKey: '/repo-p2',
        sessions: activePool.map((x) => ({ ...x, archived: false, archivedAt: '' })),
        ...(includeArch ? { archivedSessions: archivedPool.map((x) => ({ ...x })) } : {}),
        activeCount: activePool.length,
        archivedCount: archivedPool.length,
        totalCount: activePool.length + archivedPool.length,
        locale: 'en',
        serverInfo,
      });
    }
    if (url.startsWith('/api/external_codex_session_detail')) {
      return makeJson({
        ok: true,
        unchanged: false,
        stamp: 'p2-stamp-1',
        archived: false,
        archivedAt: '',
        session: { sessionId: sid1, title: 'Active 1', cwd: '/repo-p2', branch: 'dev', matchedVia: 'repo', archived: false },
        items: [{ id: 'u1', kind: 'user', text: 'Preview while list unloaded' }],
        locale: 'en',
        serverInfo,
      });
    }
    if (url === '/api/external_codex_archive') {
      const out = nextArchivePayload || {
        ok: true,
        action: 'external_codex_archive',
        scopeKey: '/repo-p2',
        archivedIds: [],
        newlyArchivedIds: [],
        archivedCount: archivedPool.length,
      };
      nextArchivePayload = null;
      return makeJson({ ...out, serverInfo });
    }
    if (url === '/api/external_codex_unarchive') {
      const out = nextUnarchivePayload || {
        ok: true,
        action: 'external_codex_unarchive',
        scopeKey: '/repo-p2',
        unarchivedIds: [],
        newlyUnarchivedIds: [],
        archivedCount: archivedPool.length,
      };
      nextUnarchivePayload = null;
      return makeJson({ ...out, serverInfo });
    }
    return makeJson({ ok: true, serverInfo });
  };

  const app = bootFullAppSandbox({
    fetchHandler,
    workspaceUris: ['/repo-p2'],
    conversationId: 'coord-p2',
  });
  try {
    await app.hooks.startPromise;
    const { doc, hooks } = app;
    const extSec = doc.getElementById('external-codex-section');
    const modalConfirm = doc.getElementById('pt-modal-confirm');

    // 1. Before externalCodexLoaded becomes true, archive via preview drawer and verify res.activeCount is adopted instead of 0
    assert.equal(hooks.getState().externalCodexLoaded, false);
    await hooks.openExternalCodexSessionDrawer(sid1);
    nextArchivePayload = {
      ok: true,
      action: 'external_codex_archive',
      scopeKey: '/repo-p2',
      archivedIds: [sid1],
      newlyArchivedIds: [sid1],
      archivedCount: 3,
      activeCount: 9,
    };
    doc.getElementById('btn-ext-archive-cur').click();
    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(hooks.getState().externalCodexLoaded, false);
    assert.equal(hooks.getState().externalCodexActiveCount, 9, 'Unloaded archive must adopt res.activeCount instead of resetting to 0');
    assert.equal(hooks.getState().externalCodexArchivedCount, 3);
    hooks.closeThreadDrawer({ refresh: false });

    // 2. Load active list (2 items) and return explicit archivedIds: [] -> must NOT remove local active items
    doc.getElementById('tab-archived').click();
    doc.getElementById('btn-archived-subtab-ext').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(hooks.getState().externalCodexLoaded, true);
    assert.equal(hooks.getState().externalCodexSessions.length, 2);

    nextArchivePayload = {
      ok: true,
      action: 'external_codex_archive',
      scopeKey: '/repo-p2',
      archivedIds: [],
      newlyArchivedIds: [],
      archivedCount: 2,
    };
    extSec.querySelector('#btn-ext-codex-batch-archive').click();
    modalConfirm.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(hooks.getState().externalCodexSessions.length, 2, 'Explicit empty archivedIds: [] must NOT deduct local active sessions');
    assert.equal(hooks.getState().externalCodexActiveCount, 2);

    // 3. Switch to Archived view (2 items) and return explicit unarchivedIds: [] -> must NOT remove local archived items
    extSec.querySelector('#btn-ext-codex-view-archived').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(hooks.getState().externalCodexArchivedSessions.length, 2);

    nextUnarchivePayload = {
      ok: true,
      action: 'external_codex_unarchive',
      scopeKey: '/repo-p2',
      unarchivedIds: [],
      newlyUnarchivedIds: [],
      archivedCount: 2,
    };
    extSec.querySelector('#btn-ext-codex-batch-unarchive').click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(hooks.getState().externalCodexArchivedSessions.length, 2, 'Explicit empty unarchivedIds: [] must NOT deduct local archived sessions');
    assert.equal(hooks.getState().externalCodexArchivedCount, 2);
  } finally {
    app.cleanup();
  }
});

test('Archived subtabs (thr-406): capability gating, keyboard nav, mutual exclusion, empty/non-empty restore, 3-locale sync, and no eager scan', async () => {
  const sid1 = '019f0000-1111-7000-8000-000000000001';
  let caps = ['compact_state_payload', 'codex_engine', 'coordinator_tasks'];
  let managedArchived = [];
  let archivedTasksCount = 1;
  const requests = [];

  const makeJson = (obj, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  });

  const fetchHandler = async (rawUrl) => {
    const url = String(rawUrl || '');
    requests.push(url);
    const serverInfo = { startedVersion: '2.4.0', diskVersion: '2.4.0', apiRevision: 24, capabilities: [...caps] };
    if (url.startsWith('/api/state')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      if (qs.get('archivedOnly') === '1') {
        return makeJson({
          ok: true,
          scopeKey: '/repo-subtab',
          archivedCount: managedArchived.length,
          archivedDigest: `${managedArchived.length}:dig`,
          archivedThreads: managedArchived,
          serverInfo,
        });
      }
      return makeJson({
        ok: true,
        scopeKey: '/repo-subtab',
        scopeKind: 'workspace',
        workspacePath: '/repo-subtab',
        hasGitRepo: true,
        locale: 'en',
        coordinator: { conversationId: 'coord-subtab', title: 'Coordinator', runState: 'RUN_STATE_IDLE' },
        threads: [],
        archivedCount: managedArchived.length,
        archivedDigest: `${managedArchived.length}:dig`,
        tasks: [],
        archivedTasksCount,
        tasksDigest: 'tasks:1',
        decisions: [],
        serverInfo,
      });
    }
    if (url.startsWith('/api/tasks')) {
      return makeJson({
        ok: true,
        scopeKey: '/repo-subtab',
        tasks: [
          {
            taskKey: 'tsk-arch-1',
            localId: 'tsk-001',
            title: 'Archived Task 1',
            status: 'archived',
            counts: { active: 0, archived: 0, total: 0 },
            archivedAt: '2026-12-01T00:00:00Z',
          },
        ],
        serverInfo,
      });
    }
    if (url.startsWith('/api/external_codex_sessions')) {
      return makeJson({
        ok: true,
        scoped: true,
        hasGitRepo: true,
        scopeKey: '/repo-subtab',
        sessions: [
          {
            sessionId: sid1,
            title: 'External Task One',
            cwd: '/repo-subtab',
            branch: 'dev',
            matchedVia: 'repo',
            updatedAt: '2026-12-03T01:00:00Z',
          },
        ],
        activeCount: 1,
        archivedCount: 0,
        totalCount: 1,
        locale: 'en',
        serverInfo,
      });
    }
    return makeJson({ ok: true, serverInfo });
  };

  const app = bootFullAppSandbox({
    fetchHandler,
    workspaceUris: ['/repo-subtab'],
    conversationId: 'coord-subtab',
  });
  try {
    await app.hooks.startPromise;
    const { doc, hooks } = app;
    const subtabsEl = doc.getElementById('archived-subtabs');
    const btnThreads = doc.getElementById('btn-archived-subtab-threads');
    const btnExt = doc.getElementById('btn-archived-subtab-ext');
    const cntThreads = doc.getElementById('cnt-archived-subtab-threads');
    const cntExt = doc.getElementById('cnt-archived-subtab-ext');
    const archEmpty = doc.getElementById('archived-empty');
    const archCard = doc.getElementById('archived-card');
    const archTasksSec = doc.getElementById('archived-tasks-section');
    const extSec = doc.getElementById('external-codex-section');

    // 1. Legacy backend without external_codex_sessions: #archived-subtabs stays hidden
    doc.getElementById('tab-archived').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(subtabsEl.hidden, true, '#archived-subtabs must remain hidden when capability is absent');
    assert.equal(extSec.hidden, true);
    assert.equal(archEmpty.hidden, false);
    assert.equal(archTasksSec.hidden, false);
    hooks.setArchivedSubtab('external_codex');
    assert.equal(hooks.getState().archivedSubtab, 'threads', 'Cannot enter external_codex subtab without capability');

    // 2. Enable external_codex_sessions: #archived-subtabs reveals cleanly, count=0, cntExt hidden before scan
    caps = ['compact_state_payload', 'codex_engine', 'coordinator_tasks', 'external_codex_sessions', 'external_codex_archive'];
    await hooks.refreshBoard(true);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(subtabsEl.hidden, false);
    assert.equal(subtabsEl.getAttribute('role'), 'tablist');
    assert.equal(btnThreads.getAttribute('role'), 'tab');
    assert.equal(btnExt.getAttribute('role'), 'tab');
    assert.equal(btnThreads.getAttribute('aria-selected'), 'true');
    assert.equal(btnExt.getAttribute('aria-selected'), 'false');
    assert.equal(cntThreads.textContent, '0');
    assert.equal(cntExt.hidden, true, 'External Codex badge stays hidden before first scan');
    assert.equal(requests.some((u) => u.startsWith('/api/external_codex_sessions')), false);

    // 3. Keyboard ArrowRight switches to external_codex -> hides empty/tasks, shows extSec, loads once
    btnThreads.focus();
    subtabsEl.dispatchEvent({ type: 'keydown', key: 'ArrowRight', target: btnThreads });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hooks.getState().archivedSubtab, 'external_codex');
    assert.equal(btnExt.getAttribute('aria-selected'), 'true');
    assert.equal(btnThreads.getAttribute('aria-selected'), 'false');
    assert.equal(archEmpty.hidden, true);
    assert.equal(archCard.hidden, true);
    assert.equal(archTasksSec.hidden, true);
    assert.equal(extSec.hidden, false);
    assert.equal(cntExt.hidden, false);
    assert.equal(cntExt.textContent, '1');

    // 4. Add 2 managed archived threads while on external_codex -> background poll updates count badge WITHOUT leaking #archived-card/#archived-tasks-section!
    managedArchived = [
      { threadId: 'thr-m-1', localId: 'thr-001', title: 'Arch 1', archived: true, bucket: 'archived' },
      { threadId: 'thr-m-2', localId: 'thr-002', title: 'Arch 2', archived: true, bucket: 'archived' },
    ];
    await hooks.refreshBoard(true);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(cntThreads.textContent, '2');
    assert.equal(archCard.hidden, true, '#archived-card must stay hidden while viewing External Codex');
    assert.equal(archTasksSec.hidden, true, '#archived-tasks-section must stay hidden while viewing External Codex');
    assert.equal(extSec.hidden, false);

    // 5. Keyboard ArrowLeft switches back to threads -> hides extSec, restores #archived-card and #archived-tasks-section
    btnExt.focus();
    subtabsEl.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', target: btnExt });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hooks.getState().archivedSubtab, 'threads');
    assert.equal(extSec.hidden, true);
    assert.equal(archEmpty.hidden, true);
    assert.equal(archCard.hidden, false);
    assert.equal(archTasksSec.hidden, false);

    // 6. Live 3-locale applyLocale updates subtabs labels, tooltips, and aria-label
    for (const [loc, expThreads, expExt, expAria] of [
      ['zh-CN', '已归档线程', '外部 Codex', '已归档分类'],
      ['zh-TW', '已封存執行緒', '外部 Codex', '已封存分類'],
      ['en', 'Archived Threads', 'External Codex', 'Archived sections'],
    ]) {
      hooks.applyLocale(loc);
      assert.equal(doc.getElementById('lbl-archived-subtab-threads').textContent, expThreads);
      assert.equal(doc.getElementById('lbl-archived-subtab-ext').textContent, expExt);
      assert.equal(subtabsEl.getAttribute('aria-label'), expAria);
      assert.ok(btnThreads.title.includes('2'));
    }
  } finally {
    app.cleanup();
  }
});
