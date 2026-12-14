import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs');
const UNICODE_TRIANGLE_RE = /[\u25B8\u25BE\u25B4\u25BA\u25BC\u25B6\u25C0\u25C2\u25C4]/;

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.ok(e > s, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

function createTodoTestDom({ initialLocale = 'en', initialHtml = '' } = {}) {
  const elementsById = new Map();
  let parseFragment = null;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g']);
  const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);

  function decodeEntities(s) {
    return String(s || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }

  class MiniClassList {
    constructor(owner) {
      this._el = owner;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(
        String(str || '')
          .trim()
          .split(/\s+/)
          .filter(Boolean),
      );
    }
    _syncToEl() {
      const next = [...this._set].join(' ');
      this._el._className = next;
      if (next || this._el._attrs.has('class')) {
        this._el._attrs.set('class', next);
      }
    }
    add(...tokens) {
      for (const t of tokens) if (t) this._set.add(t);
      this._syncToEl();
    }
    remove(...tokens) {
      for (const t of tokens) this._set.delete(t);
      this._syncToEl();
    }
    contains(t) {
      return this._set.has(t);
    }
    toggle(t, force) {
      const want = force === undefined ? !this._set.has(t) : Boolean(force);
      if (want) this._set.add(t);
      else this._set.delete(t);
      this._syncToEl();
      return want;
    }
  }

  function makeHtmlCollectionView(arr) {
    return new Proxy(arr, {
      get(target, prop) {
        if (prop === 'length') return target.length;
        if (prop === 'item') return (i) => target[Number(i)] || null;
        if (prop === 'namedItem') {
          return (name) =>
            target.find((el) => el && (el.id === name || el.getAttribute?.('name') === name)) ||
            null;
        }
        if (prop === Symbol.iterator) {
          return function* () {
            for (let i = 0; i < target.length; i += 1) yield target[i];
          };
        }
        if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) {
          return target[Number(prop)];
        }
        return undefined;
      },
      set() {
        return false;
      },
    });
  }

  function matchesSimpleSelector(el, rawSel) {
    if (!el || el.nodeType !== 1 || !rawSel) return false;
    const trimmed = String(rawSel).trim();
    if (!trimmed) return false;
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((part) => matchesSimpleSelector(el, part));
    }
    if (trimmed.includes('>')) {
      const parts = trimmed
        .split('>')
        .map((x) => x.trim())
        .filter(Boolean);
      let cur = el;
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (!cur || !matchesSimpleSelector(cur, parts[i])) return false;
        cur = cur.parentNode;
      }
      return true;
    }
    const parts = trimmed.match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) || [trimmed];
    if (parts.length > 1) {
      if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
      let cur = el.parentNode;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        while (cur && !matchesSimpleSelector(cur, parts[i])) cur = cur.parentNode;
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    }
    let rest = trimmed;
    const attrMatches = [];
    rest = rest.replace(
      /\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g,
      (_, k, v1, v2, v3) => {
        attrMatches.push([k.trim(), v1 ?? v2 ?? v3]);
        return '';
      },
    );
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
    for (const idVal of idMatches) if (el.id !== idVal) return false;
    for (const cls of clsMatches) if (!el.classList.contains(cls)) return false;
    for (const [k, v] of attrMatches) {
      if (!el.hasAttribute(k)) return false;
      if (v !== undefined && el.getAttribute(k) !== v) return false;
    }
    return true;
  }

  class MiniFragment {
    constructor() {
      this.nodeType = 11;
      this._children = [];
      this._childrenView = makeHtmlCollectionView(this._children);
    }
    get children() {
      return this._childrenView;
    }
    appendChild(node) {
      if (!node) return node;
      if (node.nodeType === 11) {
        for (const ch of [...node._children]) this.appendChild(ch);
        node._children.length = 0;
        return node;
      }
      if (node.parentNode && typeof node.parentNode._removeChild === 'function') {
        node.parentNode._removeChild(node);
      }
      node.parentNode = this;
      this._children.push(node);
      return node;
    }
  }

  class MiniElement {
    constructor(tagName = 'DIV', ownerDoc = null, namespaceURI = '') {
      this.nodeType = 1;
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.nodeName = this.tagName;
      const lowerTag = String(tagName || 'div').toLowerCase();
      this.namespaceURI = namespaceURI || (SVG_TAGS.has(lowerTag) ? SVG_NS : HTML_NS);
      this._ownerDoc = ownerDoc;
      this._id = '';
      this._className = '';
      this.classList = new MiniClassList(this);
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
      this._children = [];
      this._childrenView = makeHtmlCollectionView(this._children);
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
      this._rect = null;
      this._capturedPointers = new Set();
      this._listeners = [];
      this._lastRawHtml = '';
    }
    getBoundingClientRect() {
      if (this._rect) return { ...this._rect };
      return { top: 0, left: 0, width: 320, height: 32, bottom: 32, right: 320 };
    }
    setPointerCapture(pid) {
      this._capturedPointers.add(pid);
    }
    releasePointerCapture(pid) {
      this._capturedPointers.delete(pid);
    }
    hasPointerCapture(pid) {
      return this._capturedPointers.has(pid);
    }

    get children() {
      return this._childrenView;
    }
    get childNodes() {
      return this._childrenView;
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
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get firstElementChild() {
      return this._children[0] || null;
    }
    get nextElementSibling() {
      if (!this.parentNode || !this.parentNode._children) return null;
      const idx = this.parentNode._children.indexOf(this);
      return idx >= 0 ? this.parentNode._children[idx + 1] || null : null;
    }
    get className() {
      if (this.namespaceURI === SVG_NS) {
        return { baseVal: this._className, animVal: this._className };
      }
      return this._className;
    }
    set className(v) {
      if (this.namespaceURI === SVG_NS) {
        throw new TypeError('Cannot assign to read only property className of SVGElement');
      }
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
      if (this._children.length === 0) return this._textContent;
      const parts = [];
      if (this._textContent) parts.push(this._textContent);
      for (const ch of this._children) {
        const sub = ch.textContent;
        if (sub) parts.push(sub);
      }
      return parts.join('');
    }
    set textContent(v) {
      this._children.length = 0;
      this._textContent = String(v ?? '');
      this._lastRawHtml = '';
    }
    get innerHTML() {
      if (this._children.length === 0) {
        return this._lastRawHtml || this._textContent;
      }
      return this._children.map((c) => c.outerHTML).join('');
    }
    set innerHTML(html) {
      const raw = String(html ?? '');
      this._lastRawHtml = raw;
      this._textContent = '';
      this._children.length = 0;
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
      if (this.checked) attrParts.push('checked');
      for (const [k, v] of this._attrs.entries()) {
        if (
          k === 'id' ||
          k === 'class' ||
          k === 'open' ||
          k === 'hidden' ||
          k === 'disabled' ||
          k === 'checked'
        ) {
          continue;
        }
        attrParts.push(`${k}="${v}"`);
      }
      const openTag = attrParts.length ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
      if (VOID_TAGS.has(tag)) return openTag;
      const inner =
        this._children.length > 0
          ? this._children.map((c) => c.outerHTML).join('')
          : this._textContent;
      return `${openTag}${inner}</${tag}>`;
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v ?? '');
      this._attrs.set(key, val);
      if (key === 'id') this.id = val;
      else if (key === 'class') {
        this._className = val;
        this.classList._syncFromString(val);
      } else if (key === 'hidden') this.hidden = true;
      else if (key === 'open') this.open = true;
      else if (key === 'value') this._value = val;
      else if (key === 'title') this.title = val;
      else if (key === 'disabled') this.disabled = true;
      else if (key === 'checked') this.checked = true;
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
      else if (key === 'checked') this.checked = false;
    }
    getAttribute(k) {
      return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
    }
    hasAttribute(k) {
      return this._attrs.has(String(k));
    }
    _removeChild(node) {
      const idx = this._children.indexOf(node);
      if (idx >= 0) {
        this._children.splice(idx, 1);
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
        for (const ch of [...node._children]) this.appendChild(ch);
        node._children.length = 0;
        return node;
      }
      if (node.parentNode && typeof node.parentNode._removeChild === 'function') {
        node.parentNode._removeChild(node);
      }
      node.parentNode = this;
      this._children.push(node);
      return node;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      if (newNode.nodeType === 11) {
        for (const ch of [...newNode._children]) this.insertBefore(ch, refNode);
        newNode._children.length = 0;
        return newNode;
      }
      const idx = this._children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode && typeof newNode.parentNode._removeChild === 'function') {
        newNode.parentNode._removeChild(newNode);
      }
      const nextIdx = this._children.indexOf(refNode);
      newNode.parentNode = this;
      this._children.splice(nextIdx >= 0 ? nextIdx : this._children.length, 0, newNode);
      return newNode;
    }
    replaceChild(newNode, oldNode) {
      const idx = this._children.indexOf(oldNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode && typeof newNode.parentNode._removeChild === 'function') {
        newNode.parentNode._removeChild(newNode);
      }
      oldNode.parentNode = null;
      newNode.parentNode = this;
      this._children[idx] = newNode;
      return oldNode;
    }
    replaceChildren(...nodes) {
      for (const ch of this._children) ch.parentNode = null;
      this._children.length = 0;
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentNode && typeof this.parentNode._removeChild === 'function') {
        this.parentNode._removeChild(this);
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
        for (const ch of node._children || []) {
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
    removeEventListener(type, fn, capture = false) {
      const cap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
      this._listeners = this._listeners.filter(
        (item) => !(item.type === type && item.fn === fn && Boolean(item.capture) === cap),
      );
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
      if (!stopped && bubbles && this._ownerDoc && Array.isArray(this._ownerDoc._docListeners)) {
        for (const item of this._ownerDoc._docListeners) {
          if (item.type === type) item.fn(ev);
          if (stopped) break;
        }
      }
    }
    click() {
      if (this.disabled) return;
      if (this.tagName === 'INPUT' && this.getAttribute('type') === 'checkbox') {
        this.checked = !this.checked;
      }
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
    }
    blur() {
      if (this._ownerDoc && this._ownerDoc.activeElement === this) {
        this._ownerDoc.activeElement = null;
      }
    }
    setSelectionRange() {}
    scrollIntoView() {}
  }

  parseFragment = function parseFragmentImpl(html, ownerDoc) {
    const root = new MiniFragment();
    const stack = [root];
    const tokenRe = /<(\/?)([A-Za-z0-9-]+)((?:\s+[^>]*?)?)\s*(\/?)>/g;
    let lastIdx = 0;
    let m;
    while ((m = tokenRe.exec(html))) {
      const textBefore = html.slice(lastIdx, m.index);
      if (textBefore) {
        const parent = stack[stack.length - 1];
        if (parent && parent.nodeType === 1 && parent._children.length === 0) {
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
      const parentNs = stack[stack.length - 1]?.namespaceURI || HTML_NS;
      const elNs =
        tag === 'svg'
          ? SVG_NS
          : SVG_TAGS.has(tag)
            ? SVG_NS
            : parentNs === SVG_NS
              ? SVG_NS
              : HTML_NS;
      const el = new MiniElement(tag, ownerDoc, elNs);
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
      if (parent && parent.nodeType === 1 && parent._children.length === 0) {
        parent._textContent += decodeEntities(tailText);
      }
    }
    return root._children;
  };

  const bodyEl = new MiniElement('BODY', null, HTML_NS);
  const docEl = new MiniElement('HTML', null, HTML_NS);
  docEl.lang = initialLocale;

  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: docEl,
    body: bodyEl,
    _docListeners: [],
    createElement: (tag) => new MiniElement(tag, doc, HTML_NS),
    createElementNS: (ns, tag) => new MiniElement(tag, doc, ns || HTML_NS),
    createDocumentFragment: () => new MiniFragment(),
    getElementById: (id) => {
      if (!id) return null;
      return bodyEl.querySelector(`#${id}`) || null;
    },
    querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
    querySelector: (sel) => bodyEl.querySelector(sel),
    addEventListener: (type, fn, cap = false) => {
      doc._docListeners.push({ type, fn, capture: Boolean(cap) });
    },
    removeEventListener: (type, fn, cap = false) => {
      const capFlag = Boolean(cap);
      doc._docListeners = doc._docListeners.filter(
        (item) => !(item.type === type && item.fn === fn && Boolean(item.capture) === capFlag),
      );
    },
    dispatchEvent: (evOrType) => {
      const ev = typeof evOrType === 'string' ? { type: evOrType } : { ...evOrType };
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      for (const item of [...doc._docListeners]) {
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
        for (const ch of node._children || []) {
          if (ch.id) elementsById.set(ch.id, ch);
          registerIds(ch);
        }
      };
      registerIds(bodyEl);
    }
  }

  return { doc, docEl };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function bootDossierTodoSandbox({
  onFetch,
  workspaceUris = ['/repo-todo'],
  hasAuxPane = true,
  initialLocale = 'en',
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createTodoTestDom({ initialLocale, initialHtml: htmlSrc });

  let fakeNow = Date.UTC(2026, 11, 3, 18, 0, 0);
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNow]));
    }
    static now() {
      return fakeNow;
    }
  };

  const activeIntervals = new Map();
  let nextIntervalId = 1;
  const winListeners = new Map();
  const auxPaneCalls = [];
  const copiedTexts = [];
  const fetchCalls = [];
  const nativeDialogs = [];
  let workspaceListener = null;

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_TEST_DOSSIER = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    EXPECTED_SERVER_API_REVISION,\n` +
      `    supportsCoordinatorTaskDossier: typeof supportsCoordinatorTaskDossier === 'function' ? supportsCoordinatorTaskDossier : null,\n` +
      `    supportsTaskDossierTodoEdit: typeof supportsTaskDossierTodoEdit === 'function' ? supportsTaskDossierTodoEdit : null,\n` +
      `    supportsTaskDossierTodoAdvance: typeof supportsTaskDossierTodoAdvance === 'function' ? supportsTaskDossierTodoAdvance : null,\n` +
      `    supportsTaskDossierTodoReorder: typeof supportsTaskDossierTodoReorder === 'function' ? supportsTaskDossierTodoReorder : null,\n` +
      `    openTaskDossierDrawer: typeof openTaskDossierDrawer === 'function' ? openTaskDossierDrawer : null,\n` +
      `    closeTaskDossierDrawer: typeof closeTaskDossierDrawer === 'function' ? closeTaskDossierDrawer : null,\n` +
      `    openThreadDrawer: typeof openThreadDrawer === 'function' ? openThreadDrawer : null,\n` +
      `    openSettingsScreen: typeof openSettingsScreen === 'function' ? openSettingsScreen : null,\n` +
      `    loadTaskDossier: typeof loadTaskDossier === 'function' ? loadTaskDossier : null,\n` +
      `    renderTaskDossierOverviewPane: typeof renderTaskDossierOverviewPane === 'function' ? renderTaskDossierOverviewPane : null,\n` +
      `    pollOpenTaskDossierIfRefreshing: typeof pollOpenTaskDossierIfRefreshing === 'function' ? pollOpenTaskDossierIfRefreshing : null,\n` +
      `    runTaskDossierAction: typeof runTaskDossierAction === 'function' ? runTaskDossierAction : null,\n` +
      `    switchTab: typeof switchBoardTab === 'function' ? switchBoardTab : null,\n` +
      `    refreshBoard,\n` +
      `    applyLocale,\n` +
      `    resetTasksUiState,\n` +
      `    getState: () => ({\n` +
      `      scopeEpoch,\n` +
      `      openDossierTaskKey: typeof openDossierTaskKey !== 'undefined' ? openDossierTaskKey : '',\n` +
      `      dossierActiveView: typeof dossierActiveView !== 'undefined' ? dossierActiveView : '',\n` +
      `      dossierData: typeof dossierData !== 'undefined' ? dossierData : null,\n` +
      `      dossierToastText: typeof dossierToastState !== 'undefined' ? dossierToastState.text : '',\n` +
      `      dossierToastTone: typeof dossierToastState !== 'undefined' ? dossierToastState.tone : '',\n` +
      `      dossierActionBusy: typeof dossierActionBusy !== 'undefined' ? dossierActionBusy : false,\n` +
      `      dossierTodoAddOpen: typeof dossierTodoAddOpen !== 'undefined' ? dossierTodoAddOpen : false,\n` +
      `      dossierTodoAddDraft: typeof dossierTodoAddDraft !== 'undefined' ? dossierTodoAddDraft : '',\n` +
      `      dossierTodoEditIndex: typeof dossierTodoEditIndex !== 'undefined' ? dossierTodoEditIndex : -1,\n` +
      `      dossierTodoEditHash: typeof dossierTodoEditHash !== 'undefined' ? dossierTodoEditHash : '',\n` +
      `      dossierTodoEditDraft: typeof dossierTodoEditDraft !== 'undefined' ? dossierTodoEditDraft : '',\n` +
      `      dossierTodoAdvanceOpenIndex: typeof dossierTodoAdvanceOpenIndex !== 'undefined' ? dossierTodoAdvanceOpenIndex : -1,\n` +
      `      dossierTodoAdvanceOpenHash: typeof dossierTodoAdvanceOpenHash !== 'undefined' ? dossierTodoAdvanceOpenHash : '',\n` +
      `      dossierTodoAdvanceDraft: typeof dossierTodoAdvanceDraft !== 'undefined' ? dossierTodoAdvanceDraft : '',\n` +
      `      dossierTodoSelectedIndices: typeof dossierTodoSelectedIndices !== 'undefined' ? [...dossierTodoSelectedIndices] : [],\n` +
      `      dossierTodoSelectedKeys: typeof dossierTodoSelectedKeys !== 'undefined' ? [...dossierTodoSelectedKeys] : [],\n` +
      `      dossierTodoBulkDraft: typeof dossierTodoBulkDraft !== 'undefined' ? dossierTodoBulkDraft : '',\n` +
      `      dossierTodoConflictNotice: typeof dossierTodoConflictNotice !== 'undefined' ? dossierTodoConflictNotice : '',\n` +
      `      dossierTodoDragActive: typeof dossierTodoDragState !== 'undefined' ? Boolean(dossierTodoDragState) : false,\n` +
      `      dossierTodoDragStarted: typeof dossierTodoDragState !== 'undefined' && dossierTodoDragState ? Boolean(dossierTodoDragState.started) : false,\n` +
      `      deferredDossierOverviewRefresh: typeof deferredDossierOverviewRefresh !== 'undefined' ? Boolean(deferredDossierOverviewRefresh) : false,\n` +
      `      deferredDossierSnapshot: typeof deferredDossierSnapshot !== 'undefined' ? Boolean(deferredDossierSnapshot) : false,\n` +
      `      activeModalMode: typeof activeModalCtx !== 'undefined' && activeModalCtx ? activeModalCtx.mode : '',\n` +
      `      todoSlashMenuOpen: typeof todoSlashMenuOpen !== 'undefined' ? Boolean(todoSlashMenuOpen) : false,\n` +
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
    let body = null;
    if (typeof init?.body === 'string' && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    fetchCalls.push({ url, method, body });
    const res = await onFetch({ url, method, body, init });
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
    innerWidth: 460,
    innerHeight: 760,
    localStorage: localStorageObj,
    alert: (m) => nativeDialogs.push({ type: 'alert', m }),
    confirm: (m) => {
      nativeDialogs.push({ type: 'confirm', m });
      return true;
    },
    prompt: (m) => {
      nativeDialogs.push({ type: 'prompt', m });
      return '';
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    sidecar: {
      conversationId: 'conv-coord-1',
      getWorkspaceUris: async () => workspaceUris,
      onWorkspaceChange: (fn) => {
        workspaceListener = fn;
      },
      fetch: fetchImpl,
      ...(hasAuxPane
        ? {
            ui: {
              toggleAuxPane: (arg) => auxPaneCalls.push(arg),
            },
          }
        : {}),
    },
  };

  const sandbox = {
    window: windowObj,
    document: doc,
    location: windowObj.location,
    localStorage: localStorageObj,
    navigator: {
      clipboard: {
        writeText: async (txt) => copiedTexts.push(String(txt || '')),
      },
    },
    getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', backgroundColor: 'rgb(19, 20, 22)' }),
    fetch: fetchImpl,
    AbortController,
    MutationObserver: class {
      constructor() {}
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    },
    Date: FakeDate,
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
    TypeError,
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
    alert: windowObj.alert,
    confirm: windowObj.confirm,
    prompt: windowObj.prompt,
    console,
    globalThis: null,
  };
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;

  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const rawApi = sandbox.__PT_TEST_DOSSIER;
  const api = {
    ...rawApi,
    getState: () => {
      const s = rawApi.getState();
      return {
        ...s,
        dossierTodoSelectedIndices: Array.from(s.dossierTodoSelectedIndices || [], (n) => Number(n)),
        dossierTodoSelectedKeys: Array.from(s.dossierTodoSelectedKeys || [], (k) => String(k)),
      };
    },
  };
  await api.startPromise;

  return {
    api,
    doc,
    docEl,
    windowObj,
    winListeners,
    fetchCalls,
    auxPaneCalls,
    copiedTexts,
    nativeDialogs,
    triggerWorkspaceChange: async (nextWs) => {
      if (workspaceListener) {
        workspaceListener([nextWs]);
        await flushMicrotasks(8);
      }
    },
    cleanup: () => {
      activeIntervals.clear();
    },
  };
}

function makeTodoRecord(idx, text, checked = false, lineIndex = idx + 4, lineHashOverride = '', extra = null) {
  const indent = extra && typeof extra.indent === 'string' ? extra.indent : '';
  const rawLine = `${indent}- [${checked ? 'x' : ' '}] ${text}`;
  const hashBase = `${checked ? 'x' : ' '}:${rawLine}`;
  let h = 2166136261;
  for (let i = 0; i < hashBase.length; i += 1) {
    h ^= hashBase.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const lineHash =
    String(lineHashOverride || '').trim() ||
    `${(h >>> 0).toString(16).padStart(8, '0')}abcd1234`.slice(0, 16);
  return {
    todoIndex: idx,
    lineIndex,
    indent,
    marker: '-',
    checked,
    text,
    rawLine,
    lineHash,
    inTodosSection: true,
    ...(extra && typeof extra === 'object' ? extra : {}),
  };
}

function buildTodoDossierMarkdown(title, todos, extraSection = '## Background & Goals\n\nSummary text.') {
  const lines = [`# ${title}`, '', extraSection, '', '## Roadmap & Todos', ''];
  if (todos.length === 0) {
    lines.push('_No roadmap items yet (add `- [ ] ...`)._');
  } else {
    for (const td of todos) {
      lines.push(`- [${td.checked ? 'x' : ' '}] ${td.text}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function summarizeTodos(todos) {
  if (!todos.length) return null;
  const done = todos.filter((x) => x.checked).length;
  const next = todos.find((x) => !x.checked);
  return {
    total: todos.length,
    done,
    nextTodo: next ? next.text : '',
  };
}

test('Static contracts: rev 38, 48 capabilities, 3-locale I18N symmetry, CSS light/dark & <=320px, zero U+00B7 & triangles, 19 CSS infinite blocks, strict LF (#57/#66)', () => {
  const selfRaw = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfRaw.includes('\r'), false, 'Test file must use strict LF');
  assert.equal(selfRaw.charCodeAt(0) === 0xfeff, false, 'Test file must not have BOM');
  assert.equal(selfRaw.endsWith('\n'), true, 'Test file must end with trailing LF');
  assert.equal(selfRaw.endsWith('\n\n'), false, 'Test file must not end with blank line');
  assert.equal(selfRaw.includes('\u00B7'), false, 'Test file must not contain U+00B7');
  assert.equal(UNICODE_TRIANGLE_RE.test(selfRaw), false, 'Test file must not contain Unicode triangles');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const html = readLf(HTML_PATH);
  const css = readLf(CSS_PATH);
  const app = readLf(APP_JS_PATH);
  const main = readLf(MAIN_MJS_PATH);

  for (const [name, src] of [
    ['sidecars/threads/index.html', html],
    ['sidecars/threads/theme.css', css],
    ['sidecars/threads/app.js', app],
    ['sidecars/threads/main.mjs', main],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${name} must not contain U+00B7`);
    assert.equal(UNICODE_TRIANGLE_RE.test(src), false, `${name} must not contain Unicode triangles`);
  }

  assert.match(main, /const\s+SERVER_API_REVISION\s*=\s*44\s*;/);
  assert.match(app, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*44\s*;/);
  assert.doesNotMatch(app, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);

  const capsMatch = main.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const capItems = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(capItems.length, 54, `Expected 54 capabilities, got ${capItems.length}`);
  assert.ok(app.includes("serverCapabilities.has('task_dossier_todo_edit')"));
  assert.ok(app.includes("serverCapabilities.has('task_dossier_todo_advance')"));
  assert.ok(app.includes("serverCapabilities.has('task_dossier_todo_reorder')"));
  assert.ok(app.includes('gripVertical:'), 'ICONS.gripVertical SVG icon must exist');

  // CSS invariants: 19 infinite rules, zero transition: all, .o2-time color, dark/light & <=320px styles
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/transition\s*:\s*all\b/i.test(cssNoComments), false, 'Must never use transition: all');
  assert.match(css, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);/);
  let infCount = 0;
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let bm;
  while ((bm = blockRe.exec(cssNoComments)) !== null) {
    if (/\binfinite\b/.test(bm[2])) infCount += 1;
  }
  assert.equal(infCount, 19, `Expected strictly 19 infinite CSS rules, got ${infCount}`);

  for (const marker of [
    '.pt-dossier-todo-conflict',
    '.pt-dossier-todo-toolbar',
    '.pt-dossier-todo-list',
    '.pt-dossier-todo-item',
    '.pt-dossier-todo-item[data-todo-depth]:not([data-todo-depth="0"])',
    '.pt-dossier-todo-item[data-todo-depth="1"]',
    '.pt-dossier-todo-item[data-todo-depth="2"]',
    '.pt-dossier-todo-item[data-todo-indent="3"]',
    '.pt-dossier-todo-item[data-todo-depth]:not([data-todo-depth="0"]) > .pt-dossier-todo-row::before',
    '.pt-dossier-todo-item[data-todo-depth]:not([data-todo-depth="0"]) > .pt-dossier-todo-row::after',
    '.pt-dossier-todo-item.is-dragging',
    '.pt-dossier-todo-item.is-drop-before::before',
    '.pt-dossier-todo-item.is-drop-after::after',
    '.pt-dossier-todo-reorder',
    '.pt-dossier-todo-drag',
    '.pt-dossier-todo-move-btn',
    '.pt-dossier-todo-edit-row',
    '.pt-dossier-todo-adv-tray',
    '.pt-dossier-todo-bulkbar',
    ':root[data-theme="light"] .pt-dossier-todo-conflict',
    ':root[data-theme="light"] .pt-dossier-todo-item',
    ':root[data-theme="light"] .pt-dossier-todo-item[data-todo-depth]:not([data-todo-depth="0"]):not(.is-selected):not(.is-dragging):not(.is-advancing)',
    ':root[data-theme="light"] .pt-dossier-todo-item[data-todo-depth]:not([data-todo-depth="0"]) > .pt-dossier-todo-row::before',
    ':root[data-theme="light"] .pt-dossier-todo-item.is-dragging',
    ':root[data-theme="light"] .pt-dossier-todo-bulkbar',
  ]) {
    assert.ok(css.includes(marker), `Missing CSS marker ${marker} in theme.css`);
  }
  const mq360Idx = css.indexOf('@media (max-width: 360px)');
  assert.ok(mq360Idx > 0);
  const mq360Slice = css.slice(mq360Idx);
  assert.ok(mq360Slice.includes('.pt-dossier-todo-reorder'));
  assert.ok(mq360Slice.includes('.pt-dossier-todo-item[data-todo-depth="1"]'));
  assert.ok(mq360Slice.includes('.pt-dossier-todo-item[data-todo-depth="2"]'));
  assert.ok(mq360Slice.includes('.pt-dossier-todo-item[data-todo-indent="3"]'));
  const mq320Idx = css.indexOf('@media (max-width: 320px)');
  assert.ok(mq320Idx > 0);
  const mq320Slice = css.slice(mq320Idx);
  assert.ok(mq320Slice.includes('.pt-dossier-todo-add-row'));
  assert.ok(mq320Slice.includes('.pt-dossier-todo-bulkbar-row'));
  assert.ok(mq320Slice.includes('.pt-dossier-todo-item[data-todo-depth="1"]'));
  assert.ok(mq320Slice.includes('.pt-dossier-todo-item[data-todo-indent="3"]'));
  // Ensure nested guide pseudo-elements stay on > .pt-dossier-todo-row and never collide with .is-drop-before::before / .is-drop-after::after
  assert.equal(/\.pt-dossier-todo-item[^\s,{]*\[data-todo-(?:depth|indent)[^\]]*\][^\s,{]*::(?:before|after)\b/.test(cssNoComments), false);

  // 3-locale I18N parity
  const i18nSlice = sliceBetween(app, 'const I18N = {', 'let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const requiredKeys = [
    'dossierTodoAddBtn',
    'dossierTodoAddPh',
    'dossierTodoEditPh',
    'dossierTodoSaveBtn',
    'dossierTodoEditBtn',
    'dossierTodoDeleteBtn',
    'dossierTodoAdvanceBtn',
    'dossierTodoSendCoordBtn',
    'dossierTodoBulkAdvanceBtn',
    'dossierTodoClearBtn',
    'dossierTodoSelectedBadge',
    'dossierTodoAdvSingleHeader',
    'dossierTodoAdvNotePh',
    'dossierTodoBulkNotePh',
    'dossierTodoSelectTip',
    'dossierTodoSelectAria',
    'dossierTodoToggleAria',
    'dossierTodoEmptyHint',
    'dossierTodoErrEmpty',
    'dossierTodoErrTooLong',
    'dossierTodoAdvNoteTooLong',
    'dossierTodoAdvTooMany',
    'dossierTodoAddedToast',
    'dossierTodoUpdatedToast',
    'dossierTodoToggledToast',
    'dossierTodoDeletedToast',
    'dossierTodoAdvanceSuccessToast',
    'dossierTodoAdvanceDedupToast',
    'dossierTodoConflictNotice',
    'dossierTodoConflictToast',
    'dossierTodoDeleteModalTitle',
    'dossierTodoDeleteModalWarn',
    'dossierTodoDeleteModalConfirm',
    'dossierTodoEditUnsupported',
    'dossierTodoAdvanceUnsupported',
    'dossierTodoDragTip',
    'dossierTodoDragAria',
    'dossierTodoMoveUpTip',
    'dossierTodoMoveUpAria',
    'dossierTodoMoveDownTip',
    'dossierTodoMoveDownAria',
    'dossierTodoReorderedToast',
    'dossierTodoReorderUnsupported',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18nCtx.I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const k of requiredKeys) {
      assert.ok(k in dict, `Missing I18N.${loc}.${k}`);
      const rendered = typeof dict[k] === 'function' ? dict[k](2, 'Demo') : dict[k];
      assert.ok(String(rendered).trim().length > 0, `Empty I18N.${loc}.${k}`);
      assert.equal(String(rendered).includes('\u00B7'), false, `U+00B7 in I18N.${loc}.${k}`);
    }
  }
});

