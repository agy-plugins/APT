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

const MIDDLE_DOT = '\u00b7';
const TRIANGLE_RE = /[\u25B2\u25BC\u25C0\u25B6\u25BA\u25C4\u25B3\u25BD\u25B8\u25BE\u25B4\u25BF\u25C2\u25B9\u25C3]/;

function readStrictLf(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  assert.equal(raw.charCodeAt(0) === 0xfeff, false, `${filePath} must not have UTF-8 BOM`);
  if (filePath.endsWith('.mjs')) {
    assert.equal(raw.includes('\r\n'), false, `${filePath} must use strict LF`);
  }
  return raw.replace(/\r\n/g, '\n');
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.ok(e >= 0, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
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
  const braceOpen = source.indexOf('{', parenClose);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];
  for (let i = braceOpen; i < source.length; i += 1) {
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
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length > 0 && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTpl = true;
      } else if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  assert.fail(`Unbalanced function ${fnName}`);
}

function extractCssRuleBlock(css, selectorPrefix) {
  const escaped = selectorPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|\\n)${escaped}`).exec(css);
  assert.ok(m, `Missing CSS rule block: ${selectorPrefix}`);
  const open = css.indexOf('{', m.index);
  assert.notEqual(open, -1, `Missing opening brace for ${selectorPrefix}`);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  assert.fail(`Unclosed CSS rule block: ${selectorPrefix}`);
}

function createMiniDom() {
  let parseFragment = null;

  function toCamel(attr) {
    return String(attr).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  }

  function toKebab(prop) {
    return String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
  }

  function parseAttrs(str) {
    const out = {};
    const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g;
    let m;
    while ((m = re.exec(str || '')) !== null) {
      const k = m[1];
      const v = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
      out[k] = v;
    }
    return out;
  }

  function decodeEntities(s) {
    return String(s || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  }

  function matchesSimple(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    const raw = sel.trim();
    if (!raw) return false;
    let rest = raw;
    let tagMatch = '';
    const tm = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tm) {
      tagMatch = tm[0].toLowerCase();
      rest = rest.slice(tm[0].length);
    }
    if (tagMatch && el.tagName.toLowerCase() !== tagMatch) return false;
    const tokenRe = /(#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]|:not\(([^)]+)\))/g;
    let matchedLen = 0;
    let m;
    while ((m = tokenRe.exec(rest)) !== null) {
      if (m.index !== matchedLen) return false;
      matchedLen += m[0].length;
      if (m[2] !== undefined && el.id !== m[2]) return false;
      if (m[3] !== undefined && !el.classList.contains(m[3])) return false;
      if (m[4] !== undefined) {
        const attrVal = el.getAttribute(m[4]);
        if (attrVal === null) return false;
        const expected = m[5] !== undefined ? m[5] : m[6] !== undefined ? m[6] : m[7];
        if (expected !== undefined && attrVal !== expected) return false;
      }
      if (m[8] !== undefined && matchesSimple(el, m[8])) return false;
    }
    return matchedLen === rest.length;
  }

  function matchesCompound(el, selector) {
    const parts = selector.trim().split(/\s+/);
    if (!parts.length) return false;
    if (!matchesSimple(el, parts[parts.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      const part = parts[i];
      while (cur && !matchesSimple(cur, part)) {
        cur = cur.parentNode;
      }
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  }

  function matchesSelector(el, selectorList) {
    return String(selectorList || '')
      .split(',')
      .some((s) => s.trim() && matchesCompound(el, s));
  }

  class MiniNode {
    constructor(nodeType, ownerDoc) {
      this.nodeType = nodeType;
      this._ownerDoc = ownerDoc;
      this.parentNode = null;
      this.childNodes = [];
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
    }
    appendChild(node) {
      if (node.nodeType === 11) {
        for (const c of [...node.childNodes]) this.appendChild(c);
        return node;
      }
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      if (newNode.nodeType === 11) {
        for (const c of [...newNode.childNodes]) this.insertBefore(c, refNode);
        return newNode;
      }
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
      const idx = this.childNodes.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      newNode.parentNode = this;
      this.childNodes.splice(idx, 0, newNode);
      return newNode;
    }
    removeChild(node) {
      const idx = this.childNodes.indexOf(node);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class MiniText extends MiniNode {
    constructor(text, ownerDoc) {
      super(3, ownerDoc);
      this.textContent = String(text || '');
    }
  }

  class MiniFragment extends MiniNode {
    constructor(ownerDoc) {
      super(11, ownerDoc);
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName, ownerDoc, attrStr = '') {
      super(1, ownerDoc);
      this.tagName = String(tagName || 'div').toUpperCase();
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this._attrs = new Map();
      this._listeners = new Map();
      this._classSet = new Set();
      this._style = {};
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.tabIndex = 0;

      const parsed = parseAttrs(attrStr);
      for (const [k, v] of Object.entries(parsed)) {
        this.setAttribute(k, decodeEntities(v));
      }

      const self = this;
      this.classList = {
        add: (...names) => names.filter(Boolean).forEach((n) => self._classSet.add(n)),
        remove: (...names) => names.filter(Boolean).forEach((n) => self._classSet.delete(n)),
        contains: (n) => self._classSet.has(n),
        toggle: (n, force) => {
          if (force === true) {
            self._classSet.add(n);
            return true;
          }
          if (force === false) {
            self._classSet.delete(n);
            return false;
          }
          if (self._classSet.has(n)) {
            self._classSet.delete(n);
            return false;
          }
          self._classSet.add(n);
          return true;
        },
      };

      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => self._attrs.get(`data-${toKebab(prop)}`),
          set: (_t, prop, val) => {
            self.setAttribute(`data-${toKebab(prop)}`, String(val));
            return true;
          },
          deleteProperty: (_t, prop) => {
            self.removeAttribute(`data-${toKebab(prop)}`);
            return true;
          },
        },
      );

      this.style = new Proxy(this._style, {
        set: (t, prop, val) => {
          t[prop] = val;
          return true;
        },
        get: (t, prop) => {
          if (prop === 'setProperty') return (k, v) => { t[k] = v; };
          if (prop === 'removeProperty') return (k) => { delete t[k]; };
          return t[prop] || '';
        },
      });
    }

    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    }
    get options() {
      return this.querySelectorAll('option');
    }
    get selectedOptions() {
      return this.options.filter((o) => o.selected || o.value === this.value);
    }
    get attributes() {
      return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
    }
    get id() {
      return this._attrs.get('id') || '';
    }
    set id(v) {
      this.setAttribute('id', String(v));
    }
    get className() {
      return [...this._classSet].join(' ');
    }
    set className(v) {
      this._classSet = new Set(String(v || '').split(/\s+/).filter(Boolean));
      if (this._classSet.size) this._attrs.set('class', [...this._classSet].join(' '));
      else this._attrs.delete('class');
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this.childNodes = [];
      const s = String(val ?? '');
      if (s) this.appendChild(new MiniText(s, this._ownerDoc));
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => (c.nodeType === 3 ? c.textContent : `<${c.tagName.toLowerCase()}>${c.innerHTML}</${c.tagName.toLowerCase()}>`))
        .join('');
    }
    set innerHTML(val) {
      this.childNodes = [];
      const raw = String(val || '');
      if (raw && parseFragment) {
        this.appendChild(parseFragment(raw, this._ownerDoc));
      }
    }
    getAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === 'class') return this._classSet.size ? [...this._classSet].join(' ') : null;
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    setAttribute(name, value) {
      const k = String(name).toLowerCase();
      const v = String(value ?? '');
      this._attrs.set(k, v);
      if (k === 'class') {
        this._classSet = new Set(v.split(/\s+/).filter(Boolean));
      } else if (k === 'hidden') {
        this.hidden = true;
      } else if (k === 'disabled') {
        this.disabled = true;
      } else if (k === 'checked') {
        this.checked = true;
      } else if (k === 'value') {
        this.value = v;
      } else if (k === 'tabindex') {
        this.tabIndex = Number(v);
      }
    }
    hasAttribute(name) {
      return this._attrs.has(String(name).toLowerCase());
    }
    removeAttribute(name) {
      const k = String(name).toLowerCase();
      this._attrs.delete(k);
      if (k === 'class') this._classSet.clear();
      else if (k === 'hidden') this.hidden = false;
      else if (k === 'disabled') this.disabled = false;
      else if (k === 'checked') this.checked = false;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    matches(selector) {
      return matchesSelector(this, selector);
    }
    querySelectorAll(selector) {
      const res = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (matchesSelector(c, selector)) res.push(c);
          walk(c);
        }
      };
      walk(this);
      return res;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      if (!this._listeners.has(type)) return;
      this._listeners.set(type, this._listeners.get(type).filter((f) => f !== fn));
    }
    dispatchEvent(ev) {
      const e = typeof ev === 'string' ? { type: ev } : ev;
      if (!e.target) e.target = this;
      if (typeof e.preventDefault !== 'function') e.preventDefault = () => {};
      if (typeof e.stopPropagation !== 'function') e.stopPropagation = () => {};
      let cur = this;
      let stopped = false;
      const origStop = e.stopPropagation;
      e.stopPropagation = () => {
        stopped = true;
        origStop();
      };
      while (cur && cur.nodeType === 1) {
        e.currentTarget = cur;
        const list = [...(cur._listeners.get(e.type) || [])];
        for (const fn of list) fn(e);
        if (stopped || e.bubbles === false) break;
        cur = cur.parentNode;
      }
      return true;
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      this._ownerDoc.activeElement = this;
    }
    scrollIntoView() {}
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
  }

  const VOID_TAGS = new Set(['meta', 'link', 'input', 'br', 'hr', 'img', 'path', 'line', 'circle', 'rect', 'polyline', 'polygon']);
  parseFragment = function parseFragmentImpl(html, ownerDoc) {
    const frag = new MiniFragment(ownerDoc);
    const stack = [frag];
    const tokenRe = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      if (m.index > last) {
        const txt = decodeEntities(html.slice(last, m.index));
        if (txt) stack[stack.length - 1].appendChild(new MiniText(txt, ownerDoc));
      }
      last = tokenRe.lastIndex;
      if (m[0].startsWith('<!--')) continue;
      const isClose = Boolean(m[1]);
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
      if (isClose) {
        while (stack.length > 1) {
          const top = stack.pop();
          if (top.tagName.toLowerCase() === tag) break;
        }
        continue;
      }
      const el = new MiniElement(tag, ownerDoc, attrStr);
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
    if (last < html.length) {
      const tail = decodeEntities(html.slice(last));
      if (tail) stack[stack.length - 1].appendChild(new MiniText(tail, ownerDoc));
    }
    return frag;
  };

  const doc = {
    visibilityState: 'visible',
    hidden: false,
    activeElement: null,
    _listeners: new Map(),
    documentElement: null,
    head: null,
    body: null,
    createElement: (tag) => new MiniElement(tag, doc),
    createTextNode: (t) => new MiniText(t, doc),
    getElementById(id) {
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.id === id) return c;
          const nested = walk(c);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this.documentElement);
    },
    querySelectorAll: (sel) => doc.documentElement.querySelectorAll(sel),
    querySelector: (sel) => doc.documentElement.querySelector(sel),
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!this._listeners.has(type)) return;
      this._listeners.set(type, this._listeners.get(type).filter((f) => f !== fn));
    },
    dispatchEvent(ev) {
      const e = typeof ev === 'string' ? { type: ev } : ev;
      for (const fn of [...(this._listeners.get(e.type) || [])]) fn(e);
    },
  };

  const html = readStrictLf(HTML_PATH);
  const htmlAttrsMatch = html.match(/<html([^>]*)>/i);
  doc.documentElement = new MiniElement('html', doc, htmlAttrsMatch ? htmlAttrsMatch[1] : '');
  const headMatch = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
  doc.head = new MiniElement('head', doc);
  if (headMatch) doc.head.appendChild(parseFragment(headMatch[1], doc));
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  doc.body = new MiniElement('body', doc);
  if (bodyMatch) doc.body.appendChild(parseFragment(bodyMatch[1], doc));
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  void toCamel;
  return { doc, docEl: doc.documentElement };
}

async function bootSandbox({ initialStorage = {}, storageMode = 'memory' } = {}) {
  const appSrc = readStrictLf(APP_JS_PATH);
  const { doc, docEl } = createMiniDom();
  const storageStore = new Map(Object.entries(initialStorage).map(([k, v]) => [String(k), String(v)]));
  const fetchUrls = [];
  const winListeners = new Map();
  const intervals = new Map();
  let nextIntervalId = 1;

  const defaultCaps = ['coordinator_tasks', 'thread_worktree_merge_request'];
  const fetchStub = async (rawUrl) => {
    const url = String(rawUrl || '');
    fetchUrls.push(url);
    const makeRes = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });
    const serverInfo = { apiRevision: 38, capabilities: defaultCaps };
    if (url.startsWith('/api/state')) {
      return makeRes({
        ok: true,
        scopeKey: '/repo-width',
        projectName: 'WidthDemo',
        currentBranch: 'dev',
        coordinator: { conversationId: 'conv-coord', title: '[Coordinator] WidthDemo' },
        threads: [{ threadId: 't-1', localId: 'thr-1', title: 'Working', bucket: 'working', archived: false }],
        decisions: [],
        tasks: [{ taskKey: 'tsk-1', localId: 'tsk-1', title: 'Task 1', status: 'active', threadIds: ['t-1'] }],
        serverInfo,
      });
    }
    if (url.startsWith('/api/models')) return makeRes({ ok: true, locale: 'en', models: [], serverInfo });
    if (url.startsWith('/api/settings')) {
      return makeRes({
        ok: true,
        scopeKey: '/repo-width',
        settings: { defaults: {}, projects: {} },
        effective: { scopeKey: '/repo-width', codex: {} },
        serverInfo,
      });
    }
    if (url.startsWith('/api/plugin_update')) return makeRes({ ok: true, supported: true, channel: 'stable', serverInfo });
    if (url.startsWith('/api/codex_probe')) {
      return makeRes({ ok: true, installed: false, loginStatus: { loggedIn: false }, serverInfo });
    }
    return makeRes({ ok: true, serverInfo });
  };

  const windowObj = {
    location: { search: '' },
    innerWidth: 1280,
    innerHeight: 800,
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
      getWorkspaceUris: async () => ['/repo-width'],
      getConversationId: async () => 'conv-coord',
      onWorkspaceChange: () => {},
      onConversationChange: () => {},
      ui: { toggleConversation: () => {} },
    },
    marked: { parse: (md) => `<p>${md}</p>`, use: () => {} },
    DOMPurify: { sanitize: (h) => h },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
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
        throw new Error('SecurityError: storage blocked');
      },
    });
  }

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__WIDTH_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    LAYOUT_WIDTH_MODE_STORAGE_KEY,\n` +
      `    LAYOUT_WIDTH_MODES,\n` +
      `    normalizeLayoutWidthMode,\n` +
      `    readLayoutWidthMode,\n` +
      `    writeLayoutWidthMode,\n` +
      `    applyLayoutWidthMode,\n` +
      `    getLayoutWidthMode,\n` +
      `    setLayoutWidthMode,\n` +
      `    resetGoalCompanionAppearanceDefaults,\n` +
      `    renderAppearanceSettingsCard,\n` +
      `    openSettingsScreen,\n` +
      `    closeSettingsScreen,\n` +
      `    applyLocale,\n` +
      `    resetScopeOnWorkspaceChange,\n` +
      `    isSettingsDraftDirty,\n` +
      `    getSettingsDirty: () => settingsDirtyByUser,\n` +
      `    getState: () => ({\n` +
      `      curLocale,\n` +
      `      layoutWidthMode,\n` +
      `      settingsScreenOpen,\n` +
      `    }),\n` +
      `  };\n})();\n`,
  );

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
    setInterval: (_fn, ms) => {
      const id = nextIntervalId++;
      intervals.set(id, ms);
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
    setTimeout: (fn) => {
      void fn;
      return 0;
    },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => {
      fn(0);
      return 1;
    },
    cancelAnimationFrame: () => {},
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(instrumentedAppSrc, sandbox);
  const hooks = sandbox.__WIDTH_HOOKS;
  await hooks.startPromise;
  return {
    doc,
    docEl,
    hooks,
    storageStore,
    fetchUrls,
    cleanup: () => {
      intervals.clear();
    },
  };
}

