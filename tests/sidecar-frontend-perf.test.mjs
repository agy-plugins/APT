import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKTREE_ROOT = join(import.meta.dirname, '..');
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');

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

/**
 * Minimal lightweight DOM tree parser + event system (capture & bubble + closest + insertAdjacentHTML + DocumentFragment)
 * tailored for testing real incremental DOM reconciliation & container delegation in sidecars/threads/app.js.
 */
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
    // Handle comma-separated selectors
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((part) => matchesSimpleSelector(el, part));
    }
    // Descendant/child combinators: check rightmost selector & ancestor chain if '>'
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
      this._ownerDoc = ownerDoc;
      this._id = '';
      this._className = '';
      this.classList = new MockClassList(this);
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
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.offsetWidth = 100;
      this._listeners = [];
      this._innerHTMLWrites = 0;
      this._listenerAddCount = 0;
      this._lastRawHtml = '';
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
      const list = this.querySelectorAll(selector);
      return list[0] || null;
    }

    addEventListener(type, fn, capture = false) {
      this._listenerAddCount += 1;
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

      // Capture phase (runs even on non-bubbling events like <details> toggle!)
      for (const node of chain) {
        if (stopped) break;
        ev.currentTarget = node;
        for (const item of node._listeners) {
          if (item.type === type && item.capture) item.fn(ev);
          if (stopped) break;
        }
      }

      // Target + bubble phase (toggle does not bubble per HTML spec)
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

  const bodyEl = new MockElement('BODY', null);
  const docEl = new MockElement('HTML', null);
  docEl.lang = initialLocale;

  const doc = {
    hidden: false,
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
        const tag = id.startsWith('btn-') ? 'button' : id.startsWith('f-model') || id.startsWith('f-tier') ? 'select' : id.includes('input') || id === 'f-prompt' ? 'textarea' : 'div';
        const el = new MockElement(tag, doc);
        el.id = id;
        elementsById.set(id, el);
      }
      return elementsById.get(id);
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
      const registerIds = (node) => {
        for (const ch of node.children || []) {
          if (ch.id) elementsById.set(ch.id, ch);
          registerIds(ch);
        }
      };
      registerIds(bodyEl);
    }
  }

  return { doc, MockElement, elementsById };
}

test('Issue #36 Part 2 static hygiene: API rev 19 aligned, content-visibility CSS, 3-locale pagination keys, zero U+00B7, zero native dialogs, strict LF', () => {
  const appRaw = readFileSync(APP_JS_PATH, 'utf8');
  const appSrc = appRaw.replace(/\r\n/g, '\n');
  const cssSrc = readLf(CSS_PATH);
  const selfRaw = readFileSync(new URL(import.meta.url), 'utf8');

  // Strict LF on this test file & no middle dot anywhere
  assert.equal(selfRaw.includes('\r\n'), false, 'sidecar-frontend-perf.test.mjs must use LF');
  assert.equal(appSrc.includes('\u00B7'), false, 'app.js must contain zero U+00B7');
  assert.equal(cssSrc.includes('\u00B7'), false, 'theme.css must contain zero U+00B7');
  assert.equal(selfRaw.includes('\u00B7'), false, 'test file must contain zero U+00B7');

  // Aligned with backend API rev 19 (#36)
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 19;/);

  // Zero native dialogs in app.js
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);

  // Zero forced synchronous reflows on drawer/settings openings
  assert.doesNotMatch(appSrc, /void\s+(?:elThreadScreen|elSettingsScreen)\.offsetWidth/);

  // CSS content-visibility & batched load-more styling
  assert.match(cssSrc, /\.o2-th\s*\{[\s\S]*?content-visibility:\s*auto;\s*contain-intrinsic-size:/);
  assert.match(cssSrc, /\.qrow\s*\{[\s\S]*?content-visibility:\s*auto;\s*contain-intrinsic-size:/);
  assert.match(cssSrc, /\.ext-codex-card\s*\{[\s\S]*?content-visibility:\s*auto;\s*contain-intrinsic-size:/);
  assert.match(cssSrc, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);/);
  assert.match(cssSrc, /\.list-load-more-wrap/);
  assert.match(cssSrc, /\.btn-list-load-more/);

  // 3-locale pagination labels without U+00B7
  const i18nSrc = sliceBetween(appSrc, 'const I18N = {', 'let curLocale =');
  const ctx = { String, Number, Math };
  vm.runInNewContext(`${i18nSrc}; this.I18N = I18N;`, ctx);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const a = ctx.I18N[loc].loadMoreArchived(180, 40);
    const e = ctx.I18N[loc].loadMoreExternalCodex(90, 40);
    assert.ok(typeof a === 'string' && a.length > 0 && !a.includes('\u00B7'));
    assert.ok(typeof e === 'string' && e.length > 0 && !e.includes('\u00B7'));
  }
});