test('Capability gating: legacy static fallback vs todo_edit vs todo_edit + todo_advance (#57)', async () => {
  let caps = ['coordinator_tasks', 'coordinator_task_dossier'];
  let todos = [
    makeTodoRecord(0, 'Pending task `foo`', false),
    makeTodoRecord(1, 'Completed task ~~old~~', true),
  ];
  let mdOverride = null;
  const postActions = [];

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      const serverInfo = { apiRevision: 26, capabilities: caps };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Capability Test Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postActions.push(body);
        return { json: { ok: true, action: body.action, serverInfo } };
      }
      if (url.startsWith('/api/task_dossier')) {
        const content = mdOverride ?? buildTodoDossierMarkdown('[tsk-001] Caps', todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Capability Test Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: summarizeTodos(todos),
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content,
              contentSha256: 'sha-caps-1',
              roadmapSummary: summarizeTodos(todos),
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-03T12:00:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    const pane = doc.getElementById('dossier-pane-overview');

    // 1. Without task_dossier_todo_edit: strictly preserves legacy Markdown fallback
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);
    assert.equal(api.supportsTaskDossierTodoEdit(), false);
    assert.equal(api.supportsTaskDossierTodoAdvance(), false);
    assert.ok(pane.querySelector('#dossier-overview-todos'));
    assert.equal(pane.querySelectorAll('.pt-md-task-item').length, 2);
    assert.equal(pane.querySelector('input[type="checkbox"][data-action="dossier-todo-toggle"]'), null);
    assert.equal(pane.querySelector('[data-action="dossier-todo-open-add"]'), null);

    // Programmatic gated calls do not send POST when capability missing
    const gatedAdd = await api.runTaskDossierAction('add_todo', { text: 'Blocked' });
    assert.equal(gatedAdd, null);
    assert.equal(postActions.length, 0);

    // 2. Enable task_dossier_todo_edit only -> renders checkboxes, + Add, Edit, Delete, inline MD; NO Advance/select
    caps = ['coordinator_tasks', 'coordinator_task_dossier', 'task_dossier_todo_edit'];
    await api.refreshBoard(true);
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    assert.equal(api.supportsTaskDossierTodoEdit(), true);
    assert.equal(api.supportsTaskDossierTodoAdvance(), false);
    assert.equal(pane.querySelectorAll('input[type="checkbox"][data-action="dossier-todo-toggle"]').length, 2);
    assert.ok(pane.querySelector('[data-action="dossier-todo-open-add"]'));
    assert.equal(pane.querySelectorAll('[data-action="dossier-todo-start-edit"]').length, 2);
    assert.equal(pane.querySelectorAll('[data-action="dossier-todo-delete"]').length, 2);
    assert.equal(pane.querySelector('[data-action="dossier-todo-open-advance"]'), null);
    assert.equal(pane.querySelector('[data-action="dossier-todo-select"]'), null);
    assert.ok(pane.querySelector('.pt-dossier-todo-text code'));
    assert.ok(pane.querySelector('.pt-dossier-todo-text del'));

    // 3. Empty todos with plain bullet list preserves static markdown above "+ Add Todo" CTA
    todos = [];
    mdOverride = '# [tsk-001] Plain Bullets\n\n## Roadmap & Todos\n\n+ Plain phase bullet\n';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    assert.ok(pane.querySelector('.pt-dossier-roadmap-box'));
    assert.ok(pane.querySelector('.pt-dossier-todos-static'));
    assert.ok(pane.querySelector('.pt-dossier-todos-static').innerHTML.includes('Plain phase bullet'));
    assert.ok(pane.querySelector('[data-action="dossier-todo-open-add"]'));

    // 4. Enable task_dossier_todo_advance -> Advance & multi-select appear ONLY on unchecked items
    mdOverride = null;
    todos = [
      makeTodoRecord(0, 'Unchecked item', false),
      makeTodoRecord(1, 'Checked item', true),
    ];
    caps = [
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
    ];
    await api.refreshBoard(true);
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    const advBtns = pane.querySelectorAll('[data-action="dossier-todo-open-advance"]');
    const selBtns = pane.querySelectorAll('[data-action="dossier-todo-select"]');
    assert.equal(advBtns.length, 1);
    assert.equal(advBtns[0].dataset.todoIndex, '0');
    assert.equal(selBtns.length, 1);
    assert.equal(selBtns[0].dataset.todoIndex, '0');
  } finally {
    env.cleanup();
  }
});

