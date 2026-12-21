import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  loadSettings,
  saveSettings,
  saveSettingsWithFastResponse,
} from '../lib/store.mjs';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs');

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

function extractFunctionSource(src, fnName) {
  const needles = [`async function ${fnName}(`, `function ${fnName}(`];
  let start = -1;
  for (const needle of needles) {
    start = src.indexOf(needle);
    if (start >= 0) break;
  }
  assert.ok(start >= 0, `Missing function ${fnName}`);
  const paramsEnd = src.indexOf(')', start);
  assert.ok(paramsEnd >= 0, `Missing params close for ${fnName}`);
  const braceStart = src.indexOf('{', paramsEnd);
  assert.ok(braceStart >= 0, `Missing brace for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTmpl = false;
  const tmplExprDepths = [];
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1] || '';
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
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle || inDouble) {
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      continue;
    }
    if (inTmpl) {
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '$' && next === '{') {
        inTmpl = false;
        tmplExprDepths.push(depth);
        depth += 1;
        i += 1;
        continue;
      }
      if (ch === '`') inTmpl = false;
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
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTmpl = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTmpl = true;
      } else if (depth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced function ${fnName}`);
}

function createReconcilableMiniDom({ initialLocale = 'en', initialHtml = '' } = {}) {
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

  function makeNamedNodeMapView(attrsMap) {
    const getList = () => [...attrsMap.entries()].map(([name, value]) => ({ name, value }));
    return {
      get length() {
        return attrsMap.size;
      },
      item: (i) => getList()[Number(i)] || null,
      getNamedItem: (name) => getList().find((a) => a.name === String(name)) || null,
      [Symbol.iterator]: function* () {
        for (const entry of getList()) yield entry;
      },
    };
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
      this._attrsView = makeNamedNodeMapView(this._attrs);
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
      this.placeholder = '';
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.offsetWidth = 100;
      this._listeners = [];
      this._lastRawHtml = '';
    }

    get children() {
      return this._childrenView;
    }
    get childNodes() {
      return this._childrenView;
    }
    get attributes() {
      return this._attrsView;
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
      for (const [k, v] of this._attrs.entries()) {
        if (k === 'id' || k === 'class' || k === 'open' || k === 'hidden' || k === 'disabled') continue;
        attrParts.push(`${k}="${v}"`);
      }
      const openTag = attrParts.length ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
      if (VOID_TAGS.has(tag)) return openTag;
      const inner =
        this._children.length > 0 ? this._children.map((c) => c.outerHTML).join('') : this._textContent;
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
      else if (key === 'placeholder') this.placeholder = val;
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
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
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
        tag === 'svg' ? SVG_NS : SVG_TAGS.has(tag) ? SVG_NS : parentNs === SVG_NS ? SVG_NS : HTML_NS;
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
    dispatchEvent: (evOrType) => {
      const ev = typeof evOrType === 'string' ? { type: evOrType } : { ...evOrType };
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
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

async function bootDossierAutoSandbox({
  onFetch,
  workspaceUris = ['/repo-dossier-auto'],
  initialLocale = 'en',
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createReconcilableMiniDom({ initialLocale, initialHtml: htmlSrc });

  let fakeNow = Date.UTC(2026, 11, 3, 12, 0, 0);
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
  const fetchCalls = [];
  const nativeDialogs = [];
  let workspaceListener = null;

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_TEST_DOSSIER_AUTO = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    openSettingsScreen,\n` +
      `    closeSettingsScreen,\n` +
      `    renderSettingsScreen,\n` +
      `    loadSettingsData,\n` +
      `    renderDossierAutoRefreshSettingsCard,\n` +
      `    submitDossierAutoSettingsSave,\n` +
      `    openTaskDossierDrawer,\n` +
      `    closeTaskDossierDrawer,\n` +
      `    loadTaskDossier,\n` +
      `    renderTaskDossierScreen,\n` +
      `    renderTaskDossierBgBar,\n` +
      `    renderTaskDossierOverviewPane,\n` +
      `    refreshRelativeTimeElements,\n` +
      `    refreshBoard,\n` +
      `    applyLocale,\n` +
      `    inspectServerInfo,\n` +
      `    resetScopeOnWorkspaceChange,\n` +
      `    getState: () => ({\n` +
      `      curLocale,\n` +
      `      settingsScreenOpen,\n` +
      `      settingsScope,\n` +
      `      loadedSettingsData,\n` +
      `      dossierAutoSaving,\n` +
      `      dossierAutoDirtyByUser,\n` +
      `      dossierAutoDraftMode,\n` +
      `      dossierAutoDraftCooldownMin,\n` +
      `      openDossierTaskKey,\n` +
      `      dossierData,\n` +
      `      lastDossierBgBarSig,\n` +
      `      lastDossierOverviewSig,\n` +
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
    const callInfo = { url, method, body, hasSignal: Boolean(init?.signal) };
    fetchCalls.push(callInfo);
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
      onWorkspaceChange: (fn) => {
        workspaceListener = fn;
      },
      onConversationChange: () => {},
      ui: {
        toggleAuxPane: () => {},
        toggleConversation: () => {},
      },
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  };

  const sandbox = {
    window: windowObj,
    document: doc,
    location: windowObj.location,
    localStorage: localStorageObj,
    navigator: {
      clipboard: { writeText: async () => {} },
      language: 'en-US',
    },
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
  const api = sandbox.__PT_TEST_DOSSIER_AUTO;
  await api.startPromise;

  return {
    api,
    doc,
    docEl,
    fetchCalls,
    nativeDialogs,
    advanceClock: (ms) => {
      fakeNow += ms;
    },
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

function createTempStoreEnv(t, prefix = 'pt-dar-ui-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = ['ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_APP_DATA_DIR'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  resetModelConfigCache();

  t.after(() => {
    resetModelConfigCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

test('Static hygiene (#58): HTML IDs, CSS infinite=19, zero transition:all, .o2-time, 3-locale I18N, zero U+00B7, strict LF, and slice compatibility', () => {
  const selfRaw = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfRaw.includes('\r\n'), false, 'Test file must use strict LF');
  assert.equal(selfRaw.charCodeAt(0) === 0xfeff, false, 'Test file must not have BOM');
  assert.equal(selfRaw.endsWith('\n'), true, 'Test file must end with trailing LF newline');
  assert.equal(selfRaw.endsWith('\n\n'), false, 'Test file must not end with blank line');
  assert.equal(selfRaw.includes('\u00B7'), false, 'Test file must not contain U+00B7');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const html = readLf(HTML_PATH);
  const css = readLf(CSS_PATH);
  const app = readLf(APP_JS_PATH);
  const main = readLf(MAIN_MJS_PATH);

  for (const [name, raw] of [
    ['index.html', html],
    ['theme.css', css],
    ['app.js', app],
  ]) {
    assert.equal(raw.charCodeAt(0) === 0xfeff, false, `${name} must not have BOM`);
    assert.equal(raw.includes('\u00B7'), false, `${name} must not contain U+00B7`);
  }

  assert.match(main, /const SERVER_API_REVISION = 46;/);
  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 46;/);
  assert.doesNotMatch(app, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);

  // CSS invariants: exact 19 infinite blocks, zero transition: all, preserve .o2-time, new selectors + light mode + <=320px
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/transition\s*:\s*all\b/i.test(cssNoComments), false, 'theme.css must have zero transition: all');
  assert.match(cssNoComments, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);\s*\}/);

  const infSelectors = [];
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let bm;
  while ((bm = blockRe.exec(cssNoComments)) !== null) {
    if (/\binfinite\b/.test(bm[2])) infSelectors.push(bm[1].trim());
  }
  assert.equal(infSelectors.length, 19, `Expected exactly 19 infinite blocks, got ${infSelectors.length}`);

  for (const cssMarker of [
    '#settings-dossier-auto-card',
    '.dossier-auto-row',
    '.pt-dossier-bg-src-pill',
    '.pt-dossier-bg-src-pill.is-auto',
    '.pt-dossier-bg-src-pill.is-manual',
    '.pt-dossier-autosync-kind',
    ':root[data-theme="light"] #settings-dossier-auto-card',
    ':root[data-theme="light"] .pt-dossier-bg-src-pill.is-auto',
    ':root[data-theme="light"] .pt-dossier-bg-src-pill.is-manual',
    '@media (max-width: 320px)',
  ]) {
    assert.ok(css.includes(cssMarker), `Missing CSS marker ${cssMarker}`);
  }

  // HTML structure & card order inside .settings-body
  const codexIdx = html.indexOf('id="settings-codex-card"');
  const darIdx = html.indexOf('id="settings-dossier-auto-card"');
  const appCardIdx = html.indexOf('id="settings-appearance-card"');
  assert.ok(
    codexIdx > 0 && darIdx > codexIdx && appCardIdx > darIdx,
    '#settings-dossier-auto-card must sit right after #settings-codex-card and before #settings-appearance-card',
  );
  for (const reqId of [
    'settings-dossier-auto-card',
    'lbl-dossier-auto-hdr',
    'lbl-dossier-auto-mode',
    'set-dossier-auto-mode',
    'desc-dossier-auto-mode',
    'lbl-dossier-auto-cooldown',
    'set-dossier-auto-cooldown',
    'desc-dossier-auto-cooldown',
    'dossier-auto-settings-meta',
    'btn-dossier-auto-save',
    'btn-dossier-auto-reset',
    'dossier-auto-settings-toast',
    'dossier-auto-settings-err',
    'dossier-auto-unsupported-hint',
  ]) {
    assert.ok(html.includes(`id="${reqId}"`), `Missing HTML element #${reqId}`);
  }
  assert.match(
    html,
    /<input[^>]*id="set-dossier-auto-cooldown"[^>]*type="number"[^>]*min="1"[^>]*max="60"[^>]*step="1"/,
  );

  // 3-locale I18N parity check
  const i18nSlice = sliceBetween(app, 'const I18N = {', 'let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const strKeys = [
    'dossierAutoHdr',
    'dossierAutoBadgeReload',
    'dossierAutoModeLabel',
    'dossierAutoModeDescGlobal',
    'dossierAutoCooldownLabel',
    'dossierAutoCooldownDesc',
    'dossierAutoSourceGlobal',
    'dossierAutoSourceProject',
    'dossierAutoSaveBtn',
    'dossierAutoSavingBtn',
    'dossierAutoResetGlobalBtn',
    'dossierAutoResetProjectBtn',
    'dossierAutoSavedToast',
    'dossierAutoResetToast',
    'dossierAutoClearedProjToast',
    'dossierAutoSaveErr',
    'dossierAutoCooldownInvalidErr',
    'dossierAutoUnsupportedErr',
    'dossierBgSrcAutoPill',
    'dossierBgSrcManualPill',
    'dossierBgAutoFailedTitle',
    'dossierMetaAutoSyncLabel',
  ];
  const fnKeys = [
    ['dossierAutoModeFollow', ['Milestone']],
    ['dossierAutoModeDescProject', ['RepoA']],
    ['dossierAutoEffectiveSummary', ['Milestone', 5]],
    ['dossierBgAutoRunningText', ['thr-009']],
    ['dossierBgAutoConflictText', ['thr-009']],
    ['dossierBgAutoCanceledText', ['thr-009']],
  ];
  const objKeys = {
    dossierAutoModeOptions: ['milestone', 'complete_only', 'off'],
    dossierAutoModeShort: ['milestone', 'complete_only', 'off'],
    dossierAutoReasonLabels: ['thread_completed', 'thread_archived', 'task_completed'],
    dossierAutoSyncEventLabels: [
      'thread_completed',
      'thread_archived',
      'task_completed',
      'task_reopened',
      'doc_attached',
    ],
  };
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18nCtx.I18N[loc];
    assert.ok(dict, `Missing I18N.${loc}`);
    for (const k of strKeys) {
      assert.equal(typeof dict[k], 'string', `I18N.${loc}.${k} must be string`);
      assert.ok(dict[k].length > 0, `Empty I18N.${loc}.${k}`);
      assert.equal(dict[k].includes('\u00B7'), false, `U+00B7 in I18N.${loc}.${k}`);
    }
    for (const [k, args] of fnKeys) {
      assert.equal(typeof dict[k], 'function', `I18N.${loc}.${k} must be function`);
      const out = String(dict[k](...args));
      assert.ok(out.length > 0, `Empty output for I18N.${loc}.${k}`);
      assert.equal(out.includes('\u00B7'), false, `U+00B7 in I18N.${loc}.${k}`);
    }
    for (const [ok, subKeys] of Object.entries(objKeys)) {
      assert.ok(dict[ok] && typeof dict[ok] === 'object', `Missing object I18N.${loc}.${ok}`);
      for (const sk of subKeys) {
        assert.equal(typeof dict[ok][sk], 'string', `Missing I18N.${loc}.${ok}.${sk}`);
        assert.ok(dict[ok][sk].length > 0, `Empty I18N.${loc}.${ok}.${sk}`);
        assert.equal(dict[ok][sk].includes('\u00B7'), false, `U+00B7 in I18N.${loc}.${ok}.${sk}`);
      }
    }
  }

  // Standalone slice compatibility (verifying guarded element/state refs never throw ReferenceError)
  const { doc } = createReconcilableMiniDom({
    initialHtml:
      '<body><div id="board-screen"></div><div id="thread-screen" hidden></div><div id="settings-screen" hidden></div><div id="board-body"></div><div id="dossier-bg-refresh-bar" hidden></div><div id="dossier-pane-overview"></div></body>',
  });
  const sliceSrc = [
    extractFunctionSource(app, 'openSettingsScreen'),
    extractFunctionSource(app, 'closeSettingsScreen'),
    extractFunctionSource(app, 'resetScopeOnWorkspaceChange'),
    extractFunctionSource(app, 'getDossierAutoSettingsDom'),
    extractFunctionSource(app, 'renderDossierAutoRefreshSettingsCard'),
    extractFunctionSource(app, 'renderDossierTriggerSourcePillHtml'),
    extractFunctionSource(app, 'renderTaskDossierBgBar'),
  ].join('\n');
  const sliceCtx = {
    document: doc,
    window: {},
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    Promise,
    requestAnimationFrame: (fn) => fn(),
  };
  vm.runInNewContext(
    `
    ${i18nSlice}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let workspace = '/repo-a';
    let scopeEpoch = 0;
    let lastSnapScopeEpoch = 0;
    let hostProjectId = '';
    let manualPopoutConvId = '';
    let lastBoardKey = '';
    let archivedFilterMode = 'all';
    const syncArchivedFilterBar = () => {};
    let lastHasGitRepo = true;
    const threadOpenState = new Map();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Set();
    let deferredDecisionsList = null;
    let lastDecisionsRenderKey = '';
    const expandedUserMsgIds = new Set();
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const pendingModelByThread = new Map();
    let cachedArchivedThreads = [];
    let cachedArchivedScopeKey = '';
    let cachedArchivedDigest = '';
    let cachedArchivedLoaded = false;
    let lastArchivedRenderKey = '';
    let lastLibWtRenderKey = '';
    const cancelingThreadIds = new Set();
    let openThreadId = '';
    const closeThreadDrawer = () => {};
    let activeModalCtx = null;
    const closePtModal = () => {};
    const clearToast = () => {};
    let openDossierTaskKey = '';
    let lastDossierBgBarSig = '';
    let dossierActionBusy = false;
    const getActiveDossierBgRefresh = () => null;
    let settingsScreenOpen = false;
    let settingsScope = 'global';
    let loadedSettingsData = null;
    let settingsDirtyByUser = false;
    let wdDirtyByUser = false;
    let codexDirtyByUser = false;
    const elSettingsErr = null;
    const elWdSettingsErr = null;
    let boardScrollTop = 0;
    const elBoardScreen = document.getElementById('board-screen');
    const elThreadScreen = document.getElementById('thread-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elBoardBody = document.getElementById('board-body');
    const closeModelMenu = () => {};
    const refreshBoard = () => {};
    const renderSettingsScreen = () => {};
    const renderUpdateCard = () => {};
    const loadSelectableModels = () => {};
    const loadSettingsData = () => {};
    const loadPluginUpdateStatus = () => {};
    const clearUpdateCardNotice = () => {};
    ${sliceSrc}
    this.sliceApi = { openSettingsScreen, closeSettingsScreen, resetScopeOnWorkspaceChange, renderTaskDossierBgBar };
    `,
    sliceCtx,
  );
  sliceCtx.sliceApi.openSettingsScreen();
  sliceCtx.sliceApi.closeSettingsScreen();
  assert.equal(sliceCtx.sliceApi.resetScopeOnWorkspaceChange('/repo-b'), true);
  sliceCtx.sliceApi.renderTaskDossierBgBar();
});

