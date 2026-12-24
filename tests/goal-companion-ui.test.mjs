import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs');
const SELF_PATH = fileURLToPath(import.meta.url);

function readLf(path) {
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  if (s < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  if (e < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

function extractCssRuleBlock(css, selectorPrefix) {
  const idx = css.indexOf(selectorPrefix);
  assert.ok(idx >= 0, `Missing CSS block starting with ${selectorPrefix}`);
  const openIdx = css.indexOf('{', idx);
  assert.ok(openIdx >= idx, `Missing { for ${selectorPrefix}`);
  let depth = 0;
  for (let i = openIdx; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(idx, i + 1);
    }
  }
  throw new Error(`Unclosed CSS block for ${selectorPrefix}`);
}

function extractBalancedFn(source, fnName) {
  const sig = `function ${fnName}(`;
  const asyncSig = `async function ${fnName}(`;
  let idx = source.indexOf(sig);
  if (idx < 0) idx = source.indexOf(asyncSig);
  assert.ok(idx >= 0, `Missing function ${fnName}`);
  const parenOpen = source.indexOf('(', idx);
  let pDepth = 0;
  let parenClose = parenOpen;
  for (let i = parenOpen; i < source.length; i += 1) {
    if (source[i] === '(') pDepth += 1;
    else if (source[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        parenClose = i;
        break;
      }
    }
  }
  const braceStart = source.indexOf('{', parenClose);
  assert.ok(braceStart > parenClose, `Missing opening brace for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1] || '';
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
    if (inTpl) {
      if (ch === '\\') escaped = true;
      else if (ch === '$' && next === '{') {
        tmplExprDepths.push(depth);
        depth += 1;
        inTpl = false;
        i += 1;
      } else if (ch === '`') {
        inTpl = false;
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
      inTpl = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTpl = true;
      } else if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for ${fnName}`);
}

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
      if (this.owner._className) this.owner._attrs.set('class', this.owner._className);
      else this.owner._attrs.delete('class');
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
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this._ownerDoc = ownerDoc;
      this._id = '';
      this._className = '';
      this._attrs = new Map();
      this.classList = new MockClassList(this);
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
      this._lastRawHtml = '';
      this.scrollCalls = [];
    }

    get attributes() {
      const list = [];
      for (const [name, value] of this._attrs.entries()) {
        list.push({ name, value });
      }
      return list;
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
    get childElementCount() {
      return this.children.length;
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
      for (const [k, v] of this._attrs.entries()) {
        if (k === 'id' || k === 'class' || k === 'open' || k === 'hidden') continue;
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
    removeAttribute(k) {
      const key = String(k);
      this._attrs.delete(key);
      if (key === 'hidden') this.hidden = false;
      else if (key === 'disabled') this.disabled = false;
      else if (key === 'class') this.className = '';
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
      return this.querySelectorAll(selector)[0] || null;
    }
    addEventListener(type, fn, options = false) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const once = typeof options === 'object' && Boolean(options?.once);
      this._listeners.push({ type, fn, capture, once });
    }
    removeEventListener(type, fn, options = false) {
      const hasCapArg = arguments.length >= 3;
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      this._listeners = this._listeners.filter((l) => {
        if (l.type !== type || l.fn !== fn) return true;
        if (hasCapArg && Boolean(l.capture) !== capture) return true;
        return false;
      });
    }
    dispatchEvent(eventObj) {
      const ev = typeof eventObj === 'string' ? { type: eventObj, bubbles: true } : { ...eventObj };
      ev.target = ev.target || this;
      let stopped = false;
      ev.stopPropagation = () => {
        stopped = true;
      };
      ev.preventDefault = () => {
        ev.defaultPrevented = true;
      };

      const ancestors = [];
      let p = this.parentNode;
      while (p && p.nodeType === 1) {
        ancestors.unshift(p);
        p = p.parentNode;
      }
      if (
        this._ownerDoc &&
        Array.isArray(this._ownerDoc._docListeners) &&
        (this === this._ownerDoc.body || ancestors.includes(this._ownerDoc.body))
      ) {
        ev.currentTarget = this._ownerDoc;
        for (const item of [...this._ownerDoc._docListeners]) {
          if (stopped) break;
          if (item.type === ev.type && item.capture) item.fn(ev);
        }
      }
      for (const anc of ancestors) {
        if (stopped) break;
        ev.currentTarget = anc;
        for (const l of [...anc._listeners]) {
          if (l.type === ev.type && l.capture) {
            if (l.once) anc.removeEventListener(l.type, l.fn);
            l.fn(ev);
          }
        }
      }
      if (!stopped) {
        ev.currentTarget = this;
        for (const l of [...this._listeners]) {
          if (l.type === ev.type) {
            if (l.once) this.removeEventListener(l.type, l.fn);
            l.fn(ev);
          }
        }
      }
      if (ev.bubbles !== false) {
        for (let i = ancestors.length - 1; i >= 0; i -= 1) {
          if (stopped) break;
          const anc = ancestors[i];
          ev.currentTarget = anc;
          for (const l of [...anc._listeners]) {
            if (l.type === ev.type && !l.capture) {
              if (l.once) anc.removeEventListener(l.type, l.fn);
              l.fn(ev);
            }
          }
        }
        if (
          !stopped &&
          this._ownerDoc &&
          Array.isArray(this._ownerDoc._docListeners) &&
          (this === this._ownerDoc.body || ancestors.includes(this._ownerDoc.body))
        ) {
          ev.currentTarget = this._ownerDoc;
          for (const item of [...this._ownerDoc._docListeners]) {
            if (stopped) break;
            if (item.type === ev.type && !item.capture) item.fn(ev);
          }
        }
      }
      return !ev.defaultPrevented;
    }
    click() {
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
    }
    scrollIntoView(opts) {
      this.scrollCalls.push(opts === undefined ? null : opts);
    }
    getBoundingClientRect() {
      return { top: 0, bottom: 100, left: 0, right: 300, width: 300, height: 100 };
    }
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
        el.setAttribute(am[1], am[2] !== undefined ? decodeEntities(am[2]) : '');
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
    visibilityState: 'visible',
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
        const tag = id.startsWith('btn-')
          ? 'button'
          : id.startsWith('f-model') || id.startsWith('f-tier')
            ? 'select'
            : id.includes('input') || id === 'f-prompt'
              ? 'textarea'
              : 'div';
        const el = new MockElement(tag, doc);
        el.id = id;
        elementsById.set(id, el);
      }
      return elementsById.get(id);
    },
    querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
    querySelector: (sel) => bodyEl.querySelector(sel),
    addEventListener: (type, fn, cap = false) => {
      const capture = typeof cap === 'boolean' ? cap : Boolean(cap?.capture);
      doc._docListeners.push({ type, fn, capture });
    },
    removeEventListener: (type, fn, cap = false) => {
      const hasCap = arguments.length >= 3;
      const capture = typeof cap === 'boolean' ? cap : Boolean(cap?.capture);
      doc._docListeners = doc._docListeners.filter((item) => {
        if (item.type !== type || item.fn !== fn) return true;
        if (hasCap && Boolean(item.capture) !== capture) return true;
        return false;
      });
    },
    dispatchEvent: (evOrType) => {
      const ev = typeof evOrType === 'string' ? { type: evOrType } : { ...evOrType };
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
        if (node.id) elementsById.set(node.id, node);
        for (const ch of node.children || []) registerIds(ch);
      };
      registerIds(bodyEl);
    }
  }

  return { doc, docEl };
}

async function bootGoalCompanionSandbox({
  getSnap = () => null,
  initialStorage = {},
  storageMode = 'memory',
  extraCapabilities = [],
  onFetch = null,
  reducedMotion = false,
  windowWidth = 480,
  windowHeight = 720,
  rafMode = 'sync',
  ignoreCancelRaf = false,
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createMiniDom({ initialLocale: 'en', initialHtml: htmlSrc });

  const storageStore = new Map(Object.entries(initialStorage).map(([k, v]) => [String(k), String(v)]));
  const toggleCalls = [];
  const fetchUrls = [];
  const winListeners = new Map();
  const intervals = new Map();
  let nextIntervalId = 1;

  let fakeNow = Date.UTC(2026, 11, 3, 8, 0, 0);
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNow]));
    }
    static now() {
      return fakeNow;
    }
  };

  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, runAt: fakeNow + Math.max(0, Number(ms) || 0), ms: Number(ms) || 0 });
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };
  const advanceTimers = (deltaMs) => {
    fakeNow += deltaMs;
    while (true) {
      const due = [...timers.entries()]
        .filter(([, entry]) => entry.runAt <= fakeNow)
        .sort((a, b) => a[1].runAt - b[1].runAt);
      if (!due.length) break;
      const [id, entry] = due[0];
      timers.delete(id);
      entry.fn();
    }
  };

  let nextRafId = 1;
  const rafQueue = new Map();
  const rafScheduledIds = [];
  const rafCancelledIds = [];
  const fakeRequestAnimationFrame =
    rafMode === 'queue'
      ? (fn) => {
          const id = nextRafId++;
          rafQueue.set(id, fn);
          rafScheduledIds.push(id);
          return id;
        }
      : (fn) => {
          const id = nextRafId++;
          rafScheduledIds.push(id);
          fn();
          return id;
        };
  const fakeCancelAnimationFrame = (id) => {
    rafCancelledIds.push(id);
    if (!ignoreCancelRaf) {
      rafQueue.delete(id);
    }
  };
  const flushAnimationFrames = (maxFrames = 1) => {
    let executed = 0;
    for (let f = 0; f < maxFrames; f += 1) {
      const batch = [...rafQueue.entries()];
      if (!batch.length) break;
      rafQueue.clear();
      for (const [, cb] of batch) {
        executed += 1;
        cb(fakeNow);
      }
    }
    return executed;
  };

  let domMutatedCount = 0;

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  const __origMarkMutated = markBoardDomMutated;\n` +
      `  markBoardDomMutated = () => { globalThis.__gcDomMutatedCount += 1; return __origMarkMutated(); };\n` +
      `  globalThis.__GC_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    refreshBoard,\n` +
      `    renderBoard,\n` +
      `    applyLocale,\n` +
      `    resetScopeOnWorkspaceChange,\n` +
      `    GOAL_COMPANION_SKINS,\n` +
      `    GOAL_COMPANION_MOTION_PREFS,\n` +
      `    readGoalCompanionSkinPref,\n` +
      `    writeGoalCompanionSkinPref,\n` +
      `    readMotionPreference,\n` +
      `    writeMotionPreference,\n` +
      `    getMotionPreference,\n` +
      `    setMotionPreference,\n` +
      `    setGoalCompanionSkin,\n` +
      `    resetGoalCompanionAppearanceDefaults,\n` +
      `    openGoalCompanionSkinPopover,\n` +
      `    closeGoalCompanionSkinPopover,\n` +
      `    positionGoalCompanionSkinPopover,\n` +
      `    handleGoalCompanionAction,\n` +
      `    renderAppearanceSettingsCard,\n` +
      `    openSettingsScreen,\n` +
      `    closeSettingsScreen,\n` +
      `    openThreadDrawer,\n` +
      `    openExternalCodexSessionDrawer,\n` +
      `    openTaskDossierDrawer,\n` +
      `    closeTaskDossierDrawer,\n` +
      `    openRebindCoordinatorModal,\n` +
      `    resetExtraModalBoxes,\n` +
      `    setActiveModalCtx: (v) => { activeModalCtx = v; },\n` +
      `    getActiveModalCtx: () => activeModalCtx,\n` +
      `    switchBoardTab,\n` +
      `    isSettingsDraftDirty,\n` +
      `    getSettingsDirty: () => settingsDirtyByUser,\n` +
      `    setSettingsDirty: (v) => { settingsDirtyByUser = Boolean(v); },\n` +
      `    computeGoalCompanionState,\n` +
      `    computeGoalCompanionProgress,\n` +
      `    resolveGoalCompanionProgressJumpTarget,\n` +
      `    resolveGoalCompanionProgressTip,\n` +
      `    buildGoalCompanionParallelTracks,\n` +
      `    buildGoalCompanionRatioProgress,\n` +
      `    syncGoalCompanionSegTrackNodes,\n` +
      `    syncGoalCardMood,\n` +
      `    resetGoalCompanionState,\n` +
      `    renderGoalCompanion,\n` +
      `    renderGoalCompanionSvg,\n` +
      `    applyGoalCompanionOneShotFeedback,\n` +
      `    triggerGoalCompanionPoke,\n` +
      `    cycleGoalCompanionSkin,\n` +
      `    getGoalCompanionRafState: () => ({\n` +
      `      pokeRafId: typeof goalCompanionPokeRafId !== 'undefined' ? goalCompanionPokeRafId : 0,\n` +
      `      pokeRafToken: typeof goalCompanionPokeRafToken !== 'undefined' ? goalCompanionPokeRafToken : 0,\n` +
      `      enterRafId: typeof goalCompanionEnterRafId !== 'undefined' ? goalCompanionEnterRafId : 0,\n` +
      `      enterRafToken: typeof goalCompanionEnterRafToken !== 'undefined' ? goalCompanionEnterRafToken : 0,\n` +
      `    }),\n` +
      `    isBoardLiveActive,\n` +
      `    hasActiveRunningThreads,\n` +
      `    getEffectiveBoardPollMs,\n` +
      `    getEffectiveChatPollMs,\n` +
      `    syncPanelMotionState,\n` +
      `    shouldRunLiveDurationTimer,\n` +
      `    getArchivableWorktreeThreads,\n` +
      `    setBoardGroupMode,\n` +
      `    setThreadsWideLayout: (v) => { if (typeof threadsWideLayout !== 'undefined') threadsWideLayout = Boolean(v); },\n` +
      `    setThreadsSectionCollapsed: (v) => { threadsSectionCollapsed = Boolean(v); },\n` +
      `    setDecisionsPanelCollapsed: (v) => { decisionsPanelCollapsed = Boolean(v); },\n` +
      `    collapseTaskId: (k) => { collapsedTaskIds.add(k); },\n` +
      `    setUngroupedTasksCollapsed: (v) => { ungroupedTasksCollapsed = Boolean(v); },\n` +
      `    setDecisionCustomDraft: (did, txt) => {\n` +
      `      expandedCustomDecisionIds.add(did);\n` +
      `      decisionCustomDrafts.set(did, String(txt ?? ''));\n` +
      `    },\n` +
      `    getDecisionCustomDrafts: () => Object.fromEntries(decisionCustomDrafts.entries()),\n` +
      `    getState: () => ({\n` +
      `      curLocale,\n` +
      `      goalCompanionSkin,\n` +
      `      motionPreference,\n` +
      `      goalCompanionSkinPopoverOpen,\n` +
      `      goalCompanionLastState,\n` +
      `      lastGoalCompanionKey,\n` +
      `      goalCompanionSelectedTrackKey: typeof goalCompanionSelectedTrackKey !== 'undefined' ? goalCompanionSelectedTrackKey : null,\n` +
      `      goalCompanionTracksExpanded: typeof goalCompanionTracksExpanded !== 'undefined' ? goalCompanionTracksExpanded : false,\n` +
      `      selectedMasterTaskKey: typeof selectedMasterTaskKey !== 'undefined' ? selectedMasterTaskKey : '',\n` +
      `      selectedDetailTab: typeof selectedDetailTab !== 'undefined' ? selectedDetailTab : 'active',\n` +
      `      threadsWideLayout: typeof threadsWideLayout !== 'undefined' ? threadsWideLayout : false,\n` +
      `      goalCompanionPokeCount,\n` +
      `      goalCompanionPokeComboCount,\n` +
      `      goalCompanionPokeIsCombo,\n` +
      `      goalCompanionPokeComboOrder,\n` +
      `      goalCompanionPokeActive,\n` +
      `      goalCompanionPokeMood,\n` +
      `      threadsSectionCollapsed,\n` +
      `      decisionsPanelCollapsed,\n` +
      `      ungroupedTasksCollapsed,\n` +
      `      openDossierTaskKey: typeof openDossierTaskKey !== 'undefined' ? openDossierTaskKey : '',\n` +
      `      currentTab: typeof currentTab !== 'undefined' ? currentTab : 'threads',\n` +
      `    }),\n` +
      `  };\n})();\n`,
  );

  const defaultCaps = [
    'coordinator_tasks',
    'thread_worktree_merge_request',
    ...extraCapabilities,
  ];
  const fetchStub = async (rawUrl, init = {}) => {
    const url = String(rawUrl || '');
    fetchUrls.push(url);
    if (typeof onFetch === 'function') {
      const custom = await onFetch(url, init);
      if (custom !== undefined) {
        return {
          ok: (custom?.status ?? 200) >= 200 && (custom?.status ?? 200) < 300,
          status: custom?.status ?? 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify(custom?.json ?? custom),
          json: async () => custom?.json ?? custom,
        };
      }
    }
    const snap = getSnap() || {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      hasGitRepo: true,
      coordinator: null,
      threads: [],
      decisions: [],
      tasks: [],
      serverInfo: { apiRevision: 24, capabilities: defaultCaps },
    };
    if (snap && !snap.serverInfo) {
      snap.serverInfo = { apiRevision: 24, capabilities: defaultCaps };
    }
    const makeRes = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });
    const serverInfo = snap?.serverInfo || { apiRevision: 24, capabilities: defaultCaps };
    if (url.startsWith('/api/state')) return makeRes(snap);
    if (url.startsWith('/api/models')) return makeRes({ ok: true, locale: 'en', models: [], serverInfo });
    if (url.startsWith('/api/settings')) {
      return makeRes({ ok: true, scopeKey: '/repo-gc', settings: { defaults: {}, projects: {} }, effective: { scopeKey: '/repo-gc', codex: {} }, serverInfo });
    }
    if (url.startsWith('/api/plugin_update')) {
      return makeRes({ ok: true, supported: true, channel: 'stable', serverInfo });
    }
    if (url.startsWith('/api/codex_probe')) {
      return makeRes({ ok: true, installed: false, loginStatus: { loggedIn: false }, serverInfo });
    }
    if (url.startsWith('/api/task_dossier')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      const tkKey = qs.get('taskId') || qs.get('taskKey') || 'tsk-1';
      const taskObj = (Array.isArray(snap?.tasks) ? snap.tasks : []).find((tk) => tk.taskKey === tkKey) || {
        taskKey: tkKey,
        localId: tkKey,
        title: tkKey,
        status: 'active',
      };
      return makeRes({
        ok: true,
        scopeKey: snap?.scopeKey || '/repo-gc',
        task: taskObj,
        dossier: { taskKey: tkKey, briefMd: '', docs: [], todos: [] },
        serverInfo,
      });
    }
    return makeRes({ ok: true, serverInfo });
  };

  const windowObj = {
    location: { search: '' },
    innerWidth: windowWidth,
    innerHeight: windowHeight,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      if (!winListeners.has(type)) return;
      winListeners.set(type, winListeners.get(type).filter((f) => f !== fn));
    },
    dispatchEvent: (ev) => {
      const type = typeof ev === 'string' ? ev : ev?.type;
      for (const fn of [...(winListeners.get(type) || [])]) {
        fn(typeof ev === 'string' ? { type } : ev);
      }
    },
    getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', display: 'block' }),
    sidecar: {
      getWorkspaceUris: async () => ['/repo-gc'],
      getConversationId: async () => 'conv-coord-gc',
      onWorkspaceChange: () => {},
      onConversationChange: () => {},
      ui: {
        toggleConversation: (cid) => toggleCalls.push(cid),
      },
    },
    marked: { parse: (md) => `<p>${md}</p>`, use: () => {} },
    DOMPurify: { sanitize: (h) => h },
    matchMedia: () => ({ matches: Boolean(reducedMotion), addEventListener: () => {} }),
  };

  if (storageMode === 'memory') {
    windowObj.localStorage = {
      getItem: (k) => (storageStore.has(String(k)) ? storageStore.get(String(k)) : null),
      setItem: (k, v) => storageStore.set(String(k), String(v)),
      removeItem: (k) => storageStore.delete(String(k)),
    };
  } else if (storageMode === 'throwing') {
    Object.defineProperty(windowObj, 'localStorage', {
      get() {
        throw new Error('SecurityError: restricted webview storage');
      },
    });
  }

  const sandbox = {
    window: windowObj,
    document: doc,
    location: { search: '' },
    navigator: { clipboard: { writeText: async () => {} }, language: 'en-US' },
    getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', display: 'block' }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CSS: { escape: (s) => String(s) },
    fetch: fetchStub,
    Date: FakeDate,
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
    setInterval: (_fn, ms) => {
      const id = nextIntervalId++;
      intervals.set(id, ms);
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    requestAnimationFrame: fakeRequestAnimationFrame,
    cancelAnimationFrame: fakeCancelAnimationFrame,
    console,
    globalThis: null,
    __gcDomMutatedCount: 0,
  };
  if (storageMode === 'memory') {
    sandbox.localStorage = windowObj.localStorage;
  } else if (storageMode === 'throwing') {
    Object.defineProperty(sandbox, 'localStorage', {
      get() {
        throw new Error('SecurityError: restricted global storage');
      },
    });
  }
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;

  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const hooks = sandbox.__GC_HOOKS;
  await hooks.startPromise;
  domMutatedCount = sandbox.__gcDomMutatedCount;

  return {
    doc,
    docEl,
    windowObj,
    hooks,
    storageStore,
    toggleCalls,
    fetchUrls,
    intervals,
    advanceTimers,
    flushAnimationFrames,
    getRafQueueSize: () => rafQueue.size,
    getRafScheduledIds: () => [...rafScheduledIds],
    getRafCancelledIds: () => [...rafCancelledIds],
    getDomMutatedCount: () => sandbox.__gcDomMutatedCount,
    getDocListeners: () => doc._docListeners.map((item) => ({ type: item.type, capture: Boolean(item.capture) })),
    resetDomMutatedCount: () => {
      sandbox.__gcDomMutatedCount = 0;
      domMutatedCount = 0;
      return domMutatedCount;
    },
    cleanup: () => {
      intervals.clear();
      timers.clear();
      rafQueue.clear();
    },
  };
}