test('Issue #36 P4-1: renderMarkdown bounded LRU cache (hits, locale key isolation, byte/entry eviction, huge-doc bypass, and collision-free code copy)', () => {
  const appSrc = readLf(APP_JS_PATH);
  const { doc } = createMiniDom();
  const helpersSrc = sliceBetween(
    appSrc,
    'function extractFileExtBadge(label, uri) {',
    '\n  // ---------- Swarm-Style Overview Cards',
  );
  const i18nSrc = sliceBetween(appSrc, 'const I18N = {', 'let curLocale =');

  let markedParseCalls = 0;
  const copied = [];

  const sandbox = {
    document: doc,
    window: {
      marked: {
        parse: (raw) => {
          markedParseCalls += 1;
          return `<pre><code class="language-js">${String(raw || '')}</code></pre>`;
        },
        use: () => {},
      },
      DOMPurify: {
        sanitize: (html) => html,
      },
    },
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    L: () => sandbox.I18N[sandbox.curLocale],
    curLocale: 'en',
    lastRenderedItems: [],
    copyText: (txt) => copied.push(txt),
    setTimeout,
    clearTimeout,
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    RegExp,
    Uint32Array,
  };

  vm.runInNewContext(
    `${i18nSrc}\n${helpersSrc}\n` +
      `this.I18N = I18N;\n` +
      `this.renderMarkdown = renderMarkdown;\n` +
      `this.resetRenderMarkdownCache = resetRenderMarkdownCache;\n` +
      `this.getRenderMarkdownCacheStats = getRenderMarkdownCacheStats;\n` +
      `this.bindStreamInteractiveElements = bindStreamInteractiveElements;\n`,
    sandbox,
  );

  // 1. Cache hit on identical markdown + locale isolation
  const md1 = '```\nconst alpha = 1;\n```';
  const htmlEn1 = sandbox.renderMarkdown(md1);
  assert.equal(sandbox.getRenderMarkdownCacheStats().misses, 1);
  assert.equal(sandbox.getRenderMarkdownCacheStats().hits, 0);
  const htmlEn2 = sandbox.renderMarkdown(md1);
  assert.equal(sandbox.getRenderMarkdownCacheStats().misses, 1, 'Second renderMarkdown call in same locale must hit LRU cache');
  assert.equal(sandbox.getRenderMarkdownCacheStats().hits, 1);
  assert.equal(htmlEn1, htmlEn2);

  sandbox.curLocale = 'zh-CN';
  const htmlZh1 = sandbox.renderMarkdown(md1);
  assert.equal(sandbox.getRenderMarkdownCacheStats().misses, 2, 'Locale switch must use separate cache entry for localized Copy button');
  assert.ok(htmlZh1.includes('复制'));
  assert.ok(htmlEn1.includes('Copy'));
  sandbox.renderMarkdown(md1);
  assert.equal(sandbox.getRenderMarkdownCacheStats().misses, 2);
  assert.equal(sandbox.getRenderMarkdownCacheStats().hits, 2);

  // 2. Oversized markdown (>32KB) bypasses cache without evicting existing entries
  sandbox.curLocale = 'en';
  const hugeMd = 'X'.repeat(33_000);
  sandbox.renderMarkdown(hugeMd);
  sandbox.renderMarkdown(hugeMd);
  assert.equal(sandbox.getRenderMarkdownCacheStats().misses, 4, 'Oversized markdown (>32KB) must bypass LRU cache');
  assert.equal(sandbox.getRenderMarkdownCacheStats().bypassed, 2);
  // Original md1 must still be cached
  const hitsBeforeWarmCheck = sandbox.getRenderMarkdownCacheStats().hits;
  sandbox.renderMarkdown(md1);
  assert.equal(sandbox.getRenderMarkdownCacheStats().hits, hitsBeforeWarmCheck + 1, 'Oversized bypass must NOT evict warm md1 entry');

  // 3a. Entry cap (240) evicts oldest LRU entry while preserving recently touched entry
  sandbox.resetRenderMarkdownCache();
  for (let i = 0; i < 241; i += 1) {
    sandbox.renderMarkdown(`item-${i}`);
  }
  assert.equal(sandbox.getRenderMarkdownCacheStats().size, 240);
  assert.equal(sandbox.getRenderMarkdownCacheStats().evictions, 1);
  const missesBeforeOldest = sandbox.getRenderMarkdownCacheStats().misses;
  sandbox.renderMarkdown('item-0');
  assert.equal(sandbox.getRenderMarkdownCacheStats().misses, missesBeforeOldest + 1, 'Oldest entry (item-0) should have been evicted');

  // 3b. Byte budget (2MB) evicts entries well before hitting 240 items
  sandbox.resetRenderMarkdownCache();
  const mediumChunk = 'B'.repeat(24_000);
  for (let i = 0; i < 60; i += 1) {
    sandbox.renderMarkdown(`${i}:${mediumChunk}`);
  }
  const byteStats = sandbox.getRenderMarkdownCacheStats();
  assert.ok(byteStats.bytes <= 2 * 1024 * 1024, `Expected total cache bytes <= 2MB, got ${byteStats.bytes}`);
  assert.ok(byteStats.size < 60 && byteStats.evictions > 0, `Expected byte-cap evictions before 240 entries (size=${byteStats.size}, evictions=${byteStats.evictions})`);

  // 4. Container delegation on identical repeated code blocks copies exact block via closest(.code-block)
  const container = doc.createElement('div');
  container.innerHTML = `<div class="m1">${sandbox.renderMarkdown('```\nconsole.log("hi")\n```')}</div><div class="m2">${sandbox.renderMarkdown('```\nconsole.log("hi")\n```')}</div>`;
  sandbox.bindStreamInteractiveElements(container);
  const copyButtons = container.querySelectorAll('.code-copy');
  assert.equal(copyButtons.length, 2);
  copyButtons[1].click();
  assert.equal(copied.at(-1), 'console.log("hi")');
});