test('Settings #settings-dossier-auto-card (#58): legacy fallback, capability gating, global/project saves & resets, clamping/validation, POST-only, 3-locale & draft guard, sibling preservation', async (t) => {
  const { tempRoot } = createTempStoreEnv(t, 'pt-dar-settings-');
  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoA });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoB });

  // Seed sibling settings across global + repoA + repoB to prove section='dossier_auto_refresh' never clobbers them
  saveSettings({
    scope: 'global',
    worktreeModel: 'gemini-4-neon-high',
    watchdog: { enabled: false, cooldownMin: 22 },
    codex: { worktreeSandboxMode: 'workspace-write' },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: repoA,
    worktreeModel: 'gemini-4-neon-low',
    watchdog: { stallThresholdMin: 18 },
    codex: { worktreeSandboxMode: 'danger-full-access' },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: repoB,
    dossierAutoRefresh: { mode: 'off', cooldownMin: 25 },
  });

  let includeBgCap = false;
  let simulateLegacySettingsPayload = true;
  let forceSaveHttpStatus = 0;
  let deferredSettingsSave = null;
  let deferredSettingsGet = null;
  let curRepo = repoA;

  const makeCaps = () => [
    'settings',
    'settings_save_fast',
    'compact_state_payload',
    'coordinator_tasks',
    'coordinator_task_dossier',
    ...(includeBgCap ? ['task_dossier_background_refresh'] : []),
  ];

  const env = await bootDossierAutoSandbox({
    workspaceUris: [repoA],
    onFetch: async ({ url, method, body }) => {
      const serverInfo = { apiRevision: 26, capabilities: makeCaps() };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: curRepo,
            projectId: curRepo === repoA ? 'proj-a' : 'proj-b',
            workspacePath: curRepo,
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/settings_save')) {
        assert.equal(method, 'POST', '/api/settings_save must strictly use POST');
        assert.equal(url, '/api/settings_save', 'must never use _get fallback');
        if (forceSaveHttpStatus) {
          return {
            status: forceSaveHttpStatus,
            json: { ok: false, error: 'Method Not Allowed', serverInfo },
          };
        }
        if (deferredSettingsSave) {
          const gate = deferredSettingsSave;
          deferredSettingsSave = null;
          gate.onRequestStart?.(body);
          await gate.promise;
        }
        const saved = await saveSettingsWithFastResponse({
          ...body,
          workspacePath: body.workspaceKey || curRepo,
          workspaceKey: body.workspaceKey || curRepo,
        });
        return { json: { ...saved, scopeKey: body.workspaceKey || curRepo, serverInfo } };
      }
      if (url.startsWith('/api/settings')) {
        const snapshotRepo = curRepo;
        if (deferredSettingsGet) {
          const gate = deferredSettingsGet;
          deferredSettingsGet = null;
          gate.onRequestStart?.({ url, repo: snapshotRepo });
          await gate.promise;
        }
        const curSettings = loadSettings();
        if (simulateLegacySettingsPayload) {
          const legacySettings = JSON.parse(JSON.stringify(curSettings));
          delete legacySettings.dossierAutoRefresh;
          return {
            json: {
              ok: true,
              locale: 'en',
              scopeKey: snapshotRepo,
              settings: legacySettings,
              effective: {
                scopeKey: snapshotRepo,
                projectName: snapshotRepo === repoA ? 'repo-a' : 'repo-b',
                worktreeModel: 'gemini-4-neon-low',
                readOnlyModel: 'inherit',
                reviewModel: 'inherit',
                global: { worktreeModel: 'gemini-4-neon-high', readOnlyModel: 'inherit', reviewModel: 'inherit' },
                project: { worktreeModel: 'gemini-4-neon-low', readOnlyModel: '', reviewModel: '' },
              },
              serverInfo,
            },
          };
        }
        const saved = await saveSettingsWithFastResponse({
          scope: 'global',
          section: 'noop',
          workspacePath: snapshotRepo,
          workspaceKey: snapshotRepo,
        });
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: snapshotRepo,
            settings: curSettings,
            effective: saved.effective,
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc, fetchCalls } = env;
    const modeEl = doc.getElementById('set-dossier-auto-mode');
    const cooldownEl = doc.getElementById('set-dossier-auto-cooldown');
    const saveBtn = doc.getElementById('btn-dossier-auto-save');
    const resetBtn = doc.getElementById('btn-dossier-auto-reset');
    const metaEl = doc.getElementById('dossier-auto-settings-meta');
    const toastEl = doc.getElementById('dossier-auto-settings-toast');
    const errEl = doc.getElementById('dossier-auto-settings-err');
    const unsupEl = doc.getElementById('dossier-auto-unsupported-hint');
    const badgeEl = doc.getElementById('dossier-auto-status-badge');

    // 1. Legacy payload missing dossierAutoRefresh + missing task_dossier_background_refresh capability:
    // graceful defaults ('complete_only', 5) + unsupported hint visible + buttons disabled
    api.openSettingsScreen();
    await flushMicrotasks(6);
    assert.equal(modeEl.value, 'complete_only');
    assert.equal(cooldownEl.value, '5');
    assert.equal(unsupEl.hidden, false);
    assert.equal(saveBtn.disabled, true);
    assert.equal(modeEl.disabled, true);
    assert.equal(badgeEl.textContent, api.I18N.en.dossierAutoBadgeReload);
    assert.ok(metaEl.textContent.includes(api.I18N.en.dossierAutoSourceGlobal));

    // Clicking save while unsupported shows error toast and sends ZERO POSTs
    const savesBeforeUnsup = fetchCalls.filter((c) => c.url.includes('settings_save')).length;
    await api.submitDossierAutoSettingsSave(false);
    assert.equal(fetchCalls.filter((c) => c.url.includes('settings_save')).length, savesBeforeUnsup);

    // 2. Enable capability + full payload -> controls unlock
    includeBgCap = true;
    simulateLegacySettingsPayload = false;
    await api.refreshBoard(true);
    await api.loadSettingsData({ syncInputs: true, forceRefresh: true });
    assert.equal(unsupEl.hidden, true);
    assert.equal(saveBtn.disabled, false);
    assert.equal(modeEl.disabled, false);
    assert.deepEqual(
      modeEl.options.map((o) => o.value),
      ['milestone', 'complete_only', 'off'],
    );

    // 3. Invalid non-numeric cooldown rejects client-side without POST
    cooldownEl.value = 'abc';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(api.getState().dossierAutoDirtyByUser, true);
    saveBtn.click();
    await flushMicrotasks(4);
    assert.equal(errEl.hidden, false);
    assert.equal(errEl.textContent, api.I18N.en.dossierAutoCooldownInvalidErr);
    assert.equal(fetchCalls.filter((c) => c.url.includes('settings_save')).length, savesBeforeUnsup);

    // 4. Global save with clamping (99 -> 60) & mode='complete_only'
    modeEl.value = 'complete_only';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '99';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(6);

    const globalSaveCall = fetchCalls.filter((c) => c.url.includes('settings_save')).at(-1);
    assert.equal(globalSaveCall.method, 'POST');
    assert.equal(globalSaveCall.hasSignal, false, 'timeoutMs: 0 must not attach short AbortController timer');
    assert.equal(globalSaveCall.body.scope, 'global');
    assert.equal(globalSaveCall.body.section, 'dossier_auto_refresh');
    assert.deepEqual(globalSaveCall.body.dossierAutoRefresh, {
      mode: 'complete_only',
      cooldownMin: 60,
    });
    assert.equal(errEl.hidden, true);
    assert.equal(toastEl.textContent, api.I18N.en.dossierAutoSavedToast);
    assert.equal(cooldownEl.value, '60');
    assert.equal(api.getState().dossierAutoDirtyByUser, false);
    assert.deepEqual(loadSettings().dossierAutoRefresh, {
      mode: 'complete_only',
      cooldownMs: 3_600_000,
      requireReview: false,
    });

    // Strict POST-only discipline: HTTP 405 MUST NOT fall back to GET (/api/settings_save_get) and MUST recover UI
    forceSaveHttpStatus = 405;
    const before405Count = fetchCalls.length;
    saveBtn.click();
    await flushMicrotasks(6);
    const calls405 = fetchCalls.slice(before405Count);
    assert.equal(calls405.length, 1, 'HTTP 405 with allowGetFallback:false must issue exactly 1 POST and zero GET fallbacks');
    assert.equal(calls405[0].method, 'POST');
    assert.equal(calls405[0].url, '/api/settings_save');
    assert.equal(errEl.hidden, false);
    assert.equal(saveBtn.disabled, false);
    assert.equal(api.getState().dossierAutoSaving, false);
    forceSaveHttpStatus = 0;

    // Global save clamping low (0 -> 1) & mode='off'
    modeEl.value = 'off';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '0';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(6);
    assert.deepEqual(loadSettings().dossierAutoRefresh, {
      mode: 'off',
      cooldownMs: 60_000,
      requireReview: false,
    });
    assert.equal(cooldownEl.value, '1');

    // Global reset restores defaults ('complete_only', 5 min) without touching sibling global/project settings
    resetBtn.click();
    await flushMicrotasks(6);
    assert.equal(toastEl.textContent, api.I18N.en.dossierAutoResetToast);
    assert.equal(modeEl.value, 'complete_only');
    assert.equal(cooldownEl.value, '5');
    assert.deepEqual(loadSettings().dossierAutoRefresh, {
      mode: 'complete_only',
      cooldownMs: 300_000,
      requireReview: false,
    });

    // Save global 'milestone' 12 min before testing Project scope inherit
    modeEl.value = 'milestone';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '12';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(6);

    // 5. Switch to Project scope -> 'inherit' option appears & placeholder shows global 12 min
    doc.getElementById('btn-scope-project').click();
    await flushMicrotasks(4);
    assert.equal(api.getState().settingsScope, 'project');
    assert.deepEqual(
      modeEl.options.map((o) => o.value),
      ['inherit', 'milestone', 'complete_only', 'off'],
    );
    assert.equal(modeEl.value, 'inherit');
    assert.equal(cooldownEl.value, '');
    assert.equal(cooldownEl.placeholder, '12');
    assert.equal(resetBtn.disabled, true, 'Project reset must be disabled when no project override exists');
    assert.ok(metaEl.textContent.includes(api.I18N.en.dossierAutoSourceGlobal));

    // Save project override ('off', 7 min)
    modeEl.value = 'off';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '7';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(6);
    const projSaveCall = fetchCalls.filter((c) => c.url.includes('settings_save')).at(-1);
    assert.equal(projSaveCall.body.scope, 'project');
    assert.equal(projSaveCall.body.section, 'dossier_auto_refresh');
    assert.deepEqual(projSaveCall.body.dossierAutoRefresh, { mode: 'off', cooldownMin: 7 });
    assert.equal(resetBtn.disabled, false);
    assert.ok(metaEl.textContent.includes(api.I18N.en.dossierAutoSourceProject));
    assert.deepEqual(loadSettings().projects[repoA].dossierAutoRefresh, {
      mode: 'off',
      cooldownMs: 420_000,
    });

    // 6. Project inherit/blank save clears project override cleanly ({ mode: '', cooldownMs: '' })
    modeEl.value = 'inherit';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(6);
    const projClearViaInherit = fetchCalls.filter((c) => c.url.includes('settings_save')).at(-1);
    assert.deepEqual(projClearViaInherit.body.dossierAutoRefresh, { mode: '', cooldownMs: '' });
    assert.equal(loadSettings().projects[repoA].dossierAutoRefresh, undefined);

    // Set project override again and test Project Reset button
    modeEl.value = 'milestone';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '3';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(6);
    assert.deepEqual(loadSettings().projects[repoA].dossierAutoRefresh, {
      mode: 'milestone',
      cooldownMs: 180_000,
    });
    resetBtn.click();
    await flushMicrotasks(6);
    assert.equal(toastEl.textContent, api.I18N.en.dossierAutoClearedProjToast);
    assert.equal(modeEl.value, 'inherit');
    assert.equal(cooldownEl.value, '');
    assert.equal(loadSettings().projects[repoA].dossierAutoRefresh, undefined);

    // 7. Verify ALL sibling settings (global + repoA + repoB) remained untouched!
    const finalDisk = loadSettings();
    assert.equal(finalDisk.defaults.worktreeModel, 'gemini-4-neon-high');
    assert.equal(finalDisk.watchdog.enabled, false);
    assert.equal(finalDisk.watchdog.cooldownMin, 22);
    assert.equal(finalDisk.projects[repoA].worktreeModel, 'gemini-4-neon-low');
    assert.equal(finalDisk.projects[repoA].watchdog.stallThresholdMin, 18);
    assert.equal(finalDisk.projects[repoA].codex.worktreeSandboxMode, 'danger-full-access');
    assert.deepEqual(finalDisk.projects[repoB].dossierAutoRefresh, {
      mode: 'off',
      cooldownMs: 1_500_000,
    });

    // 8. applyLocale() across 3 locales preserves uncommitted user draft & updates labels cleanly
    modeEl.value = 'off';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '22';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(api.getState().dossierAutoDirtyByUser, true);

    for (const loc of ['zh-CN', 'zh-TW', 'en']) {
      api.applyLocale(loc);
      assert.equal(doc.getElementById('lbl-dossier-auto-hdr').textContent, api.I18N[loc].dossierAutoHdr);
      assert.equal(saveBtn.textContent, api.I18N[loc].dossierAutoSaveBtn);
      assert.equal(resetBtn.textContent, api.I18N[loc].dossierAutoResetProjectBtn);
      assert.equal(modeEl.value, 'off', `${loc} locale switch must preserve dirty mode draft`);
      assert.equal(cooldownEl.value, '22', `${loc} locale switch must preserve dirty cooldown draft`);
      assert.equal(metaEl.textContent.includes('\u00B7'), false);
    }

    // 9. Scope/workspace reload resets dossierAutoDirtyByUser & draft fields cleanly, then loads repoB config
    curRepo = repoB;
    await env.triggerWorkspaceChange(repoB);
    assert.equal(api.getState().dossierAutoDirtyByUser, false);
    assert.equal(modeEl.value, 'off');
    assert.equal(cooldownEl.value, '25');

    modeEl.value = 'complete_only';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '17';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(api.getState().dossierAutoDirtyByUser, true);

    const repoC = join(tempRoot, 'repo-c');
    assert.equal(api.resetScopeOnWorkspaceChange(repoC), true);
    assert.equal(api.getState().dossierAutoDirtyByUser, false);
    assert.equal(api.getState().dossierAutoDraftMode, '');
    assert.equal(api.getState().dossierAutoDraftCooldownMin, '');

    // 10. Late settings_save response after workspace switch AND Global<->Project scope switch must be ignored safely
    curRepo = repoA;
    await env.triggerWorkspaceChange(repoA);
    doc.getElementById('btn-scope-project').click();
    assert.equal(api.getState().settingsScope, 'project');

    let resolveDeferredSaveA = null;
    let deferredSaveAStarted = false;
    deferredSettingsSave = {
      promise: new Promise((resolve) => {
        resolveDeferredSaveA = resolve;
      }),
      onRequestStart: () => {
        deferredSaveAStarted = true;
      },
    };
    modeEl.value = 'off';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '19';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(4);
    assert.equal(deferredSaveAStarted, true, 'In-flight settings_save request must be active for repoA');
    assert.equal(api.getState().dossierAutoSaving, true);

    // Switch workspace to repoB while repoA save is still in flight, then edit repoB draft
    curRepo = repoB;
    await env.triggerWorkspaceChange(repoB);
    assert.equal(api.getState().dossierAutoSaving, false);
    assert.equal(saveBtn.disabled, false);
    modeEl.value = 'complete_only';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '17';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    toastEl.textContent = '';

    // Resolve stale repoA save -> repoB loadedSettingsData, dirty draft, and unlocked save button MUST remain intact!
    resolveDeferredSaveA();
    await flushMicrotasks(8);
    assert.equal(api.getState().loadedSettingsData.scopeKey, repoB);
    assert.equal(api.getState().dossierAutoDirtyByUser, true);
    assert.equal(modeEl.value, 'complete_only');
    assert.equal(cooldownEl.value, '17');
    assert.equal(api.getState().dossierAutoSaving, false);
    assert.equal(saveBtn.disabled, false);
    assert.equal(toastEl.textContent, '', 'Stale repoA save must not flash toast over repoB');

    // Also test Project -> Global switch while project save on repoB is still in flight
    let resolveDeferredSaveProj = null;
    let deferredSaveProjStarted = false;
    deferredSettingsSave = {
      promise: new Promise((resolve) => {
        resolveDeferredSaveProj = resolve;
      }),
      onRequestStart: () => {
        deferredSaveProjStarted = true;
      },
    };
    modeEl.value = 'milestone';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '9';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(4);
    assert.equal(deferredSaveProjStarted, true);
    assert.equal(api.getState().dossierAutoSaving, true);

    doc.getElementById('btn-scope-global').click();
    assert.equal(api.getState().settingsScope, 'global');
    assert.equal(api.getState().dossierAutoSaving, false);
    assert.equal(saveBtn.disabled, false);
    modeEl.value = 'off';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '33';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    toastEl.textContent = '';

    resolveDeferredSaveProj();
    await flushMicrotasks(8);
    assert.equal(api.getState().settingsScope, 'global');
    assert.equal(api.getState().dossierAutoDirtyByUser, true);
    assert.equal(modeEl.value, 'off');
    assert.equal(cooldownEl.value, '33');
    assert.equal(api.getState().dossierAutoSaving, false);
    assert.equal(saveBtn.disabled, false);
    assert.equal(toastEl.textContent, '', 'Stale project save must not flash toast over Global tab');

    // Switching BACK to Project after in-flight save settled MUST reflect saved milestone / 9 min (never stale cache!)
    doc.getElementById('btn-scope-project').click();
    assert.equal(api.getState().settingsScope, 'project');
    assert.equal(api.getState().dossierAutoDirtyByUser, false);
    assert.equal(modeEl.value, 'milestone', 'Re-visiting Project tab after background save must display saved mode');
    assert.equal(cooldownEl.value, '9', 'Re-visiting Project tab after background save must display saved cooldown');

    // Switching Project -> Global -> BACK to Project BEFORE in-flight save settles must also refresh cleanly once resolved
    let resolveDeferredSaveProj2 = null;
    deferredSettingsSave = {
      promise: new Promise((resolve) => {
        resolveDeferredSaveProj2 = resolve;
      }),
    };
    modeEl.value = 'complete_only';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '12';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(4);
    assert.equal(api.getState().dossierAutoSaving, true);

    doc.getElementById('btn-scope-global').click();
    doc.getElementById('btn-scope-project').click();
    assert.equal(api.getState().settingsScope, 'project');
    assert.equal(api.getState().dossierAutoSaving, false);
    assert.equal(api.getState().dossierAutoDirtyByUser, false);

    resolveDeferredSaveProj2();
    await flushMicrotasks(8);
    assert.equal(modeEl.value, 'complete_only');
    assert.equal(cooldownEl.value, '12');
    assert.equal(api.getState().dossierAutoSaving, false);
    assert.equal(saveBtn.disabled, false);

    // Out-of-order concurrent saves across Project (delayed #1) & Global (fast #2) triggers forced GET /api/settings on repoB;
    // holding repoB's forced GET until AFTER switching to repoA proves stale GET never overwrites repoA cache or screen!
    curRepo = repoB;
    await env.triggerWorkspaceChange(repoB);
    doc.getElementById('btn-scope-project').click();
    let resolveSlowSaveB = null;
    let slowSaveStarted = false;
    deferredSettingsSave = {
      promise: new Promise((resolve) => {
        resolveSlowSaveB = resolve;
      }),
      onRequestStart: () => {
        slowSaveStarted = true;
      },
    };
    modeEl.value = 'off';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '29';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(4);
    assert.equal(slowSaveStarted, true);

    doc.getElementById('btn-scope-global').click();
    modeEl.value = 'milestone';
    modeEl.dispatchEvent({ type: 'change', bubbles: true });
    cooldownEl.value = '7';
    cooldownEl.dispatchEvent({ type: 'input', bubbles: true });
    saveBtn.click();
    await flushMicrotasks(6);
    assert.equal(api.getState().dossierAutoSaving, false);

    let resolveLateGetB = null;
    let lateGetBStarted = false;
    deferredSettingsGet = {
      promise: new Promise((resolve) => {
        resolveLateGetB = resolve;
      }),
      onRequestStart: ({ repo }) => {
        if (repo === repoB) lateGetBStarted = true;
      },
    };
    resolveSlowSaveB();
    await flushMicrotasks(4);
    assert.equal(lateGetBStarted, true, 'Out-of-order save resolution must trigger forced GET /api/settings');

    // Switch workspace to repoA while repoB's forced GET is still pending (repoA loads its own /api/settings immediately)
    curRepo = repoA;
    await env.triggerWorkspaceChange(repoA);
    doc.getElementById('btn-scope-project').click();
    assert.equal(api.getState().loadedSettingsData.scopeKey, repoA);
    const repoAModeBeforeLateGet = modeEl.value;
    const repoACooldownBeforeLateGet = cooldownEl.value;

    // Resolve stale repoB forced GET -> MUST be ignored completely!
    resolveLateGetB();
    await flushMicrotasks(8);
    assert.equal(api.getState().loadedSettingsData.scopeKey, repoA, 'Stale repoB GET must never overwrite repoA loadedSettingsData');
    assert.equal(modeEl.value, repoAModeBeforeLateGet);
    assert.equal(cooldownEl.value, repoACooldownBeforeLateGet);

    assert.equal(fetchCalls.some((c) => c.url.includes('_get')), false);
    assert.equal(env.nativeDialogs.length, 0);
  } finally {
    env.cleanup();
  }
});

