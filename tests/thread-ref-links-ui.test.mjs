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

const UNICODE_TRIANGLE_RE = /[\u25B2-\u25BC\u25C0-\u25C5\u25E2-\u25E5]/;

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

function extractBalancedFn(src, fnName) {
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

function createMiniDom({ initialLocale = 'en', initialHtml = '' } = {}) {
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
          return (name) => target.find((el) => el && (el.id === name || el.getAttribute?.('name') === name)) || null;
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
    rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, k, v1, v2, v3) => {
      attrMatches.push([k.trim(), v1 ?? v2 ?? v3]);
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
      const inner = this._children.length > 0 ? this._children.map((c) => c.outerHTML).join('') : this._textContent;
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
      ev.preventDefault = () => {
        ev.defaultPrevented = true;
      };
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
        if (parent && parent.nodeType === 1) {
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
      const elNs = tag === 'svg' ? SVG_NS : SVG_TAGS.has(tag) ? SVG_NS : parentNs === SVG_NS ? SVG_NS : HTML_NS;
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
      if (parent && parent.nodeType === 1) {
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

async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function bootThreadRefSandbox({
  onFetch,
  workspaceUris = ['/repo-thread-ref'],
  initialLocale = 'en',
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createMiniDom({ initialLocale, initialHtml: htmlSrc });

  const activeIntervals = new Map();
  let nextIntervalId = 1;
  const fetchCalls = [];
  let workspaceListener = null;

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_TEST_THREAD_REF = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    renderTextWithThreadRefs,\n` +
      `    linkifyThreadRefsHtml,\n` +
      `    renderInlineMd,\n` +
      `    renderMarkdown,\n` +
      `    renderReleaseNotesHtml,\n` +
      `    renderDecisionsPanel,\n` +
      `    renderDecisionsPanelHtml,\n` +
      `    renderCoordTaskCardHtml,\n` +
      `    renderCoordTaskDetailHeaderHtml,\n` +
      `    renderTaskDossierOverviewPane,\n` +
      `    renderTaskDossierTimelinePane,\n` +
      `    renderTaskDossierDocsPane,\n` +
      `    openTaskDossierDrawer,\n` +
      `    closeTaskDossierDrawer,\n` +
      `    openThreadDrawer,\n` +
      `    closeThreadDrawer,\n` +
      `    openThreadRefPreview,\n` +
      `    bindOverviewEvents,\n` +
      `    bindStreamInteractiveElements,\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    applyLocale,\n` +
      `    switchBoardTab,\n` +
      `    getRenderMarkdownCacheStats,\n` +
      `    resetRenderMarkdownCache,\n` +
      `    getState: () => ({\n` +
      `      scopeEpoch,\n` +
      `      curLocale,\n` +
      `      currentTab,\n` +
      `      openThreadId,\n` +
      `      openThreadObj,\n` +
      `      openDossierTaskKey,\n` +
      `      dossierActiveView,\n` +
      `      dossierDocPath,\n` +
      `      dossierDocId,\n` +
      `      dossierReturnTaskKey,\n` +
      `      dossierReturnView,\n` +
      `      dossierReturnDocPath,\n` +
      `      dossierReturnDocId,\n` +
      `      boardToastText: boardToastState?.text || '',\n` +
      `      threadToastText: threadToastState?.text || '',\n` +
      `      dossierToastText: dossierToastState?.text || '',\n` +
      `      threadRefOpenSeq,\n` +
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
    fetchCalls.push({ url, method, signal: init?.signal || null });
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
    innerWidth: 520,
    innerHeight: 760,
    localStorage: localStorageObj,
    addEventListener: () => {},
    removeEventListener: () => {},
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
    Date,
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
    console,
    globalThis: null,
  };
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;

  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const api = sandbox.__PT_TEST_THREAD_REF;
  await api.startPromise;

  return {
    api,
    doc,
    docEl,
    fetchCalls,
    triggerWorkspaceChange: async (nextWs) => {
      if (workspaceListener) {
        workspaceListener([nextWs]);
        await flushMicrotasks(10);
      }
    },
    cleanup: () => {
      activeIntervals.clear();
    },
  };
}

test('Static gate: 3-locale I18N symmetry, CSS 19 infinite / 0 transition:all / 0 bare surface, zero U+00B7, rev 40 aligned', () => {
  const selfRaw = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfRaw.includes('\r\n'), false, 'Test file must use strict LF');
  assert.equal(selfRaw.charCodeAt(0) === 0xfeff, false, 'Test file must not have BOM');
  assert.equal(selfRaw.includes('\u00B7'), false, 'Test file must not contain U+00B7');
  assert.equal(UNICODE_TRIANGLE_RE.test(selfRaw), false, 'Test file must not contain Unicode triangles');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const appRaw = readFileSync(APP_JS_PATH, 'utf8');
  const cssRaw = readFileSync(CSS_PATH, 'utf8');
  const htmlRaw = readFileSync(HTML_PATH, 'utf8');
  for (const [name, raw] of [
    ['app.js', appRaw],
    ['theme.css', cssRaw],
    ['index.html', htmlRaw],
  ]) {
    assert.equal(raw.charCodeAt(0) === 0xfeff, false, `${name} must not have BOM`);
    assert.equal(raw.includes('\u00B7'), false, `${name} must not contain U+00B7`);
    assert.equal(UNICODE_TRIANGLE_RE.test(raw), false, `${name} must not contain Unicode triangles`);
  }

  const app = readLf(APP_JS_PATH);
  const css = readLf(CSS_PATH);
  const main = readLf(MAIN_MJS_PATH);

  // Validate full JS VM compilation
  new vm.Script(app, { filename: 'sidecars/threads/app.js' });

  // Backend SERVER_API_REVISION and EXPECTED_SERVER_API_REVISION aligned to 40
  assert.match(main, /const SERVER_API_REVISION = 41;/);
  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 41;/);

  // I18N 1:1 symmetry across en / zh-CN / zh-TW
  const i18nSlice = sliceBetween(app, 'const I18N = {', '\n  let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  for (const loc of ['zh-CN', 'zh-TW']) {
    assert.deepEqual(
      Object.keys(i18nCtx.I18N[loc]).sort(),
      enKeys,
      `I18N.${loc} keys must be 1:1 symmetric with en`,
    );
  }
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18nCtx.I18N[loc];
    assert.equal(typeof dict.threadRefOpenTip, 'function');
    assert.equal(typeof dict.threadRefNotFound, 'function');
    assert.ok(dict.threadRefOpenTip('thr-429').includes('thr-429'));
    assert.ok(dict.threadRefNotFound('thr-99999').includes('thr-99999'));
  }

  // CSS invariants: strictly 19 infinite, 0 transition: all, 0 bare --pt-surface, inline pill rules
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `theme.css must have exactly 19 infinite rules, got ${infMatches.length}`);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false, 'Zero transition: all allowed');
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false, 'Zero bare --pt-surface allowed');
  assert.match(cssNoComments, /\.pt-thread-ref\s*\{[^}]*display:\s*inline;/);
  assert.match(cssNoComments, /\.pt-thread-ref\.is-code code/);
  assert.match(cssNoComments, /\.pt-thread-ref\[aria-busy="true"\]\s*\{[^}]*opacity:\s*0\.65;[^}]*cursor:\s*progress;/);
  assert.match(cssNoComments, /:root\[data-theme="light"\]\s+button\.pt-thread-ref/);
  assert.match(cssNoComments, /:root\[data-status-tint="off"\]\s+button\.pt-thread-ref/);
});

test('VM slice extraction: linkifyThreadRefsHtml, renderTextWithThreadRefs, renderInlineMd, renderMarkdown & Release Notes exclusion', () => {
  const app = readLf(APP_JS_PATH);
  const i18nSlice = sliceBetween(app, 'const I18N = {', '\n  let curLocale =');
  const escSlice = sliceBetween(app, 'const esc = (s) =>', '\n  const isPanelHidden =');
  const mdSlice = sliceBetween(
    app,
    'function extractFileExtBadge(label, uri) {',
    '\n  function bindStreamInteractiveElements(',
  );
  const releaseFnSrc = extractBalancedFn(app, 'renderReleaseNotesHtml');

  const sandbox = { String, Number, Boolean, Array, Object, Set, Map, RegExp, Math, JSON };
  vm.createContext(sandbox);
  vm.runInContext(
    `${i18nSlice}\nlet curLocale = 'zh-CN';\nconst L = () => I18N[curLocale] || I18N.en;\n${escSlice}\n${mdSlice}\n${releaseFnSrc}\n` +
      `this.api = { renderTextWithThreadRefs, linkifyThreadRefsHtml, renderInlineMd, renderMarkdown, renderReleaseNotesHtml, getRenderMarkdownCacheStats, resetRenderMarkdownCache };`,
    sandbox,
  );
  const {
    renderTextWithThreadRefs,
    renderInlineMd,
    renderMarkdown,
    renderReleaseNotesHtml,
    resetRenderMarkdownCache,
  } = sandbox.api;

  // 1. Positive plain text & boundary cases
  const plainCases = [
    ['独立引用 thr-429 完成', ['thr-429']],
    ['大写引用 THR-429 与小写 thr-007', ['thr-429', 'thr-007']],
    ['中文括号（thr-429）与紧邻thr-429复审', ['thr-429', 'thr-429']],
    ['半角方括号 [thr-429] 验证', ['thr-429']],
    ['多引用串联 thr-820/thr-822/thr-823', ['thr-820', 'thr-822', 'thr-823']],
  ];
  for (const [input, expectedRefs] of plainCases) {
    const html = renderTextWithThreadRefs(input);
    const actualRefs = [...html.matchAll(/data-thread-ref="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(actualRefs, expectedRefs, `Unexpected refs for "${input}": ${html}`);
  }
  const slashHtml = renderTextWithThreadRefs('参见 thr-820/thr-822');
  assert.ok(slashHtml.includes('</button>/<button '), 'Slash-separated refs must render adjacent clickable buttons');
  const upperHtml = renderTextWithThreadRefs('见 THR-429');
  assert.ok(upperHtml.includes('data-thread-ref="thr-429"') && upperHtml.includes('>THR-429</button>'));

  // 2. Negative / anti-false-positive boundary cases
  const blockedInputs = [
    'branch thread/thr-832-fix',
    'branch thread/thr-832',
    'internal id pt-48230014-thr-429',
    'url https://example.com/thr-429',
    'url query https://example.com/path?id=thr-429',
    'prefix foo_thr-429 and thr-429_v2',
    'file thr-429.md and v1.thr-429',
    'colon thr-429:10 and id:thr-429',
    'winpath docs\\thr-429 and thr-429\\a',
    'mixed thr-820/foo and a/thr-820/thr-822',
    'double slash thr-820//thr-822',
    'alpha boundary athr-429 thr-429x',
  ];
  for (const input of blockedInputs) {
    const html = renderTextWithThreadRefs(input);
    assert.equal(
      html.includes('pt-thread-ref'),
      false,
      `Must NOT linkify false-positive "${input}", got: ${html}`,
    );
  }

  // 3. XSS safety & Markdown inline code / fenced code / existing links
  const xssHtml = renderTextWithThreadRefs('<img src=x onerror=alert(1)> thr-429');
  assert.equal(xssHtml.includes('<img'), false, 'Must escape raw HTML tags');
  assert.ok(xssHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(xssHtml.includes('data-thread-ref="thr-429"'));

  const isolatedCodeHtml = renderInlineMd('完成 `thr-429` 验证');
  assert.ok(
    isolatedCodeHtml.includes(
      '<button type="button" class="pt-thread-ref is-code" data-thread-ref="thr-429"',
    ),
  );
  assert.ok(isolatedCodeHtml.includes('<code>thr-429</code></button>'));

  const nonIsolatedCodeHtml = renderInlineMd('运行 `git checkout thread/thr-832` 与 `thr-429.md` 或 `see thr-429`');
  assert.equal(
    nonIsolatedCodeHtml.includes('pt-thread-ref'),
    false,
    `Non-isolated inline code must NOT linkify: ${nonIsolatedCodeHtml}`,
  );

  const mdHtml = renderMarkdown(
    [
      '### 标题 thr-428',
      '',
      '> 引用 thr-428-a 与 (thr-428)',
      '',
      '| 线程 | 状态 |',
      '| --- | --- |',
      '| thr-427 | ok |',
      '',
      '参考 **thr-429** 与 ~~thr-430~~ 还有 `thr-431` 以及 [https://example.com/thr-432](https://example.com/thr-432)',
      '',
      '[查看 thr-433](file:///repo/thr-433.md)',
      '',
      '```js',
      '// fenced code thr-434 must stay plain',
      'const ref = "thr-435";',
      '```',
    ].join('\n'),
  );
  const mdRefs = [...mdHtml.matchAll(/data-thread-ref="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(mdRefs, ['thr-428', 'thr-428', 'thr-427', 'thr-429', 'thr-430', 'thr-431']);
  assert.equal(mdHtml.includes('thr-434</button>'), false);
  assert.equal(mdHtml.includes('thr-435</button>'), false);
  assert.ok(mdHtml.includes('<a href="https://example.com/thr-432"'));
  assert.ok(mdHtml.includes('class="file-pill"'));

  // 4. Release Notes explicitly disables thread ref linkification & does NOT pollute LRU cache
  resetRenderMarkdownCache();
  const sharedMd = 'Fix issue in thr-429 and `thr-430`';
  const relHtml = renderReleaseNotesHtml(sharedMd);
  assert.equal(relHtml.includes('pt-thread-ref'), false, 'Release notes must disable thr-NNN linkification');
  assert.ok(relHtml.includes('<code>thr-430</code>'));
  const dossierMdHtml = renderMarkdown(sharedMd);
  const cacheRefs = [...dossierMdHtml.matchAll(/data-thread-ref="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cacheRefs, ['thr-429', 'thr-430'], 'LRU cache key must isolate linkify flag');
});

test('End-to-end UI behavior: decisions, task summaries, View D dossier, lazy archived prefetch, 404 toast, scope race & return stack', async () => {
  const serverInfo = {
    version: '3.0.0',
    apiRevision: 41,
    capabilities: [
      'compact_state_payload',
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
      'task_dossier_todo_reorder',
      'task_dossier_background_refresh',
      'task_dossier_review_approval',
    ],
  };

  let nextThreadFetchDeferred = null;
  const activeThreads = [
    {
      threadId: 'pt-uuid-101',
      localId: 'thr-101',
      projectSeq: 101,
      title: 'Active worker 101',
      bucket: 'idle',
      taskId: 'tsk-022',
      archived: false,
    },
  ];
  const tasks = [
    {
      taskKey: 'tsk-022',
      localId: 'tsk-022',
      projectSeq: 22,
      title: 'Linkify thread refs',
      summary: 'Coordinate thr-101 and thr-429 without breaking thread/thr-832',
      status: 'active',
      counts: { active: 1, archived: 1, total: 2 },
      roadmapSummary: { done: 0, total: 1, nextTodo: 'Check `thr-429` and thr-101' },
      docs: [{ kind: 'file', docId: 'doc-spec-1', path: 'docs/spec.md', title: 'Spec Doc' }],
    },
  ];
  const archivedTask = {
    taskKey: 'tsk-020',
    localId: 'tsk-020',
    projectSeq: 20,
    title: 'Archived task 20',
    summary: 'Follow up with thr-429 and thr-101',
    status: 'archived',
    counts: { active: 0, archived: 1, total: 1 },
  };
  const decisions = [
    {
      id: 'dec-099',
      title: '是否合并 thr-101 的方案？',
      summary: '请对照 thr-429（忽略 pt-48230014-thr-429）做决定',
      options: [{ id: 'ok', label: '同意', style: 'primary' }],
    },
  ];

  const dossierMd = [
    '# [tsk-022] Linkify thread refs',
    '',
    '## 背景与目标',
    '结合 thr-101 与 `thr-429` 完成交付。',
    '',
    '## 当前待办与路线图',
    '- [ ] 复核 `thr-429` 输出并对比 thr-101',
  ].join('\n');

  const env = await bootThreadRefSandbox({
    initialLocale: 'zh-CN',
    onFetch: async ({ url }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-thread-ref',
            workspacePath: '/repo-thread-ref',
            threads: activeThreads,
            archivedCount: 1,
            archivedTasksCount: 1,
            archivedDigest: 'arch-d1',
            tasks,
            decisions,
            coordinator: { conversationId: 'conv-coord-1', projectId: 'proj-1' },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/tasks')) {
        return {
          json: {
            ok: true,
            tasks: [...tasks, archivedTask],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_doc')) {
        return {
          json: {
            ok: true,
            exists: true,
            docId: 'doc-spec-1',
            path: 'docs/spec.md',
            content: '参考文档内容：请看 thr-429 与 thr-99999（不存在测试）。',
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        return {
          json: {
            ok: true,
            task: tasks[0],
            dossier: {
              exists: true,
              content: dossierMd,
              contentSha256: 'sha-dossier-1',
              todos: [
                {
                  todoIndex: 0,
                  lineIndex: 6,
                  lineHash: 'aaaa1111',
                  checked: false,
                  text: '复核 `thr-429` 输出并对比 thr-101',
                },
              ],
              roadmapSummary: tasks[0].roadmapSummary,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            timeline: [
              {
                threadId: 'pt-uuid-101',
                localId: 'thr-101',
                title: '接替 thr-429 的测试工作',
                lastSummary: '已完成 thr-101 与 thr-429 联调',
                bucket: 'idle',
                archived: false,
              },
            ],
            docs: tasks[0].docs,
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/thread_messages')) {
        const parsed = new URL(`http://localhost${url}`);
        const reqTid = parsed.searchParams.get('threadId') || '';
        if (nextThreadFetchDeferred && reqTid === nextThreadFetchDeferred.target) {
          return await nextThreadFetchDeferred.promise;
        }
        if (reqTid === 'pt-uuid-101') {
          return {
            json: {
              ok: true,
              stamp: 'st-101',
              thread: activeThreads[0],
              items: [
                {
                  id: 'm-101-1',
                  kind: 'assistant',
                  text: '请查阅前序归档 `thr-429` 获取背景',
                },
              ],
              serverInfo,
            },
          };
        }
        if (reqTid === 'thr-429' || reqTid === 'pt-arch-429') {
          return {
            json: {
              ok: true,
              stamp: 'st-429',
              thread: {
                threadId: 'pt-arch-429',
                localId: 'thr-429',
                projectSeq: 429,
                title: 'Archived 429 Analysis',
                archived: true,
                bucket: 'idle',
              },
              items: [
                {
                  id: 'm-429-1',
                  kind: 'assistant',
                  text: '来自归档线程：后续见 thr-101',
                },
              ],
              serverInfo,
            },
          };
        }
        if (reqTid === 'thr-99999') {
          return {
            status: 404,
            json: {
              ok: false,
              error: 'Thread not found in project scope: thr-99999',
              serverInfo,
            },
          };
        }
        return { json: { ok: false, error: 'not found', serverInfo }, status: 404 };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc, fetchCalls } = env;
    await flushMicrotasks(8);

    // 1. Decisions card & Task card render clickable .pt-thread-ref without false positives
    const decPanel = doc.getElementById('decisions-panel');
    const decRefs = [...decPanel.querySelectorAll('.pt-thread-ref[data-thread-ref]')];
    assert.deepEqual(
      decRefs.map((el) => el.getAttribute('data-thread-ref')),
      ['thr-101', 'thr-429'],
    );
    const taskCardsBox = doc.getElementById('threads-cards');
    const summaryEl = taskCardsBox.querySelector('.pt-ctask-summary');
    assert.ok(summaryEl);
    assert.deepEqual(
      [...summaryEl.querySelectorAll('.pt-thread-ref[data-thread-ref]')].map((el) =>
        el.getAttribute('data-thread-ref'),
      ),
      ['thr-101', 'thr-429'],
    );

    // Clicking active ref thr-101 in decision summary opens View B directly and stops propagation to ancestors
    let parentBubbled = 0;
    decPanel.addEventListener('click', () => {
      parentBubbled += 1;
    });
    decRefs[0].click();
    await flushMicrotasks(8);
    assert.equal(parentBubbled, 0, 'Clicking .pt-thread-ref must stopPropagation');
    assert.equal(api.getState().openThreadId, 'pt-uuid-101');
    assert.equal(doc.getElementById('chat-tid').textContent, 'thr-101');

    // Verify detail header summary & archived task summary rendering with localized tooltip
    const detailHdrHtml = api.renderCoordTaskDetailHeaderHtml(tasks[0], 'tsk-022', 'tsk-022');
    assert.ok(detailHdrHtml.includes('pt-ctask-detail-summary'));
    assert.ok(detailHdrHtml.includes('data-thread-ref="thr-101"'));
    assert.ok(detailHdrHtml.includes('data-thread-ref="thr-429"'));
    api.applyLocale('zh-TW');
    const twCardHtml = api.renderCoordTaskCardHtml(tasks[0], activeThreads, new Set());
    assert.ok(twCardHtml.includes(api.I18N['zh-TW'].threadRefOpenTip('thr-101')));
    api.applyLocale('zh-CN');

    // Return to board
    api.closeThreadDrawer({ refresh: false });
    await flushMicrotasks(6);
    assert.equal(api.getState().openThreadId, '');

    // 2. View D: open task dossier, verify overview, todos, timeline, and docs preview all render clickable thr-NNN refs
    await api.openTaskDossierDrawer('tsk-022', { view: 'overview' });
    await flushMicrotasks(10);

    const ovPane = doc.getElementById('dossier-pane-overview');
    const nextTodoRefs = [...ovPane.querySelectorAll('.pt-dossier-roadmap-next .pt-thread-ref')];
    assert.equal(nextTodoRefs[0].getAttribute('data-thread-ref'), 'thr-429');
    assert.ok(nextTodoRefs[0].innerHTML.includes('<code>thr-429</code>'));

    const interactiveTodoRefs = [...ovPane.querySelectorAll('.pt-dossier-todo-text .pt-thread-ref')];
    assert.deepEqual(
      interactiveTodoRefs.map((el) => el.getAttribute('data-thread-ref')),
      ['thr-429', 'thr-101'],
    );

    const ovMdRefs = [...ovPane.querySelectorAll('#dossier-overview-md .pt-thread-ref')];
    assert.deepEqual(
      ovMdRefs.map((el) => el.getAttribute('data-thread-ref')),
      ['thr-101', 'thr-429'],
    );

    // Check timeline pane renders clickable thr-NNN in both title and summary
    api.renderTaskDossierTimelinePane();
    const tlPane = doc.getElementById('dossier-pane-timeline');
    const tlRefs = [...tlPane.querySelectorAll('.pt-thread-ref[data-thread-ref]')];
    assert.deepEqual(
      tlRefs.map((el) => el.getAttribute('data-thread-ref')),
      ['thr-429', 'thr-101', 'thr-429'],
    );

    // Switch View D to Docs tab and open docs/spec.md (with docId 'doc-spec-1')
    await api.openTaskDossierDrawer('tsk-022', {
      view: 'docs',
      docPath: 'docs/spec.md',
      docId: 'doc-spec-1',
    });
    await flushMicrotasks(10);

    const docsPane = doc.getElementById('dossier-pane-docs');
    const docRefs = [...docsPane.querySelectorAll('#dossier-doc-md .pt-thread-ref')];
    assert.deepEqual(
      docRefs.map((el) => el.getAttribute('data-thread-ref')),
      ['thr-429', 'thr-99999'],
    );

    // 3. Non-existent thr-99999 stays in View D docs tab and shows localized toast
    const notFoundBtn = docRefs[1];
    notFoundBtn.click();
    await flushMicrotasks(8);
    assert.equal(api.getState().openThreadId, '');
    assert.equal(api.getState().openDossierTaskKey, 'tsk-022');
    assert.equal(api.getState().dossierActiveView, 'docs');
    assert.equal(notFoundBtn.getAttribute('aria-busy'), null);
    assert.ok(api.getState().dossierToastText.includes('thr-99999'));

    // 4. Lazy prefetch uncached archived thr-429 from View D Docs -> normalizes openThreadId = pt-arch-429 with zero duplicate fetch
    const fetchCountBefore = fetchCalls.filter((c) => c.url.startsWith('/api/thread_messages')).length;
    const archRefBtn = docRefs[0];
    archRefBtn.click();
    await flushMicrotasks(10);
    const msgCallsAfter = fetchCalls.filter((c) => c.url.startsWith('/api/thread_messages'));
    assert.equal(
      msgCallsAfter.length - fetchCountBefore,
      1,
      'Must prefetch /api/thread_messages?threadId=thr-429 once without duplicate fetch',
    );
    assert.ok(msgCallsAfter.at(-1).url.includes('threadId=thr-429'));
    assert.equal(api.getState().openThreadId, 'pt-arch-429');
    assert.equal(doc.getElementById('chat-tid').textContent, 'thr-429');
    assert.equal(archRefBtn.getAttribute('aria-busy'), null);
    assert.equal(api.getState().dossierReturnTaskKey, 'tsk-022');
    assert.equal(api.getState().dossierReturnView, 'docs');
    assert.equal(api.getState().dossierReturnDocPath, 'docs/spec.md');
    assert.equal(api.getState().dossierReturnDocId, 'doc-spec-1');

    // 5. Chained jump inside View B (pt-arch-429 -> thr-101) preserves View D return stack, then Back returns to View D docs!
    const chatStream = doc.getElementById('chat-stream');
    const chainedBtn = chatStream.querySelector('.pt-thread-ref[data-thread-ref="thr-101"]');
    assert.ok(chainedBtn, 'View B stream must render clickable thr-101 ref');
    chainedBtn.click();
    await flushMicrotasks(10);
    assert.equal(api.getState().openThreadId, 'pt-uuid-101');
    assert.equal(api.getState().dossierReturnTaskKey, 'tsk-022');
    assert.equal(api.getState().dossierReturnView, 'docs');
    assert.equal(api.getState().dossierReturnDocPath, 'docs/spec.md');
    assert.equal(api.getState().dossierReturnDocId, 'doc-spec-1');

    // Click Back from View B -> returns cleanly to View D tsk-022 docs tab + docs/spec.md
    doc.getElementById('btn-back').click();
    await flushMicrotasks(10);
    assert.equal(api.getState().openThreadId, '');
    assert.equal(api.getState().openDossierTaskKey, 'tsk-022');
    assert.equal(api.getState().dossierActiveView, 'docs');
    assert.equal(api.getState().dossierDocPath, 'docs/spec.md');
    assert.equal(api.getState().dossierDocId, 'doc-spec-1');

    // Verify archived task card summary renders clickable thr-NNN refs and opens preview
    api.switchBoardTab('archived');
    await flushMicrotasks(10);
    doc.getElementById('coord-tasks-arch-sec-toggle')?.click();
    await flushMicrotasks(10);
    const archTasksBody = doc.getElementById('coord-tasks-arch-sec-body');
    assert.ok(archTasksBody, '#coord-tasks-arch-sec-body must exist');
    const archSummaryRefs = [
      ...archTasksBody.querySelectorAll('.pt-ctask-arch-task-item .pt-ctask-summary .pt-thread-ref'),
    ];
    assert.deepEqual(
      archSummaryRefs.map((el) => el.getAttribute('data-thread-ref')),
      ['thr-429', 'thr-101'],
    );
    archSummaryRefs[1].click();
    await flushMicrotasks(8);
    assert.equal(api.getState().openThreadId, 'pt-uuid-101');
    api.closeThreadDrawer({ refresh: false });
    await flushMicrotasks(6);
    api.switchBoardTab('threads');
    await flushMicrotasks(6);

    // 6. scopeEpoch race guard discards stale in-flight prefetch cleanly
    let resolveDeferred;
    nextThreadFetchDeferred = {
      target: 'thr-430',
      promise: new Promise((resolve) => {
        resolveDeferred = resolve;
      }),
    };
    const fakeBtn = doc.createElement('button');
    fakeBtn.className = 'pt-thread-ref';
    fakeBtn.setAttribute('data-thread-ref', 'thr-430');
    const racePromise = api.openThreadRefPreview('thr-430', fakeBtn);
    assert.equal(fakeBtn.getAttribute('aria-busy'), 'true');

    await env.triggerWorkspaceChange('/other-workspace');
    resolveDeferred({
      json: {
        ok: true,
        stamp: 'st-430',
        thread: { threadId: 'pt-430', localId: 'thr-430', title: 'Stale', archived: true },
        items: [],
        serverInfo,
      },
    });
    const raceResult = await racePromise;
    assert.equal(raceResult, false, 'Stale prefetch across scopeEpoch change must be discarded');
    assert.equal(api.getState().openThreadId, '');
    assert.equal(fakeBtn.getAttribute('aria-busy'), null);
  } finally {
    env.cleanup();
  }
});