test('Static HTML, first-frame #pt-client-boot script, Appearance DOM & backend zero-touch isolation', () => {
  const html = readStrictLf(HTML_PATH);
  const appJs = readStrictLf(APP_JS_PATH);
  const mainMjs = readStrictLf(MAIN_MJS_PATH);
  const selfSrc = readStrictLf(SELF_PATH);

  for (const [name, src] of [
    ['index.html', html],
    ['app.js', appJs],
    ['layout-width-fill-ui.test.mjs', selfSrc],
  ]) {
    assert.equal(src.includes(MIDDLE_DOT), false, `${name} must contain zero U+00B7`);
    assert.equal(TRIANGLE_RE.test(src), false, `${name} must contain zero Unicode triangles`);
  }

  // 1. Default <html data-layout-width="wide"> & pre-stylesheet #pt-client-boot inline script
  assert.match(html, /<html\b[^>]*\bdata-status-tint="off"[^>]*\bdata-layout-width="wide"/);
  const bootMatch = html.match(/<script\s+id="pt-client-boot">([\s\S]*?)<\/script>/);
  assert.ok(bootMatch, 'index.html must include inline <script id="pt-client-boot">');
  const bootIdx = html.indexOf('<script id="pt-client-boot">');
  const cssLinkIdx = html.indexOf('<link rel="stylesheet" href="/theme.css">');
  assert.ok(bootIdx > 0 && cssLinkIdx > bootIdx, '#pt-client-boot must execute before /theme.css link');

  // Execute extracted #pt-client-boot script across persisted, missing, invalid & throwing storage cases
  for (const [label, storageFactory, expected] of [
    ['fixed', () => ({ getItem: () => 'fixed' }), 'fixed'],
    ['wide', () => ({ getItem: () => 'wide' }), 'wide'],
    ['fill', () => ({ getItem: () => 'fill' }), 'fill'],
    ['missing', () => ({ getItem: () => null }), 'wide'],
    ['invalid', () => ({ getItem: () => 'ultra' }), 'wide'],
    ['throwing', () => { throw new Error('blocked'); }, 'wide'],
  ]) {
    const dataset = {};
    const bootCtx = {
      document: { documentElement: { dataset } },
    };
    Object.defineProperty(bootCtx, 'localStorage', {
      get() {
        return storageFactory();
      },
    });
    vm.createContext(bootCtx);
    vm.runInContext(bootMatch[1], bootCtx);
    assert.equal(dataset.layoutWidth, expected, `#pt-client-boot failed for case: ${label}`);
  }

  // 2. #settings-appearance-card layout-width radiogroup & card ordering preserved
  const settingsBodyHtml = sliceBetween(html, '<div class="settings-body">', '<!-- ==================== VIEW D:');
  const appearanceStart = settingsBodyHtml.indexOf('id="settings-appearance-card"');
  const updateStart = settingsBodyHtml.indexOf('id="settings-update-card"');
  assert.ok(appearanceStart > 0 && updateStart > appearanceStart);
  const appearanceHtml = settingsBodyHtml.slice(appearanceStart, updateStart);

  for (const marker of [
    'id="lbl-set-layout-width"',
    'id="set-layout-width-seg"',
    'role="radiogroup"',
    'aria-labelledby="lbl-set-layout-width"',
    'data-layout-width-opt="fixed"',
    'data-layout-width-opt="wide"',
    'data-layout-width-opt="fill"',
    'id="desc-set-layout-width"',
  ]) {
    assert.ok(appearanceHtml.includes(marker), `#settings-appearance-card missing ${marker}`);
  }
  for (const opt of ['fixed', 'wide', 'fill']) {
    const btnLine = appearanceHtml.split('\n').find((l) => l.includes(`data-layout-width-opt="${opt}"`)) || '';
    assert.ok(btnLine.includes('role="radio"'), `button ${opt} must declare role="radio"`);
    assert.ok(btnLine.includes('class="seg-btn'), `button ${opt} must reuse .seg-btn`);
    assert.ok(btnLine.includes(`aria-checked="${opt === 'wide' ? 'true' : 'false'}"`), `button ${opt} default aria-checked mismatch`);
    assert.equal(btnLine.includes('aria-pressed'), false, `button ${opt} must not mix aria-pressed with role="radio"`);
  }

  const codexIdx = settingsBodyHtml.indexOf('id="settings-codex-card"');
  const dossierIdx = settingsBodyHtml.indexOf('id="settings-dossier-auto-card"');
  const uiLangIdx = settingsBodyHtml.indexOf('id="settings-ui-language-card"');
  assert.ok(
    codexIdx > 0 &&
      dossierIdx > codexIdx &&
      uiLangIdx > dossierIdx &&
      appearanceStart > uiLangIdx &&
      updateStart > appearanceStart,
    '5-card order codex < dossier-auto < ui-language < appearance < update must stay intact',
  );

  assert.equal(/data-layout-mode|apt\.layoutMode/i.test(html + appJs), false, 'Must never reintroduce layoutMode');
  assert.match(mainMjs, /const SERVER_API_REVISION = 40;/);
  assert.ok(mainMjs.includes("'ui_prefs_persistence'"), 'rev 40 must expose ui_prefs_persistence capability');
});