test('Toggle complete/uncheck: exact payload, optimistic progress update, double-click lock, & rollback on failure (#57)', async () => {
  let todos = [
    makeTodoRecord(0, 'Task A', false),
    makeTodoRecord(1, 'Task B', true),
  ];
  let sha = 'sha-v1';
  let holdToggleResolve = null;
  let failNextToggle = false;
  const postedActions = [];
  const serverInfo = {
    apiRevision: 26,
    capabilities: [
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
    ],
  };

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Toggle Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (failNextToggle) {
          return { status: 500, json: { ok: false, error: 'Simulated disk write failure', serverInfo } };
        }
        return new Promise((resolve) => {
          holdToggleResolve = () => {
            todos = todos.map((td) =>
              td.todoIndex === body.todoIndex ? makeTodoRecord(td.todoIndex, td.text, Boolean(body.checked)) : td,
            );
            sha = 'sha-v2';
            const nextSummary = summarizeTodos(todos);
            resolve({
              json: {
                ok: true,
                action: 'toggle_todo',
                task: {
                  taskKey: 'tsk-001',
                  localId: 'tsk-001',
                  title: 'Toggle Task',
                  status: 'active',
                  briefPath: '.agents/tasks/tsk-001.md',
                  roadmapSummary: nextSummary,
                },
                dossier: {
                  exists: true,
                  briefPath: '.agents/tasks/tsk-001.md',
                  content: buildTodoDossierMarkdown('[tsk-001] Toggle Task', todos),
                  contentSha256: sha,
                  roadmapSummary: nextSummary,
                  todos,
                  hasTodosSection: true,
                  updatedAt: '2026-12-03T12:05:00.000Z',
                },
                todo: todos[body.todoIndex],
                serverInfo,
              },
            });
          };
        });
      }
      if (url.startsWith('/api/task_dossier')) {
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Toggle Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Toggle Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-03T12:00:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc, fetchCalls } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);

    const pane = doc.getElementById('dossier-pane-overview');
    assert.ok(pane.querySelector('.pt-ctask-cnt.is-roadmap').textContent.includes('1/2'));

    // Click first checkbox -> optimistic progress goes 2/2 (100%) and controls disable while pending
    const chk0 = pane.querySelectorAll('input[type="checkbox"][data-action="dossier-todo-toggle"]')[0];
    const expectedHash0 = todos[0].lineHash;
    chk0.click();
    await flushMicrotasks(2);

    assert.equal(api.getState().dossierActionBusy, true);
    assert.ok(pane.querySelector('.pt-ctask-cnt.is-roadmap').textContent.includes('2/2'));
    assert.ok(pane.querySelector('.pt-dossier-progress-fill').classList.contains('is-done'));
    assert.equal(
      pane.querySelectorAll('input[type="checkbox"][data-action="dossier-todo-toggle"]')[0].disabled,
      true,
    );

    // Double-click while busy must NOT issue second POST
    pane.querySelectorAll('input[type="checkbox"][data-action="dossier-todo-toggle"]')[1].click();
    await flushMicrotasks(2);
    assert.equal(postedActions.length, 1);

    // Verify strict POST & payload
    const postReq = fetchCalls.filter((c) => c.url === '/api/task_dossier_action').at(-1);
    assert.equal(postReq.method, 'POST');
    assert.equal(fetchCalls.some((c) => c.url.includes('_get')), false);
    assert.equal(postedActions[0].action, 'toggle_todo');
    assert.equal(postedActions[0].todoIndex, 0);
    assert.equal(postedActions[0].lineIndex, todos[0].lineIndex);
    assert.equal(postedActions[0].lineHash, expectedHash0);
    assert.equal(postedActions[0].checked, true);
    assert.equal(postedActions[0].expectedBaseSha256, 'sha-v1');

    // Resolve -> busy clears and controls re-enable
    holdToggleResolve();
    await flushMicrotasks(6);
    assert.equal(api.getState().dossierActionBusy, false);
    assert.equal(
      pane.querySelectorAll('input[type="checkbox"][data-action="dossier-todo-toggle"]')[0].disabled,
      false,
    );
    assert.equal(api.getState().dossierData.dossier.contentSha256, 'sha-v2');

    // Uncheck fails with 500 -> optimistic state rolls back to 2/2 completed!
    failNextToggle = true;
    pane.querySelectorAll('input[type="checkbox"][data-action="dossier-todo-toggle"]')[0].click();
    await flushMicrotasks(6);
    assert.ok(pane.querySelector('.pt-ctask-cnt.is-roadmap').textContent.includes('2/2'));
    assert.equal(api.getState().dossierToastTone, 'err');
    assert.ok(api.getState().dossierToastText.includes('Simulated disk write failure'));
  } finally {
    env.cleanup();
  }
});

test('Inline add & edit: IME composition guard, cursor/DOM preservation on input, Esc cancel without closing drawer, and Enter submit (#57)', async () => {
  let todos = [
    makeTodoRecord(0, 'Implement `parser` and **bold**', false),
  ];
  let sha = 'sha-ime-1';
  const postedActions = [];
  const serverInfo = {
    apiRevision: 26,
    capabilities: [
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
    ],
  };

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'IME Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body.action === 'add_todo') {
          const nextIdx = todos.length;
          todos = [...todos, makeTodoRecord(nextIdx, body.text, false)];
        } else if (body.action === 'edit_todo') {
          todos = todos.map((td) =>
            td.todoIndex === body.todoIndex ? makeTodoRecord(td.todoIndex, body.text, td.checked) : td,
          );
        }
        sha = `sha-ime-${postedActions.length + 1}`;
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            action: body.action,
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'IME Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] IME Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-03T12:10:00.000Z',
            },
            todo: todos[body.action === 'add_todo' ? todos.length - 1 : body.todoIndex],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'IME Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] IME Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-03T12:00:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);

    const pane = doc.getElementById('dossier-pane-overview');

    // 1. Open inline add -> focuses #dossier-todo-add-input
    pane.querySelector('[data-action="dossier-todo-open-add"]').click();
    const addInput = doc.getElementById('dossier-todo-add-input');
    assert.ok(addInput);
    assert.equal(doc.activeElement, addInput);

    // Input keystrokes preserve DOM node identity & focus (excluded from ovSig)
    addInput.value = 'Draft new item';
    addInput.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(doc.getElementById('dossier-todo-add-input'), addInput);
    assert.equal(api.getState().dossierTodoAddDraft, 'Draft new item');

    // Silent background reload with unchanged SHA must NOT recreate input node
    await api.loadTaskDossier('tsk-001', { silent: true });
    assert.equal(doc.getElementById('dossier-todo-add-input'), addInput);

    // IME composition Enter guards (isComposing: true, keyCode: 229, compositionstart/end)
    addInput.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, bubbles: true });
    addInput.dispatchEvent({ type: 'keydown', key: 'Enter', keyCode: 229, bubbles: true });
    addInput.dispatchEvent({ type: 'compositionstart', bubbles: true });
    addInput.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
    await flushMicrotasks(4);
    assert.equal(postedActions.length, 0, 'IME Enter must NOT submit add_todo');

    addInput.value = 'Add after IME';
    addInput.dispatchEvent({ type: 'compositionend', bubbles: true });

    // Esc closes add without submitting and keeps View D open
    addInput.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    await flushMicrotasks(3);
    assert.equal(postedActions.length, 0);
    assert.equal(doc.getElementById('dossier-todo-add-input'), null);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, false);

    // Reopen and submit via plain Enter
    pane.querySelector('[data-action="dossier-todo-open-add"]').click();
    const addInput2 = doc.getElementById('dossier-todo-add-input');
    addInput2.value = 'Ship interactive todos';
    addInput2.dispatchEvent({ type: 'input', bubbles: true });
    addInput2.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, bubbles: true });
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 1);
    assert.deepEqual(
      {
        action: postedActions[0].action,
        text: postedActions[0].text,
        expectedBaseSha256: postedActions[0].expectedBaseSha256,
      },
      { action: 'add_todo', text: 'Ship interactive todos', expectedBaseSha256: 'sha-ime-1' },
    );
    assert.equal(doc.getElementById('dossier-todo-add-input'), null);
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-item').length, 2);

    // 2. Inline Edit: pre-filled with raw Markdown, preserves node on input, IME guard, Esc cancels, Enter saves
    const oldHash0 = todos[0].lineHash;
    pane.querySelectorAll('[data-action="dossier-todo-start-edit"]')[0].click();
    const editInput = doc.getElementById('dossier-todo-edit-input');
    assert.ok(editInput);
    assert.equal(editInput.value, 'Implement `parser` and **bold**');
    assert.equal(doc.activeElement, editInput);

    editInput.value = 'Updated `parser` text';
    editInput.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(doc.getElementById('dossier-todo-edit-input'), editInput);
    assert.equal(api.getState().dossierTodoEditDraft, 'Updated `parser` text');

    editInput.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, bubbles: true });
    await flushMicrotasks(3);
    assert.equal(postedActions.length, 1, 'IME Enter must NOT submit edit_todo');

    // Esc cancels edit cleanly and does not close View D
    editInput.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    assert.equal(doc.getElementById('dossier-todo-edit-input'), null);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, false);

    // Reopen edit and submit with plain Enter
    pane.querySelectorAll('[data-action="dossier-todo-start-edit"]')[0].click();
    const editInput2 = doc.getElementById('dossier-todo-edit-input');
    editInput2.value = 'Final `parser` **updated**';
    editInput2.dispatchEvent({ type: 'input', bubbles: true });
    editInput2.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, bubbles: true });
    await flushMicrotasks(6);

    assert.equal(postedActions.length, 2);
    assert.equal(postedActions[1].action, 'edit_todo');
    assert.equal(postedActions[1].todoIndex, 0);
    assert.equal(postedActions[1].lineIndex, todos[0].lineIndex);
    assert.equal(postedActions[1].lineHash, oldHash0);
    assert.equal(postedActions[1].text, 'Final `parser` **updated**');
    assert.equal(postedActions[1].expectedBaseSha256, 'sha-ime-2');
    const renderedTextHtml = pane.querySelectorAll('.pt-dossier-todo-text')[0].innerHTML;
    assert.ok(renderedTextHtml.includes('<code>parser</code>'));
    assert.ok(renderedTextHtml.includes('<strong>updated</strong>'));
  } finally {
    env.cleanup();
  }
});

