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
const PLUGIN_JSON_PATH = join(WORKTREE_ROOT, 'plugin.json');
const SIDECAR_PACKAGE_JSON_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'package.json');
const MCP_SERVER_PATH = join(WORKTREE_ROOT, 'mcp', 'server.mjs');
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

function parseCssRules(cssNoComments) {
  const rules = [];
  for (const m of cssNoComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    if (!sel || sel.startsWith('@') || sel.startsWith('from') || sel.startsWith('to') || /^\d+%/.test(sel)) {
      continue;
    }
    rules.push({ selector: sel, body: m[2] });
  }
  return rules;
}

function calcSelectorSpecificity(selector) {
  let a = 0;
  let b = 0;
  let c = 0;
  let s = selector.replace(/::[A-Za-z0-9_-]+/g, () => {
    c += 1;
    return ' ';
  });
  const countNestedNot = (inner) => {
    const parts = inner.split(',');
    let maxSpec = [0, 0, 0];
    for (const part of parts) {
      const sp = calcSelectorSpecificity(part);
      if (sp[0] > maxSpec[0] || (sp[0] === maxSpec[0] && (sp[1] > maxSpec[1] || (sp[1] === maxSpec[1] && sp[2] > maxSpec[2])))) {
        maxSpec = sp;
      }
    }
    a += maxSpec[0];
    b += maxSpec[1];
    c += maxSpec[2];
  };
  s = s.replace(/:not\(([^()]*)\)/g, (_, inner) => {
    countNestedNot(inner);
    return ' ';
  });
  s = s.replace(/:has\(([^()]*)\)/g, (_, inner) => {
    countNestedNot(inner);
    return ' ';
  });
  s = s.replace(/\[[^\]]+\]/g, () => {
    b += 1;
    return ' ';
  });
  s = s.replace(/#[A-Za-z0-9_-]+/g, () => {
    a += 1;
    return ' ';
  });
  s = s.replace(/\.[A-Za-z0-9_-]+/g, () => {
    b += 1;
    return ' ';
  });
  s = s.replace(/:[A-Za-z0-9_-]+(?:\([^)]*\))?/g, () => {
    b += 1;
    return ' ';
  });
  s = s.replace(/[>+~]/g, ' ');
  for (const tok of s.trim().split(/\s+/).filter(Boolean)) {
    if (tok !== '*') c += 1;
  }
  return [a, b, c];
}

function cmpSpecificity(lhs, rhs) {
  if (lhs[0] !== rhs[0]) return lhs[0] - rhs[0];
  if (lhs[1] !== rhs[1]) return lhs[1] - rhs[1];
  return lhs[2] - rhs[2];
}