test('CSS 3-mode layout width & fill rules, 1400px master rail & strict redlines', () => {
  const cssRaw = readStrictLf(CSS_PATH);
  const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');

  assert.equal(cssRaw.includes(MIDDLE_DOT), false, 'theme.css must contain zero U+00B7');
  assert.equal(TRIANGLE_RE.test(cssRaw), false, 'theme.css must contain zero Unicode triangles');
  const infMatches = css.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `Expected strictly 19 infinite rules, got ${infMatches.length}`);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(css), false);
  assert.equal(/--pt-surface\b(?!-)/.test(css), false);

  // Wide / default
  const rootBlk = extractCssRuleBlock(css, ':root {');
  assert.match(rootBlk, /--pt-col:\s*1440px;/);
  assert.match(
    rootBlk,
    /--pt-inline:\s*max\(clamp\(var\(--pt-pad-x\),\s*2\.1%,\s*40px\),\s*calc\(\(100% - var\(--pt-col\)\) \/ 2\)\);/,
  );
  const wideBlk = extractCssRuleBlock(css, ':root[data-layout-width="wide"] {');
  assert.match(wideBlk, /--pt-col:\s*1440px;/);
  assert.match(
    wideBlk,
    /--pt-inline:\s*max\(clamp\(var\(--pt-pad-x\),\s*2\.1%,\s*40px\),\s*calc\(\(100% - var\(--pt-col\)\) \/ 2\)\);/,
  );
  const settingsWideBlk = extractCssRuleBlock(css, '#settings-screen {');
  assert.match(settingsWideBlk, /--pt-col:\s*1040px;/);
  assert.match(
    settingsWideBlk,
    /--pt-inline:\s*max\(clamp\(var\(--pt-pad-x\),\s*2\.1%,\s*40px\),\s*calc\(\(100% - var\(--pt-col\)\) \/ 2\)\);/,
  );

  // Fixed
  const fixedBlk = extractCssRuleBlock(css, ':root[data-layout-width="fixed"] {');
  assert.match(fixedBlk, /--pt-col:\s*960px;/);
  assert.match(fixedBlk, /--pt-inline:\s*max\(var\(--pt-pad-x\),\s*calc\(\(100% - var\(--pt-col\)\) \/ 2\)\);/);
  const settingsFixedBlk = extractCssRuleBlock(css, ':root[data-layout-width="fixed"] #settings-screen {');
  assert.match(settingsFixedBlk, /--pt-col:\s*920px;/);
  assert.match(settingsFixedBlk, /--pt-inline:\s*max\(var\(--pt-pad-x\),\s*calc\(\(100% - var\(--pt-col\)\) \/ 2\)\);/);

  // Fill
  const fillBlk = extractCssRuleBlock(css, ':root[data-layout-width="fill"] {');
  assert.match(fillBlk, /--pt-col:\s*100%;/);
  assert.match(fillBlk, /--pt-inline:\s*clamp\(var\(--pt-pad-x\),\s*1\.6%,\s*28px\);/);
  const settingsFillBlk = extractCssRuleBlock(css, ':root[data-layout-width="fill"] #settings-screen {');
  assert.match(settingsFillBlk, /--pt-col:\s*1240px;/);
  assert.match(
    settingsFillBlk,
    /--pt-inline:\s*max\(clamp\(var\(--pt-pad-x\),\s*1\.6%,\s*28px\),\s*calc\(\(100% - var\(--pt-col\)\) \/ 2\)\);/,
  );

  // Shared View D / Settings contracts intact
  const settingsBodyBlk = extractCssRuleBlock(css, '.settings-body {');
  assert.match(settingsBodyBlk, /padding:\s*0 var\(--pt-inline\) 32px;\s*scroll-padding-top:\s*56px;/);
  assert.match(
    css,
    /@media\s*\(max-width:\s*760px\)\s*\{[^}]*\.board-body,\s*\.main,\s*\.settings-body,\s*\.pt-dossier-body\s*\{[^}]*padding-left:\s*var\(--pt-pad-x\);[^}]*padding-right:\s*var\(--pt-pad-x\);/s,
  );

  // Master rail 1400px -> 380px with zero light override after it
  const wide1400 = /@container\s+pt-threads\s*\(min-width:\s*1400px\)\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(wide1400, 'Missing @container pt-threads (min-width: 1400px)');
  assert.match(wide1400[1], /\.pt-threads-master-detail\s*\{[^}]*--pt-master-col:\s*380px;/s);
  const after1400 = css.slice(wide1400.index + wide1400[0].length);
  assert.equal(/:root\[data-theme="light"\]\s+\.pt-threads-master(?:-detail)?\s*\{/.test(after1400), false);
});