test('Goal Companion static hygiene: HTML mount, rev 38 aligned, 19 CSS infinite rules + #42 5-piece gate, 3-locale I18N, zero U+00B7, strict LF', () => {
  const html = readLf(HTML_PATH);
  const app = readLf(APP_JS_PATH);
  const css = readLf(CSS_PATH);
  const mainMjs = readLf(MAIN_MJS_PATH);
  const selfSrc = readFileSync(SELF_PATH);

  // 1. Mount position inside #goal-card strictly after #goal-sub without altering #goal-sub
  const goalCardMatch = html.match(/<div id="goal-card"[\s\S]*?<\/div>\s*\n\s*<div id="migration-transition-banner"/);
  assert.ok(goalCardMatch, 'Expected #goal-card block in index.html');
  const goalCardHtml = goalCardMatch[0];
  const subPos = goalCardHtml.indexOf('<div id="goal-sub" class="goal-sub"></div>');
  const compPos = goalCardHtml.indexOf('<div id="goal-companion" class="goal-companion"></div>');
  assert.ok(subPos > 0 && compPos > subPos, '#goal-companion must sit directly below #goal-sub inside #goal-card');

  // 2. Anti-misclick exclusion inside #goal-card click listener & typeof guards in renderBoard
  const goalCardClickSlice = sliceBetween(app, 'elGoalCard.addEventListener(\'click\'', 'elBtnChatCoord.addEventListener');
  assert.ok(goalCardClickSlice.includes("e.target.closest('#goal-companion')"), '#goal-card click must exclude #goal-companion');

  const renderBoardSlice = sliceBetween(app, 'function renderBoard(snap) {', '\n  // ---------- 1:1 Native Main Chat');
  assert.match(renderBoardSlice, /typeof renderGoalCompanion === ['"]function['"]/);

  // 3. No backend protocol/revision changes
  assert.match(mainMjs, /const SERVER_API_REVISION = 48;/);
  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 48;/);

  // 4. CSS: strictly 19 infinite blocks (15 existing + 4 gated companion micro-motions), pure transform/opacity keyframes,
  //    light-mode specificity fixes, :root.pt-anim-paused / :root.pt-all-idle / reduced-motion, <=360px & <=320px
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `theme.css must maintain strictly 19 infinite rules, got ${infMatches.length}`);

  const gcCssStart = css.indexOf('/* Goal Companion Widget (#goal-companion) */');
  assert.ok(gcCssStart > 0);
  const gcCssSection = css.slice(gcCssStart, css.indexOf('/* Card B/C Unified:', gcCssStart));
  const gcCssNoComments = gcCssSection.replace(/\/\*[\s\S]*?\*\//g, '');
  const gcInfSelectors = [];
  const gcBlockRe = /([^{}]+)\{([^{}]*)\}/g;
  let gcBm;
  while ((gcBm = gcBlockRe.exec(gcCssNoComments)) !== null) {
    if (/\binfinite\b/.test(gcBm[2])) gcInfSelectors.push(gcBm[1].trim());
  }
  assert.deepEqual(
    gcInfSelectors,
    ['.gc-orb-ring', '.gc-px-eyes', '.gc-geo-core', '.gc-seg.is-active'],
    'Goal companion CSS section must define exactly the 4 top-level infinite selectors',
  );
  for (const kf of [
    'ptGcOrbOrbit',
    'ptGcPxBlink',
    'ptGcGeoPulse',
    'ptGcSegPulse',
    'ptGcFluidBreathe',
    'ptGcPulseWave',
    'ptGcPokeBurst',
    'ptGcEnterReady',
    'ptGcEnterAlert',
    'ptGcSegGlow',
    'ptGcSkinPopoverIn',
  ]) {
    const kfMatch = css.match(new RegExp(`@keyframes\\s+${kf}\\s*\\{([\\s\\S]*?)\\n\\}`));
    assert.ok(kfMatch, `Missing @keyframes ${kf}`);
    const body = kfMatch[1];
    assert.equal(/\b(?:width|height|top|left|margin|padding|box-shadow|background|filter)\b/.test(body), false, `${kf} must stay pure compositor (transform/opacity only)`);
  }

  for (const marker of [
    '.goal-companion',
    '.goal-companion[data-mood="unbound"]',
    '.goal-companion[data-mood="idle"]',
    '.goal-companion[data-mood="idle"][data-has-progress="1"]',
    '.goal-companion[data-mood="ready"]',
    '.goal-companion[data-mood="working"]',
    '.goal-companion[data-mood="turbo"]',
    '.goal-companion[data-mood="waiting"]',
    '.goal-companion[data-mood="alert"]',
    '@keyframes ptGoalCompanionPoke',
    '.gc-avatar-btn.is-poked .gc-svg',
    '.gc-poke-burst',
    '.goal-companion.gc-enter-ready .gc-avatar-btn',
    '.goal-companion.gc-enter-alert .gc-avatar-btn',
    '.gc-svg-fluid .gc-fluid-blob',
    '.gc-fluid-face',
    '.gc-svg-pulse .gc-pulse-bar',
    '.gc-skin-popover',
    '.gc-skin-pop-grid',
    '.appearance-skin-grid',
    '.appearance-skin-opt',
    '.appearance-motion-seg',
    ':root[data-motion="soft"]',
    ':root[data-motion="off"]',
    '.gc-focus-btn',
    '.gc-prog-btn',
    '.gc-seg-track',
    '.gc-seg.is-filled',
    '.gc-seg.is-active',
    '.gc-seg.is-just-filled',
    '.gc-pills',
    ':root[data-theme="light"] .goal-companion',
    ':root[data-theme="light"] .gc-skin-popover',
    ':root[data-theme="light"] .appearance-skin-opt.is-selected',
    ':root[data-theme="light"] .gc-seg:not(.is-filled):not(.is-active)',
    ':root[data-theme="light"] .gc-seg.is-filled',
    ':root[data-theme="light"] .gc-skin-btn:not(:hover)',
    ':root[data-theme="light"] .gc-skin-btn:hover',
    ':root[data-theme="light"] button.gc-pill:hover',
    ':root[data-theme="light"] .gc-pill.is-decisions:hover',
    ':root[data-theme="light"] .gc-pill.is-running:hover',
    ':root[data-theme="light"] .gc-pill.is-mergeable:hover',
    ':root[data-theme="light"] .gc-skin-btn[aria-expanded="true"],',
    ':root[data-theme="light"] .gc-skin-btn[aria-expanded="true"]:hover',
    '.gc-skin-btn[aria-expanded="true"]:hover',
    '.gc-svg-orb[data-mood="turbo"] .gc-orb-ring',
    '.gc-svg-pixel[data-mood="turbo"] .gc-px-eyes',
    '.gc-svg-geo[data-mood="turbo"] .gc-geo-core',
    ':root[data-motion="soft"] .gc-poke-burst',
    ':root[data-motion="soft"] .goal-companion.gc-enter-alert .gc-avatar-btn',
    ':root[data-motion="soft"] .gc-seg.is-just-filled',
  ]) {
    assert.ok(css.includes(marker), `theme.css missing ${marker}`);
  }

  // Avatar visual proportions (no pixel shrink) & GPT-aligned animation rhythms + soft non-revival
  assert.match(extractCssRuleBlock(css, '.gc-avatar-btn {'), /width:\s*44px;\s*\n\s*height:\s*44px;/);
  assert.match(extractCssRuleBlock(css, '.gc-svg {'), /width:\s*38px;\s*\n\s*height:\s*38px;/);
  assert.equal(/\.gc-svg-pixel\s*\{\s*width:/m.test(cssNoComments), false, 'pixel skin must not shrink below .gc-svg');
  assert.match(extractCssRuleBlock(css, '.gc-skin-opt-preview {'), /width:\s*38px;\s*\n\s*height:\s*38px;/);
  assert.match(extractCssRuleBlock(css, '.gc-skin-opt-preview .gc-svg {'), /width:\s*34px;\s*\n\s*height:\s*34px;/);
  assert.match(extractCssRuleBlock(css, '.appearance-skin-preview {'), /width:\s*40px;\s*\n\s*height:\s*40px;/);
  assert.match(extractCssRuleBlock(css, '.appearance-skin-preview .gc-svg {'), /width:\s*34px;\s*\n\s*height:\s*34px;/);

  assert.match(extractCssRuleBlock(css, '.gc-orb-ring {'), /animation:\s*ptGcOrbOrbit 9s linear infinite;/);
  assert.match(extractCssRuleBlock(css, '.gc-svg-orb[data-mood="turbo"] .gc-orb-ring {'), /animation-duration:\s*1\.8s;/);
  assert.match(extractCssRuleBlock(css, '.gc-svg-orb[data-mood="working"] .gc-orb-ring {'), /animation-duration:\s*3\.5s;/);
  assert.match(extractCssRuleBlock(css, '.gc-geo-core {'), /animation:\s*ptGcGeoPulse 3s ease-in-out infinite;/);
  assert.match(extractCssRuleBlock(css, '.gc-svg-fluid .gc-fluid-blob {'), /fill-opacity:\s*0\.85;\s*\n\s*animation-name:\s*ptGcFluidBreathe;\s*\n\s*animation-duration:\s*4s;/);
  assert.match(extractCssRuleBlock(css, '.gc-svg-fluid[data-mood="turbo"] .gc-fluid-blob {'), /animation-duration:\s*2\.4s;/);
  assert.match(extractCssRuleBlock(css, '.gc-fluid-face {'), /color:\s*var\(--pt-bg,\s*#131416\);/);
  assert.match(extractCssRuleBlock(css, ':root[data-theme="light"] .gc-svg-fluid .gc-fluid-blob {'), /fill-opacity:\s*0\.92;/);
  assert.match(extractCssRuleBlock(css, ':root[data-theme="light"] .gc-fluid-face {'), /color:\s*#ffffff;/);

  // Issue #63 P0-1/P0-2 contracts: compositor layers for orb, 1:1 38x38 sizing, contain isolation, pause instead of animation:none, and zero offsetWidth in companion JS
  const gcAvatarBtnBlock = extractCssRuleBlock(css, '.gc-avatar-btn {');
  assert.match(gcAvatarBtnBlock, /overflow:\s*visible;/);
  assert.match(gcAvatarBtnBlock, /contain:\s*layout style;/);
  assert.equal(/\bcontain:\s*[^;]*paint/.test(gcAvatarBtnBlock), false, '.gc-avatar-btn must not clip overflow-visible ring/burst with paint containment');
  const gcSvgBlock = extractCssRuleBlock(css, '.gc-svg {');
  assert.match(gcSvgBlock, /contain:\s*layout paint;/);
  assert.match(gcSvgBlock, /isolation:\s*isolate;/);
  assert.match(extractCssRuleBlock(css, '.gc-skin-opt-preview .gc-svg.gc-svg-orb {'), /width:\s*38px;\s*\n\s*height:\s*38px;/);
  assert.match(extractCssRuleBlock(css, '.appearance-skin-preview .gc-svg.gc-svg-orb {'), /width:\s*38px;\s*\n\s*height:\s*38px;/);
  assert.match(
    cssNoComments,
    /\.gc-svg-orb\[data-mood="idle"\]\s+\.gc-orb-ring,\s*\n\.gc-svg-orb\[data-mood="ready"\]\s+\.gc-orb-ring,\s*\n\.gc-svg-orb\[data-mood="unbound"\]\s+\.gc-orb-ring\s*\{\s*\n\s*animation-play-state:\s*paused;\s*\n\}/,
  );
  assert.match(
    cssNoComments,
    /\.gc-svg-orb\[data-mood="ready"\]\s+\.gc-geo-core,\s*\n\.gc-svg-orb\[data-mood="unbound"\]\s+\.gc-geo-core,\s*\n\.gc-svg-geo\[data-mood="ready"\]\s+\.gc-geo-core,\s*\n\.gc-svg-geo\[data-mood="unbound"\]\s+\.gc-geo-core\s*\{\s*\n\s*animation:\s*none;\s*\n\}/,
  );
  const oneShotSlice = sliceBetween(app, 'function applyGoalCompanionOneShotFeedback(', '\n  function renderGoalCompanion(');
  const pokeSlice = sliceBetween(app, 'function triggerGoalCompanionPoke(', '\n  function cycleGoalCompanionSkin(');
  assert.equal(/\.offsetWidth/.test(oneShotSlice + pokeSlice), false, 'Companion one-shot/poke triggers must never force synchronous reflow via offsetWidth');

  // Preview hover & mood-tone contrast guardrails (never wash out preview SVG color to --pt-fg on hover)
  const skinOptHoverBlock = extractCssRuleBlock(css, '.gc-skin-opt:hover {');
  assert.equal(/\bcolor\s*:\s*var\(--pt-fg\)/i.test(skinOptHoverBlock), false, '.gc-skin-opt:hover must NOT force color: var(--pt-fg)');
  const appSkinOptHoverBlock = extractCssRuleBlock(css, '.appearance-skin-opt:hover {');
  assert.equal(/\bcolor\s*:\s*var\(--pt-fg\)/i.test(appSkinOptHoverBlock), false, '.appearance-skin-opt:hover must NOT force color: var(--pt-fg)');
  assert.match(extractCssRuleBlock(css, '.gc-skin-opt-preview {'), /color:\s*var\(--gc-tone\);/);
  assert.match(extractCssRuleBlock(css, '.appearance-skin-preview {'), /color:\s*var\(--gc-tone\);/);
  assert.match(css, /\.gc-skin-opt:hover\s+\.gc-skin-opt-preview,\s*\n\.gc-skin-opt\.is-selected\s+\.gc-skin-opt-preview\s*\{\s*\n\s*color:\s*var\(--gc-tone\);/);
  assert.match(css, /\.appearance-skin-opt:hover\s+\.appearance-skin-preview,\s*\n\.appearance-skin-opt\.is-selected\s+\.appearance-skin-preview\s*\{\s*\n\s*color:\s*var\(--gc-tone\);/);
  for (const m of ['unbound', 'idle', 'ready', 'working', 'turbo', 'waiting', 'alert']) {
    assert.ok(css.includes(`.gc-skin-opt-preview[data-mood="${m}"]`), `Missing dark preview tone for ${m}`);
    assert.ok(css.includes(`.appearance-skin-preview[data-mood="${m}"]`), `Missing dark settings preview tone for ${m}`);
    assert.ok(css.includes(`:root[data-theme="light"] .gc-skin-opt-preview[data-mood="${m}"]`), `Missing light preview tone for ${m}`);
    assert.ok(css.includes(`:root[data-theme="light"] .appearance-skin-preview[data-mood="${m}"]`), `Missing light settings preview tone for ${m}`);
  }
  assert.match(app, /<span class="gc-skin-opt-preview" data-mood="\$\{esc\(state\.mood\)\}">/);
  assert.match(app, /<span class="appearance-skin-preview" data-mood="\$\{esc\(mood\)\}">/);
  assert.match(extractCssRuleBlock(css, '.gc-svg-pulse .gc-pulse-bar {'), /animation-name:\s*ptGcPulseWave;\s*\n\s*animation-duration:\s*1\.6s;/);
  assert.match(extractCssRuleBlock(css, '.gc-svg-pulse[data-mood="turbo"] .gc-pulse-bar {'), /animation-duration:\s*0\.55s;/);
  assert.match(extractCssRuleBlock(css, '.gc-svg-pulse[data-mood="working"] .gc-pulse-bar {'), /animation-duration:\s*0\.85s;/);
  assert.match(extractCssRuleBlock(css, '.gc-px-eyes {'), /animation:\s*ptGcPxBlink 5s ease-in-out infinite;/);

  // Soft tier slows rotating/pulsing rhythms without reviving idle/ready/unbound/booting static states
  assert.match(
    cssNoComments,
    /:root\[data-motion="soft"\]\s+\.gc-svg-orb:not\(\[data-mood="idle"\]\):not\(\[data-mood="ready"\]\):not\(\[data-mood="unbound"\]\):not\(\[data-mood="booting"\]\)\s+\.gc-orb-ring\s*\{\s*animation-duration:\s*16s;/,
  );
  assert.match(
    cssNoComments,
    /:root\[data-motion="soft"\]\s+\.gc-svg-orb:not\(\[data-mood="ready"\]\):not\(\[data-mood="unbound"\]\):not\(\[data-mood="booting"\]\)\s+\.gc-geo-core,\s*\n:root\[data-motion="soft"\]\s+\.gc-svg-geo:not\(\[data-mood="ready"\]\):not\(\[data-mood="unbound"\]\):not\(\[data-mood="booting"\]\)\s+\.gc-geo-core\s*\{\s*animation-duration:\s*6s;/,
  );
  assert.match(
    cssNoComments,
    /:root\[data-motion="soft"\]\s+\.gc-svg-fluid:not\(\[data-mood="ready"\]\):not\(\[data-mood="unbound"\]\):not\(\[data-mood="booting"\]\)\s+\.gc-fluid-blob\s*\{\s*animation-duration:\s*6s;/,
  );
  assert.match(
    cssNoComments,
    /:root\[data-motion="soft"\]\s+\.gc-svg-pulse:not\(\[data-mood="idle"\]\):not\(\[data-mood="ready"\]\):not\(\[data-mood="unbound"\]\):not\(\[data-mood="booting"\]\)\s+\.gc-pulse-bar\s*\{\s*animation-duration:\s*6s;/,
  );
  assert.match(
    cssNoComments,
    /:root\[data-motion="soft"\]\s+\.gc-svg:not\(\[data-mood="idle"\]\):not\(\[data-mood="unbound"\]\):not\(\[data-mood="booting"\]\)\s+\.gc-px-eyes\s*\{\s*animation-duration:\s*9s;/,
  );
  assert.equal(
    /:root\[data-motion="soft"\][^\{]*(?<!:not\()\[data-mood="(?:idle|ready|unbound|booting)"\]/.test(cssNoComments),
    false,
    ':root[data-motion="soft"] must never positively target idle/ready/unbound/booting static states',
  );
  // Settings appearance card placed inside #settings-screen .settings-body with zero layout-mode switcher
  const settingsBodyHtml = sliceBetween(html, '<div class="settings-body">', '<!-- ==================== VIEW D:');
  assert.ok(settingsBodyHtml.includes('id="settings-appearance-card"'));
  assert.ok(settingsBodyHtml.includes('id="set-appearance-skin-grid"'));
  assert.ok(settingsBodyHtml.includes('id="set-appearance-motion-seg"'));
  assert.ok(settingsBodyHtml.includes('id="btn-appearance-reset"'));
  for (const mBtnId of ['btn-motion-normal', 'btn-motion-soft', 'btn-motion-off']) {
    const mLine = settingsBodyHtml.split('\n').find((l) => l.includes(`id="${mBtnId}"`)) || '';
    assert.ok(mLine.includes('role="radio"'), `${mBtnId} must have role="radio"`);
    assert.equal(mLine.includes('aria-pressed'), false, `${mBtnId} must NOT include redundant aria-pressed on role="radio"`);
  }
  assert.equal(/data-layout-mode|apt\.layoutMode/i.test(html + app), false, 'Must NOT add any 4-layout switcher');

  // Guarded invocations inside sliced functions
  const renderSettingsSlice = sliceBetween(app, 'function renderSettingsScreen(', '\n  async function loadSettingsData(');
  assert.match(renderSettingsSlice, /typeof renderAppearanceSettingsCard === ['"]function['"]/);
  const applyLocaleSlice = sliceBetween(app, 'function applyLocale(', '\n  function renderBoardToast(');
  assert.match(applyLocaleSlice, /typeof renderGoalCompanionSkinPopover === ['"]function['"]/);
  const resetModalsSlice = sliceBetween(app, 'function resetExtraModalBoxes(', '\n  function closePtModal(');
  assert.match(resetModalsSlice, /typeof closeGoalCompanionSkinPopover === ['"]function['"]/);
  const openExtCodexSlice = sliceBetween(app, 'async function openExternalCodexSessionDrawer(', '\n  async function refreshOpenExternalCodexSession(');
  assert.match(openExtCodexSlice, /typeof closeGoalCompanionSkinPopover === ['"]function['"]/);
  const setMotionSlice = sliceBetween(app, 'function setMotionPreference(', '\n  function resetGoalCompanionAppearanceDefaults(');
  assert.match(setMotionSlice, /typeof clearGoalCompanionTransientAnimations === ['"]function['"]/);
  for (const pausedSel of ['.gc-orb-ring', '.gc-px-eyes', '.gc-geo-core', '.gc-seg.is-active']) {
    assert.ok(css.includes(`:root.pt-anim-paused ${pausedSel}`), `Missing :root.pt-anim-paused ${pausedSel}`);
  }
  assert.match(css, /:root\.pt-all-idle\s+\.live-dot::after\s*\{\s*animation:\s*none;\s*opacity:\s*0;\s*\}/);
  assert.match(
    css,
    /:root\.pt-all-idle\s+\.gc-seg\.is-active\s*\{\s*animation:\s*none;\s*\}/,
  );
  for (const avatarSel of ['.gc-orb-ring', '.gc-px-eyes', '.gc-geo-core']) {
    const escaped = avatarSel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.equal(
      new RegExp(`:root\\.pt-all-idle[^\\{]*${escaped}`).test(cssNoComments),
      false,
      `:root.pt-all-idle must NOT freeze ${avatarSel} so ready/waiting/idle breathing stays alive while focused`,
    );
  }
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.goal-companion\s+\.gc-orb-ring[\s\S]*?\.goal-companion\s+\.gc-px-eyes[\s\S]*?\.goal-companion\s+\.gc-geo-core[\s\S]*?\.goal-companion\s+\.gc-seg\.is-active/);
  assert.match(css, /@media \(max-width:\s*380px\)[\s\S]*?\.gc-skin-popover/);
  assert.match(css, /@media \(max-width:\s*360px\)[\s\S]*?\.goal-companion/);
  assert.match(css, /@media \(max-width:\s*320px\)[\s\S]*?\.gc-seg-track/);

  // 5. 3-locale I18N completeness, zero U+00B7, zero ' | ', zero native dialogs
  const sandbox = { Map, Set, Array, Object, String, Number, Boolean, Date };
  vm.createContext(sandbox);
  const i18nSlice = sliceBetween(app, 'const I18N = {', '\n  let curLocale =');
  vm.runInContext(`${i18nSlice}\nglobalThis.__I18N = I18N;`, sandbox);
  const requiredKeys = [
    'gcSkinNames',
    'gcSkinSwitchTip',
    'gcPokeTip',
    'gcPokeAria',
    'gcMoodLabels',
    'gcUnboundTitle',
    'gcUnboundSub',
    'gcAlertStallTitle',
    'gcAlertDegradedTitle',
    'gcAlertBothTitle',
    'gcAlertSubStall',
    'gcAlertSubDegraded',
    'gcWaitingDecTitle',
    'gcWaitingThreadTitle',
    'gcWaitingSubDefault',
    'gcTurboTitle',
    'gcTurboSubDefault',
    'gcWorkingTitle',
    'gcWorkingSubDefault',
    'gcCoordWorkingTitle',
    'gcCoordWorkingSub',
    'gcReadyMergeTitle',
    'gcReadyThreadsTitle',
    'gcReadySubMerge',
    'gcReadySubDefault',
    'gcIdleTitle',
    'gcIdleSubBranchDone',
    'gcIdleSubBranchArch',
    'gcIdleSubBranchOnly',
    'gcIdleSubStats',
    'gcIdleSubArchOnly',
    'gcIdleSubEmpty',
    'gcProgressTodo',
    'gcProgressSteps',
    'gcProgressCoordSteps',
    'gcProgressReady',
    'gcProgressIdle',
    'gcProgressTracking',
    'gcProgressAria',
    'gcFocusCoordTip',
    'gcFocusThreadTip',
    'gcFocusDecisionsTip',
    'gcProgressCoordTip',
    'gcProgressTaskTip',
    'gcProgressThreadTip',
    'gcPillBranchTip',
    'gcPillDecisions',
    'gcPillDecisionsTip',
    'gcPillRunning',
    'gcPillRunningTip',
    'gcPillMergeable',
    'gcPillMergeableTip',
    'gcPillAlertDegraded',
    'gcPillAlertStalled',
    'gcPillAlertBoth',
    'gcPillAlertTip',
    'gcTracksRegionAria',
    'gcTracksMoreBtn',
    'gcTracksCollapseBtn',
    'gcTracksMoreTip',
    'gcTracksCollapseTip',
    'gcTrackSelectTip',
    'gcTrackNextTodo',
    'gcFocusTaskTip',
    'gcFocusThreadViewBTip',
    'gcTrackReadyCountLabel',
    'gcPokeLines',
    'gcPokeComboLines',
    'gcSkinPopoverTitle',
    'gcSkinPopoverHint',
    'appearanceHdr',
    'appearanceResetBtn',
    'appearanceSkinLabel',
    'appearanceSkinDesc',
    'appearanceMotionLabel',
    'appearanceMotionOptions',
    'appearanceMotionHints',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = sandbox.__I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    assert.equal('gcSkinPopoverCloseTip' in dict, false, `${loc} must not contain unused gcSkinPopoverCloseTip`);
    for (const k of requiredKeys) {
      assert.ok(k in dict, `${loc} missing ${k}`);
    }
    for (const skinId of ['orb', 'pixel', 'geo', 'fluid', 'pulse', 'bot']) {
      assert.ok(String(dict.gcSkinNames?.[skinId] || '').trim().length > 0, `${loc}.gcSkinNames.${skinId} missing`);
    }
    for (const motionId of ['normal', 'soft', 'off']) {
      assert.ok(String(dict.appearanceMotionOptions?.[motionId] || '').trim().length > 0, `${loc}.appearanceMotionOptions.${motionId} missing`);
      assert.ok(String(dict.appearanceMotionHints?.[motionId] || '').trim().length > 0, `${loc}.appearanceMotionHints.${motionId} missing`);
    }
    assert.equal(dict.gcPokeComboLines.length, 3, `${loc}.gcPokeComboLines must have 3 lines`);
    for (const cLine of dict.gcPokeComboLines) {
      assert.ok(String(cLine).trim().length > 0);
      assert.equal(String(cLine).includes('\u00B7'), false);
      assert.equal(String(cLine).includes(' | '), false);
    }
    for (const mood of ['unbound', 'alert', 'waiting', 'turbo', 'working', 'ready', 'idle']) {
      assert.equal(dict.gcPokeLines[mood].length, 3, `${loc}.gcPokeLines.${mood} must have 3 lines`);
      for (const line of dict.gcPokeLines[mood]) {
        assert.ok(String(line).trim().length > 0);
        assert.equal(String(line).includes('\u00B7'), false);
        assert.equal(String(line).includes(' | '), false);
      }
    }
  }

  for (const [name, content] of [
    ['sidecars/threads/index.html', html],
    ['sidecars/threads/app.js', app],
    ['sidecars/threads/theme.css', css],
    ['tests/goal-companion-ui.test.mjs', selfSrc.toString('utf8')],
  ]) {
    assert.equal(content.includes('\u00B7'), false, `${name} must contain zero U+00B7`);
  }
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(app), false);
  assert.equal(selfSrc.includes(Buffer.from('\r')), false, 'tests/goal-companion-ui.test.mjs must use strict LF');
});

test('Mood state machine priority (7 states) & 3-tier progress fallback', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-gc',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: null,
    threads: [
      { threadId: 't-1', bucket: 'working', archived: false, watchdog: { stalled: true } },
    ],
    decisions: [{ id: 'dec-1', title: 'Approve?' }],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. unbound overrides everything when coordinator is missing
    assert.equal(gcEl.getAttribute('data-mood'), 'unbound');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '0%');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 0);

    // 2. alert (stalled thread + degraded) overrides waiting/turbo/working/ready
    curSnap = {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      currentBranch: 'dev',
      degraded: true,
      coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
      threads: [
        {
          threadId: 't-stall',
          localId: 'thr-101',
          title: 'Stalled worker',
          bucket: 'working',
          archived: false,
          watchdog: { stalled: true },
        },
        {
          threadId: 't-run-2',
          localId: 'thr-102',
          title: 'Other runner',
          bucket: 'working',
          archived: false,
        },
      ],
      decisions: [{ id: 'dec-1', title: 'Pending decision' }],
      tasks: [],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'alert');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /degraded/i);
    assert.match(gcEl.querySelector('.gc-headline').textContent, /1/);

    // 2b. degraded alone also triggers alert
    curSnap = {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      currentBranch: 'dev',
      degraded: true,
      coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
      threads: [],
      decisions: [],
      tasks: [],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'alert');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /degraded/i);

    // 3. waiting (decisions or waiting thread) overrides turbo/working
    curSnap = {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      currentBranch: 'dev',
      degraded: false,
      coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
      threads: [
        { threadId: 't-1', bucket: 'working', archived: false },
        { threadId: 't-2', bucket: 'working', archived: false },
      ],
      decisions: [{ id: 'dec-1', title: 'Pick branch strategy' }],
      tasks: [],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'waiting');
    assert.match(gcEl.querySelector('.gc-sub').textContent, /Pick branch strategy/);

    // 3b. waiting thread without explicit decisions
    curSnap = {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      currentBranch: 'dev',
      coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
      threads: [{ threadId: 't-w', localId: 'thr-201', title: 'Review me', bucket: 'waiting', archived: false }],
      decisions: [],
      tasks: [],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'waiting');

    // 4. turbo (>= 2 working) + Priority 1 task roadmapSummary aggregation (excluding archived tasks)
    curSnap = {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      currentBranch: 'dev',
      coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
      threads: [
        { threadId: 't-1', localId: 'thr-101', title: 'Alpha', bucket: 'working', archived: false, stepsProgress: { done: 1, total: 10 } },
        { threadId: 't-2', localId: 'thr-102', title: 'Beta', bucket: 'working', archived: false },
      ],
      decisions: [],
      tasks: [
        { taskKey: 'tsk-1', status: 'active', roadmapSummary: { done: 5, total: 6 } },
        { taskKey: 'tsk-2', status: 'active', roadmapSummary: { done: 3, total: 3 } },
        { taskKey: 'tsk-arch', status: 'archived', roadmapSummary: { done: 0, total: 10 } },
      ],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'turbo');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '89%');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Todos 8/9');
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'tasks');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 9);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 8);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);
    assert.ok(gcEl.querySelector('.gc-prog-label > .sdot.run'), 'Working/turbo reuses existing .sdot.run indicator');

    // 5. working (=== 1 working) highlights activeToolObj / live activity & Priority 2 thread stepsProgress fallback
    curSnap = {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      currentBranch: 'dev',
      coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
      threads: [
        {
          threadId: 't-focus',
          localId: 'thr-417',
          title: 'Build Companion',
          bucket: 'working',
          archived: false,
          activeToolObj: { category: 'edit', target: 'sidecars/threads/app.js' },
          stepsProgress: { done: 3, total: 5 },
        },
        { threadId: 't-arch', bucket: 'working', archived: true, stepsProgress: { done: 10, total: 10 } },
      ],
      decisions: [],
      tasks: [{ taskKey: 'tsk-1', status: 'active' }],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /app\.js/);
    assert.match(gcEl.querySelector('.gc-sub').textContent, /thr-417 Build Companion/);
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '60%');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Steps 3/5');
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'steps');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 3);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);

    // 6. ready (mergeable worktree or idle active thread, no steps stats -> 100% green complete lattice)
    curSnap = {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      currentBranch: 'dev',
      coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
      threads: [
        {
          threadId: 't-ready',
          localId: 'thr-418',
          title: 'Ready feature',
          bucket: 'idle',
          runState: 'RUN_STATE_IDLE',
          archived: false,
          worktreePath: '/wt/418',
          git: { exists: true, aheadCount: 2, dirtyCount: 0, merged: false },
        },
      ],
      decisions: [],
      tasks: [],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '100%');
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 0);
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'ready');

    // 7. idle (0 active threads -> 0% resting lattice + branch/archived stats)
    curSnap = {
      ok: true,
      scopeKey: '/repo-gc',
      projectName: 'Demo',
      currentBranch: 'dev',
      coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
      threads: [],
      archivedCount: 12,
      decisions: [],
      tasks: [{ taskKey: 'tsk-done', status: 'completed' }],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'idle');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '0%');
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 0);
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'idle');
    assert.match(gcEl.querySelector('.gc-sub').textContent, /dev/);
    assert.match(gcEl.querySelector('.gc-sub').textContent, /12/);
  } finally {
    env.cleanup();
  }
});

test('6 SVG skins, localStorage persistence & error fallback, poke rotation + 3-combo Easter egg, and mood change reset', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-gc',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
    threads: [{ threadId: 't-1', localId: 'thr-1', title: 'Working task', bucket: 'working', archived: false }],
    decisions: [],
    tasks: [],
  };

  // Invalid stored skin safely falls back to 'orb'
  const env1 = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    initialStorage: { 'apt.companionSkin': 'corrupted_skin' },
  });
  try {
    const { doc, hooks, storageStore, intervals, advanceTimers } = env1;
    const gcEl = doc.getElementById('goal-companion');

    assert.deepEqual([...hooks.GOAL_COMPANION_SKINS], ['orb', 'pixel', 'geo', 'fluid', 'pulse', 'bot']);
    assert.equal(hooks.getState().goalCompanionSkin, 'orb');
    assert.equal(gcEl.getAttribute('data-skin'), 'orb');
    const orbSvgEl = gcEl.querySelector('.gc-svg-orb[data-skin="orb"]');
    assert.ok(orbSvgEl);
    assert.ok(orbSvgEl.querySelector('.gc-orb-layer-svg'));

    // Shift+Click cycles all 6 skins: orb -> pixel -> geo -> fluid -> pulse -> bot -> orb
    const intervalsBefore = intervals.size;
    const skinBtn = () => gcEl.querySelector('.gc-skin-btn');
    skinBtn().dispatchEvent({ type: 'click', bubbles: true, shiftKey: true });
    assert.equal(hooks.getState().goalCompanionSkin, 'pixel');
    assert.equal(storageStore.get('apt.companionSkin'), 'pixel');
    assert.ok(gcEl.querySelector('svg.gc-svg-pixel[data-skin="pixel"]'));

    skinBtn().dispatchEvent({ type: 'click', bubbles: true, shiftKey: true });
    assert.equal(hooks.getState().goalCompanionSkin, 'geo');
    assert.ok(gcEl.querySelector('svg.gc-svg-geo[data-skin="geo"]'));

    skinBtn().dispatchEvent({ type: 'click', bubbles: true, shiftKey: true });
    assert.equal(hooks.getState().goalCompanionSkin, 'fluid');
    assert.equal(storageStore.get('apt.companionSkin'), 'fluid');
    assert.ok(gcEl.querySelector('svg.gc-svg-fluid[data-skin="fluid"]'));

    skinBtn().dispatchEvent({ type: 'click', bubbles: true, shiftKey: true });
    assert.equal(hooks.getState().goalCompanionSkin, 'pulse');
    assert.ok(gcEl.querySelector('svg.gc-svg-pulse[data-skin="pulse"]'));

    skinBtn().dispatchEvent({ type: 'click', bubbles: true, shiftKey: true });
    assert.equal(hooks.getState().goalCompanionSkin, 'bot');
    assert.ok(gcEl.querySelector('svg.gc-svg-bot[data-skin="bot"]'));

    // Explicit cycle-skin action backward compatibility wraps back to 'orb'
    hooks.handleGoalCompanionAction('cycle-skin');
    assert.equal(hooks.getState().goalCompanionSkin, 'orb');

    // Verify all 6 skins align with GPT design geometry across 7 moods, stay SMIL-free, and emit proper wrapper classes/viewBox
    const expectedPixelPatterns = {
      waiting: [20, 24, 29, 33, 49, 57, 59],
      alert: [19, 25, 29, 33, 49, 57, 58, 59, 67],
      working: [20, 24, 29, 33, 56, 57, 58, 59, 60],
      turbo: [11, 15, 20, 24, 29, 33, 47, 51, 57, 58, 59],
      ready: [20, 24, 28, 30, 32, 34, 47, 51, 57, 58, 59],
      idle: [28, 29, 33, 34, 57, 58, 59],
      unbound: [20, 24, 49],
    };
    const allMoods = ['unbound', 'alert', 'waiting', 'turbo', 'working', 'ready', 'idle'];
    for (const skin of ['orb', 'pixel', 'geo', 'fluid', 'pulse', 'bot']) {
      const svgs = allMoods.map((m) => hooks.renderGoalCompanionSvg(skin, m));
      assert.equal(new Set(svgs).size, 7, `${skin} skin must render distinct SVG across all 7 moods`);
      svgs.forEach((svg, idx) => {
        const mood = allMoods[idx];
        assert.equal(/<animate|repeatCount/i.test(svg), false);
        assert.ok(svg.includes('currentColor'));
        if (skin === 'orb') {
          assert.ok(svg.startsWith('<span class="gc-svg gc-svg-orb"'), 'orb must render HTML compositor wrapper');
          assert.ok(svg.includes('viewBox="0 0 38 38" width="38" height="38"'), 'orb must lock 1:1 38x38 viewBox');
          assert.ok(svg.includes('<circle cx="19" cy="19" r="13.5" fill="none" stroke="currentColor" opacity=".16"/>'));
          const ringBlock = svg.match(/<span class="gc-orb-layer gc-orb-ring" aria-hidden="true">([\s\S]*?)<\/span>/)?.[1] || '';
          const bigDots = ringBlock.match(/r="1\.35" fill="currentColor" opacity="\.9"/g) || [];
          const smallDots = ringBlock.match(/r="\.9" fill="currentColor" opacity="\.26"/g) || [];
          assert.equal(bigDots.length, 5, 'orb comet head must have 5 larger bright dots');
          assert.equal(smallDots.length, 11, 'orb comet tail must have 11 smaller dim dots');
          assert.ok(svg.includes('<span class="gc-orb-layer gc-geo-core" aria-hidden="true"><span class="gc-orb-core-disc"></span></span>'));
          const symBlock = svg.match(/<svg class="gc-orb-layer gc-orb-symbol"[^>]*>([\s\S]*?)<\/svg>/)?.[1] || '';
          if (mood === 'waiting') {
            assert.ok(symBlock.includes('M16 15q0-3 3-3t3 3q0 1.8-3 4v1.5'));
            assert.ok(symBlock.includes('<circle cx="19" cy="24" r="1" fill="currentColor"/>'));
          } else if (mood === 'alert') {
            assert.ok(symBlock.includes('M19 12.5v8'));
            assert.ok(symBlock.includes('<circle cx="19" cy="24.5" r="1.3" fill="currentColor"/>'));
          } else if (mood === 'ready') {
            assert.ok(symBlock.includes('M13.5 19l4 4 7-8'));
          } else {
            assert.ok(symBlock.includes('<circle cx="19" cy="19" r="3.2" fill="currentColor"/>'));
          }
        } else {
          assert.ok(svg.includes('viewBox="0 0 48 48"'), `${skin} must use 48x48 viewBox`);
        }

        if (skin === 'geo') {
          assert.ok(svg.includes('<polygon points="24,5 40,14 40,34 24,43 8,34 8,14"'));
          assert.ok(svg.includes('<g class="gc-geo-core"><path d="M24 13l11 11-11 11-11-11Z"'));
          assert.ok(svg.includes('<circle cx="24" cy="24" r="3" fill="currentColor"/>'));
        }

        if (skin === 'fluid') {
          assert.ok(svg.includes('class="gc-orb-ring gc-fluid-blob"'));
          assert.ok(svg.includes('d="M24 5C37 3 43 15 41 27S31 44 19 41 5 30 7 18 15 6 24 5Z"'));
          assert.ok(svg.includes('<ellipse cx="18" cy="11" rx="7" ry="3" fill="#fff" opacity=".5" transform="rotate(-20 18 11)"/>'));
          assert.ok(svg.includes('<g class="gc-fluid-face"><g class="gc-px-eyes">'));
        }

        if (skin === 'bot') {
          assert.ok(svg.includes('<rect x="8" y="8" width="32" height="32" rx="12" fill="currentColor" fill-opacity=".12" stroke="currentColor" stroke-opacity=".6"/>'));
          assert.ok(svg.includes('<circle cx="24" cy="5" r="2" fill="currentColor"/>'));
          assert.ok(svg.includes('<g class="gc-px-eyes">'));
        }

        if (skin === 'fluid' || skin === 'bot') {
          if (mood === 'idle' || mood === 'unbound') {
            assert.ok(svg.includes('M16 22h5m6 0h5'));
            assert.ok(svg.includes('M21 30q3 2 6 0'));
          } else if (mood === 'ready') {
            assert.ok(svg.includes('M15 23q3-5 6 0m6 0q3-5 6 0'));
            assert.ok(svg.includes('M19 29q5 7 10 0'));
          } else {
            const capsules = svg.match(/width="3\.6" height="7" rx="1\.8"/g) || [];
            assert.equal(capsules.length, 2);
            if (mood === 'alert') {
              assert.ok(svg.includes('M21 31q3-4 6 0'));
            } else {
              assert.ok(svg.includes('M21 30q3 2 6 0'));
            }
          }
        }

        if (skin === 'pulse') {
          const bars = svg.match(/class="gc-orb-ring gc-pulse-bar"/g) || [];
          assert.equal(bars.length, 7, 'pulse skin must render 7 staggered waveform bars');
          assert.ok(svg.includes('--gc-wave-delay:'));
          if (mood === 'idle' || mood === 'unbound') {
            const flatBars = svg.match(/y="22" width="3\.3" height="4" rx="1\.6"/g) || [];
            assert.equal(flatBars.length, 7, 'pulse idle/unbound must flatten all 7 bars to height 4 at y=22');
          } else {
            for (const h of [8, 15, 26, 32, 23, 13, 7]) {
              assert.ok(svg.includes(`height="${h}"`), `pulse active mood ${mood} missing bar height ${h}`);
            }
          }
        }

        if (skin === 'pixel') {
          assert.ok(svg.includes('<rect x="3" y="3" width="42" height="42" rx="8" fill="currentColor" opacity=".09"/>'));
          const cells = svg.match(/width="3\.1" height="3\.1" rx="\.35"/g) || [];
          assert.equal(cells.length, 81, 'pixel 9x9 matrix must render 81 cells');
          const eyeGroup = svg.match(/<g class="gc-px-eyes">([\s\S]*?)<\/g>/)?.[1] || '';
          const expectedIndices = expectedPixelPatterns[mood];
          const litCells = svg.match(/opacity="1"/g) || [];
          assert.equal(litCells.length, expectedIndices.length, `pixel ${mood} lit count mismatch`);
          for (const idxOn of expectedIndices) {
            const row = Math.floor(idxOn / 9);
            const col = idxOn % 9;
            const ex = +(6 + col * 4.1).toFixed(2);
            const ey = +(6 + row * 4.1).toFixed(2);
            const expectedCell = `<rect x="${ex}" y="${ey}" width="3.1" height="3.1" rx=".35" fill="currentColor" opacity="1"/>`;
            if (row === 2 || row === 3) {
              assert.ok(eyeGroup.includes(expectedCell), `pixel ${mood} eye pixel ${idxOn} must be inside .gc-px-eyes`);
            } else {
              assert.ok(svg.includes(expectedCell) && !eyeGroup.includes(expectedCell), `pixel ${mood} non-eye pixel ${idxOn} must sit outside .gc-px-eyes`);
            }
          }
        }
      });
    }

    // Metadata-stripped geometry differentiation: verify inner SVG paths/cells genuinely change across states (not only data-mood)
    const stripSvgMeta = (svg) =>
      svg.replace(/<svg\b[^>]*>/, '<svg>').replace(/\sdata-(?:skin|mood)="[^"]*"/g, '');
    assert.equal(
      new Set(allMoods.map((m) => stripSvgMeta(hooks.renderGoalCompanionSvg('pixel', m)))).size,
      7,
      'pixel inner matrix geometry must be distinct across all 7 moods without metadata',
    );
    assert.equal(
      new Set(['waiting', 'alert', 'ready', 'working'].map((m) => stripSvgMeta(hooks.renderGoalCompanionSvg('orb', m)))).size,
      4,
      'orb center symbol geometry must differentiate waiting/alert/ready/working without metadata',
    );
    assert.equal(
      new Set(['idle', 'ready', 'alert', 'working'].map((m) => stripSvgMeta(hooks.renderGoalCompanionSvg('fluid', m)))).size,
      4,
      'fluid cute face geometry must differentiate idle/ready/alert/working without metadata',
    );
    assert.equal(
      new Set(['idle', 'ready', 'alert', 'working'].map((m) => stripSvgMeta(hooks.renderGoalCompanionSvg('bot', m)))).size,
      4,
      'bot cute face geometry must differentiate idle/ready/alert/working without metadata',
    );
    assert.equal(
      new Set(['idle', 'working'].map((m) => stripSvgMeta(hooks.renderGoalCompanionSvg('pulse', m)))).size,
      2,
      'pulse waveform geometry must differentiate idle/unbound flat bars from active bars without metadata',
    );
    assert.equal(
      stripSvgMeta(hooks.renderGoalCompanionSvg('pulse', 'unbound')),
      stripSvgMeta(hooks.renderGoalCompanionSvg('pulse', 'idle')),
    );

    // Poke interaction: rotates 3 lines, triggers 3-combo Easter egg + .gc-poke-burst within 4s window
    const normalSub = gcEl.querySelector('.gc-sub').textContent;
    const expectedLines = hooks.I18N.en.gcPokeLines.working;
    const comboLines = hooks.I18N.en.gcPokeComboLines;
    const avatarBtn = gcEl.querySelector('[data-companion-action="poke"]');

    // Poke 1 -> line 0
    avatarBtn.click();
    assert.equal(avatarBtn.classList.contains('is-poked'), true);
    assert.equal(gcEl.querySelector('.gc-sub').textContent, expectedLines[0]);
    assert.equal(avatarBtn.querySelector('.gc-poke-burst'), null);
    assert.equal(intervals.size, intervalsBefore, 'Poke must NEVER allocate any setInterval');

    // Unrelated animationName must NOT prematurely strip .is-poked; matching ptGoalCompanionPoke cleans immediately
    avatarBtn.dispatchEvent({ type: 'animationend', animationName: 'unrelatedAnim', bubbles: false });
    assert.equal(avatarBtn.classList.contains('is-poked'), true);
    avatarBtn.dispatchEvent({ type: 'animationend', animationName: 'ptGoalCompanionPoke', bubbles: false });
    assert.equal(avatarBtn.classList.contains('is-poked'), false);

    // Poke 2 (within 4s) -> line 1
    avatarBtn.click();
    assert.equal(avatarBtn.classList.contains('is-poked'), true);
    assert.equal(gcEl.querySelector('.gc-sub').textContent, expectedLines[1]);

    // Timer fallback cleans .is-poked after 540ms
    advanceTimers(560);
    assert.equal(avatarBtn.classList.contains('is-poked'), false);
    assert.equal(gcEl.querySelector('.gc-sub').textContent, expectedLines[1]);

    // Poke 3 (within 4s window) -> triggers 3-combo Easter egg + .gc-poke-burst sparkle SVG!
    avatarBtn.click();
    assert.equal(hooks.getState().goalCompanionPokeComboCount, 3);
    assert.equal(hooks.getState().goalCompanionPokeIsCombo, true);
    assert.equal(gcEl.querySelector('.gc-sub').textContent, comboLines[0]);
    const burstEl = avatarBtn.querySelector('.gc-poke-burst');
    assert.ok(burstEl, '3rd rapid poke must mount .gc-poke-burst');
    assert.ok(burstEl.querySelector('svg'));

    // Burst ignores unrelated animationName and cleans up via ptGcPokeBurst (and timer fallback also verified on 6th poke)
    burstEl.dispatchEvent({ type: 'animationend', animationName: 'otherAnim', bubbles: false });
    assert.ok(avatarBtn.querySelector('.gc-poke-burst'));
    burstEl.dispatchEvent({ type: 'animationend', animationName: 'ptGcPokeBurst', bubbles: false });
    assert.equal(avatarBtn.querySelector('.gc-poke-burst'), null);

    // Poke 4 (within 4s) -> line 2
    avatarBtn.click();
    assert.equal(gcEl.querySelector('.gc-sub').textContent, expectedLines[2]);

    // Poke 5, Poke 6 -> second 3-combo Easter egg rotates comboLines[1] & cleans burst via 650ms timer
    avatarBtn.click();
    avatarBtn.click();
    assert.equal(gcEl.querySelector('.gc-sub').textContent, comboLines[1]);
    assert.ok(avatarBtn.querySelector('.gc-poke-burst'));
    advanceTimers(680);
    assert.equal(avatarBtn.querySelector('.gc-poke-burst'), null);

    // After 4s, subtext & combo count naturally revert to normal state subtext
    advanceTimers(4100);
    assert.equal(hooks.getState().goalCompanionPokeActive, false);
    assert.equal(hooks.getState().goalCompanionPokeComboCount, 0);
    assert.equal(gcEl.querySelector('.gc-sub').textContent, normalSub);

    // Poke again, then change mood -> poke immediately resets to new mood's normal subtext
    gcEl.querySelector('[data-companion-action="poke"]').click();
    assert.equal(hooks.getState().goalCompanionPokeActive, true);
    curSnap = { ...curSnap, threads: [] };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'idle');
    assert.equal(hooks.getState().goalCompanionPokeActive, false);
    assert.match(gcEl.querySelector('.gc-sub').textContent, /dev/);
  } finally {
    env1.cleanup();
  }

  // Fresh instance restores persisted 'fluid' skin from localStorage
  const env2 = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    initialStorage: { 'apt.companionSkin': 'fluid' },
  });
  try {
    assert.equal(env2.hooks.getState().goalCompanionSkin, 'fluid');
    assert.equal(env2.doc.getElementById('goal-companion').getAttribute('data-skin'), 'fluid');
    assert.ok(env2.doc.getElementById('goal-companion').querySelector('svg.gc-svg-fluid[data-skin="fluid"]'));
  } finally {
    env2.cleanup();
  }

  // Throwing localStorage falls back cleanly to 'orb' and cycles in-memory
  const envThrow = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    storageMode: 'throwing',
  });
  try {
    const gcEl = envThrow.doc.getElementById('goal-companion');
    assert.equal(envThrow.hooks.getState().goalCompanionSkin, 'orb');
    gcEl.querySelector('.gc-skin-btn').dispatchEvent({ type: 'click', bubbles: true, shiftKey: true });
    assert.equal(envThrow.hooks.getState().goalCompanionSkin, 'pixel');
  } finally {
    envThrow.cleanup();
  }

  // prefers-reduced-motion: combo shows warm text without mounting .gc-poke-burst or .is-poked
  const envReduced = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    reducedMotion: true,
  });
  try {
    const gcEl = envReduced.doc.getElementById('goal-companion');
    const avatarBtn = gcEl.querySelector('[data-companion-action="poke"]');
    avatarBtn.click();
    avatarBtn.click();
    avatarBtn.click();
    assert.equal(avatarBtn.classList.contains('is-poked'), false);
    assert.equal(avatarBtn.querySelector('.gc-poke-burst'), null);
    assert.equal(gcEl.querySelector('.gc-sub').textContent, envReduced.hooks.I18N.en.gcPokeComboLines[0]);
  } finally {
    envReduced.cleanup();
  }
});

