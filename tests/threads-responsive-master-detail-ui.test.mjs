import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const INDEX_HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function extractConstObject(src, declPrefix) {
  const idx = src.indexOf(declPrefix);
  assert.ok(idx >= 0, `Missing declaration: ${declPrefix}`);
  const start = src.indexOf('{', idx);
  assert.ok(start >= 0, `Missing opening brace for: ${declPrefix}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTmpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];
  for (let i = start; i < src.length; i += 1) {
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
        return vm.runInNewContext(`(${src.slice(start, i + 1)})`);
      }
    }
  }
  throw new Error(`Unbalanced object literal: ${declPrefix}`);
}

/**
 * Reconcilable MiniDOM with ResizeObserver width measurement, selection/focus tracking,
 * HTMLCollection/NodeList/NamedNodeMap views, SVG className protection, and bubbling events.
 */
function createResponsiveMiniDom({
  initialLocale = 'en',
  initialHtml = '',
  initialWidth = 420,
} = {}) {
  const elementsById = new Map();
  let parseFragment = null;
  let currentContainerWidth = initialWidth;
  const scrollCalls = [];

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
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this._hidden = false;
      this._disabled = false;
      this._open = false;
      this.checked = false;
      this.style = {};
      this._title = '';
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 260;
      this._listeners = [];
      this._innerHTMLWrites = 0;
      this._lastRawHtml = '';
    }

    get clientWidth() {
      return currentContainerWidth;
    }
    get offsetWidth() {
      return currentContainerWidth;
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

    setSelectionRange(start, end) {
      this.selectionStart = Number(start) || 0;
      this.selectionEnd = Number(end ?? start) || 0;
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
      if (VOID_TAGS.has(tag)) return openTag;
      const inner =
        this._children.length > 0 ? this._children.map((c) => c.outerHTML).join('') : this._textContent;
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
      return ev;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
    }
    scrollIntoView(opts) {
      scrollCalls.push({ el: this, id: this.id, cls: this._className, opts });
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, width: currentContainerWidth, height: 24, right: currentContainerWidth, bottom: 24 };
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

  return {
    doc,
    MiniElement,
    scrollCalls,
    setWidth: (w) => {
      currentContainerWidth = w;
    },
    getWidth: () => currentContainerWidth,
  };
}

async function bootResponsiveVm({
  getSnap,
  initialWorkspace = '/repo-resp',
  initialLocale = 'en',
  initialWidth = 420,
  initialStorage = {},
  onTaskDetailFetch = null,
} = {}) {
  const htmlSrc = readLf(INDEX_HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const dom = createResponsiveMiniDom({ initialLocale, initialHtml: htmlSrc, initialWidth });
  const { doc } = dom;

  const baseNow = Date.now();
  let fakeNow = baseNow;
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
  const storageStore = new Map(Object.entries(initialStorage || {}));
  const fetchCalls = [];
  let nextIntervalId = 1;
  const activeIntervals = new Map();

  // Track ResizeObserver instances and observed targets
  const resizeObservers = [];
  class MockResizeObserver {
    constructor(callback) {
      this._cb = callback;
      this.observed = new Set();
      resizeObservers.push(this);
    }
    observe(target) {
      if (target) this.observed.add(target);
    }
    unobserve(target) {
      if (target) this.observed.delete(target);
    }
    disconnect() {
      this.observed.clear();
    }
    trigger(width, target = null) {
      dom.setWidth(width);
      const list = target ? [target] : [...this.observed];
      const entries = list.map((el) => ({ target: el, contentRect: { width } }));
      this._cb(entries, this);
    }
  }

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_RESP_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    COORD_TASK_DETAIL_ARCHIVED_PAGE_SIZE,\n` +
      `    THREADS_WIDE_LAYOUT_MIN_WIDTH,\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    applyLocale,\n` +
      `    switchBoardTab,\n` +
      `    setBoardGroupMode,\n` +
      `    focusOrPreviewDecisionThread,\n` +
      `    resetTasksUiState,\n` +
      `    loadCoordTaskDetail,\n` +
      `    toggleAllThreadsFold,\n` +
      `    computeThreadsBulkFoldState,\n` +
      `    applyThreadsLayoutWidth,\n` +
      `    syncThreadsLayoutObserver,\n` +
      `    handleThreadsLayoutResize,\n` +
      `    selectThreadsMasterTask,\n` +
      `    commitDetailArchivedQuery,\n` +
      `    setThreadsSectionCollapsed: (v) => { threadsSectionCollapsed = Boolean(v); },\n` +
      `    getState: () => ({\n` +
      `      curLocale,\n` +
      `      currentTab,\n` +
      `      activeScopeKey,\n` +
      `      boardGroupMode,\n` +
      `      threadsSectionCollapsed,\n` +
      `      threadsWideLayout,\n` +
      `      threadsLayoutMeasured,\n` +
      `      selectedMasterTaskKey,\n` +
      `      selectedDetailTab,\n` +
      `      detailArchivedQuery,\n` +
      `      detailArchivedImeComposing,\n` +
      `      detailArchivedVisibleLimit,\n` +
      `      archivedSortOrder,\n` +
      `      detailArchivedSortOrder,\n` +
      `      collapsedTaskIds: [...collapsedTaskIds],\n` +
      `      expandedArchivedTaskThreadIds: [...expandedArchivedTaskThreadIds],\n` +
      `      cachedTaskDetailKeys: [...cachedTaskDetailByKey.keys()],\n` +
      `      threadOpenState: Object.fromEntries(threadOpenState.entries()),\n` +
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
    if (url.startsWith('/api/archived_threads')) {
      const archList = Array.isArray(snap.archivedThreads) ? snap.archivedThreads : [];
      return makeRes({
        ok: true,
        scopeKey: snap.scopeKey,
        archivedThreads: archList,
        archivedCount: Number.isFinite(Number(snap.archivedCount)) ? Number(snap.archivedCount) : archList.length,
        archivedDigest: snap.archivedDigest || 'arch-digest',
        serverInfo: snap.serverInfo,
      });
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
    if (url.startsWith('/api/claude_probe')) {
      return makeRes({ ok: true, installed: false, serverInfo: snap.serverInfo });
    }
    return makeRes({ ok: true, serverInfo: snap.serverInfo });
  };

  const windowObj = {
    innerWidth: initialWidth,
    innerHeight: 800,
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
      getConversationId: async () => 'conv-coord-resp',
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
    ResizeObserver: MockResizeObserver,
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
  const rawHooks = sandbox.__PT_RESP_HOOKS;
  const hooks = {
    ...rawHooks,
    getState: () => JSON.parse(JSON.stringify(rawHooks.getState())),
  };
  await hooks.startPromise;

  return {
    doc,
    dom,
    hooks,
    fetchCalls,
    storageStore,
    resizeObservers,
    triggerResize: (width) => {
      dom.setWidth(width);
      windowObj.innerWidth = width;
      for (const ro of resizeObservers) {
        if (ro.observed.size > 0) ro.trigger(width);
      }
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

function makeThread({
  id,
  seq = 1,
  taskId = '',
  title = '',
  bucket = 'idle',
  waitingReason = '',
  archived = false,
  branch = '',
  toolTick = 1,
  baseMs = Date.now(),
} = {}) {
  const isWorking = bucket === 'working';
  const iso = new Date(baseMs - seq * 60_000).toISOString();
  return {
    threadId: id,
    localId: id,
    displayId: id,
    projectSeq: seq,
    taskId,
    taskLocalId: taskId,
    title: title || `Thread ${id}`,
    status: archived ? 'ARCHIVED' : isWorking ? 'RUNNING' : 'IDLE',
    bucket: archived ? 'idle' : bucket,
    waitingReason,
    runState: isWorking ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
    branch: branch || (taskId ? `thread/${id}-${taskId}` : `thread/${id}`),
    activeTool: isWorking ? (toolTick % 2 === 1 ? 'read_file' : 'run_command') : '',
    activeToolObj: isWorking
      ? {
          category: toolTick % 2 === 1 ? 'read' : 'cmd',
          target: `src/file-${toolTick}.mjs`,
        }
      : null,
    stepsProgress: { done: toolTick, total: 5 },
    toolStepCount: 3 + toolTick,
    archived,
    updatedAt: iso,
    createdAt: iso,
    duration: isWorking
      ? { completedMs: 1000 * toolTick, activeRunStartedAt: iso, turns: 1 }
      : { completedMs: 4000, turns: 1 },
  };
}

function makeTask({
  key,
  title,
  status = 'active',
  active = 0,
  archived = 0,
  roadmapDone = 0,
  roadmapTotal = 0,
  summary = '',
  labels = [],
  updatedOffsetMs = 0,
  baseMs = Date.now(),
} = {}) {
  return {
    taskKey: key,
    localId: key,
    id: key,
    title,
    status,
    summary,
    labels,
    counts: { active, archived, total: active + archived },
    roadmapSummary: roadmapTotal > 0 ? { done: roadmapDone, total: roadmapTotal } : null,
    updatedAt: new Date(baseMs - updatedOffsetMs).toISOString(),
  };
}

function makeSnap({
  scopeKey = '/repo-resp',
  projectId = 'proj-resp',
  locale = 'en',
  tasks = [],
  threads = [],
  decisions = [],
  tasksDigest = '',
  archivedTasksCount = 0,
} = {}) {
  const autoDigest =
    tasksDigest ||
    `dig:${scopeKey}:${tasks.map((tk) => `${tk.taskKey}:${tk.status}:${tk.counts?.active || 0}:${tk.counts?.archived || 0}:${tk.updatedAt || ''}`).join('|')}`;
  return {
    ok: true,
    scopeKey,
    scopeKind: 'workspace',
    projectId,
    workspacePath: scopeKey,
    workspaceName: scopeKey.split('/').pop() || 'repo',
    hasGitRepo: true,
    locale,
    coordinator: { conversationId: 'conv-coord-resp', title: '[Coordinator] Resp', runState: 'RUN_STATE_IDLE' },
    threads,
    tasks,
    tasksDigest: autoDigest,
    archivedTasksCount,
    archivedCount: 0,
    decisions,
    serverInfo: {
      startedVersion: '2.8.0-rc.5',
      diskVersion: '2.8.0-rc.5',
      apiRevision: 38,
      capabilities: [
        'compact_state_payload',
        'coordinator_tasks',
        'coordinator_task_dossier',
        'coordinator_task_labels',
        'batch_archive_worktrees',
        'thread_duration',
        'thread_unarchive',
        'decision_custom_reply',
      ],
    },
  };
}

test('1. Narrow (<640px) Scheme C: status lane bucketing (blocked/active/completed, omits empty lanes) & two-level keyed DOM reconciliation', async () => {
  const baseMs = Date.now();
  let curSnap = makeSnap({
    tasks: [
      makeTask({ key: 'tsk-a1', title: 'Active Alpha', status: 'active', active: 1, baseMs }),
      makeTask({ key: 'tsk-c1', title: 'Completed Gamma', status: 'completed', active: 0, archived: 2, baseMs }),
      makeTask({ key: 'tsk-b1', title: 'Blocked Beta', status: 'blocked', active: 1, baseMs }),
      makeTask({ key: 'tsk-a2', title: 'Active Delta', status: 'active', active: 0, baseMs }),
    ],
    threads: [
      makeThread({ id: 'thr-a1', seq: 1, taskId: 'tsk-a1', bucket: 'working', toolTick: 1, baseMs }),
      makeThread({ id: 'thr-b1', seq: 2, taskId: 'tsk-b1', bucket: 'waiting', waitingReason: 'error', baseMs }),
      makeThread({ id: 'thr-u1', seq: 3, taskId: '', bucket: 'idle', baseMs }),
    ],
  });

  const env = await bootResponsiveVm({ getSnap: () => curSnap, initialWidth: 420 });
  try {
    const { doc, hooks } = env;
    const state = hooks.getState();
    assert.equal(state.threadsWideLayout, false, '420px (<640px) must stay in narrow Scheme C layout');

    const groupsEl = doc.querySelector('#coord-tasks-groups');
    assert.ok(groupsEl, 'Narrow layout must render #coord-tasks-groups');
    assert.equal(groupsEl.getAttribute('data-threads-layout'), 'narrow');
    assert.equal(doc.querySelector('#coord-tasks-master-detail'), null, 'Narrow layout must not render wide master/detail');

    // Status lane headers appear in exact priority order: blocked -> active -> completed
    const laneHeaders = groupsEl.querySelectorAll('.pt-ctask-lane-hdr');
    assert.deepEqual(
      laneHeaders.map((h) => h.getAttribute('data-lane')),
      ['blocked', 'active', 'completed'],
    );
    assert.deepEqual(
      laneHeaders.map((h) => h.querySelector('.pt-ctask-lane-count')?.textContent),
      ['1', '2', '1'],
    );

    // Every .pt-ctask-card stays a direct child of #coord-tasks-groups in lane order
    const directChildren = [...groupsEl.children];
    const directTaskCards = directChildren.filter((el) => el.classList.contains('pt-ctask-card'));
    assert.deepEqual(
      directTaskCards.map((c) => c.getAttribute('data-task-key')),
      ['tsk-b1', 'tsk-a1', 'tsk-a2', 'tsk-c1'],
    );

    // Ungrouped bucket renders below groups
    assert.ok(doc.querySelector('#coord-tasks-ungrouped .o2-th[data-th-card="thr-u1"]'));

    // Capture exact DOM node references for two-level keyed reconciliation check
    const activeLaneHdrBefore = groupsEl.querySelector('.pt-ctask-lane-hdr[data-lane="active"]');
    const taskCardBefore = groupsEl.querySelector('.pt-ctask-card[data-task-key="tsk-a1"]');
    const threadCardBefore = taskCardBefore.querySelector('.o2-th[data-th-card="thr-a1"]');
    assert.ok(activeLaneHdrBefore && taskCardBefore && threadCardBefore);

    // Poll update: mutate thread tool step + task updatedAt
    curSnap = makeSnap({
      tasks: [
        makeTask({ key: 'tsk-a1', title: 'Active Alpha', status: 'active', active: 1, updatedOffsetMs: -5000, baseMs }),
        makeTask({ key: 'tsk-c1', title: 'Completed Gamma', status: 'completed', active: 0, archived: 2, baseMs }),
        makeTask({ key: 'tsk-b1', title: 'Blocked Beta', status: 'blocked', active: 1, baseMs }),
        makeTask({ key: 'tsk-a2', title: 'Active Delta', status: 'active', active: 0, baseMs }),
      ],
      threads: [
        makeThread({ id: 'thr-a1', seq: 1, taskId: 'tsk-a1', bucket: 'working', toolTick: 2, baseMs }),
        makeThread({ id: 'thr-b1', seq: 2, taskId: 'tsk-b1', bucket: 'waiting', waitingReason: 'error', baseMs }),
        makeThread({ id: 'thr-u1', seq: 3, taskId: '', bucket: 'idle', baseMs }),
      ],
    });
    await hooks.refreshBoard(false);

    assert.strictEqual(
      doc.querySelector('.pt-ctask-lane-hdr[data-lane="active"]'),
      activeLaneHdrBefore,
      'Lane header DOM reference must be preserved across polling reconciliation',
    );
    assert.strictEqual(
      doc.querySelector('.pt-ctask-card[data-task-key="tsk-a1"]'),
      taskCardBefore,
      '.pt-ctask-card DOM reference must be preserved across polling reconciliation',
    );
    assert.strictEqual(
      doc.querySelector('.o2-th[data-th-card="thr-a1"]'),
      threadCardBefore,
      '.o2-th DOM reference must be preserved across polling reconciliation',
    );

    // Empty lanes must not be rendered when only active tasks remain
    curSnap = makeSnap({
      tasks: [makeTask({ key: 'tsk-a1', title: 'Active Alpha', status: 'active', active: 1, updatedOffsetMs: -8000, baseMs })],
      threads: [makeThread({ id: 'thr-a1', seq: 1, taskId: 'tsk-a1', bucket: 'working', toolTick: 3, baseMs })],
    });
    await hooks.refreshBoard(false);

    const remainingLanes = doc.querySelectorAll('#coord-tasks-groups .pt-ctask-lane-hdr');
    assert.deepEqual(
      remainingLanes.map((h) => h.getAttribute('data-lane')),
      ['active'],
      'Empty blocked & completed lanes must be omitted',
    );
    assert.strictEqual(
      doc.querySelector('.pt-ctask-card[data-task-key="tsk-a1"]'),
      taskCardBefore,
      'Surviving .pt-ctask-card keeps exact DOM reference when sibling lanes disappear',
    );
    assert.strictEqual(
      doc.querySelector('.o2-th[data-th-card="thr-a1"]'),
      threadCardBefore,
      'Surviving .o2-th keeps exact DOM reference when sibling lanes disappear',
    );
  } finally {
    env.cleanup();
  }
});

test('2. Wide (>=640px) Scheme D: master-detail split, single-source .o2-th, left directory + ungrouped item, 4-slot right detail & wide bulk fold', async () => {
  const baseMs = Date.now();
  let curSnap = makeSnap({
    tasks: [
      makeTask({ key: 'tsk-b1', title: 'Blocked Gateway', status: 'blocked', active: 1, roadmapDone: 1, roadmapTotal: 4, baseMs }),
      makeTask({ key: 'tsk-a1', title: 'Active UI Workbench', status: 'active', active: 2, archived: 4, roadmapDone: 2, roadmapTotal: 3, summary: 'Scheme C+D', baseMs }),
      makeTask({ key: 'tsk-c1', title: 'Completed Migration', status: 'completed', active: 0, archived: 2, roadmapDone: 3, roadmapTotal: 3, baseMs }),
    ],
    threads: [
      makeThread({ id: 'thr-b1', seq: 1, taskId: 'tsk-b1', bucket: 'waiting', waitingReason: 'error', baseMs }),
      makeThread({ id: 'thr-a1', seq: 2, taskId: 'tsk-a1', bucket: 'working', toolTick: 1, baseMs }),
      makeThread({ id: 'thr-a2', seq: 3, taskId: 'tsk-a1', bucket: 'idle', baseMs }),
      makeThread({ id: 'thr-u1', seq: 4, taskId: '', bucket: 'idle', baseMs }),
    ],
  });

  const env = await bootResponsiveVm({ getSnap: () => curSnap, initialWidth: 780 });
  try {
    const { doc, hooks } = env;
    assert.equal(hooks.getState().threadsWideLayout, true, '780px (>=640px) must enter wide Scheme D layout');

    const rootEl = doc.querySelector('#coord-tasks-master-detail');
    assert.ok(rootEl, 'Wide layout must render #coord-tasks-master-detail');
    assert.equal(rootEl.getAttribute('data-threads-layout'), 'wide');
    assert.equal(doc.querySelector('#coord-tasks-groups'), null, 'Wide layout must not render narrow #coord-tasks-groups');

    // Left master directory has blocked/active/completed lanes + ungrouped directory item
    const masterEl = rootEl.querySelector('#coord-tasks-master.pt-threads-master');
    assert.ok(masterEl, 'Left master nav must be rendered');
    assert.deepEqual(
      masterEl.querySelectorAll('.pt-ctask-master-lane').map((l) => l.getAttribute('data-lane')),
      ['blocked', 'active', 'completed'],
    );
    const ungroupedMasterBtn = masterEl.querySelector('#coord-tasks-ungrouped.pt-ctask-master-item[data-task-key="__ungrouped__"]');
    assert.ok(ungroupedMasterBtn, 'Ungrouped active threads must appear as a master directory item');

    // Hot task (tsk-b1 with waiting/error thread) is auto-selected in master pane
    const selectedItem = masterEl.querySelector('.pt-ctask-master-item.is-selected');
    assert.equal(selectedItem?.getAttribute('data-task-key'), 'tsk-b1');
    assert.equal(selectedItem?.getAttribute('aria-current'), 'true');
    assert.ok(selectedItem.querySelector('.pt-ctask-master-alert.is-error'), 'Error task shows alert indicator');

    // Right detail pane renders 4 keyed slots
    const detailPane = rootEl.querySelector('#coord-tasks-detail-pane.pt-threads-detail');
    assert.ok(detailPane);
    assert.deepEqual(
      [...detailPane.children].map((c) => c.getAttribute('data-detail-slot')),
      ['hdr', 'tabs', 'arch-toolbar', 'body'],
    );
    assert.equal(detailPane.querySelector('[data-detail-slot="arch-toolbar"]').hidden, true);

    // Single-source .o2-th invariant: ONLY selected task's active threads exist in DOM (no duplicates in master)
    const cardsEl = doc.getElementById('threads-cards');
    assert.equal(masterEl.querySelectorAll('.o2-th').length, 0, 'Master pane must never duplicate .o2-th cards');
    assert.deepEqual(
      cardsEl.querySelectorAll('.o2-th').map((el) => el.getAttribute('data-th-card')),
      ['thr-b1'],
      'Only selected task active .o2-th cards render in DOM',
    );

    // Select tsk-a1 in master list -> detail switches cleanly to its 2 active threads
    const masterA1 = masterEl.querySelector('.pt-ctask-master-item[data-task-key="tsk-a1"]');
    assert.ok(masterA1);
    masterA1.click();
    assert.equal(hooks.getState().selectedMasterTaskKey, 'tsk-a1');
    assert.equal(masterA1.classList.contains('is-selected'), true);
    assert.deepEqual(
      cardsEl.querySelectorAll('.o2-th').map((el) => el.getAttribute('data-th-card')),
      ['thr-a1', 'thr-a2'],
    );

    // Polling reconciliation keeps master-detail root, detail pane, master item & .o2-th references intact
    const thrA1Before = cardsEl.querySelector('.o2-th[data-th-card="thr-a1"]');
    curSnap = makeSnap({
      tasks: [
        makeTask({ key: 'tsk-b1', title: 'Blocked Gateway', status: 'blocked', active: 1, roadmapDone: 1, roadmapTotal: 4, baseMs }),
        makeTask({ key: 'tsk-a1', title: 'Active UI Workbench', status: 'active', active: 2, archived: 4, roadmapDone: 2, roadmapTotal: 3, summary: 'Scheme C+D', updatedOffsetMs: -4000, baseMs }),
        makeTask({ key: 'tsk-c1', title: 'Completed Migration', status: 'completed', active: 0, archived: 2, roadmapDone: 3, roadmapTotal: 3, baseMs }),
      ],
      threads: [
        makeThread({ id: 'thr-b1', seq: 1, taskId: 'tsk-b1', bucket: 'waiting', waitingReason: 'error', baseMs }),
        makeThread({ id: 'thr-a1', seq: 2, taskId: 'tsk-a1', bucket: 'working', toolTick: 2, baseMs }),
        makeThread({ id: 'thr-a2', seq: 3, taskId: 'tsk-a1', bucket: 'idle', baseMs }),
        makeThread({ id: 'thr-u1', seq: 4, taskId: '', bucket: 'idle', baseMs }),
      ],
    });
    await hooks.refreshBoard(false);
    assert.strictEqual(doc.querySelector('#coord-tasks-master-detail'), rootEl);
    assert.strictEqual(doc.querySelector('#coord-tasks-detail-pane'), detailPane);
    assert.strictEqual(doc.querySelector('.o2-th[data-th-card="thr-a1"]'), thrA1Before);

    // Wide bulk fold operates ONLY on the right-pane active thread cards without populating collapsedTaskIds
    const bulkBtn = doc.getElementById('btn-threads-bulk-fold');
    assert.ok(bulkBtn && !bulkBtn.hidden);
    assert.equal(bulkBtn.dataset.foldMode, 'collapse');
    bulkBtn.click();
    assert.equal(hooks.getState().collapsedTaskIds.length, 0, 'Wide bulk fold must not collapse narrow task cards');
    assert.equal(hooks.getState().threadOpenState['thr-a1'], false);
    assert.equal(hooks.getState().threadOpenState['thr-a2'], false);
    assert.equal(doc.getElementById('btn-threads-bulk-fold').dataset.foldMode, 'expand');

    // Click ungrouped directory item -> right pane renders ungrouped active thread without tabs/arch-toolbar
    doc.querySelector('#coord-tasks-ungrouped').click();
    assert.equal(hooks.getState().selectedMasterTaskKey, '__ungrouped__');
    const ungroupedDetail = doc.querySelector('#coord-tasks-detail-pane');
    assert.equal(ungroupedDetail.classList.contains('is-ungrouped'), true);
    assert.equal(ungroupedDetail.querySelector('[data-detail-slot="tabs"]'), null);
    assert.equal(ungroupedDetail.querySelector('[data-detail-slot="arch-toolbar"]'), null);
    assert.deepEqual(
      cardsEl.querySelectorAll('.o2-th').map((el) => el.getAttribute('data-th-card')),
      ['thr-u1'],
    );
  } finally {
    env.cleanup();
  }
});

test('3. Wide right-pane two-tab workbench: on-demand archived load without polluting expandedArchivedTaskThreadIds, input focus/IME preservation, 20-item pagination & Show More', async () => {
  const baseMs = Date.now();
  const archived25 = [];
  for (let i = 1; i <= 25; i += 1) {
    archived25.push(
      makeThread({
        id: `thr-arch-${String(i).padStart(2, '0')}`,
        seq: 100 + i,
        taskId: 'tsk-a1',
        title: i <= 3 ? `Bugfix Alpha #${i}` : `Routine Refactor #${i}`,
        branch: i === 2 ? 'thread/fix-alpha-special' : `thread/arch-${i}`,
        archived: true,
        baseMs,
      }),
    );
  }

  let curSnap = makeSnap({
    tasks: [
      makeTask({ key: 'tsk-a1', title: 'Workbench Task', status: 'active', active: 1, archived: 25, baseMs }),
    ],
    threads: [
      makeThread({ id: 'thr-a1', seq: 1, taskId: 'tsk-a1', bucket: 'working', toolTick: 1, baseMs }),
    ],
  });

  const detailFetchUrls = [];
  const env = await bootResponsiveVm({
    getSnap: () => curSnap,
    initialWidth: 820,
    onTaskDetailFetch: (url, snap) => {
      detailFetchUrls.push(url);
      return {
        ok: true,
        task: {
          ...snap.tasks[0],
          threads: [snap.threads[0], ...archived25],
        },
        serverInfo: snap.serverInfo,
      };
    },
  });

  try {
    const { doc, hooks } = env;
    assert.equal(hooks.COORD_TASK_DETAIL_ARCHIVED_PAGE_SIZE, 20);
    assert.equal(detailFetchUrls.length, 0, 'Active tab must NOT eagerly fetch /api/tasks detail');

    const activeTabBtn = doc.querySelector('#coord-task-detail-tab-active');
    const archTabBtn = doc.querySelector('#coord-task-detail-tab-archived');
    assert.equal(activeTabBtn.getAttribute('aria-selected'), 'true');
    assert.equal(archTabBtn.getAttribute('aria-selected'), 'false');
    assert.match(activeTabBtn.textContent, /1/);
    assert.match(archTabBtn.textContent, /25/);

    // Switch to Archived linked threads tab -> triggers on-demand loadCoordTaskDetail WITHOUT touching expandedArchivedTaskThreadIds
    archTabBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(hooks.getState().selectedDetailTab, 'archived');
    assert.equal(detailFetchUrls.length, 1, 'Switching to archived tab fetches /api/tasks detail on demand once');
    assert.match(detailFetchUrls[0], /taskId=tsk-a1/);
    assert.deepEqual(
      hooks.getState().expandedArchivedTaskThreadIds,
      [],
      'Wide archived detail tab must NEVER pollute narrow expandedArchivedTaskThreadIds',
    );
    assert.equal(
      doc.querySelector('[data-detail-slot="arch-toolbar"]').hidden,
      false,
      'Archived search toolbar becomes visible on archived tab',
    );

    // First page shows exactly 20 archived rows + Show More button for remaining 5
    const detailBody = doc.querySelector('#coord-task-detail-body');
    assert.equal(detailBody.querySelectorAll('.pt-ctask-detail-arch-list .qrow').length, 20);
    const moreBtn = detailBody.querySelector('.pt-ctask-detail-arch-more');
    assert.ok(moreBtn, 'Expected Show More button when >20 archived threads exist');
    assert.match(moreBtn.textContent, /5/);

    // Click Show More -> expands to all 25 rows and hides Show More button
    moreBtn.click();
    assert.equal(detailBody.querySelectorAll('.pt-ctask-detail-arch-list .qrow').length, 25);
    assert.equal(detailBody.querySelector('.pt-ctask-detail-arch-more'), null);

    // Local search filter preserves exact <input> node, focus & caret across filtering and polling!
    const archInput = doc.querySelector('input.pt-ctask-detail-arch-input');
    assert.ok(archInput);
    archInput.focus();
    archInput.value = 'Bugfix';
    archInput.setSelectionRange(6, 6);
    archInput.dispatchEvent({ type: 'input', bubbles: true, isComposing: false });
    await new Promise((r) => setTimeout(r, 230));

    assert.strictEqual(
      doc.querySelector('input.pt-ctask-detail-arch-input'),
      archInput,
      'Filtering archived threads must NEVER rebuild the <input> node',
    );
    assert.strictEqual(doc.activeElement, archInput, 'Focus must remain on the search <input>');
    assert.equal(
      doc.querySelectorAll('#coord-task-detail-body .pt-ctask-detail-arch-list .qrow').length,
      3,
      'Only the 3 Bugfix Alpha archived threads match',
    );
    assert.equal(doc.querySelector('.pt-ctask-detail-arch-clear').hidden, false);

    // Polling update + IME composition guard: <input> stays identical and IME input does not commit prematurely
    archInput.dispatchEvent({ type: 'compositionstart', bubbles: true });
    archInput.value = 'Bugfix中';
    archInput.dispatchEvent({ type: 'input', bubbles: true, isComposing: true });

    curSnap = makeSnap({
      tasks: [
        makeTask({ key: 'tsk-a1', title: 'Workbench Task', status: 'active', active: 1, archived: 25, updatedOffsetMs: -2000, baseMs }),
      ],
      threads: [
        makeThread({ id: 'thr-a1', seq: 1, taskId: 'tsk-a1', bucket: 'working', toolTick: 2, baseMs }),
      ],
    });
    await hooks.refreshBoard(false);

    assert.strictEqual(doc.querySelector('input.pt-ctask-detail-arch-input'), archInput);
    assert.strictEqual(doc.activeElement, archInput);
    assert.equal(archInput.value, 'Bugfix中', 'Polling must not overwrite live IME composition value');
    assert.equal(hooks.getState().detailArchivedQuery, 'Bugfix', 'IME composition must not commit before compositionend');

    archInput.value = 'fix-alpha-special';
    archInput.dispatchEvent({ type: 'compositionend', bubbles: true });
    await new Promise((r) => setTimeout(r, 230));
    assert.strictEqual(doc.querySelector('input.pt-ctask-detail-arch-input'), archInput);
    assert.equal(
      doc.querySelectorAll('#coord-task-detail-body .pt-ctask-detail-arch-list .qrow').length,
      1,
      'Search matches thread branch after compositionend',
    );

    // Clear button resets query, restores 20-item page, keeps input reference & focus
    doc.querySelector('.pt-ctask-detail-arch-clear').click();
    assert.strictEqual(doc.querySelector('input.pt-ctask-detail-arch-input'), archInput);
    assert.strictEqual(doc.activeElement, archInput);
    assert.equal(archInput.value, '');
    assert.equal(hooks.getState().detailArchivedQuery, '');
    assert.equal(hooks.getState().detailArchivedVisibleLimit, 20);
    assert.equal(doc.querySelectorAll('#coord-task-detail-body .pt-ctask-detail-arch-list .qrow').length, 20);

    // Switch back to Active threads tab, then verify ArrowRight/ArrowLeft keyboard tab nav & Escape clear
    doc.querySelector('#coord-task-detail-tab-active').click();
    assert.equal(hooks.getState().selectedDetailTab, 'active');
    assert.equal(doc.querySelector('[data-detail-slot="arch-toolbar"]').hidden, true);
    assert.deepEqual(
      doc.querySelectorAll('#coord-task-detail-body .o2-th').map((el) => el.getAttribute('data-th-card')),
      ['thr-a1'],
    );
    doc.querySelector('#coord-task-detail-tab-active').dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true });
    assert.equal(hooks.getState().selectedDetailTab, 'archived', 'ArrowRight on active tab switches to archived tab');
    const archInput2 = doc.querySelector('input.pt-ctask-detail-arch-input');
    archInput2.value = 'Routine';
    archInput2.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
    assert.equal(hooks.getState().detailArchivedQuery, 'Routine');
    archInput2.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
    assert.equal(hooks.getState().detailArchivedQuery, '', 'Escape clears active archived detail filter');
    doc.querySelector('#coord-task-detail-tab-archived').dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true });
    assert.equal(hooks.getState().selectedDetailTab, 'active', 'ArrowLeft on archived tab switches back to active tab');
    assert.deepEqual(hooks.getState().expandedArchivedTaskThreadIds, []);
  } finally {
    env.cleanup();
  }
});

test('4. ResizeObserver 640px round-trip switching & 0-active-threads + active-task in-place reconciliation fast path', async () => {
  const baseMs = Date.now();
  // Part A: ResizeObserver threshold switching (<640 -> 639 -> 640 -> 520 -> 760)
  let curSnap = makeSnap({
    tasks: [
      makeTask({ key: 'tsk-a1', title: 'Task One', status: 'active', active: 1, archived: 2, baseMs }),
      makeTask({ key: 'tsk-a2', title: 'Task Two', status: 'completed', active: 0, archived: 1, baseMs }),
    ],
    threads: [makeThread({ id: 'thr-a1', seq: 1, taskId: 'tsk-a1', bucket: 'working', baseMs })],
  });

  const envA = await bootResponsiveVm({ getSnap: () => curSnap, initialWidth: 500 });
  try {
    const { doc, hooks, resizeObservers, triggerResize } = envA;
    assert.equal(hooks.THREADS_WIDE_LAYOUT_MIN_WIDTH, 640);
    assert.equal(hooks.getState().threadsWideLayout, false);
    assert.ok(
      resizeObservers.some((ro) => [...ro.observed].some((el) => el.id === 'o2-threads-list')),
      'ResizeObserver must observe #o2-threads-list',
    );

    // 639px stays narrow
    triggerResize(639);
    assert.equal(hooks.getState().threadsWideLayout, false);
    assert.ok(doc.querySelector('#coord-tasks-groups'));

    // 640px switches cleanly to wide Scheme D
    triggerResize(640);
    assert.equal(hooks.getState().threadsWideLayout, true);
    assert.ok(doc.querySelector('#coord-tasks-master-detail'));
    assert.equal(doc.querySelector('#coord-tasks-groups'), null);

    // Switch back below threshold (520px) -> returns to narrow Scheme C
    triggerResize(520);
    assert.equal(hooks.getState().threadsWideLayout, false);
    assert.ok(doc.querySelector('#coord-tasks-groups'));
    assert.equal(doc.querySelector('#coord-tasks-master-detail'), null);

    // Switch back above threshold (760px) -> returns to wide Scheme D
    triggerResize(760);
    assert.equal(hooks.getState().threadsWideLayout, true);
    assert.ok(doc.querySelector('#coord-tasks-master-detail'));
  } finally {
    envA.cleanup();
  }

  // Part B: 0 active threads + active task keeps in-place fast path (no cardsEl.innerHTML rewrite under focused input)
  const archOnlyThreads = [
    makeThread({ id: 'thr-z1', seq: 11, taskId: 'tsk-only', title: 'Archived Alpha', archived: true, baseMs }),
    makeThread({ id: 'thr-z2', seq: 12, taskId: 'tsk-only', title: 'Archived Beta', archived: true, baseMs }),
  ];
  let zeroSnap = makeSnap({
    tasks: [makeTask({ key: 'tsk-only', title: 'Zero Active Task', status: 'active', active: 0, archived: 2, baseMs })],
    threads: [],
  });
  const envB = await bootResponsiveVm({
    getSnap: () => zeroSnap,
    initialWidth: 780,
    onTaskDetailFetch: (_url, snap) => ({
      ok: true,
      task: { ...snap.tasks[0], threads: archOnlyThreads },
      serverInfo: snap.serverInfo,
    }),
  });
  try {
    const { doc, hooks } = envB;
    const cardsEl = doc.getElementById('threads-cards');
    assert.equal(doc.querySelector('#o2-overview-top'), null, '0 active threads renders no #o2-overview-top');
    assert.ok(doc.querySelector('#coord-tasks-master-detail'), '0 active threads + active task renders wide master-detail');

    doc.querySelector('#coord-task-detail-tab-archived').click();
    await new Promise((r) => setTimeout(r, 30));

    const inputBefore = doc.querySelector('input.pt-ctask-detail-arch-input');
    assert.ok(inputBefore);
    inputBefore.focus();
    inputBefore.value = 'Alp';
    const cardsWritesBeforePoll = cardsEl._innerHTMLWrites;

    // Trigger poll with mutated task metadata (still 0 active threads + 1 active task)
    zeroSnap = makeSnap({
      tasks: [
        makeTask({
          key: 'tsk-only',
          title: 'Zero Active Task Updated',
          status: 'active',
          active: 0,
          archived: 2,
          updatedOffsetMs: -6000,
          baseMs,
        }),
      ],
      threads: [],
    });
    await hooks.refreshBoard(false);

    assert.equal(
      cardsEl._innerHTMLWrites,
      cardsWritesBeforePoll,
      '0 active threads + active task must take the in-place fast path without rewriting #threads-cards innerHTML',
    );
    assert.strictEqual(doc.querySelector('input.pt-ctask-detail-arch-input'), inputBefore);
    assert.strictEqual(doc.activeElement, inputBefore);
    assert.equal(inputBefore.value, 'Alp');
    assert.equal(doc.querySelector('.pt-ctask-detail-title')?.textContent, 'Zero Active Task Updated');
  } finally {
    envB.cleanup();
  }
});

test('5. Wide decision/thread locate auto-selects owning task & active tab, and resetTasksUiState cleanly resets across workspaces', async () => {
  const baseMs = Date.now();
  let curSnap = makeSnap({
    scopeKey: '/repo-alpha',
    projectId: 'proj-alpha',
    tasks: [
      makeTask({ key: 'tsk-a1', title: 'Alpha Primary', status: 'active', active: 1, archived: 3, baseMs }),
      makeTask({ key: 'tsk-a2', title: 'Alpha Target', status: 'active', active: 1, archived: 1, baseMs }),
    ],
    threads: [
      makeThread({ id: 'thr-a1', seq: 1, taskId: 'tsk-a1', bucket: 'working', baseMs }),
      makeThread({ id: 'thr-a2', seq: 2, taskId: 'tsk-a2', bucket: 'idle', baseMs }),
      makeThread({ id: 'thr-u1', seq: 3, taskId: '', bucket: 'idle', baseMs }),
    ],
    decisions: [
      { id: 'dec-001', threadId: 'thr-a2', title: 'Approve API change' },
      { id: 'dec-002', threadId: 'thr-u1', title: 'Ungrouped confirmation' },
    ],
  });

  const env = await bootResponsiveVm({
    getSnap: () => curSnap,
    initialWorkspace: '/repo-alpha',
    initialWidth: 800,
  });

  try {
    const { doc, hooks } = env;
    // Start on tsk-a1 -> archived tab, then navigate away to Archived board tab & collapse L0
    doc.querySelector('.pt-ctask-master-item[data-task-key="tsk-a1"]').click();
    doc.querySelector('#coord-task-detail-tab-archived').click();
    assert.equal(hooks.getState().selectedMasterTaskKey, 'tsk-a1');
    assert.equal(hooks.getState().selectedDetailTab, 'archived');

    hooks.setThreadsSectionCollapsed(true);
    hooks.switchBoardTab('archived');
    assert.equal(hooks.getState().currentTab, 'archived');

    // Locate thread belonging to tsk-a2 -> auto-switches to threads tab, expands L0, selects tsk-a2 & 'active' tab
    hooks.focusOrPreviewDecisionThread('thr-a2');
    assert.equal(hooks.getState().currentTab, 'threads');
    assert.equal(hooks.getState().threadsSectionCollapsed, false);
    assert.equal(hooks.getState().selectedMasterTaskKey, 'tsk-a2');
    assert.equal(hooks.getState().selectedDetailTab, 'active');
    assert.ok(
      doc.querySelector('#coord-tasks-detail-pane .o2-th[data-th-card="thr-a2"]'),
      'Target task thread card must be mounted in wide right detail pane',
    );
    assert.equal(hooks.getState().threadOpenState['thr-a2'], true);

    // Switch to archived detail tab, then locate ungrouped thread -> switches to __ungrouped__ & 'active'
    doc.querySelector('#coord-task-detail-tab-archived').click();
    assert.equal(hooks.getState().selectedDetailTab, 'archived');
    hooks.focusOrPreviewDecisionThread('thr-u1');
    assert.equal(hooks.getState().selectedMasterTaskKey, '__ungrouped__');
    assert.equal(hooks.getState().selectedDetailTab, 'active');
    assert.ok(
      doc.querySelector('#coord-tasks-detail-pane .o2-th[data-th-card="thr-u1"]'),
      'Ungrouped thread card must be mounted in wide right detail pane',
    );

    // Click a coord-task-thread-badge while on another task's archived tab -> switches master to badge's task & 'active'
    doc.querySelector('.pt-ctask-master-item[data-task-key="tsk-a1"]').click();
    doc.querySelector('#coord-task-detail-tab-archived').click();
    assert.equal(hooks.getState().selectedDetailTab, 'archived');
    const syntheticBadge = doc.createElement('button');
    syntheticBadge.setAttribute('data-action', 'coord-task-thread-badge');
    syntheticBadge.setAttribute('data-task-key', 'tsk-a2');
    doc.getElementById('threads-cards').appendChild(syntheticBadge);
    syntheticBadge.click();
    syntheticBadge.remove();
    assert.equal(hooks.getState().selectedMasterTaskKey, 'tsk-a2');
    assert.equal(hooks.getState().selectedDetailTab, 'active');

    // Dirty wide detail state (archived tab + query + expanded page limit) -> resetTasksUiState() cleans everything while preserving container width
    doc.querySelector('.pt-ctask-master-item[data-task-key="tsk-a1"]').click();
    doc.querySelector('#coord-task-detail-tab-archived').click();
    hooks.commitDetailArchivedQuery('needle', { force: true });
    assert.equal(hooks.getState().detailArchivedQuery, 'needle');

    hooks.resetTasksUiState();
    const afterReset = hooks.getState();
    assert.equal(afterReset.selectedMasterTaskKey, '');
    assert.equal(afterReset.selectedDetailTab, 'active');
    assert.equal(afterReset.detailArchivedQuery, '');
    assert.equal(afterReset.detailArchivedVisibleLimit, 20);
    assert.deepEqual(afterReset.expandedArchivedTaskThreadIds, []);
    assert.equal(afterReset.threadsWideLayout, true, 'resetTasksUiState preserves container-width threadsWideLayout');

    // Full cross-workspace switch selects the new workspace task cleanly without leaking old taskKey
    curSnap = makeSnap({
      scopeKey: '/repo-beta',
      projectId: 'proj-beta',
      tasks: [makeTask({ key: 'tsk-beta-1', title: 'Beta Feature', status: 'active', active: 1, baseMs })],
      threads: [makeThread({ id: 'thr-beta-1', seq: 1, taskId: 'tsk-beta-1', bucket: 'working', baseMs })],
    });
    await env.triggerWorkspaceChange('/repo-beta');
    assert.equal(hooks.getState().selectedMasterTaskKey, 'tsk-beta-1');
    assert.equal(hooks.getState().selectedDetailTab, 'active');
    assert.equal(hooks.getState().detailArchivedQuery, '');
    assert.ok(doc.querySelector('#coord-tasks-detail-pane .o2-th[data-th-card="thr-beta-1"]'));
  } finally {
    env.cleanup();
  }
});

test('6. Static guardrails: zero layout-mode hacks, 19 infinite / 0 transition:all, 9 card classes zero border-left, intact overflow-anchor, 4-theme parity, trilingual I18N & zero U+00B7', () => {
  const selfBuf = readFileSync(new URL(import.meta.url));
  assert.equal(selfBuf.includes(13), false, 'Test file must use strict LF (zero CR bytes)');
  assert.equal(
    selfBuf.length >= 3 && selfBuf[0] === 0xef && selfBuf[1] === 0xbb && selfBuf[2] === 0xbf,
    false,
    'Test file must not have a UTF-8 BOM',
  );
  const selfSrc = selfBuf.toString('utf8');
  assert.equal(selfSrc.includes('\u00b7'), false, 'Test file must not contain U+00B7');

  const appSrc = readLf(APP_JS_PATH);
  const cssSrc = readLf(THEME_CSS_PATH);
  const htmlSrc = readLf(INDEX_HTML_PATH);

  // Syntax & forbidden tokens
  new vm.Script(appSrc, { filename: 'sidecars/threads/app.js' });
  assert.equal(appSrc.includes('\u00b7'), false, 'app.js must not contain U+00B7');
  assert.equal(cssSrc.includes('\u00b7'), false, 'theme.css must not contain U+00B7');
  assert.equal(appSrc.includes('data-layout-mode'), false, 'Must not introduce data-layout-mode');
  assert.equal(cssSrc.includes('data-layout-mode'), false, 'Must not introduce data-layout-mode in CSS');
  assert.equal(htmlSrc.includes('data-layout-mode'), false, 'Must not introduce data-layout-mode in HTML');
  assert.equal(appSrc.includes('apt.layoutMode'), false, 'Must not persist apt.layoutMode');

  // CSS comment-stripped redlines
  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19, 'theme.css must keep exactly 19 infinite rules');
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false, 'theme.css must keep 0 transition: all');
  assert.equal(/var\(--pt-surface\)/.test(cssNoComments), false, 'theme.css must keep 0 bare var(--pt-surface)');

  // 9 sidebar card classes must keep zero border-left and zero horizontal inset bar
  const parsedRules = [];
  for (const m of cssNoComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    parsedRules.push({ selector: m[1].trim(), body: m[2] });
  }
  const nineCardsRe =
    /\.(?:overview-live-card|running-card|tasks-card|qrow|o2-th|pt-ctask-card|pt-ctask-arch-task-item|decision-card|ext-codex-card)(?![a-zA-Z0-9_-])/;
  const matchedCardRules = parsedRules.filter((r) => nineCardsRe.test(r.selector));
  assert.ok(matchedCardRules.length >= 40, 'Expected full set of 9 sidebar card rules');
  for (const rule of matchedCardRules) {
    assert.equal(
      /\bborder-left(?:-width|-style|-color)?\s*:/i.test(rule.body),
      false,
      `Card selector "${rule.selector}" must not use border-left`,
    );
    assert.equal(
      /\binset\s+(?!0(?:\s|px\b))-?[0-9.]+px\s+0\b/i.test(rule.body),
      false,
      `Card selector "${rule.selector}" must not use horizontal inset left bar`,
    );
  }

  // Original multi-line overflow-anchor: none block stays untouched + new Scheme C+D subtrees opt out cleanly
  assert.match(
    cssSrc,
    /\.decisions-panel,\s*\n\.o2-overview-top,\s*\n\.o2-threads-list,\s*\n\.pt-ctask-groups,\s*\n\.pt-ctask-ungrouped,\s*\n\.ext-codex-section,\s*\n#archived-list,\s*\n#coord-tasks-arch-sec-body,\s*\n#lib-wt-list,\s*\n#mem-topics-list\s*\{[\s\S]*?overflow-anchor:\s*none;/,
  );
  assert.match(
    cssSrc,
    /\.pt-ctask-lane,\s*\n\.pt-ctask-lane-hdr,\s*\n\.pt-threads-master-detail,\s*\n\.pt-threads-master,\s*\n\.pt-threads-detail,\s*\n\.pt-ctask-detail-body,\s*\n\.pt-ctask-detail-arch-list\s*\{[\s\S]*?overflow-anchor:\s*none;/,
  );
  const chatStreamBlock = cssSrc.match(/#thread-screen\s+\.chat-stream\s*\{[\s\S]*?\}/);
  assert.ok(chatStreamBlock);
  assert.doesNotMatch(chatStreamBlock[0], /overflow-anchor:\s*none/);

  // Container query & 4-theme parity (dark / light / dark tint-off / light tint-off)
  assert.match(cssNoComments, /\.o2-threads-list\s*\{[\s\S]*?container-type:\s*inline-size;[\s\S]*?container-name:\s*pt-threads;/);
  assert.match(cssNoComments, /@container\s+pt-threads\s*\(min-width:\s*640px\)/);
  assert.match(cssNoComments, /@container\s+pt-threads\s*\(min-width:\s*840px\)/);
  for (const selectorPattern of [
    /\.pt-ctask-lane-hdr\s*\{/,
    /:root\[data-theme="light"\]\s+\.pt-ctask-lane-hdr\s*\{/,
    /:root\[data-status-tint="off"\]\s+\.pt-ctask-lane-hdr::before\s*\{/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-lane-hdr::before\s*\{/,
    /button\.pt-ctask-master-item\.is-selected[\s\S]*?\{/,
    /:root\[data-theme="light"\]\s+button\.pt-ctask-master-item\.is-selected/,
    /:root\[data-status-tint="off"\]\s+button\.pt-ctask-master-item\.is-selected/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+button\.pt-ctask-master-item\.is-selected/,
    /:root\[data-theme="light"\]\s+\.pt-ctask-master-badge\s*\{/,
    /:root\[data-status-tint="off"\]\s+\.pt-ctask-master-badge\s*\{/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-master-badge\s*\{/,
    /\.pt-ctask-master-prog\s*\{/,
    /\.pt-ctask-master-prog-fill\s*\{/,
    /\.pt-ctask-master-prog\.is-done\s+\.pt-ctask-master-prog-fill\s*\{/,
    /\.pt-ctask-master-prog\.is-done\s+\.pt-ctask-master-prog-txt\s*\{/,
    /:root\[data-theme="light"\]\s+\.pt-ctask-master-prog\s*\{/,
    /:root\[data-theme="light"\]\s+\.pt-ctask-master-prog-fill\s*\{/,
    /:root\[data-theme="light"\]\s+\.pt-ctask-master-prog\.is-done\s+\.pt-ctask-master-prog-fill\s*\{/,
    /:root\[data-theme="light"\]\s+\.pt-ctask-master-prog\.is-done\s+\.pt-ctask-master-prog-txt\s*\{/,
    /:root\[data-status-tint="off"\]\s+\.pt-ctask-master-prog,\s*:root\[data-status-tint="off"\]\s+\.pt-ctask-master-prog\.is-done\s*\{/,
    /:root\[data-status-tint="off"\]\s+\.pt-ctask-master-prog-fill,\s*:root\[data-status-tint="off"\]\s+\.pt-ctask-master-prog\.is-done\s+\.pt-ctask-master-prog-fill\s*\{/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-master-prog,\s*:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-master-prog\.is-done\s*\{/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-master-prog-fill,\s*:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-master-prog\.is-done\s+\.pt-ctask-master-prog-fill\s*\{/,
    /\.pt-ctask-master-item\.is-selected\s+\.pt-ctask-master-prog\s*\{/,
    /:root\[data-theme="light"\]\s+\.pt-ctask-master-item\.is-selected\s+\.pt-ctask-master-prog\s*\{/,
    /:root\[data-status-tint="off"\]\s+\.pt-ctask-master-item\.is-selected\s+\.pt-ctask-master-prog/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-master-item\.is-selected\s+\.pt-ctask-master-prog/,
    /:root\[data-theme="light"\]\s+\.pt-ctask-detail-progress-fill\s*\{/,
    /:root\[data-status-tint="off"\]\s+\.pt-ctask-detail-progress-fill\s*\{/,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s+\.pt-ctask-detail-progress-fill\s*\{/,
    /button\.pt-ctask-detail-fold-btn\s*\{/,
    /:root\[data-theme="light"\]\s+button\.pt-ctask-detail-fold-btn\s*\{/,
    /:root\[data-status-tint="off"\]\s+button\.pt-ctask-detail-fold-btn,\s*:root\[data-theme="light"\]\[data-status-tint="off"\]\s+button\.pt-ctask-detail-fold-btn\s*\{/,
  ]) {
    assert.match(cssNoComments, selectorPattern, `Missing 4-theme parity rule matching ${selectorPattern}`);
  }

  // dec-239 Scheme A: tab row flex justify-between, 26px borderless ghost fold button, and wide-only topbar bulk-fold hide
  assert.match(
    cssNoComments,
    /\.pt-ctask-detail-tabs-row\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*space-between;[^}]*gap:\s*8px;/s,
  );
  assert.match(
    cssNoComments,
    /button\.pt-ctask-detail-fold-btn\s*\{[^}]*width:\s*26px;[^}]*height:\s*26px;[^}]*border-radius:\s*var\(--pt-r-sm\);[^}]*border:\s*1px solid transparent;[^}]*background:\s*transparent;[^}]*color:\s*var\(--pt-sub\);/s,
  );
  assert.match(
    cssNoComments,
    /button\.pt-ctask-detail-fold-btn\s+svg\s*\{[^}]*width:\s*14px;[^}]*height:\s*14px;/s,
  );
  assert.match(
    cssNoComments,
    /button\.pt-ctask-detail-fold-btn:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--pt-hover\);[^}]*border-color:\s*transparent;[^}]*color:\s*var\(--pt-fg\);/s,
  );
  assert.match(
    cssNoComments,
    /button\.pt-ctask-detail-fold-btn:focus-visible\s*\{[^}]*outline:\s*2px solid/s,
  );

  // Scheme 1 master-rail capsule geometry, transition safety & wide fixed-height contract
  assert.match(
    cssNoComments,
    /\.pt-ctask-master-prog\s*\{[^}]*height:\s*18px;[^}]*margin-top:\s*6px;[^}]*padding:\s*0 8px;[^}]*border-radius:\s*var\(--pt-r-pill\);[^}]*overflow:\s*hidden;/s,
  );
  assert.match(
    cssNoComments,
    /\.pt-ctask-master-prog-fill\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0 auto 0 0;[^}]*border-radius:\s*var\(--pt-r-pill\);[^}]*pointer-events:\s*none;[^}]*transition:\s*width 160ms ease;/s,
  );
  assert.match(
    cssNoComments,
    /\.pt-ctask-master-prog-txt,\s*\.pt-ctask-master-prog-pct\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1;[^}]*font-size:\s*11px;[^}]*line-height:\s*1;[^}]*font-variant-numeric:\s*tabular-nums;[^}]*white-space:\s*nowrap;/s,
  );
  const wide640Block = cssNoComments.match(/@container\s+pt-threads\s*\(min-width:\s*640px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(wide640Block, 'Missing @container pt-threads (min-width: 640px) block');
  assert.match(
    wide640Block[1],
    /\.pt-threads-master\s*\{[^}]*position:\s*sticky;[^}]*top:\s*12px;[^}]*height:\s*min\(640px,\s*calc\(100vh - 96px\)\);[^}]*max-height:\s*min\(640px,\s*calc\(100vh - 96px\)\);[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/s,
  );
  assert.match(
    wide640Block[1],
    /\.pt-threads-detail\s*\{[^}]*border-left:\s*1px solid var\(--pt-line\);[^}]*margin-left:\s*-1px;/s,
  );
  assert.match(
    wide640Block[1],
    /#o2-threads-section\.is-master-detail\s+#btn-threads-bulk-fold\s*\{\s*display:\s*none;\s*\}/,
  );
  const baseMasterBlock = cssNoComments.match(/(?:^|\n)\.pt-threads-master\s*\{([\s\S]*?)\n\}/);
  assert.ok(baseMasterBlock, 'Missing base .pt-threads-master block');
  assert.match(baseMasterBlock[1], /max-height:\s*260px;/);
  assert.doesNotMatch(baseMasterBlock[1], /\bheight:\s*min\(640px/);

  // Trilingual I18N 1:1 symmetry, zero U+00B7, Scheme C+D keys & pipe guard
  const i18n = extractConstObject(appSrc, 'const I18N = {');
  assert.deepEqual(Object.keys(i18n).sort(), ['en', 'zh-CN', 'zh-TW']);
  const enKeys = Object.keys(i18n.en).sort();
  const cnKeys = Object.keys(i18n['zh-CN']).sort();
  const twKeys = Object.keys(i18n['zh-TW']).sort();
  assert.ok(enKeys.length >= 1620, `Expected >=1620 I18N keys, got ${enKeys.length}`);
  assert.deepEqual(cnKeys, enKeys, 'zh-CN I18N keys must match en 1:1');
  assert.deepEqual(twKeys, enKeys, 'zh-TW I18N keys must match en 1:1');

  const requiredKeys = [
    'coordTaskLaneBlocked',
    'coordTaskLaneActive',
    'coordTaskLaneCompleted',
    'coordTaskLaneAria',
    'coordTaskMasterAria',
    'coordTaskMasterActiveTip',
    'coordTaskMasterAlertTip',
    'coordTaskDetailAria',
    'coordTaskDetailTabsAria',
    'coordTaskDetailTabActive',
    'coordTaskDetailTabArchived',
    'coordTaskDetailFoldCollapseTip',
    'coordTaskDetailFoldExpandTip',
    'coordTaskDetailArchSearchPh',
    'coordTaskDetailArchSearchAria',
    'coordTaskDetailArchClearTip',
    'coordTaskDetailArchCount',
    'coordTaskDetailArchMore',
    'coordTaskDetailArchNoMatch',
    'coordTaskDetailUngroupedHint',
    'coordTaskDetailProgressAria',
  ];
  const noPipeKeys = ['fTask', 'coordTask', 'coordThread', 'archivedTask', 'emptyArchivedForTask'];
  for (const lang of ['en', 'zh-CN', 'zh-TW']) {
    for (const key of requiredKeys) {
      assert.ok(key in i18n[lang], `Missing I18N key ${lang}.${key}`);
    }
    for (const [k, v] of Object.entries(i18n[lang])) {
      assert.equal(String(v).includes('\u00b7'), false, `I18N ${lang}.${k} must not contain U+00B7`);
    }
    for (const key of noPipeKeys) {
      assert.equal(
        String(i18n[lang][key] || '').includes(' | '),
        false,
        `I18N ${lang}.${key} must not contain " | "`,
      );
    }
  }
});

test('7. Scheme 1 left master-rail in-bar text capsule: rendering, 0..100 clamping, XSS safety, trilingual locale & in-place polling reconciliation', async () => {
  const baseMs = Date.now();
  let curSnap = makeSnap({
    locale: 'en',
    tasks: [
      makeTask({ key: 'tsk-zero', title: 'No Todos', status: 'active', active: 1, roadmapDone: 0, roadmapTotal: 0, baseMs }),
      makeTask({ key: 'tsk-part', title: 'Partial Todos', status: 'active', active: 1, roadmapDone: 3, roadmapTotal: 10, baseMs }),
      makeTask({ key: 'tsk-done', title: 'Done Todos', status: 'active', active: 0, roadmapDone: 3, roadmapTotal: 3, baseMs }),
      makeTask({ key: 'tsk-over', title: 'Clamped Over', status: 'active', active: 0, roadmapDone: 99, roadmapTotal: 4, baseMs }),
      makeTask({ key: 'tsk-neg', title: 'Clamped Neg', status: 'active', active: 0, roadmapDone: -5, roadmapTotal: 4, baseMs }),
      {
        ...makeTask({ key: 'tsk-inj', title: 'Injection Guard', status: 'active', active: 0, roadmapDone: 0, roadmapTotal: 4, baseMs }),
        roadmapSummary: { done: '100%;background:red', total: 4 },
      },
      {
        ...makeTask({ key: 'tsk-badtot', title: 'NaN Total', status: 'active', active: 0, roadmapDone: 1, roadmapTotal: 1, baseMs }),
        roadmapSummary: { done: 1, total: Number.NaN },
      },
    ],
    threads: [
      makeThread({ id: 'thr-p1', seq: 1, taskId: 'tsk-part', bucket: 'working', baseMs }),
      makeThread({ id: 'thr-u1', seq: 2, taskId: '', bucket: 'idle', baseMs }),
    ],
  });

  const env = await bootResponsiveVm({ getSnap: () => curSnap, initialWidth: 780, initialLocale: 'en' });
  try {
    const { doc, hooks } = env;
    const masterEl = doc.querySelector('#coord-tasks-master');
    assert.ok(masterEl);

    const readProg = (taskKey) => {
      const btn = masterEl.querySelector(`.pt-ctask-master-item[data-task-key="${taskKey}"]`);
      assert.ok(btn, `Missing master item ${taskKey}`);
      const prog = btn.querySelector('.pt-ctask-master-prog');
      if (!prog) return null;
      const fill = prog.querySelector('.pt-ctask-master-prog-fill');
      const txt = prog.querySelector('.pt-ctask-master-prog-txt');
      const pct = prog.querySelector('.pt-ctask-master-prog-pct');
      assert.ok(fill && txt && pct, `${taskKey} must render fill, txt, and pct inside .pt-ctask-master-prog`);
      return {
        btn,
        prog,
        fill,
        txt,
        pct,
        isDone: prog.classList.contains('is-done'),
        todoPctAttr: prog.getAttribute('data-todo-pct'),
        widthStyle: fill.getAttribute('style') || '',
        txtText: txt.textContent,
        pctText: pct.textContent,
      };
    };

    // Total === 0, NaN total, and ungrouped omit .pt-ctask-master-prog
    assert.equal(readProg('tsk-zero'), null, 'total === 0 must not render capsule progress bar');
    assert.equal(readProg('tsk-badtot'), null, 'NaN total must not render capsule progress bar');
    assert.equal(
      masterEl.querySelector('#coord-tasks-ungrouped .pt-ctask-master-prog'),
      null,
      'Ungrouped directory item must not render progress bar',
    );

    // 3/10 -> 30%, Todos 3/10, not done
    const part1 = readProg('tsk-part');
    assert.equal(part1.isDone, false);
    assert.equal(part1.todoPctAttr, '30');
    assert.equal(part1.widthStyle, 'width:30%');
    assert.equal(part1.txtText, 'Todos 3/10');
    assert.equal(part1.pctText, '30%');

    // 3/3 -> 100%, .is-done
    const done1 = readProg('tsk-done');
    assert.equal(done1.isDone, true);
    assert.equal(done1.todoPctAttr, '100');
    assert.equal(done1.widthStyle, 'width:100%');
    assert.equal(done1.txtText, 'Todos 3/3');
    assert.equal(done1.pctText, '100%');

    // Clamping >100% and <0% and CSS injection guard
    const over1 = readProg('tsk-over');
    assert.equal(over1.isDone, true);
    assert.equal(over1.todoPctAttr, '100');
    assert.equal(over1.widthStyle, 'width:100%');
    assert.equal(over1.txtText, 'Todos 4/4');
    assert.equal(over1.pctText, '100%');

    const neg1 = readProg('tsk-neg');
    assert.equal(neg1.isDone, false);
    assert.equal(neg1.todoPctAttr, '0');
    assert.equal(neg1.widthStyle, 'width:0%');
    assert.equal(neg1.txtText, 'Todos 0/4');
    assert.equal(neg1.pctText, '0%');

    const inj1 = readProg('tsk-inj');
    assert.equal(inj1.isDone, false);
    assert.equal(inj1.todoPctAttr, '0');
    assert.equal(inj1.widthStyle, 'width:0%');
    assert.equal(inj1.txtText, 'Todos 0/4');
    assert.equal(inj1.pctText, '0%');

    // Right detail pane retains original fine progress bar (.pt-ctask-detail-progress)
    const detailProg = doc.querySelector('#coord-tasks-detail-pane .pt-ctask-detail-progress');
    assert.ok(detailProg, 'Right detail pane must keep .pt-ctask-detail-progress');
    assert.ok(detailProg.querySelector('.pt-ctask-detail-progress-track .pt-ctask-detail-progress-fill'));
    assert.equal(doc.querySelector('#coord-tasks-detail-pane .pt-ctask-master-prog'), null);

    // Polling update (3/10 -> 9/10 -> 10/10, 0 -> 2/5) keeps exact DOM nodes in-place!
    const partBtnBefore = part1.btn;
    const partProgBefore = part1.prog;
    const partFillBefore = part1.fill;
    const zeroBtnBefore = masterEl.querySelector('.pt-ctask-master-item[data-task-key="tsk-zero"]');

    curSnap = makeSnap({
      locale: 'en',
      tasks: [
        makeTask({ key: 'tsk-zero', title: 'No Todos', status: 'active', active: 1, roadmapDone: 2, roadmapTotal: 5, baseMs }),
        makeTask({ key: 'tsk-part', title: 'Partial Todos', status: 'active', active: 1, roadmapDone: 9, roadmapTotal: 10, baseMs }),
        makeTask({ key: 'tsk-done', title: 'Done Todos', status: 'active', active: 0, roadmapDone: 3, roadmapTotal: 3, baseMs }),
      ],
      threads: [makeThread({ id: 'thr-p1', seq: 1, taskId: 'tsk-part', bucket: 'working', baseMs })],
    });
    await hooks.refreshBoard(false);

    const part2 = readProg('tsk-part');
    assert.strictEqual(part2.btn, partBtnBefore, 'Master item button keeps exact DOM identity on progress poll');
    assert.strictEqual(part2.prog, partProgBefore, '.pt-ctask-master-prog keeps exact DOM identity on progress poll');
    assert.strictEqual(part2.fill, partFillBefore, '.pt-ctask-master-prog-fill keeps exact DOM identity for smooth width transition');
    assert.equal(part2.isDone, false);
    assert.equal(part2.todoPctAttr, '90');
    assert.equal(part2.widthStyle, 'width:90%');
    assert.equal(part2.txtText, 'Todos 9/10');
    assert.equal(part2.pctText, '90%');

    const zeroToNonZero = readProg('tsk-zero');
    assert.strictEqual(zeroToNonZero.btn, zeroBtnBefore, 'Master item keeps identity when progress bar appears');
    assert.equal(zeroToNonZero.widthStyle, 'width:40%');
    assert.equal(zeroToNonZero.txtText, 'Todos 2/5');
    assert.equal(zeroToNonZero.pctText, '40%');

    // Complete 10/10 and switch locale -> zh-CN -> zh-TW in-place without node rebuild or stale text
    curSnap = makeSnap({
      locale: 'en',
      tasks: [
        makeTask({ key: 'tsk-zero', title: 'No Todos', status: 'active', active: 1, roadmapDone: 0, roadmapTotal: 0, baseMs }),
        makeTask({ key: 'tsk-part', title: 'Partial Todos', status: 'active', active: 1, roadmapDone: 10, roadmapTotal: 10, baseMs }),
      ],
      threads: [makeThread({ id: 'thr-p1', seq: 1, taskId: 'tsk-part', bucket: 'working', baseMs })],
    });
    await hooks.refreshBoard(false);
    assert.equal(readProg('tsk-zero'), null, 'Removing todos removes .pt-ctask-master-prog cleanly');

    const partDone = readProg('tsk-part');
    assert.strictEqual(partDone.prog, partProgBefore);
    assert.strictEqual(partDone.fill, partFillBefore);
    assert.equal(partDone.isDone, true);
    assert.equal(partDone.widthStyle, 'width:100%');
    assert.equal(partDone.pctText, '100%');

    hooks.applyLocale('zh-CN');
    const partCn = readProg('tsk-part');
    assert.strictEqual(partCn.btn, partBtnBefore);
    assert.strictEqual(partCn.prog, partProgBefore);
    assert.strictEqual(partCn.fill, partFillBefore);
    assert.equal(partCn.txtText, '待办 10/10');
    assert.equal(partCn.pctText, '100%');
    assert.equal(partCn.txtText.includes('\u00b7'), false);

    hooks.applyLocale('zh-TW');
    const partTw = readProg('tsk-part');
    assert.strictEqual(partTw.prog, partProgBefore);
    assert.equal(partTw.txtText, '待辦 10/10');
    assert.equal(partTw.pctText, '100%');
  } finally {
    env.cleanup();
  }
});

test('8. dec-239 Scheme A: wide grouped .is-master-detail marker, right-aligned 26px tab-row ghost fold button & single-task active thread folding', async () => {
  const baseMs = Date.now();
  let curSnap = makeSnap({
    locale: 'en',
    tasks: [
      makeTask({ key: 'tsk-a1', title: 'Alpha Active', status: 'active', active: 2, archived: 2, baseMs }),
      makeTask({ key: 'tsk-b1', title: 'Beta Standby', status: 'active', active: 1, archived: 0, baseMs }),
      makeTask({ key: 'tsk-empty', title: 'Zero Active', status: 'completed', active: 0, archived: 1, baseMs }),
    ],
    threads: [
      makeThread({ id: 'thr-a1', seq: 1, taskId: 'tsk-a1', bucket: 'working', toolTick: 1, baseMs }),
      makeThread({ id: 'thr-a2', seq: 2, taskId: 'tsk-a1', bucket: 'idle', baseMs }),
      makeThread({ id: 'thr-b1', seq: 3, taskId: 'tsk-b1', bucket: 'working', toolTick: 1, baseMs }),
    ],
  });

  const env = await bootResponsiveVm({ getSnap: () => curSnap, initialWidth: 780, initialLocale: 'en' });
  try {
    const { doc, hooks, triggerResize } = env;
    const secEl = doc.getElementById('o2-threads-section');
    assert.ok(secEl);
    assert.equal(secEl.classList.contains('is-master-detail'), true, 'Wide grouped mode sets .is-master-detail on #o2-threads-section');
    assert.ok(doc.getElementById('btn-threads-bulk-fold'), 'Topbar bulk-fold DOM element stays intact');

    // Select tsk-a1 -> tabs row contains segmented tabs + right-aligned 26px fold icon button
    doc.querySelector('.pt-ctask-master-item[data-task-key="tsk-a1"]').click();
    const tabsRow = doc.querySelector('#coord-tasks-detail-pane .pt-ctask-detail-tabs-row[data-detail-slot="tabs"]');
    assert.ok(tabsRow, 'Segmented tabs row wrapper must carry data-detail-slot="tabs"');
    assert.ok(tabsRow.querySelector('.pt-ctask-detail-tabs[role="tablist"]'));
    let foldBtn = tabsRow.querySelector('.pt-ctask-detail-fold-btn[data-action="coord-detail-fold-threads"]');
    assert.ok(foldBtn, 'Active tab with >=1 active threads must render .pt-ctask-detail-fold-btn');
    assert.equal(foldBtn.getAttribute('data-fold-mode'), 'collapse');
    assert.equal(foldBtn.title, 'Collapse active threads');
    assert.equal(foldBtn.getAttribute('aria-label'), 'Collapse active threads');
    assert.ok(foldBtn.innerHTML.includes('7 4 12 9 17 4'), 'Collapse mode uses inward double-chevron SVG');

    // Focus and click -> collapses ONLY tsk-a1 threads, preserves tsk-b1, preserves focus & expandedArchivedTaskThreadIds
    const listEl = doc.getElementById('o2-threads-list');
    foldBtn.focus();
    foldBtn.click();
    assert.strictEqual(doc.activeElement, doc.querySelector('.pt-ctask-detail-fold-btn'));
    const stAfterFold = hooks.getState();
    assert.equal(stAfterFold.threadOpenState['thr-a1'], false);
    assert.equal(stAfterFold.threadOpenState['thr-a2'], false);
    assert.equal(stAfterFold.threadOpenState['thr-b1'], undefined, 'Other tasks threads must remain untouched');
    assert.deepEqual(stAfterFold.collapsedTaskIds, [], 'Detail fold must never populate narrow collapsedTaskIds');
    assert.deepEqual(stAfterFold.expandedArchivedTaskThreadIds, []);

    foldBtn = doc.querySelector('.pt-ctask-detail-fold-btn');
    assert.equal(foldBtn.getAttribute('data-fold-mode'), 'expand');
    assert.equal(foldBtn.title, 'Expand active threads');
    assert.equal(foldBtn.getAttribute('aria-label'), 'Expand active threads');
    assert.ok(foldBtn.innerHTML.includes('7 10 12 5 17 10'), 'Expand mode uses outward double-chevron SVG');
    assert.equal(doc.querySelector('.o2-th[data-th-card="thr-a1"]').classList.contains('open'), false);
    assert.equal(doc.querySelector('.o2-th[data-th-card="thr-a2"]').classList.contains('open'), false);

    // Click again -> expands tsk-a1 threads back
    foldBtn.click();
    assert.equal(hooks.getState().threadOpenState['thr-a1'], true);
    assert.equal(hooks.getState().threadOpenState['thr-a2'], true);
    assert.equal(doc.querySelector('.pt-ctask-detail-fold-btn').getAttribute('data-fold-mode'), 'collapse');

    // Individual thread toggles sync .pt-ctask-detail-fold-btn in-place without rewriting #o2-threads-list
    const writesBeforeIndiv = listEl._innerHTMLWrites;
    const svgBeforeLocale = doc.querySelector('.pt-ctask-detail-fold-btn svg');
    doc.querySelector('.o2-th[data-th-card="thr-a1"] .o2-fold-btn').click();
    assert.equal(listEl._innerHTMLWrites, writesBeforeIndiv);
    assert.equal(doc.querySelector('.pt-ctask-detail-fold-btn').getAttribute('data-fold-mode'), 'collapse');
    assert.strictEqual(doc.querySelector('.pt-ctask-detail-fold-btn svg'), svgBeforeLocale, 'Same fold mode keeps SVG DOM node');

    doc.querySelector('.o2-th[data-th-card="thr-a2"] .o2-fold-btn').click();
    assert.equal(listEl._innerHTMLWrites, writesBeforeIndiv);
    assert.equal(doc.querySelector('.pt-ctask-detail-fold-btn').getAttribute('data-fold-mode'), 'expand');

    // Locale switches update title & aria-label in-place while preserving button & SVG when mode stays unchanged
    const btnBeforeLoc = doc.querySelector('.pt-ctask-detail-fold-btn');
    const svgAtExpand = btnBeforeLoc.querySelector('svg');
    hooks.applyLocale('zh-CN');
    assert.strictEqual(doc.querySelector('.pt-ctask-detail-fold-btn'), btnBeforeLoc);
    assert.strictEqual(doc.querySelector('.pt-ctask-detail-fold-btn svg'), svgAtExpand);
    assert.equal(btnBeforeLoc.title, '展开当前活跃线程');
    assert.equal(btnBeforeLoc.getAttribute('aria-label'), '展开当前活跃线程');
    hooks.applyLocale('zh-TW');
    assert.equal(btnBeforeLoc.title, '展開當前活躍執行緒');
    assert.equal(btnBeforeLoc.getAttribute('aria-label'), '展開當前活躍執行緒');
    hooks.applyLocale('en');

    // Switching to Archived tab omits .pt-ctask-detail-fold-btn; switching back restores it
    doc.querySelector('#coord-task-detail-tab-archived').click();
    assert.equal(doc.querySelector('.pt-ctask-detail-fold-btn'), null, 'Archived tab must hide detail fold icon button');
    doc.querySelector('#coord-task-detail-tab-active').click();
    assert.ok(doc.querySelector('.pt-ctask-detail-fold-btn'), 'Returning to active tab restores detail fold icon button');

    // Task with 0 active threads omits .pt-ctask-detail-fold-btn on active tab
    doc.querySelector('.pt-ctask-master-item[data-task-key="tsk-empty"]').click();
    assert.equal(doc.querySelector('.pt-ctask-detail-fold-btn'), null, 'Task with 0 active threads must omit detail fold icon button');

    // Flat mode & narrow layout clear .is-master-detail so topbar #btn-threads-bulk-fold remains visible
    hooks.setBoardGroupMode('flat');
    assert.equal(doc.getElementById('o2-threads-section').classList.contains('is-master-detail'), false);
    hooks.setBoardGroupMode('grouped');
    assert.equal(doc.getElementById('o2-threads-section').classList.contains('is-master-detail'), true);

    triggerResize(420);
    assert.equal(doc.getElementById('o2-threads-section').classList.contains('is-master-detail'), false);
    triggerResize(780);
    assert.equal(doc.getElementById('o2-threads-section').classList.contains('is-master-detail'), true);
  } finally {
    env.cleanup();
  }
});

test('7. View B archived linked threads & Archived tab support desc (default) / asc sort order with persistence and 3-locale labels', async () => {
  const baseMs = Date.UTC(2026, 11, 12, 12, 0, 0);
  const mkArch = ({ id, seq, minsAgo }) => ({
    threadId: id,
    localId: id,
    projectSeq: seq,
    taskId: 'tsk-sort',
    taskLocalId: 'tsk-sort',
    title: `Thread ${id}`,
    branch: `thread/${id}`,
    archived: true,
    bucket: 'archived',
    status: 'COMPLETED',
    createdAt: new Date(baseMs - (1000 - seq) * 60_000).toISOString(),
    updatedAt: new Date(baseMs - minsAgo * 60_000).toISOString(),
    archivedAt: new Date(baseMs - minsAgo * 60_000).toISOString(),
  });
  const ascInputLinked = [
    mkArch({ id: 'thr-883', seq: 883, minsAgo: 240 }),
    mkArch({ id: 'thr-885', seq: 885, minsAgo: 180 }),
    mkArch({ id: 'thr-894', seq: 894, minsAgo: 31 }),
  ];
  const descBackendArchived = [...ascInputLinked].reverse();

  const curSnap = makeSnap({
    tasks: [
      makeTask({ key: 'tsk-sort', title: 'Sort Demo Task', status: 'active', active: 0, archived: 3, baseMs }),
    ],
    threads: [],
    archivedThreads: [],
  });
  curSnap.archivedCount = 3;
  curSnap.archivedDigest = 'sort-arch-d1';
  curSnap.locale = 'zh-CN';

  const env = await bootResponsiveVm({
    getSnap: () => curSnap,
    initialWidth: 820,
    initialLocale: 'zh-CN',
    onTaskDetailFetch: (_url, snap) => ({
      ok: true,
      task: { ...snap.tasks[0], threads: ascInputLinked },
      serverInfo: snap.serverInfo,
    }),
  });
  try {
    const { doc, hooks, storageStore, triggerResize } = env;
    hooks.applyLocale('zh-CN');
    assert.equal(hooks.getState().detailArchivedSortOrder, 'desc');
    assert.equal(hooks.getState().archivedSortOrder, 'desc');

    // View B Archived linked threads defaults to descending (newest first: thr-894 -> thr-885 -> thr-883)
    doc.querySelector('#coord-task-detail-tab-archived').click();
    await new Promise((r) => setTimeout(r, 30));
    const readDetailIds = () =>
      doc.querySelectorAll('#coord-task-detail-body .pt-ctask-detail-arch-list .qrow').map((r) => r.getAttribute('data-tid'));
    assert.deepEqual(readDetailIds(), ['thr-894', 'thr-885', 'thr-883']);
    const descBtn = doc.querySelector('[data-action="coord-task-detail-arch-sort"][data-sort="desc"]');
    const ascBtn = doc.querySelector('[data-action="coord-task-detail-arch-sort"][data-sort="asc"]');
    assert.ok(descBtn && ascBtn);
    assert.equal(descBtn.classList.contains('is-active'), true);
    assert.equal(descBtn.textContent, '倒序');
    assert.equal(ascBtn.textContent, '顺序');

    // Click asc -> reverses to oldest first and persists in localStorage
    ascBtn.click();
    assert.equal(hooks.getState().detailArchivedSortOrder, 'asc');
    assert.equal(storageStore.get('apt.detailArchivedSortOrder'), 'asc');
    assert.deepEqual(readDetailIds(), ['thr-883', 'thr-885', 'thr-894']);

    // Narrow inline accordion .pt-ctask-arch-sub mirrors detailArchivedSortOrder & compact mini sort button toggles it
    triggerResize(420);
    doc.querySelector('.pt-ctask-arch-toggle[data-task-key="tsk-sort"]').click();
    await new Promise((r) => setTimeout(r, 20));
    const readNarrowArchIds = () =>
      doc.querySelectorAll('.pt-ctask-card[data-task-key="tsk-sort"] .pt-ctask-arch-list .qrow').map((r) => r.getAttribute('data-tid'));
    assert.deepEqual(readNarrowArchIds(), ['thr-883', 'thr-885', 'thr-894']);
    const miniSortBtn = doc.querySelector('.pt-ctask-card[data-task-key="tsk-sort"] .pt-arch-sort-mini');
    assert.ok(miniSortBtn);
    assert.equal(miniSortBtn.textContent, '顺序');
    miniSortBtn.click();
    assert.equal(hooks.getState().detailArchivedSortOrder, 'desc');
    assert.deepEqual(readNarrowArchIds(), ['thr-894', 'thr-885', 'thr-883']);
    doc.querySelector('.pt-ctask-card[data-task-key="tsk-sort"] .pt-arch-sort-mini').click();
    assert.equal(hooks.getState().detailArchivedSortOrder, 'asc');
    assert.deepEqual(readNarrowArchIds(), ['thr-883', 'thr-885', 'thr-894']);

    // Back to wide View B and test ArrowLeft back to desc
    triggerResize(820);
    doc.querySelector('[data-action="coord-task-detail-arch-sort"][data-sort="asc"]').dispatchEvent({
      type: 'keydown',
      key: 'ArrowLeft',
      bubbles: true,
    });
    assert.equal(hooks.getState().detailArchivedSortOrder, 'desc');
    assert.deepEqual(readDetailIds(), ['thr-894', 'thr-885', 'thr-883']);

    // Archived Tab (#archived-pane -> #archived-sort-bar) defaults to desc, flips cleanly to asc & updates 3 locales
    curSnap.archivedThreads = descBackendArchived;
    hooks.switchBoardTab('archived');
    await new Promise((r) => setTimeout(r, 30));
    const readArchTabIds = () =>
      doc.querySelectorAll('#archived-list .qrow').map((r) => r.getAttribute('data-tid'));
    assert.deepEqual(readArchTabIds(), ['thr-894', 'thr-885', 'thr-883']);
    const tabDesc = doc.getElementById('btn-arch-sort-desc');
    const tabAsc = doc.getElementById('btn-arch-sort-asc');
    assert.equal(tabDesc.classList.contains('is-active'), true);
    assert.equal(doc.getElementById('lbl-arch-sort-desc').textContent, '倒序');
    assert.equal(doc.getElementById('lbl-arch-sort-asc').textContent, '顺序');

    tabAsc.click();
    assert.equal(hooks.getState().archivedSortOrder, 'asc');
    assert.equal(storageStore.get('apt.archivedSortOrder'), 'asc');
    assert.deepEqual(readArchTabIds(), ['thr-883', 'thr-885', 'thr-894']);
    assert.equal(tabAsc.classList.contains('is-active'), true);
    assert.equal(tabDesc.classList.contains('is-active'), false);

    // Polling in asc keeps asc order intact
    await hooks.refreshBoard(false);
    assert.deepEqual(readArchTabIds(), ['thr-883', 'thr-885', 'thr-894']);

    hooks.applyLocale('en');
    assert.equal(doc.getElementById('lbl-arch-sort-desc').textContent, 'Newest');
    assert.equal(doc.getElementById('lbl-arch-sort-asc').textContent, 'Oldest');
    hooks.applyLocale('zh-TW');
    assert.equal(doc.getElementById('lbl-arch-sort-desc').textContent, '倒序');
    assert.equal(doc.getElementById('lbl-arch-sort-asc').textContent, '順序');
  } finally {
    env.cleanup();
  }

  // Persisted 'asc' on fresh boot hydrates both sort controls immediately
  const bootedAsc = await bootResponsiveVm({
    getSnap: () => curSnap,
    initialWidth: 820,
    initialLocale: 'zh-CN',
    initialStorage: {
      'apt.detailArchivedSortOrder': 'asc',
      'apt.archivedSortOrder': 'asc',
    },
    onTaskDetailFetch: (_url, snap) => ({
      ok: true,
      task: { ...snap.tasks[0], threads: ascInputLinked },
      serverInfo: snap.serverInfo,
    }),
  });
  try {
    assert.equal(bootedAsc.hooks.getState().detailArchivedSortOrder, 'asc');
    assert.equal(bootedAsc.hooks.getState().archivedSortOrder, 'asc');
    bootedAsc.doc.querySelector('#coord-task-detail-tab-archived').click();
    await new Promise((r) => setTimeout(r, 25));
    const bootedDetailIds = bootedAsc.doc
      .querySelectorAll('#coord-task-detail-body .pt-ctask-detail-arch-list .qrow')
      .map((r) => r.getAttribute('data-tid'));
    assert.deepEqual(bootedDetailIds, ['thr-883', 'thr-885', 'thr-894']);
  } finally {
    bootedAsc.cleanup();
  }
});

test('8. Archived tab desc/asc symmetry with inverted createdAt/archivedAt, timestamp-less sinking, and asc pagination', async () => {
  const mkCustomArch = ({ id, seq, createdAt, updatedAt, archivedAt }) => ({
    threadId: id,
    localId: id,
    projectSeq: seq,
    taskId: '',
    title: `Arch ${id}`,
    branch: `thread/${id}`,
    archived: true,
    bucket: 'archived',
    status: 'COMPLETED',
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
  });

  // Case A: Inverted createdAt vs archivedAt (oldest created was archived most recently; backend input in createdAt DESC order)
  const invertedArch = [
    mkCustomArch({ id: 'thr-new-cre', seq: 20, createdAt: '2026-12-12T10:00:00Z', archivedAt: '2026-12-10T10:00:00Z' }),
    mkCustomArch({ id: 'thr-mid', seq: 15, createdAt: '2026-12-11T10:00:00Z', archivedAt: '2026-12-11T10:00:00Z' }),
    mkCustomArch({ id: 'thr-old-cre', seq: 5, createdAt: '2026-12-01T10:00:00Z', archivedAt: '2026-12-12T10:00:00Z' }),
    mkCustomArch({ id: 'thr-bad-ts', seq: 99, createdAt: 'not-a-date', updatedAt: '', archivedAt: null }),
    mkCustomArch({ id: 'thr-no-ts', seq: 88 }),
  ];

  // Case B: 25 timestamped threads in scrambled order to verify asc pagination (> 20) without duplicates/displacement
  const paged25 = [];
  for (let i = 1; i <= 25; i += 1) {
    const id = `thr-p${String(i).padStart(2, '0')}`;
    const day = String(i).padStart(2, '0');
    paged25.push(
      mkCustomArch({
        id,
        seq: i,
        createdAt: `2026-11-${day}T00:00:00Z`,
        archivedAt: `2026-12-${day}T00:00:00Z`,
      }),
    );
  }
  const scrambledPaged25 = [...paged25].reverse();

  let activeArchivedList = invertedArch;
  const curSnap = makeSnap({ tasks: [], threads: [], archivedThreads: [] });
  curSnap.archivedCount = activeArchivedList.length;
  curSnap.archivedDigest = 'sym-a1';
  curSnap.locale = 'zh-CN';

  const env = await bootResponsiveVm({
    getSnap: () => ({ ...curSnap, archivedThreads: activeArchivedList, archivedCount: activeArchivedList.length }),
    initialWidth: 820,
    initialLocale: 'zh-CN',
  });
  try {
    const { doc, hooks } = env;
    hooks.switchBoardTab('archived');
    await new Promise((r) => setTimeout(r, 30));
    const readIds = () => doc.querySelectorAll('#archived-list .qrow').map((r) => r.getAttribute('data-tid'));

    // Desc sorts by archivedAt DESC while timestamp-less/invalid sink to bottom (no NaN)
    assert.deepEqual(readIds(), ['thr-old-cre', 'thr-mid', 'thr-new-cre', 'thr-bad-ts', 'thr-no-ts']);

    // Asc strictly reverses timestamped order while timestamp-less/invalid STILL sink to bottom
    doc.getElementById('btn-arch-sort-asc').click();
    assert.deepEqual(readIds(), ['thr-new-cre', 'thr-mid', 'thr-old-cre', 'thr-no-ts', 'thr-bad-ts']);

    // Switch to 25 threads in Asc mode and click load-more -> strict thr-p01..thr-p25 with zero duplicates
    activeArchivedList = scrambledPaged25;
    curSnap.archivedDigest = 'sym-p25';
    await hooks.refreshBoard(true);
    await new Promise((r) => setTimeout(r, 40));
    const page1Ids = readIds();
    assert.equal(page1Ids.length, 20);
    assert.equal(page1Ids[0], 'thr-p01');
    assert.equal(page1Ids[19], 'thr-p20');

    const loadMoreBtn = doc.querySelector('#archived-list button[data-action="arch-load-more"]');
    assert.ok(loadMoreBtn);
    loadMoreBtn.click();
    const allIds = readIds();
    assert.equal(allIds.length, 25);
    assert.equal(new Set(allIds).size, 25);
    assert.deepEqual(
      allIds,
      Array.from({ length: 25 }, (_, idx) => `thr-p${String(idx + 1).padStart(2, '0')}`),
    );
  } finally {
    env.cleanup();
  }
});