test('Delete via #pt-modal (dossier_todo_delete): zero native dialogs, applyLocale sync, & selection remapping (#57)', async () => {
  let todos = [
    makeTodoRecord(0, 'First todo to delete', false),
    makeTodoRecord(1, 'Second todo kept', false),
    makeTodoRecord(2, 'Third todo selected', false),
  ];
  let sha = 'sha-del-1';
  const postedActions = [];
  const serverInfo = {
    apiRevision: 26,
    capabilities: [
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
    ],
  };

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Delete Modal Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body.action === 'delete_todo') {
          todos = todos
            .filter((td) => td.todoIndex !== body.todoIndex)
            .map((td, idx) => makeTodoRecord(idx, td.text, td.checked));
          sha = 'sha-del-2';
        }
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            action: body.action,
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Delete Modal Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Delete Modal Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-03T12:15:00.000Z',
            },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Delete Modal Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Delete Modal Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-03T12:00:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc, nativeDialogs } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);

    const pane = doc.getElementById('dossier-pane-overview');
    // Pre-select todo #2
    pane.querySelectorAll('[data-action="dossier-todo-select"]')[2].click();
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [2]);

    // Click Delete on todo #0 -> opens #pt-modal in dossier_todo_delete mode
    const expectedHash0 = todos[0].lineHash;
    const expectedLine0 = todos[0].lineIndex;
    pane.querySelectorAll('[data-action="dossier-todo-delete"]')[0].click();

    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    assert.equal(api.getState().activeModalMode, 'dossier_todo_delete');
    assert.equal(doc.getElementById('pt-modal-title').textContent, api.I18N.en.dossierTodoDeleteModalTitle);
    assert.equal(doc.getElementById('pt-modal-confirm').textContent, api.I18N.en.dossierTodoDeleteModalConfirm);
    assert.equal(nativeDialogs.length, 0);

    // Live applyLocale updates open modal across zh-CN / zh-TW / en
    api.applyLocale('zh-CN');
    assert.equal(doc.getElementById('pt-modal-title').textContent, api.I18N['zh-CN'].dossierTodoDeleteModalTitle);
    assert.equal(doc.getElementById('pt-modal-confirm').textContent, api.I18N['zh-CN'].dossierTodoDeleteModalConfirm);
    api.applyLocale('zh-TW');
    assert.equal(doc.getElementById('pt-modal-title').textContent, api.I18N['zh-TW'].dossierTodoDeleteModalTitle);
    assert.equal(doc.getElementById('pt-modal-confirm').textContent, api.I18N['zh-TW'].dossierTodoDeleteModalConfirm);
    api.applyLocale('en');

    // Cancel closes modal with no POST
    doc.getElementById('pt-modal-cancel').click();
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
    assert.equal(postedActions.length, 0);

    // Reopen and confirm delete
    pane.querySelectorAll('[data-action="dossier-todo-delete"]')[0].click();
    doc.getElementById('pt-modal-confirm').click();
    await flushMicrotasks(6);

    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
    assert.equal(postedActions.length, 1);
    assert.equal(postedActions[0].action, 'delete_todo');
    assert.equal(postedActions[0].todoIndex, 0);
    assert.equal(postedActions[0].lineIndex, expectedLine0);
    assert.equal(postedActions[0].lineHash, expectedHash0);
    assert.equal(postedActions[0].expectedBaseSha256, 'sha-del-1');
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-item').length, 2);
    // Selection remapped from index 2 -> index 1 ("Third todo selected")!
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [1]);
    assert.equal(nativeDialogs.length, 0);
  } finally {
    env.cleanup();
  }
});

test('Single & multi-select [BOARD_TODO_ADVANCE]: inline tray, bulk bar, stale selection pruning, double-click lock, & 409 cooldown (#57)', async () => {
  let todos = [
    makeTodoRecord(0, 'Pending Step 1', false),
    makeTodoRecord(1, 'Completed Step', true),
    makeTodoRecord(2, 'Pending Step 2', false),
  ];
  let sha = 'sha-adv-1';
  let holdAdvanceResolve = null;
  let nextAdvanceMode = 'ok';
  const postedActions = [];
  const serverInfo = {
    apiRevision: 26,
    capabilities: [
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
    ],
  };

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Advance Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (nextAdvanceMode === 'cooldown_200') {
          return {
            json: {
              ok: false,
              action: 'advance_todos',
              statusCode: 409,
              errorCode: 'recently_requested',
              deduplicated: true,
              error: 'An identical todo advance request was just sent to Coordinator.',
              serverInfo,
            },
          };
        }
        return new Promise((resolve) => {
          holdAdvanceResolve = () =>
            resolve({
              json: {
                ok: true,
                action: 'advance_todos',
                taskId: 'tsk-001',
                sentCount: body.todoIndices.length,
                todoIndices: body.todoIndices,
                sentAt: '2026-12-03T12:20:00.000Z',
                serverInfo,
              },
            });
        });
      }
      if (url.startsWith('/api/task_dossier')) {
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Advance Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Advance Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-03T12:00:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);

    const pane = doc.getElementById('dossier-pane-overview');

    // 1. Single-item advance tray opens with title context + #dossier-todo-single-adv-note
    pane.querySelector('[data-action="dossier-todo-open-advance"][data-todo-index="0"]').click();
    const tray = pane.querySelector('.pt-dossier-todo-adv-tray');
    assert.ok(tray);
    assert.ok(tray.querySelector('.pt-dossier-todo-adv-hdr').textContent.includes('Pending Step 1'));
    const singleNote = doc.getElementById('dossier-todo-single-adv-note');
    singleNote.value = 'Focus on unit tests';
    singleNote.dispatchEvent({ type: 'input', bubbles: true });

    // Confirm -> busy locks double clicks, verifies payload
    const sendSingleBtn = tray.querySelector('[data-action="dossier-todo-confirm-advance"]');
    sendSingleBtn.click();
    await flushMicrotasks(2);
    assert.equal(api.getState().dossierActionBusy, true);
    assert.equal(doc.getElementById('dossier-todo-single-adv-note').disabled, true);
    tray.querySelector('[data-action="dossier-todo-confirm-advance"]').click();
    assert.equal(postedActions.length, 1);

    assert.deepEqual(postedActions[0].todoIndices, [0]);
    assert.deepEqual(postedActions[0].todoItems, [
      { todoIndex: 0, lineHash: todos[0].lineHash },
    ]);
    assert.equal(postedActions[0].expectedBaseSha256, 'sha-adv-1');
    assert.equal(postedActions[0].note, 'Focus on unit tests');
    assert.equal('__advanceMode' in postedActions[0], false);

    holdAdvanceResolve();
    await flushMicrotasks(6);
    assert.equal(pane.querySelector('.pt-dossier-todo-adv-tray'), null);
    assert.equal(api.getState().dossierToastTone, 'ok');

    // 2. Multi-select bar appears for unchecked items; stale selection pruned when item becomes checked
    assert.equal(pane.querySelector('.pt-dossier-todo-bulkbar'), null);
    pane.querySelector('[data-action="dossier-todo-select"][data-todo-index="0"]').click();
    pane.querySelector('[data-action="dossier-todo-select"][data-todo-index="2"]').click();
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [0, 2]);
    let bulkBar = pane.querySelector('.pt-dossier-todo-bulkbar');
    assert.ok(bulkBar);
    assert.equal(bulkBar.querySelector('.pt-dossier-todo-bulkbar-badge').textContent, 'Selected 2');

    // Mark todo 0 checked on disk and reload -> stale index 0 pruned automatically, leaving Selected 1
    todos = [
      makeTodoRecord(0, 'Pending Step 1', true),
      makeTodoRecord(1, 'Completed Step', true),
      makeTodoRecord(2, 'Pending Step 2', false),
    ];
    sha = 'sha-adv-2';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [2]);
    bulkBar = pane.querySelector('.pt-dossier-todo-bulkbar');
    assert.equal(bulkBar.querySelector('.pt-dossier-todo-bulkbar-badge').textContent, 'Selected 1');

    // Clear button clears selection & hides bar
    bulkBar.querySelector('[data-action="dossier-todo-clear-select"]').click();
    assert.equal(pane.querySelector('.pt-dossier-todo-bulkbar'), null);

    // Re-open pending item 0 & select both [0, 2], enter bulk note, & submit batch advance
    todos = [
      makeTodoRecord(0, 'Pending Step 1', false),
      makeTodoRecord(1, 'Completed Step', true),
      makeTodoRecord(2, 'Pending Step 2', false),
    ];
    sha = 'sha-adv-3';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    pane.querySelector('[data-action="dossier-todo-select"][data-todo-index="2"]').click();
    pane.querySelector('[data-action="dossier-todo-select"][data-todo-index="0"]').click();

    const bulkNote = doc.getElementById('dossier-todo-bulk-note');
    bulkNote.value = 'Run in parallel';
    bulkNote.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(doc.getElementById('dossier-todo-bulk-note'), bulkNote);

    // Cooldown 409 recently_requested preserves selection/draft and warns cleanly
    nextAdvanceMode = 'cooldown_200';
    pane.querySelector('[data-action="dossier-todo-bulk-advance"]').click();
    await flushMicrotasks(6);
    assert.equal(api.getState().dossierToastTone, 'warn');
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [2, 0]);
    assert.equal(api.getState().dossierTodoBulkDraft, 'Run in parallel');

    // Successful batch advance sorts todoIndices ascending and clears selection & note
    nextAdvanceMode = 'ok';
    pane.querySelector('[data-action="dossier-todo-bulk-advance"]').click();
    await flushMicrotasks(2);
    const bulkReq = postedActions.at(-1);
    assert.deepEqual(bulkReq.todoIndices, [0, 2]);
    assert.deepEqual(bulkReq.todoItems, [
      { todoIndex: 0, lineHash: todos[0].lineHash },
      { todoIndex: 2, lineHash: todos[2].lineHash },
    ]);
    assert.equal(bulkReq.expectedBaseSha256, 'sha-adv-3');
    assert.equal(bulkReq.note, 'Run in parallel');
    holdAdvanceResolve();
    await flushMicrotasks(6);
    assert.equal(pane.querySelector('.pt-dossier-todo-bulkbar'), null);
    assert.equal(api.getState().dossierTodoBulkDraft, '');
    assert.equal(api.getState().dossierToastTone, 'ok');

    // Reorder guard (Codex P2): deleting selected A while B shifts to index 0 must NOT transfer selection or single-advance tray to B!
    todos = [
      makeTodoRecord(0, 'Item Alpha', false),
      makeTodoRecord(1, 'Item Beta', false),
    ];
    sha = 'sha-adv-4';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    pane.querySelector('[data-action="dossier-todo-select"][data-todo-index="0"]').click();
    pane.querySelector('[data-action="dossier-todo-open-advance"][data-todo-index="0"]').click();
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [0]);
    assert.equal(api.getState().dossierTodoAdvanceOpenIndex, 0);

    // Externally delete Item Alpha -> Item Beta moves into todoIndex 0
    todos = [makeTodoRecord(0, 'Item Beta', false)];
    sha = 'sha-adv-5';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [], 'Deleted Alpha selection must NOT shift onto Beta');
    assert.equal(api.getState().dossierTodoAdvanceOpenIndex, -1, 'Deleted Alpha advance tray must close instead of targeting Beta');
    assert.equal(pane.querySelector('.pt-dossier-todo-bulkbar'), null);

    // Selecting Beta and inserting New Prefix before it keeps Beta selected at its new index 1
    pane.querySelector('[data-action="dossier-todo-select"][data-todo-index="0"]').click();
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [0]);
    todos = [
      makeTodoRecord(0, 'Inserted Prefix', false),
      makeTodoRecord(1, 'Item Beta', false),
    ];
    sha = 'sha-adv-6';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [1], 'Unchanged Beta must follow its new shifted index');
  } finally {
    env.cleanup();
  }
});