test('Anti-misclick isolation, max 3 pills, pill jumps, locale sync, and cache hit zero-mutation', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-gc',
    projectName: 'Demo',
    currentBranch: 'feature/gc-v1',
    coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
    threads: [
      {
        threadId: 't-run',
        localId: 'thr-101',
        title: 'Runner',
        bucket: 'working',
        archived: false,
      },
      {
        threadId: 't-merge',
        localId: 'thr-102',
        title: 'Mergeable',
        bucket: 'idle',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        taskId: 'tsk-1',
        worktreePath: '/wt/102',
        git: { exists: true, aheadCount: 3, dirtyCount: 0, merged: false },
      },
    ],
    decisions: [{ id: 'dec-1', title: 'Merge confirmation' }],
    tasks: [{ taskKey: 'tsk-1', localId: 'tsk-001', title: 'Task 1', status: 'active' }],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks, toggleCalls, storageStore, resetDomMutatedCount, getDomMutatedCount } = env;
    const gcEl = doc.getElementById('goal-companion');
    const goalCard = doc.getElementById('goal-card');
    const goalTitle = doc.getElementById('goal-title');

    // Max 3 pills when 4 candidates exist (decisions, running, mergeable take priority over branch)
    const pills = gcEl.querySelectorAll('.gc-pill');
    assert.equal(pills.length, 3);
    assert.ok(gcEl.querySelector('[data-companion-action="jump-decisions"]'));
    assert.ok(gcEl.querySelector('[data-companion-action="jump-threads"]'));
    assert.ok(gcEl.querySelector('[data-companion-action="jump-mergeable"]'));

    // Anti-misclick: clicking inside #goal-companion never invokes jumpToCoordinator()
    gcEl.click();
    gcEl.querySelector('[data-companion-action="poke"]').click();
    gcEl.querySelector('.gc-skin-btn').click();
    const popOptPixel = doc.querySelector('#gc-skin-popover')?.querySelector?.('[data-skin-opt="pixel"]');
    assert.ok(popOptPixel, 'Clicking .gc-skin-btn must open #gc-skin-popover');
    popOptPixel.click();
    assert.equal(hooks.getState().goalCompanionSkin, 'pixel');
    assert.equal(doc.querySelector('#gc-skin-popover'), null);
    gcEl.querySelector('[data-companion-action="jump-decisions"]').click();
    assert.equal(toggleCalls.length, 0, 'Clicks inside #goal-companion must not trigger jumpToCoordinator()');

    // Clicking #goal-title outside #goal-companion still calls jumpToCoordinator()
    goalTitle.click();
    assert.equal(toggleCalls.length, 1);
    assert.equal(toggleCalls[0], 'conv-coord-gc');
    assert.ok(goalCard.contains(gcEl));

    // Jump to decisions expands collapsed #decisions-panel & calls scrollIntoView
    const decPanel = doc.getElementById('decisions-panel');
    decPanel.querySelector('button[data-action="toggle-decisions"]').click();
    assert.equal(decPanel.classList.contains('collapsed'), true);
    decPanel.scrollCalls.length = 0;
    gcEl.querySelector('[data-companion-action="jump-decisions"]').click();
    assert.equal(decPanel.classList.contains('collapsed'), false);
    assert.equal(hooks.getState().decisionsPanelCollapsed, false);
    assert.equal(decPanel.scrollCalls.length, 1);
    assert.equal(decPanel.scrollCalls[0].behavior, 'smooth');

    // Jump to running threads expands collapsed #o2-threads-section & scrolls to it without overwriting persisted pref
    doc.getElementById('btn-threads-toggle').click();
    assert.equal(hooks.getState().threadsSectionCollapsed, true);
    assert.equal(storageStore.get('apt.threadsSectionCollapsed'), '1');
    gcEl.querySelector('[data-companion-action="jump-threads"]').click();
    assert.equal(hooks.getState().threadsSectionCollapsed, false);
    assert.equal(storageStore.get('apt.threadsSectionCollapsed'), '1');
    const secEl = doc.getElementById('o2-threads-section');
    assert.equal(secEl.classList.contains('collapsed'), false);
    assert.equal(secEl.scrollCalls.length >= 1, true);

    // Jump to mergeable thread expands collapsed task group + thread card + highlights + scrolls
    hooks.collapseTaskId('tsk-1');
    hooks.renderBoard(curSnap);
    gcEl.querySelector('[data-companion-action="jump-mergeable"]').click();
    const mergeCard = [...doc.querySelectorAll('.o2-th[data-th-card]')].find(
      (n) => n.dataset.thCard === 't-merge',
    );
    assert.ok(mergeCard, 'Mergeable thread card must be hydrated and located');
    assert.equal(mergeCard.classList.contains('open'), true);
    assert.equal(mergeCard.classList.contains('dec-highlight'), true);
    assert.equal(mergeCard.scrollCalls.length, 1);
    assert.equal(mergeCard.scrollCalls[0].behavior, 'smooth');

    // Cache hit on identical renderBoard call produces zero DOM writes & zero markBoardDomMutated()
    const writesBeforeNoop = gcEl._innerHTMLWrites;
    resetDomMutatedCount();
    hooks.renderBoard(curSnap);
    assert.equal(gcEl._innerHTMLWrites, writesBeforeNoop);
    assert.equal(getDomMutatedCount(), 0);

    // Branch pill shows when fewer than 3 interactive pills exist
    curSnap = {
      ...curSnap,
      decisions: [],
      threads: [curSnap.threads[1]],
    };
    hooks.renderBoard(curSnap);
    const pills2 = gcEl.querySelectorAll('.gc-pill');
    assert.equal(pills2.length, 2);
    assert.ok(gcEl.querySelector('[data-companion-action="jump-mergeable"]'));
    assert.ok(gcEl.querySelector('.gc-pill.is-branch'));
    assert.equal(gcEl.querySelector('.gc-pill.is-branch').textContent.trim(), 'feature/gc-v1');

    // 3-locale switching updates companion copy seamlessly
    hooks.applyLocale('zh-CN');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /待合入验收/);
    assert.equal(gcEl.querySelector('.gc-skin-lbl').textContent, '像素表情');
    hooks.applyLocale('zh-TW');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /待合入驗收/);
    assert.equal(gcEl.querySelector('.gc-skin-lbl').textContent, '像素表情');
    hooks.applyLocale('en');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /ready to merge/i);
    assert.equal(gcEl.querySelector('.gc-skin-lbl').textContent, 'Pixel Buddy');
  } finally {
    env.cleanup();
  }
});

test('refreshBoard degraded detection, working activity precedence, stepsList fallback, and workspace scope reset', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-gc',
    projectName: 'Demo',
    currentBranch: 'main',
    degraded: false,
    coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
    threads: [
      {
        threadId: 't-act',
        localId: 'thr-501',
        title: 'Fallback title',
        bucket: 'working',
        archived: false,
        stepsProgress: { done: 1, total: 2, currentTitle: 'Step title wins' },
        activeToolObj: { category: 'edit', target: 'ignored.js' },
      },
    ],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. Working activity precedence: stepsProgress.currentTitle > activeToolObj > activeTool > title
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.equal(gcEl.querySelector('.gc-headline').textContent, 'Step title wins');

    curSnap = {
      ...curSnap,
      threads: [
        {
          threadId: 't-act',
          localId: 'thr-501',
          title: 'Fallback title',
          bucket: 'working',
          archived: false,
          activeTool: 'Running npm test',
          stepsList: [
            { status: 'done', title: 'S1' },
            { status: 'in_progress', title: 'S2' },
          ],
        },
      ],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.querySelector('.gc-headline').textContent, 'Running npm test');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '50%');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Steps 1/2');

    // 2. refreshBoard(false) detects degraded flip without thread list changes
    curSnap = { ...curSnap, degraded: true };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'alert');

    // 3. Poke then switch workspace -> resets poke state and key cleanly
    gcEl.querySelector('[data-companion-action="poke"]').click();
    assert.equal(hooks.getState().goalCompanionPokeActive, true);
    const changed = hooks.resetScopeOnWorkspaceChange('/repo-gc-2');
    assert.equal(changed, true);
    assert.equal(hooks.getState().goalCompanionPokeActive, false);
    assert.equal(hooks.getState().goalCompanionPokeCount, 0);
    assert.equal(hooks.getState().lastGoalCompanionKey, '');
  } finally {
    env.cleanup();
  }
});

test('Review thr-423 regressions: refreshBoard scopeChanged reset, archived-task ungrouped jump-mergeable, unbound 0%/hasCoord gate, and opts.active filtering', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-alpha',
    projectName: 'Alpha',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-alpha', title: '[Coordinator] Alpha' },
    threads: [
      {
        threadId: 't-run-alpha',
        localId: 'thr-101',
        title: 'Alpha runner',
        bucket: 'working',
        archived: false,
      },
    ],
    decisions: [],
    tasks: [],
    serverInfo: { apiRevision: 24, capabilities: ['coordinator_tasks', 'thread_worktree_merge_request'] },
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks, advanceTimers } = env;
    const gcEl = doc.getElementById('goal-companion');

    // [P1-1] Poke in scope Alpha, then refreshBoard() observes scopeChanged -> resets poke state, count & timer cleanly
    gcEl.querySelector('[data-companion-action="poke"]').click();
    assert.equal(hooks.getState().goalCompanionPokeActive, true);
    assert.equal(hooks.getState().goalCompanionPokeCount, 1);
    assert.equal(gcEl.querySelector('.gc-sub').classList.contains('is-poked'), true);

    curSnap = {
      ok: true,
      scopeKey: '/repo-beta',
      projectName: 'Beta',
      currentBranch: 'main',
      coordinator: { conversationId: 'conv-beta', title: '[Coordinator] Beta' },
      threads: [
        {
          threadId: 't-run-beta',
          localId: 'thr-201',
          title: 'Beta runner',
          bucket: 'working',
          archived: false,
        },
      ],
      decisions: [],
      tasks: [],
      serverInfo: { apiRevision: 24, capabilities: ['coordinator_tasks', 'thread_worktree_merge_request'] },
    };
    await hooks.refreshBoard(false);
    assert.equal(hooks.getState().goalCompanionPokeActive, false);
    assert.equal(hooks.getState().goalCompanionPokeCount, 0);
    assert.equal(gcEl.querySelector('.gc-sub').classList.contains('is-poked'), false);
    assert.match(gcEl.querySelector('.gc-headline').textContent, /Beta runner/);

    // Old 4s poke timer from Alpha must stay canceled and not overwrite Beta state
    advanceTimers(4500);
    assert.equal(hooks.getState().goalCompanionPokeActive, false);
    assert.match(gcEl.querySelector('.gc-headline').textContent, /Beta runner/);

    // [P1-2] jump-mergeable for a thread belonging to an archived task (so rendered in ungrouped bucket) expands ungroupedTasksCollapsed
    curSnap = {
      ok: true,
      scopeKey: '/repo-beta',
      projectName: 'Beta',
      currentBranch: 'main',
      coordinator: { conversationId: 'conv-beta', title: '[Coordinator] Beta' },
      threads: [
        {
          threadId: 't-active-grouped',
          localId: 'thr-202',
          title: 'Grouped idle',
          bucket: 'idle',
          runState: 'RUN_STATE_IDLE',
          archived: false,
          taskId: 'tsk-active-1',
        },
        {
          threadId: 't-arch-task-wt',
          localId: 'thr-203',
          title: 'Archived-task mergeable',
          bucket: 'idle',
          runState: 'RUN_STATE_IDLE',
          archived: false,
          taskId: 'tsk-archived-1',
          worktreePath: '/wt/203',
          git: { exists: true, aheadCount: 2, dirtyCount: 0, merged: false },
        },
      ],
      decisions: [],
      tasks: [
        { taskKey: 'tsk-active-1', localId: 'tsk-001', title: 'Active Task', status: 'active', counts: { active: 1, archived: 0, total: 1 } },
        { taskKey: 'tsk-archived-1', localId: 'tsk-000', title: 'Archived Task', status: 'archived', counts: { active: 1, archived: 0, total: 1 } },
      ],
      serverInfo: { apiRevision: 24, capabilities: ['coordinator_tasks', 'thread_worktree_merge_request'] },
    };
    hooks.setUngroupedTasksCollapsed(true);
    hooks.renderBoard(curSnap);
    assert.equal(hooks.getState().ungroupedTasksCollapsed, true);
    assert.equal(doc.getElementById('coord-tasks-ungrouped').classList.contains('collapsed'), true);

    gcEl.querySelector('[data-companion-action="jump-mergeable"]').click();
    assert.equal(hooks.getState().ungroupedTasksCollapsed, false);
    assert.equal(doc.getElementById('coord-tasks-ungrouped').classList.contains('collapsed'), false);
    const archTaskCard = [...doc.querySelectorAll('.o2-th[data-th-card]')].find(
      (n) => n.dataset.thCard === 't-arch-task-wt',
    );
    assert.ok(archTaskCard, 'Thread under archived task must render in ungrouped bucket and be located');
    assert.equal(archTaskCard.classList.contains('open'), true);
    assert.equal(archTaskCard.classList.contains('dec-highlight'), true);
    assert.equal(archTaskCard.scrollCalls.length, 1);

    // [P2-1] unbound early-returns 0% progress even with task todos/steps & gates mergeableThreads by hasCoord
    const unboundState = hooks.computeGoalCompanionState({
      coordinator: null,
      threads: [
        {
          threadId: 't-u1',
          bucket: 'idle',
          archived: false,
          worktreePath: '/wt/u1',
          git: { exists: true, aheadCount: 3, dirtyCount: 1, merged: false },
          stepsProgress: { done: 2, total: 2 },
        },
      ],
      tasks: [
        { taskKey: 'tsk-u1', status: 'active', roadmapSummary: { done: 4, total: 5 } },
      ],
    });
    assert.equal(unboundState.mood, 'unbound');
    assert.equal(unboundState.counts.mergeable, 0);
    assert.equal(unboundState.progress.source, 'idle');
    assert.equal(unboundState.progress.percent, 0);
    assert.equal(unboundState.progress.filledCount, 0);
    assert.equal(
      unboundState.pills.some((p) => p.action === 'jump-mergeable'),
      false,
    );

    // [P2-2] opts.active self-contained filtering drops archived and internal task_dossier_refresh threads
    const pollutedSnap = {
      coordinator: { conversationId: 'conv-beta' },
      threads: [],
      tasks: [],
      decisions: [],
    };
    const pollutedThreads = [
      {
        threadId: 't-hidden-arch',
        bucket: 'working',
        archived: true,
        watchdog: { stalled: true },
        stepsProgress: { done: 9, total: 10 },
      },
      {
        threadId: 't-hidden-dossier',
        bucket: 'working',
        archived: false,
        purpose: 'task_dossier_refresh',
        watchdog: { stalled: true },
        stepsProgress: { done: 5, total: 5 },
      },
      {
        threadId: 't-visible-idle',
        bucket: 'idle',
        archived: false,
        stepsProgress: { done: 1, total: 4 },
      },
    ];
    const filteredState = hooks.computeGoalCompanionState(pollutedSnap, {
      active: pollutedThreads,
    });
    assert.equal(filteredState.mood, 'ready');
    assert.equal(filteredState.counts.active, 1);
    assert.equal(filteredState.counts.working, 0);
    assert.equal(filteredState.counts.stalled, 0);
    assert.equal(filteredState.progress.source, 'steps');
    assert.equal(filteredState.progress.done, 1);
    assert.equal(filteredState.progress.total, 4);
    assert.equal(filteredState.progress.percent, 25);

    const directProgress = hooks.computeGoalCompanionProgress(pollutedSnap, {
      mood: 'ready',
      hasCoord: true,
      active: pollutedThreads,
    });
    assert.equal(directProgress.done, 1);
    assert.equal(directProgress.total, 4);
    assert.equal(directProgress.percent, 25);
  } finally {
    env.cleanup();
  }
});

test('SVG skin motion groups (.gc-orb-ring, .gc-px-eyes, .gc-geo-core) & idle data-has-progress indicator', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-gc',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
    threads: [],
    decisions: [],
    tasks: [
      {
        taskKey: 'tsk-high',
        localId: 'tsk-023',
        title: 'High progress idle task',
        status: 'active',
        roadmapSummary: { done: 14, total: 15 },
      },
    ],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');

    // Idle mood with 93% (14/15) task todos renders 15 exact segments, lights up 14, and sets data-has-progress="1"
    assert.equal(gcEl.getAttribute('data-mood'), 'idle');
    assert.equal(gcEl.getAttribute('data-has-progress'), '1');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '93%');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 15);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 14);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 0);

    // Idle with 0 total sets data-has-progress="0" and falls back to 16 segments
    curSnap = { ...curSnap, tasks: [] };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'idle');
    assert.equal(gcEl.getAttribute('data-has-progress'), '0');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 0);

    // All 6 SVG skins embed the dedicated animated wrapper classes across every mood
    const moods = ['unbound', 'alert', 'waiting', 'turbo', 'working', 'ready', 'idle'];
    for (const m of moods) {
      assert.match(hooks.renderGoalCompanionSvg('orb', m), /<span class="gc-orb-layer gc-orb-ring"/);
      assert.match(hooks.renderGoalCompanionSvg('orb', m), /<svg class="gc-orb-layer gc-orb-symbol"/);
      assert.match(hooks.renderGoalCompanionSvg('pixel', m), /<g class="gc-px-eyes">/);
      assert.match(hooks.renderGoalCompanionSvg('geo', m), /<g class="gc-geo-core">/);
      assert.match(hooks.renderGoalCompanionSvg('fluid', m), /class="gc-orb-ring gc-fluid-blob"/);
      assert.match(hooks.renderGoalCompanionSvg('fluid', m), /<g class="gc-px-eyes">/);
      assert.match(hooks.renderGoalCompanionSvg('pulse', m), /class="gc-orb-ring gc-pulse-bar"/);
      assert.match(hooks.renderGoalCompanionSvg('bot', m), /<g class="gc-px-eyes">/);
    }
  } finally {
    env.cleanup();
  }
});

test('snap.coordinatorLive integration: dynamic working/turbo, step & tool precedence, polling/motion state, and refreshBoard key tracking', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-gc',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
    coordinatorLive: {
      isRunning: true,
      status: 'RUN_STATE_RUNNING',
      currentStepTitle: 'Audit light progress track',
      activeToolLabel: 'Editing theme.css',
      stepsDone: 2,
      stepsTotal: 5,
      stepsPercent: 40,
    },
    threads: [],
    decisions: [],
    tasks: [
      {
        taskKey: 'tsk-1',
        localId: 'tsk-001',
        title: 'Task 1',
        status: 'active',
        roadmapSummary: { done: 1, total: 10 },
      },
    ],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, docEl, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. Coordinator running alone -> working mood, step+tool copy, coordinator steps prioritized over task todos
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.equal(gcEl.querySelector('.gc-headline').textContent, 'Audit light progress track');
    assert.equal(gcEl.querySelector('.gc-sub').textContent, 'Editing theme.css');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '40%');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Coord 2/5');
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'coordinator');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 2);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);

    // 2. isBoardLiveActive drives active polling & clears pt-all-idle while keeping hasActiveRunningThreads false
    assert.equal(hooks.hasActiveRunningThreads(curSnap), false);
    assert.equal(hooks.isBoardLiveActive(curSnap), true);
    assert.equal(docEl.classList.contains('pt-all-idle'), false);
    assert.equal(hooks.getEffectiveBoardPollMs(curSnap), 2200);
    assert.equal(hooks.getEffectiveChatPollMs(curSnap), 1200);
    assert.equal(hooks.shouldRunLiveDurationTimer(curSnap), false);

    // 3. refreshBoard(false) detects coordinatorLive changes even when threads/tasks/decisions are unchanged
    const keyBefore = hooks.getState().lastGoalCompanionKey;
    curSnap = {
      ...curSnap,
      coordinatorLive: {
        isRunning: true,
        status: 'RUN_STATE_RUNNING',
        activeTool: { category: 'run', target: 'node --test' },
        stepsDone: 3,
        stepsTotal: 5,
      },
    };
    await hooks.refreshBoard(false);
    assert.notEqual(hooks.getState().lastGoalCompanionKey, keyBefore);
    assert.match(gcEl.querySelector('.gc-headline').textContent, /node --test/);
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '60%');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Coord 3/5');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 3);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);

    // 4. Coordinator live + no stepsTotal + no tasks/threads -> tracking mode (not idle/resting)
    curSnap = {
      ...curSnap,
      tasks: [],
      coordinatorLive: { isRunning: true },
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.equal(gcEl.querySelector('.gc-headline').textContent, hooks.I18N.en.gcCoordWorkingTitle);
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'tracking');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);

    // 5. Parallel worker threads alongside coordinatorLive -> turbo mood
    curSnap = {
      ...curSnap,
      threads: [
        { threadId: 't-p1', localId: 'thr-101', title: 'Worker 1', bucket: 'working', archived: false },
        { threadId: 't-p2', localId: 'thr-102', title: 'Worker 2', bucket: 'working', archived: false },
      ],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'turbo');

    // 6. Alert / waiting still override coordinatorLive.isRunning
    curSnap = {
      ...curSnap,
      decisions: [{ id: 'dec-live', title: 'Need decision' }],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'waiting');

    // 7. Coordinator finishes -> reverts cleanly to idle and pt-all-idle (visible window blur keeps pt-anim-paused false)
    curSnap = {
      ...curSnap,
      decisions: [],
      threads: [],
      coordinatorLive: { isRunning: false, stepsDone: 5, stepsTotal: 5 },
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'idle');
    assert.equal(hooks.isBoardLiveActive(curSnap), false);
    assert.equal(docEl.classList.contains('pt-all-idle'), true);
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(hooks.getEffectiveBoardPollMs(curSnap), 6000);

    // Visible + window blur must NOT freeze companion motion (pt-anim-paused stays false), while idle blur throttles polling to 30s
    env.windowObj.dispatchEvent({ type: 'blur' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(docEl.classList.contains('pt-all-idle'), true);
    assert.equal(hooks.getEffectiveBoardPollMs(curSnap), 30_000);

    // Page genuinely hidden (visibilityState='hidden') pauses all 19 animations via pt-anim-paused; visible removes it even while blurred
    env.doc.visibilityState = 'hidden';
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), true);
    env.doc.visibilityState = 'visible';
    env.doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);

    env.windowObj.dispatchEvent({ type: 'focus' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(hooks.getEffectiveBoardPollMs(curSnap), 6000);
  } finally {
    env.cleanup();
  }
});