test('Unit VM & I18N symmetry: normalizeLayoutWidthMode, applyLayoutWidthMode, setLayoutWidthMode & 3-locale keys', () => {
  const app = readStrictLf(APP_JS_PATH);
  new vm.Script(app, { filename: 'app.js' });

  // 1. Validate 3-locale I18N symmetry dynamically without hardcoding total key count
  const i18nSlice = sliceBetween(app, 'const I18N = {', '\n  let curLocale =');
  const i18nSandbox = { Map, Set, Array, Object, String, Number, Boolean, Date };
  vm.createContext(i18nSandbox);
  vm.runInContext(`${i18nSlice}\nglobalThis.__I18N = I18N;`, i18nSandbox);
  const i18n = i18nSandbox.__I18N;
  const enKeys = Object.keys(i18n.en).sort();
  assert.deepEqual(Object.keys(i18n['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18n['zh-TW']).sort(), enKeys);

  const newKeys = [
    'setLayoutWidthLabel',
    'setLayoutWidthDesc',
    'layoutWidthFixed',
    'layoutWidthWide',
    'layoutWidthFill',
    'layoutWidthApplied',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of newKeys) {
      const val = String(i18n[loc]?.[k] || '').trim();
      assert.ok(val.length > 0, `${loc}.${k} must be non-empty`);
      assert.equal(val.includes(MIDDLE_DOT), false, `${loc}.${k} must not contain U+00B7`);
      assert.equal(TRIANGLE_RE.test(val), false, `${loc}.${k} must not contain Unicode triangles`);
    }
    assert.ok(i18n[loc].layoutWidthApplied.includes('{mode}'), `${loc}.layoutWidthApplied must retain {mode}`);
  }

  // 2. Extract real production functions and verify storage + DOM + toast + error resilience
  const storageSlice = sliceBetween(
    app,
    '  const LAYOUT_WIDTH_MODE_STORAGE_KEY =',
    '\n  const STATUS_TINT_MODE_STORAGE_KEY =',
  );
  const getterSlice = extractBalancedFn(app, 'getLayoutWidthMode');
  const setterSlice = extractBalancedFn(app, 'setLayoutWidthMode');

  const store = new Map();
  let throwStorage = false;
  const { docEl } = createMiniDom();
  const toasts = [];
  const ctx = vm.createContext({
    document: { documentElement: docEl },
    getSafeLocalStorage: () => {
      if (throwStorage) throw new Error('SecurityError');
      return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
      };
    },
    layoutWidthMode: 'wide',
    renderAppearanceSettingsCard: () => {},
    L: () => i18n['zh-CN'],
    flashToast: (msg, tone, durationMs) => toasts.push({ msg, tone, durationMs }),
  });

  vm.runInContext(
    `${storageSlice}\n${getterSlice}\n${setterSlice}\n` +
      `this.normalizeLayoutWidthMode = normalizeLayoutWidthMode;\n` +
      `this.readLayoutWidthMode = readLayoutWidthMode;\n` +
      `this.writeLayoutWidthMode = writeLayoutWidthMode;\n` +
      `this.applyLayoutWidthMode = applyLayoutWidthMode;\n` +
      `this.getLayoutWidthMode = getLayoutWidthMode;\n` +
      `this.setLayoutWidthMode = setLayoutWidthMode;\n`,
    ctx,
  );

  assert.equal(ctx.readLayoutWidthMode(), 'wide');
  assert.equal(ctx.getLayoutWidthMode(), 'wide');
  for (const bad of ['', null, undefined, 'FIXED', 'ultra', 123]) {
    assert.equal(ctx.normalizeLayoutWidthMode(bad), 'wide');
    if (bad == null) store.delete('apt.layoutWidthMode');
    else store.set('apt.layoutWidthMode', String(bad));
    assert.equal(ctx.readLayoutWidthMode(), 'wide');
  }

  assert.equal(ctx.setLayoutWidthMode('fill'), 'fill');
  assert.equal(store.get('apt.layoutWidthMode'), 'fill');
  assert.equal(docEl.dataset.layoutWidth, 'fill');
  assert.equal(docEl.getAttribute('data-layout-width'), 'fill');
  assert.equal(ctx.getLayoutWidthMode(), 'fill');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].msg, '面板宽度风格已切换为：铺满');

  // Repeating current value does not spam duplicate toast; silent option suppresses toast
  assert.equal(ctx.setLayoutWidthMode('fill'), 'fill');
  assert.equal(toasts.length, 1);
  assert.equal(ctx.setLayoutWidthMode('fixed', { silent: true }), 'fixed');
  assert.equal(toasts.length, 1);
  assert.equal(docEl.dataset.layoutWidth, 'fixed');

  // Throwing localStorage falls back cleanly without crashing
  throwStorage = true;
  assert.equal(ctx.readLayoutWidthMode(), 'wide');
  assert.equal(ctx.writeLayoutWidthMode('wide'), false);
  assert.equal(ctx.setLayoutWidthMode('wide'), 'wide');
  assert.equal(docEl.dataset.layoutWidth, 'wide');
});