test('View D (#58): triggerSource auto vs manual bar distinction, sig invalidation, manual button never disabled by off/cooldown, and lastDossierAutoSync overview row', async () => {
  let bgRefresh = {
    status: 'running',
    threadId: 'pt-bg-auto-1',
    localId: 'thr-021',
    triggerSource: 'auto',
    autoReason: 'thread_completed',
    activeTool: 'read_file',
    toolStepCount: 3,
    dismissedAt: '',
  };
  let lastAutoSync = {
    updatedAt: '2026-12-03T11:55:00.000Z',
    eventKind: 'thread_completed',
    eventKey: 'ev-1',
    threadId: 'th-w1',
    localId: 'thr-007',
  };
  let includeTaskAutoSync = false;

  const serverInfo = {
    apiRevision: 26,
    capabilities: [
      'settings',
      'settings_save_fast',
      'compact_state_payload',
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_background_refresh',
    ],
  };

  const makeTask = () => ({
    taskKey: 'tsk-058',
    localId: 'tsk-058',
    title: 'Auto Update View D Visibility',
    status: 'active',
    briefPath: '.agents/tasks/tsk-058.md',
    updatedAt: '2026-12-03T11:56:00.000Z',
    ...(includeTaskAutoSync && lastAutoSync ? { lastDossierAutoSync: lastAutoSync } : {}),
    counts: { active: 0, archived: 0, total: 0 },
  });

  const env = await bootDossierAutoSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-dossier-auto',
            projectId: 'proj-auto',
            workspacePath: '/repo-dossier-auto',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [makeTask()],
            threads: [],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/settings')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-dossier-auto',
            settings: {
              defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
              dossierAutoRefresh: { mode: 'off', cooldownMs: 3_600_000 },
              projects: {},
            },
            effective: {
              scopeKey: 'ws:/repo-dossier-auto',
              dossierAutoRefresh: {
                mode: 'off',
                cooldownMs: 3_600_000,
                cooldownMin: 60,
                source: 'global',
                hasProjectOverride: false,
                global: { mode: 'off', cooldownMs: 3_600_000 },
                project: {},
              },
            },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        return {
          json: {
            ok: true,
            task: makeTask(),
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-058.md',
              contentSha256: 'sha-58',
              updatedAt: '2026-12-03T11:56:00.000Z',
              content: '# Dossier\n\n## Timeline\n- [2026-12-03] `thr-007` completed',
              ...(includeTaskAutoSync ? {} : { lastDossierAutoSync: lastAutoSync }),
            },
            backgroundRefresh: bgRefresh,
            lastDossierAutoSync: includeTaskAutoSync ? null : lastAutoSync,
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
    await api.loadSettingsData({ syncInputs: true });
    await api.openTaskDossierDrawer('tsk-058');
    await flushMicrotasks(6);

    const bgBar = doc.getElementById('dossier-bg-refresh-bar');
    const sumBtn = doc.getElementById('btn-dossier-coord-summarize');
    const overviewPane = doc.getElementById('dossier-pane-overview');

    // 1. Auto running state across all 3 locales
    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      api.applyLocale(loc);
      const pill = bgBar.querySelector('.pt-dossier-bg-src-pill');
      assert.ok(pill, `${loc} must render .pt-dossier-bg-src-pill`);
      assert.equal(pill.classList.contains('is-auto'), true);
      assert.equal(pill.textContent, api.I18N[loc].dossierBgSrcAutoPill);
      assert.ok(bgBar.classList.contains('is-auto'));
      assert.ok(bgBar.textContent.includes(api.I18N[loc].dossierBgAutoRunningText('')));
      assert.ok(bgBar.textContent.includes(api.I18N[loc].dossierAutoReasonLabels.thread_completed));
      assert.equal(bgBar.textContent.includes('\u00B7'), false);
    }

    // 2. Flipping ONLY triggerSource 'auto' -> 'manual' on same status/threadId MUST invalidate sig & re-render
    api.applyLocale('en');
    bgRefresh = { ...bgRefresh, triggerSource: 'manual', autoReason: '' };
    await api.loadTaskDossier('tsk-058', { silent: true });
    const manualPill = bgBar.querySelector('.pt-dossier-bg-src-pill');
    assert.ok(manualPill);
    assert.equal(manualPill.classList.contains('is-manual'), true);
    assert.equal(manualPill.textContent, api.I18N.en.dossierBgSrcManualPill);
    assert.ok(bgBar.classList.contains('is-manual'));
    assert.ok(bgBar.textContent.includes(api.I18N.en.dossierBgRunningText('')));

    // 3. Auto conflict & auto failed states show distinct auto phrasing + reason + source pill
    bgRefresh = {
      status: 'conflict',
      threadId: 'pt-bg-auto-c',
      localId: 'thr-022',
      triggerSource: 'auto',
      autoReason: 'thread_archived',
      hasCandidate: true,
      candidatePreview: '# Auto Candidate',
      dismissedAt: '',
    };
    await api.loadTaskDossier('tsk-058', { silent: true });
    assert.equal(bgBar.querySelector('.pt-dossier-bg-src-pill')?.classList.contains('is-auto'), true);
    assert.ok(bgBar.textContent.includes(api.I18N.en.dossierBgAutoConflictText('')));
    assert.ok(bgBar.textContent.includes(api.I18N.en.dossierAutoReasonLabels.thread_archived));
    // Note: even with mode='off' & 60m cooldown, manual AI Summarize is ENABLED because bg is NOT running!
    assert.equal(sumBtn.disabled, false);

    bgRefresh = {
      status: 'failed',
      threadId: 'pt-bg-auto-f',
      localId: 'thr-023',
      triggerSource: 'auto',
      autoReason: 'task_completed',
      error: 'Timeout in auto background refresh',
      dismissedAt: '',
    };
    await api.loadTaskDossier('tsk-058', { silent: true });
    assert.equal(bgBar.querySelector('.pt-dossier-bg-src-pill')?.classList.contains('is-auto'), true);
    assert.ok(bgBar.textContent.includes(api.I18N.en.dossierBgAutoFailedTitle));
    assert.ok(bgBar.textContent.includes(api.I18N.en.dossierAutoReasonLabels.task_completed));
    assert.equal(sumBtn.disabled, false);

    // 4. Overview lastDossierAutoSync row renders relative data-rel-ts + localized event kind label cleanly (no U+00B7)
    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      api.applyLocale(loc);
      const syncRow = overviewPane.querySelector('.pt-dossier-meta-row.is-auto-sync');
      assert.ok(syncRow, `${loc} must render .pt-dossier-meta-row.is-auto-sync`);
      assert.ok(syncRow.textContent.includes(api.I18N[loc].dossierMetaAutoSyncLabel));
      assert.ok(syncRow.textContent.includes(api.I18N[loc].dossierAutoSyncEventLabels.thread_completed));
      assert.ok(syncRow.textContent.includes('thr-007'));
      const relEl = syncRow.querySelector('[data-rel-ts]');
      assert.ok(relEl, `${loc} auto-sync row must include [data-rel-ts]`);
      assert.equal(relEl.getAttribute('data-rel-ts'), '2026-12-03T11:55:00.000Z');
      assert.equal(relEl.getAttribute('data-rel-fmt'), 'ago');
      assert.equal(syncRow.textContent.includes('\u00B7'), false);
    }

    // 5. Changing lastDossierAutoSync to tk?.lastDossierAutoSync fallback invalidates ovSig & updates event kind + live relTime
    api.applyLocale('en');
    includeTaskAutoSync = true;
    lastAutoSync = {
      updatedAt: '2026-12-03T11:59:00.000Z',
      eventKind: 'doc_attached',
      eventKey: 'ev-2',
      threadId: '',
      localId: '',
    };
    await api.loadTaskDossier('tsk-058', { silent: true });
    const updatedSyncRow = overviewPane.querySelector('.pt-dossier-meta-row.is-auto-sync');
    assert.ok(updatedSyncRow);
    assert.ok(updatedSyncRow.textContent.includes(api.I18N.en.dossierAutoSyncEventLabels.doc_attached));
    assert.equal(updatedSyncRow.querySelector('[data-rel-ts]')?.getAttribute('data-rel-ts'), '2026-12-03T11:59:00.000Z');
    assert.equal(updatedSyncRow.textContent.includes('1m ago'), true);

    env.advanceClock(120_000);
    api.refreshRelativeTimeElements(doc.getElementById('task-dossier-screen'));
    assert.equal(updatedSyncRow.textContent.includes('3m ago'), true);

    // 6. Empty/missing lastDossierAutoSync hides the auto-sync row cleanly
    lastAutoSync = null;
    await api.loadTaskDossier('tsk-058', { silent: true });
    assert.equal(overviewPane.querySelector('.pt-dossier-meta-row.is-auto-sync'), null);
    assert.equal(env.nativeDialogs.length, 0);
  } finally {
    env.cleanup();
  }
});