test('Full-chain click linkage for jump-focus and jump-progress across all sources & collapsed groups', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-gc',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-coord-gc', title: '[Coordinator] Demo' },
    coordinatorLive: {
      isRunning: true,
      currentStepTitle: 'Coordinating worktrees',
      stepsDone: 1,
      stepsTotal: 4,
      stepsPercent: 25,
    },
    threads: [],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    extraCapabilities: ['coordinator_task_dossier'],
  });
  try {
    const { doc, hooks, toggleCalls, fetchUrls } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. Coordinator live running: both jump-focus & jump-progress call jumpToCoordinator()
    const focusBtn1 = gcEl.querySelector('[data-companion-action="jump-focus"]');
    const progBtn1 = gcEl.querySelector('[data-companion-action="jump-progress"]');
    assert.ok(focusBtn1 && focusBtn1.title);
    assert.ok(progBtn1 && progBtn1.title);
    focusBtn1.click();
    progBtn1.click();
    assert.deepEqual(toggleCalls, ['conv-coord-gc', 'conv-coord-gc']);

    // 2. Idle: jump-focus calls jumpToCoordinator(); Tasks progress opens FIRST INCOMPLETE active task dossier
    curSnap = {
      ...curSnap,
      coordinatorLive: { isRunning: false },
      tasks: [
        { taskKey: 'tsk-done', localId: 'tsk-001', title: 'Finished Task', status: 'active', roadmapSummary: { done: 3, total: 3 } },
        { taskKey: 'tsk-todo', localId: 'tsk-002', title: 'Incomplete Task', status: 'active', roadmapSummary: { done: 1, total: 4 } },
      ],
    };
    hooks.renderBoard(curSnap);
    toggleCalls.length = 0;
    gcEl.querySelector('[data-companion-action="jump-focus"]').click();
    assert.deepEqual(toggleCalls, ['conv-coord-gc']);

    gcEl.querySelector('[data-companion-action="jump-progress"]').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hooks.getState().openDossierTaskKey, 'tsk-todo');
    assert.ok(
      fetchUrls.some((u) => u.startsWith('/api/task_dossier') && u.includes('taskId=tsk-todo')),
      'jump-progress must open dossier of first active task with incomplete todos',
    );
    // Return to board screen for subsequent assertions
    doc.getElementById('task-dossier-screen').hidden = true;
    doc.getElementById('board-screen').hidden = false;

    // 3. Waiting with pending decisions: jump-focus expands collapsed #decisions-panel & scrolls
    curSnap = {
      ...curSnap,
      decisions: [{ id: 'dec-focus-1', title: 'Confirm release plan' }],
    };
    hooks.renderBoard(curSnap);
    const decPanel = doc.getElementById('decisions-panel');
    decPanel.querySelector('button[data-action="toggle-decisions"]').click();
    assert.equal(decPanel.classList.contains('collapsed'), true);
    decPanel.scrollCalls.length = 0;
    gcEl.querySelector('[data-companion-action="jump-focus"]').click();
    assert.equal(decPanel.classList.contains('collapsed'), false);
    assert.equal(decPanel.scrollCalls.length, 1);

    // 4. Thread focus & thread-steps progress: auto-expands collapsed section + collapsed task group & highlights thread
    curSnap = {
      ...curSnap,
      decisions: [],
      tasks: [
        { taskKey: 'tsk-focus', localId: 'tsk-023', title: 'Focus Task', status: 'active' },
      ],
      threads: [
        {
          threadId: 't-step-focus',
          localId: 'thr-436',
          title: 'Goal companion',
          bucket: 'working',
          archived: false,
          taskId: 'tsk-focus',
          stepsProgress: { done: 2, total: 5, currentTitle: 'Linking progress bar' },
        },
      ],
    };
    hooks.setThreadsSectionCollapsed(true);
    hooks.collapseTaskId('tsk-focus');
    hooks.renderBoard(curSnap);

    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'steps');
    gcEl.querySelector('[data-companion-action="jump-focus"]').click();
    assert.equal(hooks.getState().threadsSectionCollapsed, false);
    const cardAfterFocus = [...doc.querySelectorAll('.o2-th[data-th-card]')].find(
      (n) => n.dataset.thCard === 't-step-focus',
    );
    assert.ok(cardAfterFocus, 'Focused thread card must be expanded and rendered');
    assert.equal(cardAfterFocus.classList.contains('open'), true);
    assert.equal(cardAfterFocus.classList.contains('dec-highlight'), true);
    assert.equal(cardAfterFocus.scrollCalls.length >= 1, true);

    // Re-collapse and test jump-progress on source === 'steps'
    hooks.collapseTaskId('tsk-focus');
    hooks.renderBoard(curSnap);
    gcEl.querySelector('[data-companion-action="jump-progress"]').click();
    const cardAfterProg = [...doc.querySelectorAll('.o2-th[data-th-card]')].find(
      (n) => n.dataset.thCard === 't-step-focus',
    );
    assert.ok(cardAfterProg);
    assert.equal(cardAfterProg.classList.contains('open'), true);
    assert.equal(cardAfterProg.classList.contains('dec-highlight'), true);
    assert.equal(cardAfterProg.scrollCalls.length >= 1, true);

    // 5. Unbound: jump-focus and jump-progress are disabled and do not trigger actions
    curSnap = {
      ...curSnap,
      coordinator: null,
      threads: [],
      tasks: [],
    };
    hooks.renderBoard(curSnap);
    toggleCalls.length = 0;
    const unboundFocus = gcEl.querySelector('[data-companion-action="jump-focus"]');
    const unboundProg = gcEl.querySelector('[data-companion-action="jump-progress"]');
    assert.equal(unboundFocus.disabled, true);
    assert.equal(unboundProg.disabled, true);
    unboundFocus.click();
    unboundProg.click();
    assert.equal(toggleCalls.length, 0);
  } finally {
    env.cleanup();
  }
});

test('State-transition one-shot micro-feedback (.gc-enter-ready, .gc-enter-alert, .is-just-filled): zero polling replay, baseline-only on boot/scope/rebind, off-motion silent', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-tr-1',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-tr-1', title: '[Coordinator] Demo' },
    threads: [
      {
        threadId: 't-tr-ready',
        localId: 'thr-1',
        title: 'Already ready at boot',
        bucket: 'idle',
        archived: false,
      },
    ],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks, advanceTimers } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. Initial boot render directly into 'ready' only records baseline (no enter animation)
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);
    assert.equal(gcEl.classList.contains('gc-enter-alert'), false);

    // 2. Working -> progress increment -> Ready transition triggers one-shot glow & ready celebration
    curSnap = {
      ...curSnap,
      threads: [
        {
          threadId: 't-tr-w',
          localId: 'thr-2',
          title: 'Active step',
          bucket: 'working',
          archived: false,
          stepsProgress: { done: 4, total: 20 },
        },
      ],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);

    // Same-source progress increment (20% -> 60% in 16-seg ratio mode) marks newly filled segments with .is-just-filled and .gc-pct.is-boosted
    curSnap = {
      ...curSnap,
      threads: [
        {
          threadId: 't-tr-w',
          localId: 'thr-2',
          title: 'Active step',
          bucket: 'working',
          archived: false,
          stepsProgress: { done: 12, total: 20 },
        },
      ],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length > 0, true);
    assert.ok(gcEl.querySelector('.gc-pct.is-boosted'));

    // Staggered cleanup across 7 newly filled segments (600ms + 6 * 28ms = 768ms) does NOT truncate early at 650ms and cleans by 800ms; identical poll does NOT replay
    advanceTimers(650);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 7);
    advanceTimers(150);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);
    assert.equal(gcEl.querySelector('.gc-pct.is-boosted'), null);
    await hooks.refreshBoard(false);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);

    // Working -> Ready triggers .gc-enter-ready; cleans up after 700ms; subsequent poll zero replay
    curSnap = {
      ...curSnap,
      threads: [
        {
          threadId: 't-tr-w',
          localId: 'thr-2',
          title: 'Active step',
          bucket: 'idle',
          archived: false,
        },
      ],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.classList.contains('gc-enter-ready'), true);
    advanceTimers(720);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);
    await hooks.refreshBoard(false);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);

    // 3. Ready -> Alert triggers .gc-enter-alert; cleans up after 1500ms; identical poll zero replay
    curSnap = { ...curSnap, degraded: true };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'alert');
    assert.equal(gcEl.classList.contains('gc-enter-alert'), true);
    advanceTimers(1550);
    assert.equal(gcEl.classList.contains('gc-enter-alert'), false);
    await hooks.refreshBoard(false);
    assert.equal(gcEl.classList.contains('gc-enter-alert'), false);

    // 4. Cross-scope switch into 'ready' only records baseline (zero .gc-enter-ready)
    curSnap = {
      ok: true,
      scopeKey: '/repo-tr-2',
      projectName: 'Repo 2',
      currentBranch: 'main',
      degraded: false,
      coordinator: { conversationId: 'conv-tr-2', title: '[Coordinator] Repo 2' },
      threads: [{ threadId: 't-r2', bucket: 'idle', archived: false }],
      decisions: [],
      tasks: [],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);

    // 5. Coordinator rebind in same scope into 'alert' only records baseline (zero .gc-enter-alert)
    curSnap = {
      ...curSnap,
      degraded: true,
      coordinator: { conversationId: 'conv-tr-2-rebound', title: '[Coordinator] Rebound' },
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'alert');
    assert.equal(gcEl.classList.contains('gc-enter-alert'), false);

    // 6. data-motion="off" suppresses enter & progress boost transient classes
    hooks.setMotionPreference('off');
    curSnap = { ...curSnap, degraded: false, threads: [{ threadId: 't-r2', bucket: 'working', archived: false, stepsProgress: { done: 1, total: 4 } }] };
    await hooks.refreshBoard(false);
    curSnap = { ...curSnap, threads: [{ threadId: 't-r2', bucket: 'idle', archived: false, stepsProgress: { done: 4, total: 4 } }] };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);
  } finally {
    env.cleanup();
  }
});

test('Accessible #gc-skin-popover: 2x3 live SVG grid, keyboard nav, Esc/outside close, focus restore, DOM removal, 360px clamp, auto-close', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-pop',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-pop', title: '[Coordinator] Demo' },
    threads: [{ threadId: 't-pop', localId: 'thr-1', title: 'Working', bucket: 'working', archived: false }],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    windowWidth: 360,
    windowHeight: 640,
  });
  try {
    const { doc, hooks, storageStore } = env;
    const gcEl = doc.getElementById('goal-companion');
    const skinBtn = () => gcEl.querySelector('.gc-skin-btn');

    assert.equal(skinBtn().getAttribute('aria-haspopup'), 'true');
    assert.equal(skinBtn().getAttribute('aria-expanded'), 'false');
    assert.equal(doc.querySelector('#gc-skin-popover'), null);

    // 1. Open popover -> renders 6 real-time options in current mood ('working'), clamps within 360px, focuses active option
    skinBtn().click();
    const pop = doc.querySelector('#gc-skin-popover');
    assert.ok(pop, '#gc-skin-popover must exist in DOM when open');
    assert.equal(skinBtn().getAttribute('aria-expanded'), 'true');
    const opts = pop.querySelectorAll('.gc-skin-opt');
    assert.equal(opts.length, 6);
    assert.equal(opts[0].getAttribute('aria-checked'), 'true');
    assert.equal(opts[0].getAttribute('aria-pressed'), null);
    assert.equal(opts[1].getAttribute('aria-checked'), 'false');
    assert.equal(opts[1].getAttribute('aria-pressed'), null);
    assert.equal(pop.querySelectorAll('.gc-svg[data-mood="working"]').length, 6);
    assert.equal(pop.querySelectorAll('.gc-svg-orb[data-mood="working"]').length, 1);
    assert.equal(pop.querySelectorAll('svg.gc-svg[data-mood="working"]').length, 5);
    assert.equal(pop.querySelectorAll('.gc-skin-opt-preview[data-mood="working"]').length, 6);
    assert.equal(doc.activeElement, opts[0]);

    const leftNum = parseFloat(pop.style.left);
    const widthNum = parseFloat(pop.style.width);
    assert.ok(leftNum >= 8 && leftNum + widthNum <= 352, `360px viewport must clamp popover cleanly: left=${leftNum}, width=${widthNum}`);

    // 2. Keyboard navigation: ArrowRight -> ArrowDown -> Home -> End -> Tab -> Enter selects 'bot' & removes DOM node & restores focus
    pop.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true });
    assert.equal(doc.activeElement, opts[1]); // pixel
    pop.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true });
    assert.equal(doc.activeElement, opts[4]); // pulse
    pop.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true });
    assert.equal(doc.activeElement, opts[3]); // fluid
    pop.dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true });
    assert.equal(doc.activeElement, opts[0]); // orb
    pop.dispatchEvent({ type: 'keydown', key: 'End', bubbles: true });
    assert.equal(doc.activeElement, opts[5]); // bot
    pop.dispatchEvent({ type: 'keydown', key: 'Tab', bubbles: true });
    assert.equal(doc.activeElement, opts[0]); // wraps to orb
    pop.dispatchEvent({ type: 'keydown', key: 'Tab', shiftKey: true, bubbles: true });
    assert.equal(doc.activeElement, opts[5]); // wraps back to bot

    pop.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
    assert.equal(hooks.getState().goalCompanionSkin, 'bot');
    assert.equal(storageStore.get('apt.companionSkin'), 'bot');
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true, 'Popover must be completely removed from DOM on select');
    assert.equal(skinBtn().getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, skinBtn());

    // 3. Reopen -> live locale switch refreshes labels -> Esc closes & restores focus to .gc-skin-btn
    skinBtn().click();
    const pop2 = doc.querySelector('#gc-skin-popover');
    assert.ok(pop2);
    hooks.applyLocale('zh-CN');
    const pop2AfterLoc = doc.querySelector('#gc-skin-popover');
    assert.ok(pop2AfterLoc);
    assert.match(pop2AfterLoc.querySelector('.gc-skin-pop-title').textContent, /情绪伴侣皮肤/);
    assert.equal(
      pop2AfterLoc.querySelector('[data-skin-opt="bot"]').querySelector('.gc-skin-opt-name').textContent,
      '微表情机器人',
    );

    // Space key also selects focused option & closes popover
    pop2AfterLoc.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true });
    pop2AfterLoc.dispatchEvent({ type: 'keydown', key: ' ', bubbles: true });
    assert.equal(hooks.getState().goalCompanionSkin, 'pulse');
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true);
    assert.equal(doc.activeElement, skinBtn());

    // Reopen and press Esc -> closes & restores focus to .gc-skin-btn without changing skin
    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(hooks.getState().goalCompanionSkin, 'pulse');
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true, 'Esc must completely remove #gc-skin-popover from DOM');
    assert.equal(skinBtn().getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, skinBtn());

    // 4. Outside click auto-closes & removes DOM node
    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    doc.body.click();
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true, 'Outside click must close #gc-skin-popover');

    // 5. Auto-close on tab switch, settings screen open, and workspace change
    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    hooks.switchBoardTab('library');
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true);
    hooks.switchBoardTab('threads');

    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    hooks.openSettingsScreen();
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true);
    hooks.closeSettingsScreen();

    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    hooks.resetScopeOnWorkspaceChange('/repo-pop-2');
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true);
  } finally {
    env.cleanup();
  }
});

test('Orthogonal apt.motionPreference (normal/soft/off) & Settings #settings-appearance-card with zero model draft contamination', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-set',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-set', title: '[Coordinator] Demo' },
    threads: [{ threadId: 't-s1', localId: 'thr-1', title: 'Working', bucket: 'working', archived: false }],
    decisions: [],
    tasks: [],
  };

  // Corrupted motion pref falls back to 'normal'
  const env = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    initialStorage: { 'apt.motionPreference': 'invalid_tier' },
  });
  try {
    const { doc, docEl, hooks, storageStore, fetchUrls } = env;
    assert.equal(hooks.getMotionPreference(), 'normal');
    assert.equal(docEl.dataset.motion, 'normal');

    // Orthogonal check: visible blur keeps pt-anim-paused=false; hidden visibilityState toggles pt-anim-paused without altering dataset.motion
    env.windowObj.dispatchEvent({ type: 'blur' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(docEl.dataset.motion, 'normal');

    doc.visibilityState = 'hidden';
    doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), true);
    assert.equal(docEl.dataset.motion, 'normal');

    hooks.setMotionPreference('off');
    assert.equal(storageStore.get('apt.motionPreference'), 'off');
    assert.equal(docEl.dataset.motion, 'off');
    assert.equal(docEl.classList.contains('pt-anim-paused'), true);

    hooks.setMotionPreference('soft');
    assert.equal(storageStore.get('apt.motionPreference'), 'soft');
    assert.equal(docEl.dataset.motion, 'soft');
    assert.equal(docEl.classList.contains('pt-anim-paused'), true);

    doc.visibilityState = 'visible';
    doc.dispatchEvent({ type: 'visibilitychange' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(docEl.dataset.motion, 'soft');

    env.windowObj.dispatchEvent({ type: 'focus' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(docEl.dataset.motion, 'soft');

    // Open Settings screen -> verify #settings-appearance-card renders 6 live skins + 3 motion tiers + reset button
    hooks.openSettingsScreen();
    const card = doc.getElementById('settings-appearance-card');
    assert.ok(card);
    const skinOpts = card.querySelectorAll('.appearance-skin-opt');
    assert.equal(skinOpts.length, 6);
    assert.equal(card.querySelectorAll('.gc-svg[data-mood="working"]').length, 6);
    assert.equal(card.querySelectorAll('.appearance-skin-preview[data-mood="working"]').length, 6);
    assert.equal(card.querySelector('[data-motion-pref="soft"]').classList.contains('active'), true);
    assert.equal(card.querySelector('[data-motion-pref="soft"]').getAttribute('aria-checked'), 'true');
    assert.equal(card.querySelector('[data-motion-pref="soft"]').getAttribute('aria-pressed'), null);
    assert.equal(card.querySelector('[data-appearance-skin="orb"]').getAttribute('aria-pressed'), null);

    // Dirty model draft? No — changing skin/motion/reset must NEVER touch settingsDirtyByUser or /api/settings_save
    const fetchCountBefore = fetchUrls.length;
    assert.equal(hooks.getSettingsDirty(), false);
    assert.equal(hooks.isSettingsDraftDirty(), false);

    card.querySelector('[data-appearance-skin="fluid"]').click();
    assert.equal(hooks.getState().goalCompanionSkin, 'fluid');
    assert.equal(storageStore.get('apt.companionSkin'), 'fluid');
    assert.equal(doc.getElementById('goal-companion').getAttribute('data-skin'), 'fluid');
    assert.equal(card.querySelector('[data-appearance-skin="fluid"]').getAttribute('aria-checked'), 'true');
    assert.equal(hooks.getSettingsDirty(), false);
    assert.equal(hooks.isSettingsDraftDirty(), false);

    card.querySelector('[data-motion-pref="off"]').click();
    assert.equal(hooks.getMotionPreference(), 'off');
    assert.equal(storageStore.get('apt.motionPreference'), 'off');
    assert.equal(docEl.dataset.motion, 'off');
    assert.equal(card.querySelector('[data-motion-pref="off"]').classList.contains('active'), true);
    assert.equal(hooks.getSettingsDirty(), false);
    assert.equal(hooks.isSettingsDraftDirty(), false);

    // 3-locale refresh inside Settings updates card labels seamlessly
    hooks.applyLocale('zh-TW');
    assert.equal(doc.getElementById('lbl-appearance-hdr').textContent, '情緒伴侶與動效');
    assert.equal(doc.getElementById('btn-appearance-reset').textContent, '恢復預設');
    assert.equal(card.querySelector('[data-motion-pref="off"]').textContent, '關閉');
    hooks.applyLocale('en');

    // Reset Defaults restores orb + normal without firing any /api/settings_save
    doc.getElementById('btn-appearance-reset').click();
    assert.equal(hooks.getState().goalCompanionSkin, 'orb');
    assert.equal(hooks.getMotionPreference(), 'normal');
    assert.equal(storageStore.get('apt.companionSkin'), 'orb');
    assert.equal(storageStore.get('apt.motionPreference'), 'normal');
    assert.equal(docEl.dataset.motion, 'normal');
    assert.equal(doc.getElementById('goal-companion').getAttribute('data-skin'), 'orb');
    assert.equal(hooks.getSettingsDirty(), false);
    assert.equal(
      fetchUrls.slice(fetchCountBefore).some((u) => u.includes('/api/settings_save')),
      false,
      'Local appearance changes must NEVER call /api/settings_save',
    );
  } finally {
    env.cleanup();
  }

  // Fresh boot restores persisted 'off' motion preference
  const envOff = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    initialStorage: { 'apt.motionPreference': 'off', 'apt.companionSkin': 'pulse' },
  });
  try {
    assert.equal(envOff.hooks.getMotionPreference(), 'off');
    assert.equal(envOff.docEl.dataset.motion, 'off');
    assert.equal(envOff.hooks.getState().goalCompanionSkin, 'pulse');
  } finally {
    envOff.cleanup();
  }
});

test('P1-1 review fixes: capture-phase outside click, scroll mutex, modal & external Codex drawer close, symmetric listener cleanup, and restoreFocus guards', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-p1-1',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-p1-1', title: '[Coordinator] Demo' },
    threads: [
      { threadId: 't-1', localId: 'thr-1', title: 'Working', bucket: 'working', archived: false },
    ],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    extraCapabilities: ['external_codex_sessions'],
    onFetch: (url) => (url.startsWith('/api/state') ? undefined : { json: { ok: true, candidates: [], session: { sessionId: 'codex-ext-1', events: [] } } }),
  });
  try {
    const { doc, hooks, getDocListeners } = env;
    const gcEl = doc.getElementById('goal-companion');
    const skinBtn = () => gcEl.querySelector('.gc-skin-btn');

    // 1. Opening popover registers capture-phase click & scroll listeners on document
    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    assert.equal(
      getDocListeners().some((l) => l.type === 'click' && l.capture === true),
      true,
      'Outside click listener must be registered in capture phase',
    );
    assert.equal(
      getDocListeners().some((l) => l.type === 'scroll' && l.capture === true),
      true,
      'Scroll listener must be registered in capture phase',
    );

    // 2. Capture-phase click closes popover even when a child calls stopPropagation() before bubbling to document
    const blockerChild = doc.createElement('button');
    blockerChild.id = 'stop-prop-child';
    blockerChild.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    doc.body.appendChild(blockerChild);
    blockerChild.click();
    assert.equal(
      doc.querySelector('#gc-skin-popover') === null,
      true,
      'Capture click must still close popover when child calls stopPropagation()',
    );

    // 3. Closing popover symmetrically removes capture-phase click & scroll listeners with capture: true
    assert.equal(
      getDocListeners().some((l) => (l.type === 'click' || l.type === 'scroll') && l.capture === true),
      false,
      'Close must symmetrically remove capture-phase click and scroll listeners',
    );

    // 4. Scroll inside #gc-skin-popover stays open; scroll on .board-body (bubbles: false) closes popover
    skinBtn().click();
    const pop = doc.querySelector('#gc-skin-popover');
    assert.ok(pop);
    pop.dispatchEvent({ type: 'scroll', bubbles: false });
    assert.ok(doc.querySelector('#gc-skin-popover'), 'Scrolling inside popover itself must keep it open');

    const boardBody = doc.querySelector('.board-body') || doc.getElementById('board-screen');
    boardBody.dispatchEvent({ type: 'scroll', bubbles: false });
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true, 'Scrolling outside container must close popover');

    // 5. Opening modal via resetExtraModalBoxes() closes popover; restoreFocus never steals focus if modal/other screen open or trigger detached
    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    const otherFocus = doc.createElement('button');
    otherFocus.id = 'modal-focus-target';
    doc.body.appendChild(otherFocus);
    otherFocus.focus();
    doc.getElementById('pt-modal-backdrop').hidden = false;
    hooks.setActiveModalCtx({ mode: 'rebind_coordinator' });
    hooks.closeGoalCompanionSkinPopover({ restoreFocus: true });
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true);
    assert.equal(doc.activeElement, otherFocus, 'restoreFocus must NOT steal focus when modal is open');
    hooks.setActiveModalCtx(null);
    doc.getElementById('pt-modal-backdrop').hidden = true;

    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    hooks.resetExtraModalBoxes();
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true, 'resetExtraModalBoxes must close skin popover before opening modal');

    // 6. Switching into external Codex session drawer closes popover synchronously
    skinBtn().click();
    assert.ok(doc.querySelector('#gc-skin-popover'));
    await hooks.openExternalCodexSessionDrawer('codex-ext-1');
    assert.equal(doc.querySelector('#gc-skin-popover') === null, true, 'openExternalCodexSessionDrawer must close skin popover');

    // Return to board; restoreFocus blocked when board screen hidden or trigger disconnected
    doc.getElementById('thread-screen').hidden = true;
    doc.getElementById('board-screen').hidden = false;
    skinBtn().click();
    const btnBeforeDetach = skinBtn();
    otherFocus.focus();
    btnBeforeDetach.isConnected = false;
    hooks.closeGoalCompanionSkinPopover({ restoreFocus: true });
    assert.equal(doc.activeElement, otherFocus, 'restoreFocus must NOT focus detached trigger button');
  } finally {
    env.cleanup();
  }
});

test('P1-2 review fix: renderGoalCompanionSkinPopover() _ptRenderKey short-circuit preserves option DOM identity & focus during background polls', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-p1-2',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-p1-2', title: '[Coordinator] Demo' },
    threads: [
      { threadId: 't-1', localId: 'thr-1', title: 'Step A', bucket: 'working', archived: false, stepsProgress: { done: 1, total: 4 } },
    ],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const skinBtn = () => doc.getElementById('goal-companion').querySelector('.gc-skin-btn');

    skinBtn().click();
    const pop = doc.querySelector('#gc-skin-popover');
    assert.ok(pop);
    const writesAfterOpen = pop._innerHTMLWrites;
    const pixelBtnBefore = pop.querySelector('[data-skin-opt="pixel"]');
    const geoBtnBefore = pop.querySelector('[data-skin-opt="geo"]');
    geoBtnBefore.focus();
    assert.equal(doc.activeElement, geoBtnBefore);

    // Poll updates subtext & progress % while [locale, mood, skin] stay unchanged -> must NOT destroy option DOM or focus
    curSnap = {
      ...curSnap,
      threads: [
        { threadId: 't-1', localId: 'thr-1', title: 'Step B', bucket: 'working', archived: false, stepsProgress: { done: 2, total: 4 } },
      ],
    };
    await hooks.refreshBoard(false);
    assert.equal(pop._innerHTMLWrites, writesAfterOpen, 'Unchanged [locale, mood, skin] must short-circuit without innerHTML rebuild');
    assert.equal(pop.querySelector('[data-skin-opt="pixel"]') === pixelBtnBefore, true, 'Existing option DOM node reference must be preserved');
    assert.equal(doc.activeElement === geoBtnBefore, true);

    // Mood change DOES miss cache & rebuild preview SVGs, restoring focus inside pop if activeElement was inside
    curSnap = {
      ...curSnap,
      threads: [
        { threadId: 't-1', localId: 'thr-1', title: 'Done', bucket: 'idle', archived: false, stepsProgress: { done: 4, total: 4 } },
      ],
    };
    await hooks.refreshBoard(false);
    assert.equal(pop._innerHTMLWrites > writesAfterOpen, true);
    assert.equal(pop.querySelectorAll('.gc-svg[data-mood="ready"]').length, 6);
    assert.equal(doc.activeElement.getAttribute('data-skin-opt'), 'geo');

    // If activeElement was OUTSIDE popover (e.g. #goal-title), cache miss must NOT steal focus into popover
    const goalTitle = doc.getElementById('goal-title');
    goalTitle.focus();
    curSnap = { ...curSnap, degraded: true };
    await hooks.refreshBoard(false);
    assert.equal(pop.querySelectorAll('.gc-svg[data-mood="alert"]').length, 6);
    assert.equal(doc.activeElement, goalTitle, 'Rebuilding popover when focus is outside must NOT hijack activeElement');
  } finally {
    env.cleanup();
  }
});

