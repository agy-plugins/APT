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

async function flushPromises(rounds = 24) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function bootDossierBgSandbox({
  onFetch,
  workspaceUris = ['/repo-dossier-bg'],
  initialLocale = 'en',
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createReconcilableMiniDom({ initialLocale, initialHtml: htmlSrc });

  let fakeNow = Date.UTC(2026, 11, 2, 16, 0, 0);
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
    `\n  globalThis.__PT_TEST_DOSSIER_BG = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    constants: {\n` +
      `      BOARD_POLL_MS,\n` +
      `      CHAT_POLL_MS,\n` +
      `      DOSSIER_BG_REFRESH_POLL_MS: typeof DOSSIER_BG_REFRESH_POLL_MS !== 'undefined' ? DOSSIER_BG_REFRESH_POLL_MS : undefined,\n` +
      `      DOSSIER_BG_REFRESH_POLL_BLURRED_MS: typeof DOSSIER_BG_REFRESH_POLL_BLURRED_MS !== 'undefined' ? DOSSIER_BG_REFRESH_POLL_BLURRED_MS : undefined,\n` +
      `    },\n` +
      `    supportsCoordinatorTaskDossier: typeof supportsCoordinatorTaskDossier === 'function' ? supportsCoordinatorTaskDossier : null,\n` +
      `    supportsTaskDossierBackgroundRefresh: typeof supportsTaskDossierBackgroundRefresh === 'function' ? supportsTaskDossierBackgroundRefresh : null,\n` +
      `    openTaskDossierDrawer: typeof openTaskDossierDrawer === 'function' ? openTaskDossierDrawer : null,\n` +
      `    closeTaskDossierDrawer: typeof closeTaskDossierDrawer === 'function' ? closeTaskDossierDrawer : null,\n` +
      `    loadTaskDossier: typeof loadTaskDossier === 'function' ? loadTaskDossier : null,\n` +
      `    pollOpenTaskDossierIfRefreshing: typeof pollOpenTaskDossierIfRefreshing === 'function' ? pollOpenTaskDossierIfRefreshing : null,\n` +
      `    openThreadDrawer,\n` +
      `    closeThreadDrawer,\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    renderO2ThreadsSection,\n` +
      `    renderArchivedPane,\n` +
      `    hasActiveRunningThreads,\n` +
      `    shouldRunLiveDurationTimer,\n` +
      `    getArchivableWorktreeThreads,\n` +
      `    applyLocale,\n` +
      `    switchBoardTab,\n` +
      `    getState: () => ({\n` +
      `      scopeEpoch,\n` +
      `      lastBoardKey,\n` +
      `      openThreadId,\n` +
      `      openThreadObj,\n` +
      `      openDossierTaskKey: typeof openDossierTaskKey !== 'undefined' ? openDossierTaskKey : '',\n` +
      `      dossierActiveView: typeof dossierActiveView !== 'undefined' ? dossierActiveView : 'overview',\n` +
      `      dossierData: typeof dossierData !== 'undefined' ? dossierData : null,\n` +
      `      dossierReturnTaskKey: typeof dossierReturnTaskKey !== 'undefined' ? dossierReturnTaskKey : '',\n` +
      `      dossierReturnView: typeof dossierReturnView !== 'undefined' ? dossierReturnView : 'overview',\n` +
      `      dossierReturnInternalThreadId: typeof dossierReturnInternalThreadId !== 'undefined' ? dossierReturnInternalThreadId : '',\n` +
      `      dossierToastText: typeof dossierToastState !== 'undefined' ? dossierToastState.text : '',\n` +
      `      dossierToastTone: typeof dossierToastState !== 'undefined' ? dossierToastState.tone : '',\n` +
      `      activeModalCtx: typeof activeModalCtx !== 'undefined' ? activeModalCtx : null,\n` +
      `      dossierBgLastPollAt: typeof dossierBgLastPollAt !== 'undefined' ? dossierBgLastPollAt : 0,\n` +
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
    fetchCalls.push({ url, method, body, hasSignal: Boolean(init?.signal) });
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
  const api = sandbox.__PT_TEST_DOSSIER_BG;
  await api.startPromise;

  return {
    api,
    doc,
    docEl,
    windowObj,
    fetchCalls,
    nativeDialogs,
    advanceClock: (ms) => {
      fakeNow += ms;
    },
    countIntervalsAtMs: (ms) => {
      let n = 0;
      for (const item of activeIntervals.values()) if (item.ms === ms) n += 1;
      return n;
    },
    countAllIntervals: () => activeIntervals.size,
    getIntervalCallbacksAtMs: (ms) => {
      const fns = [];
      for (const item of activeIntervals.values()) if (item.ms === ms) fns.push(item.fn);
      return fns;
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

test('Static hygiene (#52): CSS infinite=19, zero U+00B7, zero native dialogs, HTML bar order, 3-locale I18N, and slice safety', () => {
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

  // Keep API revision 26 aligned across backend and UI
  assert.match(main, /const SERVER_API_REVISION = 38;/);
  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 38;/);
  assert.doesNotMatch(app, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);

  // Exactly 19 infinite blocks in theme.css + full :root.pt-anim-paused coverage
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const infSelectors = [];
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let bm;
  while ((bm = blockRe.exec(cssNoComments)) !== null) {
    if (/\binfinite\b/.test(bm[2])) infSelectors.push(bm[1].trim());
  }
  assert.equal(infSelectors.length, 19, `Expected exactly 19 infinite blocks, got ${infSelectors.length}`);
  const pausedMatch = cssNoComments.match(/(:root\.pt-anim-paused[\s\S]*?)\{([^}]*animation-play-state:\s*paused\s*!important;[^}]*)\}/);
  assert.ok(pausedMatch, 'theme.css must define :root.pt-anim-paused selector group');
  const pausedSelectors = pausedMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
  for (const rawSel of infSelectors) {
    for (const part of rawSel.split(',').map((s) => s.trim()).filter(Boolean)) {
      assert.ok(pausedSelectors.includes(`:root.pt-anim-paused ${part}`), `Missing paused selector for ${part}`);
    }
  }

  const toastIdx = html.indexOf('id="dossier-toast-bar"');
  const bgBarIdx = html.indexOf('id="dossier-bg-refresh-bar"');
  const tabsIdx = html.indexOf('id="dossier-nav-tabs"');
  assert.ok(toastIdx > 0 && bgBarIdx > toastIdx && tabsIdx > bgBarIdx, '#dossier-bg-refresh-bar must sit between #dossier-toast-bar and #dossier-nav-tabs');
  assert.ok(html.includes('id="btn-dossier-coord-summarize"'));

  for (const cssMarker of [
    '.pt-dossier-bg-bar',
    '.pt-dossier-bg-bar.is-running',
    '.pt-dossier-bg-bar.is-conflict',
    '.pt-dossier-bg-bar.is-failed',
    '.pt-dossier-bg-bar.is-canceled',
    'button.row-act.act-warn',
    ':root[data-theme="light"] .pt-dossier-bg-bar.is-running',
    ':root[data-theme="light"] .pt-dossier-bg-bar.is-conflict',
    ':root[data-theme="light"] .pt-dossier-bg-bar.is-failed',
    '@media (max-width: 360px)',
    '@media (max-width: 320px)',
  ]) {
    assert.ok(css.includes(cssMarker), `Missing CSS marker ${cssMarker}`);
  }

  const tokenIncrements = app.match(/taskMutationToken\s*\+=\s*1/g) || [];
  assert.equal(tokenIncrements.length, 1, 'taskMutationToken += 1 must occur ONLY in resetTasksUiState()');

  // 3-locale I18N check
  const i18nSlice = sliceBetween(app, 'const I18N = {', 'let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const bgKeys = [
    'dossierBgSummarizeBtn',
    'dossierBgSummarizeBusy',
    'dossierBgGenerateBtn',
    'dossierBgEmptyDesc',
    'dossierBgRunningText',
    'dossierBgToolMeta',
    'dossierBgConflictText',
    'dossierBgFailedTitle',
    'dossierBgCanceledText',
    'dossierBgViewProgressBtn',
    'dossierBgViewOutputBtn',
    'dossierBgCancelBtn',
    'dossierBgApplyBtn',
    'dossierBgDismissBtn',
    'dossierBgCloseBtn',
    'dossierBgRetryBtn',
    'dossierBgFallbackCoordBtn',
    'dossierBgStartedToast',
    'dossierBgDeduplicatedToast',
    'dossierBgAppliedToast',
    'dossierBgCanceledToast',
    'dossierBgConflictAgainToast',
    'dossierBgUnsupported',
    'dossierBgApplyModalTitle',
    'dossierBgApplyModalWarn',
    'dossierBgApplyModalConfirm',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18nCtx.I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const k of bgKeys) {
      assert.ok(k in dict, `Missing I18N.${loc}.${k}`);
      const val = typeof dict[k] === 'function' ? String(dict[k]('thr-009', 3)) : String(dict[k]);
      assert.ok(val.length > 0, `Empty I18N.${loc}.${k}`);
      assert.equal(val.includes('\u00B7'), false, `U+00B7 in I18N.${loc}.${k}`);
    }
  }

  // Standalone slice extraction compatibility for modified functions
  const { doc } = createReconcilableMiniDom({
    initialHtml:
      '<body><div id="board-screen"></div><div id="thread-screen" hidden></div><div id="settings-screen" hidden></div><div id="board-body"></div><div id="chat-stream"></div><div id="chat-input"></div></body>',
  });
  const fnSources = [
    extractFunctionSource(app, 'resetTasksUiState'),
    extractFunctionSource(app, 'openThreadDrawer'),
    extractFunctionSource(app, 'closeThreadDrawer'),
    extractFunctionSource(app, 'openSettingsScreen'),
    extractFunctionSource(app, 'hasActiveRunningThreads'),
    extractFunctionSource(app, 'renderO2ThreadsSection'),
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
    Promise,
    requestAnimationFrame: (fn) => fn(),
  };
  vm.runInNewContext(
    `
    ${i18nSlice}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const ICONS = { chevronRight: '>', foldAll: 'f', unfoldAll: 'u' };
    let taskMutationToken = 0;
    const taskBusyKeys = new Set();
    const collapsedTaskIds = new Set();
    const expandedArchivedTaskThreadIds = new Set();
    const cachedTaskDetailByKey = new Map();
    let lastSnap = null;
    let cachedThreads = [];
    let openThreadId = '';
    let openThreadObj = null;
    let settingsScreenOpen = false;
    let settingsDirtyByUser = false;
    let wdDirtyByUser = false;
    let codexDirtyByUser = false;
    const elSettingsErr = null;
    const elWdSettingsErr = null;
    let boardScrollTop = 0;
    let openThreadEpochRetryCount = 0;
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let lastBoardKey = '';
    let sortMode = 'priority';
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const elBoardScreen = document.getElementById('board-screen');
    const elThreadScreen = document.getElementById('thread-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elBoardBody = document.getElementById('board-body');
    const elChatStream = document.getElementById('chat-stream');
    const elChatInput = document.getElementById('chat-input');
    const abortOpenThreadRequest = () => {};
    const closeModelMenu = () => {};
    const clearToast = () => {};
    const renderSkeletonLoader = () => '';
    const refreshOpenThread = async () => {};
    const autoResizeInput = () => {};
    const refreshBoard = async () => {};
    const renderSettingsScreen = () => {};
    const renderUpdateCard = () => {};
    const loadSelectableModels = () => {};
    const loadSettingsData = () => {};
    const loadPluginUpdateStatus = () => {};
    const clearUpdateCardNotice = () => {};
    const renderO2ThreadCard = (th) => '<div class="o2-th">' + esc(th.threadId) + '</div>';
    ${fnSources}
    this.sliceApi = { resetTasksUiState, openSettingsScreen, closeThreadDrawer, hasActiveRunningThreads, renderO2ThreadsSection };
    `,
    sliceCtx,
  );
  sliceCtx.sliceApi.resetTasksUiState();
  sliceCtx.sliceApi.openSettingsScreen();
  sliceCtx.sliceApi.closeThreadDrawer({ refresh: false });
  assert.equal(
    sliceCtx.sliceApi.hasActiveRunningThreads({
      threads: [{ threadId: 'th-bg', purpose: 'task_dossier_refresh', bucket: 'working', runState: 'RUN_STATE_RUNNING' }],
    }),
    false,
  );
  const secHtml = sliceCtx.sliceApi.renderO2ThreadsSection(
    [],
    [{ threadId: 'th-bg', purpose: 'task_dossier_refresh', bucket: 'working' }],
    [{ threadId: 'th-vis', title: 'Visible', bucket: 'idle' }],
    [
      { threadId: 'th-bg', purpose: 'task_dossier_refresh', bucket: 'working' },
      { threadId: 'th-vis', title: 'Visible', bucket: 'idle' },
    ],
  );
  assert.equal(secHtml.includes('th-bg'), false);
  assert.equal(secHtml.includes('th-vis'), true);
});

