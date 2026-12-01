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
      this._el._className = [...this._set].join(' ');
      this._el._attrs.set('class', this._el._className);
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

  class MiniFragment {
    constructor() {
      this.nodeType = 11;
      this.children = [];
    }
    appendChild(node) {
      if (!node) return node;
      this.children.push(node);
      return node;
    }
  }

  class MiniElement {
    constructor(tagName, ownerDoc) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.nodeName = this.tagName;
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
      return this.children[0] || null;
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
      if (typeof this._onBeforeInnerHtmlClear === 'function') {
        this._onBeforeInnerHtmlClear(this);
      }
      const nodes = parseFragment(raw, this._ownerDoc);
      for (const n of nodes) this.appendChild(n);
      if (typeof this._onAfterInnerHtmlSet === 'function') {
        this._onAfterInnerHtmlSet(this);
      }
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
      const groups = String(selector || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const out = [];
      const seen = new Set();
      const walk = (node) => {
        for (const ch of node.children || []) {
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
      const el = new MiniElement(tag, ownerDoc);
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
      if (parent && parent.nodeType === 1 && parent.children.length === 0) {
        parent._textContent += decodeEntities(tailText);
      }
    }
    return root.children;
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
      const listEl = el.querySelector('#o2-threads-list');
      return 38 + (listEl && !listEl.hidden ? measureNodeHeight(listEl) : 0);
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
      const body = el.children.find((c) => c.classList.contains('pt-ctask-body'));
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
        node.id === 'archived-pane' ||
        node.id === 'threads-cards' ||
        node.id === 'o2-threads-section' ||
        node.id === 'o2-threads-list' ||
        node.id === 'coord-tasks-groups' ||
        node.id === 'archived-list' ||
        node.id === 'coord-tasks-arch-sec-body' ||
        node.id === 'mem-topics-list'
      ) {
        let y = startY;
        if (node.id === 'o2-threads-section') y += 38;
        for (const ch of node.children) {
          y = walkVertical(ch, y);
        }
        return startY + measureNodeHeight(node);
      }
      if (node.classList.contains('pt-ctask-card')) {
        const body = node.children.find((c) => c.classList.contains('pt-ctask-body'));
        if (body && !body.hidden) {
          let y = startY + 104;
          for (const th of body.querySelectorAll('.o2-th')) {
            y = walkVertical(th, y);
          }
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
      const activePane = boardBody.children.find(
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
  overviewTopHeightFn = null,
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
      `    switchBoardTab,\n` +
      `    getState: () => ({\n` +
      `      boardScrollTop,\n` +
      `      currentTab,\n` +
      `      activeScopeKey,\n` +
      `      lastOverviewTopRenderKey,\n` +
      `      lastThreadsCardsRenderKey,\n` +
      `      archivedTasksSectionExpanded,\n` +
      `    }),\n` +
      `    setArchivedTasksExpanded: (v) => { archivedTasksSectionExpanded = Boolean(v); },\n` +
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
        getWorkspaceUris: async () => [getStateSnap().workspacePath || '/repo-scroll'],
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
      apiRevision: 20,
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
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 20;/);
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
    hooks.setArchivedTasksExpanded(true);
    doc.getElementById('coord-tasks-arch-sec-toggle').click();
    await new Promise((r) => setTimeout(r, 20));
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