test('P1-3 & P2-1 review fixes: soft ~2x scaled timeouts, no duplicate animationend listeners on rapid pokes, immediate off/mood-exit cleanup, short & <=380px popover clamp', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-p1-3',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-p1-3', title: '[Coordinator] Demo' },
    threads: [
      { threadId: 't-1', localId: 'thr-1', title: 'Working', bucket: 'working', archived: false, stepsProgress: { done: 2, total: 20 } },
    ],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    windowWidth: 375,
    windowHeight: 260,
  });
  try {
    const { doc, hooks, advanceTimers } = env;
    const gcEl = doc.getElementById('goal-companion');

    // P2-1: <=380px narrow sidebar width (<=276px) and short viewport maxHeight = winH - top - 8
    const skinBtn = gcEl.querySelector('.gc-skin-btn');
    skinBtn.getBoundingClientRect = () => ({ top: 60, bottom: 92, left: 260, right: 355, width: 95, height: 32 });
    skinBtn.click();
    const pop = doc.querySelector('#gc-skin-popover');
    assert.ok(pop);
    const wNum = parseFloat(pop.style.width);
    const tNum = parseFloat(pop.style.top);
    const maxHNum = parseFloat(pop.style.maxHeight);
    assert.ok(wNum <= 276 && wNum > 0, `<=380px viewport popover width must align <=276px, got ${wNum}`);
    assert.equal(tNum, 98);
    assert.equal(maxHNum, 260 - 98 - 8, 'maxHeight must subtract computed top and bottom margin');
    hooks.closeGoalCompanionSkinPopover({ restoreFocus: false });

    // P1-3a: Switch to soft motion (~2x timeouts) + rapid pokes must NOT stack duplicate animationend listeners
    hooks.setMotionPreference('soft');
    const avatarBtn = () => gcEl.querySelector('.gc-avatar-btn');
    avatarBtn().click();
    avatarBtn().click();
    avatarBtn().click(); // 3-combo burst in soft mode
    const animListeners = avatarBtn()._listeners.filter((l) => l.type === 'animationend');
    assert.equal(animListeners.length, 1, 'Rapid pokes must replace listener cleanly without duplicate bindings');

    // Normal timeouts (600ms/680ms) must NOT prematurely cut off soft-mode .is-poked (1080ms) or .gc-poke-burst (1360ms)
    advanceTimers(700);
    assert.equal(avatarBtn().classList.contains('is-poked'), true, 'soft poke must not be cut short at 700ms');
    assert.ok(avatarBtn().querySelector('.gc-poke-burst'), 'soft burst must not be cut short at 700ms');

    // Wrong animationName in soft mode must also be ignored; matching ptGcPokeSoft cleans .is-poked
    avatarBtn().dispatchEvent({ type: 'animationend', animationName: 'ptGcEnterAlert', bubbles: false });
    assert.equal(avatarBtn().classList.contains('is-poked'), true);
    advanceTimers(700); // total 1400ms > 1360ms cleans both burst & poke
    assert.equal(avatarBtn().classList.contains('is-poked'), false);
    assert.equal(avatarBtn().querySelector('.gc-poke-burst'), null);
    advanceTimers(3000); // reset poke text

    // P1-3b: soft staggered progress boost + enter-ready / enter-alert ~2x durations
    curSnap = {
      ...curSnap,
      threads: [
        { threadId: 't-1', localId: 'thr-1', title: 'Working', bucket: 'working', archived: false, stepsProgress: { done: 16, total: 20 } },
      ],
    };
    await hooks.refreshBoard(false); // 2/20 (10%, 2 segs) -> 16/20 (80%, 13 segs) = 11 newly filled -> 1200 + 10*28 = 1480ms
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 11);
    advanceTimers(1250);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 11, 'soft staggered segments must stay alive past 1250ms');
    advanceTimers(280); // 1530ms > 1480ms
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);

    // Enter ready in soft (1440ms) -> cleared immediately on leaving ready mood!
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-1', localId: 'thr-1', title: 'Done', bucket: 'idle', archived: false, stepsProgress: { done: 20, total: 20 } }],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), true);
    advanceTimers(800);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), true, 'soft enter-ready must remain active at 800ms');

    // Leaving ready early cancels pending enter class/timer immediately
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-1', localId: 'thr-1', title: 'Next', bucket: 'working', archived: false, stepsProgress: { done: 4, total: 20 } }],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);

    // Switching to data-motion="off" mid-poke immediately strips transient animation classes & burst while keeping poke text until 4s reset
    avatarBtn().click();
    avatarBtn().click();
    avatarBtn().click();
    assert.equal(avatarBtn().classList.contains('is-poked'), true);
    assert.ok(avatarBtn().querySelector('.gc-poke-burst'));
    hooks.setMotionPreference('off');
    assert.equal(avatarBtn().classList.contains('is-poked'), false, 'switching to off must immediately clear .is-poked');
    assert.equal(avatarBtn().querySelector('.gc-poke-burst'), null, 'switching to off must immediately remove .gc-poke-burst');
    assert.equal(hooks.getState().goalCompanionPokeActive, true);
    advanceTimers(4100);
    assert.equal(hooks.getState().goalCompanionPokeActive, false);
  } finally {
    env.cleanup();
  }
});

test('Outer .goal-card mood linkage (7 moods + reset cleanup + VM slice guards) & multi-layer CSS styling invariants', async () => {
  const css = readLf(CSS_PATH);
  const app = readLf(APP_JS_PATH);

  // 1. CSS invariants for outer .goal-card gradient atmosphere, top accent band, header dot, inner de-boxing, gradient segments, skin & branch pills
  const goalCardBlock = extractCssRuleBlock(css, '.goal-card {');
  assert.match(goalCardBlock, /linear-gradient\(\s*135deg/);
  assert.match(goalCardBlock, /--gc-card-accent/);
  assert.match(goalCardBlock, /--gc-card-accent-2/);
  assert.equal(/overflow\s*:\s*hidden/i.test(goalCardBlock), false, '.goal-card must NOT set overflow:hidden so popovers/tooltips are never clipped');

  const goalCardBeforeBlock = extractCssRuleBlock(css, '.goal-card::before {');
  assert.match(goalCardBeforeBlock, /linear-gradient\(\s*90deg,\s*var\(--gc-card-accent\),\s*var\(--gc-card-accent-2\)\)/);
  assert.match(goalCardBeforeBlock, /border-radius:/);
  assert.match(goalCardBeforeBlock, /mask-image:/);

  for (const mood of ['working', 'turbo', 'waiting', 'ready', 'alert', 'idle', 'unbound']) {
    const darkMoodBlock = extractCssRuleBlock(css, `.goal-card[data-mood="${mood}"] {`);
    assert.match(darkMoodBlock, /--gc-card-accent:/);
    assert.match(darkMoodBlock, /--gc-card-accent-2:/);
    const lightMoodBlock = extractCssRuleBlock(css, `:root[data-theme="light"] .goal-card[data-mood="${mood}"] {`);
    assert.match(lightMoodBlock, /--gc-card-accent:/);
    assert.match(lightMoodBlock, /--gc-card-accent-2:/);
  }
  const darkIdleBlock = extractCssRuleBlock(css, '.goal-card[data-mood="idle"] {');
  const lightIdleBlock = extractCssRuleBlock(css, ':root[data-theme="light"] .goal-card[data-mood="idle"] {');
  assert.equal(/--gc-card-accent:\s*#(94a3b8|64748b|ffffff|cccccc|d1d5db)/i.test(darkIdleBlock), false, 'dark idle mood must not fall back to dull gray/white');
  assert.equal(/--gc-card-accent:\s*#(94a3b8|64748b|ffffff|cccccc|d1d5db)/i.test(lightIdleBlock), false, 'light idle mood must not fall back to dull gray/white');

  const kickerDotBlock = extractCssRuleBlock(css, '#goal-kicker-text::before {');
  assert.match(kickerDotBlock, /width:\s*6px;/);
  assert.match(kickerDotBlock, /height:\s*6px;/);
  assert.match(kickerDotBlock, /background:\s*var\(--gc-card-accent\);/);
  assert.equal(/\binfinite\b/.test(kickerDotBlock), false, '#goal-kicker-text::before must stay static (no infinite)');

  assert.match(css, /\.wd-patrol-chip:not\(\.is-off\):not\(\.is-stalled\):not\(\.is-busy\)\s*\{/);
  assert.match(css, /\.goal-card\s+\.coord-switch-btn:not\(\.highlight\)\s*\{/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.goal-card\s+\.coord-switch-btn:not\(\.highlight\)\s*\{/);

  const focusBtnBlock = extractCssRuleBlock(css, '.gc-focus-btn {');
  assert.match(focusBtnBlock, /border:\s*1px solid transparent;/);
  assert.match(focusBtnBlock, /background:\s*transparent;/);
  assert.match(focusBtnBlock, /box-shadow:\s*none;/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.gc-focus-btn:not\(:hover\):not\(:focus-visible\)\s*\{[^}]*border-color:\s*transparent;[^}]*background:\s*transparent;/);

  const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const hoverFocusPrefix of [
    '.gc-focus-btn:hover:not(:disabled),',
    '.gc-prog-btn:hover:not(:disabled),',
    ':root[data-theme="light"] .gc-focus-btn:hover:not(:disabled),',
    ':root[data-theme="light"] .gc-prog-btn:hover:not(:disabled),',
  ]) {
    const hoverFocusBlock = extractCssRuleBlock(css, hoverFocusPrefix);
    assert.equal(/outline\s*:\s*(none|0)\b/i.test(hoverFocusBlock), false, `${hoverFocusPrefix} must not suppress :focus-visible outline`);
  }
  const focusVisibleRules = [];
  for (const match of strippedCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim();
    if (/(?:\.gc-focus-btn|\.gc-prog-btn):focus-visible:not\(:disabled\)/.test(selector)) {
      focusVisibleRules.push({ selector, body: match[2] });
    }
  }
  assert.ok(focusVisibleRules.length >= 8, `Expected grouped and dedicated :focus-visible rules, found ${focusVisibleRules.length}`);
  for (const rule of focusVisibleRules) {
    assert.equal(/outline\s*:\s*(none|0)\b/i.test(rule.body), false, `${rule.selector} must not set outline: none`);
  }
  for (const [expectedSelector, expectedColorToken] of [
    ['.gc-focus-btn:focus-visible:not(:disabled)', /color-mix\(in srgb,\s*var\(--gc-tone\)\s*76%,\s*transparent\)/],
    ['.gc-prog-btn:focus-visible:not(:disabled)', /color-mix\(in srgb,\s*var\(--gc-prog-tone,\s*var\(--gc-tone\)\)\s*76%,\s*transparent\)/],
    [':root[data-theme="light"] .gc-focus-btn:focus-visible:not(:disabled)', /color-mix\(in srgb,\s*var\(--gc-tone\)\s*78%,\s*#1e293b\)/],
    [':root[data-theme="light"] .gc-prog-btn:focus-visible:not(:disabled)', /color-mix\(in srgb,\s*var\(--gc-prog-tone,\s*var\(--gc-tone\)\)\s*78%,\s*#1e293b\)/],
  ]) {
    const dedicated = focusVisibleRules.find((rule) => rule.selector === expectedSelector);
    assert.ok(dedicated, `Missing dedicated ${expectedSelector} focus ring rule`);
    assert.match(dedicated.body, /outline:\s*2px solid\b/);
    assert.match(dedicated.body, expectedColorToken);
    assert.match(dedicated.body, /outline-offset:\s*1px;/);
  }

  const avatarBtnBlock = extractCssRuleBlock(css, '.gc-avatar-btn {');
  assert.match(avatarBtnBlock, /radial-gradient\(/);
  assert.match(avatarBtnBlock, /inset 0 1px 0/);
  assert.match(css, /\.gc-avatar-btn:hover:not\(:disabled\)\s*\{/);

  const skinBtnBlock = extractCssRuleBlock(css, '.gc-skin-btn {');
  assert.match(skinBtnBlock, /color-mix\(/);
  assert.match(css, /\.gc-skin-btn::before\s*\{/);
  assert.match(css, /\.gc-skin-btn:hover:not\(:disabled\)\s*\{/);
  assert.match(css, /\.gc-pill\.is-branch\s*\{[^}]*color-mix\(/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.gc-pill\.is-branch,\s*\n\s*:root\[data-theme="light"\]\s+\.gc-pill\.is-branch:not\(:hover\)\s*\{/);

  const darkFilledSeg = extractCssRuleBlock(css, '.gc-seg.is-filled {');
  const lightFilledSeg = extractCssRuleBlock(css, ':root[data-theme="light"] .gc-seg.is-filled {');
  const lightUnfilledSeg = extractCssRuleBlock(css, ':root[data-theme="light"] .gc-seg:not(.is-filled):not(.is-active) {');
  assert.match(darkFilledSeg, /linear-gradient\(\s*90deg,\s*var\(--gc-accent\),\s*var\(--gc-accent-2\)\)/);
  assert.match(lightFilledSeg, /linear-gradient\(\s*90deg,\s*var\(--gc-accent\),\s*var\(--gc-accent-2\)\)/);
  assert.match(lightUnfilledSeg, /color-mix\(/);

  // Hygiene guardrails
  assert.equal((strippedCss.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(strippedCss), false);
  assert.match(css, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);\s*\}/);

  // 2. Runtime outer elGoalCard.dataset.mood synchronization across all 7 moods & reset cleanup
  let curSnap = {
    ok: true,
    scopeKey: '/repo-card-mood',
    projectName: 'Demo',
    currentBranch: 'dev',
    coordinator: null,
    threads: [],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const goalCard = doc.getElementById('goal-card');
    const gcEl = doc.getElementById('goal-companion');

    const assertSyncedMood = (expected) => {
      assert.equal(gcEl.getAttribute('data-mood'), expected);
      assert.equal(goalCard.dataset.mood, expected);
      assert.equal(goalCard.getAttribute('data-mood'), expected);
    };

    assertSyncedMood('unbound');

    // alert
    curSnap = {
      ok: true,
      scopeKey: '/repo-card-mood',
      projectName: 'Demo',
      currentBranch: 'dev',
      degraded: true,
      coordinator: { conversationId: 'conv-mood', title: '[Coordinator] Demo' },
      threads: [],
      decisions: [],
      tasks: [],
    };
    hooks.renderBoard(curSnap);
    assertSyncedMood('alert');

    // waiting
    curSnap = {
      ...curSnap,
      degraded: false,
      decisions: [{ id: 'dec-m1', title: 'Approve?' }],
    };
    hooks.renderBoard(curSnap);
    assertSyncedMood('waiting');

    // turbo
    curSnap = {
      ...curSnap,
      decisions: [],
      threads: [
        { threadId: 't-m1', localId: 'thr-1', title: 'A', bucket: 'working', archived: false },
        { threadId: 't-m2', localId: 'thr-2', title: 'B', bucket: 'working', archived: false },
      ],
    };
    hooks.renderBoard(curSnap);
    assertSyncedMood('turbo');

    // working
    curSnap = {
      ...curSnap,
      threads: [
        { threadId: 't-m1', localId: 'thr-1', title: 'A', bucket: 'working', archived: false },
      ],
    };
    hooks.renderBoard(curSnap);
    assertSyncedMood('working');

    // ready
    curSnap = {
      ...curSnap,
      threads: [
        { threadId: 't-m1', localId: 'thr-1', title: 'A', bucket: 'idle', runState: 'RUN_STATE_IDLE', archived: false },
      ],
    };
    hooks.renderBoard(curSnap);
    assertSyncedMood('ready');

    // idle
    curSnap = {
      ...curSnap,
      threads: [],
    };
    hooks.renderBoard(curSnap);
    assertSyncedMood('idle');

    // Cache hit repairs manually cleared outer data-mood without rewriting companion DOM
    const writesBefore = gcEl._innerHTMLWrites;
    delete goalCard.dataset.mood;
    assert.equal(goalCard.getAttribute('data-mood'), null);
    hooks.renderBoard(curSnap);
    assert.equal(gcEl._innerHTMLWrites, writesBefore);
    assertSyncedMood('idle');

    // resetGoalCompanionState clears outer data-mood cleanly
    hooks.resetGoalCompanionState();
    assert.equal(goalCard.dataset.mood, undefined);
    assert.equal(goalCard.getAttribute('data-mood'), null);

    // Re-render to ready, then verify resetScopeOnWorkspaceChange also clears outer data-mood
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-m1', localId: 'thr-1', title: 'A', bucket: 'idle', archived: false }],
    };
    hooks.renderBoard(curSnap);
    assertSyncedMood('ready');
    assert.equal(hooks.resetScopeOnWorkspaceChange('/repo-card-mood-2'), true);
    assert.equal(goalCard.dataset.mood, undefined);
    assert.equal(goalCard.getAttribute('data-mood'), null);
  } finally {
    env.cleanup();
  }

  // 3. VM-sliced guard compatibility: syncGoalCardMood & resetGoalCompanionState work safely when elGoalCard global is absent
  const { doc: sliceDoc } = createMiniDom({ initialHtml: readLf(HTML_PATH) });
  const syncFnSrc = extractBalancedFn(app, 'syncGoalCardMood');
  const resetFnSrc = extractBalancedFn(app, 'resetGoalCompanionState');
  const clearDomSrc = extractBalancedFn(app, 'clearGoalCompanionTransientDom');
  const clearPokeSrc = extractBalancedFn(app, 'clearGoalCompanionPokeTimers');
  const clearTransSrc = extractBalancedFn(app, 'clearGoalCompanionTransitionTimers');
  const clearEnterSrc = extractBalancedFn(app, 'clearGoalCompanionEnterAnimBinding');
  const clearPokeAnimSrc = extractBalancedFn(app, 'clearGoalCompanionPokeAnimBinding');
  const clearPokeBurstSrc = extractBalancedFn(app, 'clearGoalCompanionPokeBurstBinding');
  const detachAnimSrc = extractBalancedFn(app, 'detachGoalCompanionAnimListener');
  const sliceCtx = vm.createContext({
    document: sliceDoc,
    clearTimeout,
  });
  vm.runInContext(
    `${detachAnimSrc}\n${clearPokeAnimSrc}\n${clearPokeBurstSrc}\n${clearEnterSrc}\n${clearPokeSrc}\n${clearTransSrc}\n${clearDomSrc}\n${syncFnSrc}\n${resetFnSrc}\nthis.syncGoalCardMood = syncGoalCardMood;\nthis.resetGoalCompanionState = resetGoalCompanionState;`,
    sliceCtx,
  );
  const slicedGoalCard = sliceDoc.getElementById('goal-card');
  sliceCtx.syncGoalCardMood('turbo');
  assert.equal(slicedGoalCard.dataset.mood, 'turbo');
  sliceCtx.resetGoalCompanionState();
  assert.equal(slicedGoalCard.dataset.mood, undefined);
  assert.equal(slicedGoalCard.getAttribute('data-mood'), null);
});

test('Issue #63 P0-1 & P1-3: renderGoalCompanion preserves orb compositor DOM identity across 2.2s polls & mood switches, skips text-only board mutation, and avoids offsetWidth reflow', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-keepalive',
    projectName: 'Keepalive',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-keepalive', title: '[Coordinator] Keepalive' },
    coordinatorLive: { state: 'working', activeTool: 'edit_file' },
    threads: [
      {
        threadId: 't-k1',
        localId: 'thr-1',
        title: 'Task Alpha',
        bucket: 'working',
        archived: false,
        activeTool: 'read_file',
        stepsProgress: { done: 1, total: 5 },
      },
    ],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');
    hooks.renderBoard(curSnap);

    const writesAtBoot = gcEl._innerHTMLWrites;
    assert.equal(writesAtBoot, 1);
    const btn0 = gcEl.querySelector('.gc-avatar-btn');
    const svg0 = gcEl.querySelector('.gc-svg-orb');
    const ring0 = gcEl.querySelector('.gc-orb-ring');
    const core0 = gcEl.querySelector('.gc-geo-core');
    const sym0 = gcEl.querySelector('.gc-orb-symbol');
    const segTrack0 = gcEl.querySelector('.gc-seg-track');
    const sdot0 = gcEl.querySelector('.sdot.run');
    assert.ok(btn0 && svg0 && ring0 && core0 && sym0 && segTrack0 && sdot0);

    // 1. Poll updating headline/subtext/progress/coordinatorLive (without pills structure change):
    //    DOM nodes must stay ===, _innerHTMLWrites stays 1, and markBoardDomMutated must NOT fire
    env.resetDomMutatedCount();
    curSnap = {
      ...curSnap,
      coordinatorLive: { state: 'working', activeTool: 'run_command' },
      threads: [
        {
          threadId: 't-k1',
          localId: 'thr-1',
          title: 'Task Alpha Renamed',
          bucket: 'working',
          archived: false,
          activeTool: 'run_command',
          stepsProgress: { done: 3, total: 5 },
        },
      ],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl._innerHTMLWrites, 1, 'poll update must patch slots in-place without rewriting #goal-companion innerHTML');
    assert.equal(gcEl.querySelector('.gc-avatar-btn'), btn0);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
    assert.equal(gcEl.querySelector('.gc-geo-core'), core0);
    assert.equal(gcEl.querySelector('.gc-orb-symbol'), sym0);
    assert.equal(gcEl.querySelector('.gc-seg-track'), segTrack0);
    assert.equal(gcEl.querySelector('.sdot.run'), sdot0);
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '60%');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Steps 3/5');
    assert.equal(env.getDomMutatedCount(), 0, 'text/progress-only companion patch must skip markBoardDomMutated');

    // 2. Mood switch across working -> ready -> waiting -> alert -> working on orb keeps .gc-svg-orb, .gc-orb-ring & .gc-geo-core ===
    for (const [patchSnap, expectedMood, expectedSymSnippet] of [
      [
        {
          ...curSnap,
          coordinatorLive: null,
          threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'Done', bucket: 'idle', archived: false, stepsProgress: { done: 5, total: 5 } }],
        },
        'ready',
        'M13.5 19l4 4 7-8',
      ],
      [
        {
          ...curSnap,
          coordinatorLive: null,
          threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'Wait', bucket: 'waiting', waitingReason: 'confirm', archived: false }],
        },
        'waiting',
        'M16 15q0-3 3-3t3 3q0 1.8-3 4v1.5',
      ],
      [
        {
          ...curSnap,
          degraded: true,
          coordinatorLive: null,
          threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'Err', bucket: 'waiting', waitingReason: 'error', archived: false }],
        },
        'alert',
        'M19 12.5v8',
      ],
      [
        {
          ...curSnap,
          degraded: false,
          coordinatorLive: { state: 'working', activeTool: 'edit_file' },
          threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'Back', bucket: 'working', archived: false, stepsProgress: { done: 4, total: 5 } }],
        },
        'working',
        '<circle cx="19" cy="19" r="3.2" fill="currentColor"',
      ],
    ]) {
      curSnap = patchSnap;
      hooks.renderGoalCompanion(curSnap);
      assert.equal(gcEl.getAttribute('data-mood'), expectedMood);
      assert.equal(svg0.getAttribute('data-mood'), expectedMood);
      assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
      assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
      assert.equal(gcEl.querySelector('.gc-geo-core'), core0);
      assert.equal(gcEl.querySelector('.gc-orb-symbol'), sym0);
      assert.ok(sym0.innerHTML.includes(expectedSymSnippet), `mood=${expectedMood} must update center symbol in-place`);
    }

    // 3. Adding/removing .gc-pills updates pills cleanly and DOES trigger markBoardDomMutated for height change
    env.resetDomMutatedCount();
    curSnap = {
      ...curSnap,
      currentBranch: '',
      coordinatorLive: null,
      decisions: [],
      threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'IdleDone', bucket: 'idle', archived: false, stepsProgress: { done: 5, total: 5 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(Boolean(gcEl.querySelector('.gc-pills')), false);
    assert.ok(env.getDomMutatedCount() > 0, 'removing all .gc-pills changes card height and should markBoardDomMutated');

    env.resetDomMutatedCount();
    curSnap = {
      ...curSnap,
      decisions: [{ decisionId: 'dec-1', title: 'Approve', threadId: 't-k1', status: 'pending' }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.ok(gcEl.querySelector('.gc-pill.is-decisions'));
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
    assert.ok(env.getDomMutatedCount() > 0, 'adding .gc-pills row changes card height and should markBoardDomMutated');

    env.resetDomMutatedCount();
    curSnap = { ...curSnap, decisions: [] };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(Boolean(gcEl.querySelector('.gc-pills')), false);
    assert.ok(env.getDomMutatedCount() > 0, 'removing .gc-pills row changes card height and should markBoardDomMutated');

    curSnap = {
      ...curSnap,
      currentBranch: 'dev',
      coordinatorLive: { state: 'working', activeTool: 'edit_file' },
      threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'Run', bucket: 'working', archived: false, stepsProgress: { done: 4, total: 5 } }],
    };
    hooks.renderGoalCompanion(curSnap);

    // 4. Same-skin mood preservation for pixel / geo / fluid / pulse / bot, while skin switch rebuilds avatar inside existing btn0
    for (const skin of ['pixel', 'geo', 'fluid', 'pulse', 'bot']) {
      hooks.handleGoalCompanionAction('cycle-skin');
      const curSvg = gcEl.querySelector(`.gc-svg[data-skin="${skin}"]`);
      assert.ok(curSvg, `Expected .gc-svg[data-skin="${skin}"]`);
      const extraKeepNode =
        skin === 'geo'
          ? curSvg.querySelector('.gc-geo-core')
          : skin === 'fluid'
            ? curSvg.querySelector('.gc-fluid-blob')
            : null;
      curSnap = {
        ...curSnap,
        coordinatorLive: null,
        threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'Wait', bucket: 'waiting', waitingReason: 'confirm', archived: false }],
      };
      hooks.renderGoalCompanion(curSnap);
      assert.equal(gcEl.querySelector(`.gc-svg[data-skin="${skin}"]`), curSvg, `${skin} root .gc-svg must survive mood change`);
      if (extraKeepNode) {
        const sel = skin === 'geo' ? '.gc-geo-core' : '.gc-fluid-blob';
        assert.equal(curSvg.querySelector(sel), extraKeepNode, `${skin} ${sel} must survive mood change`);
      }
      curSnap = {
        ...curSnap,
        coordinatorLive: { state: 'working', activeTool: 'edit_file' },
        threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'Run', bucket: 'working', archived: false }],
      };
      hooks.renderGoalCompanion(curSnap);
    }

    // 5. No offsetWidth read on poke / rapid combo re-poke / ready transition
    Object.defineProperty(btn0, 'offsetWidth', {
      configurable: true,
      get() {
        throw new Error('Forbidden forced reflow read on avatarBtn.offsetWidth');
      },
    });
    Object.defineProperty(gcEl, 'offsetWidth', {
      configurable: true,
      get() {
        throw new Error('Forbidden forced reflow read on gcEl.offsetWidth');
      },
    });
    hooks.triggerGoalCompanionPoke();
    assert.equal(btn0.classList.contains('is-poked'), true);
    hooks.triggerGoalCompanionPoke();
    assert.equal(btn0.classList.contains('is-poked'), true);
    curSnap = {
      ...curSnap,
      coordinatorLive: null,
      threads: [{ threadId: 't-k1', localId: 'thr-1', title: 'Ready', bucket: 'idle', archived: false, stepsProgress: { done: 5, total: 5 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), true);
  } finally {
    env.cleanup();
  }
});

test('Issue #63 P1-3: MutationObserver(syncThemeScheme) skips pt-anim-paused/pt-all-idle/pt-motion-* class changes and reacts to real host theme changes', () => {
  const app = readLf(APP_JS_PATH);
  const { doc, docEl } = createMiniDom({ initialHtml: '<!doctype html><html><body></body></html>' });
  let spanProbeCount = 0;
  let computedStyleCount = 0;
  let currentColor = 'rgb(19, 20, 22)';
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    if (String(tag).toLowerCase() === 'span') spanProbeCount += 1;
    return origCreateElement(tag);
  };

  let observerCb = null;
  class SpyMutationObserver {
    constructor(cb) {
      observerCb = cb;
    }
    observe() {}
    disconnect() {}
  }

  const syncThemeSlice = sliceBetween(
    app,
    '  // ---------- Host Theme Sync (Dark / Light, matching Swarm probe) ----------',
    '\n  function setLiveStatus(',
  );
  const windowListeners = new Map();
  const ctx = vm.createContext({
    document: doc,
    window: {
      addEventListener(type, fn) {
        windowListeners.set(type, fn);
      },
    },
    MutationObserver: SpyMutationObserver,
    getComputedStyle: () => {
      computedStyleCount += 1;
      return { color: currentColor };
    },
    setTimeout,
  });
  vm.runInContext(
    `${syncThemeSlice}\nthis.syncThemeScheme = syncThemeScheme;`,
    ctx,
  );

  // Initial boot call probed once and set dark
  assert.equal(spanProbeCount, 1);
  assert.equal(computedStyleCount, 1);
  assert.equal(docEl.dataset.theme, 'dark');
  assert.equal(typeof observerCb, 'function');

  // Plugin-managed classes must NOT trigger any probe or getComputedStyle
  docEl.classList.add('pt-anim-paused');
  observerCb([{ attributeName: 'class' }]);
  docEl.classList.add('pt-all-idle');
  observerCb([{ attributeName: 'class' }]);
  docEl.classList.add('pt-motion-soft');
  observerCb([{ attributeName: 'class' }]);
  docEl.classList.remove('pt-anim-paused', 'pt-all-idle', 'pt-motion-soft');
  observerCb([{ attributeName: 'class' }]);
  assert.equal(spanProbeCount, 1, 'plugin-managed class toggles must not probe theme');
  assert.equal(computedStyleCount, 1);

  // Real host class change (e.g. vscode-light) or style change MUST probe and update data-theme
  currentColor = 'rgb(255, 255, 255)';
  docEl.classList.add('vscode-light');
  observerCb([{ attributeName: 'class' }]);
  assert.equal(spanProbeCount, 2);
  assert.equal(computedStyleCount, 2);
  assert.equal(docEl.dataset.theme, 'light');

  // Toggling pt-anim-paused on top of light theme still skips probe
  docEl.classList.add('pt-anim-paused');
  observerCb([{ attributeName: 'class' }]);
  assert.equal(spanProbeCount, 2);
  assert.equal(computedStyleCount, 2);

  // Host inline style mutation MUST probe and switch back to dark
  currentColor = 'rgb(19, 20, 22)';
  docEl.setAttribute('style', '--background:#131416');
  observerCb([{ attributeName: 'style' }]);
  assert.equal(spanProbeCount, 3);
  assert.equal(computedStyleCount, 3);
  assert.equal(docEl.dataset.theme, 'dark');
});

test('tsk-027 P2-4: syncThemeScheme does NOT poison lastThemeProbeSignature when color parsing fails (nums.length < 3)', () => {
  const app = readLf(APP_JS_PATH);
  const { doc, docEl } = createMiniDom({ initialHtml: '<!doctype html><html><body></body></html>' });
  let currentColor = 'transparent';
  let probeCount = 0;
  let observerCb = null;

  const syncThemeSlice = sliceBetween(
    app,
    '  // ---------- Host Theme Sync (Dark / Light, matching Swarm probe) ----------',
    '\n  function setLiveStatus(',
  );
  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {} },
    MutationObserver: class {
      constructor(cb) {
        observerCb = cb;
      }
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => {
      probeCount += 1;
      return { color: currentColor };
    },
    setTimeout,
  });
  vm.runInContext(
    `${syncThemeSlice}\nthis.syncThemeScheme = syncThemeScheme;`,
    ctx,
  );

  // Boot probe failed to parse ('transparent' -> nums.length < 3)
  assert.equal(probeCount, 1);
  assert.equal(docEl.dataset.theme, undefined);

  // Subsequent non-forced syncThemeScheme / class observer MUST retry because signature was NOT saved
  currentColor = 'rgb(255, 255, 255)';
  assert.equal(ctx.syncThemeScheme({ force: false }), true);
  assert.equal(probeCount, 2);
  assert.equal(docEl.dataset.theme, 'light');

  // Once a valid probe succeeds, plugin-managed class toggle skips re-probing
  docEl.classList.add('pt-anim-paused');
  observerCb([{ attributeName: 'class' }]);
  assert.equal(probeCount, 2);
});