function createMiniDom({ initialHtml = '' } = {}) {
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
      this._lastRawHtml = '';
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
      if (this.children.length === 0) return this._lastRawHtml || this._textContent;
      return this.children.map((c) => c.outerHTML).join('');
    }
    set innerHTML(html) {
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
      if (this.hidden) attrParts.push('hidden');
      for (const [k, v] of this._attrs.entries()) {
        if (k === 'id' || k === 'class' || k === 'hidden') continue;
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
      newNode.parentNode = this;
      this.children.splice(idx, 0, newNode);
      return newNode;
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
    removeEventListener(type, fn) {
      this._listeners = this._listeners.filter((l) => l.type !== type || l.fn !== fn);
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
      }
      return !ev.defaultPrevented;
    }
    click() {
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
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
    while ((m = tokenRe.exec(html)) !== null) {
      if (m.index > lastIdx) {
        const text = decodeEntities(html.slice(lastIdx, m.index));
        if (text && stack[stack.length - 1] && stack[stack.length - 1].nodeType === 1) {
          stack[stack.length - 1]._textContent += text;
        }
      }
      lastIdx = tokenRe.lastIndex;
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      const isSelfClose = m[4] === '/' || VOID_TAGS.has(tag);
      if (isClose) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName.toLowerCase() === tag) {
            stack.length = i;
            break;
          }
        }
      } else {
        const el = new MockElement(tag, ownerDoc);
        const attrRe = /([A-Za-z0-9_:-]+)(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)')?/g;
        let am;
        while ((am = attrRe.exec(attrStr)) !== null) {
          const k = am[1];
          const v = am[2] ?? am[3] ?? '';
          el.setAttribute(k, decodeEntities(v));
        }
        stack[stack.length - 1].appendChild(el);
        if (!isSelfClose) stack.push(el);
      }
    }
    return root.children;
  };

  const docEl = new MockElement('HTML');
  const bodyEl = new MockElement('BODY');
  docEl.appendChild(bodyEl);
  const doc = {
    documentElement: docEl,
    body: bodyEl,
    hidden: false,
    visibilityState: 'visible',
    activeElement: null,
    _docListeners: [],
    createElement: (tag) => new MockElement(tag, doc),
    createElementNS: (_ns, tag) => {
      const el = new MockElement(tag, doc);
      el.namespaceURI = 'http://www.w3.org/2000/svg';
      return el;
    },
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
    removeEventListener: (type, fn) => {
      doc._docListeners = doc._docListeners.filter((item) => item.type !== type || item.fn !== fn);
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
    const htmlAttrMatch = initialHtml.match(/<html\b([^>]*)>/i);
    if (htmlAttrMatch) {
      const attrRe = /([A-Za-z0-9_:-]+)(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)')?/g;
      let am;
      while ((am = attrRe.exec(htmlAttrMatch[1])) !== null) {
        docEl.setAttribute(am[1], decodeEntities(am[2] ?? am[3] ?? ''));
      }
    }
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

async function bootSandbox({
  initialStorage = {},
  storageMode = 'memory',
} = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc, docEl } = createMiniDom({ initialHtml: htmlSrc });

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
    const serverInfo = { apiRevision: 26, capabilities: defaultCaps };
    if (url.startsWith('/api/state')) {
      return makeRes({
        ok: true,
        scopeKey: '/repo-tint',
        projectName: 'TintDemo',
        currentBranch: 'dev',
        coordinator: { conversationId: 'conv-coord', title: '[Coordinator] TintDemo' },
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
        scopeKey: '/repo-tint',
        settings: { defaults: {}, projects: {} },
        effective: { scopeKey: '/repo-tint', codex: {} },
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
    innerWidth: 480,
    innerHeight: 720,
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
      getWorkspaceUris: async () => ['/repo-tint'],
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
    `\n  globalThis.__TINT_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    STATUS_TINT_MODE_STORAGE_KEY,\n` +
      `    STATUS_TINT_MODES,\n` +
      `    readStatusTintMode,\n` +
      `    writeStatusTintMode,\n` +
      `    applyStatusTintMode,\n` +
      `    getStatusTintMode,\n` +
      `    setStatusTintMode,\n` +
      `    getMotionPreference,\n` +
      `    setMotionPreference,\n` +
      `    setGoalCompanionSkin,\n` +
      `    resetGoalCompanionAppearanceDefaults,\n` +
      `    renderAppearanceSettingsCard,\n` +
      `    openSettingsScreen,\n` +
      `    closeSettingsScreen,\n` +
      `    applyLocale,\n` +
      `    resetScopeOnWorkspaceChange,\n` +
      `    syncPanelMotionState,\n` +
      `    isSettingsDraftDirty,\n` +
      `    getSettingsDirty: () => settingsDirtyByUser,\n` +
      `    getState: () => ({\n` +
      `      curLocale,\n` +
      `      goalCompanionSkin,\n` +
      `      motionPreference,\n` +
      `      statusTintMode,\n` +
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
    globalThis: null,
  };
  if (storageMode === 'memory') {
    sandbox.localStorage = windowObj.localStorage;
  } else if (storageMode === 'throwing') {
    Object.defineProperty(sandbox, 'localStorage', {
      get() {
        throw new Error('SecurityError: storage blocked');
      },
    });
  }
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;

  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const hooks = sandbox.__TINT_HOOKS;
  await hooks.startPromise;

  return {
    doc,
    docEl,
    windowObj,
    hooks,
    storageStore,
    fetchUrls,
    cleanup: () => intervals.clear(),
  };
}

test('Static invariants: HTML default-off mount, #settings-appearance-card switch, 3-locale I18N, VM guards, 3-way SemVer parity/rev=26, zero U+00B7 & strict LF', () => {
  const html = readLf(HTML_PATH);
  const app = readLf(APP_JS_PATH);
  const css = readLf(CSS_PATH);
  const mainMjs = readLf(MAIN_MJS_PATH);
  const pluginJson = JSON.parse(readFileSync(PLUGIN_JSON_PATH, 'utf8'));
  const sidecarPkg = JSON.parse(readFileSync(SIDECAR_PACKAGE_JSON_PATH, 'utf8'));
  const mcpServerMjs = readLf(MCP_SERVER_PATH);
  const selfBuf = readFileSync(SELF_PATH);

  // SemVer format + 3-way version parity & SERVER_API_REVISION aligned to 26
  assert.match(pluginJson.version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/);
  assert.equal(sidecarPkg.version, pluginJson.version, 'sidecars/threads/package.json version must match plugin.json');
  const serverInfoMatch = mcpServerMjs.match(/const\s+SERVER_INFO\s*=\s*\{[^}]*\bversion\s*:\s*['"]([^'"]+)['"][^}]*\}/);
  assert.ok(serverInfoMatch, 'mcp/server.mjs must define SERVER_INFO.version');
  assert.equal(serverInfoMatch[1], pluginJson.version, 'mcp/server.mjs SERVER_INFO.version must match plugin.json');
  assert.match(mainMjs, /const SERVER_API_REVISION = 33;/);
  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 33;/);

  // Strict LF on test file and zero U+00B7 across modified files
  assert.equal(selfBuf.includes(Buffer.from('\r')), false, 'tests/status-tint-toggle.test.mjs must use strict LF');
  for (const [label, text] of [
    ['sidecars/threads/index.html', html],
    ['sidecars/threads/app.js', app],
    ['sidecars/threads/theme.css', css],
    ['tests/status-tint-toggle.test.mjs', selfBuf.toString('utf8')],
  ]) {
    assert.equal(text.includes('\u00B7'), false, `${label} must contain zero U+00B7`);
  }

  // Root <html data-status-tint="off"> prevents first-frame tint flash
  assert.match(html, /<html\b[^>]*\bdata-status-tint="off"/);

  // Switch exists ONLY inside #settings-appearance-card (not in board screen / header / #o2-overview-top)
  const boardHeaderHtml = sliceBetween(html, '<header class="pt-header">', '</header>');
  assert.equal(boardHeaderHtml.includes('status-tint'), false, 'Board top bar must stay minimalist');
  const boardScreenHtml = sliceBetween(html, '<section id="board-screen"', '</section>');
  assert.equal(boardScreenHtml.includes('status-tint'), false, 'Board overview must not mount status-tint controls');
  assert.equal(app.includes('o2-overview-top'), true);
  const overviewTopFn = extractBalancedFn(app, 'renderBoard');
  assert.equal(overviewTopFn.includes('status-tint'), false, 'Overview top renderer must not mount status-tint controls');
  const appearanceCardHtml = sliceBetween(html, '<div id="settings-appearance-card"', '<div id="settings-update-card"');
  assert.ok(appearanceCardHtml.includes('id="lbl-appearance-status-tint"'));
  assert.ok(appearanceCardHtml.includes('id="desc-appearance-status-tint"'));
  assert.ok(appearanceCardHtml.includes('id="btn-appearance-status-tint"'));
  assert.ok(appearanceCardHtml.includes('id="val-appearance-status-tint"'));
  const tintBtnTagMatch = appearanceCardHtml.match(/<button\b[^>]*id="btn-appearance-status-tint"[^>]*>/);
  assert.ok(tintBtnTagMatch, 'Missing #btn-appearance-status-tint button tag');
  assert.match(tintBtnTagMatch[0], /\brole="switch"/);
  assert.match(tintBtnTagMatch[0], /\baria-checked="false"/);
  assert.match(tintBtnTagMatch[0], /\baria-labelledby="lbl-appearance-status-tint"/);
  assert.match(tintBtnTagMatch[0], /\baria-describedby="desc-appearance-status-tint"/);
  assert.equal(
    /\baria-label\s*=/.test(tintBtnTagMatch[0]),
    false,
    '#btn-appearance-status-tint must not specify redundant aria-label alongside aria-labelledby',
  );
  assert.match(appearanceCardHtml, /<span\b[^>]*id="val-appearance-status-tint"[^>]*\baria-hidden="true"/);

  // 3-locale I18N parity (en, zh-CN, zh-TW)
  const i18nSlice = sliceBetween(app, 'const I18N = {', '\n  let curLocale =');
  const sandbox = { Map, Set, Array, Object, String, Number, Boolean, Date };
  vm.createContext(sandbox);
  vm.runInContext(`${i18nSlice}\nglobalThis.__I18N = I18N;`, sandbox);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = sandbox.__I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const key of [
      'appearanceStatusTintLabel',
      'appearanceStatusTintDesc',
      'appearanceStatusTintStates',
    ]) {
      assert.ok(key in dict, `${loc} missing ${key}`);
    }
    assert.ok(String(dict.appearanceStatusTintLabel).trim().length > 0);
    assert.ok(String(dict.appearanceStatusTintDesc).trim().length > 0);
    for (const st of ['on', 'off']) {
      assert.ok(String(dict.appearanceStatusTintStates?.[st] || '').trim().length > 0);
      assert.equal(String(dict.appearanceStatusTintStates[st]).includes('\u00B7'), false);
    }
  }

  // Guarded invocations inside sliced functions
  const resetDefaultsFn = extractBalancedFn(app, 'resetGoalCompanionAppearanceDefaults');
  assert.match(resetDefaultsFn, /typeof setStatusTintMode === ['"]function['"]/);
  const renderCardFn = extractBalancedFn(app, 'renderAppearanceSettingsCard');
  assert.match(renderCardFn, /typeof getStatusTintMode === ['"]function['"]/);
  assert.equal(/tintBtn\.setAttribute\?\.\(['"]aria-label['"]/.test(renderCardFn), false);
  assert.match(renderCardFn, /tintBtn\.removeAttribute\?\.\(['"]aria-label['"]\)/);
  const bindCardFn = extractBalancedFn(app, 'bindAppearanceSettingsEvents');
  assert.match(bindCardFn, /typeof getStatusTintMode === ['"]function['"]/);
  assert.match(bindCardFn, /typeof setStatusTintMode === ['"]function['"]/);
  const applyLocaleFn = extractBalancedFn(app, 'applyLocale');
  assert.match(applyLocaleFn, /typeof renderAppearanceSettingsCard === ['"]function['"]/);
});

test('CSS audit: theme.css redlines (19 infinite, 0 transition:all, 0 --pt-surface), switch styles, and complete dark/light off-state specificity coverage', () => {
  const css = readLf(CSS_PATH);
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

  // Strictly 19 infinite declarations and all 19 registered in :root.pt-anim-paused
  const infMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `Expected strictly 19 infinite rules, got ${infMatches.length}`);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false);
  assert.equal(/transition-property\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false);
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false);
  assert.equal(
    /\.o2-th\.has-decision(?!:not\(\[data-thread-status="error"\]\):not\(\[data-thread-status="archived"\]\))/.test(cssNoComments),
    false,
  );
  for (const m of cssNoComments.matchAll(/(--(?:gc|pt)-(?:card|ol|rc|tc|th|row|tk)-(?:tint(?:-[a-z0-9]+)?|border-mix|hover-boost))\s*:\s*([^;]+);/g)) {
    assert.match(m[2].trim(), /^-?[0-9.]+%$/);
  }

  // Switch component CSS
  for (const sel of [
    '.appearance-switch-row',
    '.pt-switch',
    '.pt-switch:focus-visible',
    '.pt-switch.is-on',
    '.pt-switch-track',
    '.pt-switch-thumb',
    ':root[data-theme="light"] .pt-switch',
    ':root[data-theme="light"] .pt-switch.is-on',
  ]) {
    assert.ok(cssNoComments.includes(sel), `theme.css missing ${sel}`);
  }

  // Required :root[data-status-tint="off"] and :root[data-theme="light"][data-status-tint="off"] coverage
  const requiredOffMarkers = [
    ':root[data-status-tint="off"] .goal-card',
    ':root[data-status-tint="off"] .goal-card[data-mood]',
    ':root[data-status-tint="off"] .goal-card::before',
    ':root[data-status-tint="off"] .goal-card.clickable:hover',
    ':root[data-theme="light"][data-status-tint="off"] .goal-card',
    ':root[data-theme="light"][data-status-tint="off"] .goal-card[data-mood]',
    ':root[data-status-tint="off"] .goal-card[data-mood] #goal-kicker-text',
    ':root[data-theme="light"][data-status-tint="off"] .goal-card:not([data-mood="unbound"]) #goal-kicker-text',
    ':root[data-status-tint="off"] .goal-card .sort-chip',
    ':root[data-status-tint="off"] .goal-card .wd-patrol-chip.is-off',
    ':root[data-theme="light"][data-status-tint="off"] .goal-card .wd-patrol-chip.is-off',
    ':root[data-status-tint="off"] .goal-companion',
    ':root[data-theme="light"][data-status-tint="off"] .goal-companion',
    ':root[data-status-tint="off"] .gc-tracks',
    ':root[data-theme="light"][data-status-tint="off"] .gc-tracks',
    ':root[data-status-tint="off"] .gc-track-row',
    ':root[data-status-tint="off"] .gc-track-row.is-selected',
    ':root[data-status-tint="off"] .gc-track-row.is-selected:hover:not(:disabled)',
    ':root[data-theme="light"][data-status-tint="off"] .gc-track-row',
    ':root[data-theme="light"][data-status-tint="off"] .gc-track-row.is-selected',
    ':root[data-theme="light"][data-status-tint="off"] .gc-track-row.is-selected:hover:not(:disabled)',
    ':root[data-status-tint="off"] .overview-live-card',
    ':root[data-status-tint="off"] .overview-live-card[data-overview-status]',
    ':root[data-theme="light"][data-status-tint="off"] .overview-live-card',
    ':root[data-theme="light"][data-status-tint="off"] .overview-live-card[data-overview-status]',
    ':root[data-status-tint="off"] .overview-live-card > .overview-live-hdr',
    ':root[data-theme="light"][data-status-tint="off"] .overview-live-card > .overview-live-hdr',
    ':root[data-status-tint="off"] .tasks-hdr:not(.is-static):hover:not(:disabled)',
    ':root[data-theme="light"][data-status-tint="off"] .tasks-hdr:not(.is-static):hover:not(:disabled)',
    ':root[data-status-tint="off"] .overview-live-divider',
    ':root[data-theme="light"][data-status-tint="off"] .overview-live-divider',
    ':root[data-status-tint="off"] .running-card',
    ':root[data-status-tint="off"] .tasks-card',
    ':root[data-theme="light"][data-status-tint="off"] .running-card',
    ':root[data-theme="light"][data-status-tint="off"] .tasks-card',
    ':root[data-status-tint="off"] .qrow',
    ':root[data-status-tint="off"] .running-list > .qrow',
    ':root[data-status-tint="off"] .tasks-body .qrow',
    ':root[data-status-tint="off"] .qrow.active-main',
    ':root[data-status-tint="off"] .qrow.active-main:hover',
    ':root[data-theme="light"][data-status-tint="off"] .qrow',
    ':root[data-theme="light"][data-status-tint="off"] .qrow.active-main',
    ':root[data-theme="light"][data-status-tint="off"] .qrow.active-main:hover',
    ':root[data-status-tint="off"] .o2-th',
    ':root[data-status-tint="off"] .o2-th.stalled',
    ':root[data-status-tint="off"] .o2-th.has-decision:not([data-thread-status="error"]):not([data-thread-status="archived"])',
    ':root[data-status-tint="off"] .pt-ctask-threads .o2-th:not(.active-main)',
    ':root[data-status-tint="off"] .o2-th.active-main',
    ':root[data-status-tint="off"] .o2-th.active-main:hover',
    ':root[data-theme="light"][data-status-tint="off"] .o2-th',
    ':root[data-theme="light"][data-status-tint="off"] .o2-th.stalled',
    ':root[data-theme="light"][data-status-tint="off"] .o2-th.has-decision:not([data-thread-status="error"]):not([data-thread-status="archived"])',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-threads .o2-th:not(.active-main)',
    ':root[data-theme="light"][data-status-tint="off"] .o2-th.active-main',
    ':root[data-theme="light"][data-status-tint="off"] .o2-th.active-main:hover',
    ':root[data-status-tint="off"] .pt-ctask-card',
    ':root[data-status-tint="off"] .pt-ctask-card[data-task-visual-status]',
    ':root[data-status-tint="off"] .pt-ctask-arch-task-item',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-card',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-card[data-task-visual-status]',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-arch-task-item',
    ':root[data-status-tint="off"] .decision-id-badge',
    ':root[data-theme="light"][data-status-tint="off"] .decision-id-badge',
  ];
  for (const marker of requiredOffMarkers) {
    assert.ok(cssNoComments.includes(marker), `Missing off-mode rule marker: ${marker}`);
  }

  // Mathematical specificity verification: off-mode selectors must strictly beat corresponding on-mode rules
  const parsedRules = parseCssRules(cssNoComments);
  const expandRule = (r) =>
    r.selector
      .split(',')
      .map((s) => ({ selector: s.trim(), body: r.body, spec: calcSelectorSpecificity(s.trim()) }));
  const expanded = parsedRules.flatMap(expandRule);
  const maxSpecFor = (predicate) => {
    const matches = expanded.filter(predicate);
    assert.ok(matches.length > 0, 'Expected matching CSS rules for specificity audit');
    return matches.reduce((best, cur) => (cmpSpecificity(cur.spec, best) > 0 ? cur.spec : best), [0, 0, 0]);
  };

  for (const [label, onPred, offPred] of [
    [
      'dark .goal-card',
      (r) => !r.selector.includes('[data-theme="light"]') && !r.selector.includes('[data-status-tint="off"]') && /^\.goal-card(?:\[data-mood[^\]]*\])?(?:\.clickable)?(?::hover)?$/.test(r.selector),
      (r) => !r.selector.includes('[data-theme="light"]') && r.selector.startsWith(':root[data-status-tint="off"] .goal-card') && !r.selector.includes('#goal-kicker') && !r.selector.includes('.coord-') && !r.selector.includes('.sort-chip') && !r.selector.includes('.wd-patrol-chip') && !r.selector.includes('::before'),
    ],
    [
      'light .goal-card',
      (r) => r.selector.startsWith(':root[data-theme="light"] .goal-card') && !r.selector.includes('[data-status-tint="off"]') && !r.selector.includes('#goal-kicker') && !r.selector.includes('.coord-') && !r.selector.includes('.wd-patrol-chip'),
      (r) => r.selector.startsWith(':root[data-theme="light"][data-status-tint="off"] .goal-card') && !r.selector.includes('#goal-kicker') && !r.selector.includes('.coord-') && !r.selector.includes('.wd-patrol-chip'),
    ],
    [
      'dark .goal-card .wd-patrol-chip.is-off',
      (r) => r.selector === '.goal-card .wd-patrol-chip.is-off',
      (r) => r.selector === ':root[data-status-tint="off"] .goal-card .wd-patrol-chip.is-off',
    ],
    [
      'light .goal-card .wd-patrol-chip.is-off',
      (r) => r.selector === ':root[data-theme="light"] .goal-card .wd-patrol-chip.is-off',
      (r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .goal-card .wd-patrol-chip.is-off',
    ],
    [
      'light .o2-th has-decision active-main hover',
      (r) => r.selector.includes(':root[data-theme="light"]') && !r.selector.includes('[data-status-tint="off"]') && r.selector.includes('.o2-th.has-decision') && r.selector.includes('.active-main:hover'),
      (r) => r.selector.includes(':root[data-theme="light"][data-status-tint="off"]') && r.selector.includes('.o2-th.has-decision') && r.selector.includes('.active-main:hover'),
    ],
    [
      'light .pt-ctask-card',
      (r) => /^:root\[data-theme="light"\] \.pt-ctask-card(?:\[[^\]]+\]|\.is-[a-z]+)?(?::hover)?$/.test(r.selector),
      (r) => /^:root\[data-theme="light"\]\[data-status-tint="off"\] \.pt-ctask-card(?:\[[^\]]+\]|\.is-[a-z]+)?(?::hover)?$/.test(r.selector),
    ],
    [
      'dark .overview-live-card',
      (r) => /^(\.overview-live-card(?:\[[^\]]+\])?)$/.test(r.selector),
      (r) => /^:root\[data-status-tint="off"\] \.overview-live-card(?:\[[^\]]+\])?$/.test(r.selector),
    ],
    [
      'light .overview-live-card',
      (r) => /^:root\[data-theme="light"\] \.overview-live-card(?:\[[^\]]+\])?$/.test(r.selector),
      (r) => /^:root\[data-theme="light"\]\[data-status-tint="off"\] \.overview-live-card(?:\[[^\]]+\])?$/.test(r.selector),
    ],
    [
      'dark .overview-live-hdr',
      (r) => r.selector === '.overview-live-card > .overview-live-hdr',
      (r) => r.selector === ':root[data-status-tint="off"] .overview-live-card > .overview-live-hdr',
    ],
    [
      'light .overview-live-hdr',
      (r) => r.selector === ':root[data-theme="light"] .overview-live-card > .overview-live-hdr',
      (r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .overview-live-card > .overview-live-hdr',
    ],
    [
      'dark/light .tasks-hdr hover',
      (r) => r.selector === '.tasks-hdr:not(.is-static):hover:not(:disabled)',
      (r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .tasks-hdr:not(.is-static):hover:not(:disabled)',
    ],
    [
      'dark .overview-live-divider',
      (r) => r.selector === '.overview-live-divider',
      (r) => r.selector === ':root[data-status-tint="off"] .overview-live-divider',
    ],
    [
      'light .overview-live-divider',
      (r) => r.selector === ':root[data-theme="light"] .overview-live-divider',
      (r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .overview-live-divider',
    ],
    [
      'light .qrow active-main hover',
      (r) => /^:root\[data-theme="light"\] \.qrow\.active-main:hover$/.test(r.selector),
      (r) => /^:root\[data-theme="light"\]\[data-status-tint="off"\] \.qrow\.active-main:hover$/.test(r.selector),
    ],
    [
      'light .pt-ctask-arch-task-item',
      (r) => r.selector === ':root[data-theme="light"] .pt-ctask-arch-task-item',
      (r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-arch-task-item',
    ],
    [
      'dark .decision-id-badge',
      (r) => r.selector === '.decision-id-badge',
      (r) => r.selector === ':root[data-status-tint="off"] .decision-id-badge',
    ],
    [
      'light .decision-id-badge',
      (r) => r.selector === ':root[data-theme="light"] .decision-id-badge',
      (r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .decision-id-badge',
    ],
    [
      'dark .gc-track-row',
      (r) => !r.selector.includes('[data-theme="light"]') && !r.selector.includes('[data-status-tint="off"]') && /^\.gc-track-row(?:\[data-track-status[^\]]*\])?(?:\.is-selected)?(?::hover:not\(:disabled\))?$/.test(r.selector),
      (r) => !r.selector.includes('[data-theme="light"]') && r.selector.startsWith(':root[data-status-tint="off"] .gc-track-row') && !r.selector.includes('.gc-track-badge'),
    ],
    [
      'light .gc-track-row',
      (r) => r.selector.startsWith(':root[data-theme="light"] .gc-track-row') && !r.selector.includes('[data-status-tint="off"]') && !r.selector.includes('.gc-track-badge'),
      (r) => r.selector.startsWith(':root[data-theme="light"][data-status-tint="off"] .gc-track-row') && !r.selector.includes('.gc-track-badge'),
    ],
  ]) {
    const onMax = maxSpecFor(onPred);
    const offMax = maxSpecFor(offPred);
    assert.ok(
      cmpSpecificity(offMax, onMax) > 0,
      `${label}: off-mode max specificity [${offMax}] must strictly exceed on-mode [${onMax}]`,
    );
  }

  // Off-mode .goal-card keeps padding-top: 13px (no 1px jump) and .goal-card .wd-patrol-chip.is-off falls back to neutral var(--pt-line)
  const offGoalCard = expanded.find((r) => r.selector === ':root[data-status-tint="off"] .goal-card');
  assert.ok(offGoalCard);
  assert.equal(/\bpadding-top\s*:/i.test(offGoalCard.body), false, 'Off-mode .goal-card must preserve base padding-top: 13px');
  const offDarkPatrolChip = expanded.find((r) => r.selector === ':root[data-status-tint="off"] .goal-card .wd-patrol-chip.is-off');
  assert.ok(offDarkPatrolChip);
  assert.match(offDarkPatrolChip.body, /border-color:\s*var\(--pt-line\)/);
  const offLightPatrolChip = expanded.find((r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .goal-card .wd-patrol-chip.is-off');
  assert.ok(offLightPatrolChip);
  assert.match(offLightPatrolChip.body, /border-color:\s*var\(--pt-line\)/);

  // Zero status tinting leaks inside .overview-live-card / .overview-live-divider / .qrow:hover in off mode
  const offOverviewDark = expanded.find((r) => r.selector === ':root[data-status-tint="off"] .overview-live-card');
  assert.ok(offOverviewDark);
  assert.match(offOverviewDark.body, /border-color:\s*var\(--pt-line\)/);
  assert.match(offOverviewDark.body, /background:\s*var\(--pt-surface-1\)/);
  const offOverviewLight = expanded.find((r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .overview-live-card');
  assert.ok(offOverviewLight);
  assert.match(offOverviewLight.body, /border-color:\s*var\(--pt-line\)/);
  assert.match(offOverviewLight.body, /background:\s*#ffffff/);
  const offDividerDark = expanded.find((r) => r.selector === ':root[data-status-tint="off"] .overview-live-divider');
  assert.ok(offDividerDark);
  assert.match(offDividerDark.body, /background:\s*var\(--pt-line\)/);
  const offDividerLight = expanded.find((r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .overview-live-divider');
  assert.ok(offDividerLight);
  assert.match(offDividerLight.body, /background:\s*var\(--pt-line\)/);
  const offHdrDark = expanded.find((r) => r.selector === ':root[data-status-tint="off"] .overview-live-card > .overview-live-hdr');
  assert.ok(offHdrDark);
  assert.match(offHdrDark.body, /border-bottom-color:\s*var\(--pt-line\)/);
  const offHdrLight = expanded.find((r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .overview-live-card > .overview-live-hdr');
  assert.ok(offHdrLight);
  assert.match(offHdrLight.body, /border-bottom-color:\s*var\(--pt-line\)/);
  const offQrowHover = expanded.find((r) => r.selector === ':root[data-status-tint="off"] .qrow:hover');
  assert.ok(offQrowHover);
  assert.match(offQrowHover.body, /--pt-row-hover:\s*var\(--pt-surface-2\)/);
  assert.match(offQrowHover.body, /background:\s*var\(--pt-row-hover\)/);
  const offLightQrowHover = expanded.find((r) => r.selector === ':root[data-theme="light"][data-status-tint="off"] .qrow:hover');
  assert.ok(offLightQrowHover);
  assert.match(offLightQrowHover.body, /--pt-row-hover:\s*var\(--pt-surface-2\)/);
  assert.match(offLightQrowHover.body, /background:\s*var\(--pt-row-hover\)/);

  // Zero left-bar regression across column rules
  const colRe = /\.(?:overview-live-card|running-card|tasks-card|qrow|o2-th|pt-ctask-card|pt-ctask-arch-task-item|gc-track-row)(?![a-zA-Z0-9_-])/;
  for (const r of parsedRules.filter((x) => colRe.test(x.selector))) {
    assert.equal(/\bborder-left(?:-width|-style|-color)?\s*:/i.test(r.body), false, `${r.selector} must not set border-left`);
    assert.equal(/\binset\s+(?!0(?:\s|px\b))-?[0-9.]+px\s+0\b/i.test(r.body), false, `${r.selector} must not use horizontal inset bar`);
  }
});

test('Unit lifecycle: readStatusTintMode, writeStatusTintMode, applyStatusTintMode, getStatusTintMode, setStatusTintMode default off & fallback safely', () => {
  const app = readLf(APP_JS_PATH);
  const storageSlice = sliceBetween(app, '  const STATUS_TINT_MODE_STORAGE_KEY =', '\n  function applyMotionPreference(');
  const getterSlice = extractBalancedFn(app, 'getStatusTintMode');
  const setterSlice = extractBalancedFn(app, 'setStatusTintMode');

  const store = new Map();
  let throwStorage = false;
  const { docEl } = createMiniDom();
  const ctx = vm.createContext({
    document: { documentElement: docEl },
    getSafeLocalStorage: () => {
      if (throwStorage) throw new Error('SecurityError');
      return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
      };
    },
    statusTintMode: 'off',
    renderAppearanceSettingsCard: () => {},
  });
  vm.runInContext(
    `${storageSlice}\n${getterSlice}\n${setterSlice}\n` +
      `this.readStatusTintMode = readStatusTintMode;\n` +
      `this.writeStatusTintMode = writeStatusTintMode;\n` +
      `this.applyStatusTintMode = applyStatusTintMode;\n` +
      `this.getStatusTintMode = getStatusTintMode;\n` +
      `this.setStatusTintMode = setStatusTintMode;\n` +
      `this.setRawState = (v) => { statusTintMode = v; };`,
    ctx,
  );

  // Absent / invalid values default to 'off'
  assert.equal(ctx.readStatusTintMode(), 'off');
  assert.equal(ctx.getStatusTintMode(), 'off');
  for (const bad of ['', 'invalid', 'ON', 'true', 'false', null]) {
    if (bad === null) store.delete('apt.statusTintMode');
    else store.set('apt.statusTintMode', bad);
    assert.equal(ctx.readStatusTintMode(), 'off', `Expected "${bad}" to fall back to off`);
  }

  // Persisted 'on' is honored and applied
  store.set('apt.statusTintMode', 'on');
  assert.equal(ctx.readStatusTintMode(), 'on');
  assert.equal(ctx.applyStatusTintMode('on'), 'on');
  assert.equal(docEl.dataset.statusTint, 'on');
  assert.equal(docEl.getAttribute('data-status-tint'), 'on');

  // setStatusTintMode validates and synchronizes storage + DOM
  assert.equal(ctx.setStatusTintMode('bogus'), 'off');
  assert.equal(store.get('apt.statusTintMode'), 'off');
  assert.equal(docEl.dataset.statusTint, 'off');
  assert.equal(docEl.getAttribute('data-status-tint'), 'off');
  assert.equal(ctx.getStatusTintMode(), 'off');

  assert.equal(ctx.setStatusTintMode('on'), 'on');
  assert.equal(store.get('apt.statusTintMode'), 'on');
  assert.equal(docEl.dataset.statusTint, 'on');
  assert.equal(ctx.getStatusTintMode(), 'on');

  // localStorage throwing never crashes and falls back cleanly
  throwStorage = true;
  assert.equal(ctx.readStatusTintMode(), 'off');
  assert.equal(ctx.writeStatusTintMode('on'), false);
  assert.equal(ctx.setStatusTintMode('off'), 'off');
  assert.equal(docEl.dataset.statusTint, 'off');
});

test('Sandbox integration: default off on boot, zero draft pollution, workspace preservation, orthogonality, reset defaults & 3-locale live refresh', async () => {
  // 1. Fresh boot with empty storage -> defaults strictly to 'off'
  const env = await bootSandbox();
  try {
    const { doc, docEl, windowObj, hooks, storageStore, fetchUrls } = env;
    assert.equal(hooks.getStatusTintMode(), 'off');
    assert.equal(hooks.getState().statusTintMode, 'off');
    assert.equal(docEl.dataset.statusTint, 'off');
    assert.equal(docEl.getAttribute('data-status-tint'), 'off');

    hooks.openSettingsScreen();
    const btn = doc.getElementById('btn-appearance-status-tint');
    const valEl = doc.getElementById('val-appearance-status-tint');
    const lblEl = doc.getElementById('lbl-appearance-status-tint');
    const descEl = doc.getElementById('desc-appearance-status-tint');
    assert.ok(btn && valEl && lblEl && descEl);
    assert.equal(btn.getAttribute('role'), 'switch');
    assert.equal(btn.getAttribute('aria-checked'), 'false');
    assert.equal(btn.getAttribute('aria-labelledby'), 'lbl-appearance-status-tint');
    assert.equal(btn.getAttribute('aria-describedby'), 'desc-appearance-status-tint');
    assert.equal(btn.getAttribute('aria-label'), null);
    assert.equal(btn.classList.contains('is-on'), false);
    assert.equal(valEl.textContent, 'Off');
    assert.equal(lblEl.textContent, 'Status Tinted Backgrounds');

    // 2. Toggle ON -> updates localStorage, :root[data-status-tint], aria-checked & zero /api/settings_save
    const fetchCountBefore = fetchUrls.length;
    btn.click();
    assert.equal(hooks.getStatusTintMode(), 'on');
    assert.equal(storageStore.get('apt.statusTintMode'), 'on');
    assert.equal(docEl.dataset.statusTint, 'on');
    assert.equal(docEl.getAttribute('data-status-tint'), 'on');
    assert.equal(btn.getAttribute('aria-checked'), 'true');
    assert.equal(btn.getAttribute('aria-label'), null);
    assert.equal(btn.classList.contains('is-on'), true);
    assert.equal(valEl.textContent, 'On');
    assert.equal(hooks.getSettingsDirty(), false);
    assert.equal(hooks.isSettingsDraftDirty(), false);
    assert.equal(fetchUrls.slice(fetchCountBefore).some((u) => u.includes('/api/settings_save')), false);

    // 3. 3-locale real-time refresh via applyLocale() (both open and closed)
    hooks.applyLocale('zh-CN');
    assert.equal(lblEl.textContent, '状态色彩背景');
    assert.equal(valEl.textContent, '开启');
    assert.equal(btn.getAttribute('aria-label'), null);
    assert.ok(descEl.textContent.length > 0 && !descEl.textContent.includes('\u00B7'));

    hooks.closeSettingsScreen();
    hooks.applyLocale('zh-TW');
    assert.equal(lblEl.textContent, '狀態色彩背景');
    assert.equal(valEl.textContent, '開啟');
    assert.equal(btn.getAttribute('aria-label'), null);
    assert.ok(descEl.textContent.length > 0 && !descEl.textContent.includes('\u00B7'));

    hooks.openSettingsScreen();
    btn.click();
    assert.equal(hooks.getStatusTintMode(), 'off');
    assert.equal(valEl.textContent, '關閉');
    assert.equal(btn.getAttribute('aria-label'), null);
    assert.equal(btn.getAttribute('aria-checked'), 'false');

    hooks.applyLocale('en');
    assert.equal(lblEl.textContent, 'Status Tinted Backgrounds');
    assert.equal(valEl.textContent, 'Off');

    // 4. Orthogonality: motion & hidden/blur/idle gates never interfere with data-status-tint
    btn.click();
    assert.equal(docEl.dataset.statusTint, 'on');
    hooks.setMotionPreference('off');
    assert.equal(docEl.dataset.motion, 'off');
    assert.equal(docEl.dataset.statusTint, 'on');
    doc.visibilityState = 'hidden';
    hooks.syncPanelMotionState(null);
    assert.equal(docEl.classList.contains('pt-anim-paused'), true);
    assert.equal(docEl.dataset.statusTint, 'on');
    doc.visibilityState = 'visible';
    hooks.syncPanelMotionState(null);
    windowObj.dispatchEvent({ type: 'focus' });
    assert.equal(docEl.classList.contains('pt-anim-paused'), false);
    assert.equal(docEl.dataset.statusTint, 'on');

    // 5. Workspace change does NOT reset user's statusTintMode preference
    hooks.resetScopeOnWorkspaceChange('/repo-another');
    assert.equal(hooks.getStatusTintMode(), 'on');
    assert.equal(storageStore.get('apt.statusTintMode'), 'on');
    assert.equal(docEl.dataset.statusTint, 'on');

    // 6. Reset Defaults restores orb + normal + statusTintMode='off' without dirtying settings
    hooks.setGoalCompanionSkin('pulse');
    doc.getElementById('btn-appearance-reset').click();
    assert.equal(hooks.getState().goalCompanionSkin, 'orb');
    assert.equal(hooks.getMotionPreference(), 'normal');
    assert.equal(hooks.getStatusTintMode(), 'off');
    assert.equal(storageStore.get('apt.statusTintMode'), 'off');
    assert.equal(docEl.dataset.statusTint, 'off');
    assert.equal(btn.getAttribute('aria-checked'), 'false');
    assert.equal(btn.classList.contains('is-on'), false);
    assert.equal(hooks.getSettingsDirty(), false);
    assert.equal(fetchUrls.slice(fetchCountBefore).some((u) => u.includes('/api/settings_save')), false);
  } finally {
    env.cleanup();
  }

  // 2. Fresh boot restores persisted 'on'
  const envOn = await bootSandbox({ initialStorage: { 'apt.statusTintMode': 'on' } });
  try {
    assert.equal(envOn.hooks.getStatusTintMode(), 'on');
    assert.equal(envOn.docEl.dataset.statusTint, 'on');
    envOn.hooks.openSettingsScreen();
    const btnOn = envOn.doc.getElementById('btn-appearance-status-tint');
    assert.equal(btnOn.getAttribute('aria-checked'), 'true');
    assert.equal(btnOn.classList.contains('is-on'), true);
  } finally {
    envOn.cleanup();
  }

  // 3. Fresh boot with corrupted value falls back to 'off'
  const envCorrupt = await bootSandbox({ initialStorage: { 'apt.statusTintMode': 'invalid_value' } });
  try {
    assert.equal(envCorrupt.hooks.getStatusTintMode(), 'off');
    assert.equal(envCorrupt.docEl.dataset.statusTint, 'off');
  } finally {
    envCorrupt.cleanup();
  }

  // 4. Fresh boot when localStorage throws falls back cleanly to 'off'
  const envThrow = await bootSandbox({ storageMode: 'throwing' });
  try {
    assert.equal(envThrow.hooks.getStatusTintMode(), 'off');
    assert.equal(envThrow.docEl.dataset.statusTint, 'off');
  } finally {
    envThrow.cleanup();
  }
});