test('Issue #36 End-to-End Frontend VM: 30s timeBucket elimination, closed-drawer skip, tab/settings throttling, 220-archived & 120-extCodex batching, incremental preview, and 1s timer convergence', async () => {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc } = createMiniDom({ initialLocale: 'en', initialHtml: htmlSrc });

  // Fake timers tracking setInterval/clearInterval cleanly
  let fakeNow = Date.UTC(2026, 10, 30, 8, 0, 0);
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNow]));
    }
    static now() {
      return fakeNow;
    }
  };

  let nextIntervalId = 1;
  const activeIntervals = new Map();
  const mockSetInterval = (fn, ms) => {
    const id = nextIntervalId++;
    activeIntervals.set(id, { fn, ms });
    return id;
  };
  const mockClearInterval = (id) => {
    activeIntervals.delete(id);
  };
  const countIntervalsAtMs = (ms) => {
    let n = 0;
    for (const info of activeIntervals.values()) {
      if (info.ms === ms) n += 1;
    }
    return n;
  };

  const fetchCalls = [];
  const baseActiveThread = {
    threadId: 'pt-001',
    localId: 'thr-001',
    projectSeq: 1,
    title: 'Active task',
    status: 'IDLE',
    bucket: 'waiting',
    waitingReason: 'review',
    runState: 'RUN_STATE_IDLE',
    archived: false,
    updatedAt: new Date(fakeNow - 60_000).toISOString(),
    duration: { completedMs: 12_000, turns: 1 },
  };
  const archived220 = Array.from({ length: 220 }, (_, i) => ({
    threadId: `pt-arch-${String(i + 1).padStart(3, '0')}`,
    localId: `thr-${String(i + 10).padStart(3, '0')}`,
    projectSeq: i + 10,
    title: `Archived #${i + 1}`,
    status: 'COMPLETED',
    bucket: 'archived',
    archived: true,
    updatedAt: new Date(fakeNow - 3_600_000 - i * 1000).toISOString(),
  }));
  const extSessions120 = Array.from({ length: 120 }, (_, i) => ({
    sessionId: `019a0000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`,
    title: `External Codex #${i + 1}`,
    cwd: '/repo-perf/.worktrees/wt-ext',
    branch: `feat/ext-${i + 1}`,
    matchedVia: 'repo',
    updatedAt: new Date(fakeNow - 90_000 - i * 1000).toISOString(),
  }));

  let statePayload = {
    scopeKey: '/repo-perf',
    scopeKind: 'workspace',
    projectId: 'proj-perf',
    workspacePath: '/repo-perf',
    workspaceName: 'repo-perf',
    hasGitRepo: true,
    locale: 'en',
    coordinator: { conversationId: 'conv-coord-1', title: 'Coordinator', runState: 'RUN_STATE_IDLE' },
    threads: [baseActiveThread],
    archivedCount: archived220.length,
    archivedDigest: '220:v1',
    decisions: [],
    serverInfo: {
      startedVersion: '2.0.1',
      diskVersion: '2.0.1',
      apiRevision: 19,
      capabilities: [
        'compact_state_payload',
        'codex_engine',
        'external_codex_sessions',
        'thread_duration',
        'batch_archive_worktrees',
      ],
    },
  };

  let threadStampExtra = 'v1';
  let thread95Items = Array.from({ length: 95 }, (_, i) => ({
    id: `msg-${i}`,
    kind: i % 2 === 0 ? 'user' : 'assistant',
    text: `Message **#${i}** with code \`v${i}\``,
    showFooter: i % 2 === 1,
    createdAt: new Date(fakeNow - (95 - i) * 60_000).toISOString(),
  }));

  const fetchStub = async (rawUrl) => {
    const url = String(rawUrl || '');
    fetchCalls.push(url);
    const makeRes = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });

    if (url.startsWith('/api/state')) {
      const qs = new URLSearchParams(url.split('?')[1] || '');
      if (qs.get('archivedOnly') === '1') {
        return makeRes({
          ...statePayload,
          threads: archived220,
          archivedThreads: archived220,
        });
      }
      return makeRes(statePayload);
    }
    if (url.startsWith('/api/models')) {
      return makeRes({
        ok: true,
        locale: 'en',
        models: [
          { model: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
          { model: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
        ],
      });
    }
    if (url.startsWith('/api/settings')) {
      return makeRes({
        ok: true,
        scopeKey: '/repo-perf',
        settings: { defaults: { worktreeModel: 'inherit' }, projects: {} },
        effective: { scopeKey: '/repo-perf', worktreeModel: 'gemini-4-neon-low', codex: {} },
        serverInfo: statePayload.serverInfo,
      });
    }
    if (url.startsWith('/api/external_codex_sessions')) {
      return makeRes({
        ok: true,
        supported: true,
        sessions: extSessions120,
        totalCount: extSessions120.length,
        capped: false,
        serverInfo: statePayload.serverInfo,
      });
    }
    if (url.startsWith('/api/thread_messages')) {
      return makeRes({
        ok: true,
        stamp: `95:${thread95Items.length}:${threadStampExtra}`,
        thread: { ...baseActiveThread, items: thread95Items },
        items: thread95Items,
        serverInfo: statePayload.serverInfo,
      });
    }
    if (url.startsWith('/api/plugin_update')) {
      return makeRes({
        ok: true,
        supported: true,
        channel: 'stable',
        checkedAt: '',
        serverInfo: statePayload.serverInfo,
      });
    }
    if (url.startsWith('/api/codex_probe')) {
      return makeRes({
        ok: true,
        installed: false,
        loginStatus: { loggedIn: false },
        serverInfo: statePayload.serverInfo,
      });
    }
    if (url.startsWith('/api/memory')) {
      return makeRes({ ok: true, content: '# Memory', topics: [] });
    }
    return makeRes({ ok: true });
  };

  // Expose tiny hooks only for white-box inspection after script runs inside IIFE
  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_TEST_HOOKS = {\n` +
      `    startPromise: start(),\n` +
      `    refreshBoard,\n` +
      `    refreshOpenThread,\n` +
      `    renderBoard,\n` +
      `    renderArchivedPane,\n` +
      `    renderExternalCodexSection,\n` +
      `    loadExternalCodexSessions,\n` +
      `    populateDispatchModelSelect,\n` +
      `    openThreadDrawer,\n` +
      `    closeThreadDrawer,\n` +
      `    openSettingsScreen,\n` +
      `    closeSettingsScreen,\n` +
      `    switchBoardTab,\n` +
      `    refreshRelativeTimeElements,\n` +
      `    syncLiveDurationTimer,\n` +
      `    getState: () => ({ lastBoardKey, currentTab, settingsScreenOpen, openThreadId, archivedVisibleLimit, externalCodexVisibleLimit, externalCodexExpanded, liveDurationTimer }),\n` +
      `  };\n})();\n`,
  );

  const fModelEl = doc.getElementById('f-model');
  const threadsCardsEl = doc.getElementById('threads-cards');
  const archivedListEl = doc.getElementById('archived-list');
  const extSectionEl = doc.getElementById('external-codex-section');
  const chatStreamEl = doc.getElementById('chat-stream');

  const vmSandbox = {
    window: {
      location: { search: '' },
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', display: 'block' }),
      sidecar: {
        getWorkspaceUris: async () => ['/repo-perf'],
        getConversationId: async () => 'conv-coord-1',
        onWorkspaceChange: () => {},
        onConversationChange: () => {},
      },
      marked: { parse: (md) => `<p>${md}</p>`, use: () => {} },
      DOMPurify: { sanitize: (h) => h },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    },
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
    setInterval: mockSetInterval,
    clearInterval: mockClearInterval,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    console,
    globalThis: null,
  };
  vmSandbox.globalThis = vmSandbox;
  vmSandbox.window.window = vmSandbox.window;

  vm.runInNewContext(instrumentedAppSrc, vmSandbox);
  const hooks = vmSandbox.__PT_TEST_HOOKS;
  await hooks.startPromise;

  // 1. 0 running threads at boot -> 1s live duration timer must NOT be running
  assert.equal(countIntervalsAtMs(1000), 0, 'Live duration 1s timer must stay stopped when 0 threads running');

  // 2. Closed dispatch drawer at boot -> #f-model DOM never rebuilt during init/refresh/settings
  assert.equal(fModelEl._innerHTMLWrites, 0, 'Closed #dispatch-drawer must not build #f-model options');

  // 3. Collapsed External Codex section makes 0 /api/external_codex_sessions calls at boot
  assert.equal(
    fetchCalls.some((u) => u.startsWith('/api/external_codex_sessions')),
    false,
    'Collapsed External Codex section must not scan sessions eagerly',
  );

  // 4. Advance clock by 35s (crosses old 30s timeBucket) -> #threads-cards is NOT rebuilt, only data-rel-ts updates in-place!
  const cardsWritesAtBoot = threadsCardsEl._innerHTMLWrites;
  const relNodeBefore = threadsCardsEl.querySelector('[data-rel-ts]');
  assert.ok(
    relNodeBefore,
    `Thread card timestamp should carry data-rel-ts (writes=${cardsWritesAtBoot}, html=${threadsCardsEl.innerHTML.slice(0, 300)}, fetches=${fetchCalls.join(',')})`,
  );
  assert.equal(relNodeBefore.textContent, '1m');

  fakeNow += 180_000; // +3m -> 4m ago
  await hooks.refreshBoard(false);
  assert.equal(
    threadsCardsEl._innerHTMLWrites,
    cardsWritesAtBoot,
    '#threads-cards must NOT rebuild across 30s/3m time boundaries (#36)',
  );
  assert.equal(relNodeBefore.textContent, '4m', 'Relative timestamp updated in-place on mounted node');

  // 5. Opening dispatch drawer populates #f-model once; closing & reopening without changes hits signature cache
  hooks.renderBoard(statePayload);
  assert.equal(fModelEl._innerHTMLWrites, 0);
  doc.getElementById('btn-new').click();
  assert.equal(fModelEl._innerHTMLWrites, 1, 'Opening drawer populates #f-model once');
  doc.getElementById('btn-new').click(); // close
  doc.getElementById('btn-new').click(); // reopen immediately with unchanged state
  assert.equal(fModelEl._innerHTMLWrites, 1, 'Reopening drawer with unchanged models/settings hits signature cache');
  doc.getElementById('btn-new').click(); // close again

  // 6. Switching to Archived tab must NOT rebuild #threads-cards and renders 220 items in 40-item batches
  const cardsWritesBeforeArchTab = threadsCardsEl._innerHTMLWrites;
  hooks.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    threadsCardsEl._innerHTMLWrites,
    cardsWritesBeforeArchTab,
    'Switching to Archived tab must NOT rebuild #threads-cards',
  );
  assert.equal(archivedListEl.querySelectorAll('.qrow').length, 40, 'Initial archived batch limited to 40');
  assert.equal(archivedListEl._listenerAddCount, 1, 'Container delegation binds only 1 click listener on #archived-list');
  const writesAfterArchBatch1 = archivedListEl._innerHTMLWrites;

  // Load-more appends increments cleanly without replacing existing list nodes (no full #archived-list rewrite)
  const firstArchRow = archivedListEl.querySelector('.qrow');
  while (archivedListEl.querySelector('#btn-arch-load-more')) {
    archivedListEl.querySelector('#btn-arch-load-more').click();
  }
  assert.equal(archivedListEl.querySelectorAll('.qrow').length, 220);
  assert.equal(archivedListEl._innerHTMLWrites, writesAfterArchBatch1, 'Batch load-more uses incremental append without rewriting container innerHTML');
  assert.equal(archivedListEl.querySelector('.qrow'), firstArchRow, 'Existing archived rows preserved across load-more');

  // P2-1 regression: after arch-load-more, renderArchivedPane with unchanged digest (and tab switch) skips full DOM rebuild
  const lastArchRowAfterLoadMore = archivedListEl.querySelectorAll('.qrow').at(-1);
  hooks.renderArchivedPane(archived220, archived220.length, statePayload);
  assert.equal(
    archivedListEl._innerHTMLWrites,
    writesAfterArchBatch1,
    'Subsequent renderArchivedPane after arch-load-more with unchanged digest must preserve DOM',
  );
  assert.equal(
    archivedListEl.querySelectorAll('.qrow').at(-1),
    lastArchRowAfterLoadMore,
    'Loaded archived rows remain intact across unchanged polls',
  );
  hooks.switchBoardTab('threads');
  hooks.switchBoardTab('archived');
  assert.equal(
    archivedListEl._innerHTMLWrites,
    writesAfterArchBatch1,
    'Tab round-trip after arch-load-more with unchanged digest must not rebuild #archived-list',
  );

  // 7. Switching back to Threads tab + External Codex split header, pagination (120 -> 40/80/120), debounce & in-flight reuse
  hooks.switchBoardTab('threads');
  await new Promise((r) => setTimeout(r, 15));
  const hdrEl = extSectionEl.querySelector('.ext-codex-hdr');
  assert.ok(hdrEl, 'External Codex split header rendered');
  doc.getElementById('btn-ext-codex-toggle').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(extSectionEl.querySelectorAll('.ext-codex-card').length, 40, 'Initial external Codex batch limited to 40');
  assert.equal(extSectionEl.querySelector('.ext-codex-hdr'), hdrEl, 'Expanding body preserves .ext-codex-hdr DOM element');

  // In-flight reuse + 800ms rapid refresh debounce collapse duplicate scans to 1 request
  const extCallsBeforeRapid = fetchCalls.filter((u) => u.startsWith('/api/external_codex_sessions')).length;
  const pExtA = hooks.loadExternalCodexSessions({ forceRefresh: true, fromUserClick: true });
  const pExtB = hooks.loadExternalCodexSessions({ forceRefresh: true, fromUserClick: true });
  await Promise.all([pExtA, pExtB]);
  doc.getElementById('btn-ext-codex-refresh').click();
  await new Promise((r) => setTimeout(r, 10));
  const extCallsAfterRapid = fetchCalls.filter((u) => u.startsWith('/api/external_codex_sessions')).length;
  assert.equal(extCallsAfterRapid - extCallsBeforeRapid, 1, 'In-flight + 800ms rapid refresh collapses duplicate scans to 1 request');

  while (extSectionEl.querySelector('#btn-ext-codex-load-more')) {
    extSectionEl.querySelector('#btn-ext-codex-load-more').click();
  }
  assert.equal(extSectionEl.querySelectorAll('.ext-codex-card').length, 120);

  // 8. Preview drawer incremental reconciliation on Load earlier + container delegation + in-place .msg-foot-time update
  await hooks.openThreadDrawer('pt-001');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(chatStreamEl.querySelectorAll('.msg-user, .msg-assistant').length, 40);
  const listenersAfterOpen = chatStreamEl._listenerAddCount;
  const existingTailMsg = chatStreamEl.querySelectorAll('.assistant-wrap').at(-1);
  const footTimeBefore = existingTailMsg.querySelector('[data-rel-ts]');
  assert.ok(footTimeBefore, 'Assistant message footer carries data-rel-ts');

  chatStreamEl.scrollHeight = 2000;
  chatStreamEl.scrollTop = 100;
  const loadEarlierBtn = chatStreamEl.querySelector('#btn-load-earlier');
  assert.ok(loadEarlierBtn);
  loadEarlierBtn.click();
  assert.equal(chatStreamEl.querySelectorAll('.msg-user, .msg-assistant').length, 80);
  assert.equal(
    chatStreamEl.querySelectorAll('.assistant-wrap').at(-1),
    existingTailMsg,
    'Existing message DOM node must be reused cleanly on Load earlier prepend',
  );
  assert.equal(chatStreamEl._listenerAddCount, listenersAfterOpen, 'No extra DOM listeners added across Load earlier');

  const prevFootText = footTimeBefore.textContent;
  fakeNow += 120_000;
  hooks.refreshRelativeTimeElements(chatStreamEl);
  assert.notEqual(footTimeBefore.textContent, prevFootText, '.msg-foot-time updates in-place via refreshRelativeTimeElements');

  // 8b. P2-2 regression: non-isLiveTail expanded <details class="trace-box"> updates when tail item finishes within same durationSec & length
  thread95Items.push({
    id: 'tr-ext-hist-1',
    kind: 'trace',
    durationSec: 1,
    calls: [
      {
        category: 'cmd',
        rawTarget: 'node --test',
        detail: 'node --test',
        running: true,
        done: false,
        exitCode: null,
        outputPreview: '',
      },
    ],
    entries: [
      {
        kind: 'tool',
        category: 'cmd',
        rawTarget: 'node --test',
        detail: 'node --test',
        running: true,
        done: false,
        exitCode: null,
        outputPreview: '',
      },
    ],
  });
  threadStampExtra = 'v2-running';
  await hooks.refreshOpenThread(true, true);
  const extTraceBox = chatStreamEl.querySelector('details.trace-box[data-trace-id="tr-ext-hist-1"]');
  assert.ok(extTraceBox, 'Non-live-tail trace item rendered cleanly');
  assert.equal(extTraceBox.dataset.liveTail, '0');
  extTraceBox.open = true;
  extTraceBox.dispatchEvent({ type: 'toggle' });
  const traceBodyBefore = extTraceBox.querySelector('.trace-body');
  assert.equal(traceBodyBefore.dataset.traceHydrated, '1');
  assert.doesNotMatch(traceBodyBefore.innerHTML, /All tests passed/);

  thread95Items[thread95Items.length - 1] = {
    id: 'tr-ext-hist-1',
    kind: 'trace',
    durationSec: 1,
    calls: [
      {
        category: 'cmd',
        rawTarget: 'node --test',
        detail: 'node --test',
        running: false,
        done: true,
        exitCode: 0,
        outputPreview: 'All tests passed',
      },
    ],
    entries: [
      {
        kind: 'tool',
        category: 'cmd',
        rawTarget: 'node --test',
        detail: 'node --test',
        running: false,
        done: true,
        exitCode: 0,
        outputPreview: 'All tests passed',
      },
    ],
  };
  threadStampExtra = 'v3-done';
  await hooks.refreshOpenThread(true, true);
  const extTraceAfter = chatStreamEl.querySelector('details.trace-box[data-trace-id="tr-ext-hist-1"]');
  assert.ok(extTraceAfter);
  assert.equal(extTraceAfter.open, true, 'Expanded non-live trace box stays open');
  assert.match(
    extTraceAfter.querySelector('.trace-body').innerHTML,
    /All tests passed/,
    'Completed tail command output must refresh even when durationSec & calls/entries counts stay unchanged',
  );
  thread95Items.pop();
  threadStampExtra = 'v1';

  hooks.closeThreadDrawer({ refresh: false });

  // 9. Settings screen throttles background polling (10s) and immediately refreshes on close
  await hooks.refreshBoard(true);
  hooks.openSettingsScreen();
  assert.equal(hooks.getState().settingsScreenOpen, true);
  const stateCallsAtSettingsOpen = fetchCalls.filter((u) => u.startsWith('/api/state')).length;
  fakeNow += 4_000;
  await hooks.refreshBoard(false);
  assert.equal(
    fetchCalls.filter((u) => u.startsWith('/api/state')).length,
    stateCallsAtSettingsOpen,
    'Background poll within 10s must skip while #settings-screen is open',
  );
  fakeNow += 7_000; // 11s since last refresh -> 10s throttled poll runs
  await hooks.refreshBoard(false);
  assert.equal(
    fetchCalls.filter((u) => u.startsWith('/api/state')).length,
    stateCallsAtSettingsOpen + 1,
    'Background poll after >=10s executes throttled poll while #settings-screen is open',
  );
  hooks.closeSettingsScreen();
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(
    fetchCalls.filter((u) => u.startsWith('/api/state')).length > stateCallsAtSettingsOpen + 1,
    'Closing #settings-screen immediately resumes and triggers refreshBoard(true)',
  );

  // 10. Live 1s duration timer starts ONLY when active running threads exist on visible Threads tab, and pauses otherwise
  statePayload = {
    ...statePayload,
    threads: [
      {
        ...baseActiveThread,
        status: 'RUNNING',
        bucket: 'working',
        runState: 'RUN_STATE_RUNNING',
        duration: { completedMs: 0, activeRunStartedAt: new Date(fakeNow - 5000).toISOString(), turns: 1 },
      },
    ],
  };
  fakeNow += 2_000;
  await hooks.refreshBoard(true);
  assert.equal(countIntervalsAtMs(1000), 1, '1s live duration timer must start when a thread is running on visible board');

  // Stops while on Archived tab, resumes on Threads tab
  hooks.switchBoardTab('archived');
  assert.equal(countIntervalsAtMs(1000), 0, '1s timer must pause when switching away from Threads tab');
  hooks.switchBoardTab('threads');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(countIntervalsAtMs(1000), 1, '1s timer must resume when returning to Threads tab with running thread');

  // Stops when document becomes hidden, resumes when visible
  doc.hidden = true;
  doc.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(countIntervalsAtMs(1000), 0, '1s timer must pause when document is hidden');
  doc.hidden = false;
  doc.dispatchEvent({ type: 'visibilitychange' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(countIntervalsAtMs(1000), 1, '1s timer must resume when document becomes visible');

  // Stops permanently when running thread returns to idle
  statePayload = {
    ...statePayload,
    threads: [baseActiveThread],
  };
  await hooks.refreshBoard(true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(countIntervalsAtMs(1000), 0, '1s timer must stop once active running thread count returns to 0');

  // Clean up any remaining intervals in test sandbox
  for (const id of [...activeIntervals.keys()]) {
    mockClearInterval(id);
  }
});