test('409 dossier_conflict recovery preserves active add/edit/delete drafts and resets cleanly on task/workspace switch (#57)', async () => {
  let todos = [
    makeTodoRecord(0, 'Original item', false),
  ];
  let sha = 'sha-conf-1';
  let conflictMode = 'none'; // 'edit_shifted_200' | 'edit_deleted_shifted_200' | 'add_http_409' | 'delete_http_409' | 'none'
  let activeTaskKey = 'tsk-001';
  const postedActions = [];
  const serverInfo = {
    apiRevision: 26,
    capabilities: [
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
    ],
  };

  const makePayload = (tKey, list, curSha) => ({
    task: {
      taskKey: tKey,
      localId: tKey,
      title: `Task ${tKey}`,
      status: 'active',
      briefPath: `.agents/tasks/${tKey}.md`,
      roadmapSummary: summarizeTodos(list),
      counts: { active: 0, archived: 0, total: 0 },
    },
    dossier: {
      exists: true,
      briefPath: `.agents/tasks/${tKey}.md`,
      content: buildTodoDossierMarkdown(`[${tKey}] Demo`, list),
      contentSha256: curSha,
      roadmapSummary: summarizeTodos(list),
      todos: list,
      hasTodosSection: true,
      updatedAt: '2026-12-03T12:30:00.000Z',
    },
  });

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              makePayload('tsk-001', todos, sha).task,
              makePayload('tsk-002', [makeTodoRecord(0, 'Other task todo', false)], 'sha-t2').task,
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (conflictMode === 'edit_shifted_200') {
          conflictMode = 'none';
          todos = [
            makeTodoRecord(0, 'Inserted concurrent sibling', false),
            makeTodoRecord(1, 'Original item', false),
          ];
          sha = 'sha-conf-2';
          const fresh = makePayload('tsk-001', todos, sha);
          return {
            status: 200,
            json: {
              ok: false,
              action: body.action,
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Task dossier changed on disk since your last read.',
              currentSha256: sha,
              ...fresh,
              serverInfo,
            },
          };
        }
        if (conflictMode === 'edit_dup_deleted_200') {
          conflictMode = 'none';
          todos = [makeTodoRecord(0, 'Duplicate Todo Text', false)];
          sha = 'sha-dup-2';
          const fresh = makePayload('tsk-001', todos, sha);
          return {
            status: 200,
            json: {
              ok: false,
              action: body.action,
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Duplicate #1 removed externally',
              currentSha256: sha,
              ...fresh,
              serverInfo,
            },
          };
        }
        if (conflictMode === 'edit_deleted_shifted_200') {
          conflictMode = 'none';
          todos = [makeTodoRecord(0, 'Completely Different Task B', false)];
          sha = 'sha-conf-2b';
          const fresh = makePayload('tsk-001', todos, sha);
          return {
            status: 200,
            json: {
              ok: false,
              action: body.action,
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Target todo item was removed or changed on disk.',
              currentSha256: sha,
              ...fresh,
              serverInfo,
            },
          };
        }
        if (conflictMode === 'add_http_409') {
          conflictMode = 'none';
          todos = [...todos, makeTodoRecord(1, 'External concurrent todo', false)];
          sha = 'sha-conf-3';
          const fresh = makePayload('tsk-001', todos, sha);
          return {
            status: 409,
            json: {
              ok: false,
              action: body.action,
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Task dossier changed on disk since your last read.',
              currentSha256: sha,
              ...fresh,
              serverInfo,
            },
          };
        }
        if (conflictMode === 'delete_http_409') {
          conflictMode = 'none';
          todos = [makeTodoRecord(0, 'Updated before delete', true)];
          sha = 'sha-conf-4';
          const fresh = makePayload('tsk-001', todos, sha);
          return {
            status: 409,
            json: {
              ok: false,
              action: body.action,
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Target todo item changed on disk.',
              currentSha256: sha,
              ...fresh,
              serverInfo,
            },
          };
        }
        if (body.action === 'edit_todo') {
          todos = todos.map((td) =>
            td.todoIndex === body.todoIndex ? makeTodoRecord(td.todoIndex, body.text, td.checked) : td,
          );
          sha = `sha-ok-${postedActions.length}`;
        }
        const fresh = makePayload('tsk-001', todos, sha);
        return {
          json: {
            ok: true,
            action: body.action,
            ...fresh,
            todo: todos[body.todoIndex ?? 0],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        const qs = new URLSearchParams(url.split('?')[1] || '');
        const reqTask = qs.get('taskId') || activeTaskKey;
        if (reqTask === 'tsk-002') {
          const t2 = makePayload('tsk-002', [makeTodoRecord(0, 'Other task todo', false)], 'sha-t2');
          return { json: { ok: true, scopeKey: 'ws:/repo-todo', ...t2, timeline: [], docs: [], serverInfo } };
        }
        const t1 = makePayload('tsk-001', todos, sha);
        return { json: { ok: true, scopeKey: 'ws:/repo-todo', ...t1, timeline: [], docs: [], serverInfo } };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);

    const pane = doc.getElementById('dossier-pane-overview');

    // A1. HTTP 200 JSON 409 dossier_conflict when sibling added above & target todo shifted preserves edit draft + re-anchors to shifted index with same lineHash!
    const origLineHash = todos[0].lineHash;
    pane.querySelector('[data-action="dossier-todo-start-edit"]').click();
    const editInput = doc.getElementById('dossier-todo-edit-input');
    editInput.value = 'My unsaved edit draft';
    editInput.dispatchEvent({ type: 'input', bubbles: true });

    conflictMode = 'edit_shifted_200';
    pane.querySelector('[data-action="dossier-todo-save-edit"]').click();
    await flushMicrotasks(6);

    assert.ok(pane.querySelector('.pt-dossier-todo-conflict'), 'Conflict banner must render');
    assert.equal(api.getState().dossierToastTone, 'warn');
    assert.equal(doc.getElementById('dossier-todo-edit-input').value, 'My unsaved edit draft');
    assert.equal(api.getState().dossierData.dossier.contentSha256, 'sha-conf-2');
    assert.equal(api.getState().dossierTodoEditIndex, 1);
    assert.equal(api.getState().dossierTodoEditHash, origLineHash);

    // Retry save now succeeds cleanly on index 1 with refreshed SHA & preserved lineHash!
    pane.querySelector('[data-action="dossier-todo-save-edit"]').click();
    await flushMicrotasks(6);
    assert.equal(pane.querySelector('.pt-dossier-todo-conflict'), null);
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-text')[1].textContent, 'My unsaved edit draft');
    assert.equal(postedActions.at(-1).todoIndex, 1);
    assert.equal(postedActions.at(-1).expectedBaseSha256, 'sha-conf-2');

    // A2. Target todo deleted & unrelated Task B shifted into index 0 -> conflict recovery MUST NOT bind edit hash to B!
    pane.querySelectorAll('[data-action="dossier-todo-start-edit"]')[0].click();
    const editInput2 = doc.getElementById('dossier-todo-edit-input');
    editInput2.value = 'Draft for deleted todo A';
    editInput2.dispatchEvent({ type: 'input', bubbles: true });
    conflictMode = 'edit_deleted_shifted_200';
    pane.querySelector('[data-action="dossier-todo-save-edit"]').click();
    await flushMicrotasks(6);

    assert.equal(api.getState().dossierTodoEditIndex, -1, 'Inline edit must close instead of rebinding to B');
    assert.equal(api.getState().dossierTodoEditHash, '', 'Edit hash must NOT be overwritten with B hash');
    assert.equal(doc.getElementById('dossier-todo-edit-input'), null);
    assert.equal(api.getState().dossierTodoAddOpen, true, 'Unsaved edit draft safely preserved in add box');
    assert.equal(doc.getElementById('dossier-todo-add-input').value, 'Draft for deleted todo A');
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-text')[0].textContent, 'Completely Different Task B');
    pane.querySelector('[data-action="dossier-todo-cancel-add"]').click();

    // A3. Duplicate items with identical lineHash (H#0, H#1): deleting H#1 externally must NOT rebind edit onto H#0!
    todos = [
      makeTodoRecord(0, 'Duplicate Todo Text', false),
      makeTodoRecord(1, 'Duplicate Todo Text', false),
    ];
    sha = 'sha-dup-1';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    pane.querySelectorAll('[data-action="dossier-todo-start-edit"]')[1].click();
    assert.equal(api.getState().dossierTodoEditIndex, 1);

    // Case 1: polling/loadTaskDossier sees H#1 removed leaving only H#0 -> edit must close cleanly
    todos = [makeTodoRecord(0, 'Duplicate Todo Text', false)];
    sha = 'sha-dup-reload';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    assert.equal(api.getState().dossierTodoEditIndex, -1, 'Deleting duplicate H#1 must close edit instead of binding H#0');
    assert.equal(api.getState().dossierTodoEditHash, '');
    assert.equal(doc.getElementById('dossier-todo-edit-input'), null);

    // Case 2: 409 dossier_conflict on real save-edit click when H#1 removed -> closes edit without binding H#0, preserves draft in add box!
    todos = [
      makeTodoRecord(0, 'Duplicate Todo Text', false),
      makeTodoRecord(1, 'Duplicate Todo Text', false),
    ];
    sha = 'sha-dup-3';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    pane.querySelectorAll('[data-action="dossier-todo-start-edit"]')[1].click();
    doc.getElementById('dossier-todo-edit-input').value = 'Unsaved dup #1 draft';
    doc.getElementById('dossier-todo-edit-input').dispatchEvent({ type: 'input', bubbles: true });
    conflictMode = 'edit_dup_deleted_200';
    pane.querySelector('[data-action="dossier-todo-save-edit"]').click();
    await flushMicrotasks(6);
    assert.equal(api.getState().dossierTodoEditIndex, -1, '409 duplicate #1 removal must not bind H#0');
    assert.equal(api.getState().dossierTodoEditHash, '');
    assert.equal(api.getState().dossierTodoAddOpen, true);
    assert.equal(doc.getElementById('dossier-todo-add-input').value, 'Unsaved dup #1 draft');
    pane.querySelector('[data-action="dossier-todo-cancel-add"]').click();

    // B. HTTP 409 dossier_conflict during add_todo preserves add draft and shows dismissible conflict banner
    pane.querySelector('[data-action="dossier-todo-open-add"]').click();
    const addInput = doc.getElementById('dossier-todo-add-input');
    addInput.value = 'Preserved add draft';
    addInput.dispatchEvent({ type: 'input', bubbles: true });
    conflictMode = 'add_http_409';
    pane.querySelector('[data-action="dossier-todo-save-add"]').click();
    await flushMicrotasks(6);

    assert.ok(pane.querySelector('.pt-dossier-todo-conflict'));
    assert.equal(doc.getElementById('dossier-todo-add-input').value, 'Preserved add draft');
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-item').length, 2);
    pane.querySelector('[data-action="dossier-todo-dismiss-conflict"]').click();
    assert.equal(pane.querySelector('.pt-dossier-todo-conflict'), null);
    pane.querySelector('[data-action="dossier-todo-cancel-add"]').click();
    assert.equal(doc.getElementById('dossier-todo-add-input'), null);

    // C. HTTP 409 dossier_conflict during delete modal closes modal & applies fresh snapshot
    pane.querySelectorAll('[data-action="dossier-todo-delete"]')[0].click();
    conflictMode = 'delete_http_409';
    doc.getElementById('pt-modal-confirm').click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
    assert.ok(pane.querySelector('.pt-dossier-todo-conflict'));
    assert.equal(api.getState().dossierData.dossier.contentSha256, 'sha-conf-4');

    // D. Task switch & workspace switch cleanly reset all todo UI state
    pane.querySelector('[data-action="dossier-todo-open-add"]').click();
    const addDraftBeforeSwitch = doc.getElementById('dossier-todo-add-input');
    addDraftBeforeSwitch.value = 'Temp task1 draft';
    addDraftBeforeSwitch.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(api.getState().dossierTodoAddOpen, true);

    activeTaskKey = 'tsk-002';
    await api.openTaskDossierDrawer('tsk-002', { view: 'overview' });
    await flushMicrotasks(6);
    assert.equal(api.getState().dossierTodoAddOpen, false);
    assert.equal(api.getState().dossierTodoAddDraft, '');
    assert.equal(api.getState().dossierTodoConflictNotice, '');
    assert.equal(api.getState().dossierTodoSelectedIndices.length, 0);

    pane.querySelector('[data-action="dossier-todo-select"]').click();
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [0]);
    await env.triggerWorkspaceChange('/repo-other');
    assert.equal(api.getState().openDossierTaskKey, '');
    assert.equal(api.getState().dossierTodoSelectedIndices.length, 0);
    assert.equal(api.getState().dossierTodoAddOpen, false);
  } finally {
    env.cleanup();
  }
});