test('Full app.js sandbox: boot restoration, click & keyboard switching, 3-locale live update & zero backend dirty state', async () => {
  // 1. Corrupted localStorage falls back to 'wide'
  const envFallback = await bootSandbox({ initialStorage: { 'apt.layoutWidthMode': 'invalid_mode' } });
  try {
    assert.equal(envFallback.hooks.getLayoutWidthMode(), 'wide');
    assert.equal(envFallback.docEl.dataset.layoutWidth, 'wide');
    assert.equal(envFallback.docEl.getAttribute('data-layout-width'), 'wide');
  } finally {
    envFallback.cleanup();
  }

  // 2. Persisted 'fill' restores cleanly on boot and switches via click + keyboard without dirtying backend settings
  const env = await bootSandbox({ initialStorage: { 'apt.layoutWidthMode': 'fill' } });
  try {
    const { doc, docEl, hooks, storageStore, fetchUrls } = env;
    assert.equal(hooks.getLayoutWidthMode(), 'fill');
    assert.equal(docEl.dataset.layoutWidth, 'fill');

    hooks.openSettingsScreen();
    const card = doc.getElementById('settings-appearance-card');
    const seg = doc.getElementById('set-layout-width-seg');
    const lbl = doc.getElementById('lbl-set-layout-width');
    const desc = doc.getElementById('desc-set-layout-width');
    const toastEl = doc.getElementById('settings-toast');
    assert.ok(card && seg && lbl && desc && toastEl);

    const btnFixed = seg.querySelector('[data-layout-width-opt="fixed"]');
    const btnWide = seg.querySelector('[data-layout-width-opt="wide"]');
    const btnFill = seg.querySelector('[data-layout-width-opt="fill"]');
    assert.ok(btnFixed && btnWide && btnFill);

    assert.equal(btnFill.classList.contains('active'), true);
    assert.equal(btnFill.getAttribute('aria-checked'), 'true');
    assert.equal(btnFill.getAttribute('tabindex'), '0');
    assert.equal(btnFixed.getAttribute('tabindex'), '-1');

    const fetchCountBefore = fetchUrls.length;

    // Click -> fixed
    btnFixed.click();
    assert.equal(hooks.getLayoutWidthMode(), 'fixed');
    assert.equal(storageStore.get('apt.layoutWidthMode'), 'fixed');
    assert.equal(docEl.dataset.layoutWidth, 'fixed');
    assert.equal(btnFixed.classList.contains('active'), true);
    assert.equal(btnFixed.getAttribute('aria-checked'), 'true');
    assert.equal(btnFill.getAttribute('aria-checked'), 'false');
    assert.equal(toastEl.textContent, 'Panel layout width set to Fixed');
    assert.equal(hooks.getSettingsDirty(), false);
    assert.equal(hooks.isSettingsDraftDirty(), false);
    assert.equal(fetchUrls.slice(fetchCountBefore).some((u) => u.includes('/api/settings_save')), false);

    // Keyboard navigation: ArrowRight (fixed -> wide), End (wide -> fill), Home (fill -> fixed), ArrowLeft (fixed -> fill)
    btnFixed.focus();
    btnFixed.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true });
    assert.equal(hooks.getLayoutWidthMode(), 'wide');
    assert.equal(doc.activeElement, btnWide);
    assert.equal(btnWide.getAttribute('tabindex'), '0');
    assert.equal(toastEl.textContent, 'Panel layout width set to Wide');

    btnWide.dispatchEvent({ type: 'keydown', key: 'End', bubbles: true });
    assert.equal(hooks.getLayoutWidthMode(), 'fill');
    assert.equal(doc.activeElement, btnFill);

    btnFill.dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true });
    assert.equal(hooks.getLayoutWidthMode(), 'fixed');
    assert.equal(doc.activeElement, btnFixed);

    btnFixed.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true });
    assert.equal(hooks.getLayoutWidthMode(), 'fill');
    assert.equal(doc.activeElement, btnFill);

    // 3-locale refresh
    hooks.applyLocale('zh-CN');
    assert.equal(lbl.textContent, '面板宽度与填充风格');
    assert.equal(btnFixed.textContent, '固定');
    assert.equal(btnWide.textContent, '宽幅');
    assert.equal(btnFill.textContent, '铺满');
    assert.ok(desc.textContent.length > 0 && !desc.textContent.includes(MIDDLE_DOT));

    hooks.applyLocale('zh-TW');
    assert.equal(lbl.textContent, '面板寬度與填充風格');
    assert.equal(btnWide.textContent, '寬幅');
    assert.equal(btnFill.textContent, '鋪滿');
    btnWide.click();
    assert.equal(toastEl.textContent, '面板寬度風格已切換為：寬幅');

    // Workspace switch keeps user preference intact
    btnFill.click();
    hooks.resetScopeOnWorkspaceChange('/repo-other');
    assert.equal(hooks.getLayoutWidthMode(), 'fill');
    assert.equal(docEl.dataset.layoutWidth, 'fill');

    // Reset defaults returns to 'wide' silently without backend call or dirtying
    doc.getElementById('btn-appearance-reset').click();
    assert.equal(hooks.getLayoutWidthMode(), 'wide');
    assert.equal(storageStore.get('apt.layoutWidthMode'), 'wide');
    assert.equal(docEl.dataset.layoutWidth, 'wide');
    assert.equal(hooks.getSettingsDirty(), false);
    assert.equal(hooks.isSettingsDraftDirty(), false);
    assert.equal(fetchUrls.slice(fetchCountBefore).some((u) => u.includes('/api/settings_save')), false);
  } finally {
    env.cleanup();
  }
});
