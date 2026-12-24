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
const TASKS_MJS_PATH = join(WORKTREE_ROOT, 'lib', 'tasks.mjs');
const TASK_TODOS_MJS_PATH = join(WORKTREE_ROOT, 'lib', 'task-todos.mjs');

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

async function bootDossierSandbox({
  onFetch,
  workspaceUris = ['/repo-dossier'],
  hasAuxPane = true,
  initialLocale = 'en',
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createReconcilableMiniDom({ initialLocale, initialHtml: htmlSrc });

  let fakeNow = Date.UTC(2026, 11, 2, 14, 0, 0);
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
      `    supportsCoordinatorTaskDossier: typeof supportsCoordinatorTaskDossier === 'function' ? supportsCoordinatorTaskDossier : null,\n` +
      `    validateSafeRepoDocPath: typeof validateSafeRepoDocPath === 'function' ? validateSafeRepoDocPath : null,\n` +
      `    clearExpiredToastOnRecovery: typeof clearExpiredToastOnRecovery === 'function' ? clearExpiredToastOnRecovery : null,\n` +
      `    flashToast: typeof flashToast === 'function' ? flashToast : null,\n` +
      `    openTaskDossierDrawer: typeof openTaskDossierDrawer === 'function' ? openTaskDossierDrawer : null,\n` +
      `    closeTaskDossierDrawer: typeof closeTaskDossierDrawer === 'function' ? closeTaskDossierDrawer : null,\n` +
      `    openExternalCodexSessionDrawer: typeof openExternalCodexSessionDrawer === 'function' ? openExternalCodexSessionDrawer : null,\n` +
      `    openSettingsScreen: typeof openSettingsScreen === 'function' ? openSettingsScreen : null,\n` +
      `    loadTaskDossier: typeof loadTaskDossier === 'function' ? loadTaskDossier : null,\n` +
      `    loadTaskDossierDoc: typeof loadTaskDossierDoc === 'function' ? loadTaskDossierDoc : null,\n` +
      `    getCoordTaskBodySlotKey: typeof getCoordTaskBodySlotKey === 'function' ? getCoordTaskBodySlotKey : null,\n` +
      `    renderCoordTaskCardHtml,\n` +
      `    renderInlineMd,\n` +
      `    renderMarkdown,\n` +
      `    splitTaskDossierTodosSection: typeof splitTaskDossierTodosSection === 'function' ? splitTaskDossierTodosSection : null,\n` +
      `    getRenderMarkdownCacheStats,\n` +
      `    resetRenderMarkdownCache,\n` +
      `    bindStreamInteractiveElements,\n` +
      `    openThreadDrawer,\n` +
      `    closeThreadDrawer,\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    applyLocale,\n` +
      `    switchBoardTab,\n` +
      `    shouldRunLiveDurationTimer,\n` +
      `    resetTasksUiState,\n` +
      `    getState: () => ({\n` +
      `      scopeEpoch,\n` +
      `      taskMutationToken,\n` +
      `      boardScrollTop,\n` +
      `      currentTab,\n` +
      `      openThreadId,\n` +
      `      lastBoardRefreshAt,\n` +
      `      backendVersionMismatch,\n` +
      `      openDossierTaskKey: typeof openDossierTaskKey !== 'undefined' ? openDossierTaskKey : '',\n` +
      `      dossierActiveView: typeof dossierActiveView !== 'undefined' ? dossierActiveView : '',\n` +
      `      dossierDocPath: typeof dossierDocPath !== 'undefined' ? dossierDocPath : '',\n` +
      `      dossierDocId: typeof dossierDocId !== 'undefined' ? dossierDocId : '',\n` +
      `      dossierReqSeq: typeof dossierReqSeq !== 'undefined' ? dossierReqSeq : 0,\n` +
      `      dossierDocReqSeq: typeof dossierDocReqSeq !== 'undefined' ? dossierDocReqSeq : 0,\n` +
      `      dossierReturnTaskKey: typeof dossierReturnTaskKey !== 'undefined' ? dossierReturnTaskKey : '',\n` +
      `      dossierReturnView: typeof dossierReturnView !== 'undefined' ? dossierReturnView : 'overview',\n` +
      `      dossierReturnDocPath: typeof dossierReturnDocPath !== 'undefined' ? dossierReturnDocPath : '',\n` +
      `      dossierToastText: typeof dossierToastState !== 'undefined' ? dossierToastState.text : '',\n` +
      `      dossierActionBusy: typeof dossierActionBusy !== 'undefined' ? dossierActionBusy : false,\n` +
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
    fetchCalls.push({ url, method, body, hasSignal: Boolean(init?.signal), signal: init?.signal || null });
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
    getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', display: 'block' }),
    sidecar: {
      getWorkspaceUris: async () => workspaceUris,
      getConversationId: async () => 'conv-coord-1',
      onWorkspaceChange: (fn) => {
        workspaceListener = fn;
      },
      onConversationChange: () => {},
      ui: hasAuxPane
        ? {
            toggleAuxPane: (arg) => auxPaneCalls.push(arg),
            toggleConversation: () => {},
          }
        : {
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
      clipboard: {
        writeText: async (txt) => {
          copiedTexts.push(String(txt || ''));
        },
      },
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
  const api = sandbox.__PT_TEST_DOSSIER;
  await api.startPromise;

  return {
    api,
    doc,
    docEl,
    windowObj,
    fetchCalls,
    auxPaneCalls,
    copiedTexts,
    nativeDialogs,
    advanceClock: (ms) => {
      fakeNow += ms;
    },
    countIntervalsAtMs: (ms) => {
      let n = 0;
      for (const item of activeIntervals.values()) if (item.ms === ms) n += 1;
      return n;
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

test('Static hygiene, CSS infinite guard, single taskMutationToken, 3-locale I18N, and slice compatibility (#49)', () => {
  const selfRaw = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfRaw.includes('\r\n'), false, 'Test file must use strict LF');
  assert.equal(selfRaw.charCodeAt(0) === 0xfeff, false, 'Test file must not have BOM');
  assert.equal(selfRaw.endsWith('\n'), true, 'Test file must end with trailing LF newline');
  assert.equal(selfRaw.endsWith('\n\n'), false, 'Test file must not end with blank line');
  assert.equal(selfRaw.includes('\u00B7'), false, 'Test file must not contain U+00B7');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const htmlRaw = readFileSync(HTML_PATH, 'utf8');
  const cssRaw = readFileSync(CSS_PATH, 'utf8');
  const appRaw = readFileSync(APP_JS_PATH, 'utf8');
  for (const [name, raw] of [
    ['index.html', htmlRaw],
    ['theme.css', cssRaw],
    ['app.js', appRaw],
  ]) {
    assert.equal(raw.charCodeAt(0) === 0xfeff, false, `${name} must not have BOM`);
    assert.equal(raw.includes('\u00B7'), false, `${name} must not contain U+00B7`);
  }

  const html = readLf(HTML_PATH);
  const css = readLf(CSS_PATH);
  const app = readLf(APP_JS_PATH);
  const main = readLf(MAIN_MJS_PATH);

  // Keep API revision 26 aligned across backend and UI
  assert.match(main, /const SERVER_API_REVISION = 49;/);
  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 49;/);
  assert.doesNotMatch(app, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);

  // Preserved static contracts
  assert.ok(app.includes('[elToast, elSettingsToast]'), 'Must preserve [elToast, elSettingsToast]');
  assert.ok(app.includes('tasks-progress-card'), 'Must preserve #tasks-progress-card');
  assert.ok(app.includes('function renderTasksCard('), 'Must preserve renderTasksCard()');
  assert.match(css, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);/);
  const tokenIncrements = app.match(/taskMutationToken\s*\+=\s*1/g) || [];
  assert.equal(tokenIncrements.length, 1, 'taskMutationToken += 1 must occur ONLY in resetTasksUiState()');

  // CSS infinite block count MUST remain strictly 19
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const infSelectors = [];
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let bm;
  while ((bm = blockRe.exec(cssNoComments)) !== null) {
    if (/\binfinite\b/.test(bm[2])) {
      infSelectors.push(bm[1].trim());
    }
  }
  assert.equal(infSelectors.length, 19, `theme.css must have exactly 19 infinite blocks, got ${infSelectors.length}`);

  // View D HTML markers
  for (const id of [
    'task-dossier-screen',
    'btn-dossier-back',
    'lbl-dossier-back',
    'dossier-task-id',
    'dossier-status-badge',
    'dossier-title-text',
    'btn-dossier-refresh',
    'btn-dossier-edit-main',
    'btn-dossier-coord-summarize',
    'dossier-toast-bar',
    'dossier-toast',
    'dossier-nav-tabs',
    'tab-dossier-overview',
    'tab-dossier-timeline',
    'tab-dossier-docs',
    'cnt-dossier-timeline',
    'cnt-dossier-docs',
    'dossier-body',
    'dossier-pane-overview',
    'dossier-pane-timeline',
    'dossier-pane-docs',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing View D id="${id}" in index.html`);
  }

  // Light/dark theme & responsive CSS coverage
  for (const cssMarker of [
    '.pt-ctask-cnt.is-roadmap',
    '.pt-ctask-docs',
    '.pt-ctask-doc-pill',
    '.pt-dossier-body',
    '.pt-dossier-md',
    '.pt-dossier-todos-body',
    '.pt-dossier-roadmap-next code',
    '.pt-md-task-item',
    '.pt-md-chk',
    '.pt-dossier-tl-item',
    '.pt-dossier-doc-list',
    '.pt-dossier-attach-form',
    ':root[data-theme="light"] .pt-dossier-',
    '@media (max-width: 360px)',
    '@media (max-width: 320px)',
  ]) {
    assert.ok(css.includes(cssMarker), `Missing CSS rule/token ${cssMarker} in theme.css`);
  }

  // 3-locale I18N completeness
  const i18nSlice = sliceBetween(app, 'const I18N = {', 'let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const requiredKeys = [
    'coordTaskActDossier',
    'coordTaskActDossierTip',
    'coordTaskRoadmapBadge',
    'coordTaskRoadmapNextTip',
    'coordTaskRoadmapTitleTip',
    'dossierBriefPillLabel',
    'dossierMoreDocsTip',
    'dossierBackBtn',
    'dossierRefreshTip',
    'dossierEditMainBtn',
    'dossierCoordSummarizeBtn',
    'dossierCoordSummarizeBusy',
    'dossierTabOverview',
    'dossierTabTimeline',
    'dossierTabDocs',
    'dossierMetaPathLabel',
    'dossierMetaUpdatedLabel',
    'dossierRoadmapProgressLabel',
    'dossierEmptyTitle',
    'dossierEmptyDesc',
    'dossierInitBtn',
    'dossierCoordGenerateBtn',
    'dossierLoadErrTitle',
    'dossierRetryBtn',
    'dossierTimelineEmpty',
    'dossierTlPreviewBtn',
    'dossierTlOpenMainBtn',
    'dossierDocsEmpty',
    'dossierAttachBtn',
    'dossierAttachTargetLabel',
    'dossierAttachTargetPh',
    'dossierAttachLabelInput',
    'dossierAttachLabelPh',
    'dossierAttachSubmitBtn',
    'dossierAttachCancelBtn',
    'dossierAttachErrEmpty',
    'dossierAttachErrInvalid',
    'dossierDocDetachBtn',
    'dossierDocOpenMainBtn',
    'dossierDocPreviewEmpty',
    'dossierDocMissingNote',
    'dossierActionUnsupported',
    'dossierActionFailed',
    'dossierInitSuccessToast',
    'dossierSummarizeSuccessToast',
    'dossierAttachSuccessToast',
    'dossierDetachSuccessToast',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18nCtx.I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const k of requiredKeys) {
      assert.ok(k in dict, `Missing I18N.${loc}.${k}`);
      const sample = typeof dict[k] === 'function' ? String(dict[k](2, 3, 'next')) : String(dict[k]);
      assert.ok(sample.length > 0, `Empty I18N.${loc}.${k}`);
      assert.equal(sample.includes('\u00B7'), false, `U+00B7 in I18N.${loc}.${k}`);
    }
  }

  // Standalone slice extraction compatibility (without View D helpers)
  const { doc } = createReconcilableMiniDom({
    initialHtml: '<body><div id="board-screen"></div><div id="thread-screen" hidden></div><div id="settings-screen" hidden></div><div id="board-body"></div><div id="chat-stream"></div><div id="chat-input"></div></body>',
  });
  const sliceSandbox = {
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
  const fnSources = [
    extractFunctionSource(app, 'renderCoordTaskCardHtml'),
    extractFunctionSource(app, 'resetTasksUiState'),
    extractFunctionSource(app, 'getCoordTaskBodySlotKey'),
    extractFunctionSource(app, 'openThreadDrawer'),
    extractFunctionSource(app, 'closeThreadDrawer'),
    extractFunctionSource(app, 'openSettingsScreen'),
  ].join('\n');
  const sliceCtx = { ...sliceSandbox, doc };
  vm.runInNewContext(
    `
    ${i18nSlice}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const ICONS = { chevronRight: '>', copy: 'c' };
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
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const elBoardScreen = doc.getElementById('board-screen');
    const elThreadScreen = doc.getElementById('thread-screen');
    const elSettingsScreen = doc.getElementById('settings-screen');
    const elBoardBody = doc.getElementById('board-body');
    const elChatStream = doc.getElementById('chat-stream');
    const elChatInput = doc.getElementById('chat-input');
    const getTaskLocalDisplayId = (tk) => tk.localId || tk.taskKey;
    const getTaskStatusBadgeInfo = () => ({ cls: 'is-active', label: 'Active' });
    const renderTaskIssueRefHtml = () => '';
    const buildTaskDetailCacheStamp = () => 's';
    const renderO2ThreadCard = () => '';
    const renderSwarmRow = () => '';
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
    ${fnSources}
    this.sliceApi = { renderCoordTaskCardHtml, resetTasksUiState, getCoordTaskBodySlotKey, closeThreadDrawer, openSettingsScreen };
    `,
    sliceCtx,
  );
  const cardHtml = sliceCtx.sliceApi.renderCoordTaskCardHtml({
    taskKey: 'tsk-1',
    localId: 'tsk-001',
    title: 'Slice Test',
    status: 'active',
    roadmapSummary: { total: 2, done: 1, nextTodo: 'Step B' },
    briefPath: '.agents/tasks/tsk-001.md',
    docs: [{ path: 'docs/a.md', label: 'A' }],
  });
  assert.ok(cardHtml.includes('pt-ctask-cnt is-roadmap'));
  sliceCtx.sliceApi.resetTasksUiState();
  sliceCtx.sliceApi.openSettingsScreen();
  sliceCtx.sliceApi.closeThreadDrawer({ refresh: false });
});

test('Group 1 (#49): capability gating, roadmap badge, single-line doc pills, slot reconciliation, and click exclusion', async () => {
  const archivedTask = {
    taskKey: 'tsk-arch-1',
    localId: 'tsk-099',
    title: 'Archived Dossier Task',
    status: 'archived',
    archivedAt: '2026-12-01T10:00:00.000Z',
    counts: { active: 0, archived: 1, total: 1 },
  };
  let includeDossierCap = false;
  let taskStateVersion = 1;
  let roadmapSummary = undefined;
  let briefPath = '.agents/tasks/tsk-001.md';
  let taskDocs = [
    {
      id: 'doc-spec',
      kind: 'spec',
      target: 'docs/spec.md',
      label: 'Spec',
      fileUri: 'file:///repo-dossier/docs/spec.md',
    },
    { kind: 'url', target: 'https://github.com/agy-plugins/APT/issues/49', label: 'Issue #49' },
    { id: 'doc-plan', kind: 'plan', target: 'docs/plan.md', label: 'Plan' },
    { url: 'javascript:alert(1)', label: 'XSS' },
    { path: 'docs/extra.md', label: 'Extra' },
  ];

  const buildSnap = () => ({
    ok: true,
    locale: 'en',
    scopeKey: 'ws:/repo-dossier',
    projectId: 'proj-dossier',
    workspacePath: '/repo-dossier',
    workspaceName: 'repo-dossier',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator] Repo' },
    tasks: [
      {
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: 'Dossier Task Alpha',
        status: 'active',
        summary: 'Task summary text',
        briefPath,
        docs: taskDocs,
        ...(roadmapSummary ? { roadmapSummary } : {}),
        counts: { active: 1, archived: 0, total: 1 },
        updatedAt: '2026-12-02T10:00:00.000Z',
      },
    ],
    tasksDigest: `dig-${taskStateVersion}`,
    archivedTasksCount: 1,
    threads: [
      {
        threadId: 'th-1',
        localId: 'thr-001',
        title: 'Worker One',
        bucket: 'idle',
        status: 'IDLE',
        runState: 'RUN_STATE_IDLE',
        taskId: 'tsk-001',
        taskLocalId: 'tsk-001',
        archived: false,
        updatedAt: '2026-12-02T10:00:00.000Z',
      },
    ],
    archivedCount: 0,
    decisions: [],
    serverInfo: {
      startedVersion: '2.3.0-rc.2',
      diskVersion: '2.3.0-rc.2',
      apiRevision: 24,
      capabilities: [
        'compact_state_payload',
        'coordinator_tasks',
        'coordinator_task_archive_threads',
        ...(includeDossierCap ? ['coordinator_task_dossier'] : []),
      ],
    },
  });

  const env = await bootDossierSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state')) return { json: buildSnap() };
      if (url.startsWith('/api/tasks')) {
        return { json: { ok: true, tasks: [...buildSnap().tasks, archivedTask], serverInfo: buildSnap().serverInfo } };
      }
      if (url.startsWith('/api/task_dossier_doc')) {
        const qs = new URLSearchParams(url.split('?')[1] || '');
        assert.equal(qs.get('path'), null, 'GET /api/task_dossier_doc must use target, not path');
        assert.equal(qs.get('target'), 'docs/spec.md');
        assert.equal(qs.get('docId'), 'doc-spec');
        return {
          json: {
            ok: true,
            taskId: 'tsk-001',
            doc: {
              id: 'doc-spec',
              label: 'Spec',
              target: 'docs/spec.md',
              kind: 'spec',
              exists: true,
              absPath: '/repo-dossier/docs/spec.md',
              fileUri: 'file:///repo-dossier/docs/spec.md',
              content: '# Spec Doc',
              truncated: false,
              byteSize: 10,
              updatedAt: '2026-12-02T10:00:00.000Z',
            },
            serverInfo: buildSnap().serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        return {
          json: {
            ok: true,
            task: buildSnap().tasks[0],
            dossier: { exists: true, briefPath, content: '# Overview', roadmapSummary, docs: taskDocs },
            timeline: [],
            docs: taskDocs,
            serverInfo: buildSnap().serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo: buildSnap().serverInfo } };
    },
  });

  try {
    const { api, doc } = env;
    const cardsEl = doc.getElementById('threads-cards');

    // Without capability & without roadmapSummary: zero dossier entry, zero doc pills, zero roadmap badge
    assert.equal(api.supportsCoordinatorTaskDossier(), false);
    assert.equal(cardsEl.querySelector('[data-action="coord-task-dossier"]'), null);
    assert.equal(cardsEl.querySelector('.pt-ctask-docs'), null);
    assert.equal(cardsEl.querySelector('.pt-ctask-cnt.is-roadmap'), null);

    // Enable capability + roadmapSummary
    includeDossierCap = true;
    roadmapSummary = { total: 3, done: 2, nextTodo: 'Write VM tests' };
    taskStateVersion = 2;
    await api.refreshBoard(true);
    assert.equal(api.supportsCoordinatorTaskDossier(), true);

    const cardNode = cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-001"]');
    assert.ok(cardNode);
    const dossierBtn = cardNode.querySelector('.pt-ctask-actions [data-action="coord-task-dossier"]');
    assert.ok(dossierBtn, 'Task card action bar must show Dossier entry when capability enabled');

    const roadmapBadge = cardNode.querySelector('.pt-ctask-counts .pt-ctask-cnt.is-roadmap');
    assert.ok(roadmapBadge);
    assert.ok(roadmapBadge.textContent.includes('2/3'));
    assert.ok(roadmapBadge.title.includes('Write VM tests'));
    assert.equal(roadmapBadge.classList.contains('is-done'), false);

    // .pt-ctask-docs sits directly below .pt-ctask-summary, caps at 3 pills + +N, and filters unsafe javascript: URL
    const bodyChildren = [...cardNode.querySelector('.pt-ctask-body').children];
    const sumIdx = bodyChildren.findIndex((el) => el.classList.contains('pt-ctask-summary'));
    const docsIdx = bodyChildren.findIndex((el) => el.classList.contains('pt-ctask-docs'));
    const actIdx = bodyChildren.findIndex((el) => el.classList.contains('pt-ctask-actions'));
    assert.ok(sumIdx >= 0 && docsIdx === sumIdx + 1 && actIdx === docsIdx + 1);

    const docsRow = bodyChildren[docsIdx];
    assert.equal(api.getCoordTaskBodySlotKey(docsRow, docsIdx), 'slot:pt-ctask-docs');
    assert.equal(docsRow.innerHTML.includes('javascript:'), false, 'Unsafe javascript: doc URL must not render');
    const pills = docsRow.querySelectorAll('.pt-ctask-doc-pill');
    assert.equal(pills.length, 4, 'Must render at most 3 pills + 1 "+N" overflow pill');
    assert.ok(docsRow.querySelector('a.pt-ctask-doc-pill.is-url[target="_blank"][rel="noopener noreferrer"]'));
    assert.ok(pills[3].textContent.startsWith('+'));

    // Reconcile in-place when roadmapSummary reaches done >= total (preserves card DOM node identity)
    roadmapSummary = { total: 3, done: 3, nextTodo: '' };
    taskStateVersion = 3;
    await api.refreshBoard(true);
    const cardAfterReconcile = cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-001"]');
    assert.equal(cardAfterReconcile, cardNode, 'Task card DOM node must be reused via keyed reconciliation');
    const roadmapAfter = cardAfterReconcile.querySelector('.pt-ctask-cnt.is-roadmap');
    assert.equal(roadmapAfter.classList.contains('is-done'), true);

    // Click archived task section -> also exposes Dossier entry
    api.switchBoardTab('archived');
    await flushMicrotasks(3);
    doc.getElementById('coord-tasks-arch-sec-toggle').click();
    await flushMicrotasks(4);
    assert.ok(
      doc.getElementById('coord-tasks-arch-sec-body').querySelector('.pt-ctask-arch-task-acts [data-action="coord-task-dossier"]'),
      'Archived task row must show Dossier entry when capability enabled',
    );
    api.switchBoardTab('threads');

    // Clicking local doc pill inside task card opens View D directly on Docs view with that doc selected & unpacked from data.doc
    const localDocPill = docsRow.querySelector('button.pt-ctask-doc-pill[data-dossier-view="docs"]');
    assert.ok(localDocPill);
    assert.equal(localDocPill.dataset.docId, 'doc-spec');
    localDocPill.click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, false);
    assert.equal(api.getState().openDossierTaskKey, 'tsk-001');
    assert.equal(api.getState().dossierActiveView, 'docs');
    assert.equal(api.getState().dossierDocPath, 'docs/spec.md');
    assert.equal(api.getState().dossierDocId, 'doc-spec');
    const docsPane = doc.getElementById('dossier-pane-docs');
    assert.ok(docsPane.innerHTML.includes('Spec Doc'));
    assert.equal(
      docsPane.querySelector('.pt-dossier-doc-preview [data-action="dossier-open-doc-main"]')?.dataset?.docUri,
      'file:///repo-dossier/docs/spec.md',
    );
    // Card did not collapse accidentally
    assert.equal(cardNode.classList.contains('collapsed'), false);
  } finally {
    env.cleanup();
  }
});

test('Group 2 (#49): View D empty-state init, strict POST guard, GFM checkboxes, LRU cache, main-editor fallback, Timeline inline preview return stack, and timer/poll throttling', async () => {
  let dossierExists = false;
  let dossierContent = '';
  let roadmapSummary = { total: 2, done: 1, nextTodo: 'Verify UI' };
  const postedDossierActions = [];
  let actionResponseMode = 'ok';

  const baseTasks = [
    {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Dossier Flow Task',
      status: 'active',
      briefPath: '.agents/tasks/tsk-001.md',
      roadmapSummary,
      counts: { active: 1, archived: 1, total: 2 },
    },
  ];
  const activeThread = {
    threadId: 'th-act-1',
    conversationId: 'conv-act-1',
    localId: 'thr-001',
    title: 'Active Antigravity Thread',
    engine: 'antigravity',
    bucket: 'working',
    status: 'RUNNING',
    runState: 'RUN_STATE_RUNNING',
    taskId: 'tsk-001',
    archived: false,
    updatedAt: '2026-12-02T12:00:00.000Z',
    summary: 'Implemented View D layout and CSS rules.',
  };
  const fallbackCacheThread = {
    threadId: 'th-act-fallback',
    conversationId: 'conv-act-fallback',
    localId: 'thr-003',
    title: 'Fallback Cached Thread',
    engine: 'antigravity',
    bucket: 'idle',
    status: 'IDLE',
    taskId: 'tsk-001',
    archived: false,
    updatedAt: '2026-12-02T11:20:00.000Z',
  };
  const timelineFallbackThread = {
    threadId: 'th-act-fallback',
    localId: 'thr-003',
    title: 'Fallback Cached Thread',
    bucket: 'idle',
    status: 'IDLE',
    taskId: 'tsk-001',
    archived: false,
    lastCompletedAt: '2026-12-02T11:30:00.000Z',
    lastSummary: 'Timeline lastSummary wins',
    completionSummary: 'Older completionSummary',
  };
  const archivedCodexThread = {
    threadId: 'th-arch-codex',
    conversationId: 'codex:sess-123',
    localId: 'thr-002',
    title: 'Archived Codex Thread',
    engine: 'codex',
    engineCapabilities: { openInMain: false },
    bucket: 'archived',
    status: 'IDLE',
    taskId: 'tsk-001',
    archived: true,
    updatedAt: '2026-12-02T11:00:00.000Z',
    completionSummary: 'Built backend parser with unit tests.',
  };

  const serverInfo = {
    apiRevision: 24,
    capabilities: [
      'compact_state_payload',
      'coordinator_tasks',
      'coordinator_task_dossier',
      'external_codex_sessions',
    ],
  };

  const env = await bootDossierSandbox({
    hasAuxPane: true,
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo-dossier',
            projectId: 'proj-dossier',
            workspacePath: '/repo-dossier',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator] Repo' },
            tasks: baseTasks,
            threads: [activeThread, fallbackCacheThread],
            archivedCount: 1,
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/thread_messages')) {
        return {
          json: {
            ok: true,
            stamp: 'st-th-1',
            thread: activeThread,
            items: [{ id: 'm1', kind: 'assistant', text: 'Thread detail body', createdAt: '2026-12-02T12:00:00.000Z' }],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedDossierActions.push(body);
        if (actionResponseMode === '404') {
          return { status: 404, json: { ok: false, error: 'Not Found' } };
        }
        if (actionResponseMode === 'mismatch_action') {
          return { json: { ok: true, action: 'wrong_action', serverInfo } };
        }
        if (body.action === 'init') {
          dossierExists = true;
          dossierContent = '# Task Dossier\n\n- [x] Backend API\n- [ ] Verify UI\n\n```js\nconst ok = true;\n```';
          roadmapSummary = { total: 2, done: 1, nextTodo: 'Verify UI' };
        } else if (body.action === 'refresh_by_coordinator') {
          dossierExists = true;
          dossierContent = '# Coordinator Summary\n\n- [x] Backend API\n- [x] Verify UI';
          roadmapSummary = { total: 2, done: 2, nextTodo: '' };
        }
        return {
          json: {
            ok: true,
            action: body.action,
            task: { ...baseTasks[0], roadmapSummary },
            dossier: {
              exists: dossierExists,
              briefPath: '.agents/tasks/tsk-001.md',
              absPath: '/repo-dossier/.agents/tasks/tsk-001.md',
              content: dossierContent,
              roadmapSummary,
              updatedAt: '2026-12-02T13:00:00.000Z',
            },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo-dossier',
            task: { ...baseTasks[0], roadmapSummary },
            dossier: {
              exists: dossierExists,
              briefPath: '.agents/tasks/tsk-001.md',
              absPath: '/repo-dossier/.agents/tasks/tsk-001.md',
              content: dossierContent,
              roadmapSummary,
              updatedAt: '2026-12-02T13:00:00.000Z',
            },
            timeline: [activeThread, timelineFallbackThread, archivedCodexThread],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc, fetchCalls, auxPaneCalls } = env;
    const boardBody = doc.getElementById('board-body');
    boardBody.scrollTop = 185;

    // Running thread starts 1s timer while on board
    assert.equal(api.shouldRunLiveDurationTimer(), true);
    assert.equal(env.countIntervalsAtMs(1000), 1);

    // Open View D via task card button
    const entryBtn = doc.getElementById('threads-cards').querySelector('[data-action="coord-task-dossier"]');
    entryBtn.click();
    await flushMicrotasks(6);

    assert.equal(doc.getElementById('board-screen').hidden, true);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, false);
    assert.equal(api.getState().boardScrollTop, 185);
    assert.equal(api.shouldRunLiveDurationTimer(), false, 'Opening View D must stop 1s timer');
    assert.equal(env.countIntervalsAtMs(1000), 0);

    // Poll throttling: 5s later with fromPoll=true should be skipped (< 10_000ms)
    const stateBeforeThrottle = fetchCalls.filter((c) => c.url.startsWith('/api/state')).length;
    env.advanceClock(5000);
    await api.refreshBoard(false, { fromPoll: true });
    assert.equal(fetchCalls.filter((c) => c.url.startsWith('/api/state')).length, stateBeforeThrottle);
    env.advanceClock(6000);
    await api.refreshBoard(false, { fromPoll: true });
    assert.equal(fetchCalls.filter((c) => c.url.startsWith('/api/state')).length, stateBeforeThrottle + 1);

    // Empty state renders init & summarize buttons
    const overviewPane = doc.getElementById('dossier-pane-overview');
    assert.ok(overviewPane.querySelector('[data-action="dossier-init"]'));
    assert.ok(overviewPane.querySelector('[data-action="dossier-refresh-coord"]'));

    // Mismatched res.action throws without crashing and 404 marks stale_backend
    actionResponseMode = 'mismatch_action';
    overviewPane.querySelector('[data-action="dossier-init"]').click();
    await flushMicrotasks(4);
    assert.equal(dossierExists, false);

    actionResponseMode = '404';
    overviewPane.querySelector('[data-action="dossier-init"]').click();
    await flushMicrotasks(4);
    assert.equal(api.getState().backendVersionMismatch?.kind, 'stale_backend');

    // Valid init -> POST /api/task_dossier_action -> renders Markdown with GFM checkboxes & code copy
    actionResponseMode = 'ok';
    overviewPane.querySelector('[data-action="dossier-init"]').click();
    await flushMicrotasks(6);

    const lastPost = postedDossierActions.at(-1);
    assert.equal(lastPost.action, 'init');
    assert.equal(lastPost.taskId, 'tsk-001');
    const postCall = fetchCalls.filter((c) => c.url === '/api/task_dossier_action').at(-1);
    assert.equal(postCall.method, 'POST');
    assert.equal(fetchCalls.some((c) => c.url.includes('_get')), false);

    const taskItems = overviewPane.querySelectorAll('.pt-md-task-item');
    assert.equal(taskItems.length, 2);
    assert.equal(taskItems[0].querySelector('.pt-md-chk').getAttribute('aria-checked'), 'true');
    assert.equal(taskItems[1].querySelector('.pt-md-chk').getAttribute('aria-checked'), 'false');

    // Verify LRU cache hit for same Markdown with GFM checkboxes
    api.resetRenderMarkdownCache();
    api.renderMarkdown('- [x] A\n- [ ] B');
    api.renderMarkdown('- [x] A\n- [ ] B');
    assert.equal(api.getRenderMarkdownCacheStats().hits, 1);

    // Top bar "Edit in Main" invokes sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri })
    const editMainBtn = doc.getElementById('btn-dossier-edit-main');
    assert.equal(editMainBtn.hidden, false);
    editMainBtn.click();
    assert.equal(auxPaneCalls.length, 1);
    assert.equal(auxPaneCalls[0].tabType, 'fileView');
    assert.ok(auxPaneCalls[0].uri.startsWith('file://'));
    assert.ok(auxPaneCalls[0].uri.includes('tsk-001.md'));

    // Switch to Timeline tab -> shows active, fallback cache merge, & archived Codex threads
    doc.getElementById('tab-dossier-timeline').click();
    const tlPane = doc.getElementById('dossier-pane-timeline');
    assert.equal(tlPane.hidden, false);
    const tlItems = tlPane.querySelectorAll('.pt-dossier-tl-item');
    assert.equal(tlItems.length, 3);
    assert.ok(tlItems[0].querySelector('[data-action="dossier-tl-popout"]'));
    assert.equal(
      tlItems[1].querySelector('[data-action="dossier-tl-popout"]')?.dataset?.convId,
      'conv-act-fallback',
      'Timeline item without conversationId must fallback-merge conversationId from local thread cache',
    );
    assert.equal(tlItems[1].querySelector('.pt-dossier-tl-summary')?.textContent, 'Timeline lastSummary wins');
    assert.equal(tlItems[1].querySelector('.o2-time')?.dataset?.relTs, '2026-12-02T11:30:00.000Z');
    assert.equal(tlItems[2].querySelector('[data-action="dossier-tl-popout"]'), null);
    api.applyLocale('zh-CN');
    assert.equal(tlPane.querySelectorAll('.pt-dossier-tl-status')[0].textContent, api.I18N['zh-CN'].cardRunning);
    assert.equal(tlPane.querySelectorAll('.pt-dossier-tl-status')[2].textContent, api.I18N['zh-CN'].coordTaskStatusArchived);
    api.applyLocale('en');

    // Click Inline Preview -> opens #thread-screen -> click #btn-back -> seamlessly returns to View D Timeline!
    tlItems[0].querySelector('[data-action="dossier-tl-preview"]').click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, true);
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.equal(api.getState().openThreadId, 'th-act-1');
    assert.equal(api.getState().dossierReturnTaskKey, 'tsk-001');
    assert.equal(api.getState().dossierReturnView, 'timeline');

    doc.getElementById('btn-back').click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('thread-screen').hidden, true);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, false);
    assert.equal(api.getState().openDossierTaskKey, 'tsk-001');
    assert.equal(api.getState().dossierActiveView, 'timeline');
    assert.equal(api.getState().dossierReturnTaskKey, '');
    assert.equal(api.getState().dossierReturnView, 'overview');

    // Opening Settings or External Codex clears dossierReturnTaskKey, dossierReturnView, and dossierReturnDocPath symmetrically
    tlPane.querySelectorAll('.pt-dossier-tl-item')[0].querySelector('[data-action="dossier-tl-preview"]').click();
    await flushMicrotasks(6);
    assert.equal(api.getState().dossierReturnTaskKey, 'tsk-001');
    assert.equal(api.getState().dossierReturnView, 'timeline');
    api.openSettingsScreen();
    assert.equal(api.getState().dossierReturnTaskKey, '');
    assert.equal(api.getState().dossierReturnView, 'overview');
    assert.equal(api.getState().dossierReturnDocPath, '');
    doc.getElementById('btn-settings-back').click();
    await flushMicrotasks(4);

    // Click dossier back button after reopening from board -> returns to board and restores boardScrollTop
    doc.getElementById('threads-cards').querySelector('[data-action="coord-task-dossier"]').click();
    await flushMicrotasks(6);
    doc.getElementById('tab-dossier-timeline').click();
    doc.getElementById('dossier-pane-timeline').querySelector('[data-action="dossier-tl-preview"]').click();
    await flushMicrotasks(6);
    assert.equal(api.getState().dossierReturnTaskKey, 'tsk-001');
    assert.equal(api.getState().dossierReturnView, 'timeline');
    await api.openExternalCodexSessionDrawer('codex-sess-123456');
    assert.equal(api.getState().dossierReturnTaskKey, '');
    assert.equal(api.getState().dossierReturnView, 'overview');
    assert.equal(api.getState().dossierReturnDocPath, '');
    await api.openTaskDossierDrawer('tsk-001');
    await flushMicrotasks(6);
    doc.getElementById('btn-dossier-back').click();
    await flushMicrotasks(4);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, true);
    assert.equal(doc.getElementById('board-screen').hidden, false);
    assert.equal(boardBody.scrollTop, 185);
    assert.equal(env.nativeDialogs.length, 0);
  } finally {
    env.cleanup();
  }
});

test('Group 3 (#49): Docs inline attach/detach contracts, error focus preservation, strict path checks, read-only preview race guard, toast recovery, 3-locale I18N, Escape close, and cross-workspace auto-close', async () => {
  let docsList = [
    { id: 'doc-a', kind: 'doc', target: 'docs/a.md', label: 'Doc A', fileUri: 'file:///repo-alpha/docs/a.md' },
    { id: 'doc-b', kind: 'plan', target: 'docs/b.md', label: 'Doc B', fileUri: 'file:///repo-alpha/docs/b.md' },
  ];
  let docHoldA = null;
  let scopePath = '/repo-alpha';
  let attachErrorMode = false;
  const postedDocsActions = [];
  const docGetCalls = [];
  const serverInfo = {
    apiRevision: 24,
    capabilities: ['compact_state_payload', 'coordinator_tasks', 'coordinator_task_dossier'],
  };

  const env = await bootDossierSandbox({
    workspaceUris: ['/repo-alpha'],
    hasAuxPane: false,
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
            tasks: [
              {
                taskKey: 'tsk-001',
                localId: 'tsk-001',
                title: 'Docs Race Task',
                status: 'active',
                briefPath: '.agents/tasks/tsk-001.md',
                docs: docsList,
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
      if (url.startsWith('/api/task_dossier_doc')) {
        const qs = new URLSearchParams(url.split('?')[1] || '');
        assert.equal(qs.get('path'), null, 'GET /api/task_dossier_doc must send target, not legacy path');
        const target = qs.get('target');
        const docId = qs.get('docId') || '';
        docGetCalls.push({ target, docId });
        if (target === 'docs/a.md') {
          return new Promise((resolve) => {
            docHoldA = () =>
              resolve({
                json: {
                  ok: true,
                  taskId: 'tsk-001',
                  doc: {
                    id: docId || 'doc-a',
                    target: 'docs/a.md',
                    kind: 'doc',
                    exists: true,
                    absPath: '/repo-alpha/docs/a.md',
                    fileUri: 'file:///repo-alpha/docs/a.md',
                    content: '# Stale Doc A Content',
                  },
                  serverInfo,
                },
              });
          });
        }
        return {
          json: {
            ok: true,
            taskId: 'tsk-001',
            doc: {
              id: docId || 'doc-b',
              target,
              kind: 'plan',
              exists: true,
              absPath: `/repo-alpha/${target}`,
              fileUri: `file:///repo-alpha/${target}`,
              content: `# Fresh Doc ${target}\n\n\`\`\`js\nhello();\n\`\`\``,
            },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedDocsActions.push(body);
        if (body.action === 'attach_doc') {
          assert.equal(body.path, undefined, 'attach_doc must send target/docKind, not legacy path');
          assert.equal(body.url, undefined, 'attach_doc must send target/docKind, not legacy url');
          if (attachErrorMode) {
            return { status: 400, json: { ok: false, error: 'Blocked by backend doc policy', serverInfo } };
          }
          docsList = [
            ...docsList,
            {
              id: `doc-${docsList.length + 1}`,
              kind: body.docKind || 'file',
              target: body.target,
              ...(body.label ? { label: body.label } : {}),
            },
          ];
        } else if (body.action === 'detach_doc') {
          assert.equal(body.path, undefined, 'detach_doc must send target/docKind/docId, not legacy path');
          assert.equal(body.url, undefined, 'detach_doc must send target/docKind/docId, not legacy url');
          docsList = docsList.filter((d) => {
            if (body.docId && d.id && d.id === body.docId) return false;
            return (d.target || d.url || d.path) !== body.target;
          });
        }
        return {
          json: {
            ok: true,
            action: body.action,
            docs: docsList,
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        return {
          json: {
            ok: true,
            scopeKey: `ws:${scopePath}`,
            task: { taskKey: 'tsk-001', localId: 'tsk-001', title: 'Docs Race Task', status: 'active', docs: docsList },
            dossier: { exists: true, briefPath: '.agents/tasks/tsk-001.md', content: '# Brief', updatedAt: '2026-12-02T13:00:00.000Z' },
            timeline: [],
            docs: docsList,
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });

  try {
    const { api, doc, fetchCalls, copiedTexts } = env;
    await api.openTaskDossierDrawer('tsk-001', { view: 'docs' });
    await flushMicrotasks(6);

    // Fallback clipboard copy when sidecar.ui.toggleAuxPane is unavailable
    doc.getElementById('btn-dossier-edit-main').click();
    await flushMicrotasks(2);
    assert.ok(copiedTexts.some((t) => t.includes('tsk-001.md')));

    // Client-side path validation aligns with backend security checks (ADS ':', .git segments, Windows reserved devices)
    for (const badPath of [
      '../secret.txt',
      'foo.txt:stream',
      'docs/spec.md:Zone.Identifier',
      'C:\\Windows\\win.ini',
      '.git/config',
      'packages/.GIT/HEAD',
      'docs/CON.md',
      'NUL',
      'lpt1.txt',
      'COM9',
      '.',
    ]) {
      assert.equal(api.validateSafeRepoDocPath(badPath).ok, false, `Must reject unsafe doc path: ${badPath}`);
    }
    for (const okPath of ['.gitignore', 'docs/console.md', 'docs/com10.md', '.agents/tasks/tsk-001.md']) {
      assert.equal(api.validateSafeRepoDocPath(okPath).ok, true, `Must allow safe doc path: ${okPath}`);
    }

    const docsPane = doc.getElementById('dossier-pane-docs');
    // Open inline attach form (not #pt-modal, not native prompt)
    docsPane.querySelector('[data-action="dossier-toggle-attach"]').click();
    assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
    const targetInput = doc.getElementById('dossier-attach-target');
    const labelInput = doc.getElementById('dossier-attach-label');
    assert.ok(targetInput && labelInput);

    // Reject path traversal, ADS ':', .git, reserved device name & unsafe scheme client-side without network POST
    const postsBeforeBad = fetchCalls.filter((c) => c.url === '/api/task_dossier_action').length;
    for (const badInput of [
      '../secret.txt',
      'javascript:alert(1)',
      'foo.txt:stream',
      '.git/config',
      'docs/CON.md',
    ]) {
      targetInput.value = badInput;
      docsPane.querySelector('[data-action="dossier-submit-attach"]').click();
      assert.equal(doc.getElementById('dossier-attach-err').hidden, false, `Form must block ${badInput}`);
    }
    assert.equal(fetchCalls.filter((c) => c.url === '/api/task_dossier_action').length, postsBeforeBad);

    // Backend attach_doc error updates #dossier-attach-err in-place WITHOUT wiping #dossier-attach-target DOM identity/focus
    attachErrorMode = true;
    targetInput.value = 'https://example.com/blocked';
    docsPane.querySelector('[data-action="dossier-submit-attach"]').click();
    await flushMicrotasks(6);
    assert.equal(doc.getElementById('dossier-attach-target'), targetInput, 'Error recovery must NOT rebuild attach input node');
    assert.equal(doc.activeElement, targetInput, 'Error recovery must keep/restore focus on #dossier-attach-target');
    assert.equal(targetInput.disabled, false);
    assert.equal(doc.getElementById('dossier-attach-err').hidden, false);
    assert.ok(doc.getElementById('dossier-attach-err').textContent.includes('Blocked by backend doc policy'));
    attachErrorMode = false;

    // Submit valid https URL + label -> sends { target, docKind: 'url', label }
    targetInput.value = 'https://example.com/design-spec';
    labelInput.value = 'Design Spec';
    docsPane.querySelector('[data-action="dossier-submit-attach"]').click();
    await flushMicrotasks(6);
    const urlAttachPost = postedDocsActions.at(-1);
    assert.equal(urlAttachPost.action, 'attach_doc');
    assert.equal(urlAttachPost.target, 'https://example.com/design-spec');
    assert.equal(urlAttachPost.docKind, 'url');
    assert.equal(urlAttachPost.label, 'Design Spec');
    assert.ok(docsPane.querySelector('a.pt-dossier-doc-link[href="https://example.com/design-spec"][target="_blank"][rel="noopener noreferrer"]'));

    // Submit valid repo doc path -> sends { target, docKind: 'file' }
    docsPane.querySelector('[data-action="dossier-toggle-attach"]').click();
    doc.getElementById('dossier-attach-target').value = 'docs/local-note.md';
    docsPane.querySelector('[data-action="dossier-submit-attach"]').click();
    await flushMicrotasks(6);
    const fileAttachPost = postedDocsActions.at(-1);
    assert.equal(fileAttachPost.action, 'attach_doc');
    assert.equal(fileAttachPost.target, 'docs/local-note.md');
    assert.equal(fileAttachPost.docKind, 'file');

    // Race test: click Doc A (slow) then Doc B (fast), then let Doc A resolve late -> Doc B must remain displayed!
    const docABtn = docsPane.querySelector('[data-action="dossier-select-doc"][data-doc-path="docs/a.md"]');
    const docBBtn = docsPane.querySelector('[data-action="dossier-select-doc"][data-doc-path="docs/b.md"]');
    assert.ok(docABtn && docBBtn);
    assert.equal(docBBtn.dataset.docId, 'doc-b');
    docABtn.click();
    await flushMicrotasks(2);
    docBBtn.click();
    await flushMicrotasks(6);
    assert.deepEqual(docGetCalls.at(-1), { target: 'docs/b.md', docId: 'doc-b' });
    assert.ok(docsPane.innerHTML.includes('Fresh Doc docs/b.md'));
    assert.equal(
      docsPane.querySelector('.pt-dossier-doc-preview [data-action="dossier-open-doc-main"]')?.dataset?.docUri,
      'file:///repo-alpha/docs/b.md',
    );
    assert.equal(typeof docHoldA, 'function');
    docHoldA();
    await flushMicrotasks(6);
    assert.ok(docsPane.innerHTML.includes('Fresh Doc docs/b.md'), 'Late stale Doc A response must NOT overwrite Doc B');
    assert.equal(docsPane.innerHTML.includes('Stale Doc A Content'), false);

    // Detach currently previewed Doc B -> sends { target, docKind, docId } & clears preview/id + removes from list
    const detachB = docsPane.querySelector('[data-action="dossier-detach-doc"][data-doc-path="docs/b.md"]');
    detachB.click();
    await flushMicrotasks(6);
    const detachPost = postedDocsActions.at(-1);
    assert.equal(detachPost.action, 'detach_doc');
    assert.equal(detachPost.target, 'docs/b.md');
    assert.equal(detachPost.docKind, 'plan');
    assert.equal(detachPost.docId, 'doc-b');
    assert.equal(api.getState().dossierDocPath, '');
    assert.equal(api.getState().dossierDocId, '');
    assert.equal(docsPane.querySelector('[data-action="dossier-select-doc"][data-doc-path="docs/b.md"]'), null);

    // View D expired toast cleanup via clearExpiredToastOnRecovery
    api.flashToast('Dossier transient err', 'err', 1500);
    assert.equal(api.getState().dossierToastText, 'Dossier transient err');
    env.advanceClock(2000);
    assert.equal(api.clearExpiredToastOnRecovery({ prevLiveOk: true }), true);
    assert.equal(api.getState().dossierToastText, '');
    assert.equal(doc.getElementById('dossier-toast-bar').hidden, true);

    // Live 3-locale refresh
    api.applyLocale('zh-CN');
    assert.equal(doc.getElementById('lbl-tab-dossier-overview').textContent, api.I18N['zh-CN'].dossierTabOverview);
    api.applyLocale('zh-TW');
    assert.equal(doc.getElementById('lbl-tab-dossier-overview').textContent, api.I18N['zh-TW'].dossierTabOverview);
    api.applyLocale('en');

    // Escape closes View D cleanly
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(doc.getElementById('task-dossier-screen').hidden, true);
    assert.equal(api.getState().openDossierTaskKey, '');

    // Reopen and switch workspace while doc A is in-flight -> auto closes View D & drops stale resolve
    await api.openTaskDossierDrawer('tsk-001', { view: 'docs' });
    await flushMicrotasks(4);
    docsPane.querySelector('[data-action="dossier-select-doc"][data-doc-path="docs/a.md"]').click();
    await flushMicrotasks(2);
    scopePath = '/repo-beta';
    await env.triggerWorkspaceChange('/repo-beta');
    assert.equal(doc.getElementById('task-dossier-screen').hidden, true);
    assert.equal(api.getState().openDossierTaskKey, '');
    assert.equal(api.getState().dossierReturnTaskKey, '');
    if (typeof docHoldA === 'function') docHoldA();
    await flushMicrotasks(4);
    assert.equal(doc.getElementById('task-dossier-screen').hidden, true);
    assert.equal(env.nativeDialogs.length, 0);
  } finally {
    env.cleanup();
  }
});

test('Group 4 (#54 View D): pinned todos render, bottom deduplication, roadmap-next backtick fix, inline code/strike guard, and alias parity', async () => {
  const app = readLf(APP_JS_PATH);
  const taskTodosSrc = readLf(TASK_TODOS_MJS_PATH);

  // 1. Static parity check between backend DOSSIER_SECTION_DEFS.todos.aliases and frontend DOSSIER_TODOS_HEADING_ALIASES
  const backendDefsBlock = sliceBetween(
    taskTodosSrc,
    'export const DOSSIER_SECTION_DEFS = {',
    '\nconst CONTROL_CHAR_RE',
  ).replace(/^export\s+/, '');
  const frontendAliasBlock = sliceBetween(app, 'const DOSSIER_TODOS_HEADING_ALIASES = new Set([', ']);');
  const backendCtx = {};
  const frontendCtx = { Set };
  vm.runInNewContext(`${backendDefsBlock}\nthis.aliases = DOSSIER_SECTION_DEFS.todos.aliases;`, backendCtx);
  vm.runInNewContext(`${frontendAliasBlock}]);\nthis.aliases = [...DOSSIER_TODOS_HEADING_ALIASES];`, frontendCtx);
  assert.deepEqual(
    [...frontendCtx.aliases].sort(),
    [...backendCtx.aliases].sort(),
    'Frontend DOSSIER_TODOS_HEADING_ALIASES must match backend DOSSIER_SECTION_DEFS.todos.aliases 100%',
  );

  // 2. Verify slice self-containment for extractFileExtBadge .. bindStreamInteractiveElements
  const mdSlice = sliceBetween(app, 'function extractFileExtBadge(label, uri) {', '\n  function bindStreamInteractiveElements(');
  const i18nSlice = sliceBetween(app, 'const I18N = {', 'let curLocale =');
  const mdCtx = {
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Set,
    Map,
    RegExp,
    Uint32Array,
  };
  vm.runInNewContext(
    `${i18nSlice}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    ${mdSlice}
    this.api = { renderInlineMd, renderMarkdown };`,
    mdCtx,
  );
  assert.equal(
    mdCtx.api.renderInlineMd('Keep `a**b**c` and `~~no~~` and `$1$$`, parse **bold** and ~~strike~~'),
    'Keep <code>a**b**c</code> and <code>~~no~~</code> and <code>$1$$</code>, parse <strong>bold</strong> and <del>strike</del>',
  );
  const plusListHtml = mdCtx.api.renderMarkdown('+ [x] Plus done\n+ Plus plain');
  assert.ok(plusListHtml.includes('class="pt-md-task-item is-done"'));
  assert.ok(plusListHtml.includes('<li>Plus plain</li>'));

  // 3. End-to-end View D DOM tests across headings, locales, fences, placeholders, todos-only, and interactions
  let activeContent = '';
  let activeRoadmap = null;
  const serverInfo = {
    apiRevision: 24,
    capabilities: ['compact_state_payload', 'coordinator_tasks', 'coordinator_task_dossier'],
  };

  const env = await bootDossierSandbox({
    hasAuxPane: true,
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'zh-CN',
            scopeKey: 'ws:/repo-view-d',
            projectId: 'proj-view-d',
            workspacePath: '/repo-view-d',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator]' },
            tasks: [
              {
                taskKey: 'tsk-022',
                localId: 'tsk-022',
                title: 'View D Pinned Todos',
                status: 'active',
                briefPath: '.agents/tasks/tsk-022.md',
                ...(activeRoadmap ? { roadmapSummary: activeRoadmap } : {}),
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
            scopeKey: 'ws:/repo-view-d',
            task: {
              taskKey: 'tsk-022',
              localId: 'tsk-022',
              title: 'View D Pinned Todos',
              status: 'active',
              briefPath: '.agents/tasks/tsk-022.md',
              ...(activeRoadmap ? { roadmapSummary: activeRoadmap } : {}),
            },
            dossier: {
              exists: true,
              briefPath: '.agents/tasks/tsk-022.md',
              content: activeContent,
              roadmapSummary: activeRoadmap,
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
    const { api, doc, auxPaneCalls, copiedTexts } = env;
    const loadContent = async (md, roadmap) => {
      activeContent = md;
      activeRoadmap = roadmap;
      await api.refreshBoard(true);
      await api.openTaskDossierDrawer('tsk-022', { view: 'overview' });
      await flushMicrotasks(6);
    };

    // (a) Standard 5-section Chinese/English/Traditional dossiers: pinned at top, deduplicated at bottom, interactive pills & code copy work in pinned box
    const headingSamples = [
      { heading: '当前待办与路线图', locale: 'zh-CN' },
      { heading: '待办与路线图', locale: 'zh-CN' },
      { heading: 'Roadmap & Todos', locale: 'en' },
      { heading: 'Current Todos & Roadmap', locale: 'en' },
      { heading: '當前待辦與路線圖', locale: 'zh-TW' },
    ];
    for (const sample of headingSamples) {
      api.applyLocale(sample.locale);
      const md = [
        '# [tsk-022] Demo',
        '',
        '## 背景与目标',
        '保留在底部卡片的正文内容。',
        '',
        `## ${sample.heading}:`,
        '### Phase 1',
        '- [x] 完成 `thr-112` 与 [app.js](file:///repo-view-d/sidecars/threads/app.js)',
        '- [ ] 完成 `thr-113` 与 **加粗** 和 ~~旧方案~~',
        '',
        '```js',
        'const pinned = true;',
        '```',
        '',
        '## 关联文档与链接',
        '- Issue #54',
      ].join('\n');
      await loadContent(md, {
        done: 1,
        total: 2,
        nextTodo: '完成 `thr-113` 与 **加粗** 和 ~~旧方案~~',
      });

      const pane = doc.getElementById('dossier-pane-overview');
      const pinnedTodos = pane.querySelector('#dossier-overview-todos');
      const bottomMd = pane.querySelector('#dossier-overview-md');
      assert.ok(pinnedTodos, `Pinned todos must render for "${sample.heading}"`);
      assert.equal(pinnedTodos.classList.contains('pt-dossier-todos-body'), true);
      assert.equal(pinnedTodos.classList.contains('msg-assistant'), true);
      assert.ok(pinnedTodos.innerHTML.includes('Phase 1'), 'Subheading ### inside todos must stay inside pinned todos');
      assert.ok(pinnedTodos.innerHTML.includes('<code>thr-113</code>'));
      assert.ok(pinnedTodos.innerHTML.includes('<del>旧方案</del>'));
      assert.ok(bottomMd, 'Remaining sections must render in #dossier-overview-md');
      assert.ok(bottomMd.innerHTML.includes('保留在底部卡片的正文内容'));
      assert.ok(bottomMd.innerHTML.includes('Issue #54'));
      assert.equal(bottomMd.innerHTML.includes('thr-113'), false, 'Todos section must NOT duplicate in bottom card');
      assert.equal(pane.querySelectorAll('.pt-md-task-item').length, 2, 'Total .pt-md-task-item count must not double');

      // Roadmap next-todo line renders <code> instead of raw backticks
      const nextEl = pane.querySelector('.pt-dossier-roadmap-next');
      assert.ok(nextEl);
      assert.equal(nextEl.innerHTML.includes('`thr-113`'), false, 'No raw backticks allowed in .pt-dossier-roadmap-next');
      assert.ok(nextEl.innerHTML.includes('<code>thr-113</code>'));
      assert.ok(nextEl.innerHTML.includes('<strong>加粗</strong>'));
      assert.ok(nextEl.innerHTML.includes('<del>旧方案</del>'));

      // Board card tooltip strips raw backticks, **, and ~~
      const badgeEl = doc.getElementById('threads-cards').querySelector('.pt-ctask-cnt.is-roadmap');
      assert.ok(badgeEl);
      assert.equal(badgeEl.title.includes('`'), false);
      assert.equal(badgeEl.title.includes('**'), false);
      assert.equal(badgeEl.title.includes('~~'), false);
      assert.ok(badgeEl.title.includes('thr-113'));

      // Interactive file pill & code copy inside pinned todos
      const pinnedPill = pinnedTodos.querySelector('.file-pill');
      assert.ok(pinnedPill);
      const auxBefore = auxPaneCalls.length;
      pinnedPill.click();
      assert.equal(auxPaneCalls.length, auxBefore + 1);
      assert.equal(auxPaneCalls.at(-1).uri, 'file:///repo-view-d/sidecars/threads/app.js');

      const copyBtn = pinnedTodos.querySelector('.code-copy');
      assert.ok(copyBtn);
      const copyBefore = copiedTexts.length;
      copyBtn.click();
      assert.equal(copiedTexts.length, copyBefore + 1);
      assert.ok(copiedTexts.at(-1).includes('const pinned = true;'));
    }

    // (b) Fenced fake ## Todos must NOT be split out
    const fencedFakeMd = [
      '# Demo',
      '',
      '## 背景与目标',
      '```markdown',
      '## Todos',
      '- [ ] Fake fence todo',
      '```',
      '',
      '~~~md',
      '## Roadmap',
      '- [ ] Another fence todo',
      '~~~',
    ].join('\n');
    await loadContent(fencedFakeMd, null);
    const paneFence = doc.getElementById('dossier-pane-overview');
    assert.equal(paneFence.querySelector('#dossier-overview-todos'), null);
    assert.ok(paneFence.querySelector('#dossier-overview-md').innerHTML.includes('Fake fence todo'));

    // (c) Placeholder-only todos section or unheaded checkboxes must NOT render #dossier-overview-todos
    for (const placeholder of [
      '_暂无待办条目（使用 `- [ ] ...` 添加）_',
      '_No roadmap items yet (add `- [ ] ...`)._',
    ]) {
      await loadContent(`## 背景与目标\n简介\n\n## 当前待办与路线图\n\n${placeholder}\n`, null);
      const panePh = doc.getElementById('dossier-pane-overview');
      assert.equal(panePh.querySelector('#dossier-overview-todos'), null, `Placeholder must not render pinned box: ${placeholder}`);
      assert.ok(panePh.querySelector('#dossier-overview-md'));
    }

    await loadContent('# Unheaded\n\n- [x] A\n- [ ] B', { done: 1, total: 2, nextTodo: 'B' });
    const paneUnheaded = doc.getElementById('dossier-pane-overview');
    assert.equal(paneUnheaded.querySelector('#dossier-overview-todos'), null);
    assert.equal(paneUnheaded.querySelector('#dossier-overview-md').querySelectorAll('.pt-md-task-item').length, 2);

    // (d) Pure todos-only dossier must NOT render bottom .pt-dossier-md-card or fake empty title
    await loadContent('## 当前待办与路线图\n\n- [ ] Only pinned task', { done: 0, total: 1, nextTodo: 'Only pinned task' });
    const panePure = doc.getElementById('dossier-pane-overview');
    assert.ok(panePure.querySelector('#dossier-overview-todos'));
    assert.equal(panePure.querySelector('#dossier-overview-md'), null);
    assert.equal(panePure.querySelector('.pt-dossier-md-card'), null);
    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      assert.equal(panePure.innerHTML.includes(api.I18N[loc].dossierEmptyTitle), false);
    }

    // (e) rmTotal === 0 with non-checkbox bullet items still renders pinned #dossier-overview-todos
    await loadContent('## 当前待办与路线图\n\n+ 普通路线条目\n\n## 背景与目标\n说明', null);
    const panePlainBullets = doc.getElementById('dossier-pane-overview');
    assert.ok(panePlainBullets.querySelector('#dossier-overview-todos'));
    assert.ok(panePlainBullets.querySelector('#dossier-overview-todos').innerHTML.includes('普通路线条目'));
    assert.equal(panePlainBullets.querySelector('#dossier-overview-md').innerHTML.includes('普通路线条目'), false);
  } finally {
    env.cleanup();
  }
});
