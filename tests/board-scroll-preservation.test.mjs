import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function createGeometryMiniDom(initialHtml = '') {
  const elementsById = new Map();
  let parseFragment = null;

  const decodeEntities = (s) =>
    String(s || '')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');

  class MiniClassList {
    constructor(el) {
      this._el = el;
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

  function matchesSimpleSelector(el, rawSel) {
    const sel = String(rawSel || '').trim();
    if (!sel || !el || el.nodeType !== 1) return false;
    const parts = sel.split(/\s+/);
    if (parts.length > 1) {
      const last = parts[parts.length - 1];
      if (!matchesSimpleSelector(el, last)) return false;
      let cur = el.parentNode;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        while (cur && !matchesSimpleSelector(cur, parts[i])) {
          cur = cur.parentNode;
        }
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    }

    let rest = sel;
    const tagMatch = rest.match(/^[a-zA-Z0-9-]+/);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest[0] === '#') {
        const m = rest.slice(1).match(/^[^.#\[]+/);
        if (!m || el.id !== m[0]) return false;
        rest = rest.slice(1 + m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.slice(1).match(/^[^.#\[]+/);
        if (!m || !el.classList.contains(m[0])) return false;
        rest = rest.slice(1 + m[0].length);
      } else if (rest[0] === '[') {
        const end = rest.indexOf(']');
        if (end < 0) return false;
        const inner = rest.slice(1, end);
        const eq = inner.indexOf('=');
        if (eq >= 0) {
          const k = inner.slice(0, eq).trim();
          const v = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          if (el.getAttribute(k) !== v) return false;
        } else if (!el.hasAttribute(inner.trim())) {
          return false;
        }
        rest = rest.slice(end + 1);
      } else {
        return false;
      }
    }
    return true;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g']);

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
      item(i) {
        return entries[Number(i)] || null;
      },
      getNamedItem(name) {
        return entries.find((a) => a.name === String(name)) || null;
      },
      [Symbol.iterator]: function* () {
        for (let i = 0; i < entries.length; i += 1) yield entries[i];
      },
    };
    for (let i = 0; i < entries.length; i += 1) {
      view[i] = entries[i];
    }
    return view;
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
      this._children.push(node);
      return node;
    }
  }

  class MiniElement {
    constructor(tagName, ownerDoc, namespaceURI = '') {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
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
      this.checked = false;
      this._open = false;
      this.style = {};
      this._title = '';
      this._scrollTop = 0;
      this.clientHeight = 600;
      this.offsetWidth = 380;
      this._explicitHeight = null;
      this._onBeforeInnerHtmlClear = null;
      this._onAfterInnerHtmlSet = null;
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

    get scrollTop() {
      return this._scrollTop;
    }
    set scrollTop(v) {
      const n = Number(v);
      const maxScroll = Math.max(0, this.scrollHeight - this.clientHeight);
      this._scrollTop = Number.isFinite(n) ? Math.max(0, Math.min(maxScroll, n)) : 0;
    }

    get scrollHeight() {
      if (this._ownerDoc && typeof this._ownerDoc._computeElementHeight === 'function') {
        return this._ownerDoc._computeElementHeight(this);
      }
      return this.clientHeight;
    }

    getBoundingClientRect() {
      if (this._ownerDoc && typeof this._ownerDoc._computeBoundingRect === 'function') {
        return this._ownerDoc._computeBoundingRect(this);
      }
      return { top: 0, left: 0, width: 380, height: 0, right: 380, bottom: 0 };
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
      for (const ch of this._children) ch.parentNode = null;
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
      this._innerHTMLWrites += 1;
      const raw = String(html ?? '');
      this._lastRawHtml = raw;
      this._textContent = '';
      for (const ch of this._children) ch.parentNode = null;
      this._children.length = 0;
      if (typeof this._onBeforeInnerHtmlClear === 'function') {
        this._onBeforeInnerHtmlClear(this);
      }
      const nodes = parseFragment(raw, this._ownerDoc, this.namespaceURI);
      for (const n of nodes) this.appendChild(n);
      if (typeof this._onAfterInnerHtmlSet === 'function') {
        this._onAfterInnerHtmlSet(this);
      }
    }

    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrParts = [];
      for (const [k, v] of this._attrs.entries()) {
        if (k === 'hidden' || k === 'disabled' || k === 'open') {
          attrParts.push(k);
        } else {
          attrParts.push(`${k}="${v}"`);
        }
      }
      const openTag = attrParts.length ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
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
      } else if (key === 'hidden') this._hidden = true;
      else if (key === 'open') this._open = true;
      else if (key === 'value') this._value = val;
      else if (key === 'title') this._title = val;
      else if (key === 'disabled') this._disabled = true;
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
      else if (key === 'open') this._open = false;
      else if (key === 'title') this._title = '';
      else if (key === 'disabled') this._disabled = false;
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
      const groups = String(selector || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const out = [];
      const seen = new Set();
      const walk = (node) => {
        for (const ch of node._children || []) {
          if (groups.some((g) => matchesSimpleSelector(ch, g)) && !seen.has(ch)) {
            seen.add(ch);
            out.push(ch);
          }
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
      ev.target = ev.target || this;
      let stopped = false;
      ev.stopPropagation = () => {
        stopped = true;
      };
      ev.preventDefault = () => {};
      const chain = [];
      let cur = this;
      while (cur && !stopped) {
        chain.unshift(cur);
        cur = cur.parentNode;
      }
      for (const node of chain) {
        if (stopped) break;
        ev.currentTarget = node;
        for (const item of node._listeners) {
          if (item.type === ev.type && item.capture) item.fn(ev);
          if (stopped) break;
        }
      }
      const bubbles = ev.bubbles !== false;
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        if (stopped) break;
        if (!bubbles && i < chain.length - 1) break;
        const node = chain[i];
        ev.currentTarget = node;
        for (const item of node._listeners) {
          if (item.type === ev.type && !item.capture) item.fn(ev);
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
    scrollIntoView() {}
  }

  const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);
  parseFragment = function parseFragmentImpl(html, ownerDoc, parentNs = HTML_NS) {
    const root = new MiniFragment();
    root.namespaceURI = parentNs;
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
      const curParent = stack[stack.length - 1];
      const ns = tag === 'svg' || curParent?.namespaceURI === SVG_NS || SVG_TAGS.has(tag) ? SVG_NS : HTML_NS;
      const el = new MiniElement(tag, ownerDoc, ns);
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
      if (parent && parent.nodeType === 1 && parent._children.length === 0) {
        parent._textContent += decodeEntities(tailText);
      }
    }
    return root._children;
  };

  const bodyEl = new MiniElement('BODY', null);
  const docEl = new MiniElement('HTML', null);
  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: docEl,
    body: bodyEl,
    _docListeners: [],
    _computeElementHeight: null,
    _computeBoundingRect: null,
    createElement: (tag) => new MiniElement(tag, doc),
    createElementNS: (ns, tag) => new MiniElement(tag, doc, ns),
    createDocumentFragment: () => new MiniFragment(),
    getElementById: (id) => {
      if (!id) return null;
      const walked = bodyEl.querySelector(`#${id}`);
      if (walked) return walked;
      if (!elementsById.has(id)) {
        const el = new MiniElement('div', doc);
        el.id = id;
        elementsById.set(id, el);
      }
      return elementsById.get(id);
    },
    querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
    querySelector: (sel) => bodyEl.querySelector(sel),
    addEventListener: (type, fn) => {
      doc._docListeners.push({ type, fn });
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

  return { doc, MiniElement };
}

function attachRealisticBoardLayout(doc, { overviewTopHeightFn = null } = {}) {
  const boardBody = doc.getElementById('board-body');
  const BOARD_TOP_INSET = 80;

  const measureNodeHeight = (el) => {
    if (!el || el.hidden) return 0;
    if (el.id === 'o2-overview-top') {
      if (typeof overviewTopHeightFn === 'function') {
        return overviewTopHeightFn(el);
      }
      if (!el.children.length) return 0;
      const runRows = el.querySelectorAll('.running-card .qrow').length;
      return 120 + runRows * 46;
    }
    if (el.id === 'goal-card') return 90;
    if (el.id === 'decisions-panel') {
      if (el.hidden || !el.children.length) return 0;
      const decCards = el.querySelectorAll('.decision-card').length;
      return 44 + decCards * 88;
    }
    if (el.id === 'migration-transition-banner') return el.hidden ? 0 : 80;
    if (el.id === 'external-codex-section') {
      if (el.hidden || !el.children.length) return 0;
      const extCards = el.querySelectorAll('.ext-codex-card').length;
      return 48 + extCards * 100;
    }
    if (el.id === 'o2-threads-section') {
      if (el.hidden || !el.children.length) return 0;
      let sum = 0;
      for (const ch of el.children) {
        if (!ch.hidden) sum += measureNodeHeight(ch);
      }
      return sum;
    }
    if (el.id === 'o2-threads-list') {
      if (el.hidden || !el.children.length) return 0;
      let sum = 0;
      for (const ch of el.children) sum += measureNodeHeight(ch);
      return sum;
    }
    if (el.id === 'coord-tasks-groups') {
      let sum = 0;
      for (const ch of el.children) sum += measureNodeHeight(ch);
      return sum;
    }
    if (el.id === 'coord-tasks-ungrouped') {
      if (el.hidden) return 0;
      const list = el.querySelector('.pt-ctask-ungrouped-list');
      return 42 + (list && !list.hidden ? measureNodeHeight(list) : 0);
    }
    if (el.classList.contains('pt-ctask-card')) {
      const body = [...el.children].find((c) => c.classList.contains('pt-ctask-body'));
      if (!body || body.hidden) return 46;
      const threads = body.querySelectorAll('.o2-th');
      if (threads.length) {
        let thSum = 0;
        for (const th of threads) thSum += measureNodeHeight(th);
        return 104 + thSum;
      }
      return 120;
    }
    if (el.classList.contains('o2-th')) {
      return el.classList.contains('open') ? 230 : 84;
    }
    if (el.classList.contains('qrow')) return 60;
    if (el.classList.contains('ext-codex-card')) return 100;
    if (el.classList.contains('wt-card')) return 90;
    if (el.id === 'archived-subtabs') return el.hidden ? 0 : 38;
    if (el.id === 'archived-card') {
      if (el.hidden) return 0;
      const rows = el.querySelectorAll('#archived-list .qrow').length;
      return 56 + rows * 60;
    }
    if (el.id === 'archived-tasks-section') {
      if (el.hidden) return 0;
      const items = el.querySelectorAll('.pt-ctask-arch-task-item').length;
      return 44 + items * 90;
    }
    if (el.classList.contains('pt-ctask-arch-task-item')) return 90;
    if (el.id === 'lib-wt-list') {
      const wts = el.querySelectorAll('.wt-card').length;
      return wts ? wts * 90 : 60;
    }
    if (el.classList.contains('mem-editor-card')) return 340;
    if (el.id === 'mem-topics-section') {
      if (el.hidden) return 0;
      const tcs = el.querySelectorAll('.mem-topic-card').length;
      return 42 + tcs * 80;
    }
    if (el.classList.contains('mem-topic-card')) return 80;
    if (el.children.length > 0) {
      let sum = 0;
      for (const ch of el.children) sum += measureNodeHeight(ch);
      return sum;
    }
    return 40;
  };

  const computeOffsets = () => {
    const offsets = new Map();
    const walkVertical = (node, startY) => {
      if (!node || node.hidden) return startY;
      offsets.set(node, { top: startY, height: measureNodeHeight(node) });
      if (node.id === 'board-body') {
        let y = 12;
        for (const ch of node.children) {
          if (ch.id === 'dispatch-drawer' && !ch.classList.contains('open')) continue;
          if (ch.hidden) continue;
          y = walkVertical(ch, y);
        }
        return y + 32;
      }
      if (
        node.id === 'threads-pane' ||
        node.id === 'library-pane' ||
        node.id === 'library-memory-pane' ||
        node.id === 'archived-pane' ||
        node.id === 'threads-cards' ||
        node.id === 'o2-threads-section' ||
        node.id === 'o2-threads-list' ||
        node.id === 'coord-tasks-groups' ||
        node.id === 'archived-list' ||
        node.id === 'coord-tasks-arch-sec-body' ||
        node.id === 'mem-topics-section' ||
        node.id === 'mem-topics-list' ||
        ((node.parentNode?.id === 'library-pane' || node.parentNode?.id === 'library-memory-pane') &&
          Boolean(node.querySelector('#lib-wt-list')))
      ) {
        let y = startY;
        for (const ch of node.children) {
          y = walkVertical(ch, y);
        }
        return startY + measureNodeHeight(node);
      }
      if (node.classList.contains('pt-ctask-card')) {
        const body = [...node.children].find((c) => c.classList.contains('pt-ctask-body'));
        if (body && !body.hidden) {
          let y = startY + 104;
          for (const th of body.querySelectorAll('.o2-th')) {
            y = walkVertical(th, y);
          }
        }
        return startY + measureNodeHeight(node);
      }
      if (node.id === 'external-codex-section') {
        const list = node.querySelector('.ext-codex-list');
        if (list) {
          let y = startY + 48;
          for (const card of list.querySelectorAll('.ext-codex-card')) {
            y = walkVertical(card, y);
          }
        }
        return startY + measureNodeHeight(node);
      }
      if (node.id === 'lib-wt-list') {
        let y = startY;
        for (const wt of node.querySelectorAll('.wt-card')) {
          y = walkVertical(wt, y);
        }
        return startY + measureNodeHeight(node);
      }
      if (node.id === 'coord-tasks-ungrouped') {
        const list = node.querySelector('.pt-ctask-ungrouped-list');
        if (list && !list.hidden) {
          let y = startY + 42;
          for (const th of list.children) {
            y = walkVertical(th, y);
          }
        }
        return startY + measureNodeHeight(node);
      }
      if (node.id === 'archived-card') {
        const list = node.querySelector('#archived-list');
        if (list) {
          let y = startY + 56;
          for (const row of list.querySelectorAll('.qrow')) {
            y = walkVertical(row, y);
          }
        }
        return startY + measureNodeHeight(node);
      }
      if (node.id === 'archived-tasks-section') {
        const body = node.querySelector('#coord-tasks-arch-sec-body');
        if (body && !body.hidden) {
          let y = startY + 44;
          for (const item of body.querySelectorAll('.pt-ctask-arch-task-item')) {
            y = walkVertical(item, y);
          }
        }
        return startY + measureNodeHeight(node);
      }
      return startY + measureNodeHeight(node);
    };
    walkVertical(boardBody, 0);
    return offsets;
  };

  doc._computeElementHeight = (el) => {
    if (el === boardBody) {
      const activePane = [...boardBody.children].find(
        (ch) => !ch.hidden && (ch.id === 'threads-pane' || ch.id === 'library-pane' || ch.id === 'archived-pane'),
      );
      return activePane ? Math.max(boardBody.clientHeight, measureNodeHeight(activePane) + 44) : boardBody.clientHeight;
    }
    return measureNodeHeight(el);
  };

  doc._computeBoundingRect = (el) => {
    if (el === boardBody) {
      return {
        top: BOARD_TOP_INSET,
        left: 0,
        width: 380,
        height: boardBody.clientHeight,
        right: 380,
        bottom: BOARD_TOP_INSET + boardBody.clientHeight,
      };
    }
    const offsets = computeOffsets();
    const box = offsets.get(el);
    if (!box) {
      return { top: 0, left: 0, width: 380, height: 0, right: 380, bottom: 0 };
    }
    const top = BOARD_TOP_INSET + box.top - boardBody.scrollTop;
    return {
      top,
      left: 0,
      width: 380,
      height: box.height,
      right: 380,
      bottom: top + box.height,
    };
  };

  return { boardBody };
}

async function bootScrollBoardSandbox({
  getStateSnap,
  getAllTasks = null,
  getArchivedThreads = null,
  getExternalCodex = null,
  getThreadDetail = null,
  overviewTopHeightFn = null,
  workspaceUris = null,
  allowReconcileMethods = true,
} = {}) {
  const htmlSrc = readLf(INDEX_HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc } = createGeometryMiniDom(htmlSrc);
  const { boardBody } = attachRealisticBoardLayout(doc, { overviewTopHeightFn });

  if (!allowReconcileMethods) {
    // Strip insertBefore/replaceChildren on list & top containers to exercise raw innerHTML clamping path
    for (const id of ['threads-cards', 'board-body']) {
      const el = doc.getElementById(id);
      if (el) {
        el.insertBefore = undefined;
        el.replaceChildren = undefined;
      }
    }
    doc.createDocumentFragment = undefined;
  }

  let nextIntervalId = 1;
  const activeIntervals = new Map();
  const storageStore = new Map();

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_SCROLL_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    renderO2ThreadsSection,\n` +
      `    renderArchivedPane,\n` +
      `    renderArchivedTasksSection,\n` +
      `    renderDecisionsPanel,\n` +
      `    renderExternalCodexSection,\n` +
      `    loadExternalCodexSessions,\n` +
      `    applyExternalCodexArchiveLocalState,\n` +
      `    switchBoardTab,\n` +
      `    openThreadDrawer,\n` +
      `    closeThreadDrawer,\n` +
      `    openSettingsScreen,\n` +
      `    closeSettingsScreen,\n` +
      `    resetScopeOnConversationChange,\n` +
      `    syncElementAttributes,\n` +
      `    reconcileKeyedChildren,\n` +
      `    patchCoordTaskCard,\n` +
      `    updateOverviewTopDom,\n` +
      `    updateThreadsListDom,\n` +
      `    beginBoardScrollPreserve,\n` +
      `    endBoardScrollPreserve,\n` +
      `    markBoardDomMutated,\n` +
      `    getScrollPreserveDepth: () => beginBoardScrollPreserve._depth || 0,\n` +
      `    getState: () => ({\n` +
      `      boardScrollTop,\n` +
      `      currentTab,\n` +
      `      activeScopeKey,\n` +
      `      openThreadId,\n` +
      `      settingsScreenOpen,\n` +
      `      externalCodexExpanded,\n` +
      `      lastOverviewTopRenderKey,\n` +
      `      lastThreadsCardsRenderKey,\n` +
      `      lastArchivedRenderKey,\n` +
      `      lastArchivedTasksSecRenderKey,\n` +
      `      archivedTasksSectionExpanded,\n` +
      `    }),\n` +
      `    setArchivedTasksExpanded: (v) => { archivedTasksSectionExpanded = Boolean(v); },\n` +
      `    setExternalCodexExpanded: (v) => { externalCodexExpanded = Boolean(v); },\n` +
      `    setBoardScrollTopState: (v) => { boardScrollTop = v; },\n` +
      `  };\n})();\n`,
  );

  const fetchStub = async (rawUrl) => {
    const url = String(rawUrl || '');
    const makeRes = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });
    if (url.startsWith('/api/state')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      if (qs.get('archivedOnly') === '1' && typeof getArchivedThreads === 'function') {
        return makeRes(getArchivedThreads(getStateSnap()));
      }
      return makeRes(getStateSnap());
    }
    if (url.startsWith('/api/thread?')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const tid = qs.get('threadId') || '';
      if (typeof getThreadDetail === 'function') {
        return makeRes(getThreadDetail(tid, getStateSnap()));
      }
      const th = (getStateSnap().threads || []).find((x) => x.threadId === tid) || {
        threadId: tid,
        title: tid,
        status: 'IDLE',
        bucket: 'idle',
      };
      return makeRes({ ok: true, scopeKey: getStateSnap().scopeKey, thread: th, items: [], history: [] });
    }
    if (url.startsWith('/api/external_codex_sessions')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      if (typeof getExternalCodex === 'function') {
        return makeRes(getExternalCodex(qs, getStateSnap()));
      }
      return makeRes({ ok: true, scopeKey: getStateSnap().scopeKey, sessions: [] });
    }
    if (url.startsWith('/api/tasks')) {
      return makeRes({
        ok: true,
        scopeKey: getStateSnap().scopeKey,
        tasks: typeof getAllTasks === 'function' ? getAllTasks() : getStateSnap().tasks || [],
        serverInfo: getStateSnap().serverInfo,
      });
    }
    if (url.startsWith('/api/memory')) {
      return makeRes({
        ok: true,
        path: '/repo/.agents/rules/project-memory.md',
        content: '# Memory\n\nRule line.',
        topics: [
          { id: 'topic-1', title: 'Topic 1', summary: 'S1', lineCount: 10, byteSize: 300, keywords: ['a'] },
          { id: 'topic-2', title: 'Topic 2', summary: 'S2', lineCount: 12, byteSize: 320, keywords: ['b'] },
          { id: 'topic-3', title: 'Topic 3', summary: 'S3', lineCount: 14, byteSize: 340, keywords: ['c'] },
          { id: 'topic-4', title: 'Topic 4', summary: 'S4', lineCount: 16, byteSize: 360, keywords: ['d'] },
          { id: 'topic-5', title: 'Topic 5', summary: 'S5', lineCount: 18, byteSize: 380, keywords: ['e'] },
        ],
        budget: { lineCount: 3, byteSize: 24, softMaxLines: 60, softMaxBytes: 4096 },
        serverInfo: getStateSnap().serverInfo,
      });
    }
    if (url.startsWith('/api/models')) return makeRes({ ok: true, locale: 'zh-CN', models: [] });
    if (url.startsWith('/api/settings')) {
      return makeRes({
        ok: true,
        scopeKey: getStateSnap().scopeKey,
        settings: { defaults: {}, projects: {} },
        effective: { scopeKey: getStateSnap().scopeKey, codex: {} },
        serverInfo: getStateSnap().serverInfo,
      });
    }
    if (url.startsWith('/api/plugin_update')) {
      return makeRes({ ok: true, supported: true, channel: 'stable', serverInfo: getStateSnap().serverInfo });
    }
    if (url.startsWith('/api/codex_probe')) {
      return makeRes({ ok: true, installed: false, loginStatus: { loggedIn: false }, serverInfo: getStateSnap().serverInfo });
    }
    return makeRes({ ok: true });
  };

  const sandbox = {
    window: {
      location: { search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', display: 'block' }),
      localStorage: {
        getItem: (k) => (storageStore.has(String(k)) ? storageStore.get(String(k)) : null),
        setItem: (k, v) => storageStore.set(String(k), String(v)),
        removeItem: (k) => storageStore.delete(String(k)),
      },
      sidecar: {
        getWorkspaceUris: async () =>
          typeof workspaceUris === 'function'
            ? workspaceUris()
            : Array.isArray(workspaceUris)
              ? workspaceUris
              : [getStateSnap().workspacePath || '/repo-scroll'],
        getConversationId: async () => 'conv-coord-scroll',
        onWorkspaceChange: () => {},
        onConversationChange: () => {},
      },
      marked: { parse: (md) => `<p>${md}</p>`, use: () => {} },
      DOMPurify: { sanitize: (h) => h },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    },
    document: doc,
    location: { search: '' },
    navigator: { clipboard: { writeText: async () => {} }, language: 'zh-CN' },
    getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', display: 'block' }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    fetch: fetchStub,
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
      const id = nextIntervalId++;
      activeIntervals.set(id, ms);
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
  const hooks = sandbox.__PT_SCROLL_HOOKS;
  await hooks.startPromise;

  return {
    doc,
    boardBody,
    hooks,
    cleanup: () => {
      for (const id of [...activeIntervals.keys()]) {
        activeIntervals.delete(id);
      }
    },
  };
}

function makeGroupedBoardSnap({
  scopeKey = '/repo-scroll',
  toolTick = 1,
  workingCount = 3,
  totalThreads = 6,
  decisions = [],
  archivedCount = 0,
} = {}) {
  const tasks = [
    {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Task Group Alpha',
      status: 'active',
      counts: { active: 3, archived: 0, total: 3 },
      updatedAt: '2026-12-01T08:00:00.000Z',
    },
    {
      taskKey: 'tsk-002',
      localId: 'tsk-002',
      title: 'Task Group Beta',
      status: 'active',
      counts: { active: totalThreads - 3, archived: 0, total: totalThreads - 3 },
      updatedAt: '2026-12-01T08:01:00.000Z',
    },
  ];
  const threads = [];
  for (let i = 1; i <= totalThreads; i += 1) {
    const isWorking = i > totalThreads - workingCount;
    threads.push({
      threadId: `thr-00${i}`,
      localId: `thr-00${i}`,
      projectSeq: i,
      taskId: i <= 3 ? 'tsk-001' : 'tsk-002',
      taskLocalId: i <= 3 ? 'tsk-001' : 'tsk-002',
      title: `Worker Thread ${i}`,
      status: isWorking ? 'RUNNING' : 'IDLE',
      bucket: isWorking ? 'working' : 'idle',
      runState: isWorking ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
      activeTool: isWorking ? (toolTick % 2 === 1 ? 'read_file' : 'run_command') : '',
      activeToolObj: isWorking
        ? {
            category: toolTick % 2 === 1 ? 'read' : 'cmd',
            target: toolTick % 2 === 1 ? `src/mod-${toolTick}.mjs` : `node --test suite-${toolTick}`,
          }
        : null,
      stepsProgress: { done: toolTick, total: 5 },
      stepsList: [
        { title: 'Inspect', status: 'done' },
        { title: 'Patch', status: isWorking ? 'in_progress' : 'done' },
        { title: 'Verify', status: isWorking ? 'pending' : 'done' },
      ],
      toolStepCount: 4 + toolTick,
      archived: false,
      updatedAt: '2026-12-01T08:05:00.000Z',
      createdAt: '2026-12-01T08:00:00.000Z',
      duration: isWorking
        ? { completedMs: 1000 * toolTick, activeRunStartedAt: '2026-12-01T08:04:00.000Z', turns: 1 }
        : { completedMs: 5000, turns: 1 },
    });
  }
  return {
    scopeKey,
    scopeKind: 'workspace',
    projectId: `proj:${scopeKey}`,
    workspacePath: scopeKey,
    workspaceName: scopeKey.split('/').pop() || 'repo',
    hasGitRepo: true,
    locale: 'zh-CN',
    coordinator: { conversationId: 'conv-coord-scroll', title: '[Coordinator] Scroll', runState: 'RUN_STATE_IDLE' },
    tasks,
    tasksDigest: `digest:${scopeKey}:${tasks.length}`,
    archivedTasksCount: 1,
    threads,
    archivedCount,
    archivedDigest: `${archivedCount}:digest`,
    decisions,
    serverInfo: {
      startedVersion: '2.1.1',
      diskVersion: '2.1.1',
      apiRevision: 24,
      capabilities: [
        'compact_state_payload',
        'coordinator_tasks',
        'external_codex_sessions',
        'thread_duration',
        'batch_archive_worktrees',
        'decision_custom_reply',
      ],
    },
  };
}

test('Static CSS & frontend hygiene: dynamic board regions enforce overflow-anchor: none, .pt-ctask-card avoids 112px content-visibility collapse, zero U+00B7, strict LF', () => {
  const selfRaw = readFileSync(new URL(import.meta.url), 'utf8');
  const appSrc = readLf(APP_JS_PATH);
  const cssSrc = readLf(THEME_CSS_PATH);

  assert.equal(selfRaw.includes('\r\n'), false, 'board-scroll-preservation.test.mjs must use strict LF');
  assert.equal(selfRaw.includes('\u00B7'), false, 'board-scroll-preservation.test.mjs must not contain U+00B7');
  assert.equal(appSrc.includes('\u00B7'), false, 'app.js must not contain U+00B7');
  assert.equal(cssSrc.includes('\u00B7'), false, 'theme.css must not contain U+00B7');
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 50;/);
  assert.match(cssSrc, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);/);

  // 1. Scroll container & all dynamic board regions must enforce overflow-anchor: none
  assert.match(cssSrc, /\.board-body,\s*\n\.main\s*\{[\s\S]*?overflow-y:\s*auto;[\s\S]*?overflow-anchor:\s*none;/);
  const dynamicRuleMatch = cssSrc.match(
    /\.decisions-panel,\s*\n\.o2-overview-top,\s*\n\.o2-threads-list,\s*\n\.pt-ctask-groups,\s*\n\.pt-ctask-ungrouped,\s*\n\.ext-codex-section,\s*\n#archived-list,\s*\n#coord-tasks-arch-sec-body,\s*\n#lib-wt-list,\s*\n#mem-topics-list\s*\{[\s\S]*?overflow-anchor:\s*none;/,
  );
  assert.ok(dynamicRuleMatch, 'All dynamic board regions must disable Chromium scroll anchoring');

  // 2. Chat stream must NOT set overflow-anchor: none
  const chatStreamBlock = cssSrc.match(/#thread-screen\s+\.chat-stream\s*\{[\s\S]*?\}/);
  assert.ok(chatStreamBlock, 'Expected #thread-screen .chat-stream CSS rule');
  assert.doesNotMatch(chatStreamBlock[0], /overflow-anchor:\s*none/);

  // 3. .pt-ctask-card group container must not use content-visibility: auto; leaf cards keep it
  const taskCardBlock = cssSrc.match(/\.pt-ctask-card\s*\{[\s\S]*?\}/);
  assert.ok(taskCardBlock, 'Expected .pt-ctask-card rule');
  assert.doesNotMatch(taskCardBlock[0], /content-visibility:\s*auto/);
  assert.match(cssSrc, /\.o2-th\s*\{[\s\S]*?content-visibility:\s*auto;\s*contain-intrinsic-size:/);
  assert.match(cssSrc, /\.qrow\s*\{[\s\S]*?content-visibility:\s*auto;\s*contain-intrinsic-size:/);
  assert.match(cssSrc, /\.ext-codex-card\s*\{[\s\S]*?content-visibility:\s*auto;\s*contain-intrinsic-size:/);
});

test('Bottom scroll position (scrollTop = 900) stays pinned across polling updates even when innerHTML replacement clamps scrollTop to 320 mid-render', async () => {
  // Part A: Real DOM reconciliation path preserves card nodes & scrollTop across polls
  let curSnap = makeGroupedBoardSnap({ toolTick: 1, workingCount: 3, totalThreads: 6 });
  const envReal = await bootScrollBoardSandbox({ getStateSnap: () => curSnap });
  try {
    const { doc, boardBody, hooks } = envReal;
    const listEl = doc.getElementById('o2-threads-list');
    const firstTaskCard = listEl.querySelector('.pt-ctask-card[data-task-key="tsk-001"]');
    const runningThreadCard = listEl.querySelector('.o2-th[data-th-card="thr-006"]');
    assert.ok(firstTaskCard && runningThreadCard);

    const maxScroll = Math.max(0, boardBody.scrollHeight - boardBody.clientHeight);
    assert.ok(maxScroll >= 900, `Expected tall board (>= 900px scrollable), got maxScroll=${maxScroll}`);
    boardBody.clientHeight = Math.max(200, boardBody.scrollHeight - 900);
    boardBody.scrollTop = 900;
    assert.equal(boardBody.scrollTop, 900);

    // Poll updates running thread tool name & step count
    curSnap = makeGroupedBoardSnap({ toolTick: 2, workingCount: 3, totalThreads: 6 });
    await hooks.refreshBoard(false);

    assert.equal(
      listEl.querySelector('.pt-ctask-card[data-task-key="tsk-001"]'),
      firstTaskCard,
      'In-place reconciliation must preserve existing .pt-ctask-card DOM node',
    );
    assert.equal(
      listEl.querySelector('.o2-th[data-th-card="thr-006"]'),
      runningThreadCard,
      'In-place reconciliation must preserve existing .o2-th DOM node so content-visibility remembered size stays intact',
    );
    assert.match(runningThreadCard.innerHTML, /node --test suite-2/);
    assert.equal(boardBody.scrollTop, 900, 'scrollTop must stay at bottom (900) after poll');
  } finally {
    envReal.cleanup();
  }

  // Part B: Simulated innerHTML height collapse clamping scrollTop down to 320 mid-render -> restored to 900!
  let clampSnap = makeGroupedBoardSnap({ toolTick: 1, workingCount: 3, totalThreads: 6 });
  const envClamp = await bootScrollBoardSandbox({
    getStateSnap: () => clampSnap,
    allowReconcileMethods: false,
  });
  try {
    const { doc, boardBody, hooks } = envClamp;
    const listEl = doc.getElementById('o2-threads-list');
    const topEl = doc.getElementById('o2-overview-top');
    assert.ok(listEl && topEl);

    boardBody.clientHeight = Math.max(200, boardBody.scrollHeight - 900);
    boardBody.scrollTop = 900;
    assert.equal(boardBody.scrollTop, 900);

    // Simulate browser clamping scrollTop to 320 when innerHTML clears DOM subtree before inserting new nodes
    let clampTriggeredCount = 0;
    const installClampHook = (el) => {
      el._onBeforeInnerHtmlClear = () => {
        clampTriggeredCount += 1;
        boardBody._scrollTop = 320;
      };
    };
    installClampHook(listEl);
    installClampHook(topEl);

    clampSnap = makeGroupedBoardSnap({ toolTick: 2, workingCount: 3, totalThreads: 6 });
    await hooks.refreshBoard(false);
    assert.ok(clampTriggeredCount >= 1, 'Test harness must exercise mid-render scrollTop clamping to 320');
    assert.equal(
      boardBody.scrollTop,
      900,
      'After renderBoard() finishes, scrollTop must be restored from 320 back to 900 with zero jump-back',
    );

    // Also test direct renderBoard() + renderO2ThreadsSection() invocation when clamped mid-render
    clampSnap = makeGroupedBoardSnap({ toolTick: 3, workingCount: 3, totalThreads: 6 });
    hooks.renderBoard(clampSnap);
    assert.equal(boardBody.scrollTop, 900, 'Direct renderBoard() must also restore scrollTop to 900');
  } finally {
    envClamp.cleanup();
  }
});

test('Height change in #o2-overview-top above viewport compensates middle scroll cleanly without out-of-bounds overflow, and top (scrollTop=0) stays at 0', async () => {
  let curSnap = makeGroupedBoardSnap({ toolTick: 1, workingCount: 2, totalThreads: 6 });
  const env = await bootScrollBoardSandbox({
    getStateSnap: () => curSnap,
    overviewTopHeightFn: (el) => {
      if (!el || !el.children || !el.children.length) return 0;
      const runRows = el.querySelectorAll('.running-card .qrow').length;
      // 2 rows -> 220px, 3 rows -> 300px (+80px), 1 row -> 160px (-140px from 300px)
      return runRows === 1 ? 160 : 60 + runRows * 80;
    },
  });
  try {
    const { doc, boardBody, hooks } = env;
    boardBody.clientHeight = 520;

    // 1. Scroll to middle (viewing thr-002 inside tsk-001 below #o2-overview-top)
    const targetCard = doc.querySelector('.o2-th[data-th-card="thr-002"]');
    assert.ok(targetCard);
    boardBody.scrollTop = 480;
    const containerRectBefore = boardBody.getBoundingClientRect();
    const cardRectBefore = targetCard.getBoundingClientRect();
    const visualOffsetBefore = cardRectBefore.top - containerRectBefore.top;
    assert.ok(visualOffsetBefore >= 0 && visualOffsetBefore < boardBody.clientHeight);

    // #o2-overview-top grows by +80px above viewport (2 running -> 3 running rows)
    curSnap = makeGroupedBoardSnap({ toolTick: 2, workingCount: 3, totalThreads: 6 });
    await hooks.refreshBoard(false);

    const cardAfterGrow = doc.querySelector('.o2-th[data-th-card="thr-002"]');
    const visualOffsetAfterGrow =
      cardAfterGrow.getBoundingClientRect().top - boardBody.getBoundingClientRect().top;
    assert.equal(boardBody.scrollTop, 560, 'Middle scrollTop must compensate +80px when #o2-overview-top grows above viewport');
    assert.equal(visualOffsetAfterGrow, visualOffsetBefore, 'Visible anchor card must stay at the exact same viewport offset');

    // 2. #o2-overview-top shrinks by -140px (3 running -> 1 running row); scrollTop compensates cleanly and stays within [0, maxScroll]
    curSnap = makeGroupedBoardSnap({ toolTick: 3, workingCount: 1, totalThreads: 6 });
    await hooks.refreshBoard(false);

    const maxScrollAfterShrink = Math.max(0, boardBody.scrollHeight - boardBody.clientHeight);
    assert.equal(boardBody.scrollTop, 420);
    assert.ok(boardBody.scrollTop >= 0 && boardBody.scrollTop <= maxScrollAfterShrink);

    // 3. When user is at top (scrollTop = 0), growth in #decisions-panel / #o2-overview-top must keep scrollTop at 0
    boardBody.scrollTop = 0;
    curSnap = makeGroupedBoardSnap({
      toolTick: 4,
      workingCount: 3,
      totalThreads: 6,
      decisions: [
        {
          id: 'dec-1',
          title: 'Confirm branch strategy',
          summary: 'Choose merge option',
          options: [{ id: 'opt-1', label: 'Proceed', action: 'send_coordinator' }],
        },
      ],
    });
    await hooks.refreshBoard(false);
    assert.equal(boardBody.scrollTop, 0, 'scrollTop=0 must stay pinned at top when above panels grow');
  } finally {
    env.cleanup();
  }
});

test('Tab switches and project scopeChanged reset scroll cleanly without interference, and Archived/Library polling keeps scroll steady', async () => {
  const archivedItems = Array.from({ length: 18 }, (_, i) => ({
    threadId: `thr-arch-${i + 1}`,
    localId: `thr-${String(100 + i).padStart(3, '0')}`,
    projectSeq: 100 + i,
    title: `Archived ${i + 1}`,
    status: 'IDLE',
    bucket: 'idle',
    archived: true,
    taskId: 'tsk-arch-1',
    updatedAt: '2026-12-01T07:00:00.000Z',
  }));
  const allTasks = [
    {
      taskKey: 'tsk-arch-1',
      localId: 'tsk-000',
      title: 'Archived Task',
      status: 'archived',
      counts: { active: 0, archived: 18, total: 18 },
      archivedAt: '2026-12-01T07:30:00.000Z',
    },
  ];
  let curSnap = makeGroupedBoardSnap({
    scopeKey: '/repo-alpha',
    toolTick: 1,
    workingCount: 3,
    totalThreads: 6,
    archivedCount: archivedItems.length,
  });

  const env = await bootScrollBoardSandbox({
    getStateSnap: () => curSnap,
    getAllTasks: () => allTasks,
    getArchivedThreads: () => ({
      ok: true,
      scopeKey: curSnap.scopeKey,
      archivedCount: archivedItems.length,
      archivedDigest: curSnap.archivedDigest,
      archivedThreads: archivedItems,
    }),
  });
  try {
    const { doc, boardBody, hooks } = env;
    boardBody.clientHeight = 420;
    boardBody.scrollTop = 700;
    assert.equal(boardBody.scrollTop, 700);

    // 1. Switching to Archived tab resets scrollTop to 0 (not stuck at 700 from Threads tab)
    hooks.switchBoardTab('archived');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(boardBody.scrollTop, 0, 'Switching to Archived tab must reset board scrollTop to 0');

    // Expand archived tasks and scroll down in Archived tab; background poll must keep scrollTop stable
    doc.getElementById('coord-tasks-arch-sec-toggle').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hooks.getState().archivedTasksSectionExpanded, true);
    assert.equal(doc.getElementById('coord-tasks-arch-sec-body').hidden, false);
    const archMax = Math.max(0, boardBody.scrollHeight - boardBody.clientHeight);
    assert.ok(archMax >= 300, `Expected scrollable archived pane, got ${archMax}`);
    boardBody.scrollTop = 300;
    curSnap = makeGroupedBoardSnap({
      scopeKey: '/repo-alpha',
      toolTick: 2,
      workingCount: 3,
      totalThreads: 6,
      archivedCount: archivedItems.length,
    });
    await hooks.refreshBoard(false);
    assert.equal(boardBody.scrollTop, 300, 'Background poll on Archived tab must preserve scrollTop');

    // 2. Switching to Library tab resets scrollTop to 0, and polling preserves Library scroll
    hooks.switchBoardTab('library');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(boardBody.scrollTop, 0, 'Switching to Library tab must reset board scrollTop to 0');
    const libMax = Math.max(0, boardBody.scrollHeight - boardBody.clientHeight);
    if (libMax >= 150) {
      boardBody.scrollTop = 150;
      curSnap = makeGroupedBoardSnap({
        scopeKey: '/repo-alpha',
        toolTick: 3,
        workingCount: 3,
        totalThreads: 6,
        archivedCount: archivedItems.length,
      });
      await hooks.refreshBoard(false);
      assert.equal(boardBody.scrollTop, 150, 'Background poll on Library tab must preserve scrollTop');
    }

    // 3. Switch back to Threads, scroll down, then project scopeChanged must reset scrollTop to 0
    hooks.switchBoardTab('threads');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(boardBody.scrollTop, 0);
    boardBody.scrollTop = 650;
    assert.equal(boardBody.scrollTop, 650);

    curSnap = makeGroupedBoardSnap({
      scopeKey: '/repo-beta',
      toolTick: 1,
      workingCount: 1,
      totalThreads: 4,
      archivedCount: 0,
    });
    await hooks.refreshBoard(false);
    assert.equal(boardBody.scrollTop, 0, 'scopeChanged project switch must reset scrollTop to 0');
    assert.equal(hooks.getState().boardScrollTop, 0);
  } finally {
    env.cleanup();
  }
});

test('Reconciliation enforces HTMLCollection/NamedNodeMap safety, SVG/style/class sync, cross-tag swap, and post-DOM renderKey updates', async () => {
  let curSnap = makeGroupedBoardSnap({ toolTick: 1, workingCount: 3, totalThreads: 6 });
  const env = await bootScrollBoardSandbox({ getStateSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const listEl = doc.getElementById('o2-threads-list');

    // 1. MiniElement.children behaves like real HTMLCollection (no .find/.map) & exposes iterable NamedNodeMap .attributes
    assert.equal(typeof listEl.children.find, 'undefined');
    assert.equal(typeof listEl.children.map, 'undefined');
    assert.ok(listEl.attributes && typeof listEl.attributes[Symbol.iterator] === 'function');

    // 2. syncElementAttributes cleans up removed/changed disabled, hidden, aria-expanded, data-rel-ts, title, class (no stray class=""), and style
    const tEl = doc.createElement('div');
    tEl.disabled = true;
    tEl.hidden = true;
    tEl.setAttribute('aria-expanded', 'true');
    tEl.setAttribute('data-rel-ts', '1700000000');
    tEl.title = 'old-tip';
    tEl.className = 'alpha beta';
    tEl.setAttribute('style', 'color: red; margin-top: 4px;');

    const nEl = doc.createElement('div');
    nEl.setAttribute('aria-expanded', 'false');
    nEl.setAttribute('style', 'color: blue; opacity: 0.9;');

    hooks.syncElementAttributes(tEl, nEl);
    assert.equal(tEl.disabled, false);
    assert.equal(tEl.hasAttribute('disabled'), false);
    assert.equal(tEl.hidden, false);
    assert.equal(tEl.hasAttribute('hidden'), false);
    assert.equal(tEl.getAttribute('aria-expanded'), 'false');
    assert.equal(tEl.getAttribute('data-rel-ts'), null);
    assert.equal(tEl.title, '');
    assert.equal(tEl.hasAttribute('title'), false);
    assert.equal(tEl.hasAttribute('class'), false);
    assert.equal(tEl.outerHTML.includes('class='), false);
    assert.equal(tEl.getAttribute('style'), 'color: blue; opacity: 0.9;');

    const emptyDiv = doc.createElement('div');
    hooks.syncElementAttributes(tEl, emptyDiv);
    assert.equal(tEl.getAttribute('style'), null);
    assert.equal(tEl.getAttribute('aria-expanded'), null);
    assert.equal(tEl.outerHTML, emptyDiv.outerHTML);

    // 3. SVG readonly SVGAnimatedString className protection + SVG style/attribute sync
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svgOld = doc.createElementNS(SVG_NS, 'svg');
    svgOld.setAttribute('class', 'ico old-ico');
    svgOld.setAttribute('viewBox', '0 0 16 16');
    svgOld.setAttribute('style', 'fill: currentColor');
    assert.throws(() => {
      svgOld.className = 'boom';
    }, /read only/i);

    const svgNew = doc.createElementNS(SVG_NS, 'svg');
    svgNew.setAttribute('class', 'ico new-ico');
    svgNew.setAttribute('viewBox', '0 0 24 24');
    hooks.syncElementAttributes(svgOld, svgNew);
    assert.equal(svgOld.getAttribute('class'), 'ico new-ico');
    assert.equal(svgOld.getAttribute('viewBox'), '0 0 24 24');
    assert.equal(svgOld.getAttribute('style'), null);

    const svgPlain = doc.createElementNS(SVG_NS, 'svg');
    hooks.syncElementAttributes(svgOld, svgPlain);
    assert.equal(svgOld.getAttribute('class'), null);

    // 4. reconcileKeyedChildren swaps tagName (even at cursor), namespaceURI, and reorders remaining siblings cleanly
    const container = doc.createElement('div');
    container.innerHTML =
      '<div data-k="k1" class="c1">one</div>' +
      '<div data-k="k2" class="c2">two</div>' +
      '<p data-k="k3">three</p>' +
      '<div data-k="ns">html</div>';
    const k2Orig = container.children[1];
    const k3Orig = container.children[2];

    const spanK1 = doc.createElement('span');
    spanK1.setAttribute('data-k', 'k1');
    spanK1.textContent = 'ONE';
    const pK3 = doc.createElement('p');
    pK3.setAttribute('data-k', 'k3');
    pK3.textContent = 'THREE';
    const divK2 = doc.createElement('div');
    divK2.setAttribute('data-k', 'k2');
    divK2.className = 'c2 updated';
    divK2.textContent = 'TWO';
    const svgNs = doc.createElementNS(SVG_NS, 'svg');
    svgNs.setAttribute('data-k', 'ns');
    svgNs.setAttribute('class', 'svg-node');

    hooks.reconcileKeyedChildren(
      container,
      [spanK1, pK3, divK2, svgNs],
      (el) => el.getAttribute('data-k') || '',
      (existEl, nextEl) => {
        hooks.syncElementAttributes(existEl, nextEl);
        existEl.textContent = nextEl.textContent;
      },
    );
    const outKids = [...container.children];
    assert.deepEqual(
      outKids.map((el) => `${el.tagName}:${el.getAttribute('data-k')}`),
      ['SPAN:k1', 'P:k3', 'DIV:k2', 'SVG:ns'],
    );
    assert.equal(outKids[0], spanK1);
    assert.equal(outKids[1], k3Orig);
    assert.equal(outKids[2], k2Orig);
    assert.equal(outKids[2].className, 'c2 updated');
    assert.equal(outKids[3], svgNs);
    assert.equal(outKids[3].namespaceURI, SVG_NS);

    // 5. Throwing inside updateThreadsListDom must NOT advance lastThreadsCardsRenderKey so next poll recovers
    const keyBeforeErr = hooks.getState().lastThreadsCardsRenderKey;
    const origInsertBefore = listEl.insertBefore.bind(listEl);
    const errSnap = makeGroupedBoardSnap({ toolTick: 50, workingCount: 1, totalThreads: 6 });
    // Force reorder/insert in listEl with broken insertBefore
    const groupsEl = listEl.querySelector('#coord-tasks-groups');
    groupsEl.insertBefore = () => {
      throw new Error('injected dom failure');
    };
    const origReplaceChild = listEl.replaceChild.bind(listEl);
    assert.throws(() => {
      // Remove first task in next snapshot order / swap order to hit groupsEl.insertBefore
      const flipped = makeGroupedBoardSnap({ toolTick: 50, workingCount: 3, totalThreads: 6 });
      flipped.tasks = [...flipped.tasks].reverse();
      hooks.renderBoard(flipped);
    }, /injected dom failure/);
    assert.equal(hooks.getState().lastThreadsCardsRenderKey, keyBeforeErr);
    // Delete poisoned own property so MiniElement prototype method works again
    delete groupsEl.insertBefore;
    assert.equal(typeof listEl.insertBefore, 'function');
    assert.equal(typeof origInsertBefore, 'function');
    assert.equal(typeof origReplaceChild, 'function');
    hooks.renderBoard(errSnap);
    assert.notEqual(hooks.getState().lastThreadsCardsRenderKey, keyBeforeErr);
  } finally {
    env.cleanup();
  }
});

test('Precision scroll invariants: 12px above bottom is not pulled down, capture error does not leak _depth, ext-codex & wt anchors work, cached polls skip reflow, and tasks-progress-card keeps subsec:normal', async () => {
  let extSessions = Array.from({ length: 6 }, (_, i) => ({
    sessionId: `codex-sess-${String(i + 1).padStart(4, '0')}`,
    title: `External Session ${i + 1}`,
    cwd: '/repo-scroll',
    updatedAt: '2026-12-01T08:05:00.000Z',
    matchedVia: 'repo',
  }));
  const sampleArchivedThreads = Array.from({ length: 4 }, (_, i) => ({
    threadId: `thr-a-${i + 1}`,
    localId: `thr-${90 + i}`,
    title: `Archived ${i + 1}`,
    status: 'IDLE',
    bucket: 'idle',
    archived: true,
    updatedAt: '2026-12-01T07:00:00.000Z',
  }));
  let curSnap = makeGroupedBoardSnap({ toolTick: 1, workingCount: 1, totalThreads: 6, archivedCount: 4 });
  const env = await bootScrollBoardSandbox({
    getStateSnap: () => curSnap,
    getExternalCodex: () => ({ ok: true, scopeKey: curSnap.scopeKey, sessions: extSessions }),
    getAllTasks: () => [
      { taskKey: 'tsk-arch-1', localId: 'tsk-000', title: 'Arch', status: 'archived', counts: { active: 0, archived: 4, total: 4 }, archivedAt: '2026-12-01T07:00:00.000Z' },
    ],
    getArchivedThreads: () => ({
      ok: true,
      scopeKey: curSnap.scopeKey,
      archivedCount: 4,
      archivedDigest: curSnap.archivedDigest,
      archivedThreads: sampleArchivedThreads,
    }),
  });
  try {
    const { doc, boardBody, hooks } = env;

    // [P2-3] #tasks-progress-card preserves normal subsection node when waiting changes 0 <-> 1
    const normalSubBefore = doc.querySelector('#tasks-progress-card .tasks-body .tasks-subsec');
    assert.ok(normalSubBefore);
    curSnap = makeGroupedBoardSnap({ toolTick: 2, workingCount: 1, totalThreads: 6, archivedCount: 4 });
    curSnap.threads[0].bucket = 'waiting';
    curSnap.threads[0].status = 'WAITING';
    await hooks.refreshBoard(false);
    const subsecsWithWait = doc.querySelectorAll('#tasks-progress-card .tasks-body .tasks-subsec');
    assert.equal(subsecsWithWait.length, 2);
    assert.equal(subsecsWithWait[1], normalSubBefore, 'Normal subsection DOM node must stay identical when waiting flips 0 -> 1');

    // Reset waiting back to 0 and check [P1-1] 12px above bottom is NOT pulled down when bottom grows
    curSnap = makeGroupedBoardSnap({ toolTick: 3, workingCount: 1, totalThreads: 6, archivedCount: 4 });
    await hooks.refreshBoard(false);
    const baseMax = Math.max(0, boardBody.scrollHeight - boardBody.clientHeight);
    boardBody.clientHeight = Math.max(240, boardBody.scrollHeight - 700);
    const startMax = Math.max(0, boardBody.scrollHeight - boardBody.clientHeight);
    assert.ok(baseMax >= 0 && startMax >= 600);
    boardBody.scrollTop = startMax - 12;
    assert.equal(boardBody.scrollTop, startMax - 12);

    // 1a. Append empty task group at bottom (overview height unchanged): scrollTop must stay literally at startMax - 12
    curSnap = makeGroupedBoardSnap({ toolTick: 4, workingCount: 1, totalThreads: 6, archivedCount: 4 });
    curSnap.tasks = [
      ...curSnap.tasks,
      { taskKey: 'tsk-003', localId: 'tsk-003', title: 'Bottom Growth Task', status: 'active', counts: { active: 0, archived: 0, total: 0 } },
    ];
    curSnap.tasksDigest = `digest:${curSnap.scopeKey}:3`;
    await hooks.refreshBoard(false);
    const grownMax = Math.max(0, boardBody.scrollHeight - boardBody.clientHeight);
    assert.ok(grownMax > startMax + 80, 'Expected bottom growth to increase maxScroll');
    assert.equal(
      boardBody.scrollTop,
      startMax - 12,
      'Scrolling 12px above bottom must stay anchored rather than being yanked down to bottom',
    );

    // [P1-3] captureBoardScrollState throwing inside beginBoardScrollPreserve never leaks _depth
    const origGetRect = boardBody.getBoundingClientRect;
    boardBody.getBoundingClientRect = () => {
      throw new Error('simulated rect failure');
    };
    const safeCtx = hooks.beginBoardScrollPreserve();
    assert.equal(hooks.getScrollPreserveDepth(), 1);
    hooks.endBoardScrollPreserve(safeCtx);
    assert.equal(hooks.getScrollPreserveDepth(), 0);
    boardBody.getBoundingClientRect = origGetRect;

    // Scroll should still preserve cleanly on subsequent poll
    const savedBeforePoll = boardBody.scrollTop;
    curSnap = makeGroupedBoardSnap({ toolTick: 5, workingCount: 1, totalThreads: 6, archivedCount: 4 });
    await hooks.refreshBoard(false);
    assert.equal(boardBody.scrollTop, savedBeforePoll);

    // [P1-4] .ext-codex-card[data-ext-sid] acts as stable leaf anchor in Archived -> External Codex subtab when an earlier session is archived
    hooks.switchBoardTab('archived');
    doc.getElementById('btn-archived-subtab-ext').click();
    await new Promise((r) => setTimeout(r, 20));
    const targetExt = doc.querySelector('.ext-codex-card[data-ext-sid="codex-sess-0003"]');
    assert.ok(targetExt, 'Expected .ext-codex-card[data-ext-sid] after switching to External Codex subtab');
    boardBody.clientHeight = 360;
    const extTopOffsetInBoard = targetExt.getBoundingClientRect().top - boardBody.getBoundingClientRect().top + boardBody.scrollTop;
    boardBody.scrollTop = Math.max(0, extTopOffsetInBoard - 60);
    const extOffsetBefore = targetExt.getBoundingClientRect().top - boardBody.getBoundingClientRect().top;
    assert.ok(extOffsetBefore >= 0 && extOffsetBefore < boardBody.clientHeight);

    // Archive codex-sess-0001 above codex-sess-0003 (-100px above): leaf anchor keeps codex-sess-0003 at exact same viewport offset
    hooks.applyExternalCodexArchiveLocalState(['codex-sess-0001']);
    const extOffsetAfter =
      doc.querySelector('.ext-codex-card[data-ext-sid="codex-sess-0003"]').getBoundingClientRect().top -
      boardBody.getBoundingClientRect().top;
    assert.equal(extOffsetAfter, extOffsetBefore, '.ext-codex-card[data-ext-sid] must preserve visual offset');
    doc.getElementById('btn-archived-subtab-threads').click();

    // [P1-4] .wt-card[data-wt-card] stamps threadId cleanly & acts as leaf anchor in Library tab
    for (let i = 0; i < 6; i += 1) {
      curSnap.threads[i].worktreePath = `/repo-scroll/.worktrees/thr-00${i + 1}`;
      curSnap.threads[i].branch = `thread/thr-00${i + 1}`;
    }
    hooks.switchBoardTab('library');
    await new Promise((r) => setTimeout(r, 20));
    await hooks.refreshBoard(true);
    const wtCard = doc.querySelector('.wt-card[data-wt-card="thr-003"]');
    assert.ok(wtCard, 'renderWorktreeCard must render data-wt-card attribute');
    boardBody.clientHeight = 280;
    const wtTop = wtCard.getBoundingClientRect().top - boardBody.getBoundingClientRect().top + boardBody.scrollTop;
    boardBody.scrollTop = Math.max(0, wtTop - 40);
    const wtOffsetBefore = wtCard.getBoundingClientRect().top - boardBody.getBoundingClientRect().top;
    assert.ok(wtOffsetBefore >= 0 && wtOffsetBefore < boardBody.clientHeight);
    curSnap.threads[0].git = { aheadCount: 2, dirtyCount: 1, merged: false };
    await hooks.refreshBoard(true);
    const wtOffsetAfter =
      doc.querySelector('.wt-card[data-wt-card="thr-003"]').getBoundingClientRect().top -
      boardBody.getBoundingClientRect().top;
    assert.equal(wtOffsetAfter, wtOffsetBefore, '.wt-card[data-wt-card] must preserve Library scroll position');

    // [P1-5] Collapsed / cached renderArchivedPane & renderArchivedTasksSection trigger zero forced reflow measurements
    hooks.switchBoardTab('archived');
    await new Promise((r) => setTimeout(r, 20));
    await hooks.refreshBoard(true);
    hooks.renderArchivedPane(sampleArchivedThreads, 4, curSnap);
    boardBody.scrollTop = 100;
    let rectCalls = 0;
    const countRect = boardBody.getBoundingClientRect;
    boardBody.getBoundingClientRect = function () {
      rectCalls += 1;
      return countRect.apply(this, arguments);
    };
    hooks.renderArchivedTasksSection(curSnap);
    hooks.renderArchivedPane(sampleArchivedThreads, 4, curSnap);
    assert.equal(rectCalls, 0, 'Cached/collapsed Archived renders must not force layout reflow');
    // Unchanged renderBoard also skips post-render reflow measurement when DOM did not mutate
    hooks.switchBoardTab('threads');
    await new Promise((r) => setTimeout(r, 20));
    boardBody.scrollTop = 120;
    rectCalls = 0;
    hooks.renderBoard(curSnap);
    assert.ok(rectCalls <= 2, 'No-op renderBoard captures pre-state once and skips restore measurement');
    boardBody.getBoundingClientRect = countRect;
  } finally {
    env.cleanup();
  }
});

test('View switches enforce symmetric boardScrollTop save/restore across Thread A->B, Settings, auto-closed drawer, and conversation reset', async () => {
  let curSnap = makeGroupedBoardSnap({ toolTick: 1, workingCount: 2, totalThreads: 6 });
  const env = await bootScrollBoardSandbox({ getStateSnap: () => curSnap });
  try {
    const { doc, boardBody, hooks } = env;
    const boardScreen = doc.getElementById('board-screen');
    boardBody.clientHeight = 380;
    boardBody.scrollTop = 540;
    assert.equal(boardBody.scrollTop, 540);

    // 1. Open Thread A -> Thread B while board is hidden: boardScrollTop must remain 540 (not clobbered to 0)
    await hooks.openThreadDrawer('thr-001');
    assert.equal(boardScreen.hidden, true);
    assert.equal(hooks.getState().boardScrollTop, 540);

    boardBody._scrollTop = 0; // simulate hidden container scrollTop reading 0 while screen is hidden
    await hooks.openThreadDrawer('thr-002');
    assert.equal(hooks.getState().boardScrollTop, 540);

    hooks.closeThreadDrawer({ refresh: false });
    assert.equal(boardScreen.hidden, false);
    assert.equal(boardBody.scrollTop, 540);

    // 2. Settings roundtrip keeps boardScrollTop = 540
    hooks.openSettingsScreen();
    assert.equal(hooks.getState().boardScrollTop, 540);
    assert.equal(hooks.getState().settingsScreenOpen, true);
    hooks.closeSettingsScreen();
    assert.equal(hooks.getState().settingsScreenOpen, false);
    assert.equal(boardBody.scrollTop, 540);

    // 3. Auto-closing stale openThreadId on same-scope refreshBoard restores boardScrollTop = 540
    await hooks.openThreadDrawer('thr-003');
    assert.equal(hooks.getState().boardScrollTop, 540);
    curSnap = {
      ...makeGroupedBoardSnap({ toolTick: 2, workingCount: 2, totalThreads: 6 }),
      threads: makeGroupedBoardSnap({ toolTick: 2, workingCount: 2, totalThreads: 6 }).threads.filter(
        (t) => t.threadId !== 'thr-003',
      ),
    };
    boardBody._scrollTop = 0;
    await hooks.refreshBoard(true);
    assert.equal(boardScreen.hidden, false);
    assert.equal(boardBody.scrollTop, 540, 'Auto-closing missing thread on same scope must restore boardScrollTop');
  } finally {
    env.cleanup();
  }

  // 4. Cross-conversation project switch resetScopeOnConversationChange resets boardScrollTop & scrollTop to 0 when !hasWs
  const envNoWs = await bootScrollBoardSandbox({
    getStateSnap: () => curSnap,
    workspaceUris: [],
  });
  try {
    const { boardBody, hooks } = envNoWs;
    boardBody.clientHeight = 380;
    boardBody.scrollTop = 540;
    hooks.setBoardScrollTopState(540);
    hooks.resetScopeOnConversationChange('conv-other-workspace-999');
    assert.equal(hooks.getState().boardScrollTop, 0);
    assert.equal(boardBody.scrollTop, 0);
  } finally {
    envNoWs.cleanup();
  }
});

test('Issue #63 P0-2 / P1-3: in-place reconciliation preserves svg.row-spinner, .o2-thd.running, and .o2-ti.running DOM identity across polling renders', async () => {
  let stepTick = 1;
  let toolName = 'read_file';
  const buildSnap = () => ({
    ok: true,
    scopeKey: '/repo-spinner-keep',
    projectName: 'SpinnerKeep',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-spin', title: '[Coordinator] Spin' },
    threads: [
      {
        threadId: 'thr-spin-1',
        localId: 'thr-001',
        title: 'Active Worker',
        bucket: 'working',
        archived: false,
        activeTool: toolName,
        activeToolObj: { category: 'run', target: `${toolName}-${stepTick}` },
        stepsProgress: { done: stepTick, total: 5 },
        stepsList: [
          { title: 'Step one', status: 'done' },
          { title: `Live step v${stepTick}`, status: 'in_progress' },
          { title: 'Step three', status: 'pending' },
        ],
        updatedAt: new Date(Date.now() - 5000).toISOString(),
        createdAt: new Date(Date.now() - 60000).toISOString(),
      },
    ],
    decisions: [],
    tasks: [],
  });

  let curSnap = buildSnap();
  const env = await bootScrollBoardSandbox({ getStateSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    hooks.renderBoard(curSnap);

    const topEl = doc.getElementById('o2-overview-top');
    const listEl = doc.getElementById('o2-threads-list');
    const qrow0 = topEl.querySelector('.qrow[data-tid="thr-spin-1"]');
    const rowSpinner0 = qrow0.querySelector('svg.row-spinner');
    const thCard0 = listEl.querySelector('.o2-th[data-th-card="thr-spin-1"]');
    const thDot0 = thCard0.querySelector('.o2-thd.running');
    const thStepSpin0 = thCard0.querySelector('.o2-ti.running');
    assert.ok(qrow0 && rowSpinner0 && thCard0 && thDot0 && thStepSpin0);

    // Next poll changes activeTool, stepsProgress (1/5 -> 2/5), and live step title without changing bucket:
    // Running spinners and status dot must stay === identical DOM nodes (zero CSS rotation reset)
    stepTick = 2;
    toolName = 'edit_file';
    curSnap = buildSnap();
    hooks.renderBoard(curSnap);

    assert.equal(topEl.querySelector('.qrow[data-tid="thr-spin-1"]'), qrow0);
    assert.equal(qrow0.querySelector('svg.row-spinner'), rowSpinner0, '.qrow svg.row-spinner must keep DOM identity across tool/step polls');
    // Plan A unified Title-Header card transitions:
    // running-only (static header, no chevron/divider) -> both collapsed (no divider, row-spinner preserved)
    // -> both expanded (divider mounts, row-spinner preserved) -> poll while expanded (row-spinner preserved)
    // -> collapse (divider unmounts, row-spinner preserved) -> ready-only (#tasks-progress-card preserved)
    const staticHdr0 = topEl.querySelector('.overview-live-hdr');
    assert.ok(staticHdr0, 'running-only card must still mount unified top title header');
    assert.equal(staticHdr0.classList.contains('is-static'), true);
    assert.equal(staticHdr0.getAttribute('data-action'), null);
    assert.equal(staticHdr0.getAttribute('aria-expanded'), null);
    assert.equal(staticHdr0.querySelector('.tasks-chev'), null);
    assert.equal(topEl.querySelectorAll('.overview-live-card').length, 1);
    assert.equal(topEl.querySelector('.overview-live-divider'), null, 'running-only unified card omits divider');
    assert.equal(topEl.querySelector('#tasks-progress-card'), null, 'running-only unified card omits empty ready section');
    assert.equal(listEl.querySelector('.o2-th[data-th-card="thr-spin-1"]'), thCard0);
    assert.equal(thCard0.querySelector('.o2-thd.running'), thDot0, '.o2-thd.running dot must keep DOM identity across tool/step polls');
    assert.equal(thCard0.querySelector('.o2-ti.running'), thStepSpin0, '.o2-ti.running step spinner must keep DOM identity across live step updates');
    assert.match(thCard0.outerHTML, /Live step v2/);

    const readyThread = {
      threadId: 'thr-ready-1',
      localId: 'thr-ready-1',
      projectSeq: 2,
      title: 'Ready Worker',
      bucket: 'idle',
      archived: false,
      updatedAt: new Date(Date.now() - 4000).toISOString(),
      createdAt: new Date(Date.now() - 50000).toISOString(),
    };
    const snapBoth = buildSnap();
    snapBoth.threads = [...snapBoth.threads, readyThread];
    curSnap = snapBoth;
    hooks.renderBoard(curSnap);
    const liveCard = topEl.querySelector('.overview-live-card');
    const tasksSec0 = topEl.querySelector('#tasks-progress-card');
    const toggleHdr0 = liveCard.querySelector('.overview-live-hdr[data-action="toggle-tasks"]');
    assert.ok(liveCard && tasksSec0 && toggleHdr0);
    assert.equal(toggleHdr0.getAttribute('aria-expanded'), 'false');
    assert.ok(toggleHdr0.querySelector('.tasks-chev'), 'collapsible header shows chevron once non-running thread exists');
    assert.equal(liveCard.classList.contains('has-running'), true);
    assert.equal(liveCard.classList.contains('is-tasks-collapsed'), true);
    assert.equal(tasksSec0.hidden, true);
    assert.equal(topEl.querySelectorAll('.overview-live-card').length, 1, 'both sections stay in one unified card');
    assert.equal(liveCard.querySelector('.overview-live-divider'), null, 'collapsed tasks must not mount divider below running section');
    assert.equal(topEl.querySelector('.qrow[data-tid="thr-spin-1"]'), qrow0);
    assert.equal(qrow0.querySelector('svg.row-spinner'), rowSpinner0, 'svg.row-spinner keeps DOM identity when non-running section mounts');

    // Expand non-running section -> divider mounts, #tasks-progress-card reveals, svg.row-spinner stays identical
    toggleHdr0.click();
    assert.equal(toggleHdr0.getAttribute('aria-expanded'), 'true');
    assert.equal(liveCard.classList.contains('is-tasks-expanded'), true);
    assert.equal(tasksSec0.hidden, false);
    assert.equal(liveCard.querySelectorAll('.overview-live-divider').length, 1, 'divider appears when both running and expanded tasks exist');
    assert.equal(qrow0.querySelector('svg.row-spinner'), rowSpinner0, 'svg.row-spinner keeps DOM identity on tasks expand toggle');

    // Polling while expanded preserves svg.row-spinner & subsec:normal
    const normalSubExpanded = tasksSec0.querySelector('.tasks-body .tasks-subsec');
    assert.ok(normalSubExpanded);
    stepTick = 3;
    toolName = 'run_command';
    curSnap = { ...buildSnap(), threads: [...buildSnap().threads, readyThread] };
    hooks.renderBoard(curSnap);
    assert.equal(topEl.querySelector('.overview-live-card'), liveCard);
    assert.equal(qrow0.querySelector('svg.row-spinner'), rowSpinner0, 'svg.row-spinner keeps DOM identity across poll while expanded');
    assert.equal(tasksSec0.querySelector('.tasks-body .tasks-subsec'), normalSubExpanded, 'subsec:normal keeps DOM identity across poll while expanded');
    assert.equal(liveCard.querySelectorAll('.overview-live-divider').length, 1);

    // Collapse back -> divider unmounts, svg.row-spinner keeps DOM identity
    liveCard.querySelector('.overview-live-hdr[data-action="toggle-tasks"]').click();
    assert.equal(liveCard.querySelector('.overview-live-divider'), null);
    assert.equal(tasksSec0.hidden, true);
    assert.equal(qrow0.querySelector('svg.row-spinner'), rowSpinner0, 'svg.row-spinner keeps DOM identity on tasks collapse toggle');

    // Running finishes -> ready-only preserves unified card & #tasks-progress-card DOM identity
    curSnap = { ...snapBoth, threads: [readyThread] };
    hooks.renderBoard(curSnap);
    assert.equal(topEl.querySelector('.overview-live-card'), liveCard, 'unified card container preserves DOM identity');
    assert.equal(topEl.querySelector('#tasks-progress-card'), tasksSec0, '#tasks-progress-card keeps DOM identity when running section finishes');
    assert.equal(liveCard.querySelector('.running-card'), null);
    assert.equal(liveCard.querySelector('.overview-live-divider'), null, 'ready-only unified card removes divider');
    assert.equal(liveCard.classList.contains('has-running'), false);
    assert.equal(liveCard.classList.contains('is-tasks-collapsed'), true);

    // Expand ready-only card -> single header + body, zero divider
    liveCard.querySelector('.overview-live-hdr[data-action="toggle-tasks"]').click();
    assert.equal(liveCard.classList.contains('is-tasks-expanded'), true);
    assert.equal(tasksSec0.hidden, false);
    assert.equal(liveCard.querySelector('.overview-live-divider'), null);
  } finally {
    env.cleanup();
  }
});