test('Todo Reorder (#66): capability & count gating, boundary disabling, up/down nudge, keyboard ArrowUp/ArrowDown, & inline edit lock', async () => {
  let caps = ['coordinator_tasks', 'coordinator_task_dossier', 'task_dossier_todo_edit'];
  let todos = [makeTodoRecord(0, 'Only One Item', false)];
  let sha = 'sha-r-1';
  const postedActions = [];

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      const serverInfo = { apiRevision: 26, capabilities: caps };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Reorder Gate Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body.action === 'reorder_todo') {
          const next = [...todos];
          const [moved] = next.splice(body.fromTodoIndex, 1);
          next.splice(body.toTodoIndex, 0, moved);
          todos = next.map((td, idx) => makeTodoRecord(idx, td.text, td.checked));
          sha = `sha-r-${postedActions.length + 1}`;
        }
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            action: body.action,
            fromIndex: body.fromTodoIndex,
            toIndex: body.toTodoIndex,
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Reorder Gate Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Reorder Gate Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T08:00:00.000Z',
            },
            todo: todos[body.toTodoIndex ?? 0],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Reorder Gate Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Reorder Gate Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T08:00:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc, fetchCalls } = env;
    const pane = doc.getElementById('dossier-pane-overview');

    // 1. Without task_dossier_todo_reorder capability: gated off even with multiple todos
    todos = [
      makeTodoRecord(0, 'First', false),
      makeTodoRecord(1, 'Second', false),
    ];
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);
    assert.equal(api.supportsTaskDossierTodoReorder(), false);
    assert.equal(pane.querySelector('[data-action="dossier-todo-drag"]'), null);
    assert.equal(pane.querySelector('[data-action="dossier-todo-move-up"]'), null);
    const blockedReorder = await api.runTaskDossierAction('reorder_todo', {
      fromTodoIndex: 0,
      toTodoIndex: 1,
    });
    assert.equal(blockedReorder, null);
    assert.equal(postedActions.length, 0);

    // 2. Enable capability, but only 1 todo -> controls remain hidden
    caps = [
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_reorder',
    ];
    todos = [makeTodoRecord(0, 'Only Item', false)];
    await api.refreshBoard(true);
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);
    assert.equal(api.supportsTaskDossierTodoReorder(), true);
    assert.equal(pane.querySelector('[data-action="dossier-todo-drag"]'), null);
    assert.equal(pane.querySelector('[data-action="dossier-todo-move-up"]'), null);

    // 3. >= 2 todos -> handles & up/down buttons appear with exact boundary disabled states
    todos = [
      makeTodoRecord(0, 'Alpha', false),
      makeTodoRecord(1, 'Beta', false),
      makeTodoRecord(2, 'Gamma', false),
    ];
    sha = 'sha-r-3items';
    await api.loadTaskDossier('tsk-001', { silent: true });
    await flushMicrotasks(4);

    assert.equal(UNICODE_TRIANGLE_RE.test(pane.innerHTML), false);
    const handles = pane.querySelectorAll('[data-action="dossier-todo-drag"]');
    const ups = pane.querySelectorAll('[data-action="dossier-todo-move-up"]');
    const downs = pane.querySelectorAll('[data-action="dossier-todo-move-down"]');
    assert.equal(handles.length, 3);
    assert.equal(ups[0].disabled, true, 'First item Up button must be disabled');
    assert.equal(downs[0].disabled, false);
    assert.equal(ups[1].disabled, false);
    assert.equal(downs[1].disabled, false);
    assert.equal(ups[2].disabled, false);
    assert.equal(downs[2].disabled, true, 'Last item Down button must be disabled');
    assert.ok(handles[0].innerHTML.includes('<circle'));

    // Entering inline edit disables all drag & nudge controls to avoid racing
    pane.querySelector('[data-action="dossier-todo-start-edit"]').click();
    assert.equal(pane.querySelectorAll('[data-action="dossier-todo-drag"]')[1].disabled, true);
    assert.equal(pane.querySelectorAll('[data-action="dossier-todo-move-up"]')[1].disabled, true);
    assert.equal(pane.querySelectorAll('[data-action="dossier-todo-move-down"]')[1].disabled, true);
    pane.querySelector('[data-action="dossier-todo-cancel-edit"]').click();

    // 4. Click Move Down on item 0 -> strict POST reorder_todo + updates nextTodo & order
    const hash0 = todos[0].lineHash;
    const hash1 = todos[1].lineHash;
    pane.querySelectorAll('[data-action="dossier-todo-move-down"]')[0].click();
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 1);
    const postCall = fetchCalls.filter((c) => c.url === '/api/task_dossier_action').at(-1);
    assert.equal(postCall.method, 'POST');
    assert.equal(fetchCalls.some((c) => c.url.includes('_get')), false);
    assert.equal(postedActions[0].action, 'reorder_todo');
    assert.equal(postedActions[0].fromTodoIndex, 0);
    assert.equal(postedActions[0].toTodoIndex, 1);
    assert.equal(postedActions[0].fromLineHash, hash0);
    assert.equal(postedActions[0].toLineHash, hash1);
    assert.equal(postedActions[0].expectedBaseSha256, 'sha-r-3items');
    assert.deepEqual(
      pane.querySelectorAll('.pt-dossier-todo-text').map((el) => el.textContent),
      ['Beta', 'Alpha', 'Gamma'],
    );
    assert.ok(pane.querySelector('.pt-dossier-roadmap-next').textContent.includes('Beta'));
    assert.equal(api.getState().dossierToastTone, 'ok');

    // 5. Keyboard ArrowUp / ArrowDown on drag handle preserves handle focus across reorder
    const handle2 = pane.querySelectorAll('[data-action="dossier-todo-drag"]')[2];
    handle2.focus();
    handle2.dispatchEvent({ type: 'keydown', key: 'ArrowUp', bubbles: true });
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 2);
    assert.equal(postedActions[1].fromTodoIndex, 2);
    assert.equal(postedActions[1].toTodoIndex, 1);
    assert.deepEqual(
      pane.querySelectorAll('.pt-dossier-todo-text').map((el) => el.textContent),
      ['Beta', 'Gamma', 'Alpha'],
    );
    const refocusedHandle1 = pane.querySelectorAll('[data-action="dossier-todo-drag"]')[1];
    assert.equal(doc.activeElement, refocusedHandle1, 'ArrowUp must preserve focus on moved drag handle');

    refocusedHandle1.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true });
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 3);
    assert.equal(postedActions[2].fromTodoIndex, 1);
    assert.equal(postedActions[2].toTodoIndex, 2);
    assert.equal(
      doc.activeElement,
      pane.querySelectorAll('[data-action="dossier-todo-drag"]')[2],
      'ArrowDown must preserve focus on moved drag handle',
    );
  } finally {
    env.cleanup();
  }
});

test('Todo Drag (#66): Pointer Events threshold/drop, 3 anti-polling guardrails, Escape/blur/tab cleanup, 409 conflict & duplicate key remapping', async () => {
  let todos = [
    makeTodoRecord(0, 'Same Item', false),
    makeTodoRecord(1, 'Middle Item', false),
    makeTodoRecord(2, 'Same Item', false),
  ];
  let sha = 'sha-drag-1';
  let bgRunning = true;
  let forceConflictOnNextReorder = false;
  const postedActions = [];
  let dossierGetCount = 0;

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      const serverInfo = {
        apiRevision: 26,
        capabilities: [
          'coordinator_tasks',
          'coordinator_task_dossier',
          'task_dossier_background_refresh',
          'task_dossier_todo_edit',
          'task_dossier_todo_advance',
          'task_dossier_todo_reorder',
        ],
      };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Drag Guard Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (forceConflictOnNextReorder && body.action === 'reorder_todo') {
          forceConflictOnNextReorder = false;
          todos = [
            makeTodoRecord(0, 'External Fresh First', false),
            makeTodoRecord(1, 'Same Item', false),
            makeTodoRecord(2, 'Middle Item', false),
          ];
          sha = 'sha-drag-external-2';
          const nextSummary = summarizeTodos(todos);
          return {
            status: 409,
            json: {
              ok: false,
              action: 'reorder_todo',
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Task dossier changed on disk since your last read.',
              currentSha256: sha,
              task: {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Drag Guard Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: nextSummary,
              },
              dossier: {
                exists: true,
                briefPath: '.agents/tasks/tsk-001.md',
                content: buildTodoDossierMarkdown('[tsk-001] Drag Guard Task', todos),
                contentSha256: sha,
                roadmapSummary: nextSummary,
                todos,
                hasTodosSection: true,
                updatedAt: '2026-12-04T08:10:00.000Z',
              },
              serverInfo,
            },
          };
        }
        if (body.action === 'reorder_todo') {
          const next = [...todos];
          const [moved] = next.splice(body.fromTodoIndex, 1);
          next.splice(body.toTodoIndex, 0, moved);
          todos = next.map((td, idx) => makeTodoRecord(idx, td.text, td.checked));
          sha = `sha-drag-ok-${postedActions.length}`;
        }
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            action: body.action,
            fromIndex: body.fromTodoIndex,
            toIndex: body.toTodoIndex,
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Drag Guard Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Drag Guard Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T08:10:00.000Z',
            },
            todo: todos[body.toTodoIndex ?? 0],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        dossierGetCount += 1;
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Drag Guard Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Drag Guard Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T08:00:00.000Z',
            },
            backgroundRefresh: bgRunning
              ? { status: 'running', threadId: 'pt-bg-1', localId: 'thr-009' }
              : null,
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  const assignListRects = (pane) => {
    const items = pane.querySelectorAll('.pt-dossier-todo-item');
    items.forEach((el, idx) => {
      el._rect = { top: idx * 40, left: 0, width: 320, height: 36, bottom: idx * 40 + 36, right: 320 };
    });
    return items;
  };

  try {
    const { api, doc, winListeners } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);
    const pane = doc.getElementById('dossier-pane-overview');

    // 1. Duplicate text `${lineHash}#${occ}` remapping on reorder:
    // Select duplicate #1 (index 2) and open single-advance tray on duplicate #1 (index 2)
    pane.querySelectorAll('[data-action="dossier-todo-select"]')[2].click();
    pane.querySelectorAll('[data-action="dossier-todo-open-advance"]')[2].click();
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [2]);
    assert.equal(api.getState().dossierTodoAdvanceOpenIndex, 2);
    const dupHash = todos[2].lineHash;
    assert.deepEqual(api.getState().dossierTodoSelectedKeys, [`${dupHash}#1`]);
    assert.equal(api.getState().dossierTodoAdvanceOpenHash, `${dupHash}#1`);

    // Drag duplicate #1 (index 2, rect 80..116) to index 0 (above midpoint 18 -> clientY: 6)
    let items = assignListRects(pane);
    const handle2 = items[2].querySelector('[data-action="dossier-todo-drag"]');
    const baselineDocListeners = doc._docListeners.length;
    const baselineWinMoveListeners = (winListeners.get('pointermove') || []).length;

    handle2.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 11, clientX: 10, clientY: 98, bubbles: true });
    assert.equal(api.getState().dossierTodoDragActive, true);
    assert.equal(api.getState().dossierTodoDragStarted, false);
    assert.equal(doc._docListeners.length, baselineDocListeners + 3);
    assert.equal((winListeners.get('pointermove') || []).length, baselineWinMoveListeners + 1);

    // Move only 2px (< 4px threshold) -> drag NOT started yet
    doc.dispatchEvent({ type: 'pointermove', pointerId: 11, clientX: 10, clientY: 100 });
    assert.equal(api.getState().dossierTodoDragStarted, false);
    assert.equal(items[2].classList.contains('is-dragging'), false);

    // Move above item 0 midpoint (clientY: 6) -> starts drag, marks source & drop indicator
    doc.dispatchEvent({ type: 'pointermove', pointerId: 11, clientX: 10, clientY: 6 });
    assert.equal(api.getState().dossierTodoDragStarted, true);
    assert.equal(items[2].classList.contains('is-dragging'), true);
    assert.equal(items[0].classList.contains('is-drop-before'), true);

    // Release -> submits reorder_todo(2 -> 0), remaps duplicate #1 -> #0 (index 0) for BOTH multi-select & advance tray, cleans listeners!
    doc.dispatchEvent({ type: 'pointerup', pointerId: 11, clientX: 10, clientY: 6 });
    await flushMicrotasks(6);
    assert.equal(api.getState().dossierTodoDragActive, false);
    assert.equal(doc._docListeners.length, baselineDocListeners, 'Pointer listeners must clean up after drop');
    assert.equal((winListeners.get('pointermove') || []).length, baselineWinMoveListeners);
    assert.equal(postedActions.length, 1);
    assert.equal(postedActions[0].fromTodoIndex, 2);
    assert.equal(postedActions[0].toTodoIndex, 0);
    assert.deepEqual(
      pane.querySelectorAll('.pt-dossier-todo-text').map((el) => el.textContent),
      ['Same Item', 'Same Item', 'Middle Item'],
    );
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [0], 'Selection must follow moved duplicate to index 0');
    assert.deepEqual(api.getState().dossierTodoSelectedKeys, [`${dupHash}#0`]);
    assert.equal(api.getState().dossierTodoAdvanceOpenIndex, 0, 'Single-advance tray must follow moved duplicate to index 0');
    assert.equal(api.getState().dossierTodoAdvanceOpenHash, `${dupHash}#0`);

    // 2. Anti-polling guardrails + applyLocale deferral + Escape cancel + flush
    items = assignListRects(pane);
    const handle0 = items[0].querySelector('[data-action="dossier-todo-drag"]');
    const beforePollGets = dossierGetCount;

    handle0.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 22, clientX: 10, clientY: 18, bubbles: true });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 22, clientX: 10, clientY: 105 });
    assert.equal(api.getState().dossierTodoDragStarted, true);
    assert.equal(items[0].classList.contains('is-dragging'), true);
    assert.equal(items[2].classList.contains('is-drop-after'), true);

    // 2a. Background poll is paused during drag
    const pollRan = await api.pollOpenTaskDossierIfRefreshing({ force: true });
    assert.equal(pollRan, false);
    assert.equal(dossierGetCount, beforePollGets, 'pollOpenTaskDossierIfRefreshing must skip GET during drag');

    // 2b. applyLocale mid-drag does NOT rebuild overview DOM!
    api.applyLocale('zh-CN');
    assert.equal(api.getState().deferredDossierOverviewRefresh, true);
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-item')[0], items[0], 'applyLocale must NOT tear down active drag DOM');

    // 2c. In-flight snapshot arriving mid-drag is deferred without tearing down DOM
    todos = [
      makeTodoRecord(0, 'Same Item', false),
      makeTodoRecord(1, 'External Added Mid-Drag', false),
      makeTodoRecord(2, 'Middle Item', false),
    ];
    sha = 'sha-mid-drag-2';
    await api.loadTaskDossier('tsk-001', { silent: true });
    assert.equal(api.getState().deferredDossierSnapshot, true);
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-item')[0], items[0]);

    // 2d. Escape cancels drag without closing View D, cleans listeners, and flushes deferred snapshot + zh-CN locale!
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    await flushMicrotasks(4);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, false);
    assert.equal(api.getState().dossierTodoDragActive, false);
    assert.equal(api.getState().deferredDossierSnapshot, false);
    assert.equal(api.getState().deferredDossierOverviewRefresh, false);
    assert.equal(doc._docListeners.length, baselineDocListeners);
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-text')[1].textContent, 'External Added Mid-Drag');
    assert.equal(api.getState().dossierData.dossier.contentSha256, 'sha-mid-drag-2');
    api.applyLocale('en');

    // 3. window.blur cancels drag and cleans up listeners
    items = assignListRects(pane);
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 33,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 33, clientX: 10, clientY: 60 });
    assert.equal(api.getState().dossierTodoDragStarted, true);
    for (const fn of [...(winListeners.get('blur') || [])]) fn();
    await flushMicrotasks(2);
    assert.equal(api.getState().dossierTodoDragActive, false);
    assert.equal(doc._docListeners.length, baselineDocListeners);

    // 4. Concurrent external disk change during drag: dragStartSha256 catches 409 conflict instead of silently overwriting
    items = assignListRects(pane);
    const startSha = api.getState().dossierData.dossier.contentSha256;
    assert.equal(startSha, 'sha-mid-drag-2');
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 44,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 44, clientX: 10, clientY: 105 });

    // Even if a silent snapshot arrived during drag, drop submits dragStartSha256 -> backend detects 409!
    forceConflictOnNextReorder = true;
    doc.dispatchEvent({ type: 'pointerup', pointerId: 44, clientX: 10, clientY: 105 });
    await flushMicrotasks(6);
    assert.equal(postedActions.at(-1).expectedBaseSha256, 'sha-mid-drag-2');
    assert.ok(pane.querySelector('.pt-dossier-todo-conflict'), '409 conflict banner must appear after concurrent drag');
    assert.equal(api.getState().dossierData.dossier.contentSha256, 'sha-drag-external-2');
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-text')[0].textContent, 'External Fresh First');

    // 5. closeTaskDossierDrawer & switchTab clean up active drag cleanly
    items = assignListRects(pane);
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 55,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 55, clientX: 10, clientY: 60 });
    api.switchTab('archived');
    assert.equal(api.getState().dossierTodoDragActive, false);
    assert.equal(doc._docListeners.length, baselineDocListeners);

    items = assignListRects(pane);
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 66,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 66, clientX: 10, clientY: 60 });
    api.closeTaskDossierDrawer({ refresh: false });
    assert.equal(api.getState().dossierTodoDragActive, false);
    assert.equal(doc._docListeners.length, baselineDocListeners);
  } finally {
    env.cleanup();
  }
});

