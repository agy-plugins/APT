import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = join(__dirname, '..');
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const INDEX_HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
const THEME_CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function extractBalancedFn(src, fnName) {
  const sig = `function ${fnName}(`;
  const start = src.indexOf(sig);
  assert.ok(start >= 0, `Missing function ${fnName}`);
  const bodyOpen = src.indexOf('{', start);
  assert.ok(bodyOpen >= 0, `Missing body for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTmpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];

  for (let i = bodyOpen; i < src.length; i += 1) {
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
    if (inSingle) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTmpl) {
      if (ch === '\\') escaped = true;
      else if (ch === '$' && next === '{') {
        tmplExprDepths.push(depth);
        depth += 1;
        inTmpl = false;
        i += 1;
      } else if (ch === '`') {
        inTmpl = false;
      }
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

function createLocateMiniDom({ initialLocale = 'en', initialHtml = '', scrollCalls = [] } = {}) {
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
            target.find((el) => el && (el.id === name || el.getAttribute?.('name') === name)) || null;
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

  function makeNodeListView(arr) {
    return new Proxy(arr, {
      get(target, prop) {
        if (prop === 'length') return target.length;
        if (prop === 'item') return (i) => target[Number(i)] || null;
        if (prop === 'forEach') {
          return (cb, thisArg) => {
            for (let i = 0; i < target.length; i += 1) cb.call(thisArg, target[i], i, arr);
          };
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
    const entries = [...attrsMap.entries()].map(([name, value]) => ({ name, value }));
    const view = {
      length: entries.length,
      item: (i) => entries[Number(i)] || null,
      getNamedItem: (name) => entries.find((a) => a.name === String(name)) || null,
      [Symbol.iterator]: function* () {
        for (let i = 0; i < entries.length; i += 1) yield entries[i];
      },
    };
    for (let i = 0; i < entries.length; i += 1) view[i] = entries[i];
    return view;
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
    const parts = trimmed.split(/\s+/);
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
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            return this._attrs.has(attrKey) ? this._attrs.get(attrKey) : undefined;
          },
          set: (_t, prop, val) => {
            if (typeof prop !== 'string') return false;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this._attrs.set(attrKey, String(val ?? ''));
            return true;
          },
          deleteProperty: (_t, prop) => {
            if (typeof prop !== 'string') return false;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this._attrs.delete(attrKey);
            return true;
          },
        },
      );
      this.style = {};
      this._children = [];
      this._childrenView = makeHtmlCollectionView(this._children);
      this._childNodesView = makeNodeListView(this._children);
      this._textContent = '';
      this._lastRawHtml = '';
      this._listeners = [];
      this._hidden = false;
      this._disabled = false;
      this._open = false;
      this._value = '';
      this._title = '';
      this._selectedIndex = 0;
      this.parentNode = null;
      this.scrollTop = 0;
      this.scrollHeight = 800;
      this.clientHeight = 520;
    }

    get children() {
      return this._childrenView;
    }
    get childNodes() {
      return this._childNodesView;
    }
    get childElementCount() {
      return this._children.length;
    }
    get attributes() {
      return makeNamedNodeMapView(this._attrs);
    }
    get id() {
      return this._id;
    }
    set id(v) {
      const next = String(v || '');
      if (this._id && elementsById.get(this._id) === this) elementsById.delete(this._id);
      this._id = next;
      if (next) {
        this._attrs.set('id', next);
        elementsById.set(next, this);
      } else {
        this._attrs.delete('id');
      }
    }
    get hidden() {
      return this._hidden;
    }
    set hidden(v) {
      this._hidden = Boolean(v);
      if (this._hidden) this._attrs.set('hidden', '');
      else this._attrs.delete('hidden');
    }
    get disabled() {
      return this._disabled;
    }
    set disabled(v) {
      this._disabled = Boolean(v);
      if (this._disabled) this._attrs.set('disabled', '');
      else this._attrs.delete('disabled');
    }
    get open() {
      return this._open;
    }
    set open(v) {
      this._open = Boolean(v);
      if (this._open) this._attrs.set('open', '');
      else this._attrs.delete('open');
    }
    get title() {
      return this._title;
    }
    set title(v) {
      const next = String(v ?? '');
      this._title = next;
      this._attrs.set('title', next);
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get firstElementChild() {
      return this._children[0] || null;
    }
    get nextElementSibling() {
      if (!this.parentNode || !Array.isArray(this.parentNode._children)) return null;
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
      for (const ch of this._children) ch._unregisterSubtree();
      this._children.length = 0;
      this._textContent = String(v ?? '');
      this._lastRawHtml = '';
    }
    get innerHTML() {
      if (this._children.length === 0) return this._lastRawHtml || this._textContent;
      return this._children.map((c) => c.outerHTML).join('');
    }
    set innerHTML(html) {
      const raw = String(html ?? '');
      this._lastRawHtml = raw;
      this._textContent = '';
      for (const ch of this._children) ch._unregisterSubtree();
      this._children.length = 0;
      const nodes = parseFragment(raw, this._ownerDoc, this.namespaceURI);
      for (const n of nodes) this.appendChild(n);
    }
    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrParts = [];
      for (const [k, v] of this._attrs.entries()) {
        if (k === 'hidden' || k === 'disabled' || k === 'open') attrParts.push(k);
        else attrParts.push(`${k}="${v}"`);
      }
      const openTag = attrParts.length ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
      const inner = this._children.length > 0 ? this._children.map((c) => c.outerHTML).join('') : this._textContent;
      return `${openTag}${inner}</${tag}>`;
    }
    _registerSubtree() {
      if (this._id && !elementsById.has(this._id)) elementsById.set(this._id, this);
      for (const ch of this._children) ch._registerSubtree();
    }
    _unregisterSubtree() {
      if (this._id && elementsById.get(this._id) === this) elementsById.delete(this._id);
      for (const ch of this._children) ch._unregisterSubtree();
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v ?? '');
      this._attrs.set(key, val);
      if (key === 'id') this.id = val;
      else if (key === 'class') {
        this._className = val;
        this.classList._syncFromString(val);
      } else if (key === 'hidden') this._hidden = true;
      else if (key === 'disabled') this._disabled = true;
      else if (key === 'open') this._open = true;
      else if (key === 'value') this._value = val;
      else if (key === 'title') this._title = val;
    }
    getAttribute(k) {
      return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
    }
    hasAttribute(k) {
      return this._attrs.has(String(k));
    }
    removeAttribute(k) {
      const key = String(k);
      this._attrs.delete(key);
      if (key === 'id') {
        if (this._id && elementsById.get(this._id) === this) elementsById.delete(this._id);
        this._id = '';
      } else if (key === 'class') {
        this._className = '';
        this.classList._syncFromString('');
      } else if (key === 'hidden') this._hidden = false;
      else if (key === 'disabled') this._disabled = false;
      else if (key === 'open') this._open = false;
      else if (key === 'title') this._title = '';
    }
    _removeChild(node) {
      const idx = this._children.indexOf(node);
      if (idx >= 0) {
        this._children.splice(idx, 1);
        node.parentNode = null;
        node._unregisterSubtree();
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
      node._registerSubtree();
      return node;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this._children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.nodeType === 11) {
        const list = [...newNode._children];
        newNode._children.length = 0;
        let cursor = idx;
        for (const ch of list) {
          if (ch.parentNode && typeof ch.parentNode._removeChild === 'function') {
            ch.parentNode._removeChild(ch);
          }
          ch.parentNode = this;
          this._children.splice(cursor, 0, ch);
          ch._registerSubtree();
          cursor += 1;
        }
        return newNode;
      }
      if (newNode.parentNode && typeof newNode.parentNode._removeChild === 'function') {
        newNode.parentNode._removeChild(newNode);
      }
      const nextIdx = this._children.indexOf(refNode);
      newNode.parentNode = this;
      this._children.splice(nextIdx >= 0 ? nextIdx : this._children.length, 0, newNode);
      newNode._registerSubtree();
      return newNode;
    }
    replaceChild(newNode, oldNode) {
      const idx = this._children.indexOf(oldNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode && typeof newNode.parentNode._removeChild === 'function') {
        newNode.parentNode._removeChild(newNode);
      }
      oldNode.parentNode = null;
      oldNode._unregisterSubtree();
      newNode.parentNode = this;
      this._children[idx] = newNode;
      newNode._registerSubtree();
      return oldNode;
    }
    replaceChildren(...nodes) {
      for (const ch of this._children) {
        ch.parentNode = null;
        ch._unregisterSubtree();
      }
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
        const nodes = parseFragment(String(html || ''), this._ownerDoc, this.namespaceURI);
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
    scrollIntoView(opts) {
      scrollCalls.push({
        el: this,
        thCard: this.dataset?.thCard || this.getAttribute?.('data-th-card') || '',
        opts: opts ? { behavior: opts.behavior, block: opts.block } : null,
      });
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 320, height: 24, right: 320, bottom: 24 };
    }
  }

  parseFragment = function parseFragmentImpl(html, ownerDoc, parentNs = HTML_NS) {
    const root = new MiniFragment();
    const stack = [{ el: root, ns: parentNs }];
    const tokenRe = /<(\/?)([A-Za-z0-9-]+)((?:\s+[^>]*?)?)\s*(\/?)>/g;
    let lastIdx = 0;
    let m;
    while ((m = tokenRe.exec(html))) {
      const textBefore = html.slice(lastIdx, m.index);
      if (textBefore) {
        const parent = stack[stack.length - 1].el;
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
          if (stack[i].el.tagName === tag.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }

      const topNs = stack[stack.length - 1].ns;
      const elemNs = tag === 'svg' ? SVG_NS : topNs === SVG_NS || SVG_TAGS.has(tag) ? SVG_NS : HTML_NS;
      const el = new MiniElement(tag, ownerDoc, elemNs);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs))) {
        const ak = am[1];
        const av = am[2] !== undefined ? decodeEntities(am[2]) : '';
        el.setAttribute(ak, av);
      }
      stack[stack.length - 1].el.appendChild(el);
      if (!selfClose) {
        stack.push({ el, ns: elemNs });
      }
    }
    const tailText = html.slice(lastIdx);
    if (tailText) {
      const parent = stack[stack.length - 1].el;
      if (parent && parent.nodeType === 1 && parent._children.length === 0) {
        parent._textContent += decodeEntities(tailText);
      }
    }
    return root._children;
  };

  const bodyEl = new MiniElement('BODY', null);
  const docEl = new MiniElement('HTML', null);
  docEl.lang = initialLocale;

  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: docEl,
    body: bodyEl,
    _docListeners: [],
    createElement: (tag) => new MiniElement(tag, doc),
    createDocumentFragment: () => new MiniFragment(),
    getElementById: (id) => {
      if (!id) return null;
      const walked = bodyEl.querySelector(`#${id}`);
      if (walked) return walked;
      if (elementsById.has(id)) return elementsById.get(id);
      const tag = id.startsWith('btn-')
        ? 'button'
        : id.startsWith('f-model') || id.startsWith('f-tier') || id === 'f-task' || id === 'archived-task-filter'
          ? 'select'
          : id.includes('input') || id === 'f-prompt'
            ? 'textarea'
            : 'div';
      const el = new MiniElement(tag, doc);
      el.id = id;
      elementsById.set(id, el);
      return el;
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
      bodyEl._registerSubtree();
    }
  }

  return { doc, MiniElement, elementsById };
}