test('tsk-027 P2-5: fake async double-frame rAF queue covers triggerGoalCompanionPoke & applyGoalCompanionOneShotFeedback (token invalidation, cancelAnimationFrame, single animationend)', async () => {
  const makeSnap = (mood = 'working') => ({
    ok: true,
    scopeKey: '/repo-raf',
    projectName: 'RafDemo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-raf', title: '[Coordinator] RafDemo' },
    coordinatorLive: mood === 'working' ? { state: 'working', activeTool: 'edit_file' } : null,
    threads: [
      {
        threadId: 't-r1',
        localId: 'thr-1',
        title: 'Task Raf',
        bucket: mood === 'working' ? 'working' : 'idle',
        archived: false,
        stepsProgress: { done: mood === 'ready' ? 5 : 2, total: 5 },
      },
    ],
    decisions: [],
    tasks: [],
  });

  // Part A: Async double-frame rAF queue with real cancelAnimationFrame
  let curSnap = makeSnap('working');
  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap, rafMode: 'queue' });
  try {
    const { doc, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');
    hooks.renderBoard(curSnap);
    const btn0 = gcEl.querySelector('.gc-avatar-btn');
    const countAnimListeners = () =>
      btn0._listeners.filter((l) => l.type === 'animationend').length;

    // 1. Poke #1 attaches synchronously with 1 animationend listener; Poke #2 uses 2-frame rAF
    hooks.triggerGoalCompanionPoke();
    assert.equal(btn0.classList.contains('is-poked'), true);
    assert.equal(countAnimListeners(), 1);
    assert.equal(env.getRafQueueSize(), 0);

    hooks.triggerGoalCompanionPoke();
    assert.equal(btn0.classList.contains('is-poked'), false, 'Poke #2 must clear class before 2-frame rAF');
    assert.equal(countAnimListeners(), 0, 'Old animationend listener must be detached');
    assert.equal(env.getRafQueueSize(), 1);

    // Frame 1 queues Frame 2 without adding is-poked prematurely
    assert.equal(env.flushAnimationFrames(1), 1);
    assert.equal(btn0.classList.contains('is-poked'), false, 'Must wait for second rAF frame');
    assert.equal(env.getRafQueueSize(), 1);
    const pendingPokeFrame2Id = hooks.getGoalCompanionRafState().pokeRafId;
    assert.ok(pendingPokeFrame2Id > 0);

    // Frame 2 activates is-poked and binds exactly 1 animationend listener
    assert.equal(env.flushAnimationFrames(1), 1);
    assert.equal(btn0.classList.contains('is-poked'), true);
    assert.equal(countAnimListeners(), 1);
    assert.equal(env.getRafQueueSize(), 0);
    btn0.dispatchEvent({ type: 'animationend', animationName: 'ptGoalCompanionPoke' });
    assert.equal(btn0.classList.contains('is-poked'), false);
    assert.equal(countAnimListeners(), 0);

    // 2. Rapid interruption mid-rAF cancels Frame 2 via cancelAnimationFrame and prevents duplicate listeners
    hooks.triggerGoalCompanionPoke();
    assert.equal(btn0.classList.contains('is-poked'), true);
    hooks.triggerGoalCompanionPoke();
    assert.equal(env.flushAnimationFrames(1), 1);
    const cancelledPokeFrame2Id = hooks.getGoalCompanionRafState().pokeRafId;
    const prevPokeToken = hooks.getGoalCompanionRafState().pokeRafToken;
    hooks.triggerGoalCompanionPoke();
    assert.ok(
      env.getRafCancelledIds().includes(cancelledPokeFrame2Id),
      'Rapid poke must cancel pending Frame 2 via cancelAnimationFrame',
    );
    assert.notEqual(hooks.getGoalCompanionRafState().pokeRafToken, prevPokeToken);
    assert.equal(env.getRafQueueSize(), 0);
    assert.equal(btn0.classList.contains('is-poked'), true);
    assert.equal(countAnimListeners(), 1);
    assert.equal(env.flushAnimationFrames(4), 0);
    assert.equal(countAnimListeners(), 1);
    btn0.dispatchEvent({ type: 'animationend', animationName: 'ptGoalCompanionPoke' });
    assert.equal(countAnimListeners(), 0);

    // 3. applyGoalCompanionOneShotFeedback double-frame rAF for gc-enter-ready & mid-rAF cancellation
    hooks.applyGoalCompanionOneShotFeedback(gcEl, { enterReady: true });
    assert.equal(gcEl.classList.contains('gc-enter-ready'), true);
    assert.equal(countAnimListeners(), 1);

    hooks.applyGoalCompanionOneShotFeedback(gcEl, { enterReady: true });
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);
    assert.equal(countAnimListeners(), 0);
    assert.equal(env.getRafQueueSize(), 1);

    assert.equal(env.flushAnimationFrames(1), 1);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);
    assert.equal(env.getRafQueueSize(), 1);

    assert.equal(env.flushAnimationFrames(1), 1);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), true);
    assert.equal(countAnimListeners(), 1);

    // Re-trigger while active, advance 1 frame, then interrupt with enterAlert
    hooks.applyGoalCompanionOneShotFeedback(gcEl, { enterReady: true });
    assert.equal(env.flushAnimationFrames(1), 1);
    const cancelledEnterId = hooks.getGoalCompanionRafState().enterRafId;
    const prevEnterToken = hooks.getGoalCompanionRafState().enterRafToken;
    hooks.applyGoalCompanionOneShotFeedback(gcEl, { enterAlert: true });
    assert.ok(env.getRafCancelledIds().includes(cancelledEnterId));
    assert.notEqual(hooks.getGoalCompanionRafState().enterRafToken, prevEnterToken);
    assert.equal(env.getRafQueueSize(), 0);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);
    assert.equal(gcEl.classList.contains('gc-enter-alert'), true);
    assert.equal(countAnimListeners(), 1);
    btn0.dispatchEvent({ type: 'animationend', animationName: 'ptGcEnterAlert' });
    assert.equal(gcEl.classList.contains('gc-enter-alert'), false);
    assert.equal(countAnimListeners(), 0);

    // 4. Mood switch away from ready cancels pending double-frame rAF before Frame 2 fires
    curSnap = makeSnap('ready');
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.classList.contains('gc-enter-ready'), true);
    hooks.applyGoalCompanionOneShotFeedback(gcEl, { enterReady: true });
    assert.equal(env.flushAnimationFrames(1), 1);
    const moodExitCancelId = hooks.getGoalCompanionRafState().enterRafId;
    curSnap = makeSnap('working');
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.ok(env.getRafCancelledIds().includes(moodExitCancelId));
    assert.equal(env.getRafQueueSize(), 0);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false);
  } finally {
    env.cleanup();
  }

  // Part B: Stale token invalidation even when cancelAnimationFrame does NOT prevent an already-queued callback
  const staleSnap = makeSnap('working');
  const envStale = await bootGoalCompanionSandbox({
    getSnap: () => staleSnap,
    rafMode: 'queue',
    ignoreCancelRaf: true,
  });
  try {
    const { doc, hooks } = envStale;
    const gcEl = doc.getElementById('goal-companion');
    hooks.renderBoard(staleSnap);
    const btn0 = gcEl.querySelector('.gc-avatar-btn');
    const countAnimListeners = () =>
      btn0._listeners.filter((l) => l.type === 'animationend').length;

    // Stale poke token ignored after setMotionPreference('off') / clearGoalCompanionTransientAnimations
    hooks.triggerGoalCompanionPoke();
    hooks.triggerGoalCompanionPoke();
    assert.equal(envStale.flushAnimationFrames(1), 1);
    hooks.setMotionPreference('off');
    assert.equal(envStale.flushAnimationFrames(2), 1);
    assert.equal(btn0.classList.contains('is-poked'), false, 'Stale poke rAF token must be discarded');
    assert.equal(countAnimListeners(), 0);

    // Restore normal motion, verify stale enterReady token is discarded after enterAlert bumps token
    hooks.setMotionPreference('normal');
    hooks.applyGoalCompanionOneShotFeedback(gcEl, { enterReady: true });
    hooks.applyGoalCompanionOneShotFeedback(gcEl, { enterReady: true });
    assert.equal(envStale.flushAnimationFrames(1), 1);
    hooks.applyGoalCompanionOneShotFeedback(gcEl, { enterAlert: true });
    assert.equal(envStale.flushAnimationFrames(2), 1);
    assert.equal(gcEl.classList.contains('gc-enter-ready'), false, 'Stale enter rAF token must not revive gc-enter-ready');
    assert.equal(gcEl.classList.contains('gc-enter-alert'), true);
    assert.equal(countAnimListeners(), 1, 'Stale enter callback must not add duplicate animationend listener');
  } finally {
    envStale.cleanup();
  }
});

test('thr-491: 1:1 dynamic segment count (1..16 exact vs >16/0 fallback), zero SVG rebuild on segCount change, and zero false .is-just-filled', async () => {
  const segClasses = (gcEl) =>
    [...gcEl.querySelectorAll('.gc-seg')].map((seg) => ({
      idx: seg.getAttribute('data-seg-idx'),
      filled: seg.classList.contains('is-filled'),
      active: seg.classList.contains('is-active'),
      justFilled: seg.classList.contains('is-just-filled'),
    }));

  let curSnap = {
    ok: true,
    scopeKey: '/repo-dyn-seg',
    projectName: 'DynSeg',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-dyn-seg', title: '[Coordinator] DynSeg' },
    coordinatorLive: {
      isRunning: true,
      status: 'RUN_STATE_RUNNING',
      currentStepTitle: 'Step 2',
      stepsDone: 1,
      stepsTotal: 5,
      stepsPercent: 20,
    },
    threads: [],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks, advanceTimers } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. total = 5, done = 1 (working / Coord 1/5): 5 exact segments, idx 0 .is-filled, idx 1 .is-active, idx 2..4 empty
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '20%');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Coord 1/5');
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-seg-count'), '5');
    assert.deepEqual(segClasses(gcEl), [
      { idx: '0', filled: true, active: false, justFilled: false },
      { idx: '1', filled: false, active: true, justFilled: false },
      { idx: '2', filled: false, active: false, justFilled: false },
      { idx: '3', filled: false, active: false, justFilled: false },
      { idx: '4', filled: false, active: false, justFilled: false },
    ]);

    const writes0 = gcEl._innerHTMLWrites;
    const btn0 = gcEl.querySelector('.gc-avatar-btn');
    const svg0 = gcEl.querySelector('.gc-svg-orb');
    const ring0 = gcEl.querySelector('.gc-orb-ring');
    const core0 = gcEl.querySelector('.gc-geo-core');
    const segTrack0 = gcEl.querySelector('.gc-seg-track');
    const seg0Node = gcEl.querySelectorAll('.gc-seg')[0];
    assert.ok(btn0 && svg0 && ring0 && core0 && segTrack0 && seg0Node);

    // 2. Same segCount (5 -> 5) real advance (1/5 -> 3/5): zero DOM add/remove, idx 1..2 .is-just-filled
    curSnap = {
      ...curSnap,
      coordinatorLive: {
        isRunning: true,
        status: 'RUN_STATE_RUNNING',
        currentStepTitle: 'Step 4',
        stepsDone: 3,
        stepsTotal: 5,
        stepsPercent: 60,
      },
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl._innerHTMLWrites, writes0);
    assert.equal(gcEl.querySelectorAll('.gc-seg')[0], seg0Node, 'identical segCount must reuse existing segment nodes');
    assert.deepEqual(segClasses(gcEl), [
      { idx: '0', filled: true, active: false, justFilled: false },
      { idx: '1', filled: true, active: false, justFilled: true },
      { idx: '2', filled: true, active: false, justFilled: true },
      { idx: '3', filled: false, active: true, justFilled: false },
      { idx: '4', filled: false, active: false, justFilled: false },
    ]);
    assert.ok(gcEl.querySelector('.gc-pct.is-boosted'));

    // 3. Dynamic switch while boost active (5 -> 7, even with same source and higher percent 60% -> 71%):
    //    must update .gc-seg count locally, keep SVG/ring/core/track/seg[0] ===, and clear .is-just-filled/.is-boosted without false replay
    const segs5BeforeExpand = [...gcEl.querySelectorAll('.gc-seg')];
    curSnap = {
      ...curSnap,
      coordinatorLive: {
        isRunning: true,
        status: 'RUN_STATE_RUNNING',
        currentStepTitle: 'Step 6 of 7',
        stepsDone: 5,
        stepsTotal: 7,
        stepsPercent: 71,
      },
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl._innerHTMLWrites, writes0, 'segCount change must NOT rewrite outer #goal-companion innerHTML');
    assert.equal(gcEl.querySelector('.gc-avatar-btn'), btn0);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
    assert.equal(gcEl.querySelector('.gc-geo-core'), core0);
    assert.equal(gcEl.querySelector('.gc-seg-track'), segTrack0);
    assert.equal(gcEl.querySelectorAll('.gc-seg')[0], seg0Node, '5 -> 7 expansion must preserve original seg[0] DOM identity');
    for (let i = 0; i < segs5BeforeExpand.length; i += 1) {
      assert.equal(gcEl.querySelectorAll('.gc-seg')[i], segs5BeforeExpand[i], `5 -> 7 expansion must reuse seg[${i}]`);
    }
    assert.equal(gcEl.querySelector('.gc-pct.is-boosted'), null);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 7);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);

    // Also test Tasks 4/7 (idle -> 4 filled, 0 active; turbo -> 4 filled, idx 4 active)
    curSnap = {
      ...curSnap,
      coordinatorLive: null,
      threads: [],
      tasks: [{ taskKey: 'tsk-7', status: 'active', roadmapSummary: { done: 4, total: 7 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'idle');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 7);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 4);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 0);

    // 4. Dynamic sequence 7 -> 16 -> 5 -> 7 -> 16 preserves SVG & ring identity
    // 7 -> 16 (exact 16 steps, done = 16 -> all 16 filled, 0 active)
    curSnap = {
      ...curSnap,
      coordinatorLive: null,
      threads: [{ threadId: 't-16', localId: 'thr-16', bucket: 'working', archived: false, stepsProgress: { done: 16, total: 16 } }],
      tasks: [],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 0);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);

    // 16 -> 5
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-5', localId: 'thr-5', bucket: 'working', archived: false, stepsProgress: { done: 5, total: 5 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 0);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);

    // 5 -> 7
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-7', localId: 'thr-7', bucket: 'working', archived: false, stepsProgress: { done: 4, total: 7 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 7);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 4);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);

    // 7 -> 16 (total = 16, done = 5)
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-16b', localId: 'thr-16b', bucket: 'working', archived: false, stepsProgress: { done: 5, total: 16 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
    assert.equal(gcEl.querySelector('.gc-geo-core'), core0);
    assert.equal(gcEl._innerHTMLWrites, writes0);

    // 5. Exact 16 -> Ratio 16 (total = 17 & total = 30): falls back to 16 segments & never triggers false .is-just-filled across exact<->ratio switch
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-17', localId: 'thr-17', bucket: 'working', archived: false, stepsProgress: { done: 8, total: 17 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '47%');
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 8);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);

    curSnap = {
      ...curSnap,
      threads: [],
      tasks: [{ taskKey: 'tsk-30', status: 'active', roadmapSummary: { done: 28, total: 30 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '93%');
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 15);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 0);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);

    // 6. total = 1, done = 0 (working -> 1 seg active, idle -> 1 seg empty) and total = 1, done = 1 -> 1 seg filled
    curSnap = {
      ...curSnap,
      tasks: [],
      threads: [{ threadId: 't-1a', localId: 'thr-1a', bucket: 'working', archived: false, stepsProgress: { done: 0, total: 1 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.deepEqual(segClasses(gcEl), [{ idx: '0', filled: false, active: true, justFilled: false }]);

    curSnap = {
      ...curSnap,
      threads: [],
      tasks: [{ taskKey: 'tsk-1b', status: 'active', roadmapSummary: { done: 0, total: 1 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.deepEqual(segClasses(gcEl), [{ idx: '0', filled: false, active: false, justFilled: false }]);

    curSnap = {
      ...curSnap,
      tasks: [{ taskKey: 'tsk-1b', status: 'active', roadmapSummary: { done: 1, total: 1 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.deepEqual(segClasses(gcEl), [{ idx: '0', filled: true, active: false, justFilled: true }]);
    advanceTimers(650);
    assert.deepEqual(segClasses(gcEl), [{ idx: '0', filled: true, active: false, justFilled: false }]);

    // 7. total = 0 fallback (idle -> 16 empty, tracking -> 16 with idx 0 active) & ready fallback (16 filled)
    curSnap = { ...curSnap, tasks: [], threads: [] };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 0);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 0);

    curSnap = { ...curSnap, coordinatorLive: { isRunning: true } };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 0);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);

    curSnap = {
      ...curSnap,
      coordinatorLive: null,
      threads: [{ threadId: 't-ready-fallback', localId: 'thr-rf', bucket: 'idle', archived: false }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 0);

    // 8. applyGoalCompanionOneShotFeedback clamps oversized justFilledCount safely against active segCount (5 segs -> 600 + 4*28 = 712ms, not 600 + 98*28 = 3344ms)
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-5b', localId: 'thr-5b', bucket: 'working', archived: false, stepsProgress: { done: 1, total: 5 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    curSnap = {
      ...curSnap,
      threads: [{ threadId: 't-5b', localId: 'thr-5b', bucket: 'working', archived: false, stepsProgress: { done: 3, total: 5 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 2);
    assert.ok(gcEl.querySelector('.gc-pct.is-boosted'));

    hooks.applyGoalCompanionOneShotFeedback(gcEl, { progressBoost: true, justFilledCount: 99 });
    // At 700ms (> 628ms 2-seg fallback, < 712ms clamped 5-seg fallback), .is-just-filled must still be alive
    advanceTimers(700);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 2, 'clamped 5-seg stagger timeout must stay active before 712ms');
    assert.ok(gcEl.querySelector('.gc-pct.is-boosted'));
    // Advancing past 600 + 4 * 28 = 712ms (well below unclamped 3344ms) clears .is-just-filled & .is-boosted
    advanceTimers(15);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0, 'clamped stagger timeout (600 + 4*28ms) must clear .is-just-filled');
    assert.equal(gcEl.querySelector('.gc-pct.is-boosted'), null);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 5);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
    assert.equal(gcEl._innerHTMLWrites, writes0);
  } finally {
    env.cleanup();
  }
});

test('thr-492 P2-2: syncGoalCompanionSegTrackNodes innerHTML fallback branch handles missing appendChild/remove safely', async () => {
  const { doc } = createMiniDom();
  const backingTrack = doc.createElement('div');
  backingTrack.className = 'gc-seg-track';
  backingTrack.innerHTML = '<span class="gc-seg" data-seg-idx="0"></span><span class="gc-seg" data-seg-idx="1"></span><span class="gc-seg" data-seg-idx="2"></span>';

  let trackHtmlWrites = 0;
  const trackStub = {
    querySelectorAll(sel) {
      return backingTrack.querySelectorAll(sel).map((el) => ({
        getAttribute: (k) => el.getAttribute(k),
        setAttribute: (k, v) => el.setAttribute(k, v),
        classList: el.classList,
        style: el.style,
      }));
    },
    get innerHTML() {
      return backingTrack.innerHTML;
    },
    set innerHTML(val) {
      trackHtmlWrites += 1;
      backingTrack.innerHTML = val;
    },
  };

  const env = await bootGoalCompanionSandbox({
    getSnap: () => ({
      ok: true,
      scopeKey: '/repo-seg-fallback',
      projectName: 'SegFallback',
      coordinator: { conversationId: 'conv-seg-fb', title: '[Coordinator] SegFallback' },
      coordinatorLive: { isRunning: true, status: 'RUN_STATE_RUNNING', stepsDone: 2, stepsTotal: 5, stepsPercent: 40 },
      threads: [],
      decisions: [],
      tasks: [],
    }),
  });
  try {
    const { hooks } = env;
    // 1. Direct fallback when appendChild is unavailable (3 -> 7)
    const growRes = hooks.syncGoalCompanionSegTrackNodes(trackStub, 7);
    assert.ok(growRes);
    assert.equal(growRes.countChanged, true);
    assert.equal(growRes.segEls.length, 7);
    assert.equal(trackHtmlWrites, 1);
    assert.equal(backingTrack.querySelectorAll('.gc-seg').length, 7);
    assert.equal(backingTrack.querySelectorAll('.gc-seg')[6].getAttribute('data-seg-idx'), '6');

    // 2. Direct fallback when remove/removeChild are unavailable (7 -> 4)
    const shrinkRes = hooks.syncGoalCompanionSegTrackNodes(trackStub, 4);
    assert.ok(shrinkRes);
    assert.equal(shrinkRes.countChanged, true);
    assert.equal(shrinkRes.segEls.length, 4);
    assert.equal(trackHtmlWrites, 2);
    assert.equal(backingTrack.querySelectorAll('.gc-seg').length, 4);
    assert.equal(backingTrack.querySelectorAll('.gc-seg')[3].getAttribute('data-seg-idx'), '3');

    // 3. End-to-end inside renderGoalCompanion: fallback updates .gc-seg-track locally without outer #goal-companion innerHTML rewrite
    const gcEl = env.doc.getElementById('goal-companion');
    const writes0 = gcEl._innerHTMLWrites;
    const svg0 = gcEl.querySelector('.gc-svg-orb');
    const ring0 = gcEl.querySelector('.gc-orb-ring');
    const segTrackEl = gcEl.querySelector('.gc-seg-track');
    let segTrackLocalWrites = 0;
    const htmlProtoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(segTrackEl), 'innerHTML');
    Object.defineProperty(segTrackEl, 'innerHTML', {
      configurable: true,
      get() {
        return htmlProtoDesc.get.call(this);
      },
      set(val) {
        segTrackLocalWrites += 1;
        return htmlProtoDesc.set.call(this, val);
      },
    });
    const origCreateElement = env.doc.createElement;
    env.doc.createElement = undefined;
    try {
      hooks.renderGoalCompanion({
        ok: true,
        scopeKey: '/repo-seg-fallback',
        projectName: 'SegFallback',
        coordinator: { conversationId: 'conv-seg-fb', title: '[Coordinator] SegFallback' },
        coordinatorLive: { isRunning: true, status: 'RUN_STATE_RUNNING', stepsDone: 4, stepsTotal: 7, stepsPercent: 57 },
        threads: [],
        decisions: [],
        tasks: [],
      });
    } finally {
      env.doc.createElement = origCreateElement;
      delete segTrackEl.innerHTML;
    }
    assert.equal(segTrackLocalWrites, 1, 'fallback branch must rewrite only .gc-seg-track innerHTML');
    assert.equal(gcEl._innerHTMLWrites, writes0);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 7);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 4);
  } finally {
    env.cleanup();
  }
});

test('thr-492 P2-3a: cross-source switch with identical segCount and rising percent (Coord 3/7 -> Todos 5/7 -> Steps 6/7) never plays .is-just-filled', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-cross-src',
    projectName: 'CrossSrc',
    coordinator: { conversationId: 'conv-cross-src', title: '[Coordinator] CrossSrc' },
    coordinatorLive: {
      isRunning: true,
      status: 'RUN_STATE_RUNNING',
      currentStepTitle: 'Step 4',
      stepsDone: 3,
      stepsTotal: 7,
      stepsPercent: 43,
    },
    threads: [],
    decisions: [],
    tasks: [],
  };
  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');
    const svg0 = gcEl.querySelector('.gc-svg-orb');
    const ring0 = gcEl.querySelector('.gc-orb-ring');
    const seg0Node = gcEl.querySelectorAll('.gc-seg')[0];

    // Baseline: Coord 3/7 (coordinator source, 7 exact segments, 43%)
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'coordinator');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Coord 3/7');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '43%');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 7);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 3);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);
    assert.equal(Boolean(gcEl.querySelector('.gc-pct.is-boosted')), false);

    // Cross-source switch with SAME segCount (7 -> 7) and HIGHER percent (43% -> 71%): Coord 3/7 -> Todos 5/7
    curSnap = {
      ...curSnap,
      coordinatorLive: null,
      threads: [],
      tasks: [{ taskKey: 'tsk-cross-7', status: 'active', roadmapSummary: { done: 5, total: 7 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'tasks');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Todos 5/7');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '71%');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 7);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0, 'Coord 3/7 -> Todos 5/7 cross-source switch must NOT play .is-just-filled');
    assert.equal(Boolean(gcEl.querySelector('.gc-pct.is-boosted')), false);
    assert.equal(gcEl.querySelectorAll('.gc-seg')[0], seg0Node);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);

    // Cross-source switch with SAME segCount (7 -> 7) and HIGHER percent (71% -> 86%): Todos 5/7 -> Steps 6/7
    curSnap = {
      ...curSnap,
      tasks: [],
      threads: [{ threadId: 't-cross-7', localId: 'thr-c7', bucket: 'working', archived: false, stepsProgress: { done: 6, total: 7 } }],
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'steps');
    assert.equal(gcEl.querySelector('.gc-prog-label').textContent.trim(), 'Steps 6/7');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '86%');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 7);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 6);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-active').length, 1);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0, 'Todos 5/7 -> Steps 6/7 cross-source switch must NOT play .is-just-filled');
    assert.equal(Boolean(gcEl.querySelector('.gc-pct.is-boosted')), false);
  } finally {
    env.cleanup();
  }
});

test('thr-492 P2-3b: buildGoalCompanionRatioProgress clamps done > total across exact, ratio, zero-total, and percentOverride inputs', async () => {
  const env = await bootGoalCompanionSandbox();
  try {
    const { buildGoalCompanionRatioProgress } = env.hooks;

    // 1. Exact mode (total <= 16) with done > total
    const exactOver = buildGoalCompanionRatioProgress({
      source: 'tasks',
      done: 9,
      total: 5,
      mood: 'working',
      label: 'Todos 9/5',
      primaryTaskKey: 'tsk-over',
    });
    assert.deepEqual({ ...exactOver }, {
      source: 'tasks',
      done: 5,
      total: 5,
      percent: 100,
      segCount: 5,
      isExact: true,
      filledCount: 5,
      activeSegmentIdx: -1,
      label: 'Todos 9/5',
      isReadyComplete: false,
      primaryTaskKey: 'tsk-over',
      primaryThreadId: '',
    });

    // 2. Ratio mode (total > 16) with done > total
    const ratioOver = buildGoalCompanionRatioProgress({
      source: 'steps',
      done: 35,
      total: 20,
      mood: 'turbo',
      label: 'Steps 35/20',
      primaryThreadId: 'thr-over',
    });
    assert.deepEqual({ ...ratioOver }, {
      source: 'steps',
      done: 20,
      total: 20,
      percent: 100,
      segCount: 16,
      isExact: false,
      filledCount: 16,
      activeSegmentIdx: -1,
      label: 'Steps 35/20',
      isReadyComplete: false,
      primaryTaskKey: '',
      primaryThreadId: 'thr-over',
    });

    // 3. Zero-total with positive done
    const zeroTotal = buildGoalCompanionRatioProgress({
      source: 'coordinator',
      done: 4,
      total: 0,
      mood: 'working',
      label: 'Coord 0/0',
    });
    assert.equal(zeroTotal.done, 0);
    assert.equal(zeroTotal.total, 0);
    assert.equal(zeroTotal.percent, 0);
    assert.equal(zeroTotal.segCount, 16);
    assert.equal(zeroTotal.isExact, false);
    assert.equal(zeroTotal.filledCount, 0);
    assert.equal(zeroTotal.activeSegmentIdx, 0);

    // 4. Oversized percentOverride + done > total
    const pctOver = buildGoalCompanionRatioProgress({
      source: 'coordinator',
      done: 12,
      total: 10,
      percentOverride: 145,
      mood: 'working',
      label: 'Coord 10/10',
    });
    assert.equal(pctOver.done, 10);
    assert.equal(pctOver.total, 10);
    assert.equal(pctOver.percent, 100);
    assert.equal(pctOver.filledCount, 10);
    assert.equal(pctOver.activeSegmentIdx, -1);
  } finally {
    env.cleanup();
  }
});

