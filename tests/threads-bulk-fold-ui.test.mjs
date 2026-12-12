import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const INDEX_HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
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

/**
 * Realistic MiniDOM supporting keyed DOM reconciliation (HTMLCollection, NodeList, NamedNodeMap,
 * SVG read-only className, insertBefore, replaceChildren, replaceChild), event bubbling, and focus tracking.
 */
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
      this._childNodesView = makeNodeListView(this._children);
      this.parentNode = null;
      this._textContent = '';
      this._value = '';
      this._selectedIndex = 0;
      this._hidden = false;
      this._disabled = false;
      this._open = false;
      this.checked = false;
      this.style = {};
      this._title = '';
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.offsetWidth = 320;
      this._listeners = [];
      this._innerHTMLWrites = 0;
      this._lastRawHtml = '';
    }

    get children() {
      return this._childrenView;
    }
    get childNodes() {
      return this._childNodesView;
    }
    get attributes() {
      return makeNamedNodeMapView(this._attrs);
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

    get hidden() {
      return this._hidden;
    }
    set hidden(v) {
      const next = Boolean(v);
      this._hidden = next;
      if (next) this._attrs.set('hidden', '');
      else this._attrs.delete('hidden');
    }

    get disabled() {
      return this._disabled;
    }
    set disabled(v) {
      const next = Boolean(v);
      this._disabled = next;
      if (next) this._attrs.set('disabled', '');
      else this._attrs.delete('disabled');
    }

    get open() {
      return this._open;
    }
    set open(v) {
      const next = Boolean(v);
      this._open = next;
      if (next) this._attrs.set('open', '');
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
      this._innerHTMLWrites += 1;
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
    scrollIntoView() {}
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

async function bootBulkFoldVm({
  getSnap,
  initialWorkspace = '/repo-bulk',
  initialLocale = 'en',
  onTaskDetailFetch = null,
} = {}) {
  const htmlSrc = readLf(INDEX_HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc } = createReconcilableMiniDom({ initialLocale, initialHtml: htmlSrc });

  let fakeNow = Date.UTC(2026, 11, 2, 10, 0, 0);
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNow]));
    }
    static now() {
      return fakeNow;
    }
  };

  let curWorkspace = initialWorkspace;
  let workspaceListener = null;
  let conversationListener = null;
  const storageStore = new Map();
  const fetchCalls = [];
  let nextIntervalId = 1;
  const activeIntervals = new Map();

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_BULK_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    ICONS,\n` +
      `    applyLocale,\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    renderO2ThreadsSection,\n` +
      `    syncO2ThreadsHeaderInPlace,\n` +
      `    computeThreadsBulkFoldState,\n` +
      `    syncThreadsBulkFoldButton,\n` +
      `    toggleAllThreadsFold,\n` +
      `    setBoardGroupMode,\n` +
      `    switchBoardTab,\n` +
      `    refreshRelativeTimeElements,\n` +
      `    refreshLiveThreadDurations,\n` +
      `    addCollapsedTaskKey: (k) => collapsedTaskIds.add(k),\n` +
      `    addExpandedArchivedTaskKey: (k, detail = null) => {\n` +
      `      expandedArchivedTaskThreadIds.add(k);\n` +
      `      if (detail) cachedTaskDetailByKey.set(k, detail);\n` +
      `    },\n` +
      `    setThreadOpenState: (tid, open) => threadOpenState.set(tid, open),\n` +
      `    getState: () => ({\n` +
      `      curLocale,\n` +
      `      workspace,\n` +
      `      activeScopeKey,\n` +
      `      boardGroupMode,\n` +
      `      threadsSectionCollapsed,\n` +
      `      ungroupedTasksCollapsed,\n` +
      `      collapsedTaskIds: [...collapsedTaskIds],\n` +
      `      expandedArchivedTaskThreadIds: [...expandedArchivedTaskThreadIds],\n` +
      `      cachedTaskDetailKeys: [...cachedTaskDetailByKey.keys()],\n` +
      `      threadOpenState: Object.fromEntries(threadOpenState.entries()),\n` +
      `      lastBoardKey,\n` +
      `      lastOverviewTopRenderKey,\n` +
      `      lastThreadsCardsRenderKey,\n` +
      `    }),\n` +
      `  };\n})();\n`,
  );

  const fetchStub = async (rawUrl) => {
    const url = String(rawUrl || '');
    fetchCalls.push(url);
    const snap = getSnap();
    const makeRes = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });
    if (url.startsWith('/api/state')) return makeRes(snap);
    if (url.startsWith('/api/tasks')) {
      if (typeof onTaskDetailFetch === 'function') {
        return makeRes(onTaskDetailFetch(url, snap));
      }
      return makeRes({ ok: true, tasks: [], task: null, serverInfo: snap.serverInfo });
    }
    if (url.startsWith('/api/models')) {
      return makeRes({ ok: true, locale: snap.locale || 'en', models: [], serverInfo: snap.serverInfo });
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
      getWorkspaceUris: async () => (curWorkspace ? [curWorkspace] : []),
      getConversationId: async () => 'conv-coord-bulk',
      onWorkspaceChange: (fn) => {
        workspaceListener = fn;
      },
      onConversationChange: (fn) => {
        conversationListener = fn;
      },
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
    navigator: { clipboard: { writeText: async () => {} }, language: 'en-US' },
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
  const rawHooks = sandbox.__PT_BULK_HOOKS;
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
    setFakeNow: (ms) => {
      fakeNow = ms;
    },
    advanceNow: (ms) => {
      fakeNow += ms;
    },
    async triggerWorkspaceChange(ws) {
      curWorkspace = ws;
      if (workspaceListener) workspaceListener([ws]);
      await new Promise((r) => setTimeout(r, 20));
      await hooks.refreshBoard(true);
    },
    triggerConversationChange(cid) {
      if (conversationListener) conversationListener(cid);
    },
    cleanup: () => {
      activeIntervals.clear();
    },
  };
}

function makeSnap({
  scopeKey = '/repo-bulk',
  projectId = 'proj-bulk',
  locale = 'en',
  tasks = [],
  threads = [],
  nowMs = Date.UTC(2026, 11, 2, 10, 0, 0),
  capabilities = ['compact_state_payload', 'coordinator_tasks', 'batch_archive_worktrees', 'thread_duration'],
  archivedTasksCount = 0,
} = {}) {
  return {
    ok: true,
    scopeKey,
    scopeKind: 'workspace',
    projectId,
    workspacePath: scopeKey,
    workspaceName: scopeKey.split('/').pop() || 'repo',
    hasGitRepo: true,
    locale,
    coordinator: { conversationId: 'conv-coord-bulk', title: '[Coordinator] Bulk', runState: 'RUN_STATE_IDLE' },
    threads,
    tasks,
    tasksDigest: `dig:${tasks.map((t) => `${t.taskKey}:${t.status}:${t.counts?.active || 0}`).join('|')}`,
    archivedTasksCount,
    archivedCount: 0,
    archivedDigest: '0:empty',
    decisions: [],
    serverInfo: {
      startedVersion: '2.3.0-rc.1',
      diskVersion: '2.3.0-rc.1',
      apiRevision: 24,
      capabilities,
    },
  };
}

test('Static hygiene & slice compatibility: 3-locale I18N, SVG icons, CSS dark/light/<=320px, zero U+00B7, zero native dialogs, and standalone extracted slice compatibility', () => {
  const selfRaw = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfRaw.includes('\r'), false, 'threads-bulk-fold-ui.test.mjs must use strict LF');
  assert.equal(selfRaw.endsWith('\n\n'), false, 'threads-bulk-fold-ui.test.mjs must not end with blank line');
  assert.equal(selfRaw.includes('\u00B7'), false, 'test file must not contain U+00B7');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const appSrc = readLf(APP_JS_PATH);
  const cssSrc = readLf(THEME_CSS_PATH);
  const mainSrc = readLf(MAIN_MJS_PATH);

  assert.match(mainSrc, /const SERVER_API_REVISION = 41;/);
  assert.equal(/\bexecFileSync\b/.test(mainSrc), false, 'main.mjs must not call execFileSync');
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 41;/);
  assert.equal(appSrc.includes('\u00B7'), false, 'app.js must not contain U+00B7');
  assert.equal(cssSrc.includes('\u00B7'), false, 'theme.css must not contain U+00B7');
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);

  // 3-locale I18N keys check
  const i18nSlice = sliceBetween(appSrc, 'const I18N = {', 'let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}; this.I18N = I18N;`, i18nCtx);
  const newKeys = [
    'threadsCollapseAllBtn',
    'threadsExpandAllBtn',
    'threadsCollapseAllTip',
    'threadsExpandAllTip',
    'threadsCollapseAllFlatTip',
    'threadsExpandAllFlatTip',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of newKeys) {
      const val = i18nCtx.I18N[loc]?.[k];
      assert.ok(typeof val === 'string' && val.length > 0, `Missing ${loc}.${k}`);
      assert.equal(val.includes('\u00B7'), false, `${loc}.${k} must not contain U+00B7`);
    }
  }

  // CSS rules & preserved contracts
  assert.match(cssSrc, /\.o2-h-title\s*\{[\s\S]*?gap:\s*6px;/);
  assert.match(cssSrc, /\.o2-bulk-fold-btn\s*\{[\s\S]*?height:\s*22px;/);
  assert.match(cssSrc, /\.o2-bulk-fold-btn\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(cssSrc, /\.o2-bulk-fold-btn:hover:not\(:disabled\)\s*\{/);
  assert.match(cssSrc, /\.o2-bulk-fold-btn:focus-visible\s*\{/);
  assert.match(cssSrc, /:root\[data-theme="light"\]\s+\.o2-bulk-fold-btn\s*\{/);
  assert.match(cssSrc, /@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?\.o2-h-title\s*\{[\s\S]*?gap:\s*4px;[\s\S]*?\.o2-bulk-fold-btn\s*\{/);
  assert.match(cssSrc, /@media\s*\(max-width:\s*320px\)\s*\{[\s\S]*?\.o2-h-title\s*\{[\s\S]*?gap:\s*4px;[\s\S]*?\.o2-bulk-fold-btn\s*\{/);
  assert.match(cssSrc, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);/);
  assert.match(cssSrc, /@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?\.o2-threads\s*>\s*\.o2-h\s*\{[\s\S]*?flex-wrap:\s*wrap;/);
  assert.match(cssSrc, /\.o2-threads-list[\s\S]*?overflow-anchor:\s*none;/);

  // Slice compatibility: extract ONLY renderO2ThreadsSection, syncO2ThreadsHeaderInPlace, bindOverviewEvents
  // without computeThreadsBulkFoldState / syncThreadsBulkFoldButton / toggleAllThreadsFold / ICONS.foldAll
  const renderSecSrc = extractFunctionSource(appSrc, 'renderO2ThreadsSection');
  const syncHdrSrc = extractFunctionSource(appSrc, 'syncO2ThreadsHeaderInPlace');
  const bindOvSrc = extractFunctionSource(appSrc, 'bindOverviewEvents');
  const { doc } = createReconcilableMiniDom({ initialLocale: 'en', initialHtml: '<div id="threads-cards"></div>' });
  const sliceSandbox = {
    document: doc,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
    Promise,
  };
  vm.runInNewContext(
    `
    ${i18nSlice}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const ICONS = { chevronRight: '>', branch: 'b' };
    let sortMode = 'priority';
    let threadsSectionCollapsed = false;
    let tasksCardCollapsed = true;
    const threadOpenState = new Map();
    const collapsedTaskIds = new Set();
    let ungroupedTasksCollapsed = false;
    const renderO2ThreadCard = (th) => '<div class="o2-th">' + esc(th.title) + '</div>';
    ${renderSecSrc}
    ${syncHdrSrc}
    ${bindOvSrc}
    this.api = { renderO2ThreadsSection, syncO2ThreadsHeaderInPlace, bindOverviewEvents };
    `,
    sliceSandbox,
  );
  const cardsEl = doc.getElementById('threads-cards');
  const html = sliceSandbox.api.renderO2ThreadsSection([], [], [{ threadId: 't-1', title: 'One', bucket: 'idle' }], [
    { threadId: 't-1', title: 'One', bucket: 'idle' },
  ]);
  cardsEl.innerHTML = html;
  sliceSandbox.api.syncO2ThreadsHeaderInPlace(cardsEl, [{ threadId: 't-1', title: 'One', bucket: 'idle' }], null, null);
  sliceSandbox.api.bindOverviewEvents(cardsEl);
  cardsEl.querySelector('#btn-threads-toggle').click();
  cardsEl.querySelector('#btn-threads-bulk-fold').click();
  assert.ok(cardsEl.querySelector('#btn-threads-bulk-fold'), 'Slice sandbox rendered and clicked without ReferenceError');
});

test('Scenario 1 & 2: Grouped two-level bulk collapse/expand, archived drawer isolation (0 /api/tasks calls, keeps archived tab state), focus preservation, and time/duration refresh', async () => {
  const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const tasks = [
    {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      projectSeq: 1,
      title: 'Task Alpha',
      status: 'active',
      counts: { active: 2, archived: 2, total: 4 },
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
    {
      taskKey: 'tsk-002',
      localId: 'tsk-002',
      projectSeq: 2,
      title: 'Task Beta',
      status: 'active',
      counts: { active: 1, archived: 1, total: 2 },
      updatedAt: new Date(nowMs - 120_000).toISOString(),
    },
  ];
  const threads = [
    {
      threadId: 'pt-1',
      localId: 'thr-001',
      projectSeq: 1,
      taskId: 'tsk-001',
      title: 'Running Worker',
      status: 'RUNNING',
      bucket: 'working',
      runState: 'RUN_STATE_RUNNING',
      archived: false,
      duration: { completedMs: 5000, activeRunStartedAt: new Date(nowMs - 10_000).toISOString(), turns: 1 },
      updatedAt: new Date(nowMs - 60_000).toISOString(),
      createdAt: new Date(nowMs - 180_000).toISOString(),
    },
    {
      threadId: 'pt-2',
      localId: 'thr-002',
      projectSeq: 2,
      taskId: 'tsk-001',
      title: 'Idle Worker (default closed)',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
      createdAt: new Date(nowMs - 240_000).toISOString(),
    },
    {
      threadId: 'pt-3',
      localId: 'thr-003',
      projectSeq: 3,
      taskId: 'tsk-002',
      title: 'Waiting Worker',
      status: 'IDLE',
      bucket: 'waiting',
      waitingReason: 'review',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
      createdAt: new Date(nowMs - 240_000).toISOString(),
    },
    {
      threadId: 'pt-4',
      localId: 'thr-004',
      projectSeq: 4,
      taskId: '',
      title: 'Ungrouped Idle Worker',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
      createdAt: new Date(nowMs - 300_000).toISOString(),
    },
  ];
  let snap = makeSnap({ tasks, threads, nowMs, archivedTasksCount: 1 });
  const vmInst = await bootBulkFoldVm({ getSnap: () => snap });
  try {
    const { doc, hooks, fetchCalls } = vmInst;
    const cardsEl = doc.getElementById('threads-cards');
    const toggleBtn = cardsEl.querySelector('#btn-threads-toggle');
    const bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    const topEl = cardsEl.querySelector('#o2-overview-top');

    // Sibling layout check inside .o2-h-title (never nested inside #btn-threads-toggle)
    assert.ok(toggleBtn && bulkBtn);
    assert.equal(toggleBtn.contains(bulkBtn), false);
    assert.equal(bulkBtn.contains(toggleBtn), false);
    assert.equal(bulkBtn.parentNode, toggleBtn.parentNode);
    assert.equal(bulkBtn.parentNode.classList.contains('o2-h-title'), true);
    assert.equal(bulkBtn.hidden, false);
    assert.equal(bulkBtn.disabled, false);
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');
    assert.equal(bulkBtn.querySelector('.o2-bulk-fold-lbl').textContent, 'Collapse All');
    assert.equal(bulkBtn.title, hooks.I18N.en.threadsCollapseAllTip);
    assert.ok(bulkBtn.querySelector('.o2-bulk-fold-ico').innerHTML.includes('7 4 12 9 17 4'));

    // Pre-populate archived drawer state: one active task's drawer & one archived-tab task's drawer
    hooks.addExpandedArchivedTaskKey('tsk-001', {
      stamp: 'dig:1',
      loaded: true,
      loading: false,
      error: '',
      task: { taskKey: 'tsk-001', threads: [] },
    });
    hooks.addExpandedArchivedTaskKey('tsk-arch-1', {
      stamp: 'dig:1',
      loaded: true,
      loading: false,
      error: '',
      task: { taskKey: 'tsk-arch-1', threads: [] },
    });

    const initialBoardState = hooks.getState();
    const initialBoardKey = initialBoardState.lastBoardKey;
    const initialTopKey = initialBoardState.lastOverviewTopRenderKey;
    const topWritesBefore = topEl._innerHTMLWrites;
    const callsCountBefore = fetchCalls.length;

    // Focus and click label child span inside #btn-threads-bulk-fold -> Collapse All
    bulkBtn.focus();
    assert.equal(doc.activeElement, bulkBtn);
    bulkBtn.querySelector('.o2-bulk-fold-lbl').click();

    const sCollapsed = hooks.getState();
    assert.equal(sCollapsed.lastBoardKey, initialBoardKey, 'Bulk collapse must not clear lastBoardKey');
    assert.equal(sCollapsed.lastOverviewTopRenderKey, initialTopKey, 'Bulk collapse must not clear lastOverviewTopRenderKey');
    assert.equal(sCollapsed.threadsSectionCollapsed, false, 'L0 section must remain expanded');
    assert.deepEqual(sCollapsed.collapsedTaskIds.sort(), ['tsk-001', 'tsk-002']);
    assert.equal(sCollapsed.ungroupedTasksCollapsed, true);
    assert.deepEqual(sCollapsed.threadOpenState, {
      'pt-1': false,
      'pt-2': false,
      'pt-3': false,
      'pt-4': false,
    });
    assert.equal(
      sCollapsed.expandedArchivedTaskThreadIds.includes('tsk-001'),
      false,
      'Active task archived drawer must be closed on bulk collapse',
    );
    assert.equal(
      sCollapsed.expandedArchivedTaskThreadIds.includes('tsk-arch-1'),
      true,
      'Archived-tab task drawer must NOT be cleared on bulk collapse',
    );
    assert.equal(sCollapsed.cachedTaskDetailKeys.includes('tsk-001'), true, 'Must preserve detail cache');
    assert.equal(sCollapsed.cachedTaskDetailKeys.includes('tsk-arch-1'), true);
    assert.equal(topEl._innerHTMLWrites, topWritesBefore, '#o2-overview-top must not be rewritten');

    // DOM checks for L1 + Ungrouped + L2
    for (const tkKey of ['tsk-001', 'tsk-002']) {
      const card = cardsEl.querySelector(`.pt-ctask-card[data-task-key="${tkKey}"]`);
      assert.equal(card.classList.contains('collapsed'), true);
      assert.equal(card.querySelector('.pt-ctask-body').hidden, true);
      assert.equal(card.querySelector('.pt-ctask-hdr').getAttribute('aria-expanded'), 'false');
    }
    const ungroupedEl = cardsEl.querySelector('#coord-tasks-ungrouped');
    assert.equal(ungroupedEl.classList.contains('collapsed'), true);
    assert.equal(ungroupedEl.querySelector('.pt-ctask-ungrouped-list').hidden, true);
    for (const thCard of cardsEl.querySelectorAll('.o2-th')) {
      assert.equal(thCard.classList.contains('open'), false);
    }

    // Button switched in-place to Expand All and kept focus
    const bulkAfterCollapse = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(bulkAfterCollapse, bulkBtn, 'Button element must be preserved in-place');
    assert.equal(doc.activeElement, bulkAfterCollapse, 'Focus must stay on bulk fold button');
    assert.equal(bulkAfterCollapse.getAttribute('data-fold-mode'), 'expand');
    assert.equal(bulkAfterCollapse.querySelector('.o2-bulk-fold-lbl').textContent, 'Expand All');
    assert.equal(bulkAfterCollapse.title, hooks.I18N.en.threadsExpandAllTip);
    assert.ok(bulkAfterCollapse.querySelector('.o2-bulk-fold-ico').innerHTML.includes('7 10 12 5 17 10'));

    // Advance time while collapsed, then click icon child to Expand All -> refreshes rel-ts & durations, ZERO /api/tasks requests!
    vmInst.advanceNow(180_000); // 1m -> 4m
    bulkAfterCollapse.querySelector('.o2-bulk-fold-ico').click();

    const sExpanded = hooks.getState();
    assert.equal(sExpanded.lastBoardKey, initialBoardKey, 'Bulk expand must not clear lastBoardKey');
    assert.equal(sExpanded.lastOverviewTopRenderKey, initialTopKey, 'Bulk expand must not clear lastOverviewTopRenderKey');
    assert.equal(topEl._innerHTMLWrites, topWritesBefore, '#o2-overview-top must not be rewritten on expand');
    assert.deepEqual(sExpanded.collapsedTaskIds, []);
    assert.equal(sExpanded.ungroupedTasksCollapsed, false);
    assert.deepEqual(sExpanded.threadOpenState, {
      'pt-1': true,
      'pt-2': true,
      'pt-3': true,
      'pt-4': true,
    });
    assert.equal(
      sExpanded.expandedArchivedTaskThreadIds.includes('tsk-001'),
      false,
      'Bulk expand must NEVER auto-open active task archived drawers',
    );
    assert.equal(
      sExpanded.expandedArchivedTaskThreadIds.includes('tsk-002'),
      false,
      'Bulk expand must NEVER auto-open tsk-002 archived drawer',
    );
    assert.equal(
      sExpanded.expandedArchivedTaskThreadIds.includes('tsk-arch-1'),
      true,
      'Archived-tab state remains untouched',
    );

    const newTaskFetches = fetchCalls.slice(callsCountBefore).filter((u) => u.startsWith('/api/tasks'));
    assert.equal(newTaskFetches.length, 0, 'Bulk expand must trigger ZERO /api/tasks requests');

    for (const tkKey of ['tsk-001', 'tsk-002']) {
      const card = cardsEl.querySelector(`.pt-ctask-card[data-task-key="${tkKey}"]`);
      assert.equal(card.classList.contains('collapsed'), false);
      assert.equal(card.querySelector('.pt-ctask-body').hidden, false);
      assert.equal(card.querySelector(`.pt-ctask-arch-sub`).classList.contains('collapsed'), true);
      assert.equal(card.querySelector(`.pt-ctask-arch-list`).hidden, true);
    }
    for (const thCard of cardsEl.querySelectorAll('.o2-th')) {
      assert.equal(thCard.classList.contains('open'), true, 'Even idle thread cards must open on Expand All');
      assert.equal(thCard.querySelector('.o2-fold-btn').getAttribute('aria-expanded'), 'true');
    }
    // Check relative time and live duration refreshed
    const relEls = cardsEl.querySelectorAll('#o2-threads-list [data-rel-ts]');
    assert.ok(relEls.length > 0 && relEls.every((el) => el.textContent === '4m'));
    const liveDurEl = cardsEl.querySelector('.o2-th[data-th-card="pt-1"] .o2-usage-duration .o2-usage-val');
    assert.ok(liveDurEl && liveDurEl.textContent.includes('3m'), `Expected live duration refreshed to ~3m, got ${liveDurEl?.textContent}`);

    assert.equal(doc.activeElement, bulkBtn);
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');
    assert.equal(bulkBtn.querySelector('.o2-bulk-fold-lbl').textContent, 'Collapse All');
  } finally {
    vmInst.cleanup();
  }
});

test('Scenario 3: Flat mode (0-task flat & grouped->flat switch) bulk collapse/expand and mode-switch derivation', async () => {
  const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const threads = [
    {
      threadId: 'pt-f1',
      localId: 'thr-011',
      projectSeq: 11,
      taskId: 'tsk-010',
      title: 'Working Flat',
      status: 'RUNNING',
      bucket: 'working',
      runState: 'RUN_STATE_RUNNING',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
    {
      threadId: 'pt-f2',
      localId: 'thr-012',
      projectSeq: 12,
      taskId: 'tsk-010',
      title: 'Idle Flat',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
  ];
  const tasks = [
    {
      taskKey: 'tsk-010',
      localId: 'tsk-010',
      projectSeq: 10,
      title: 'Background Task',
      status: 'active',
      counts: { active: 2, archived: 0, total: 2 },
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
  ];

  // Part A: 0-task natural flat mode
  let snap = makeSnap({ tasks: [], threads, nowMs });
  const vm0 = await bootBulkFoldVm({ getSnap: () => snap });
  try {
    const { doc, hooks } = vm0;
    const cardsEl = doc.getElementById('threads-cards');
    const bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');
    assert.equal(bulkBtn.title, hooks.I18N.en.threadsCollapseAllFlatTip);

    bulkBtn.click();
    assert.deepEqual(hooks.getState().threadOpenState, { 'pt-f1': false, 'pt-f2': false });
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');
    assert.equal(bulkBtn.title, hooks.I18N.en.threadsExpandAllFlatTip);

    bulkBtn.click();
    assert.deepEqual(hooks.getState().threadOpenState, { 'pt-f1': true, 'pt-f2': true });
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');
  } finally {
    vm0.cleanup();
  }

  // Part B: With tasks -> switch to flat, collapse all threads, then switch back to grouped
  snap = makeSnap({ tasks, threads, nowMs });
  const vm1 = await bootBulkFoldVm({ getSnap: () => snap });
  try {
    const { doc, hooks } = vm1;
    const cardsEl = doc.getElementById('threads-cards');
    hooks.setBoardGroupMode('flat');
    const bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(bulkBtn.title, hooks.I18N.en.threadsCollapseAllFlatTip);

    bulkBtn.click();
    assert.deepEqual(hooks.getState().threadOpenState, { 'pt-f1': false, 'pt-f2': false });
    assert.deepEqual(hooks.getState().collapsedTaskIds, [], 'Flat collapse must not mutate collapsedTaskIds');
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');

    // Switch back to grouped while tsk-010 is still open -> mode immediately becomes 'collapse'
    hooks.setBoardGroupMode('grouped');
    const bulkAfterMode = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(bulkAfterMode.getAttribute('data-fold-mode'), 'collapse');
    assert.equal(bulkAfterMode.title, hooks.I18N.en.threadsCollapseAllTip);
  } finally {
    vm1.cleanup();
  }
});

test('Scenario 4: Visual visibility state machine ignores stale Set keys and switches to Expand All when all L1 groups & ungrouped bucket are collapsed', async () => {
  const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const tasks = [
    {
      taskKey: 'tsk-live',
      localId: 'tsk-001',
      projectSeq: 1,
      title: 'Live Task',
      status: 'active',
      counts: { active: 1, archived: 0, total: 1 },
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
  ];
  const threads = [
    {
      threadId: 'pt-vis-1',
      localId: 'thr-001',
      projectSeq: 1,
      taskId: 'tsk-live',
      title: 'Working inside task',
      status: 'RUNNING',
      bucket: 'working',
      runState: 'RUN_STATE_RUNNING',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
    {
      threadId: 'pt-vis-2',
      localId: 'thr-002',
      projectSeq: 2,
      taskId: '',
      title: 'Ungrouped thread',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
  ];
  let snap = makeSnap({ tasks, threads, nowMs });
  const vmInst = await bootBulkFoldVm({ getSnap: () => snap });
  try {
    const { doc, hooks } = vmInst;
    const cardsEl = doc.getElementById('threads-cards');

    // Inject stale task key into collapsedTaskIds -> live task is still expanded so mode stays 'collapse'
    hooks.addCollapsedTaskKey('tsk-stale-archived');
    hooks.renderBoard(snap);
    const bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');

    // Manually collapse L1 task card AND ungrouped bucket while pt-vis-1 remains open in threadOpenState
    hooks.setThreadOpenState('pt-vis-1', true);
    cardsEl.querySelector('.pt-ctask-hdr[data-task-key="tsk-live"]').click();
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse', 'Ungrouped bucket is still visibly expanded');
    cardsEl.querySelector('.pt-ctask-ungrouped-toggle').click();

    // Now zero visible items on screen -> button MUST immediately flip to Expand All (no dead-lock!)
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');
    assert.equal(bulkBtn.querySelector('.o2-bulk-fold-lbl').textContent, 'Expand All');

    // Clicking Expand All opens L1, ungrouped, and every active thread
    bulkBtn.click();
    assert.equal(hooks.getState().collapsedTaskIds.includes('tsk-live'), false);
    assert.equal(hooks.getState().ungroupedTasksCollapsed, false);
    assert.deepEqual(hooks.getState().threadOpenState, { 'pt-vis-1': true, 'pt-vis-2': true });
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');
  } finally {
    vmInst.cleanup();
  }
});

test('Scenario 5: Individual task/ungrouped/thread toggles sync #btn-threads-bulk-fold in-place without rewriting list DOM', async () => {
  const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const tasks = [
    {
      taskKey: 'tsk-s1',
      localId: 'tsk-001',
      projectSeq: 1,
      title: 'Solo Task',
      status: 'active',
      counts: { active: 1, archived: 0, total: 1 },
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
  ];
  const threads = [
    {
      threadId: 'pt-s1',
      localId: 'thr-001',
      projectSeq: 1,
      taskId: 'tsk-s1',
      title: 'Task Thread',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
    {
      threadId: 'pt-s2',
      localId: 'thr-002',
      projectSeq: 2,
      taskId: '',
      title: 'Ungrouped Thread',
      status: 'IDLE',
      bucket: 'idle',
      runState: 'RUN_STATE_IDLE',
      archived: false,
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
  ];
  let snap = makeSnap({ tasks, threads, nowMs });
  const vmInst = await bootBulkFoldVm({ getSnap: () => snap });
  try {
    const { doc, hooks } = vmInst;
    const cardsEl = doc.getElementById('threads-cards');
    const listEl = cardsEl.querySelector('#o2-threads-list');
    const bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');

    // Grouped: collapse all -> expand single task -> collapse single task -> expand ungrouped -> collapse ungrouped
    bulkBtn.click();
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');
    const listWritesAfterBulk = listEl._innerHTMLWrites;

    cardsEl.querySelector('.pt-ctask-hdr[data-task-key="tsk-s1"]').click();
    assert.equal(listEl._innerHTMLWrites, listWritesAfterBulk);
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');
    assert.equal(bulkBtn.querySelector('.o2-bulk-fold-lbl').textContent, 'Collapse All');

    cardsEl.querySelector('.pt-ctask-hdr[data-task-key="tsk-s1"]').click();
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');

    cardsEl.querySelector('.pt-ctask-ungrouped-toggle').click();
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');

    cardsEl.querySelector('.pt-ctask-ungrouped-toggle').click();
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');
    assert.equal(listEl._innerHTMLWrites, listWritesAfterBulk, 'In-place toggles must not rewrite #o2-threads-list');

    // Flat mode: fold-th individual card toggles sync button in-place
    hooks.setBoardGroupMode('flat');
    const bulkFlat = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(bulkFlat.getAttribute('data-fold-mode'), 'expand', 'Both idle threads start closed');

    const foldBtn1 = cardsEl.querySelector('.o2-th[data-th-card="pt-s1"] .o2-fold-btn');
    foldBtn1.click();
    assert.equal(bulkFlat.getAttribute('data-fold-mode'), 'collapse');
    assert.equal(bulkFlat.querySelector('.o2-bulk-fold-lbl').textContent, 'Collapse All');

    foldBtn1.click();
    assert.equal(bulkFlat.getAttribute('data-fold-mode'), 'expand');
    assert.equal(bulkFlat.querySelector('.o2-bulk-fold-lbl').textContent, 'Expand All');
  } finally {
    vmInst.cleanup();
  }
});

test('Scenario 6: L0 section collapse hides/disables bulk button & blocks direct calls; 0-thread + 1-task edge states in grouped vs flat vs 0+0', async () => {
  const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const oneTask = [
    {
      taskKey: 'tsk-only',
      localId: 'tsk-001',
      projectSeq: 1,
      title: 'Zero Thread Task',
      status: 'active',
      counts: { active: 0, archived: 0, total: 0 },
      updatedAt: new Date(nowMs - 60_000).toISOString(),
    },
  ];
  let snap = makeSnap({ tasks: oneTask, threads: [], nowMs });
  const vmInst = await bootBulkFoldVm({ getSnap: () => snap });
  try {
    const { doc, hooks } = vmInst;
    const cardsEl = doc.getElementById('threads-cards');

    // 0 threads + 1 task in grouped mode: button visible & works (even across full cardsEl rebuild!)
    let bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.ok(bulkBtn);
    assert.equal(bulkBtn.hidden, false);
    assert.equal(bulkBtn.disabled, false);
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');

    bulkBtn.focus();
    bulkBtn.click();
    assert.deepEqual(hooks.getState().collapsedTaskIds, ['tsk-only']);
    bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(doc.activeElement, bulkBtn, 'Focus restores on live #btn-threads-bulk-fold even after 0-thread cardsEl rebuild');
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');

    // L0 toggle hides and disables bulk button; calling toggleAllThreadsFold() directly returns false
    cardsEl.querySelector('#btn-threads-toggle').click();
    assert.equal(hooks.getState().threadsSectionCollapsed, true);
    assert.equal(bulkBtn.hidden, true);
    assert.equal(bulkBtn.disabled, true);
    assert.equal(hooks.toggleAllThreadsFold(), false, 'Direct call while L0 collapsed must be blocked');
    assert.deepEqual(hooks.getState().collapsedTaskIds, ['tsk-only']);

    // Expand L0 -> bulk button reappears with exact synced state
    cardsEl.querySelector('#btn-threads-toggle').click();
    bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(hooks.getState().threadsSectionCollapsed, false);
    assert.equal(bulkBtn.hidden, false);
    assert.equal(bulkBtn.disabled, false);
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');

    // 0 threads + 1 task in flat mode -> hasTargets is false -> hidden & disabled
    hooks.setBoardGroupMode('flat');
    bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(bulkBtn.hidden, true);
    assert.equal(bulkBtn.disabled, true);
    assert.equal(hooks.toggleAllThreadsFold(), false);

    // 0 threads + 0 tasks -> empty board renders no bulk button
    snap = makeSnap({ tasks: [], threads: [], nowMs });
    await hooks.refreshBoard(true);
    assert.equal(cardsEl.querySelector('#btn-threads-bulk-fold'), null);
    assert.ok(cardsEl.querySelector('.empty'));
  } finally {
    vmInst.cleanup();
  }
});

test('Scenario 7 & 8: Polling reconciliation keeps SVG/mode stable without rewriting SVG on same mode, cross-workspace resets cleanly, and 3-locale applyLocale updates text/tips even while L0 collapsed', async () => {
  const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const task1 = {
    taskKey: 'tsk-p1',
    localId: 'tsk-001',
    projectSeq: 1,
    title: 'Poll Task One',
    status: 'active',
    counts: { active: 1, archived: 0, total: 1 },
    updatedAt: new Date(nowMs - 60_000).toISOString(),
  };
  const th1 = {
    threadId: 'pt-p1',
    localId: 'thr-001',
    projectSeq: 1,
    taskId: 'tsk-p1',
    title: 'Initial Title',
    status: 'RUNNING',
    bucket: 'working',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    updatedAt: new Date(nowMs - 60_000).toISOString(),
  };

  let snap = makeSnap({ scopeKey: '/repo-alpha', projectId: 'proj-a', tasks: [task1], threads: [th1], nowMs });
  const vmInst = await bootBulkFoldVm({ getSnap: () => snap, initialWorkspace: '/repo-alpha', initialLocale: 'en' });
  try {
    const { doc, hooks } = vmInst;
    const cardsEl = doc.getElementById('threads-cards');
    const bulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    const icoSpan = bulkBtn.querySelector('.o2-bulk-fold-ico');
    const svgNodeBefore = icoSpan.children[0];
    assert.ok(svgNodeBefore && svgNodeBefore.tagName === 'SVG');

    // Poll updates thread title while mode remains 'collapse' -> SVG node must NOT be replaced!
    snap = makeSnap({
      scopeKey: '/repo-alpha',
      projectId: 'proj-a',
      tasks: [task1],
      threads: [{ ...th1, title: 'Updated Title Via Poll' }],
      nowMs,
    });
    await hooks.refreshBoard(true);
    assert.equal(cardsEl.querySelector('.o2-tht b').textContent, 'Updated Title Via Poll');
    assert.equal(icoSpan.children[0], svgNodeBefore, 'Unchanged fold mode must not rewrite .o2-bulk-fold-ico innerHTML');

    // Collapse all, then poll introduces a NEW expanded task tsk-p2 -> mode smoothly switches to 'collapse'
    bulkBtn.click();
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'expand');
    const task2 = {
      taskKey: 'tsk-p2',
      localId: 'tsk-002',
      projectSeq: 2,
      title: 'Poll Task Two',
      status: 'active',
      counts: { active: 0, archived: 0, total: 0 },
      updatedAt: new Date(nowMs - 30_000).toISOString(),
    };
    snap = makeSnap({ scopeKey: '/repo-alpha', projectId: 'proj-a', tasks: [task1, task2], threads: [th1], nowMs });
    await hooks.refreshBoard(true);
    assert.equal(bulkBtn.getAttribute('data-fold-mode'), 'collapse');

    // 3-locale applyLocale while L0 is collapsed updates hidden button text/tips cleanly
    cardsEl.querySelector('#btn-threads-toggle').click();
    assert.equal(bulkBtn.hidden, true);
    for (const [loc, expLbl, expTipKey] of [
      ['zh-CN', '全部折叠', 'threadsCollapseAllTip'],
      ['zh-TW', '全部收起', 'threadsCollapseAllTip'],
      ['en', 'Collapse All', 'threadsCollapseAllTip'],
    ]) {
      snap = { ...snap, locale: loc };
      hooks.applyLocale(loc);
      assert.equal(bulkBtn.hidden, true);
      assert.equal(bulkBtn.querySelector('.o2-bulk-fold-lbl').textContent, expLbl);
      assert.equal(bulkBtn.title, hooks.I18N[loc][expTipKey]);
      assert.equal(bulkBtn.getAttribute('aria-label'), hooks.I18N[loc][expTipKey]);
    }
    cardsEl.querySelector('#btn-threads-toggle').click();
    assert.equal(bulkBtn.hidden, false);

    // Collapse all in /repo-alpha, then switch workspace to /repo-beta -> state resets cleanly!
    bulkBtn.click();
    assert.deepEqual(hooks.getState().collapsedTaskIds, ['tsk-p1', 'tsk-p2']);

    snap = makeSnap({
      scopeKey: '/repo-beta',
      projectId: 'proj-b',
      tasks: [
        {
          taskKey: 'tsk-b1',
          localId: 'tsk-001',
          projectSeq: 1,
          title: 'Beta Task',
          status: 'active',
          counts: { active: 1, archived: 0, total: 1 },
          updatedAt: new Date(nowMs - 60_000).toISOString(),
        },
      ],
      threads: [
        {
          threadId: 'pt-b1',
          localId: 'thr-001',
          projectSeq: 1,
          taskId: 'tsk-b1',
          title: 'Beta Worker',
          status: 'RUNNING',
          bucket: 'working',
          runState: 'RUN_STATE_RUNNING',
          archived: false,
          updatedAt: new Date(nowMs - 60_000).toISOString(),
        },
      ],
      nowMs,
    });
    await vmInst.triggerWorkspaceChange('/repo-beta');
    const betaState = hooks.getState();
    assert.deepEqual(betaState.collapsedTaskIds, []);
    assert.equal(betaState.ungroupedTasksCollapsed, false);
    assert.deepEqual(betaState.threadOpenState, {});
    const betaBulkBtn = cardsEl.querySelector('#btn-threads-bulk-fold');
    assert.equal(betaBulkBtn.getAttribute('data-fold-mode'), 'collapse');
    assert.equal(betaBulkBtn.hidden, false);
  } finally {
    vmInst.cleanup();
  }
});