test('Group 1 (#52): capability gating keeps legacy coordinator summarize when unsupported and unlocks background refresh + deduplication when supported', async () => {
  let enableBgCap = false;
  let deduplicateMode = false;
  const postedActions = [];
  let dossierBgState = null;

  const makeCaps = () => [
    'compact_state_payload',
    'coordinator_tasks',
    'coordinator_task_dossier',
    ...(enableBgCap ? ['task_dossier_background_refresh'] : []),
  ];

  const makeTask = () => ({
    taskKey: 'tsk-001',
    localId: 'tsk-001',
    title: 'Dossier Capability Task',
    status: 'active',
    briefPath: '.agents/tasks/tsk-001.md',
    counts: { active: 0, archived: 0, total: 0 },
  });

  const env = await bootDossierBgSandbox({
    onFetch: ({ url, body }) => {
      const serverInfo = { apiRevision: 24, capabilities: makeCaps() };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-dossier-bg',
            projectId: 'proj-bg',
            workspacePath: '/repo-dossier-bg',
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
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body.action === 'refresh_background') {
          dossierBgState = {
            status: 'running',
            threadId: 'pt-bg-1',
            localId: 'thr-009',
            engine: 'antigravity',
            startedAt: '2026-12-02T16:00:00.000Z',
            finishedAt: '',
            baseSha256: '',
            currentSha256: '',
            appliedAt: '',
            errorCode: '',
            error: '',
            activeTool: 'read_file',
            toolStepCount: 1,
            hasCandidate: false,
            candidateBytes: 0,
            candidatePreview: '',
            dismissedAt: '',
          };
          return {
            json: {
              ok: true,
              action: 'refresh_background',
              deduplicated: deduplicateMode,
              backgroundRefresh: dossierBgState,
              task: makeTask(),
              dossier: { exists: false, briefPath: '.agents/tasks/tsk-001.md', contentSha256: '', content: '' },
              serverInfo,
            },
          };
        }
        return {
          json: {
            ok: true,
            action: body.action,
            task: makeTask(),
            dossier: { exists: false, briefPath: '.agents/tasks/tsk-001.md', contentSha256: '', content: '' },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        return {
          json: {
            ok: true,
            task: makeTask(),
            dossier: { exists: false, briefPath: '.agents/tasks/tsk-001.md', contentSha256: '', content: '' },
            backgroundRefresh: dossierBgState,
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
    assert.equal(api.supportsTaskDossierBackgroundRefresh(), false);

    // Legacy backend: #btn-dossier-coord-summarize uses coordinator label & action; empty card shows init + dossier-refresh-coord only
    await api.openTaskDossierDrawer('tsk-001');
    await flushMicrotasks(4);

    const sumBtn = doc.getElementById('btn-dossier-coord-summarize');
    const overviewPane = doc.getElementById('dossier-pane-overview');
    const bgBar = doc.getElementById('dossier-bg-refresh-bar');
    assert.equal(sumBtn.textContent, api.I18N.en.dossierCoordSummarizeBtn);
    assert.equal(bgBar.hidden, true);
    assert.ok(overviewPane.querySelector('[data-action="dossier-init"]'));
    assert.ok(overviewPane.querySelector('[data-action="dossier-refresh-coord"]'));
    assert.equal(overviewPane.querySelector('[data-action="dossier-refresh-bg"]'), null);

    sumBtn.click();
    await flushMicrotasks(4);
    assert.equal(postedActions.at(-1).action, 'refresh_by_coordinator');

    // Upgrade capability dynamically -> button switches to AI Summarize, empty state offers primary dossier-refresh-bg + fallback dossier-refresh-coord
    enableBgCap = true;
    await api.refreshBoard(true);
    assert.equal(api.supportsTaskDossierBackgroundRefresh(), true);
    assert.equal(sumBtn.textContent, api.I18N.en.dossierBgSummarizeBtn);
    assert.ok(overviewPane.querySelector('[data-action="dossier-refresh-bg"]'));
    assert.ok(overviewPane.querySelector('[data-action="dossier-init"]'));
    assert.ok(overviewPane.querySelector('[data-action="dossier-refresh-coord"]'));

    // Deduplicated check via empty-state button before running disables it
    deduplicateMode = true;
    overviewPane.querySelector('[data-action="dossier-refresh-bg"]').click();
    await flushMicrotasks(4);
    const bgPostCall = fetchCalls.filter((c) => c.url === '/api/task_dossier_action').at(-1);
    assert.equal(bgPostCall.method, 'POST');
    assert.equal(bgPostCall.body.action, 'refresh_background');
    assert.equal(fetchCalls.some((c) => c.url.includes('_get')), false);
    assert.equal(api.getState().dossierToastText, api.I18N.en.dossierBgDeduplicatedToast);
    assert.equal(sumBtn.disabled, true);
    assert.equal(sumBtn.textContent, api.I18N.en.dossierBgSummarizeBusy);
    assert.equal(bgBar.hidden, false);
    assert.equal(bgBar.classList.contains('is-running'), true);
    assert.ok(bgBar.querySelector('.sdot.run'));
  } finally {
    env.cleanup();
  }
});

test('Group 2 (#52): zero new timers, 2.5s/10s conditional polling, focus/visibility catch-up, View B return stack, running->applied auto sync & stop, cancel/dismiss, and scope cleanup', async () => {
  let scopePath = '/repo-bg-poll';
  let dossierExists = false;
  let dossierContent = '';
  let contentSha256 = '';
  let roadmapSummary = null;
  let bgRefresh = null;
  let bgStartCount = 0;
  let dossierGetCount = 0;
  let holdPendingDossierGet = null;
  const postedActions = [];

  const serverInfo = {
    apiRevision: 24,
    capabilities: [
      'compact_state_payload',
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_background_refresh',
    ],
  };

  const makeTask = () => ({
    taskKey: 'tsk-001',
    localId: 'tsk-001',
    title: 'Polling Dossier Task',
    status: 'active',
    briefPath: '.agents/tasks/tsk-001.md',
    ...(roadmapSummary ? { roadmapSummary } : {}),
    counts: { active: 0, archived: 0, total: 0 },
  });

  const env = await bootDossierBgSandbox({
    workspaceUris: ['/repo-bg-poll'],
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: `ws:${scopePath}`,
            projectId: `proj-${scopePath}`,
            workspacePath: scopePath,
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
      if (url.startsWith('/api/thread_messages')) {
        const qs = new URLSearchParams(url.split('?')[1] || '');
        const reqTid = qs.get('threadId');
        return {
          json: {
            ok: true,
            stamp: 'st-bg-1',
            thread: {
              threadId: reqTid,
              localId: 'thr-009',
              title: '[Dossier Refresh] tsk-001',
              purpose: 'task_dossier_refresh',
              engine: 'antigravity',
              bucket: bgRefresh?.status === 'running' ? 'working' : 'archived',
              archived: bgRefresh?.status !== 'running',
            },
            items: [{ id: 'm1', kind: 'assistant', text: 'Analyzing linked threads...', createdAt: '2026-12-02T16:00:05.000Z' }],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body.action === 'refresh_background') {
          bgStartCount += 1;
          bgRefresh =
            bgStartCount === 1
              ? {
                  status: 'running',
                  threadId: '',
                  localId: '',
                  engine: 'antigravity',
                  startedAt: '2026-12-02T16:00:00.000Z',
                  finishedAt: '',
                  activeTool: '',
                  toolStepCount: 0,
                  hasCandidate: false,
                  dismissedAt: '',
                }
              : {
                  status: 'running',
                  threadId: 'pt-bg-9',
                  localId: 'thr-009',
                  engine: 'antigravity',
                  startedAt: '2026-12-02T16:00:00.000Z',
                  finishedAt: '',
                  activeTool: 'read_file',
                  toolStepCount: 2,
                  hasCandidate: false,
                  dismissedAt: '',
                };
        } else if (body.action === 'cancel_background_refresh') {
          bgRefresh = {
            ...bgRefresh,
            status: 'canceled',
            finishedAt: '2026-12-02T16:01:00.000Z',
            activeTool: '',
          };
        } else if (body.action === 'dismiss_background_refresh') {
          bgRefresh = null;
        }
        return {
          json: {
            ok: true,
            action: body.action,
            deduplicated: false,
            backgroundRefresh: bgRefresh,
            task: makeTask(),
            dossier: {
              exists: dossierExists,
              briefPath: '.agents/tasks/tsk-001.md',
              contentSha256,
              content: dossierContent,
              roadmapSummary,
            },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        dossierGetCount += 1;
        if (holdPendingDossierGet) {
          return new Promise((resolve) => {
            holdPendingDossierGet = () =>
              resolve({
                json: {
                  ok: true,
                  task: makeTask(),
                  dossier: {
                    exists: dossierExists,
                    briefPath: '.agents/tasks/tsk-001.md',
                    contentSha256,
                    content: dossierContent,
                    roadmapSummary,
                  },
                  backgroundRefresh: bgRefresh,
                  timeline: [],
                  docs: [],
                  serverInfo,
                },
              });
          });
        }
        return {
          json: {
            ok: true,
            task: makeTask(),
            dossier: {
              exists: dossierExists,
              briefPath: '.agents/tasks/tsk-001.md',
              contentSha256,
              content: dossierContent,
              roadmapSummary,
            },
            backgroundRefresh: bgRefresh,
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
    const { api, doc, windowObj } = env;
    // Verify ZERO new setInterval timers were added
    assert.equal(env.countIntervalsAtMs(2500), 0);
    assert.equal(env.countIntervalsAtMs(10_000), 0);
    assert.equal(env.countAllIntervals(), 2, 'Only existing board (2200ms) and chat (1200ms) intervals should exist');
    const boardPollFn = env.getIntervalCallbacksAtMs(api.constants.BOARD_POLL_MS)[0];
    assert.equal(typeof boardPollFn, 'function');

    await api.openTaskDossierDrawer('tsk-001');
    await flushMicrotasks(4);

    // Click #btn-dossier-coord-summarize -> starts refresh_background in Phase 1 window (threadId === '')
    const sumBtn = doc.getElementById('btn-dossier-coord-summarize');
    sumBtn.click();
    await flushMicrotasks(4);

    const bgBar = doc.getElementById('dossier-bg-refresh-bar');
    assert.equal(bgBar.hidden, false);
    assert.equal(bgBar.classList.contains('is-running'), true);
    assert.equal(sumBtn.disabled, true);
    const phase1CancelBtn = bgBar.querySelector('[data-action="dossier-bg-cancel"]');
    assert.ok(phase1CancelBtn);
    assert.equal(phase1CancelBtn.disabled, true, 'Phase 1 running bar with empty threadId must disable cancel button');
    assert.equal(
      bgBar.querySelector('[data-action="dossier-bg-preview"]'),
      null,
      'Phase 1 running bar with empty threadId must hide View Progress button',
    );
    phase1CancelBtn.click();
    await flushPromises();
    assert.equal(
      postedActions.filter((a) => a.action === 'cancel_background_refresh').length,
      0,
      'Disabled Phase 1 cancel button must not dispatch cancel_background_refresh',
    );

    // Focused polling cadence: 2200ms (< 2500ms) skips; advancing another 400ms (2600ms >= 2500ms) polls once and binds threadId
    const countBeforeFocused = dossierGetCount;
    env.advanceClock(2200);
    boardPollFn();
    await flushPromises();
    assert.equal(dossierGetCount, countBeforeFocused, 'Focused tick at 2200ms must skip (< 2500ms)');

    bgRefresh = {
      ...bgRefresh,
      threadId: 'pt-bg-9',
      localId: 'thr-009',
      activeTool: 'grep_search',
      toolStepCount: 4,
    };
    env.advanceClock(400);
    boardPollFn();
    await flushMicrotasks(4);
    assert.equal(dossierGetCount, countBeforeFocused + 1, 'Focused tick at 2600ms must poll once');
    assert.ok(bgBar.textContent.includes('thr-009'));
    assert.ok(bgBar.textContent.includes('grep_search'));
    const boundCancelBtn = bgBar.querySelector('[data-action="dossier-bg-cancel"]');
    assert.equal(boundCancelBtn.disabled, false, 'Cancel button must re-enable once poll receives non-empty threadId');
    assert.ok(bgBar.querySelector('[data-action="dossier-bg-preview"]'));

    // Blurred polling cadence: 2500ms & 8000ms skip; 10_000ms polls once
    windowObj.dispatchEvent({ type: 'blur' });
    const countBeforeBlur = dossierGetCount;
    env.advanceClock(5000);
    boardPollFn();
    await flushPromises();
    assert.equal(dossierGetCount, countBeforeBlur, 'Blurred tick at 5000ms must skip (< 10_000ms)');

    env.advanceClock(5000);
    boardPollFn();
    await flushMicrotasks(4);
    assert.equal(dossierGetCount, countBeforeBlur + 1, 'Blurred tick at 10_000ms must poll once');

    // Window focus catch-up while still running -> immediate single poll
    const countBeforeFocus = dossierGetCount;
    windowObj.dispatchEvent({ type: 'focus' });
    await flushMicrotasks(4);
    assert.equal(dossierGetCount, countBeforeFocus + 1, 'Focus while running must catch-up poll immediately');

    // Document hidden -> visible catch-up while running
    doc.hidden = true;
    doc.dispatchEvent({ type: 'visibilitychange' });
    env.advanceClock(3000);
    boardPollFn();
    await flushPromises();
    const countBeforeVisible = dossierGetCount;
    doc.hidden = false;
    doc.dispatchEvent({ type: 'visibilitychange' });
    await flushMicrotasks(4);
    assert.equal(dossierGetCount, countBeforeVisible + 1, 'visibilitychange visible while running must catch-up poll');

    // View Progress from Timeline tab -> opens read-only View B without auto-closing on board refresh, then Back returns seamlessly to View D Timeline
    doc.getElementById('tab-dossier-timeline').click();
    assert.equal(api.getState().dossierActiveView, 'timeline');
    const chatInputEl = doc.getElementById('chat-input');
    const sendBtnEl = doc.getElementById('btn-send');
    const composerWrapEl = doc.querySelector('.composer-wrap');
    const syncCoordBtnEl = doc.getElementById('btn-sync-coord');
    const archiveCurBtnEl = doc.getElementById('btn-archive-cur');
    chatInputEl.value = 'should stay disabled in internal preview';
    bgBar.querySelector('[data-action="dossier-bg-preview"]').click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, true);
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.equal(api.getState().openThreadId, 'pt-bg-9');
    assert.equal(api.getState().dossierReturnTaskKey, 'tsk-001');
    assert.equal(api.getState().dossierReturnView, 'timeline');
    assert.equal(api.getState().dossierReturnInternalThreadId, 'pt-bg-9');
    assert.equal(composerWrapEl.hidden, true, 'View B preview of internal refresh thread must hide .composer-wrap');
    assert.equal(syncCoordBtnEl.hidden, true, 'View B preview of internal refresh thread must hide #btn-sync-coord');
    assert.equal(archiveCurBtnEl.hidden, true, 'View B preview of internal refresh thread must hide #btn-archive-cur');
    assert.equal(chatInputEl.disabled, true);
    assert.equal(sendBtnEl.disabled, true);

    // Board refresh while viewing internal thread omitted from /api/state MUST keep View B open & strictly read-only!
    await api.refreshBoard(true);
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.equal(api.getState().openThreadId, 'pt-bg-9');
    assert.equal(composerWrapEl.hidden, true);
    assert.equal(syncCoordBtnEl.hidden, true);
    assert.equal(archiveCurBtnEl.hidden, true);
    assert.equal(chatInputEl.disabled, true);
    assert.equal(sendBtnEl.disabled, true);

    doc.getElementById('btn-back').click();
    await flushMicrotasks(6);
    chatInputEl.value = '';
    assert.equal(doc.getElementById('thread-screen').hidden, true);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, false);
    assert.equal(api.getState().openDossierTaskKey, 'tsk-001');
    assert.equal(api.getState().dossierActiveView, 'timeline');
    assert.equal(api.getState().dossierReturnTaskKey, '');
    assert.equal(api.getState().dossierReturnInternalThreadId, '');
    assert.equal(composerWrapEl.hidden, false, 'Closing internal View B preview must restore .composer-wrap');
    assert.equal(syncCoordBtnEl.hidden, false, 'Closing internal View B preview must restore #btn-sync-coord');
    assert.equal(archiveCurBtnEl.hidden, false, 'Closing internal View B preview must restore #btn-archive-cur');
    assert.equal(chatInputEl.disabled, false);
    doc.getElementById('tab-dossier-overview').click();

    // Transition running -> applied: renders updated overview & roadmap, pops toast, refreshes board badge, and STOPS polling
    dossierExists = true;
    dossierContent = '# Generated Dossier\n\n- [x] Step 1\n- [ ] Step 2';
    contentSha256 = 'sha-applied-1';
    roadmapSummary = { total: 2, done: 1, nextTodo: 'Step 2' };
    bgRefresh = {
      status: 'applied',
      threadId: 'pt-bg-9',
      localId: 'thr-009',
      appliedAt: '2026-12-02T16:02:00.000Z',
      dismissedAt: '',
    };
    env.advanceClock(2600);
    boardPollFn();
    await flushMicrotasks(6);

    assert.equal(bgBar.hidden, true, 'Applied status must not occupy status bar');
    assert.equal(sumBtn.disabled, false);
    assert.equal(sumBtn.textContent, api.I18N.en.dossierBgSummarizeBtn);
    assert.equal(api.getState().dossierToastText, api.I18N.en.dossierBgAppliedToast);
    assert.ok(doc.getElementById('dossier-pane-overview').innerHTML.includes('Generated Dossier'));
    assert.ok(
      doc.getElementById('threads-cards').querySelector('.pt-ctask-cnt.is-roadmap')?.textContent?.includes('1/2'),
      'Board task card roadmap badge must refresh automatically after running -> applied',
    );

    const countAfterApplied = dossierGetCount;
    env.advanceClock(15_000);
    boardPollFn();
    await flushPromises();
    assert.equal(dossierGetCount, countAfterApplied, 'Polling must stop immediately once terminal applied status is reached');

    // Start again and test Cancel -> canceled state -> Dismiss
    sumBtn.click();
    await flushMicrotasks(4);
    assert.equal(bgBar.classList.contains('is-running'), true);
    bgBar.querySelector('[data-action="dossier-bg-cancel"]').click();
    await flushMicrotasks(4);
    assert.equal(postedActions.at(-1).action, 'cancel_background_refresh');
    assert.equal(postedActions.at(-1).threadId, 'pt-bg-9');
    assert.equal(bgBar.classList.contains('is-canceled'), true);

    // Next ticks do not poll when canceled
    const countAfterCancel = dossierGetCount;
    env.advanceClock(5000);
    boardPollFn();
    await flushPromises();
    assert.equal(dossierGetCount, countAfterCancel);

    bgBar.querySelector('[data-action="dossier-bg-dismiss"]').click();
    await flushMicrotasks(4);
    assert.equal(postedActions.at(-1).action, 'dismiss_background_refresh');
    assert.equal(bgBar.hidden, true);

    // Workspace switch aborts/drops stale in-flight poll and clears polling state
    sumBtn.click();
    await flushMicrotasks(4);
    holdPendingDossierGet = true;
    env.advanceClock(3000);
    boardPollFn();
    await flushMicrotasks(2);
    scopePath = '/repo-bg-other';
    await env.triggerWorkspaceChange('/repo-bg-other');
    assert.equal(doc.getElementById('task-dossier-screen').hidden, true);
    assert.equal(api.getState().openDossierTaskKey, '');
    assert.equal(api.getState().dossierBgLastPollAt, 0);
    if (typeof holdPendingDossierGet === 'function') holdPendingDossierGet();
    await flushMicrotasks(4);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, true);
  } finally {
    env.cleanup();
  }
});

test('Group 3 (#52): conflict #pt-modal confirm + 409 no-dossier/already_applied handling + dismiss, failed retry & coordinator fallback, View B normal restore, and defensive board filtering', async () => {
  let contentSha256 = 'sha-disk-v1';
  let dossierContent = '# Manual Edit v1';
  let applyConflictMode = true;
  let applyAlreadyAppliedMode = false;
  let dossierGetCount = 0;
  let bgRefresh = {
    status: 'conflict',
    threadId: 'pt-bg-c1',
    localId: 'thr-011',
    engine: 'codex',
    baseSha256: 'sha-base-0',
    currentSha256: 'sha-disk-v1',
    hasCandidate: true,
    candidateBytes: 64,
    candidatePreview: '# Candidate Dossier Preview Line',
    dismissedAt: '',
  };
  const postedActions = [];

  const serverInfo = {
    apiRevision: 24,
    capabilities: [
      'compact_state_payload',
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_background_refresh',
    ],
  };

  const visibleThread = {
    threadId: 'th-vis-1',
    localId: 'thr-001',
    title: 'Normal Worker',
    bucket: 'working',
    status: 'RUNNING',
    runState: 'RUN_STATE_RUNNING',
    taskId: 'tsk-001',
    archived: false,
    updatedAt: '2026-12-02T15:00:00.000Z',
  };
  const internalRunningThread = {
    threadId: 'pt-bg-c1',
    localId: 'thr-011',
    title: '[Internal] Dossier Refresh',
    purpose: 'task_dossier_refresh',
    bucket: 'working',
    status: 'RUNNING',
    runState: 'RUN_STATE_RUNNING',
    worktreePath: '/tmp/fake-wt',
    git: { merged: true, dirtyCount: 0 },
    archived: false,
    updatedAt: '2026-12-02T15:59:00.000Z',
  };
  const internalArchivedThread = {
    threadId: 'pt-bg-arch',
    localId: 'thr-012',
    title: '[Internal] Old Refresh',
    purpose: 'task_dossier_refresh',
    bucket: 'archived',
    archived: true,
    updatedAt: '2026-12-02T14:00:00.000Z',
  };

  const env = await bootDossierBgSandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-dossier-bg',
            projectId: 'proj-bg',
            workspacePath: '/repo-dossier-bg',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Conflict & Filter Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                counts: { active: 1, archived: 0, total: 1 },
              },
            ],
            threads: [visibleThread, internalRunningThread],
            archivedCount: 0,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/thread_messages')) {
        const qs = new URLSearchParams(url.split('?')[1] || '');
        const reqTid = qs.get('threadId');
        const threadObj = reqTid === 'th-vis-1' ? visibleThread : internalRunningThread;
        return {
          json: {
            ok: true,
            stamp: `st-${reqTid}`,
            thread: threadObj,
            items: [
              {
                id: `m-${reqTid}`,
                kind: 'assistant',
                text: `Messages for ${reqTid}`,
                createdAt: '2026-12-02T16:00:05.000Z',
              },
            ],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body.action === 'apply_background_refresh') {
          if (applyConflictMode) {
            applyConflictMode = false;
            contentSha256 = 'sha-disk-v2';
            dossierContent = '# Manual Edit v2';
            bgRefresh = {
              ...bgRefresh,
              status: 'conflict',
              currentSha256: 'sha-disk-v2',
            };
            return {
              status: 409,
              json: {
                ok: false,
                errorCode: 'dossier_conflict',
                error: 'Dossier modified again since confirmation',
                backgroundRefresh: bgRefresh,
                serverInfo,
              },
            };
          }
          if (applyAlreadyAppliedMode) {
            applyAlreadyAppliedMode = false;
            return {
              status: 409,
              json: {
                ok: false,
                errorCode: 'already_applied',
                error: 'Candidate was already applied by another tab',
                serverInfo,
              },
            };
          }
          dossierContent = '# Candidate Applied';
          contentSha256 = 'sha-applied-final';
          bgRefresh = {
            ...bgRefresh,
            status: 'applied',
            appliedAt: '2026-12-02T16:05:00.000Z',
          };
        } else if (body.action === 'dismiss_background_refresh') {
          bgRefresh = null;
        } else if (body.action === 'refresh_background') {
          bgRefresh = {
            status: 'running',
            threadId: 'pt-bg-retry-1',
            localId: 'thr-013',
            activeTool: '',
            toolStepCount: 0,
            hasCandidate: false,
            dismissedAt: '',
          };
        }
        return {
          json: {
            ok: true,
            action: body.action,
            backgroundRefresh: bgRefresh,
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Conflict & Filter Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              contentSha256,
              content: dossierContent,
            },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        dossierGetCount += 1;
        return {
          json: {
            ok: true,
            task: {
              taskKey: 'tsk-001',
              localId: 'tsk-001',
              title: 'Conflict & Filter Task',
              status: 'active',
              briefPath: '.agents/tasks/tsk-001.md',
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-001.md',
              contentSha256,
              content: dossierContent,
            },
            backgroundRefresh: bgRefresh,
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

    // 1. Defensive board filtering of internal purpose === 'task_dossier_refresh'
    assert.equal(doc.getElementById('cnt-threads').textContent, '1');
    assert.equal(doc.getElementById('threads-cards').innerHTML.includes('pt-bg-c1'), false);
    assert.equal(doc.getElementById('threads-cards').innerHTML.includes('thr-011'), false);
    assert.equal(doc.getElementById('threads-cards').innerHTML.includes('th-vis-1'), true);
    assert.equal(
      api.hasActiveRunningThreads({ threads: [internalRunningThread] }),
      false,
    );
    assert.equal(
      api.shouldRunLiveDurationTimer({ threads: [internalRunningThread] }),
      false,
    );
    const secWithTaskHtml = api.renderO2ThreadsSection(
      [],
      [internalRunningThread],
      [],
      [internalRunningThread],
    );
    assert.equal(secWithTaskHtml.includes('pt-bg-c1'), false);
    assert.equal(secWithTaskHtml.includes('<em class="tabular">0</em>'), true);
    assert.equal(
      api.renderO2ThreadsSection([], [internalRunningThread], [], [internalRunningThread], null, {
        snap: { tasks: [] },
      }),
      '',
    );
    assert.equal(
      api.getArchivableWorktreeThreads([{ ...internalRunningThread, bucket: 'idle', runState: 'RUN_STATE_IDLE' }]).length,
      0,
    );
    api.renderArchivedPane([internalArchivedThread], 1);
    assert.equal(doc.getElementById('archived-list').innerHTML.includes('pt-bg-arch'), false);

    // 2. Open View D in conflict state
    await api.openTaskDossierDrawer('tsk-001');
    await flushMicrotasks(4);

    const bgBar = doc.getElementById('dossier-bg-refresh-bar');
    assert.equal(bgBar.hidden, false);
    assert.equal(bgBar.classList.contains('is-conflict'), true);
    assert.ok(bgBar.textContent.includes('thr-011'));
    assert.ok(bgBar.textContent.includes('Candidate Dossier Preview Line'));
    assert.ok(bgBar.querySelector('[data-action="dossier-bg-preview"]'));

    // Preview internal conflict thread -> verify all 3 controls hidden, return to View D, then verify normal active thread restores them
    const composerWrapEl = doc.querySelector('.composer-wrap');
    const syncCoordBtnEl = doc.getElementById('btn-sync-coord');
    const archiveCurBtnEl = doc.getElementById('btn-archive-cur');
    const chatInputEl = doc.getElementById('chat-input');
    bgBar.querySelector('[data-action="dossier-bg-preview"]').click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.equal(composerWrapEl.hidden, true);
    assert.equal(syncCoordBtnEl.hidden, true);
    assert.equal(archiveCurBtnEl.hidden, true);
    assert.equal(chatInputEl.disabled, true);
    doc.getElementById('btn-back').click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, false);

    // Click Apply Overwrite -> opens #pt-modal (NO native confirm!); Escape cancels without POST
    bgBar.querySelector('[data-action="dossier-bg-apply"]').click();
    assert.equal(env.nativeDialogs.length, 0);
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    assert.equal(api.getState().activeModalCtx?.mode, 'dossier_bg_apply');
    api.applyLocale('zh-CN');
    assert.equal(doc.getElementById('pt-modal-title').textContent, api.I18N['zh-CN'].dossierBgApplyModalTitle);
    assert.equal(doc.getElementById('pt-modal-confirm').textContent, api.I18N['zh-CN'].dossierBgApplyModalConfirm);
    api.applyLocale('zh-TW');
    assert.equal(doc.getElementById('pt-modal-title').textContent, api.I18N['zh-TW'].dossierBgApplyModalTitle);
    api.applyLocale('en');
    const postsBeforeEsc = postedActions.length;
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
    assert.equal(postedActions.length, postsBeforeEsc);

    // Re-open Apply Overwrite modal -> first confirm triggers HTTP 409 dossier_conflict WITHOUT dossier payload -> fallback loadTaskDossier syncs Manual Edit v2 + sha-disk-v2 & flashes conflict-again toast
    const getsBeforeConflictFallback = dossierGetCount;
    bgBar.querySelector('[data-action="dossier-bg-apply"]').click();
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    doc.getElementById('pt-modal-confirm').click();
    await flushMicrotasks(8);
    assert.equal(postedActions.at(-1).action, 'apply_background_refresh');
    assert.equal(postedActions.at(-1).expectedCurrentSha256, 'sha-disk-v1');
    assert.equal(postedActions.at(-1).forceOverwrite, true);
    assert.equal(
      dossierGetCount,
      getsBeforeConflictFallback + 1,
      '409 dossier_conflict without dossier payload must trigger loadTaskDossier fallback',
    );
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
    assert.equal(api.getState().dossierData?.dossier?.contentSha256, 'sha-disk-v2');
    assert.ok(doc.getElementById('dossier-pane-overview').innerHTML.includes('Manual Edit v2'));
    assert.equal(api.getState().dossierToastText, api.I18N.en.dossierBgConflictAgainToast);
    assert.equal(bgBar.classList.contains('is-conflict'), true);

    // Second confirm uses synced sha-disk-v2 and succeeds (no 409 loop)
    bgBar.querySelector('[data-action="dossier-bg-apply"]').click();
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    doc.getElementById('pt-modal-confirm').click();
    await flushMicrotasks(6);
    assert.equal(postedActions.at(-1).action, 'apply_background_refresh');
    assert.equal(postedActions.at(-1).expectedCurrentSha256, 'sha-disk-v2');
    assert.equal(bgBar.hidden, true);
    assert.ok(doc.getElementById('dossier-pane-overview').innerHTML.includes('Candidate Applied'));
    assert.equal(api.getState().dossierToastText, api.I18N.en.dossierBgAppliedToast);

    // Non-conflict 409 (errorCode === 'already_applied') must display real error instead of misreporting disk conflict
    applyAlreadyAppliedMode = true;
    bgRefresh = {
      status: 'conflict',
      threadId: 'pt-bg-c-already',
      localId: 'thr-016',
      currentSha256: 'sha-disk-v3',
      hasCandidate: true,
      dismissedAt: '',
    };
    await api.loadTaskDossier('tsk-001');
    bgBar.querySelector('[data-action="dossier-bg-apply"]').click();
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false);
    doc.getElementById('pt-modal-confirm').click();
    await flushMicrotasks(6);
    assert.equal(
      doc.getElementById('pt-modal-backdrop').hidden,
      false,
      'Non-conflict 409 must keep modal open with real error message',
    );
    assert.equal(doc.getElementById('pt-modal-err').hidden, false);
    assert.equal(
      doc.getElementById('pt-modal-err').textContent,
      'Candidate was already applied by another tab',
    );
    assert.equal(api.getState().dossierToastTone, 'err');
    assert.equal(
      api.getState().dossierToastText,
      'Candidate was already applied by another tab',
    );
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);

    // 3. Conflict Dismiss
    bgRefresh = {
      status: 'conflict',
      threadId: 'pt-bg-c2',
      localId: 'thr-012',
      hasCandidate: true,
      dismissedAt: '',
    };
    await api.loadTaskDossier('tsk-001');
    assert.equal(bgBar.classList.contains('is-conflict'), true);
    bgBar.querySelector('[data-action="dossier-bg-dismiss"]').click();
    await flushMicrotasks(4);
    assert.equal(postedActions.at(-1).action, 'dismiss_background_refresh');
    assert.equal(postedActions.at(-1).threadId, 'pt-bg-c2');
    assert.equal(bgBar.hidden, true);

    // 4. Failed state: shows error, View Output, Retry (refresh_background), Use Coordinator Instead (refresh_by_coordinator), Close
    bgRefresh = {
      status: 'failed',
      threadId: 'pt-bg-f1',
      localId: 'thr-014',
      error: 'Missing APT_DOSSIER_BEGIN marker',
      dismissedAt: '',
    };
    await api.loadTaskDossier('tsk-001');
    assert.equal(bgBar.hidden, false);
    assert.equal(bgBar.classList.contains('is-failed'), true);
    assert.ok(bgBar.textContent.includes('Missing APT_DOSSIER_BEGIN marker'));
    assert.ok(bgBar.querySelector('[data-action="dossier-bg-preview"]'));

    bgBar.querySelector('[data-action="dossier-bg-fallback-coord"]').click();
    await flushMicrotasks(4);
    assert.equal(postedActions.at(-1).action, 'refresh_by_coordinator');

    bgRefresh = {
      status: 'failed',
      threadId: 'pt-bg-f2',
      localId: 'thr-015',
      error: 'Execution error',
      dismissedAt: '',
    };
    await api.loadTaskDossier('tsk-001');
    bgBar.querySelector('[data-action="dossier-bg-dismiss"]').click();
    await flushMicrotasks(4);
    assert.equal(postedActions.at(-1).action, 'dismiss_background_refresh');
    assert.equal(bgBar.hidden, true);

    bgRefresh = {
      status: 'failed',
      threadId: 'pt-bg-f2',
      localId: 'thr-015',
      error: 'Execution error',
      dismissedAt: '',
    };
    await api.loadTaskDossier('tsk-001');
    bgBar.querySelector('[data-action="dossier-bg-retry"]').click();
    await flushMicrotasks(4);
    assert.equal(postedActions.at(-1).action, 'refresh_background');
    assert.equal(bgBar.classList.contains('is-running'), true);

    // 5. dismissedAt non-empty stays hidden even if status is failed/conflict
    bgRefresh = {
      status: 'failed',
      threadId: 'pt-bg-f2',
      error: 'Old err',
      dismissedAt: '2026-12-02T16:10:00.000Z',
    };
    await api.loadTaskDossier('tsk-001');
    assert.equal(bgBar.hidden, true);

    // 6. Switching from View D / internal read-only state to normal active thread restores .composer-wrap, #btn-sync-coord, #btn-archive-cur
    await api.openThreadDrawer('th-vis-1');
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.equal(composerWrapEl.hidden, false, 'Normal active thread must restore .composer-wrap');
    assert.equal(syncCoordBtnEl.hidden, false, 'Normal active thread must restore #btn-sync-coord');
    assert.equal(archiveCurBtnEl.hidden, false, 'Normal active thread must restore #btn-archive-cur');
    assert.equal(chatInputEl.disabled, false);

    assert.equal(env.nativeDialogs.length, 0);
  } finally {
    env.cleanup();
  }
});