test('tsk-036 D1: buildGoalCompanionParallelTracks modeling, <2 hiding, mixed tasks+threads sorting, progress sources & zero-NaN', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-d1',
    projectName: 'DemoD1',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-d1', title: '[Coordinator] DemoD1' },
    threads: [
      { threadId: 't-solo', localId: 'thr-001', title: 'Solo work', bucket: 'working', archived: false, stepsProgress: { done: 2, total: 5 } },
    ],
    decisions: [],
    tasks: [],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. tracks.length === 1 (< 2) hides .gc-tracks completely
    assert.equal(hooks.buildGoalCompanionParallelTracks(curSnap).length, 1);
    assert.equal(gcEl.querySelector('.gc-tracks'), null);
    assert.equal(gcEl.querySelectorAll('.gc-track-row').length, 0);

    // 2. tracks.length === 0 (unbound / idle / completed-only / empty active task) hides .gc-tracks
    curSnap = {
      ...curSnap,
      threads: [
        { threadId: 't-idle', localId: 'thr-002', title: 'Idle ungrouped', bucket: 'idle', archived: false },
      ],
      tasks: [
        { taskKey: 'tsk-done', localId: 'tsk-001', title: 'Completed', status: 'completed', roadmapSummary: { done: 4, total: 4 } },
        { taskKey: 'tsk-empty', localId: 'tsk-002', title: 'Empty', status: 'active' },
        { taskKey: 'tsk-arch', localId: 'tsk-003', title: 'Archived', status: 'archived', roadmapSummary: { done: 1, total: 4 } },
      ],
    };
    hooks.renderBoard(curSnap);
    assert.equal(hooks.buildGoalCompanionParallelTracks(curSnap).length, 0);
    assert.equal(gcEl.querySelector('.gc-tracks'), null);

    // Unbound -> 0 tracks even with active tasks & running threads
    const unboundTracks = hooks.buildGoalCompanionParallelTracks({
      ...curSnap,
      coordinator: null,
      threads: [{ threadId: 't-u', localId: 'thr-009', title: 'U', bucket: 'working', archived: false }],
      tasks: [{ taskKey: 'tsk-u1', localId: 'tsk-004', title: 'Task U', status: 'active', roadmapSummary: { done: 1, total: 3 } }],
    });
    assert.equal(unboundTracks.length, 0);

    // 3. Mixed tasks (tsk-NNN) + ungrouped active threads (thr-NNN) + deterministic sorting + progress sources
    curSnap = {
      ok: true,
      scopeKey: '/repo-d1',
      projectName: 'DemoD1',
      currentBranch: 'feat/d1',
      coordinator: { conversationId: 'conv-d1', title: '[Coordinator] DemoD1' },
      tasks: [
        // Calm incomplete task (tier 3)
        {
          taskKey: 'tsk-10',
          localId: 'tsk-010',
          title: 'Calm Ten',
          status: 'active',
          roadmapSummary: { done: 2, total: 10, nextTodo: 'Check `lint`' },
        },
        // Blocked task with no threads/todos -> excluded; blocked with todos -> tier 2
        {
          taskKey: 'tsk-09',
          localId: 'tsk-009',
          title: 'Blocked Nine',
          status: 'blocked',
          roadmapSummary: { done: 1, total: 4 },
        },
        // Running task with 1 running thread & 1 idle thread -> task_steps uses single running thread (3/5)
        {
          taskKey: 'tsk-05',
          localId: 'tsk-005',
          title: 'Single Run Five',
          status: 'active',
        },
        // Turbo task with 2 running threads, no roadmap, no steps, 2 archived -> task_threads (2/4 = 50%, zero NaN)
        {
          taskKey: 'tsk-02',
          localId: 'tsk-002',
          title: 'Turbo Two',
          status: 'active',
          counts: { active: 2, archived: 2, total: 4 },
        },
        // Decision task (tier 0) with >16 todos -> ratio 16 segs
        {
          taskKey: 'tsk-15',
          localId: 'tsk-015',
          title: 'Decision Fifteen',
          status: 'active',
          roadmapSummary: { done: 10, total: 20 },
        },
        // Error task (tier 0) with 0 todos, 0 steps -> tracking fallback (0%, no NaN)
        {
          taskKey: 'tsk-03',
          localId: 'tsk-003',
          title: 'Error Three',
          status: 'active',
        },
        // Completed todos idle task (tier 4)
        {
          taskKey: 'tsk-01',
          localId: 'tsk-001',
          title: 'Done Todos One',
          status: 'active',
          roadmapSummary: { done: 3, total: 3 },
        },
      ],
      threads: [
        // Under tsk-05: 1 running + 1 idle
        {
          threadId: 't-5-run',
          localId: 'thr-105',
          title: 'Runner 5',
          bucket: 'working',
          archived: false,
          taskId: 'tsk-05',
          activeToolObj: { category: 'edit', target: 'app.js' },
          stepsProgress: { done: 3, total: 5 },
        },
        {
          threadId: 't-5-idle',
          localId: 'thr-106',
          title: 'Idle 5',
          bucket: 'idle',
          archived: false,
          taskId: 'tsk-05',
          stepsProgress: { done: 8, total: 8 },
        },
        // Under tsk-02: 2 running, 0 steps
        { threadId: 't-2-a', localId: 'thr-102', title: 'Turbo A', bucket: 'working', archived: false, taskId: 'tsk-02' },
        { threadId: 't-2-b', localId: 'thr-103', title: 'Turbo B', bucket: 'working', archived: false, taskId: 'tsk-02' },
        // Under tsk-03: stalled error thread, 0 steps
        {
          threadId: 't-3-err',
          localId: 'thr-104',
          title: 'Stalled 3',
          bucket: 'waiting',
          waitingReason: 'error',
          archived: false,
          taskId: 'tsk-03',
        },
        // Ungrouped running thread (tier 1) -> enters after task tier 1
        {
          threadId: 't-ug-run',
          localId: 'thr-201',
          title: 'Ungrouped Runner',
          bucket: 'working',
          archived: false,
          stepsProgress: { done: 4, total: 6 },
        },
        // Ungrouped idle thread (settled) -> must NOT enter tracks
        {
          threadId: 't-ug-idle',
          localId: 'thr-202',
          title: 'Ungrouped Settled',
          bucket: 'idle',
          archived: false,
        },
        // Thread belonging to an archived task & waiting -> enters as ungrouped thread track (tier 2)
        {
          threadId: 't-arch-wait',
          localId: 'thr-203',
          title: 'Archived-task Waiter',
          bucket: 'waiting',
          archived: false,
          taskId: 'tsk-archived-old',
        },
      ],
      decisions: [
        { id: 'dec-15', title: 'Approve schema D', taskId: 'tsk-15', status: 'pending' },
      ],
    };

    const tracks = hooks.buildGoalCompanionParallelTracks(curSnap);
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          tracks.map((tr) => [tr.trackKey, tr.status, tr.mood, tr.progress.source, tr.progress.percent]),
        ),
      ),
      [
        ['task:tsk-03', 'error', 'alert', 'tracking', 0],
        ['task:tsk-15', 'alert', 'waiting', 'task_todos', 50],
        ['task:tsk-02', 'turbo', 'turbo', 'task_threads', 50],
        ['task:tsk-05', 'working', 'working', 'task_steps', 60],
        ['thread:t-ug-run', 'working', 'working', 'steps', 67],
        ['task:tsk-09', 'alert', 'waiting', 'task_todos', 25],
        ['thread:t-arch-wait', 'alert', 'waiting', 'tracking', 0],
        ['task:tsk-10', 'calm', 'idle', 'task_todos', 20],
        ['task:tsk-01', 'ready', 'ready', 'task_todos', 100],
      ],
    );
    // Verify task_todos > 16 uses 16 ratio segs while task_steps single running thread uses exact 5 segs
    const track15 = tracks.find((tr) => tr.trackKey === 'task:tsk-15');
    assert.equal(track15.progress.segCount, 16);
    assert.equal(track15.progress.isExact, false);
    const track05 = tracks.find((tr) => tr.trackKey === 'task:tsk-05');
    assert.equal(track05.progress.segCount, 5);
    assert.equal(track05.progress.done, 3);
    assert.equal(track05.progress.total, 5);
    assert.equal(track05.progress.isExact, true);
    for (const tr of tracks) {
      assert.equal(Number.isNaN(tr.progress.percent), false);
    }

    // 2.2s poll changing volatile stepsDone within same rank does NOT shuffle track order
    const orderBefore = tracks.map((tr) => tr.trackKey);
    curSnap.threads.find((th) => th.threadId === 't-5-run').stepsProgress = { done: 4, total: 5 };
    const orderAfter = hooks.buildGoalCompanionParallelTracks(curSnap).map((tr) => tr.trackKey);
    assert.deepEqual([...orderAfter], [...orderBefore]);
  } finally {
    env.cleanup();
  }
});

test('tsk-036 D2: lock focus, 1:1 switching (headline/sub/mood/segs/pills/jumps), zero SVG rebuild, zero false .is-just-filled, & 2.2s poll lock stability', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-d2',
    projectName: 'DemoD2',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-d2', title: '[Coordinator] DemoD2' },
    tasks: [
      {
        taskKey: 'tsk-a',
        localId: 'tsk-015',
        title: 'Alpha Six Segs',
        status: 'active',
        roadmapSummary: { done: 3, total: 6, nextTodo: 'Step 4' },
      },
      {
        taskKey: 'tsk-b',
        localId: 'tsk-026',
        title: 'Beta Six Segs Higher',
        status: 'active',
        roadmapSummary: { done: 5, total: 6, nextTodo: 'Step 6' },
      },
      {
        taskKey: 'tsk-c',
        localId: 'tsk-034',
        title: 'Gamma Eight Segs',
        status: 'active',
        roadmapSummary: { done: 2, total: 8, nextTodo: 'Write CSS' },
      },
    ],
    threads: [
      {
        threadId: 't-a-run',
        localId: 'thr-101',
        title: 'Alpha Worker',
        bucket: 'working',
        archived: false,
        taskId: 'tsk-a',
        activeToolObj: { category: 'edit', target: 'alpha.js' },
      },
      {
        threadId: 't-c-merge',
        localId: 'thr-102',
        title: 'Gamma Ready',
        bucket: 'idle',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        taskId: 'tsk-c',
        branch: 'feat/gamma',
        worktreePath: '/wt/gamma',
        git: { exists: true, aheadCount: 2, dirtyCount: 0, merged: false },
      },
      {
        threadId: 't-ug',
        localId: 'thr-501',
        title: 'Ungrouped Live',
        bucket: 'working',
        archived: false,
        branch: 'feat/ug',
        stepsProgress: { done: 1, total: 5, currentTitle: 'Lint check' },
      },
    ],
    decisions: [
      { id: 'dec-b', title: 'Approve Beta rollout', taskId: 'tsk-b', status: 'pending' },
    ],
  };

  const env = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    extraCapabilities: ['coordinator_task_dossier'],
  });
  try {
    const { doc, hooks, toggleCalls, advanceTimers } = env;
    const gcEl = doc.getElementById('goal-companion');
    const goalCard = doc.getElementById('goal-card');

    // Initial render with >=2 tracks keeps global overview by default (no track locked/selected), while rendering .gc-tracks below
    const writes0 = gcEl._innerHTMLWrites;
    const svg0 = gcEl.querySelector('.gc-svg-orb');
    const ring0 = gcEl.querySelector('.gc-orb-ring');
    const core0 = gcEl.querySelector('.gc-geo-core');
    const segTrack0 = gcEl.querySelector('.gc-seg-track');
    assert.ok(svg0 && ring0 && core0 && segTrack0);

    const tracksEl = gcEl.querySelector('.gc-tracks');
    assert.ok(tracksEl);
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    assert.equal(gcEl.querySelectorAll('.gc-track-row.is-selected').length, 0);
    assert.equal(gcEl.getAttribute('data-mood'), 'waiting');
    assert.equal(goalCard.dataset.mood, 'waiting');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /1 decision/i);
    assert.equal(gcEl.querySelector('.gc-sub').textContent, 'Approve Beta rollout');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '50%');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);

    // 1. Click tsk-015 (working mood, 3/6 = 50%, 6 segs) -> locks selection, updates mood/copy/pills, ZERO SVG rebuild
    const rowA = gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-a"]');
    assert.ok(rowA);
    rowA.click();
    assert.equal(toggleCalls.length, 0, 'Clicking mini track must NOT bubble to jumpToCoordinator');
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-a');
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.equal(goalCard.dataset.mood, 'working');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /tsk-015 Alpha Six Segs/);
    assert.match(gcEl.querySelector('.gc-sub').textContent, /thr-101.*alpha\.js/);
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '50%');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 6);
    assert.equal(gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-a"]').getAttribute('aria-pressed'), 'true');
    assert.equal(gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-a"]').classList.contains('is-selected'), true);
    // Scoped pills for tsk-a: 1 running + branch dev (NO decisions from tsk-b, NO mergeable from tsk-c!)
    assert.equal(Boolean(gcEl.querySelector('.gc-pill.is-decisions')), false);
    assert.equal(Boolean(gcEl.querySelector('.gc-pill.is-running')), true);
    assert.equal(Boolean(gcEl.querySelector('.gc-pill.is-mergeable')), false);
    assert.equal(gcEl._innerHTMLWrites, writes0);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
    assert.equal(gcEl.querySelector('.gc-geo-core'), core0);

    // 2. Switch from tsk-a (3/6 = 50%, 6 segs, task_todos) -> tsk-b (5/6 = 83%, 6 segs, task_todos):
    //    IDENTICAL segCount & IDENTICAL progressSource & HIGHER percent, MUST NOT play .is-just-filled or .is-boosted!
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-b"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-b');
    assert.equal(gcEl.getAttribute('data-mood'), 'waiting');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '83%');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 6);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 5);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0, 'Track switch with identical segCount & higher % must NEVER false-play .is-just-filled');
    assert.equal(gcEl.querySelector('.gc-pct.is-boosted'), null);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);

    // Staying on locked tsk-b and advancing 5/6 -> 6/6 DOES play .is-just-filled + .is-boosted, AND 2.2s poll does NOT bounce back
    curSnap = {
      ...curSnap,
      tasks: curSnap.tasks.map((tk) =>
        tk.taskKey === 'tsk-b' ? { ...tk, roadmapSummary: { done: 6, total: 6 } } : tk,
      ),
      decisions: [], // tsk-b no longer tier 0, drops below tsk-a (working), yet lock must hold!
    };
    await hooks.refreshBoard(false);
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-b', '2.2s poll must NOT bounce locked track');
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '100%');
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 1);
    assert.ok(gcEl.querySelector('.gc-pct.is-boosted'));
    advanceTimers(700);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);

    // Locked tsk-b dropped to tier 4 yet stays visible in collapsed top-3 while tsk-c is folded behind +1 more
    const expandMoreBtn = gcEl.querySelector('.gc-tracks-more');
    assert.ok(expandMoreBtn);
    assert.ok(gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-b"]'));
    expandMoreBtn.click();

    // 3. Switch to tsk-c (6 -> 8 segs, ready mood, feat/gamma branch pill, mergeable pill) -> 8 exact segs, zero SVG rebuild, jump-focus opens View D dossier
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-c"]').click();
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 8);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-filled').length, 2);
    assert.equal(gcEl.querySelector('.gc-pill.is-branch').textContent.trim(), 'feat/gamma');
    assert.equal(Boolean(gcEl.querySelector('.gc-pill.is-mergeable')), true);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
    assert.equal(gcEl.querySelector('.gc-enter-ready'), null, 'Switching onto a ready track must NOT falsely play .gc-enter-ready');

    gcEl.querySelector('[data-companion-action="jump-focus"]').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hooks.getState().openDossierTaskKey, 'tsk-c');
    doc.getElementById('task-dossier-screen').hidden = true;
    doc.getElementById('board-screen').hidden = false;

    // 4. Switch to ungrouped thread track thr-501 (8 -> 5 segs) -> jump-focus opens View B thread drawer
    gcEl.querySelector('.gc-track-row[data-track-key="thread:t-ug"]').click();
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 5);
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '20%');
    assert.equal(gcEl.querySelector('.gc-pill.is-branch').textContent.trim(), 'feat/ug');
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    gcEl.querySelector('[data-companion-action="jump-focus"]').click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.equal(doc.getElementById('board-screen').hidden, true);
    doc.getElementById('thread-screen').hidden = true;
    doc.getElementById('board-screen').hidden = false;

    // 5. Clicking already-selected track row unlocks back to global overview smoothly (zero SVG rebuild, zero false animations)
    gcEl.querySelector('.gc-track-row[data-track-key="thread:t-ug"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    assert.equal(gcEl.querySelectorAll('.gc-track-row.is-selected').length, 0);
    assert.equal(gcEl.getAttribute('data-mood'), 'turbo');
    assert.equal(gcEl.querySelectorAll('.gc-seg').length, 16);
    assert.equal(gcEl.querySelectorAll('.gc-seg.is-just-filled').length, 0);
    assert.equal(gcEl.querySelector('.gc-pct.is-boosted'), null);
    assert.equal(gcEl.querySelector('.gc-svg-orb'), svg0);
    assert.equal(gcEl.querySelector('.gc-orb-ring'), ring0);
  } finally {
    env.cleanup();
  }
});

test('tsk-036 D3: >3 folding + +N more / Collapse toggle, locked track visibility in collapsed top-3, vanished lock fallback, scopeChanged reset, markBoardDomMutated, & 3-locale I18N', async () => {
  const makeFiveTasksSnap = (scopeKey = '/repo-d3') => ({
    ok: true,
    scopeKey,
    projectName: 'DemoD3',
    currentBranch: 'dev',
    coordinator: { conversationId: `conv-${scopeKey}`, title: '[Coordinator] DemoD3' },
    tasks: [
      { taskKey: 'tsk-1', localId: 'tsk-001', title: 'Task One', status: 'active', roadmapSummary: { done: 1, total: 4 } },
      { taskKey: 'tsk-2', localId: 'tsk-002', title: 'Task Two', status: 'active', roadmapSummary: { done: 2, total: 4 } },
      { taskKey: 'tsk-3', localId: 'tsk-003', title: 'Task Three', status: 'active', roadmapSummary: { done: 3, total: 4 } },
      { taskKey: 'tsk-4', localId: 'tsk-004', title: 'Task Four', status: 'active', roadmapSummary: { done: 1, total: 5 } },
      { taskKey: 'tsk-5', localId: 'tsk-005', title: 'Task Five', status: 'active', roadmapSummary: { done: 4, total: 5 } },
    ],
    threads: [],
    decisions: [],
  });

  let curSnap = makeFiveTasksSnap('/repo-d3');
  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks, toggleCalls, resetDomMutatedCount, getDomMutatedCount } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. 5 tracks -> collapsed shows 3 rows + "+2 more" button with Lucide SVG chevron (zero Unicode triangles)
    assert.equal(gcEl.querySelectorAll('.gc-track-row').length, 3);
    const moreBtn = () => gcEl.querySelector('.gc-tracks-more');
    assert.ok(moreBtn());
    assert.equal(moreBtn().getAttribute('aria-expanded'), 'false');
    assert.equal(moreBtn().textContent.trim(), '+2 more');
    assert.ok(moreBtn().querySelector('svg'), 'More button must use Lucide chevronRight SVG');
    assert.equal(/[▸▾▶▼▲△]/.test(gcEl.innerHTML), false, 'Must NEVER use Unicode triangles');

    // 2. Click "+2 more" -> expands to all 5 rows, fires markBoardDomMutated(), never calls jumpToCoordinator()
    resetDomMutatedCount();
    moreBtn().click();
    assert.equal(toggleCalls.length, 0);
    assert.equal(hooks.getState().goalCompanionTracksExpanded, true);
    assert.equal(gcEl.querySelectorAll('.gc-track-row').length, 5);
    assert.equal(moreBtn().getAttribute('aria-expanded'), 'true');
    assert.equal(moreBtn().textContent.trim(), 'Collapse');
    assert.ok(getDomMutatedCount() > 0, 'Expanding .gc-tracks changes height and must markBoardDomMutated');

    // 3. Lock 5th track (tsk-5), then collapse -> collapsed top-3 MUST keep locked tsk-5 visible & selected!
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-5"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-5');
    moreBtn().click();
    assert.equal(hooks.getState().goalCompanionTracksExpanded, false);
    const collapsedKeys = [...gcEl.querySelectorAll('.gc-track-row')].map((r) => r.getAttribute('data-track-key'));
    assert.deepEqual(collapsedKeys, ['task:tsk-1', 'task:tsk-2', 'task:tsk-5']);
    assert.equal(gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-5"]').classList.contains('is-selected'), true);

    // 4. Progress-only poll on visible track skips markBoardDomMutated()
    resetDomMutatedCount();
    curSnap = {
      ...curSnap,
      tasks: curSnap.tasks.map((tk) =>
        tk.taskKey === 'tsk-1' ? { ...tk, roadmapSummary: { done: 2, total: 4 } } : tk,
      ),
    };
    hooks.renderGoalCompanion(curSnap);
    assert.equal(getDomMutatedCount(), 0, 'Progress-only update inside .gc-tracks must skip markBoardDomMutated');

    // 5. 3-locale real-time refresh on .gc-tracks + more button + zero U+00B7
    hooks.applyLocale('zh-CN');
    assert.equal(moreBtn().textContent.trim(), '+2 更多');
    assert.equal(gcEl.querySelector('.gc-tracks').getAttribute('aria-label'), hooks.I18N['zh-CN'].gcTracksRegionAria);
    assert.equal(gcEl.innerHTML.includes('\u00B7'), false);

    hooks.applyLocale('zh-TW');
    assert.equal(moreBtn().textContent.trim(), '+2 更多');
    assert.equal(gcEl.querySelector('.gc-tracks').getAttribute('aria-label'), hooks.I18N['zh-TW'].gcTracksRegionAria);
    assert.equal(gcEl.innerHTML.includes('\u00B7'), false);

    hooks.applyLocale('en');
    assert.equal(moreBtn().textContent.trim(), '+2 more');

    // 6. Locked track disappears (completed) -> clears lock and smoothly returns to global overview (no row selected)
    curSnap = {
      ...curSnap,
      tasks: curSnap.tasks.map((tk) =>
        tk.taskKey === 'tsk-5' ? { ...tk, status: 'completed' } : tk,
      ),
    };
    await hooks.refreshBoard(false);
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    assert.equal(gcEl.querySelectorAll('.gc-track-row.is-selected').length, 0);
    assert.equal(gcEl.getAttribute('data-mood'), 'idle');
    assert.equal(moreBtn().textContent.trim(), '+1 more');

    // 7. Expand -> workspace scopeChanged via refreshBoard resets lock & expanded state cleanly
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-2"]').click();
    moreBtn().click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-2');
    assert.equal(hooks.getState().goalCompanionTracksExpanded, true);
    curSnap = makeFiveTasksSnap('/repo-d3-next');
    await hooks.refreshBoard(false);
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    assert.equal(hooks.getState().goalCompanionTracksExpanded, false);
    assert.equal(gcEl.querySelectorAll('.gc-track-row').length, 3);

    // 8. Dropping 5 -> 1 track unmounts .gc-tracks and notifies markBoardDomMutated()
    resetDomMutatedCount();
    curSnap = {
      ...curSnap,
      tasks: [curSnap.tasks[0]],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.querySelector('.gc-tracks'), null);
    assert.ok(getDomMutatedCount() > 0, 'Unmounting .gc-tracks changes height and must markBoardDomMutated');
  } finally {
    env.cleanup();
  }
});

test('tsk-036 D4: static CSS invariants for .gc-tracks (.gc-track-row zero left bars, responsive <=360/320, focus-visible, zero Unicode triangles)', () => {
  const css = readLf(CSS_PATH);
  const app = readLf(APP_JS_PATH);
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false);
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false);

  const parsedRules = [];
  for (const m of cssNoComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    if (sel) parsedRules.push({ selector: sel, body: m[2] });
  }
  const trackRules = parsedRules.filter((r) => /\.gc-track(?:s|-row|-badge|-bar|-dot|-stat|-title|-more)/.test(r.selector));
  assert.ok(trackRules.length >= 20, 'Expected comprehensive dark/light/off-mode CSS rules for .gc-tracks');
  for (const r of trackRules) {
    assert.equal(/\bborder-left(?:-width|-style|-color)?\s*:/i.test(r.body), false, `${r.selector} must NOT use border-left`);
    assert.equal(/\binset\s+(?!0(?:\s|px\b))-?[0-9.]+px\s+0\b/i.test(r.body), false, `${r.selector} must NOT use horizontal inset bar`);
  }

  for (const sel of [
    '.gc-pill.is-alert',
    ':root[data-theme="light"] .gc-pill.is-alert:not(:hover)',
    '.gc-tracks',
    '.gc-track-row',
    '.gc-track-row.is-selected',
    '.gc-track-row:focus-visible:not(:disabled)',
    ':root[data-theme="light"] .gc-track-row.is-selected',
    ':root[data-theme="light"] .gc-track-row:focus-visible:not(:disabled)',
    '.gc-tracks-more',
    '.gc-tracks-more:focus-visible:not(:disabled)',
  ]) {
    assert.ok(cssNoComments.includes(sel), `theme.css missing ${sel}`);
  }
  assert.match(cssNoComments, /@media\s*\(max-width:\s*360px\)[\s\S]*?\.gc-track-row/);
  assert.match(cssNoComments, /@media\s*\(max-width:\s*320px\)[\s\S]*?\.gc-track-bar/);
  assert.equal(/[▸▾▶▼▲△]/.test(app), false, 'app.js must NOT use Unicode triangles');
});

test('tsk-036 D5: review thr-520 fixes — multi-track default global signals, locked orphan-decision/degraded/stalled pill overlay, P2-1/P2-2/P2-3 invariants', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-d5',
    projectName: 'DemoD5',
    currentBranch: 'dev',
    degraded: false,
    coordinator: { conversationId: 'conv-d5', title: '[Coordinator] DemoD5' },
    coordinatorLive: {
      isRunning: true,
      currentStepTitle: 'Coordinating multi-track wave',
      stepsDone: 2,
      stepsTotal: 5,
      stepsPercent: 40,
    },
    tasks: [
      {
        taskKey: 'tsk-a',
        localId: 'tsk-010',
        title: 'Task Alpha',
        status: 'active',
        roadmapSummary: { done: 1, total: 4 },
      },
      {
        taskKey: 'tsk-b',
        localId: 'tsk-020',
        title: 'Task Beta',
        status: 'active',
        roadmapSummary: { done: 2, total: 4 },
      },
      {
        taskKey: 'tsk-c',
        localId: 'tsk-030',
        title: 'Task Gamma Zero Todos',
        status: 'active',
      },
      {
        taskKey: 'tsk-d',
        localId: 'tsk-040',
        title: 'Task Delta Zero Todos',
        status: 'active',
        roadmapSummary: { done: 1, total: 2 },
      },
    ],
    threads: [
      {
        threadId: 't-a-run',
        localId: 'thr-101',
        title: 'Alpha Worker',
        bucket: 'idle',
        runState: 'RUN_STATE_RUNNING',
        archived: false,
        taskId: 'tsk-a',
        branch: 'feat/alpha',
        worktreePath: '/wt/alpha',
        git: { exists: true, aheadCount: 1, dirtyCount: 1, merged: false },
      },
      {
        threadId: 't-c-err',
        localId: 'thr-301',
        title: 'Gamma Crash',
        bucket: 'waiting',
        waitingReason: 'error',
        archived: false,
        taskId: 'tsk-c',
      },
    ],
    decisions: [],
  };

  const env = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    extraCapabilities: ['coordinator_task_dossier'],
  });
  try {
    const { doc, hooks } = env;
    const gcEl = doc.getElementById('goal-companion');

    // 1. Multi-track default unlocked preserves coordinatorLive steps & alert/global state while showing .gc-tracks below
    //    t-c-err has waitingReason='error' (P2-3 unified helper -> alert mood globally AND error on track row)
    assert.ok(gcEl.querySelector('.gc-tracks'));
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    assert.equal(gcEl.getAttribute('data-mood'), 'alert');
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'coordinator');
    assert.equal(gcEl.querySelector('.gc-pct').textContent, '40%');
    assert.equal(gcEl.querySelectorAll('.gc-track-row.is-selected').length, 0);

    // Clear t-c-err -> coordinatorLive working takes global main focus + shows Coord steps while multi-track stays visible
    curSnap = {
      ...curSnap,
      threads: curSnap.threads.filter((th) => th.threadId !== 't-c-err'),
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    assert.equal(gcEl.querySelector('.gc-headline').textContent, 'Coordinating multi-track wave');
    assert.equal(gcEl.querySelector('.gc-seg-track').getAttribute('data-progress-source'), 'coordinator');

    // Global orphan decision + snap.degraded trigger waiting/alert in multi-track default view
    curSnap = {
      ...curSnap,
      decisions: [
        { id: 'dec-orphan', title: 'Global orphan decision' },
        { id: 'dec-b', title: 'Beta scoped decision', taskId: 'tsk-b' },
      ],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'waiting');
    assert.equal(gcEl.querySelector('.gc-sub').textContent, 'Global orphan decision');

    curSnap = { ...curSnap, degraded: true };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.getAttribute('data-mood'), 'alert');
    assert.match(gcEl.querySelector('.gc-headline').textContent, /degraded/i);

    // 2. Lock onto task:tsk-a (has 0 own decisions, 1 running, mergeable+branch candidate) while:
    //    - snap.degraded = true
    //    - t-c-err (waitingReason='error', or stalled) is added back under task:tsk-c
    //    - dec-orphan (orphan, no taskId/threadId) + dec-b (scoped to tsk-b) exist
    //    Expected pills (max 3): [alert(Degraded, 1 stalled), decisions(1 decision from orphan ONLY), running(1 running)]
    curSnap = {
      ...curSnap,
      threads: [
        ...curSnap.threads,
        {
          threadId: 't-c-err',
          localId: 'thr-301',
          title: 'Gamma Crash',
          bucket: 'idle',
          codex: { abnormalExit: true },
          archived: false,
          taskId: 'tsk-c',
        },
        {
          threadId: 't-d-done',
          localId: 'thr-401',
          title: 'Delta Idle',
          bucket: 'idle',
          archived: false,
          hasPendingBgTask: true,
          taskId: 'tsk-d',
        },
      ],
    };
    hooks.renderBoard(curSnap);
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-a"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-a');
    assert.equal(gcEl.getAttribute('data-mood'), 'working');
    const lockedPills = [...gcEl.querySelectorAll('.gc-pill')];
    assert.equal(lockedPills.length, 3);
    assert.ok(gcEl.querySelector('.gc-pill.is-alert'));
    assert.match(gcEl.querySelector('.gc-pill.is-alert').textContent, /Degraded.*1 stalled/i);
    assert.equal(gcEl.querySelector('.gc-pill.is-decisions').textContent.trim(), '1 decision');
    assert.equal(gcEl.querySelector('.gc-pill.is-running').textContent.trim(), '1 running');

    // Click .gc-pill.is-decisions first while locked -> opens decisions panel
    const decPanel = doc.getElementById('decisions-panel');
    decPanel.classList.add('collapsed');
    gcEl.querySelector('.gc-pill.is-decisions').click();
    assert.equal(decPanel.classList.contains('collapsed'), false);

    // Click .gc-pill.is-alert -> cross-track jump auto-clears filter, reveals & highlights t-c-err
    gcEl.querySelector('.gc-pill.is-alert').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    const errCard = [...doc.querySelectorAll('.o2-th[data-th-card]')].find(
      (n) => n.dataset.thCard === 't-c-err',
    );
    assert.ok(errCard);
    assert.equal(errCard.classList.contains('dec-highlight'), true);

    // 3. Re-lock task:tsk-a and click locked task:tsk-a again -> returns to global overview (alert mood) cleanly
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-a"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-a');
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-a"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    assert.equal(gcEl.getAttribute('data-mood'), 'alert');
    assert.equal(gcEl.querySelectorAll('.gc-track-row.is-selected').length, 0);

    // 4. Unified task progress bar jump: locked tsk-c (error thread t-c-err, 0 todos, 0 steps -> source === 'tracking',
    //    focusKind === 'thread') keeps .gc-focus-btn jumping to t-c-err, while .gc-prog-btn shows gcProgressTaskTip
    //    and opens tsk-c View D dossier
    curSnap = {
      ...curSnap,
      degraded: false,
      decisions: [],
    };
    hooks.renderBoard(curSnap);
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-c"]').click();
    const focusBtnC = gcEl.querySelector('[data-companion-action="jump-focus"]');
    const progBtnC = gcEl.querySelector('[data-companion-action="jump-progress"]');
    assert.equal(focusBtnC.getAttribute('data-focus-kind'), 'thread');
    assert.equal(focusBtnC.title, hooks.I18N.en.gcFocusThreadTip);
    assert.equal(progBtnC.getAttribute('data-progress-source'), 'tracking');
    assert.equal(progBtnC.getAttribute('data-task-key'), 'tsk-c');
    assert.equal(progBtnC.title, hooks.I18N.en.gcProgressTaskTip);
    assert.equal(progBtnC.getAttribute('aria-label'), hooks.I18N.en.gcProgressTaskTip);

    const errCardBefore = doc.querySelector('.o2-th[data-th-card="t-c-err"]');
    if (errCardBefore) errCardBefore.classList.remove('dec-highlight');
    focusBtnC.click();
    assert.equal(hooks.getState().openDossierTaskKey, '');
    const errCardAfterUnlock = doc.querySelector('.o2-th[data-th-card="t-c-err"]');
    assert.ok(errCardAfterUnlock);
    assert.equal(errCardAfterUnlock.classList.contains('dec-highlight'), true);

    progBtnC.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hooks.getState().openDossierTaskKey, 'tsk-c');
    hooks.closeTaskDossierDrawer({ refresh: false });

    // Unlock back to global
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-c"]').click();

    // 5. P2-2: Expanding >=4 tracks then shrinking to <=3 resets goalCompanionTracksExpanded to false
    assert.equal(gcEl.querySelectorAll('.gc-track-row').length, 3);
    gcEl.querySelector('.gc-tracks-more').click();
    assert.equal(hooks.getState().goalCompanionTracksExpanded, true);
    assert.equal(gcEl.querySelectorAll('.gc-track-row').length, 4);

    // Drop to 3 tracks -> resets expanded to false
    const removedTask = curSnap.tasks.find((tk) => tk.taskKey === 'tsk-b');
    curSnap = {
      ...curSnap,
      tasks: curSnap.tasks.filter((tk) => tk.taskKey !== 'tsk-b'),
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.querySelectorAll('.gc-track-row').length, 3);
    assert.equal(hooks.getState().goalCompanionTracksExpanded, false);

    // Growing back to 4 tracks stays collapsed (+1 more)
    curSnap = {
      ...curSnap,
      tasks: [...curSnap.tasks, removedTask],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.querySelectorAll('.gc-track-row').length, 3);
    assert.equal(hooks.getState().goalCompanionTracksExpanded, false);
    assert.equal(gcEl.querySelector('.gc-tracks-more').getAttribute('aria-expanded'), 'false');

    // 6. P2-3: canceledAt suppresses abnormalExit error both globally and on tracks
    curSnap = {
      ...curSnap,
      coordinatorLive: null,
      tasks: [curSnap.tasks[0]],
      threads: [
        {
          threadId: 't-canceled',
          localId: 'thr-901',
          title: 'Canceled thread',
          bucket: 'idle',
          codex: { abnormalExit: true },
          canceledAt: '2026-01-01T00:00:00Z',
          archived: false,
        },
      ],
    };
    await hooks.refreshBoard(false);
    assert.equal(gcEl.getAttribute('data-mood'), 'ready');
    assert.equal(hooks.buildGoalCompanionParallelTracks(curSnap).length, 1);
  } finally {
    env.cleanup();
  }
});