test('Nested sub-todo sibling-group nudge, keyboard, pointer drop-slot containment, & duplicate key remapping (#66 P1)', async () => {
  const buildNestedTodos = () => [
    makeTodoRecord(0, 'Parent A', false, 4, '', {
      indent: '',
      indentWidth: 0,
      depth: 0,
      parentTodoIndex: null,
      siblingGroupId: 0,
      subtreeEndIndex: 3,
    }),
    makeTodoRecord(1, 'Dup Child', false, 5, '', {
      indent: '  ',
      indentWidth: 2,
      depth: 1,
      parentTodoIndex: 0,
      siblingGroupId: 1,
      subtreeEndIndex: 2,
    }),
    makeTodoRecord(2, 'Child A2', false, 6, '', {
      indent: '  ',
      indentWidth: 2,
      depth: 1,
      parentTodoIndex: 0,
      siblingGroupId: 1,
      subtreeEndIndex: 3,
    }),
    makeTodoRecord(3, 'Parent B', false, 7, '', {
      indent: '',
      indentWidth: 0,
      depth: 0,
      parentTodoIndex: null,
      siblingGroupId: 0,
      subtreeEndIndex: 5,
    }),
    makeTodoRecord(4, 'Dup Child', false, 8, '', {
      indent: '  ',
      indentWidth: 2,
      depth: 1,
      parentTodoIndex: 3,
      siblingGroupId: 2,
      subtreeEndIndex: 5,
    }),
  ];

  const applyNestedReorder = (list, fromIdx, toIdx) => {
    const startA = fromIdx;
    const endA = list[startA].subtreeEndIndex;
    const startB = toIdx;
    const endB = list[startB].subtreeEndIndex;
    const spanA = list.slice(startA, endA);
    let next;
    let landedIdx;
    if (startA < startB) {
      next = [...list.slice(0, startA), ...list.slice(endA, endB), ...spanA, ...list.slice(endB)];
      landedIdx = endB - spanA.length;
    } else {
      next = [...list.slice(0, startB), ...spanA, ...list.slice(startB, startA), ...list.slice(endA)];
      landedIdx = startB;
    }
    const parentMap = new Map();
    const stack = [];
    const out = next.map((item, idx) => {
      const w = item.indentWidth;
      while (stack.length > 0 && stack[stack.length - 1].w >= w) stack.pop();
      const parentIdx = stack.length > 0 ? stack[stack.length - 1].idx : null;
      const depth = stack.length;
      let subEnd = idx + 1;
      while (subEnd < next.length && next[subEnd].indentWidth > w) subEnd += 1;
      const rec = makeTodoRecord(idx, item.text, item.checked, idx + 4, item.lineHash, {
        indent: item.indent,
        indentWidth: w,
        depth,
        parentTodoIndex: parentIdx,
        siblingGroupId: item.siblingGroupId,
        subtreeEndIndex: subEnd,
      });
      stack.push({ idx, w });
      parentMap.set(idx, rec);
      return rec;
    });
    return { todos: out, landedIdx };
  };

  let todos = buildNestedTodos();
  let sha = 'sha-nested-1';
  const postedActions = [];

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      const serverInfo = {
        apiRevision: 26,
        capabilities: [
          'coordinator_tasks',
          'coordinator_task_dossier',
          'task_dossier_todo_edit',
          'task_dossier_todo_advance',
          'task_dossier_todo_reorder',
        ],
      };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Nested Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        let landedIdx = body.toTodoIndex;
        if (body.action === 'reorder_todo') {
          const moved = applyNestedReorder(todos, body.fromTodoIndex, body.toTodoIndex);
          todos = moved.todos;
          landedIdx = moved.landedIdx;
          sha = `sha-nested-${postedActions.length + 1}`;
        }
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            action: body.action,
            fromIndex: body.fromTodoIndex,
            toIndex: landedIdx,
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Nested Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Nested Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T08:30:00.000Z',
            },
            todo: todos[landedIdx],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Nested Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Nested Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T08:30:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  const assignListRects = (pane) => {
    const items = pane.querySelectorAll('.pt-dossier-todo-item');
    items.forEach((el, idx) => {
      el._rect = { top: idx * 40, left: 0, width: 320, height: 36, bottom: idx * 40 + 36, right: 320 };
    });
    return items;
  };

  try {
    const { api, doc } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);
    const pane = doc.getElementById('dossier-pane-overview');

    const ups = pane.querySelectorAll('[data-action="dossier-todo-move-up"]');
    const downs = pane.querySelectorAll('[data-action="dossier-todo-move-down"]');
    const drags = pane.querySelectorAll('[data-action="dossier-todo-drag"]');

    // 1. Sibling-group boundaries:
    // Parent A (0): up disabled, down enabled; Dup Child (1, under A): up disabled, down enabled;
    // Child A2 (2, under A): up enabled, down disabled; Parent B (3): up enabled, down disabled;
    // Dup Child (4, isolated under B): up, down, AND drag ALL disabled!
    assert.equal(ups[0].disabled, true);
    assert.equal(downs[0].disabled, false);
    assert.equal(drags[0].disabled, false);
    assert.equal(ups[1].disabled, true);
    assert.equal(downs[1].disabled, false);
    assert.equal(drags[1].disabled, false);
    assert.equal(ups[2].disabled, false);
    assert.equal(downs[2].disabled, true);
    assert.equal(drags[2].disabled, false);
    assert.equal(ups[3].disabled, false);
    assert.equal(downs[3].disabled, true);
    assert.equal(drags[3].disabled, false);
    assert.equal(ups[4].disabled, true);
    assert.equal(downs[4].disabled, true);
    assert.equal(drags[4].disabled, true, 'Isolated single child under Parent B must disable drag handle');

    // Synthetic pointerdown on isolated item must NOT start drag
    drags[4].dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 90, clientX: 10, clientY: 180, bubbles: true });
    assert.equal(api.getState().dossierTodoDragActive, false);

    // 2. Select Dup Child (index 1, hash#0) under Parent A before moving Parent A down past Parent B
    const dupHash = todos[1].lineHash;
    pane.querySelectorAll('[data-action="dossier-todo-select"]')[1].click();
    assert.deepEqual(api.getState().dossierTodoSelectedKeys, [`${dupHash}#0`]);

    // Click Move Down on Parent A (0) -> targets sibling Parent B (index 3), NOT Child A1 (index 1)!
    downs[0].click();
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 1);
    assert.equal(postedActions[0].fromTodoIndex, 0);
    assert.equal(postedActions[0].toTodoIndex, 3);
    assert.deepEqual(
      pane.querySelectorAll('.pt-dossier-todo-text').map((el) => el.textContent),
      ['Parent B', 'Dup Child', 'Parent A', 'Dup Child', 'Child A2'],
    );
    // Selection remapped accurately with Parent A's subtree: Dup Child moved from #0 (idx 1) -> #1 (idx 3)!
    assert.deepEqual(api.getState().dossierTodoSelectedIndices, [3]);
    assert.deepEqual(api.getState().dossierTodoSelectedKeys, [`${dupHash}#1`]);

    // 3. Keyboard ArrowUp on Parent A (now index 2) moves back to Parent B (index 0) and focuses handle at index 0
    const handleA = pane.querySelectorAll('[data-action="dossier-todo-drag"]')[2];
    handleA.focus();
    handleA.dispatchEvent({ type: 'keydown', key: 'ArrowUp', bubbles: true });
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 2);
    assert.equal(postedActions[1].fromTodoIndex, 2);
    assert.equal(postedActions[1].toTodoIndex, 0);
    assert.deepEqual(
      pane.querySelectorAll('.pt-dossier-todo-text').map((el) => el.textContent),
      ['Parent A', 'Dup Child', 'Child A2', 'Parent B', 'Dup Child'],
    );
    assert.equal(doc.activeElement, pane.querySelectorAll('[data-action="dossier-todo-drag"]')[0]);

    // 4. Pointer drag of Parent A (0, subtree 0..2, y=0..116):
    // Hovering over own child A1 (clientY: 58) or A2 (clientY: 98) must NOT show drop indicator inside A's children!
    let items = assignListRects(pane);
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 91,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 91, clientX: 10, clientY: 98 });
    assert.equal(api.getState().dossierTodoDragStarted, true);
    assert.equal(items[0].classList.contains('is-dragging'), true);
    assert.equal(items[1].classList.contains('is-dragging'), true);
    assert.equal(items[2].classList.contains('is-dragging'), true);
    assert.equal(
      items.some((el) => el.classList.contains('is-drop-before') || el.classList.contains('is-drop-after')),
      false,
      'Hovering within own subtree must not mark any drop indicator',
    );

    // Move past Parent B's subtree midpoint (Parent B+Dup Child span y=120..196 -> mid=158; clientY=170)
    // Drop indicator must appear after Parent B's entire subtree (item 4), NEVER between B (3) and Dup Child (4)!
    doc.dispatchEvent({ type: 'pointermove', pointerId: 91, clientX: 10, clientY: 170 });
    assert.equal(items[3].classList.contains('is-drop-after'), false);
    assert.equal(items[4].classList.contains('is-drop-after'), true);

    doc.dispatchEvent({ type: 'pointerup', pointerId: 91, clientX: 10, clientY: 170 });
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 3);
    assert.equal(postedActions[2].fromTodoIndex, 0);
    assert.equal(postedActions[2].toTodoIndex, 3);

    // 5. Drag nested Dup Child under Parent A (now at idx 3, sibling Child A2 at idx 4) far up to clientY=0 (over Parent B):
    // Drop target must stay strictly clamped inside Parent A's children [3, 4], never targeting Parent B!
    items = assignListRects(pane);
    items[4].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 92,
      clientX: 10,
      clientY: 178,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 92, clientX: 10, clientY: 5 });
    assert.equal(items[0].classList.contains('is-drop-before'), false, 'Child drag must not target Parent B');
    assert.equal(items[3].classList.contains('is-drop-before'), true, 'Child drag clamps to first sibling in Parent A');
    doc.dispatchEvent({ type: 'pointerup', pointerId: 92, clientX: 10, clientY: 5 });
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 4);
    assert.equal(postedActions[3].fromTodoIndex, 4);
    assert.equal(postedActions[3].toTodoIndex, 3);
    assert.deepEqual(
      pane.querySelectorAll('.pt-dossier-todo-text').map((el) => el.textContent),
      ['Parent B', 'Dup Child', 'Parent A', 'Child A2', 'Dup Child'],
    );
  } finally {
    env.cleanup();
  }
});