async function bootDecisionLocateVm({
  getSnap,
  onThreadMessages = null,
  initialStorage = {},
  initialWorkspace = '/repo-dec-locate',
  initialLocale = 'zh-CN',
} = {}) {
  const htmlSrc = readLf(INDEX_HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const scrollCalls = [];
  const { doc } = createLocateMiniDom({ initialLocale, initialHtml: htmlSrc, scrollCalls });

  let fakeNow = Date.UTC(2026, 11, 3, 10, 0, 0);
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNow]));
    }
    static now() {
      return fakeNow;
    }
  };

  const storageStore = new Map(Object.entries(initialStorage));
  const fetchCalls = [];
  let nextIntervalId = 1;
  const activeIntervals = new Map();

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_DEC_LOCATE_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    focusOrPreviewDecisionThread,\n` +
      `    setBoardGroupMode,\n` +
      `    switchBoardTab,\n` +
      `    closeThreadDrawer,\n` +
      `    addCollapsedTaskKey: (k) => collapsedTaskIds.add(k),\n` +
      `    setUngroupedCollapsed: (v) => { ungroupedTasksCollapsed = Boolean(v); },\n` +
      `    setThreadOpenState: (tid, open) => threadOpenState.set(tid, Boolean(open)),\n` +
      `    setCachedArchivedThreads: (list, scopeKey = '') => {\n` +
      `      cachedArchivedThreads = Array.isArray(list) ? list : [];\n` +
      `      if (scopeKey) cachedArchivedScopeKey = scopeKey;\n` +
      `      cachedArchivedLoaded = true;\n` +
      `    },\n` +
      `    getState: () => ({\n` +
      `      currentTab,\n` +
      `      boardGroupMode,\n` +
      `      threadsSectionCollapsed,\n` +
      `      ungroupedTasksCollapsed,\n` +
      `      collapsedTaskIds: [...collapsedTaskIds],\n` +
      `      threadOpenState: Object.fromEntries(threadOpenState.entries()),\n` +
      `      threadsCardsDirty,\n` +
      `      threadsCardsRenderedExpanded,\n` +
      `      lastThreadsCardsRenderKey,\n` +
      `      openThreadId,\n` +
      `      goalCompanionSelectedTrackKey: typeof goalCompanionSelectedTrackKey !== 'undefined' ? goalCompanionSelectedTrackKey : null,\n` +
      `    }),\n` +
      `  };\n})();\n`,
  );

  const fetchStub = async (rawUrl) => {
    const url = String(rawUrl || '');
    fetchCalls.push(url);
    const snap = getSnap();
    const makeRes = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });
    if (url.startsWith('/api/state')) return makeRes(snap);
    if (url.startsWith('/api/thread_messages')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const tid = qs.get('threadId') || '';
      if (typeof onThreadMessages === 'function') {
        return makeRes(onThreadMessages(tid, snap));
      }
      const th = (snap.threads || []).find((x) => x.threadId === tid || x.localId === tid) || null;
      if (!th) return makeRes({ ok: false, error: `Thread not found: ${tid}`, serverInfo: snap.serverInfo });
      return makeRes({
        ok: true,
        stamp: `msg:${th.threadId}:1`,
        thread: th,
        items: [{ id: 'm1', kind: 'assistant', text: 'Archived output ready', createdAt: new Date(fakeNow).toISOString() }],
        serverInfo: snap.serverInfo,
      });
    }
    if (url.startsWith('/api/tasks')) {
      return makeRes({ ok: true, tasks: [], task: null, serverInfo: snap.serverInfo });
    }
    if (url.startsWith('/api/models')) {
      return makeRes({ ok: true, locale: snap.locale || initialLocale, models: [], serverInfo: snap.serverInfo });
    }
    if (url.startsWith('/api/settings')) {
      return makeRes({
        ok: true,
        scopeKey: snap.scopeKey,
        settings: { defaults: {}, projects: {} },
        effective: { scopeKey: snap.scopeKey, codex: {} },
        serverInfo: snap.serverInfo,
      });
    }
    if (url.startsWith('/api/plugin_update')) {
      return makeRes({ ok: true, supported: true, channel: 'stable', checkedAt: '', serverInfo: snap.serverInfo });
    }
    if (url.startsWith('/api/codex_probe')) {
      return makeRes({ ok: true, installed: false, loginStatus: { loggedIn: false }, serverInfo: snap.serverInfo });
    }
    return makeRes({ ok: true, serverInfo: snap.serverInfo });
  };

  const windowObj = {
    location: { search: '' },
    localStorage: {
      getItem: (k) => (storageStore.has(String(k)) ? storageStore.get(String(k)) : null),
      setItem: (k, v) => storageStore.set(String(k), String(v)),
      removeItem: (k) => storageStore.delete(String(k)),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', display: 'block' }),
    sidecar: {
      getWorkspaceUris: async () => [initialWorkspace],
      getConversationId: async () => 'conv-coord-dec-locate',
      onWorkspaceChange: () => {},
      onConversationChange: () => {},
      ui: { toggleConversation() {} },
      openUrl() {},
      openFolder() {},
      postMessage() {},
    },
    marked: { parse: (md) => `<p>${md}</p>`, use: () => {} },
    DOMPurify: { sanitize: (h) => h },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  };

  const sandbox = {
    window: windowObj,
    document: doc,
    localStorage: windowObj.localStorage,
    location: windowObj.location,
    navigator: { clipboard: { writeText: async () => {} }, language: 'zh-CN' },
    getComputedStyle: windowObj.getComputedStyle,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CSS: { escape: (s) => String(s) },
    fetch: fetchStub,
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
    setInterval: (_fn, ms) => {
      const id = nextIntervalId++;
      activeIntervals.set(id, ms);
      return id;
    },
    clearInterval: (id) => activeIntervals.delete(id),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    console: { log() {}, warn() {}, error() {}, debug() {} },
    globalThis: null,
  };
  sandbox.globalThis = sandbox;
  windowObj.window = windowObj;

  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const rawHooks = sandbox.__PT_DEC_LOCATE_HOOKS;
  const hooks = {
    ...rawHooks,
    getState: () => JSON.parse(JSON.stringify(rawHooks.getState())),
  };
  await hooks.startPromise;

  return {
    doc,
    hooks,
    fetchCalls,
    storageStore,
    scrollCalls,
    cleanup: () => {
      activeIntervals.clear();
    },
  };
}

function makeBoardSnap({
  scopeKey = '/repo-dec-locate',
  projectId = 'proj-dec-locate',
  locale = 'zh-CN',
  tasks = [],
  threads = [],
  decisions = [],
  archivedCount = 0,
} = {}) {
  return {
    ok: true,
    scopeKey,
    scopeKind: 'workspace',
    projectId,
    workspacePath: scopeKey,
    workspaceName: 'repo-dec-locate',
    hasGitRepo: true,
    locale,
    coordinator: { conversationId: 'conv-coord-dec-locate', title: '[Coordinator] Locate', runState: 'RUN_STATE_IDLE' },
    threads,
    tasks,
    tasksDigest: `dig:${tasks.map((t) => `${t.taskKey}:${t.status}:${t.counts?.active || 0}`).join('|')}`,
    archivedTasksCount: 0,
    archivedCount,
    archivedDigest: archivedCount > 0 ? `${archivedCount}:arch` : '0:empty',
    decisions,
    serverInfo: {
      startedVersion: '2.4.0-rc.1',
      diskVersion: '2.4.0-rc.1',
      apiRevision: 24,
      capabilities: [
        'compact_state_payload',
        'coordinator_tasks',
        'decisions',
        'decision_custom_reply',
        'batch_archive_worktrees',
        'thread_duration',
      ],
    },
  };
}

test('Static hygiene, API rev 38 invariants, theme.css 19 infinite rules, and standalone slice compatibility', () => {
  const selfRaw = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfRaw.includes('\r'), false, 'Test file must use LF line endings');
  assert.equal(selfRaw.endsWith('\n\n'), false, 'Test file must not end with trailing blank line');
  assert.equal(selfRaw.includes('\u00B7'), false, 'Test file must not contain U+00B7');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const appSrc = readLf(APP_JS_PATH);
  const cssSrc = readLf(THEME_CSS_PATH);
  const mainSrc = readLf(MAIN_MJS_PATH);

  assert.match(mainSrc, /const SERVER_API_REVISION = 45;/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 45;/);
  assert.equal(appSrc.includes('\u00B7'), false, 'app.js must not contain U+00B7');
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);
  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  const infiniteMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infiniteMatches.length, 19, 'theme.css must preserve exact 19 infinite CSS animations');

  // Standalone VM slice: extract ONLY decision-locate helpers without renderBoard / openThreadDrawer / lastSnap
  const sliceCode = [
    'findThreadByFocusRef',
    'collectDecisionThreadPools',
    'findThreadCardNodeByRef',
    'expandThreadDomHierarchy',
    'applyThreadLocateHighlight',
    'focusOrPreviewDecisionThread',
  ]
    .map((n) => extractBalancedFn(appSrc, n))
    .join('\n');

  const scrollCalls = [];
  const { doc } = createLocateMiniDom({
    initialLocale: 'zh-CN',
    initialHtml: `
      <body>
        <div id="threads-cards">
          <section id="o2-threads-section" class="o2-threads collapsed">
            <button id="btn-threads-toggle" aria-expanded="false"></button>
            <div id="o2-threads-list" class="o2-threads-list" hidden>
              <div class="pt-ctask-card collapsed" data-task-key="tsk-slice">
                <div class="pt-ctask-hdr" aria-expanded="false"></div>
                <div class="pt-ctask-body" hidden>
                  <div class="o2-th idle" data-th-card="pt-slice-thr-124">
                    <span class="o2-tid" data-thread-id="pt-slice-thr-124">thr-124</span>
                    <button class="o2-fold-btn" aria-expanded="false"></button>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>
      </body>
    `,
    scrollCalls,
  });

  const sliceSandbox = {
    document: doc,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(
    `${sliceCode}\nthis.api = { focusOrPreviewDecisionThread };`,
    sliceSandbox,
  );

  // Empty & missing refs fail gracefully without throwing
  assert.equal(sliceSandbox.api.focusOrPreviewDecisionThread(''), false);
  assert.equal(sliceSandbox.api.focusOrPreviewDecisionThread('non-existent-id'), false);

  // Valid card found via DOM fallback even inside collapsed section + collapsed task group
  assert.equal(sliceSandbox.api.focusOrPreviewDecisionThread('thr-124'), true);

  const sec = doc.getElementById('o2-threads-section');
  const secList = doc.getElementById('o2-threads-list');
  const secToggle = doc.getElementById('btn-threads-toggle');
  const taskCard = doc.querySelector('.pt-ctask-card');
  const taskHdr = taskCard.querySelector('.pt-ctask-hdr');
  const taskBody = taskCard.querySelector('.pt-ctask-body');
  const thCard = doc.querySelector('.o2-th[data-th-card="pt-slice-thr-124"]');
  const foldBtn = thCard.querySelector('.o2-fold-btn');

  assert.equal(sec.classList.contains('collapsed'), false);
  assert.equal(secToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(secList.hidden, false);
  assert.equal(taskCard.classList.contains('collapsed'), false);
  assert.equal(taskHdr.getAttribute('aria-expanded'), 'true');
  assert.equal(taskBody.hidden, false);
  assert.equal(thCard.classList.contains('open'), true);
  assert.equal(foldBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(thCard.classList.contains('dec-highlight'), true);
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].thCard, 'pt-slice-thr-124');
  assert.deepEqual(scrollCalls[0].opts, { behavior: 'smooth', block: 'center' });
});

test('Scenario 1: Grouped view expands L0 section (temporary non-persisted), target L1 task group (isolating sibling tasks), L2 thread card, syncs bulk fold & render keys, and scrolls/highlights', async () => {
  const nowMs = Date.UTC(2026, 11, 3, 10, 0, 0);
  const tasks = [
    {
      taskKey: 'pt-loc-tsk-014',
      localId: 'tsk-014',
      projectSeq: 14,
      title: 'Target Task 014',
      status: 'active',
      counts: { active: 2, archived: 0, total: 2 },
      updatedAt: new Date(nowMs - 30_000).toISOString(),
    },
    {
      taskKey: 'pt-loc-tsk-015',
      localId: 'tsk-015',
      projectSeq: 15,
      title: 'Sibling Task 015',
      status: 'active',
      counts: { active: 1, archived: 0, total: 1 },
      updatedAt: new Date(nowMs - 40_000).toISOString(),
    },
  ];
  const threads = [
    {
      threadId: 'pt-loc-thr-124',
      localId: 'thr-124',
      projectSeq: 124,
      conversationId: 'conv-loc-124',
      taskId: 'pt-loc-tsk-014',
      taskLocalId: 'tsk-014',
      title: 'Target Decision Thread',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 20_000).toISOString(),
      createdAt: new Date(nowMs - 60_000).toISOString(),
    },
    {
      threadId: 'pt-loc-thr-125',
      localId: 'thr-125',
      projectSeq: 125,
      conversationId: 'conv-loc-125',
      taskId: 'pt-loc-tsk-014',
      taskLocalId: 'tsk-014',
      title: 'Sibling Idle Thread',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 25_000).toISOString(),
      createdAt: new Date(nowMs - 65_000).toISOString(),
    },
    {
      threadId: 'pt-loc-thr-126',
      localId: 'thr-126',
      projectSeq: 126,
      conversationId: 'conv-loc-126',
      taskId: 'pt-loc-tsk-015',
      taskLocalId: 'tsk-015',
      title: 'Unrelated Task Thread',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 35_000).toISOString(),
      createdAt: new Date(nowMs - 70_000).toISOString(),
    },
  ];
  const decisions = [
    {
      id: 'dec-locate-014',
      source: 'explicit',
      threadId: 'pt-loc-thr-124',
      threadLocalId: 'thr-124',
      threadProjectSeq: 124,
      title: '是否合并 thr-124 改动？',
      summary: '等待用户确认。',
      options: [{ id: 'ok', label: '确认', action: 'send_coordinator', style: 'primary' }],
    },
  ];

  let snap = makeBoardSnap({ tasks, threads, decisions });
  const vmInst = await bootDecisionLocateVm({
    getSnap: () => snap,
    initialStorage: { 'apt.threadsSectionCollapsed': '1' },
  });

  try {
    const { doc, hooks, storageStore, scrollCalls } = vmInst;

    // Collapse both task groups and explicitly collapse target thread card while L0 is collapsed
    hooks.addCollapsedTaskKey('pt-loc-tsk-014');
    hooks.addCollapsedTaskKey('pt-loc-tsk-015');
    hooks.setThreadOpenState('pt-loc-thr-124', false);
    hooks.setThreadOpenState('pt-loc-thr-125', false);
    // Simulate a poll update arriving while L0 section is collapsed (sets threadsCardsDirty = true)
    snap = makeBoardSnap({
      tasks,
      threads: threads.map((t) =>
        t.threadId === 'pt-loc-thr-124' ? { ...t, title: 'Target Decision Thread Updated' } : t,
      ),
      decisions,
    });
    await hooks.refreshBoard(true);

    let st = hooks.getState();
    assert.equal(st.threadsSectionCollapsed, true);
    assert.equal(st.threadsCardsDirty, true);
    assert.equal(st.threadsCardsRenderedExpanded, false);
    assert.equal(doc.getElementById('o2-threads-section').classList.contains('collapsed'), true);
    assert.equal(doc.getElementById('btn-threads-bulk-fold').hidden, true);

    // Click pending decision thread badge!
    const decBadge = doc.querySelector('#decisions-panel button[data-dec-thread="pt-loc-thr-124"]');
    assert.ok(decBadge, 'Decision thread badge rendered');
    decBadge.click();

    st = hooks.getState();
    assert.equal(st.threadsSectionCollapsed, false, 'L0 section state must expand');
    assert.equal(storageStore.get('apt.threadsSectionCollapsed'), '1', 'Decision locate temporary L0 expand must preserve persisted pref');
    assert.equal(st.threadsCardsDirty, false, 'Dirty flag cleared after re-render');
    assert.equal(st.threadsCardsRenderedExpanded, true, 'Expanded list render flag synced');
    assert.ok(st.lastThreadsCardsRenderKey.length > 0, 'Render cache key updated after re-render');
    assert.deepEqual(st.collapsedTaskIds, ['pt-loc-tsk-015'], 'Only target task tsk-014 expanded; tsk-015 stays collapsed');
    assert.equal(st.threadOpenState['pt-loc-thr-124'], true, 'Target thread card expanded');
    assert.equal(st.threadOpenState['pt-loc-thr-125'], false, 'Sibling thread card preserves collapsed state');

    // Verify DOM attributes & visibility
    const secEl = doc.getElementById('o2-threads-section');
    const secListEl = doc.getElementById('o2-threads-list');
    const secToggleBtn = doc.getElementById('btn-threads-toggle');
    const bulkBtn = doc.getElementById('btn-threads-bulk-fold');
    assert.equal(secEl.classList.contains('collapsed'), false);
    assert.equal(secListEl.hidden, false);
    assert.equal(secToggleBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(bulkBtn.hidden, false, 'Bulk fold button becomes visible on expand');
    assert.equal(bulkBtn.disabled, false);
    assert.equal(bulkBtn.dataset.foldMode, 'collapse', 'Bulk fold button mode syncs to collapse');

    const card14 = doc.querySelector('.pt-ctask-card[data-task-key="pt-loc-tsk-014"]');
    const card15 = doc.querySelector('.pt-ctask-card[data-task-key="pt-loc-tsk-015"]');
    assert.equal(card14.classList.contains('collapsed'), false);
    assert.equal(card14.querySelector('.pt-ctask-body').hidden, false);
    assert.equal(card14.querySelector('.pt-ctask-hdr').getAttribute('aria-expanded'), 'true');
    assert.equal(card15.classList.contains('collapsed'), true, 'Unrelated task DOM stays collapsed');
    assert.equal(card15.querySelector('.pt-ctask-body').hidden, true);

    const targetTh = doc.querySelector('.o2-th[data-th-card="pt-loc-thr-124"]');
    const siblingTh = doc.querySelector('.o2-th[data-th-card="pt-loc-thr-125"]');
    assert.ok(targetTh);
    assert.match(targetTh.querySelector('.o2-tht b').textContent, /Target Decision Thread Updated/);
    assert.equal(targetTh.classList.contains('open'), true);
    assert.equal(targetTh.querySelector('.o2-fold-btn').getAttribute('aria-expanded'), 'true');
    assert.equal(targetTh.classList.contains('dec-highlight'), true);
    assert.equal(siblingTh.classList.contains('open'), false);

    assert.equal(scrollCalls.length, 1);
    assert.equal(scrollCalls[0].thCard, 'pt-loc-thr-124');
    assert.deepEqual(scrollCalls[0].opts, { behavior: 'smooth', block: 'center' });
  } finally {
    vmInst.cleanup();
  }
});

test('Scenario 2 & 3: Ungrouped bucket collapse, flat mode + L0 collapse, and L2-only collapse all expand and locate accurately', async () => {
  const nowMs = Date.UTC(2026, 11, 3, 10, 0, 0);
  const tasks = [
    {
      taskKey: 'pt-loc-tsk-020',
      localId: 'tsk-020',
      projectSeq: 20,
      title: 'Grouped Task 020',
      status: 'active',
      counts: { active: 1, archived: 0, total: 1 },
      updatedAt: new Date(nowMs - 30_000).toISOString(),
    },
  ];
  const threads = [
    {
      threadId: 'pt-loc-thr-201',
      localId: 'thr-201',
      projectSeq: 201,
      conversationId: 'conv-loc-201',
      taskId: 'pt-loc-tsk-020',
      taskLocalId: 'tsk-020',
      title: 'Grouped Thread 201',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 20_000).toISOString(),
      createdAt: new Date(nowMs - 60_000).toISOString(),
    },
    {
      threadId: 'pt-loc-thr-202',
      localId: 'thr-202',
      projectSeq: 202,
      conversationId: 'conv-loc-202',
      taskId: '',
      title: 'Ungrouped Decision Thread 202',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 10_000).toISOString(),
      createdAt: new Date(nowMs - 50_000).toISOString(),
    },
  ];
  const decisions = [
    {
      id: 'dec-ungrouped-202',
      source: 'explicit',
      threadId: 'pt-loc-thr-202',
      threadLocalId: 'thr-202',
      threadProjectSeq: 202,
      title: '未分组线程待决策',
      options: [{ id: 'ok', label: '确认', action: 'send_coordinator', style: 'primary' }],
    },
  ];

  const snap = makeBoardSnap({ tasks, threads, decisions });
  const vmInst = await bootDecisionLocateVm({ getSnap: () => snap });

  try {
    const { doc, hooks, scrollCalls } = vmInst;

    // 2a. Collapse task group, ungrouped bucket, and thread 202
    hooks.addCollapsedTaskKey('pt-loc-tsk-020');
    hooks.setUngroupedCollapsed(true);
    hooks.setThreadOpenState('pt-loc-thr-202', false);
    hooks.renderBoard(snap);

    assert.equal(doc.getElementById('coord-tasks-ungrouped').classList.contains('collapsed'), true);
    assert.equal(doc.getElementById('btn-threads-bulk-fold').dataset.foldMode, 'expand');

    doc.querySelector('#decisions-panel button[data-dec-thread="pt-loc-thr-202"]').click();

    let st = hooks.getState();
    assert.equal(st.ungroupedTasksCollapsed, false, 'Ungrouped bucket must expand');
    assert.deepEqual(st.collapsedTaskIds, ['pt-loc-tsk-020'], 'Grouped task must remain collapsed');
    assert.equal(st.threadOpenState['pt-loc-thr-202'], true);

    const ungroupedEl = doc.getElementById('coord-tasks-ungrouped');
    assert.equal(ungroupedEl.classList.contains('collapsed'), false);
    assert.equal(ungroupedEl.querySelector('.pt-ctask-ungrouped-list').hidden, false);
    assert.equal(ungroupedEl.querySelector('.pt-ctask-ungrouped-toggle').getAttribute('aria-expanded'), 'true');
    assert.equal(doc.getElementById('btn-threads-bulk-fold').dataset.foldMode, 'collapse');

    const card202 = doc.querySelector('.o2-th[data-th-card="pt-loc-thr-202"]');
    assert.equal(card202.classList.contains('open'), true);
    assert.equal(card202.classList.contains('dec-highlight'), true);
    assert.equal(scrollCalls.at(-1).thCard, 'pt-loc-thr-202');

    // 2b. L2-only collapse (all parents already open, only thread card itself collapsed)
    hooks.setThreadOpenState('pt-loc-thr-202', false);
    hooks.renderBoard(snap);
    assert.equal(doc.querySelector('.o2-th[data-th-card="pt-loc-thr-202"]').classList.contains('open'), false);
    doc.querySelector('#decisions-panel button[data-dec-thread="pt-loc-thr-202"]').click();
    assert.equal(doc.querySelector('.o2-th[data-th-card="pt-loc-thr-202"]').classList.contains('open'), true);
    assert.equal(doc.querySelector('.o2-th[data-th-card="pt-loc-thr-202"]').classList.contains('dec-highlight'), true);

    // 2c. Switch to flat mode, collapse L0 section & thread card, then locate
    hooks.setBoardGroupMode('flat');
    hooks.setThreadOpenState('pt-loc-thr-202', false);
    hooks.renderBoard(snap);
    doc.getElementById('btn-threads-toggle').click();
    assert.equal(hooks.getState().threadsSectionCollapsed, true);

    doc.querySelector('#decisions-panel button[data-dec-thread="pt-loc-thr-202"]').click();
    st = hooks.getState();
    assert.equal(st.boardGroupMode, 'flat');
    assert.equal(st.threadsSectionCollapsed, false);
    assert.equal(st.threadOpenState['pt-loc-thr-202'], true);
    const flatCard = doc.querySelector('.o2-th[data-th-card="pt-loc-thr-202"]');
    assert.equal(flatCard.classList.contains('open'), true);
    assert.equal(flatCard.classList.contains('dec-highlight'), true);
    assert.equal(scrollCalls.at(-1).thCard, 'pt-loc-thr-202');
  } finally {
    vmInst.cleanup();
  }
});

test('Scenario 4 & 5: Matches thr-NNN, internal threadId, conversationId, auto-switches tab if needed, and degrades cleanly for archived/missing threads', async () => {
  const nowMs = Date.UTC(2026, 11, 3, 10, 0, 0);
  const tasks = [
    {
      taskKey: 'pt-loc-tsk-030',
      localId: 'tsk-030',
      projectSeq: 30,
      title: 'Task 030',
      status: 'active',
      counts: { active: 1, archived: 1, total: 2 },
      updatedAt: new Date(nowMs - 30_000).toISOString(),
    },
  ];
  const activeThread = {
    threadId: 'pt-scope9-thr-301',
    localId: 'thr-301',
    projectSeq: 301,
    conversationId: 'conv-scope9-301',
    taskId: 'pt-loc-tsk-030',
    taskLocalId: 'tsk-030',
    title: 'Active Scoped Thread 301',
    status: 'IDLE',
    bucket: 'idle',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    updatedAt: new Date(nowMs - 20_000).toISOString(),
    createdAt: new Date(nowMs - 60_000).toISOString(),
  };
  const archivedThread = {
    threadId: 'pt-scope9-thr-302',
    localId: 'thr-302',
    projectSeq: 302,
    conversationId: 'conv-scope9-302',
    taskId: 'pt-loc-tsk-030',
    taskLocalId: 'tsk-030',
    title: 'Archived Thread 302',
    status: 'IDLE',
    bucket: 'idle',
    runState: 'RUN_STATE_IDLE',
    archived: true,
    updatedAt: new Date(nowMs - 80_000).toISOString(),
    createdAt: new Date(nowMs - 120_000).toISOString(),
  };
  const decisions = [
    {
      id: 'dec-ref-local',
      source: 'explicit',
      threadId: 'thr-301',
      threadLocalId: 'thr-301',
      title: 'Local ID badge test',
      options: [],
    },
    {
      id: 'dec-ref-conv',
      source: 'explicit',
      threadId: 'conv-scope9-301',
      threadLocalId: 'thr-301',
      title: 'Conversation ID badge test',
      options: [],
    },
    {
      id: 'dec-ref-archived',
      source: 'explicit',
      threadId: 'thr-302',
      threadLocalId: 'thr-302',
      title: 'Archived thread reference test',
      options: [],
    },
    {
      id: 'dec-ref-missing',
      source: 'explicit',
      threadId: 'pt-scope9-thr-999',
      threadLocalId: 'thr-999',
      title: 'Missing thread fallback test',
      options: [],
    },
  ];

  const snap = makeBoardSnap({
    tasks,
    threads: [activeThread],
    decisions,
    archivedCount: 1,
  });
  const threadMsgCalls = [];
  const vmInst = await bootDecisionLocateVm({
    getSnap: () => snap,
    initialStorage: { 'apt.threadsSectionCollapsed': '1' },
    onThreadMessages: (tid) => {
      threadMsgCalls.push(tid);
      if (tid === 'pt-scope9-thr-302' || tid === 'thr-302') {
        return {
          ok: true,
          stamp: 'msg:302:1',
          thread: archivedThread,
          items: [{ id: 'm302', kind: 'assistant', text: 'Done before archive', createdAt: new Date(nowMs).toISOString() }],
          serverInfo: snap.serverInfo,
        };
      }
      return { ok: false, error: `Thread not found: ${tid}`, serverInfo: snap.serverInfo };
    },
  });

  try {
    const { doc, hooks, scrollCalls } = vmInst;
    hooks.setCachedArchivedThreads([archivedThread], snap.scopeKey);

    // 4a. Match by thr-NNN (case-insensitive via direct call & badge click) while L0 + L1 + L2 collapsed + on archived tab
    hooks.addCollapsedTaskKey('pt-loc-tsk-030');
    hooks.setThreadOpenState('pt-scope9-thr-301', false);
    hooks.switchBoardTab('archived');
    assert.equal(hooks.getState().currentTab, 'archived');

    assert.equal(hooks.focusOrPreviewDecisionThread('THR-301'), true);
    assert.equal(hooks.getState().currentTab, 'threads', 'Auto-switches back to threads tab');
    assert.equal(hooks.getState().threadsSectionCollapsed, false);
    assert.deepEqual(hooks.getState().collapsedTaskIds, []);
    assert.equal(hooks.getState().threadOpenState['pt-scope9-thr-301'], true);
    assert.equal(doc.querySelector('.o2-th[data-th-card="pt-scope9-thr-301"]').classList.contains('dec-highlight'), true);
    assert.equal(scrollCalls.at(-1).thCard, 'pt-scope9-thr-301');

    // 4b. Match by conversationId via badge click after re-collapsing
    hooks.addCollapsedTaskKey('pt-loc-tsk-030');
    hooks.setThreadOpenState('pt-scope9-thr-301', false);
    hooks.renderBoard(snap);
    doc.querySelector('#decisions-panel button[data-dec-thread="conv-scope9-301"]').click();
    assert.deepEqual(hooks.getState().collapsedTaskIds, []);
    assert.equal(hooks.getState().threadOpenState['pt-scope9-thr-301'], true);
    assert.equal(scrollCalls.at(-1).thCard, 'pt-scope9-thr-301');

    // 4c. Match by internal threadId via direct call
    hooks.addCollapsedTaskKey('pt-loc-tsk-030');
    hooks.setThreadOpenState('pt-scope9-thr-301', false);
    hooks.renderBoard(snap);
    assert.equal(hooks.focusOrPreviewDecisionThread('pt-scope9-thr-301'), true);
    assert.equal(hooks.getState().threadOpenState['pt-scope9-thr-301'], true);

    // 5a. Archived thread referenced by thr-302 degrades cleanly to View B preview using resolved internal threadId
    // and must NOT disturb L0 collapsed state when L0 is collapsed
    doc.getElementById('btn-threads-toggle').click();
    assert.equal(hooks.getState().threadsSectionCollapsed, true);
    doc.querySelector('#decisions-panel button[data-dec-thread="thr-302"]').click();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(hooks.getState().threadsSectionCollapsed, true, 'Archived fallback must not touch L0 collapse state');
    assert.equal(hooks.getState().openThreadId, 'pt-scope9-thr-302', 'Opens View B preview with resolved archived threadId');
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.equal(threadMsgCalls.at(-1), 'pt-scope9-thr-302');
    hooks.closeThreadDrawer({ refresh: false });
    assert.equal(doc.getElementById('thread-screen').hidden, true);

    // 5b. Completely missing thread degrades gracefully to View B error state without throwing
    doc.querySelector('#decisions-panel button[data-dec-thread="pt-scope9-thr-999"]').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hooks.getState().openThreadId, 'pt-scope9-thr-999');
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.ok(doc.getElementById('chat-stream').querySelector('.thread-load-err'), 'Renders friendly error card for unknown thread');
  } finally {
    vmInst.cleanup();
  }
});

test('Scenario 6: Rapid focus switching clears previous card highlight immediately & archived fallback switches tab when View B drawer is absent', () => {
  const appSrc = readLf(APP_JS_PATH);
  const sliceCode = [
    'findThreadByFocusRef',
    'collectDecisionThreadPools',
    'findThreadCardNodeByRef',
    'expandThreadDomHierarchy',
    'applyThreadLocateHighlight',
    'focusOrPreviewDecisionThread',
  ]
    .map((n) => extractBalancedFn(appSrc, n))
    .join('\n');

  const scrollCalls = [];
  const { doc } = createLocateMiniDom({
    initialLocale: 'en',
    initialHtml: `
      <body>
        <div id="threads-cards">
          <section id="o2-threads-section" class="o2-threads">
            <div id="o2-threads-list" class="o2-threads-list">
              <div class="o2-th open" data-th-card="thr-a"><button class="o2-fold-btn" aria-expanded="true"></button></div>
              <div class="o2-th open" data-th-card="thr-b"><button class="o2-fold-btn" aria-expanded="true"></button></div>
            </div>
          </section>
        </div>
      </body>
    `,
    scrollCalls,
  });

  const switchedTabs = [];
  const setSubtabs = [];
  const sb = {
    document: doc,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(
    `
    let currentTab = 'threads';
    let archivedSubtab = 'external_codex';
    let archivedThreadsCollapsed = true;
    let lastSnap = {
      scopeKey: '/repo-s6',
      threads: [
        { threadId: 'thr-a', archived: false, bucket: 'idle' },
        { threadId: 'thr-b', archived: false, bucket: 'idle' },
        { threadId: 'pt-s6-thr-c', localId: 'thr-c', archived: true, bucket: 'idle' },
      ],
    };
    const setArchivedSubtab = (v) => { archivedSubtab = v; setSubtabs.push(v); };
    const switchBoardTab = (tab) => { currentTab = tab; switchedTabs.push(tab); };
    ${sliceCode}
    this.api = {
      focusOrPreviewDecisionThread,
      getState: () => ({ currentTab, archivedSubtab, archivedThreadsCollapsed }),
    };
    `,
    Object.assign(sb, { switchedTabs, setSubtabs }),
  );

  // Rapidly switch focus A -> B: A highlight is cleared synchronously when B is focused
  assert.equal(sb.api.focusOrPreviewDecisionThread('thr-a'), true);
  const cardA = doc.querySelector('.o2-th[data-th-card="thr-a"]');
  const cardB = doc.querySelector('.o2-th[data-th-card="thr-b"]');
  assert.equal(cardA.classList.contains('dec-highlight'), true);
  assert.equal(sb.api.focusOrPreviewDecisionThread('thr-b'), true);
  assert.equal(cardA.classList.contains('dec-highlight'), false, 'Previous highlight cleared on rapid switch');
  assert.equal(cardB.classList.contains('dec-highlight'), true);

  // Without openThreadDrawer, archived thr-c degrades cleanly to archived tab + expands collapsed archived list
  assert.equal(sb.api.focusOrPreviewDecisionThread('thr-c'), true);
  assert.deepEqual([...switchedTabs], ['archived']);
  assert.deepEqual([...setSubtabs], ['threads']);
  assert.equal(sb.api.getState().archivedThreadsCollapsed, false);
});

test('Scenario 7: Track filter auto-clears on cross-task locate and stays intact for same-task thread locate', async () => {
  const nowMs = Date.UTC(2026, 11, 3, 10, 0, 0);
  const tasks = [
    {
      taskKey: 'pt-loc-tsk-014',
      localId: 'tsk-014',
      projectSeq: 14,
      title: 'Target Task 014',
      status: 'active',
      counts: { active: 1, archived: 0, total: 1 },
      updatedAt: new Date(nowMs - 30_000).toISOString(),
    },
    {
      taskKey: 'pt-loc-tsk-015',
      localId: 'tsk-015',
      projectSeq: 15,
      title: 'Sibling Task 015',
      status: 'active',
      counts: { active: 1, archived: 0, total: 1 },
      updatedAt: new Date(nowMs - 40_000).toISOString(),
    },
  ];
  const threads = [
    {
      threadId: 'pt-loc-thr-124',
      localId: 'thr-124',
      projectSeq: 124,
      conversationId: 'conv-loc-124',
      taskId: 'pt-loc-tsk-014',
      taskLocalId: 'tsk-014',
      title: 'Task 014 Thread',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 20_000).toISOString(),
      createdAt: new Date(nowMs - 60_000).toISOString(),
    },
    {
      threadId: 'pt-loc-thr-126',
      localId: 'thr-126',
      projectSeq: 126,
      conversationId: 'conv-loc-126',
      taskId: 'pt-loc-tsk-015',
      taskLocalId: 'tsk-015',
      title: 'Task 015 Thread',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 35_000).toISOString(),
      createdAt: new Date(nowMs - 70_000).toISOString(),
    },
  ];
  const decisions = [
    {
      id: 'dec-locate-015',
      source: 'explicit',
      threadId: 'pt-loc-thr-126',
      threadLocalId: 'thr-126',
      taskKey: 'pt-loc-tsk-015',
      taskLocalId: 'tsk-015',
      title: 'Locate thr-126 across tasks',
      options: [],
    },
  ];

  const snap = makeBoardSnap({ tasks, threads, decisions });
  const vmInst = await bootDecisionLocateVm({ getSnap: () => snap });
  try {
    const { doc, hooks } = vmInst;
    doc.querySelector('.gc-track-row[data-track-key="task:pt-loc-tsk-014"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:pt-loc-tsk-014');
    assert.equal(doc.querySelector('.o2-th[data-th-card="pt-loc-thr-126"]'), null);

    // Same-task locate preserves locked filter
    assert.equal(hooks.focusOrPreviewDecisionThread('thr-124'), true);
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:pt-loc-tsk-014');
    assert.ok(doc.querySelector('.o2-th[data-th-card="pt-loc-thr-124"]').classList.contains('dec-highlight'));

    // Cross-task locate clears track filter, re-renders full board, and highlights thr-126
    assert.equal(hooks.focusOrPreviewDecisionThread('thr-126'), true);
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    const card126 = doc.querySelector('.o2-th[data-th-card="pt-loc-thr-126"]');
    assert.ok(card126);
    assert.equal(card126.classList.contains('dec-highlight'), true);
  } finally {
    vmInst.cleanup();
  }
});