test('thr-840: task-level progress bar unifies View D dossier jump, keeps non-task & focus-row paths, degrades cleanly without dossier capability, and syncs 3-locale tips', async () => {
  const makeMultiTrackSnap = () => ({
    ok: true,
    scopeKey: '/repo-view-d',
    projectName: 'ViewD',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-view-d', title: '[Coordinator] ViewD' },
    coordinatorLive: {
      isRunning: true,
      currentStepTitle: 'Coordinating tracks',
      stepsDone: 2,
      stepsTotal: 5,
      stepsPercent: 40,
    },
    tasks: [
      {
        taskKey: 'tsk-todos',
        localId: 'tsk-010',
        title: 'Task Todos',
        status: 'active',
        roadmapSummary: { done: 1, total: 4 },
      },
      {
        taskKey: 'tsk-steps',
        localId: 'tsk-020',
        title: 'Task Steps',
        status: 'active',
      },
      {
        taskKey: 'tsk-threads',
        localId: 'tsk-030',
        title: 'Task Threads',
        status: 'active',
        counts: { active: 2, archived: 1, total: 3 },
      },
      {
        taskKey: 'tsk-tracking',
        localId: 'tsk-040',
        title: 'Task Tracking',
        status: 'active',
      },
    ],
    threads: [
      {
        threadId: 't-steps-run',
        localId: 'thr-201',
        title: 'Steps Runner',
        bucket: 'working',
        archived: false,
        taskId: 'tsk-steps',
        stepsProgress: { done: 2, total: 4, currentTitle: 'Step 2 of 4' },
      },
      {
        threadId: 't-threads-a',
        localId: 'thr-301',
        title: 'Threads A',
        bucket: 'working',
        archived: false,
        taskId: 'tsk-threads',
      },
      {
        threadId: 't-threads-b',
        localId: 'thr-302',
        title: 'Threads B',
        bucket: 'working',
        archived: false,
        taskId: 'tsk-threads',
      },
      {
        threadId: 't-tracking-run',
        localId: 'thr-401',
        title: 'Tracking Runner',
        bucket: 'working',
        archived: false,
        taskId: 'tsk-tracking',
      },
      {
        threadId: 't-ug-837',
        localId: 'thr-837',
        title: 'Ungrouped Standalone',
        bucket: 'working',
        archived: false,
        stepsProgress: { done: 1, total: 3, currentTitle: 'Standalone step' },
      },
    ],
    decisions: [],
  });

  // 1. Direct production function contracts + 3-locale I18N symmetry
  let curSnap = makeMultiTrackSnap();
  const envSupported = await bootGoalCompanionSandbox({
    getSnap: () => curSnap,
    extraCapabilities: ['coordinator_task_dossier'],
  });
  try {
    const { doc, hooks, toggleCalls, fetchUrls } = envSupported;
    const gcEl = doc.getElementById('goal-companion');

    for (const loc of ['zh-CN', 'zh-TW']) {
      assert.deepEqual(
        Object.keys(hooks.I18N[loc]).sort(),
        Object.keys(hooks.I18N.en).sort(),
        `I18N.${loc} keys must stay 1:1 symmetric with en`,
      );
      assert.equal(String(hooks.I18N[loc].gcProgressTaskTip).includes('\u00B7'), false);
    }

    // Direct resolveGoalCompanionProgressJumpTarget checks
    for (const src of ['task_todos', 'task_steps', 'task_threads', 'tracking', 'tasks', 'ready']) {
      const target = hooks.resolveGoalCompanionProgressJumpTarget({
        source: src,
        taskKey: 'tsk-demo',
        threadId: 'thr-demo',
        focusKind: 'thread',
        focusTarget: 'board',
        dossierSupported: true,
      });
      assert.deepEqual(
        { ...target },
        { kind: 'task', taskKey: 'tsk-demo', threadId: '' },
        `${src} with taskKey and dossierSupported=true must resolve to task View D`,
      );
      assert.equal(
        hooks.resolveGoalCompanionProgressTip(target, src, hooks.I18N['zh-CN']),
        hooks.I18N['zh-CN'].gcProgressTaskTip,
      );
    }
    assert.deepEqual(
      {
        ...hooks.resolveGoalCompanionProgressJumpTarget({
          source: 'coordinator',
          taskKey: 'tsk-demo',
          dossierSupported: true,
        }),
      },
      { kind: 'coordinator', taskKey: '', threadId: '' },
    );
    assert.deepEqual(
      {
        ...hooks.resolveGoalCompanionProgressJumpTarget({
          source: 'idle',
          taskKey: 'tsk-demo',
          dossierSupported: true,
        }),
      },
      { kind: 'coordinator', taskKey: '', threadId: '' },
    );
    assert.deepEqual(
      {
        ...hooks.resolveGoalCompanionProgressJumpTarget({
          source: 'steps',
          taskKey: '',
          threadId: 't-ug-837',
          focusKind: 'thread',
          focusTarget: 'view-b',
          dossierSupported: true,
        }),
      },
      { kind: 'view-b', taskKey: '', threadId: 't-ug-837' },
    );

    // 2. Global overview on coordinator live steps keeps jumping to coordinator
    const progBtn = () => gcEl.querySelector('[data-companion-action="jump-progress"]');
    const focusBtn = () => gcEl.querySelector('[data-companion-action="jump-focus"]');
    assert.equal(progBtn().getAttribute('data-progress-source'), 'coordinator');
    assert.equal(progBtn().title, hooks.I18N.en.gcProgressCoordTip);
    assert.equal(progBtn().getAttribute('aria-label'), hooks.I18N.en.gcProgressCoordTip);
    toggleCalls.length = 0;
    progBtn().click();
    assert.deepEqual(toggleCalls, ['conv-view-d']);
    assert.equal(hooks.getState().openDossierTaskKey, '');

    // 3. Locked task tracks across task_todos, task_steps, task_threads, and tracking ALL open View D dossier
    //    while .gc-focus-btn keeps locating the focused thread
    const moreBtn = gcEl.querySelector('.gc-tracks-more');
    if (moreBtn && moreBtn.getAttribute('aria-expanded') !== 'true') {
      moreBtn.click();
    }
    const expectedTaskProgressSources = [
      ['tsk-todos', 'task_todos', false],
      ['tsk-steps', 'task_steps', true],
      ['tsk-threads', 'task_threads', false],
      ['tsk-tracking', 'tracking', true],
    ];
    for (const [taskKey, expectedSrc, expectFocusThread] of expectedTaskProgressSources) {
      const row = gcEl.querySelector(`.gc-track-row[data-track-key="task:${taskKey}"]`);
      assert.ok(row, `Missing track row for ${taskKey}`);
      row.click();
      assert.equal(progBtn().getAttribute('data-progress-source'), expectedSrc);
      assert.equal(progBtn().getAttribute('data-task-key'), taskKey);
      assert.equal(progBtn().title, hooks.I18N.en.gcProgressTaskTip);
      assert.equal(progBtn().getAttribute('aria-label'), hooks.I18N.en.gcProgressTaskTip);

      // Verify 3-locale tooltip synchronization
      hooks.applyLocale('zh-CN');
      assert.equal(progBtn().title, hooks.I18N['zh-CN'].gcProgressTaskTip);
      assert.equal(progBtn().getAttribute('aria-label'), hooks.I18N['zh-CN'].gcProgressTaskTip);
      hooks.applyLocale('zh-TW');
      assert.equal(progBtn().title, hooks.I18N['zh-TW'].gcProgressTaskTip);
      assert.equal(progBtn().getAttribute('aria-label'), hooks.I18N['zh-TW'].gcProgressTaskTip);
      hooks.applyLocale('en');
      assert.equal(progBtn().title, hooks.I18N.en.gcProgressTaskTip);

      if (expectFocusThread) {
        assert.equal(focusBtn().getAttribute('data-focus-kind'), 'thread');
        assert.equal(focusBtn().title, hooks.I18N.en.gcFocusThreadTip);
        const focusTid = focusBtn().getAttribute('data-thread-id');
        assert.ok(focusTid);
        focusBtn().click();
        const thCard = [...doc.querySelectorAll('.o2-th[data-th-card]')].find(
          (n) => n.dataset.thCard === focusTid,
        );
        assert.ok(thCard);
        assert.equal(thCard.classList.contains('dec-highlight'), true);
      }

      fetchUrls.length = 0;
      progBtn().click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        hooks.getState().openDossierTaskKey,
        taskKey,
        `${expectedSrc} progress bar click must open View D dossier for ${taskKey}`,
      );
      assert.ok(
        fetchUrls.some((u) => u.startsWith('/api/task_dossier') && u.includes(`taskId=${taskKey}`)),
      );
      hooks.closeTaskDossierDrawer({ refresh: false });
    }

    // 4. Locked ungrouped standalone thread track (thr-837, no taskKey) keeps View B jump
    gcEl.querySelector('.gc-track-row[data-track-key="thread:t-ug-837"]').click();
    assert.equal(progBtn().getAttribute('data-progress-source'), 'steps');
    assert.equal(progBtn().getAttribute('data-task-key'), null);
    assert.equal(progBtn().title, hooks.I18N.en.gcFocusThreadViewBTip);
    assert.equal(progBtn().getAttribute('aria-label'), hooks.I18N.en.gcFocusThreadViewBTip);
    progBtn().click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hooks.getState().openDossierTaskKey, '');
    assert.equal(doc.getElementById('thread-screen').hidden, false);
    assert.equal(doc.getElementById('board-screen').hidden, true);
    doc.getElementById('thread-screen').hidden = true;
    doc.getElementById('board-screen').hidden = false;

    // 5. Global overview task progress with taskKey (tracking & ready attributed to task, plus tasks with thread focus)
    //    opens View D dossier while .gc-focus-btn keeps thread jump; ungrouped thread & coordinator tracking keep old jumps
    curSnap = {
      ok: true,
      scopeKey: '/repo-view-d',
      projectName: 'ViewD',
      currentBranch: 'dev',
      coordinator: { conversationId: 'conv-view-d', title: '[Coordinator] ViewD' },
      coordinatorLive: null,
      tasks: [{ taskKey: 'tsk-global-track', localId: 'tsk-050', title: 'Global Track', status: 'active' }],
      threads: [
        {
          threadId: 't-global-track',
          localId: 'thr-501',
          title: 'Global Worker',
          bucket: 'working',
          archived: false,
          taskId: 'tsk-global-track',
        },
      ],
      decisions: [],
    };
    hooks.renderBoard(curSnap);
    assert.equal(gcEl.querySelector('.gc-tracks'), null);
    assert.equal(progBtn().getAttribute('data-progress-source'), 'tracking');
    assert.equal(progBtn().getAttribute('data-task-key'), 'tsk-global-track');
    assert.equal(progBtn().title, hooks.I18N.en.gcProgressTaskTip);
    assert.equal(focusBtn().getAttribute('data-focus-kind'), 'thread');
    progBtn().click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hooks.getState().openDossierTaskKey, 'tsk-global-track');
    hooks.closeTaskDossierDrawer({ refresh: false });

    // Global overview ready attributed to task -> opens View D dossier
    curSnap = {
      ...curSnap,
      threads: [
        {
          threadId: 't-global-track',
          localId: 'thr-501',
          title: 'Global Ready',
          bucket: 'idle',
          archived: false,
          taskId: 'tsk-global-track',
        },
      ],
    };
    hooks.renderBoard(curSnap);
    assert.equal(progBtn().getAttribute('data-progress-source'), 'ready');
    assert.equal(progBtn().getAttribute('data-task-key'), 'tsk-global-track');
    assert.equal(progBtn().title, hooks.I18N.en.gcProgressTaskTip);
    progBtn().click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hooks.getState().openDossierTaskKey, 'tsk-global-track');
    hooks.closeTaskDossierDrawer({ refresh: false });

    // Global overview ungrouped thread alongside unrelated empty task -> must NOT hijack to empty task
    curSnap = {
      ...curSnap,
      tasks: [{ taskKey: 'tsk-unrelated-empty', localId: 'tsk-051', title: 'Empty', status: 'active' }],
      threads: [
        {
          threadId: 't-ug-only',
          localId: 'thr-837',
          title: 'Ungrouped Only',
          bucket: 'working',
          archived: false,
        },
      ],
    };
    hooks.renderBoard(curSnap);
    assert.equal(progBtn().getAttribute('data-progress-source'), 'tracking');
    assert.equal(progBtn().getAttribute('data-task-key'), null);
    assert.equal(progBtn().title, hooks.I18N.en.gcFocusThreadTip);
    progBtn().click();
    assert.equal(hooks.getState().openDossierTaskKey, '');
    const ugCard = [...doc.querySelectorAll('.o2-th[data-th-card]')].find(
      (n) => n.dataset.thCard === 't-ug-only',
    );
    assert.ok(ugCard);
    assert.equal(ugCard.classList.contains('dec-highlight'), true);

    // Global overview Coordinator running without stepsTotal alongside empty task -> jumps to Coordinator
    curSnap = {
      ...curSnap,
      coordinatorLive: { isRunning: true },
      threads: [],
    };
    hooks.renderBoard(curSnap);
    toggleCalls.length = 0;
    assert.equal(progBtn().getAttribute('data-progress-source'), 'tracking');
    assert.equal(progBtn().getAttribute('data-task-key'), null);
    assert.equal(progBtn().title, hooks.I18N.en.gcFocusCoordTip);
    progBtn().click();
    assert.equal(hooks.getState().openDossierTaskKey, '');
    assert.deepEqual(toggleCalls, ['conv-view-d']);
  } finally {
    envSupported.cleanup();
  }

  // 6. Legacy backend without coordinator_task_dossier capability (!supportsTaskDossier)
  //    gracefully degrades to thread / decisions / coordinator fallback without throwing or dead button
  const legacySnap = makeMultiTrackSnap();
  const envLegacy = await bootGoalCompanionSandbox({
    getSnap: () => legacySnap,
    extraCapabilities: [],
  });
  try {
    const { doc, hooks, toggleCalls, fetchUrls } = envLegacy;
    const gcEl = doc.getElementById('goal-companion');
    const progBtn = () => gcEl.querySelector('[data-companion-action="jump-progress"]');

    assert.deepEqual(
      {
        ...hooks.resolveGoalCompanionProgressJumpTarget({
          source: 'task_steps',
          taskKey: 'tsk-steps',
          threadId: 't-steps-run',
          focusKind: 'thread',
          dossierSupported: false,
        }),
      },
      { kind: 'thread', taskKey: '', threadId: 't-steps-run' },
    );
    assert.deepEqual(
      {
        ...hooks.resolveGoalCompanionProgressJumpTarget({
          source: 'task_todos',
          taskKey: 'tsk-todos',
          threadId: '',
          focusKind: 'decisions',
          dossierSupported: false,
        }),
      },
      { kind: 'decisions', taskKey: '', threadId: '' },
    );
    assert.deepEqual(
      {
        ...hooks.resolveGoalCompanionProgressJumpTarget({
          source: 'task_todos',
          taskKey: 'tsk-todos',
          threadId: '',
          focusKind: 'task',
          dossierSupported: false,
        }),
      },
      { kind: 'coordinator', taskKey: '', threadId: '' },
    );

    const moreBtn = gcEl.querySelector('.gc-tracks-more');
    if (moreBtn && moreBtn.getAttribute('aria-expanded') !== 'true') {
      moreBtn.click();
    }

    // Locked task_steps without dossier capability -> falls back to thread jump + gcProgressThreadTip
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-steps"]').click();
    assert.equal(progBtn().getAttribute('data-progress-source'), 'task_steps');
    assert.equal(progBtn().title, hooks.I18N.en.gcProgressThreadTip);
    assert.equal(progBtn().getAttribute('aria-label'), hooks.I18N.en.gcProgressThreadTip);
    fetchUrls.length = 0;
    progBtn().click();
    assert.equal(hooks.getState().openDossierTaskKey, '');
    assert.equal(fetchUrls.some((u) => u.startsWith('/api/task_dossier')), false);
    const stepsCard = [...doc.querySelectorAll('.o2-th[data-th-card]')].find(
      (n) => n.dataset.thCard === 't-steps-run',
    );
    assert.ok(stepsCard);
    assert.equal(stepsCard.classList.contains('dec-highlight'), true);

    // Locked task_todos with 0 threads without dossier capability -> falls back to coordinator (never dead)
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-todos"]').click();
    assert.equal(progBtn().getAttribute('data-progress-source'), 'task_todos');
    assert.equal(progBtn().title, hooks.I18N.en.gcFocusCoordTip);
    toggleCalls.length = 0;
    progBtn().click();
    assert.equal(hooks.getState().openDossierTaskKey, '');
    assert.deepEqual(toggleCalls, ['conv-view-d']);
  } finally {
    envLegacy.cleanup();
  }
});

test('tsk-094: Companion track selection filters Pending Decisions, Live Overview (0/0 empty), Threads section & getArchivableWorktreeThreads + wide master sync', async () => {
  let curSnap = {
    ok: true,
    scopeKey: '/repo-tsk094',
    projectName: 'SyncDemo',
    currentBranch: 'dev',
    coordinator: { conversationId: 'conv-094', title: '[Coordinator] SyncDemo' },
    tasks: [
      {
        taskKey: 'tsk-31',
        localId: 'tsk-031',
        title: 'Zero Active Threads Task',
        status: 'active',
        counts: { active: 0, archived: 2, total: 2 },
        threadIds: ['thr-31-old'],
        roadmapSummary: { done: 2, total: 3 },
      },
      {
        taskKey: 'tsk-32',
        localId: 'tsk-032',
        title: 'Active Task With Decision',
        status: 'active',
        counts: { active: 2, archived: 0, total: 2 },
        threadIds: ['thr-32-run', 'thr-32-wt'],
      },
      {
        taskKey: 'tsk-33',
        localId: 'tsk-033',
        title: 'Idle Mergeable Task',
        status: 'active',
        counts: { active: 1, archived: 0, total: 1 },
        threadIds: ['thr-33-wt'],
      },
    ],
    threads: [
      {
        threadId: 'thr-32-run',
        localId: 'thr-201',
        projectSeq: 201,
        title: 'Worker 32 Running',
        bucket: 'working',
        runState: 'RUN_STATE_RUNNING',
        archived: false,
        taskId: 'tsk-32',
        taskLocalId: 'tsk-032',
      },
      {
        threadId: 'thr-32-wt',
        localId: 'thr-202',
        projectSeq: 202,
        title: 'Worker 32 Ready Worktree',
        bucket: 'idle',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        taskId: 'tsk-32',
        taskLocalId: 'tsk-032',
        worktreePath: '/wt/202',
        branch: 'thread/thr-202',
        git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true },
      },
      {
        threadId: 'thr-33-wt',
        localId: 'thr-301',
        projectSeq: 301,
        title: 'Worker 33 Ready Worktree',
        bucket: 'idle',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        taskId: 'tsk-33',
        taskLocalId: 'tsk-033',
        worktreePath: '/wt/301',
        branch: 'thread/thr-301',
        git: { exists: true, aheadCount: 0, dirtyCount: 0, merged: true },
      },
      {
        threadId: 'thr-u-wait',
        localId: 'thr-401',
        projectSeq: 401,
        title: 'Ungrouped Waiting Thread',
        bucket: 'waiting',
        runState: 'RUN_STATE_WAITING',
        archived: false,
        taskId: '',
      },
    ],
    decisions: [
      {
        id: 'dec-31',
        source: 'explicit',
        threadId: 'thr-31-old',
        taskKey: 'tsk-31',
        taskId: 'tsk-31',
        taskLocalId: 'tsk-031',
        title: 'Review archived thr-31-old?',
        options: [],
      },
      {
        id: 'dec-32',
        source: 'explicit',
        threadId: 'thr-32-run',
        title: 'Confirm tsk-032 step?',
        options: [],
      },
      {
        id: 'dec-global',
        source: 'explicit',
        threadId: '',
        title: 'Global plan for tsk-031 and tsk-032',
        options: [],
      },
    ],
  };

  const env = await bootGoalCompanionSandbox({ getSnap: () => curSnap });
  try {
    const { doc, hooks, resetDomMutatedCount, getDomMutatedCount } = env;
    const gcEl = doc.getElementById('goal-companion');
    const decPanel = doc.getElementById('decisions-panel');
    const cardsEl = doc.getElementById('threads-cards');

    // Expand >3 tracks and verify unfiltered baseline
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    assert.equal(decPanel.querySelector('.decisions-count').textContent.trim(), '3');
    assert.equal(doc.getElementById('o2-threads-list').querySelectorAll('.pt-ctask-card').length, 3);
    assert.deepEqual(
      hooks.getArchivableWorktreeThreads().map((th) => th.threadId),
      ['thr-32-wt', 'thr-33-wt'],
    );
    assert.equal(cardsEl.querySelectorAll('.pt-track-filter-chip').length, 0);

    // Unfiltered steady poll: 0 redundant DOM writes
    resetDomMutatedCount();
    hooks.renderBoard(curSnap);
    assert.equal(getDomMutatedCount(), 0);

    // Save custom draft on dec-global before filtering, plus collapse tsk-32
    hooks.setDecisionCustomDraft('dec-global', 'keep-this-draft');
    hooks.collapseTaskId('tsk-32');

    // 1. Click task:tsk-32 track -> syncs Decisions, Overview, Threads, archivable, auto-expands tsk-32
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-32"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-32');
    assert.equal(decPanel.querySelector('.decisions-count').textContent.trim(), '1 / 3');
    assert.ok(decPanel.querySelector('.pt-track-filter-chip[data-action="clear-track-filter"]'));
    assert.equal(decPanel.querySelectorAll('.decision-card').length, 1);
    assert.ok(decPanel.querySelector('.decision-card[data-decision-id="dec-32"]'));
    assert.ok(decPanel.querySelector('.pt-track-filter-hint.is-decisions'));

    const topEl = doc.getElementById('o2-overview-top');
    assert.ok(topEl.querySelector('.pt-track-filter-chip[data-action="clear-track-filter"]'));
    assert.equal(topEl.querySelectorAll('.qrow').length, 2);

    const taskCardsFiltered = [
      ...doc.getElementById('o2-threads-list').querySelectorAll('.pt-ctask-card'),
    ];
    assert.equal(taskCardsFiltered.length, 1);
    assert.equal(taskCardsFiltered[0].dataset.taskKey, 'tsk-32');
    assert.equal(taskCardsFiltered[0].classList.contains('collapsed'), false, 'Locked task must auto-expand');
    assert.equal(cardsEl.querySelector('#coord-tasks-ungrouped'), null);
    assert.deepEqual(
      hooks.getArchivableWorktreeThreads().map((th) => th.threadId),
      ['thr-32-wt'],
      'getArchivableWorktreeThreads must scope to active filter',
    );
    assert.equal(hooks.getDecisionCustomDrafts()['dec-global'], 'keep-this-draft');

    // Filtered steady poll: 0 DOM mutations
    resetDomMutatedCount();
    hooks.renderBoard(curSnap);
    assert.equal(getDomMutatedCount(), 0);

    // 2. Click task:tsk-31 (0 active threads, 2 archived, 1 archived-thread decision) -> NEVER hides #o2-overview-top!
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-31"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-31');
    assert.equal(decPanel.querySelector('.decisions-count').textContent.trim(), '1 / 3');
    assert.ok(decPanel.querySelector('.decision-card[data-decision-id="dec-31"]'));
    const topEl31 = doc.getElementById('o2-overview-top');
    assert.ok(topEl31.querySelector('.overview-live-card.is-filter-empty'));
    assert.ok(topEl31.querySelector('.pt-track-filter-empty.is-overview'));
    assert.match(topEl31.querySelector('.tasks-hdr-title').textContent, /0\s*(?:\/|of)\s*0/);
    assert.deepEqual(hooks.getArchivableWorktreeThreads(), []);

    // 3. Click tsk-33 (0 decisions out of 3) -> NEVER hides #decisions-panel!
    const moreBtn = gcEl.querySelector('.gc-tracks-more');
    if (moreBtn) moreBtn.click();
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-33"]').click();
    assert.equal(decPanel.hidden, false);
    assert.equal(decPanel.querySelector('.decisions-count').textContent.trim(), '0 / 3');
    assert.ok(decPanel.querySelector('.pt-track-filter-empty.is-decisions'));
    assert.deepEqual(
      hooks.getArchivableWorktreeThreads().map((th) => th.threadId),
      ['thr-33-wt'],
    );

    // 4. Click [Show all] inside #decisions-panel -> clears filter & restores all 3 panels + both archivables
    decPanel.querySelector('.pt-track-filter-show-all[data-action="clear-track-filter"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);
    assert.equal(decPanel.querySelector('.decisions-count').textContent.trim(), '3');
    assert.equal(doc.getElementById('o2-threads-list').querySelectorAll('.pt-ctask-card').length, 3);
    assert.deepEqual(
      hooks.getArchivableWorktreeThreads().map((th) => th.threadId),
      ['thr-32-wt', 'thr-33-wt'],
    );
    assert.equal(hooks.getDecisionCustomDrafts()['dec-global'], 'keep-this-draft');

    // 5. Single-thread ungrouped track + wide master-detail bidirectional sync
    gcEl.querySelector('.gc-track-row[data-track-key="thread:thr-u-wait"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'thread:thr-u-wait');
    assert.equal(doc.getElementById('o2-threads-list').querySelectorAll('.o2-th').length, 1);
    assert.ok(
      doc.getElementById('o2-threads-list').querySelector('.o2-th[data-th-card="thr-u-wait"]'),
    );

    // Clear via overview chip
    doc
      .getElementById('o2-overview-top')
      .querySelector('.pt-track-filter-chip[data-action="clear-track-filter"]')
      .click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);

    // Wide layout: lock companion track syncs master selection; clicking master rail task updates companion filter
    hooks.setThreadsWideLayout(true);
    hooks.renderBoard(curSnap);
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-32"]').click();
    assert.equal(hooks.getState().selectedMasterTaskKey, 'tsk-32');
    assert.equal(
      doc.getElementById('coord-tasks-master').querySelectorAll('.pt-ctask-master-item').length,
      4,
      'Wide left rail keeps sibling tasks visible',
    );

    // [P1-2a] Switching right detail pane to Archived tab while locked must survive background polls
    doc.getElementById('coord-task-detail-tab-archived').click();
    assert.equal(hooks.getState().selectedDetailTab, 'archived');
    await hooks.refreshBoard(false);
    assert.equal(hooks.getState().selectedMasterTaskKey, 'tsk-32');
    assert.equal(
      hooks.getState().selectedDetailTab,
      'archived',
      'Polling renderBoard must not reset selectedDetailTab back to active',
    );

    // [P1-4] Sibling thread alert change while locked on tsk-32 must update wide left rail in-place (masterActiveSig)
    curSnap = {
      ...curSnap,
      threads: curSnap.threads.map((th) =>
        th.threadId === 'thr-33-wt' ? { ...th, codex: { abnormalExit: true } } : th,
      ),
    };
    hooks.renderBoard(curSnap);
    const tsk33MasterItem = doc
      .getElementById('coord-tasks-master')
      .querySelector('.pt-ctask-master-item[data-task-key="tsk-33"]');
    assert.ok(tsk33MasterItem.querySelector('.pt-ctask-master-alert.is-error'), 'Wide left rail sibling must update alert indicator');
    curSnap = {
      ...curSnap,
      threads: curSnap.threads.map((th) =>
        th.threadId === 'thr-33-wt' ? { ...th, codex: undefined } : th,
      ),
    };
    hooks.renderBoard(curSnap);

    // Switch back to active tab and verify left rail bidirectional navigation
    doc.getElementById('coord-task-detail-tab-active').click();
    assert.equal(hooks.getState().selectedDetailTab, 'active');
    doc
      .getElementById('coord-tasks-master')
      .querySelector('.pt-ctask-master-item[data-task-key="tsk-31"]')
      .click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'task:tsk-31');
    doc
      .getElementById('coord-tasks-master')
      .querySelector('.pt-ctask-master-item[data-task-key="__ungrouped__"]')
      .click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, null);

    // [P1-2b] Locking thread:thr-u-wait sets selectedMasterTaskKey=__ungrouped__; clicking Ungrouped in left rail must clear lock
    gcEl.querySelector('.gc-track-row[data-track-key="thread:thr-u-wait"]').click();
    assert.equal(hooks.getState().goalCompanionSelectedTrackKey, 'thread:thr-u-wait');
    assert.equal(hooks.getState().selectedMasterTaskKey, '__ungrouped__');
    doc
      .getElementById('coord-tasks-master')
      .querySelector('.pt-ctask-master-item[data-task-key="__ungrouped__"]')
      .click();
    assert.equal(
      hooks.getState().goalCompanionSelectedTrackKey,
      null,
      'Clicking already-selected Ungrouped left rail item must clear thread:<tid> filter',
    );

    // Flat mode empty card when task has 0 active threads
    hooks.setThreadsWideLayout(false);
    hooks.setBoardGroupMode('flat');
    gcEl.querySelector('.gc-track-row[data-track-key="task:tsk-31"]').click();
    assert.ok(
      doc.getElementById('o2-threads-list').querySelector('.pt-track-filter-empty.is-threads'),
    );

    // 6. Trilingual I18N parity & CSS Style 1 checks for tsk-094 selectors (including P2-6 & P2-7)
    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      for (const k of [
        'trackFilterClearTip',
        'trackFilterShowAllBtn',
        'trackFilterDecisionsHiddenHint',
        'trackFilterDecisionsEmpty',
        'trackFilterOverviewEmpty',
        'trackFilterThreadsEmpty',
      ]) {
        assert.ok(hooks.I18N[loc][k], `Missing I18N.${loc}.${k}`);
      }
      assert.equal(hooks.I18N[loc].trackFilterClearTip('tsk-031').includes('\u00B7'), false);
      assert.equal(hooks.I18N[loc].trackFilterOverviewEmpty('tsk-031', 4, 2).includes('\u00B7'), false);
    }
    const cssSrc = readLf(CSS_PATH).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const sel of [
      '.pt-track-filter-chip',
      '.pt-track-filter-hint',
      '.pt-track-filter-empty',
      '.pt-track-filter-show-all',
      '.overview-live-hdr-toggle',
      '.overview-live-hdr-tail:focus-visible .tasks-chev',
      ':root[data-status-tint="off"] .pt-track-filter-chip',
      ':root[data-theme="light"][data-status-tint="off"] .pt-track-filter-chip',
    ]) {
      assert.ok(cssSrc.includes(sel), `Missing Style 1 CSS rule for ${sel}`);
    }
    assert.match(cssSrc, /\.decisions-count\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap;/);
    assert.match(cssSrc, /\.overview-live-hdr-toggle\s*\{[^}]*border-top-left-radius:\s*calc\(var\(--pt-r-lg\) - 1px\)/);
    assert.match(cssSrc, /\.pt-track-filter-hint-text,\s*[\r\n]+\s*\.pt-track-filter-empty-text\s*\{[^}]*overflow-wrap:\s*anywhere;/);
  } finally {
    env.cleanup();
  }
});