test('Todo Drag P2 guards: 409 discards stale deferred snapshot, no-op restores deferred snapshot, lostpointercapture fallback, & teardown flush: false (#66 P2)', async () => {
  let todos = [
    makeTodoRecord(0, 'First Item', false),
    makeTodoRecord(1, 'Second Item', false),
    makeTodoRecord(2, 'Third Item', false),
  ];
  let sha = 'sha-p2-1';
  let reorderMode = 'ok';
  const postedActions = [];

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      const serverInfo = {
        apiRevision: 26,
        capabilities: [
          'coordinator_tasks',
          'coordinator_task_dossier',
          'task_dossier_todo_edit',
          'task_dossier_todo_reorder',
        ],
      };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'P2 Guard Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body.action === 'reorder_todo' && reorderMode === 'conflict') {
          reorderMode = 'ok';
          const freshTodos = [
            makeTodoRecord(0, 'Server Authoritative Recovery', false),
            makeTodoRecord(1, 'Second Item', false),
            makeTodoRecord(2, 'Third Item', false),
          ];
          todos = freshTodos;
          sha = 'sha-server-fresh';
          const nextSummary = summarizeTodos(todos);
          return {
            status: 409,
            json: {
              ok: false,
              action: 'reorder_todo',
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Task dossier changed on disk since your last read.',
              currentSha256: sha,
              task: {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'P2 Guard Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: nextSummary,
              },
              dossier: {
                exists: true,
                briefPath: '.agents/tasks/tsk-001.md',
                content: buildTodoDossierMarkdown('[tsk-001] P2 Guard Task', todos),
                contentSha256: sha,
                roadmapSummary: nextSummary,
                todos,
                hasTodosSection: true,
                updatedAt: '2026-12-04T09:00:00.000Z',
              },
              serverInfo,
            },
          };
        }
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            action: body.action,
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'P2 Guard Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] P2 Guard Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T09:00:00.000Z',
            },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        const nextSummary = summarizeTodos(todos);
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'P2 Guard Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: nextSummary,
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] P2 Guard Task', todos),
              contentSha256: sha,
              roadmapSummary: nextSummary,
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T09:00:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  const assignListRects = (pane) => {
    const items = pane.querySelectorAll('.pt-dossier-todo-item');
    items.forEach((el, idx) => {
      el._rect = { top: idx * 40, left: 0, width: 320, height: 36, bottom: idx * 40 + 36, right: 320 };
    });
    return items;
  };

  try {
    const { api, doc } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);
    const pane = doc.getElementById('dossier-pane-overview');
    const bodyEl = doc.getElementById('dossier-body');
    const baselineDocListeners = doc._docListeners.length;

    // 1. P2-1: When a deferred snapshot arrives mid-drag and drop hits 409 dossier_conflict,
    // stale deferred snapshot MUST be discarded so 409 server recovery is NEVER overwritten!
    let items = assignListRects(pane);
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 101,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 101, clientX: 10, clientY: 105 });

    todos = [
      makeTodoRecord(0, 'Stale Mid-Drag Snapshot', false),
      makeTodoRecord(1, 'Second Item', false),
      makeTodoRecord(2, 'Third Item', false),
    ];
    sha = 'sha-mid-stale';
    await api.loadTaskDossier('tsk-001', { silent: true });
    assert.equal(api.getState().deferredDossierSnapshot, true);

    reorderMode = 'conflict';
    doc.dispatchEvent({ type: 'pointerup', pointerId: 101, clientX: 10, clientY: 105 });
    await flushMicrotasks(8);
    assert.equal(api.getState().dossierData.dossier.contentSha256, 'sha-server-fresh');
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-text')[0].textContent, 'Server Authoritative Recovery');
    assert.equal(api.getState().deferredDossierSnapshot, false);
    assert.equal(api.getState().deferredDossierOverviewRefresh, false);

    // Contrast: If drag ends as no-op (no request issued), deferred snapshot IS flushed!
    items = assignListRects(pane);
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 102,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 102, clientX: 10, clientY: 105 });
    todos = [
      makeTodoRecord(0, 'Flushed On Noop Snapshot', false),
      makeTodoRecord(1, 'Second Item', false),
      makeTodoRecord(2, 'Third Item', false),
    ];
    sha = 'sha-noop-flush';
    await api.loadTaskDossier('tsk-001', { silent: true });
    assert.equal(api.getState().deferredDossierSnapshot, true);
    doc.dispatchEvent({ type: 'pointerup', pointerId: 102, clientX: 10, clientY: 18 });
    await flushMicrotasks(4);
    assert.equal(api.getState().dossierData.dossier.contentSha256, 'sha-noop-flush');
    assert.equal(pane.querySelectorAll('.pt-dossier-todo-text')[0].textContent, 'Flushed On Noop Snapshot');

    // 2. P2-3: lostpointercapture on drag handle / body releases drag lock & cleans all listeners
    items = assignListRects(pane);
    const handle0 = items[0].querySelector('[data-action="dossier-todo-drag"]');
    const baselineHandleListeners = handle0._listeners.length;
    const baselineBodyListeners = bodyEl._listeners.length;
    handle0.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 103,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 103, clientX: 10, clientY: 105 });
    assert.equal(api.getState().dossierTodoDragActive, true);
    assert.equal(api.getState().dossierTodoDragStarted, true);
    assert.equal(handle0._listeners.length, baselineHandleListeners + 1);
    assert.equal(bodyEl._listeners.length, baselineBodyListeners + 1);

    handle0.dispatchEvent({ type: 'lostpointercapture', pointerId: 103, bubbles: true });
    await flushMicrotasks(2);
    assert.equal(api.getState().dossierTodoDragActive, false);
    assert.equal(doc._docListeners.length, baselineDocListeners);
    assert.equal(handle0._listeners.length, baselineHandleListeners);
    assert.equal(bodyEl._listeners.length, baselineBodyListeners);
    assert.equal(items[0].classList.contains('is-dragging'), false);
    assert.equal(items[2].classList.contains('is-drop-after'), false);

    // 3. P2-4: Teardown paths (closeTaskDossierDrawer, openSettingsScreen, triggerWorkspaceChange) cancel drag with flush: false
    // Spy on pane.innerHTML writes during teardown to confirm zero redundant view re-renders of deferred snapshot!
    let paneWrites = 0;
    const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(pane), 'innerHTML');
    Object.defineProperty(pane, 'innerHTML', {
      configurable: true,
      get() {
        return protoDesc.get.call(this);
      },
      set(val) {
        paneWrites += 1;
        return protoDesc.set.call(this, val);
      },
    });

    items = assignListRects(pane);
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 104,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 104, clientX: 10, clientY: 105 });
    todos = [
      makeTodoRecord(0, 'Should Not Render On Teardown', false),
      makeTodoRecord(1, 'Second Item', false),
      makeTodoRecord(2, 'Third Item', false),
    ];
    sha = 'sha-teardown-discard';
    await api.loadTaskDossier('tsk-001', { silent: true });
    assert.equal(api.getState().deferredDossierSnapshot, true);

    const writesBeforeClose = paneWrites;
    api.closeTaskDossierDrawer({ refresh: false });
    assert.equal(paneWrites, writesBeforeClose, 'closeTaskDossierDrawer must cancel drag with flush: false');
    assert.equal(api.getState().dossierTodoDragActive, false);
    assert.equal(api.getState().deferredDossierSnapshot, false);

    // Re-open, start drag with deferred snapshot, then trigger workspace change -> zero redundant overview render!
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);
    items = assignListRects(pane);
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 105,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 105, clientX: 10, clientY: 105 });
    sha = 'sha-teardown-ws';
    await api.loadTaskDossier('tsk-001', { silent: true });
    const writesBeforeWs = paneWrites;
    await env.triggerWorkspaceChange('/repo-other');
    assert.equal(paneWrites, writesBeforeWs, 'Workspace switch teardown must cancel drag with flush: false');
    assert.equal(api.getState().dossierTodoDragActive, false);
    assert.equal(api.getState().deferredDossierSnapshot, false);
    assert.equal(doc._docListeners.length, baselineDocListeners);

    delete pane.innerHTML;
  } finally {
    env.cleanup();
  }
});

test('Nested todo visual hierarchy (thr-488 P2-3): emits data-todo-depth, clamped data-todo-indent <= 3, and .is-nested without breaking drag classes', async () => {
  const todos = [
    makeTodoRecord(0, 'Root Step', false, 4, 'h-d0', { indent: '', indentWidth: 0, depth: 0, parentTodoIndex: null, siblingGroupId: 0, subtreeEndIndex: 5 }),
    makeTodoRecord(1, 'Level 1 Child', false, 5, 'h-d1', { indent: '  ', indentWidth: 2, depth: 1, parentTodoIndex: 0, siblingGroupId: 1, subtreeEndIndex: 5 }),
    makeTodoRecord(2, 'Level 2 Grandchild', false, 6, 'h-d2', { indent: '    ', indentWidth: 4, depth: 2, parentTodoIndex: 1, siblingGroupId: 2, subtreeEndIndex: 5 }),
    makeTodoRecord(3, 'Level 3 Great-grandchild', false, 7, 'h-d3', { indent: '      ', indentWidth: 6, depth: 3, parentTodoIndex: 2, siblingGroupId: 3, subtreeEndIndex: 5 }),
    makeTodoRecord(4, 'Level 4 Clamped Child', false, 8, 'h-d4', { indent: '        ', indentWidth: 8, depth: 4, parentTodoIndex: 3, siblingGroupId: 4, subtreeEndIndex: 5 }),
    makeTodoRecord(5, 'Root Peer', false, 9, 'h-d0b', { indent: '', indentWidth: 0, depth: 0, parentTodoIndex: null, siblingGroupId: 0, subtreeEndIndex: 6 }),
  ];

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url }) => {
      const serverInfo = {
        apiRevision: 26,
        capabilities: [
          'coordinator_tasks',
          'coordinator_task_dossier',
          'task_dossier_todo_edit',
          'task_dossier_todo_advance',
          'task_dossier_todo_reorder',
        ],
      };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-todo',
            projectId: 'proj-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Depth Visual Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                roadmapSummary: summarizeTodos(todos),
                counts: { active: 0, archived: 0, total: 0 },
              },
            ],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Depth Visual Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
              roadmapSummary: summarizeTodos(todos),
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              content: buildTodoDossierMarkdown('[tsk-001] Depth Visual Task', todos),
              contentSha256: 'sha-depth-visual',
              roadmapSummary: summarizeTodos(todos),
              todos,
              hasTodosSection: true,
              updatedAt: '2026-12-04T09:10:00.000Z',
            },
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);
    const pane = doc.getElementById('dossier-pane-overview');
    const items = pane.querySelectorAll('.pt-dossier-todo-item');
    assert.equal(items.length, 6);

    const expected = [
      { depth: '0', indent: '0', nested: false },
      { depth: '1', indent: '1', nested: true },
      { depth: '2', indent: '2', nested: true },
      { depth: '3', indent: '3', nested: true },
      { depth: '4', indent: '3', nested: true },
      { depth: '0', indent: '0', nested: false },
    ];
    for (let i = 0; i < expected.length; i += 1) {
      assert.equal(items[i].getAttribute('data-todo-depth'), expected[i].depth);
      assert.equal(items[i].getAttribute('data-todo-indent'), expected[i].indent);
      assert.equal(items[i].classList.contains('is-nested'), expected[i].nested);
      items[i]._rect = { top: i * 40, left: 0, width: 320, height: 36, bottom: i * 40 + 36, right: 320 };
    }

    // Dragging Root Step (0, subtree 0..4) across Root Peer (5) preserves .is-nested & depth attrs after drag cancel
    items[0].querySelector('[data-action="dossier-todo-drag"]').dispatchEvent({
      type: 'pointerdown',
      button: 0,
      pointerId: 120,
      clientX: 10,
      clientY: 18,
      bubbles: true,
    });
    doc.dispatchEvent({ type: 'pointermove', pointerId: 120, clientX: 10, clientY: 225 });
    for (let i = 0; i <= 4; i += 1) {
      assert.equal(items[i].classList.contains('is-dragging'), true);
      assert.equal(items[i].classList.contains('is-nested'), expected[i].nested);
    }
    assert.equal(items[5].classList.contains('is-drop-after'), true);

    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    for (let i = 0; i < expected.length; i += 1) {
      assert.equal(items[i].classList.contains('is-dragging'), false);
      assert.equal(items[i].classList.contains('is-drop-after'), false);
      assert.equal(items[i].classList.contains('is-nested'), expected[i].nested);
      assert.equal(items[i].getAttribute('data-todo-indent'), expected[i].indent);
    }
  } finally {
    env.cleanup();
  }
});

test('View D Focus Next advance modal, slash chips/menu & 409 conflict recovery (tsk-081)', async () => {
  const todos = [
    {
      todoIndex: 0,
      lineIndex: 3,
      lineHash: 'h-focus-0',
      checked: false,
      text: '**P0** Inspect camera rig before deployment',
      inTodosSection: true,
      sectionHeading: 'Hardware Prep',
      priorityTag: 'P0',
      linkedThreadIds: [],
    },
    {
      todoIndex: 1,
      lineIndex: 4,
      lineHash: 'h-focus-1',
      checked: false,
      text: 'Backup raw footage to NAS',
      inTodosSection: true,
      sectionHeading: 'Storage',
      priorityTag: '',
      linkedThreadIds: [],
    },
  ];
  const sha1 = 'a'.repeat(64);
  const sha2 = 'b'.repeat(64);
  let curSha = sha1;
  let nextAdvanceOutcome = 'ok'; // 'ok' | 'conflict_409'
  const postedActions = [];
  const serverInfo = {
    apiRevision: 44,
    capabilities: [
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
      'slash_commands',
    ],
  };

  const makePayload = (list = todos, s = curSha) => ({
    ok: true,
    scopeKey: 'ws:/repo-todo',
    task: {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Rig Verification',
      status: 'active',
      briefPath: '.agents/tasks/tsk-001.md',
      roadmapSummary: summarizeTodos(list),
      counts: { active: 0, archived: 0, total: 0 },
    },
    dossier: {
      exists: true,
      briefPath: '.agents/tasks/tsk-001.md',
      content: buildTodoDossierMarkdown('[tsk-001] Rig Verification', list),
      contentSha256: s,
      roadmapSummary: summarizeTodos(list),
      todos: list,
      hasTodosSection: true,
      updatedAt: '2026-12-04T10:00:00.000Z',
    },
    timeline: [],
    docs: [],
    serverInfo,
  });

  const env = await bootDossierTodoSandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/commands')) {
        return {
          json: {
            ok: true,
            commands: [],
            hostCommands: [
              { name: 'goal', command: '/goal', description: 'Execute autonomously' },
              { name: 'plan', command: '/plan', description: 'Step-by-step plan' },
            ],
            skills: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-todo',
            workspacePath: '/repo-todo',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [makePayload().task],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier?')) {
        return { json: makePayload() };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body?.action === 'advance_todos' && nextAdvanceOutcome === 'conflict_409') {
          nextAdvanceOutcome = 'ok';
          curSha = sha2;
          return {
            status: 409,
            json: {
              ok: false,
              action: 'advance_todos',
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Stale digest',
              ...makePayload(todos, sha2),
            },
          };
        }
        return {
          json: {
            ok: true,
            action: body?.action,
            sentCount: body?.todoIndices?.length || 1,
            todoIndices: body?.todoIndices || [0],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'overview' });
    await flushMicrotasks(6);
    const pane = doc.getElementById('dossier-pane-overview');

    // 1. Focus Next card Advance opens unified #pt-modal-todo-adv-box (zero premature POST)
    const focusAdvBtn = pane.querySelector('[data-action="dossier-next-advance"]');
    assert.ok(focusAdvBtn);
    focusAdvBtn.click();
    assert.equal(postedActions.length, 0);
    assert.equal(api.getState().activeModalMode, 'todo_advance_confirm');
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    assert.equal(doc.getElementById('pt-modal-todo-adv-box').hidden, false);
    assert.equal(doc.getElementById('pt-modal-todo-adv-summary').textContent, 'Inspect camera rig before deployment');

    // Quick slash chip + supplemental note -> Enter submits advance_todos
    const modalNote = doc.getElementById('pt-modal-todo-adv-note');
    doc.getElementById('pt-modal-todo-adv-chips').querySelector('[data-slash-cmd="goal"]').click();
    assert.equal(modalNote.value, '/goal ');
    modalNote.value = '/plan verify cables first';
    modalNote.selectionStart = 25;
    modalNote.selectionEnd = 25;
    modalNote.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(api.getState().todoSlashMenuOpen, false, 'Menu stays closed once typing arguments after space');
    modalNote.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
    await flushMicrotasks(6);
    assert.equal(postedActions.length, 1);
    assert.equal(postedActions[0].action, 'advance_todos');
    assert.equal(postedActions[0].note, '/plan verify cables first');
    assert.deepEqual(postedActions[0].todoIndices, [0]);
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
    assert.equal(api.getState().dossierToastTone, 'ok');

    // 2. 409 dossier_conflict on Focus Next modal closes modal & sets dossierTodoConflictNotice
    nextAdvanceOutcome = 'conflict_409';
    pane.querySelector('[data-action="dossier-next-advance"]').click();
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    doc.getElementById('pt-modal-confirm').click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
    assert.ok(api.getState().dossierTodoConflictNotice);

    // 3. Inline single-advance tray & bulk bar keep quick slash chips + '/' autocomplete
    pane.querySelector('[data-action="dossier-todo-open-advance"][data-todo-index="1"]').click();
    const trayChip = pane.querySelector('.pt-dossier-todo-adv-tray [data-action="todo-slash-chip"][data-slash-cmd="goal"]');
    assert.ok(trayChip);
    trayChip.click();
    const singleNote = doc.getElementById('dossier-todo-single-adv-note');
    assert.equal(singleNote.value, '/goal ');
    singleNote.value = '/pl';
    singleNote.selectionStart = 3;
    singleNote.selectionEnd = 3;
    singleNote.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(api.getState().todoSlashMenuOpen, true);
    singleNote.dispatchEvent({ type: 'keydown', key: 'Tab', bubbles: true });
    assert.equal(singleNote.value, '/plan ');
    assert.equal(api.getState().todoSlashMenuOpen, false);
  } finally {
    env.cleanup();
  }
});
