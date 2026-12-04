import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');

const APP_JS = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8');
const THEME_CSS = readFileSync(join(REPO_ROOT, 'sidecars/threads/theme.css'), 'utf8');
const SELF_SRC = readFileSync(fileURLToPath(import.meta.url), 'utf8');

function extractBalancedFn(src, signaturePrefix) {
  const start = src.indexOf(signaturePrefix);
  assert.notEqual(start, -1, `Could not find "${signaturePrefix}"`);
  const parenStart = src.indexOf('(', start);
  assert.notEqual(parenStart, -1, `Could not find parameter list for "${signaturePrefix}"`);
  let pDepth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '(') pDepth += 1;
    else if (ch === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        parenEnd = i;
        break;
      }
    }
  }
  assert.notEqual(parenEnd, -1, `Could not find end of parameter list for "${signaturePrefix}"`);
  const braceStart = src.indexOf('{', parenEnd);
  assert.notEqual(braceStart, -1, `Could not find opening brace for "${signaturePrefix}"`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let inRegex = false;
  let inRegexClass = false;
  let escape = false;
  const tplBraceStack = [];
  let inTemplate = false;
  let lastSig = '{';
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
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
    if (inSingle) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === "'") {
        inSingle = false;
        lastSig = "'";
      }
      continue;
    }
    if (inDouble) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') {
        inDouble = false;
        lastSig = '"';
      }
      continue;
    }
    if (inRegex) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (inRegexClass) {
        if (ch === ']') inRegexClass = false;
      } else if (ch === '[') {
        inRegexClass = true;
      } else if (ch === '/') {
        inRegex = false;
        lastSig = '/';
      }
      continue;
    }
    if (inTemplate) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '$' && next === '{') {
        tplBraceStack.push(depth);
        depth += 1;
        inTemplate = false;
        lastSig = '{';
        i += 1;
      } else if (ch === '`') {
        inTemplate = false;
        lastSig = '`';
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
      inTemplate = true;
      continue;
    }
    if (ch === '/' && '(=,:;!&|?{[+\n'.includes(lastSig)) {
      inRegex = true;
      inRegexClass = false;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      lastSig = '{';
    } else if (ch === '}') {
      depth -= 1;
      if (tplBraceStack.length > 0 && depth === tplBraceStack[tplBraceStack.length - 1]) {
        tplBraceStack.pop();
        inTemplate = true;
      } else if (depth === 0) {
        return src.slice(start, i + 1);
      } else {
        lastSig = '}';
      }
    } else if (!/\s/.test(ch)) {
      lastSig = ch;
    }
  }
  throw new Error(`Unbalanced braces for "${signaturePrefix}"`);
}

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `Could not find startMarker "${startMarker}"`);
  const end = src.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Could not find endMarker "${endMarker}"`);
  return src.slice(start, end);
}

function createMiniDom() {
  const elementsById = new Map();

  class MiniClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _syncToAttr() {
      const val = [...this._set].join(' ');
      this._el._className = val;
      if (val) this._el._attrs.set('class', val);
      else this._el._attrs.delete('class');
    }
    add(...cls) {
      for (const c of cls) {
        for (const p of String(c || '').split(/\s+/).filter(Boolean)) this._set.add(p);
      }
      this._syncToAttr();
    }
    remove(...cls) {
      for (const c of cls) this._set.delete(c);
      this._syncToAttr();
    }
    toggle(c, force) {
      const next = force === undefined ? !this._set.has(c) : Boolean(force);
      if (next) this._set.add(c);
      else this._set.delete(c);
      this._syncToAttr();
      return next;
    }
    contains(c) {
      return this._set.has(c);
    }
  }

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentNode = null;
      this._attrs = new Map();
      this._id = '';
      this._className = '';
      this.classList = new MiniClassList(this);
      this.dataset = {};
      this._innerHTML = '';
      this._textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.style = {};
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.offsetWidth = 120;
      this._listeners = [];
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
    get childElementCount() {
      return this.children.length;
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
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(html) {
      this._innerHTML = String(html || '');
      this.children = [];
      this._textContent = '';
      parseHtmlInto(this, this._innerHTML);
    }

    setAttribute(name, value) {
      const k = String(name);
      const val = String(value ?? '');
      this._attrs.set(k, val);
      if (k === 'id') this.id = val;
      else if (k === 'class') this.className = val;
      else if (k === 'hidden') this.hidden = true;
      else if (k === 'disabled') this.disabled = true;
      else if (k === 'open') this.open = true;
      else if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = val;
      }
    }
    getAttribute(name) {
      const k = String(name);
      if (k === 'class') return this._className || null;
      if (k === 'id') return this._id || null;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
        if (camel in this.dataset) return String(this.dataset[camel]);
      }
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(name) {
      const k = String(name);
      if (k === 'open') return this.open || this._attrs.has('open');
      if (k === 'hidden') return this.hidden || this._attrs.has('hidden');
      if (k === 'disabled') return this.disabled || this._attrs.has('disabled');
      return this._attrs.has(k);
    }
    removeAttribute(name) {
      const k = String(name);
      this._attrs.delete(k);
      if (k === 'hidden') this.hidden = false;
      else if (k === 'disabled') this.disabled = false;
      else if (k === 'open') this.open = false;
      else if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
        delete this.dataset[camel];
      }
    }

    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        for (const item of [...child.children]) this.appendChild(item);
        return child;
      }
      if (child.parentNode && Array.isArray(child.parentNode.children)) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      if (child.id && !elementsById.has(child.id)) elementsById.set(child.id, child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!newNode) return newNode;
      if (!refNode) return this.appendChild(newNode);
      if (newNode.nodeType === 11) {
        for (const item of [...newNode.children]) this.insertBefore(item, refNode);
        return newNode;
      }
      if (newNode.parentNode && Array.isArray(newNode.parentNode.children)) {
        const oldIdx = newNode.parentNode.children.indexOf(newNode);
        if (oldIdx >= 0) newNode.parentNode.children.splice(oldIdx, 1);
      }
      const idx = this.children.indexOf(refNode);
      newNode.parentNode = this;
      if (idx >= 0) this.children.splice(idx, 0, newNode);
      else this.children.push(newNode);
      return newNode;
    }
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    replaceChild(newNode, oldNode) {
      if (!oldNode) return oldNode;
      const idx = this.children.indexOf(oldNode);
      if (idx === -1) return this.appendChild(newNode);
      oldNode.parentNode = null;
      if (newNode.nodeType === 11) {
        const items = [...newNode.children];
        for (const it of items) it.parentNode = this;
        this.children.splice(idx, 1, ...items);
      } else {
        if (newNode.parentNode && Array.isArray(newNode.parentNode.children)) {
          const oldIdx = newNode.parentNode.children.indexOf(newNode);
          if (oldIdx >= 0) newNode.parentNode.children.splice(oldIdx, 1);
        }
        newNode.parentNode = this;
        this.children.splice(idx, 1, newNode);
      }
      return oldNode;
    }
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
    }
    focus() {
      doc.activeElement = this;
    }
    addEventListener(type, fn, capture = false) {
      this._listeners.push({ type, fn, capture: Boolean(capture) });
    }
    removeEventListener(type, fn, capture = false) {
      this._listeners = this._listeners.filter(
        (entry) => !(entry.type === type && entry.fn === fn && entry.capture === Boolean(capture)),
      );
    }
    getListeners(type) {
      return type ? this._listeners.filter((x) => x.type === type) : [...this._listeners];
    }
    dispatchEvent(evt) {
      const e = evt && typeof evt === 'object' ? evt : { type: String(evt || '') };
      if (!e.target) e.target = this;
      let stopped = false;
      e.stopPropagation = () => {
        stopped = true;
      };
      e.preventDefault = () => {};
      const path = [];
      for (let cur = this; cur; cur = cur.parentNode) path.unshift(cur);
      for (const node of path) {
        if (stopped) break;
        e.currentTarget = node;
        for (const { type, fn, capture } of [...(node._listeners || [])]) {
          if (type === e.type && capture) fn.call(node, e);
        }
      }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        if (stopped) break;
        const node = path[i];
        e.currentTarget = node;
        for (const { type, fn, capture } of [...(node._listeners || [])]) {
          if (type === e.type && !capture) fn.call(node, e);
        }
      }
      return true;
    }
    click() {
      return this.dispatchEvent({ type: 'click', target: this });
    }
    matches(selector) {
      return matchesSelector(this, selector);
    }
    closest(selector) {
      const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
      for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentNode) {
        if (parts.some((sel) => matchesSingleSelector(cur, sel))) return cur;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const parts = String(selector).split(',').map((s) => s.trim()).filter(Boolean);
      const walk = (node) => {
        for (const child of node.children) {
          if (parts.some((sel) => matchesSelector(child, sel))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  class MiniFragment {
    constructor() {
      this.nodeType = 11;
      this.children = [];
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
  }

  function decodeHtmlEntities(str) {
    return String(str || '')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function parseHtmlInto(root, html) {
    const raw = String(html || '');
    const stack = [root];
    const tokenRe = /<(\/?)([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
    let match;
    while ((match = tokenRe.exec(raw))) {
      if (match[5]) {
        const cur = stack[stack.length - 1];
        if (cur) cur._textContent += decodeHtmlEntities(match[5]);
        continue;
      }
      const isClose = match[1] === '/';
      const tag = match[2].toUpperCase();
      const attrStr = match[3] || '';
      const selfClose =
        match[4] === '/' || tag === 'INPUT' || tag === 'BR' || tag === 'HR' || tag === 'IMG';
      if (isClose) {
        for (let i = stack.length - 1; i > 0; i -= 1) {
          if (stack[i].tagName === tag) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = new MiniElement(tag);
      const attrRe = /([a-zA-Z0-9:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr))) {
        const k = am[1];
        const v = am[2] ?? am[3] ?? am[4] ?? '';
        el.setAttribute(k, decodeHtmlEntities(v));
      }
      stack[stack.length - 1].appendChild(el);
      if (!selfClose && tag !== 'PATH' && tag !== 'CIRCLE' && tag !== 'RECT' && tag !== 'LINE') {
        stack.push(el);
      }
    }
  }

  function matchesSingleSelector(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    let rest = sel.trim();
    const tagM = /^([a-zA-Z0-9-]+|\*)/.exec(rest);
    if (tagM) {
      if (tagM[1] !== '*' && el.tagName !== tagM[1].toUpperCase()) return false;
      rest = rest.slice(tagM[0].length);
    }
    while (rest.length > 0) {
      if (rest[0] === '#') {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || !el.classList.contains(m[1])) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const end = rest.indexOf(']');
        if (end === -1) return false;
        const inner = rest.slice(1, end);
        const eqIdx = inner.indexOf('=');
        if (eqIdx === -1) {
          if (!el.hasAttribute(inner.trim())) return false;
        } else {
          const attrName = inner.slice(0, eqIdx).trim();
          const attrVal = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
          if (el.getAttribute(attrName) !== attrVal) return false;
        }
        rest = rest.slice(end + 1);
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    const chain = selector.trim().split(/\s+/).filter(Boolean);
    if (chain.length === 0) return false;
    if (!matchesSingleSelector(el, chain[chain.length - 1])) return false;
    let cur = el.parentNode;
    for (let i = chain.length - 2; i >= 0; i -= 1) {
      while (cur && cur.nodeType === 1 && !matchesSingleSelector(cur, chain[i])) {
        cur = cur.parentNode;
      }
      if (!cur || cur.nodeType !== 1) return false;
      cur = cur.parentNode;
    }
    return true;
  }

  const rootEl = new MiniElement('html');
  const doc = {
    documentElement: rootEl,
    activeElement: null,
    createElement(tag) {
      return new MiniElement(tag);
    },
    createDocumentFragment() {
      return new MiniFragment();
    },
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    querySelector(sel) {
      return rootEl.querySelector(sel);
    },
    querySelectorAll(sel) {
      return rootEl.querySelectorAll(sel);
    },
  };

  return { doc, MiniElement, elementsById };
}

test('1. Static CSS, JS & hygiene invariants: compositor-only ptRevealIn, zero transition:all, 19 infinite rules, tactile press vs collapsible restraint, and VM guards', () => {
  for (const [name, src] of [
    ['sidecars/threads/app.js', APP_JS],
    ['sidecars/threads/theme.css', THEME_CSS],
    ['tests/ui-polish-microinteractions.test.mjs', SELF_SRC],
  ]) {
    assert.equal(src.includes('\u00b7'), false, `${name} must not contain U+00B7 middle dot`);
  }
  assert.equal(SELF_SRC.includes('\r'), false, 'test file must use strict LF line endings');

  const strippedCss = THEME_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const infiniteMatches = strippedCss.match(/\binfinite\b/g) || [];
  assert.equal(infiniteMatches.length, 19, `Expected strictly 19 infinite CSS rules, got ${infiniteMatches.length}`);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(strippedCss), false, 'theme.css must never use transition: all');
  assert.match(THEME_CSS, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);\s*\}/);

  // Explicit reveal keyframes use compositor properties only (opacity + transform)
  const revealKf = /@keyframes ptRevealIn\s*\{([\s\S]*?)\}\s*\n\s*@keyframes ptRevealInSoft\s*\{([\s\S]*?)\}/m.exec(
    THEME_CSS,
  );
  assert.ok(revealKf, 'Missing @keyframes ptRevealIn / ptRevealInSoft');
  for (const body of [revealKf[1], revealKf[2]]) {
    assert.match(body, /\bopacity\b/);
    assert.match(body, /\btransform\b/);
    assert.equal(/\b(height|max-height|padding|margin)\b/.test(body), false);
  }
  assert.match(THEME_CSS, /\.pt-reveal-in\s*\{\s*animation:\s*ptRevealIn\s+0\.16s\s+var\(--pt-ease\)\s+both;/);
  assert.match(THEME_CSS, /:root\[data-motion="soft"\]\s+\.pt-reveal-in\s*\{/);

  // Reduced motion and data-motion="off" suppress .pt-reveal-in
  const reducedIdx = THEME_CSS.indexOf('@media (prefers-reduced-motion: reduce)');
  const offIdx = THEME_CSS.indexOf(':root[data-motion="off"] *,');
  assert.notEqual(reducedIdx, -1);
  assert.notEqual(offIdx, -1);
  assert.match(THEME_CSS.slice(reducedIdx, offIdx), /\.pt-reveal-in\s*\{[^}]*animation:\s*none\s*!important/);
  assert.match(THEME_CSS.slice(offIdx, offIdx + 1800), /:root\[data-motion="off"\]\s+\.pt-reveal-in\s*\{[^}]*animation:\s*none\s*!important/);

  // Micro-interactions: compact action buttons translateY(1px); collapsible toggles & summary stay transform: none
  assert.match(THEME_CSS, /button\.row-act:active:not\(:disabled\)[\s\S]*?transform:\s*translateY\(1px\);/);
  assert.match(THEME_CSS, /:root\[data-motion="soft"\][\s\S]*?transform:\s*translateY\(0\.5px\);/);
  const restraintMatch =
    /\.tasks-hdr:active:not\(:disabled\),[\s\S]*?details\s*>\s*summary:active\s*\{\s*transform:\s*none;\s*\}/m.exec(
      THEME_CSS,
    );
  assert.ok(restraintMatch, 'Collapsible headers and <summary> must explicitly enforce transform: none on :active');
  for (const mustRestrain of [
    '.decisions-hdr:active:not(:disabled)',
    '.archived-card-toggle:active:not(:disabled)',
    '.ext-codex-toggle:active:not(:disabled)',
    '.o2-fold-btn:active:not(:disabled)',
    '.pt-ctask-arch-toggle:active:not(:disabled)',
    '.pt-ctask-arch-sec-toggle:active:not(:disabled)',
    '.pt-ctask-ungrouped-toggle:active:not(:disabled)',
    'button.msg-user-quote-card:active:not(:disabled)',
    'details > summary:active',
  ]) {
    assert.ok(restraintMatch[0].includes(mustRestrain), `Missing press restraint for ${mustRestrain}`);
  }

  // Visual hierarchy, light/dark layering, tabular-nums, focus-visible & responsive overflow protection
  assert.match(THEME_CSS, /\.pt-card,\s*\.goal-card,\s*\.overview-live-card\s*\{[^}]*box-shadow:\s*var\(--pt-shadow-sm\);/);
  assert.match(THEME_CSS, /:root\[data-theme="light"\]\s+\.decision-card\s*\{[^}]*background:\s*#ffffff;/);
  assert.match(THEME_CSS, /:root\[data-theme="light"\]\s+\.o2-th:not\(\.active-main\):not\(\.done\)[^}]*background:\s*#ffffff;/);
  assert.match(
    THEME_CSS,
    /:root\[data-theme="light"\]\s+\.o2-th\.active-main:hover\s*\{[^}]*border-color:\s*color-mix\(in srgb,\s*var\(--pt-th-accent\)\s+47%,\s*var\(--pt-line-strong\)\);/,
  );
  assert.match(THEME_CSS, /\.pt-ctask-cnt\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
  assert.match(THEME_CSS, /\.mem-size-pill\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
  assert.match(THEME_CSS, /\.update-meta-val\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
  assert.match(THEME_CSS, /\.o2-tht:focus-visible,[\s\S]*?outline:\s*2px solid/);
  assert.match(THEME_CSS, /@media \(max-width: 760px\)/);
  assert.match(THEME_CSS, /@media \(max-width: 560px\)/);
  assert.match(THEME_CSS, /\.board-body,\s*\.main\s*\{[^}]*overflow-x:\s*hidden;/);

  // app.js never embeds pt-reveal-in inside HTML template strings and always guards VM calls
  assert.equal(/class=["'][^"']*pt-reveal-in/.test(APP_JS), false, 'Must not hardcode pt-reveal-in in HTML templates');
  for (const fnName of [
    'function renderDecisionsPanel(',
    'function bindOverviewEvents(',
    'function bindCoordinatorTasksEvents(',
    'function bindArchivedFilterEvents(',
    'function renderExternalCodexSection(',
    'function bindSubDetailsToggleEvents(',
    'function renderThreadItems(',
  ]) {
    const fnBody = extractBalancedFn(APP_JS, fnName);
    assert.match(
      fnBody,
      /typeof triggerCollapsibleReveal === 'function'/,
      `${fnName} must guard triggerCollapsibleReveal for VM-sliced tests`,
    );
  }
});

test('2. triggerCollapsibleReveal lifecycle: animationName filtering, normal/soft dynamic timeout scaling, off/reduced-motion silence & no listener leak', async () => {
  const { doc } = createMiniDom();
  let reducedMedia = false;

  const revealCode = sliceBetween(APP_JS, '  function applyMotionPreference(pref) {', '  let goalCompanionSkin =');
  const ctx = vm.createContext({
    document: doc,
    window: {
      matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion') && reducedMedia }),
    },
    GOAL_COMPANION_MOTION_PREFS: ['normal', 'soft', 'off'],
    motionPreference: 'normal',
    WeakMap,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(`${revealCode}\nthis.applyMotionPreference = applyMotionPreference;\nthis.triggerCollapsibleReveal = triggerCollapsibleReveal;\nthis.clearCollapsibleReveal = clearCollapsibleReveal;`, ctx);

  const el = doc.createElement('div');
  doc.documentElement.appendChild(el);

  // Normal mode + animationend filtering
  assert.equal(ctx.triggerCollapsibleReveal(el), true);
  assert.equal(el.classList.contains('pt-reveal-in'), true);
  assert.equal(el.getListeners('animationend').length, 1);

  // Unrelated animationName and child bubbled events must not clear pt-reveal-in
  const childEl = doc.createElement('span');
  el.appendChild(childEl);
  el.dispatchEvent({ type: 'animationend', target: el, animationName: 'ptPulse' });
  assert.equal(el.classList.contains('pt-reveal-in'), true);
  el.dispatchEvent({ type: 'animationend', target: childEl, animationName: 'ptRevealIn' });
  assert.equal(el.classList.contains('pt-reveal-in'), true);

  // Matching animationName clears immediately and removes listener
  el.dispatchEvent({ type: 'animationend', target: el, animationName: 'ptRevealIn' });
  assert.equal(el.classList.contains('pt-reveal-in'), false);
  assert.equal(el.getListeners('animationend').length, 0);

  // Rapid repeated triggers keep exactly 1 listener and clear cleanly via normal fallback (~250ms)
  assert.equal(ctx.triggerCollapsibleReveal(el), true);
  assert.equal(ctx.triggerCollapsibleReveal(el), true);
  assert.equal(el.getListeners('animationend').length, 1);
  await new Promise((r) => setTimeout(r, 290));
  assert.equal(el.classList.contains('pt-reveal-in'), false);
  assert.equal(el.getListeners('animationend').length, 0);

  // Soft mode dynamically scales duration (~240 + 90 = 330ms): still active at 260ms, cleaned by 380ms
  ctx.applyMotionPreference('soft');
  assert.equal(ctx.triggerCollapsibleReveal(el), true);
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(el.classList.contains('pt-reveal-in'), true, 'soft mode must extend timeout past normal 250ms');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(el.classList.contains('pt-reveal-in'), false);
  assert.equal(el.getListeners('animationend').length, 0);

  // Switching to off while reveal is active clears immediately and future triggers are silent
  ctx.applyMotionPreference('normal');
  assert.equal(ctx.triggerCollapsibleReveal(el), true);
  assert.equal(el.classList.contains('pt-reveal-in'), true);
  ctx.applyMotionPreference('off');
  assert.equal(el.classList.contains('pt-reveal-in'), false);
  assert.equal(el.getListeners('animationend').length, 0);
  assert.equal(ctx.triggerCollapsibleReveal(el), false);
  assert.equal(el.classList.contains('pt-reveal-in'), false);

  // prefers-reduced-motion: reduce also keeps reveal silent
  ctx.applyMotionPreference('normal');
  reducedMedia = true;
  assert.equal(ctx.triggerCollapsibleReveal(el), false);
  assert.equal(el.classList.contains('pt-reveal-in'), false);
});

test('3. View A / Decisions / Coordinator Tasks / Archived / External Codex manual expand triggers pt-reveal-in without polling replay or :scope dependency', () => {
  const { doc } = createMiniDom();

  const revealCode = sliceBetween(APP_JS, '  function applyMotionPreference(pref) {', '  let goalCompanionSkin =');
  const decisionsCode = extractBalancedFn(APP_JS, 'function renderDecisionsPanel(');
  const overviewCode = extractBalancedFn(APP_JS, 'function bindOverviewEvents(');
  const coordCode = extractBalancedFn(APP_JS, 'function bindCoordinatorTasksEvents(');
  const archCode = extractBalancedFn(APP_JS, 'function bindArchivedFilterEvents(');
  const extCode = extractBalancedFn(APP_JS, 'function renderExternalCodexSection(');

  const decPanel = doc.createElement('section');
  decPanel.id = 'decisions-panel';
  doc.documentElement.appendChild(decPanel);

  const extSec = doc.createElement('section');
  extSec.id = 'ext-codex-section';
  doc.documentElement.appendChild(extSec);

  const boardContainer = doc.createElement('div');
  boardContainer.id = 'threads-cards';
  boardContainer.innerHTML = `
    <div id="tasks-progress-card" class="tasks-card collapsed">
      <button type="button" data-action="toggle-tasks" aria-expanded="false">Tasks</button>
      <div class="tasks-body">Task rows</div>
    </div>
    <section id="o2-threads-section" class="o2-threads collapsed">
      <button type="button" id="btn-threads-toggle" data-action="toggle-threads-section" aria-expanded="false">Threads</button>
      <div id="o2-threads-list" class="o2-threads-list" hidden>
        <div class="pt-ctask-card collapsed" data-task-key="tsk-1">
          <div class="pt-ctask-hdr" role="button" data-action="coord-task-toggle" data-task-key="tsk-1" aria-expanded="false">Task 1</div>
          <div class="pt-ctask-body" hidden>
            <div class="o2-th" data-id="th-1">
              <button type="button" class="o2-fold-btn" data-action="fold-th" data-id="th-1" aria-expanded="false">Fold</button>
              <div class="o2-tasks">Step 1</div>
              <div class="o2-th-usage">Usage</div>
              <div class="o2-th-actions">Acts</div>
            </div>
            <div class="pt-ctask-arch-sub collapsed">
              <button type="button" class="pt-ctask-arch-toggle" data-action="coord-task-arch-toggle" data-task-key="tsk-1" aria-expanded="false">Archived sub</button>
              <div class="pt-ctask-arch-list">Old thread</div>
            </div>
          </div>
        </div>
        <div id="coord-tasks-ungrouped" class="pt-ctask-ungrouped collapsed">
          <button type="button" class="pt-ctask-ungrouped-toggle" data-action="coord-tasks-ungrouped-toggle" aria-expanded="false">Ungrouped</button>
          <div class="pt-ctask-ungrouped-list" hidden>Loose thread</div>
        </div>
      </div>
    </section>
    <section id="archived-tasks-section" class="pt-ctask-arch-sec collapsed">
      <button type="button" data-action="coord-arch-tasks-toggle" aria-expanded="false">Arch tasks</button>
      <div id="coord-tasks-arch-sec-body">
        <div class="pt-ctask-arch-task-item" data-task-key="tsk-arch-1">
          <button type="button" data-action="coord-arch-task-threads" data-task-key="tsk-arch-1">Sub</button>
          <div class="pt-ctask-arch-list">Archived task thread</div>
        </div>
      </div>
    </section>
  `;
  doc.documentElement.appendChild(boardContainer);

  const archCard = doc.createElement('section');
  archCard.id = 'archived-card';
  archCard.className = 'pt-card archived-card is-collapsed';
  archCard.innerHTML = `
    <button type="button" id="btn-archived-threads-toggle" aria-expanded="false">Archived</button>
    <div id="archived-filter-bar"><button type="button" data-arch-filter="all">All</button></div>
    <div id="archived-list">Archived rows</div>
  `;
  doc.documentElement.appendChild(archCard);

  const ctx = vm.createContext({
    document: doc,
    window: { matchMedia: () => ({ matches: false }) },
    GOAL_COMPANION_MOTION_PREFS: ['normal', 'soft', 'off'],
    motionPreference: 'normal',
    WeakMap,
    Set,
    Map,
    setTimeout,
    clearTimeout,
    elDecisionsPanel: decPanel,
    decisionsPanelCollapsed: true,
    pendingDecisionIds: new Set(),
    expandedCustomDecisionIds: new Set(),
    decisionCustomDrafts: new Map(),
    decisionImeComposingIds: new Set(),
    activeInputState: null,
    deferredDecisionsList: null,
    supportsDecisionCustomReply: () => false,
    lastDecisionsRenderKey: '',
    lastDecisionPromptKey: '',
    lastSnap: { scopeKey: 's1', scopeKind: 'workspace', workspacePath: '/repo', hasGitRepo: true, capabilities: [] },
    currentTab: 'archived',
    archivedSubtab: 'external_codex',
    elExternalCodexSection: extSec,
    supportsExternalCodexSessions: () => true,
    supportsExternalCodexArchive: () => false,
    renderExternalCodexCard: (s) => `<div class="ext-codex-card">${s?.title || ''}</div>`,
    threadsSectionCollapsed: true,
    writeThreadsSectionCollapsedPref: () => {},
    threadsCardsDirty: false,
    threadsCardsRenderedExpanded: true,
    renderBoard: () => {},
    refreshRelativeTimeElements: () => {},
    refreshLiveThreadDurations: () => {},
    syncLiveDurationTimer: () => {},
    syncThreadsBulkFoldButton: () => {},
    tasksCardCollapsed: true,
    ungroupedTasksCollapsed: true,
    collapsedTaskIds: new Set(['tsk-1']),
    expandedArchivedTaskThreadIds: new Set(),
    lastThreadsCardsRenderKey: '',
    threadOpenState: new Map(),
    loadCoordTaskDetail: () => {},
    archivedTasksSectionExpanded: false,
    renderArchivedTasksSection: () => {},
    loadAllTasksForArchivedScope: () => {},
    archivedThreadsCollapsed: true,
    setArchivedThreadsCollapsed: (next) => {
      ctx.archivedThreadsCollapsed = next;
      archCard.classList.toggle('is-collapsed', next);
    },
    setArchivedFilterMode: () => {},
    externalCodexExpanded: false,
    externalCodexView: 'active',
    externalCodexLoaded: true,
    externalCodexArchivedLoaded: true,
    externalCodexLoading: false,
    externalCodexScopeKey: 's1',
    externalCodexSessions: [],
    externalCodexArchivedSessions: [],
    externalCodexTotal: 0,
    externalCodexArchivedTotal: 0,
    externalCodexError: '',
    lastExternalCodexRenderKey: '',
    lastExternalCodexHeaderKey: '',
    canManageExternalCodexArchive: () => false,
    loadExternalCodexSessions: () => {},
    markBoardDomMutated: () => {},
    beginBoardScrollPreserve: () => null,
    endBoardScrollPreserve: () => {},
    syncDecisionsHeader: () => {},
    buildDecisionsRenderKey: () => 'dk1',
    renderDecisionsPanelHtml: () =>
      `<button type="button" data-action="toggle-decisions" aria-expanded="false">Dec</button><div class="decisions-list"><div class="decision-card">D1</div></div>`,
    ICONS: { chevronRight: '<svg></svg>', refresh: '<svg></svg>' },
    curLocale: 'en',
    L: () => ({
      extCodexSecTitle: 'External',
      extCodexToggleTip: 'Tip',
      extCodexLocalArchiveBadge: 'Local',
      extCodexLocalArchiveBadgeTip: '',
      extCodexReadOnlyBadge: 'RO',
      extCodexEmpty: 'None',
      extCodexArchivedEmpty: 'None archived',
      extCodexRefreshBtn: 'Refresh',
      extCodexRefreshTip: 'Refresh',
      extCodexViewActive: 'Active',
      extCodexViewArchived: 'Archived',
    }),
    esc: (s) => String(s || ''),
  });

  vm.runInContext(
    [
      revealCode,
      decisionsCode,
      overviewCode,
      coordCode,
      archCode,
      extCode,
      'this.renderDecisionsPanel = renderDecisionsPanel;',
      'this.bindOverviewEvents = bindOverviewEvents;',
      'this.bindCoordinatorTasksEvents = bindCoordinatorTasksEvents;',
      'this.bindArchivedFilterEvents = bindArchivedFilterEvents;',
      'this.renderExternalCodexSection = renderExternalCodexSection;',
      'this.clearCollapsibleReveal = clearCollapsibleReveal;',
    ].join('\n'),
    ctx,
  );

  // 1. Decisions panel
  ctx.renderDecisionsPanel([{ decisionId: 'd1' }]);
  assert.equal(decPanel.querySelector('.decisions-list').classList.contains('pt-reveal-in'), false);
  decPanel.querySelector('[data-action="toggle-decisions"]').click();
  assert.equal(decPanel.querySelector('.decisions-list').classList.contains('pt-reveal-in'), true);
  // Polling re-render while open must NOT trigger pt-reveal-in
  ctx.clearCollapsibleReveal(decPanel.querySelector('.decisions-list'));
  ctx.renderDecisionsPanel([{ decisionId: 'd1' }]);
  assert.equal(decPanel.querySelector('.decisions-list').classList.contains('pt-reveal-in'), false);

  // 2. Overview events (threads section, tasks card, task card, ungrouped, task arch sub, fold-th)
  ctx.bindOverviewEvents(boardContainer);
  boardContainer.querySelector('#btn-threads-toggle').click();
  assert.equal(boardContainer.querySelector('#o2-threads-list').classList.contains('pt-reveal-in'), true);
  boardContainer.querySelector('#btn-threads-toggle').click();
  assert.equal(boardContainer.querySelector('#o2-threads-list').classList.contains('pt-reveal-in'), false);

  boardContainer.querySelector('[data-action="toggle-tasks"]').click();
  assert.equal(boardContainer.querySelector('.tasks-body').classList.contains('pt-reveal-in'), true);

  // Plan A unified overview-live-card toggle: top header expands/collapses #tasks-progress-card and manages .overview-live-divider without touching .running-card
  const planAContainer = doc.createElement('div');
  planAContainer.id = 'threads-cards-plana';
  planAContainer.innerHTML = `
    <div id="o2-overview-top" class="o2-overview-top">
      <div class="pt-card overview-live-card has-running is-tasks-collapsed" data-overview-status="running">
        <button type="button" class="overview-live-hdr tasks-hdr" data-action="toggle-tasks" aria-expanded="false">Header</button>
        <div class="overview-live-section overview-live-running running-card"><div class="running-list"><div class="qrow"><svg class="row-spinner"></svg></div></div></div>
        <div id="tasks-progress-card" class="overview-live-section overview-live-tasks tasks-card collapsed" hidden>
          <div class="tasks-body">Task rows</div>
        </div>
      </div>
    </div>
  `;
  ctx.tasksCardCollapsed = true;
  ctx.bindOverviewEvents(planAContainer);
  const planACard = planAContainer.querySelector('.overview-live-card');
  const planARunning = planACard.querySelector('.running-card');
  const planASpinner = planACard.querySelector('svg.row-spinner');
  const planAHdr = planACard.querySelector('[data-action="toggle-tasks"]');
  const planATasks = planACard.querySelector('#tasks-progress-card');
  assert.equal(planACard.querySelector('.overview-live-divider'), null);
  planAHdr.click();
  assert.equal(planAHdr.getAttribute('aria-expanded'), 'true');
  assert.equal(planACard.classList.contains('is-tasks-expanded'), true);
  assert.equal(planACard.classList.contains('is-tasks-collapsed'), false);
  assert.equal(planATasks.hidden, false);
  assert.equal(planATasks.classList.contains('collapsed'), false);
  assert.ok(planACard.querySelector('.overview-live-divider'), 'divider must mount between running and expanded tasks');
  assert.equal(planACard.querySelector('.running-card'), planARunning);
  assert.equal(planACard.querySelector('svg.row-spinner'), planASpinner);
  assert.equal(planATasks.querySelector('.tasks-body').classList.contains('pt-reveal-in'), true);
  planAHdr.click();
  assert.equal(planAHdr.getAttribute('aria-expanded'), 'false');
  assert.equal(planACard.classList.contains('is-tasks-collapsed'), true);
  assert.equal(planATasks.hidden, true);
  assert.equal(planACard.querySelector('.overview-live-divider'), null, 'divider must unmount when tasks collapse');
  assert.equal(planACard.querySelector('svg.row-spinner'), planASpinner);
  assert.equal(planATasks.querySelector('.tasks-body').classList.contains('pt-reveal-in'), false);

  boardContainer.querySelector('[data-action="coord-task-toggle"]').click();
  assert.equal(boardContainer.querySelector('.pt-ctask-body').classList.contains('pt-reveal-in'), true);

  boardContainer.querySelector('[data-action="coord-tasks-ungrouped-toggle"]').click();
  assert.equal(boardContainer.querySelector('.pt-ctask-ungrouped-list').classList.contains('pt-reveal-in'), true);

  boardContainer.querySelector('[data-action="coord-task-arch-toggle"]').click();
  assert.equal(boardContainer.querySelector('.pt-ctask-arch-sub .pt-ctask-arch-list').classList.contains('pt-reveal-in'), true);

  // fold-th reveals direct sections without .o2-th-body and clears on close
  boardContainer.querySelector('[data-action="fold-th"]').click();
  assert.equal(boardContainer.querySelector('.o2-tasks').classList.contains('pt-reveal-in'), true);
  assert.equal(boardContainer.querySelector('.o2-th-usage').classList.contains('pt-reveal-in'), true);
  assert.equal(boardContainer.querySelector('.o2-th-actions').classList.contains('pt-reveal-in'), true);
  boardContainer.querySelector('[data-action="fold-th"]').click();
  assert.equal(boardContainer.querySelector('.o2-tasks').classList.contains('pt-reveal-in'), false);

  // 3. Coordinator archived tasks section & item toggle
  ctx.bindCoordinatorTasksEvents(doc);
  boardContainer.querySelector('[data-action="coord-arch-tasks-toggle"]').click();
  assert.equal(boardContainer.querySelector('#coord-tasks-arch-sec-body').classList.contains('pt-reveal-in'), true);
  boardContainer.querySelector('[data-action="coord-arch-task-threads"]').click();
  assert.equal(
    boardContainer.querySelector('.pt-ctask-arch-task-item .pt-ctask-arch-list').classList.contains('pt-reveal-in'),
    true,
  );

  // 4. Archived threads section toggle
  ctx.bindArchivedFilterEvents(doc);
  archCard.querySelector('#btn-archived-threads-toggle').click();
  assert.equal(archCard.querySelector('#archived-list').classList.contains('pt-reveal-in'), true);
  archCard.querySelector('#btn-archived-threads-toggle').click();
  assert.equal(archCard.querySelector('#archived-list').classList.contains('pt-reveal-in'), false);

  // 5. External Codex section toggle
  ctx.renderExternalCodexSection(ctx.lastSnap);
  assert.equal(extSec.querySelector('.ext-codex-body').classList.contains('pt-reveal-in'), false);
  extSec.querySelector('#btn-ext-codex-toggle').click();
  assert.equal(extSec.querySelector('.ext-codex-body').classList.contains('pt-reveal-in'), true);
});

test('4. View B renderThreadItems & bindSubDetailsToggleEvents: explicit open reveals once, synthetic hydrate/poll toggle never replays', () => {
  const { doc } = createMiniDom();

  const revealCode = sliceBetween(APP_JS, '  function applyMotionPreference(pref) {', '  let goalCompanionSkin =');
  const bindSubCode = extractBalancedFn(APP_JS, 'function bindSubDetailsToggleEvents(');
  const renderItemsCode = extractBalancedFn(APP_JS, 'function renderThreadItems(');

  const chatStream = doc.createElement('div');
  chatStream.id = 'chat-stream';
  doc.documentElement.appendChild(chatStream);

  const ctx = vm.createContext({
    document: doc,
    window: { matchMedia: () => ({ matches: false }) },
    GOAL_COMPANION_MOTION_PREFS: ['normal', 'soft', 'off'],
    motionPreference: 'normal',
    WeakMap,
    Set,
    Map,
    setTimeout,
    clearTimeout,
    elChatStream: chatStream,
    currentChatThreadId: 'th-v2',
    openThreadObj: { runState: 'RUN_STATE_IDLE', archived: false },
    currentThreadObj: { threadType: 'readonly' },
    threadVisibleCount: 40,
    THREAD_HISTORY_PAGE_SIZE: 40,
    briefExpanded: false,
    expandedUserMsgIds: new Set(),
    expandedUserQuoteKeys: new Set(),
    openTraceIds: new Set(['tr-already-open']),
    closedLiveTraceIds: new Set(),
    openSubDetailIds: new Set(['det-already-open']),
    lastRenderedItems: [
      { id: 'brief-1', kind: 'task_brief', taskText: 'A'.repeat(280), contextText: 'ctx details' },
      { id: 'u1', kind: 'user', text: `${Array.from({ length: 25 }, (_, i) => `line-${i}`).join('\n')}` },
      { id: 'tr-manual', kind: 'trace', durationSec: 2, entries: [{ kind: 'tool', label: 'Read' }] },
      { id: 'tr-already-open', kind: 'trace', durationSec: 1, entries: [{ kind: 'tool', label: 'Edit' }] },
      { id: 'm1', kind: 'assistant', text: 'Answer' },
    ],
    lastStreamRenderKey: '',
    lastRenderedMessageCount: 0,
    lastRenderedStreamLocale: 'en',
    curLocale: 'en',
    ICONS: { chevronRight: '<svg></svg>', emptyChat: '<svg></svg>' },
    L: () => ({
      briefTitle: 'Task Brief',
      briefExpand: 'Expand',
      briefCollapse: 'Collapse',
      briefCtx: 'Context',
      userExpand: (n) => `More (${n})`,
      userCollapse: 'Less',
      pendingSend: 'Sending',
      emptyChat: 'Empty',
      workedFor: (d) => `Worked for ${d}`,
      thinkingLive: 'Thinking',
    }),
    localizeActiveTraceHeader: (s) => String(s || ''),
    fmtWorkedDuration: (sec) => `${sec}s`,
    esc: (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    renderMarkdown: (s) => `<p>${String(s || '')}</p>`,
    buildUserMessageBubbleHtml: ({ id, text }) => ({
      html: `<div class="msg-user clamped" data-uid="${id}"><div class="msg-user-text">${text}</div><button type="button" class="msg-user-quote-card" data-quote-key="q1"><span class="msg-user-quote-text">Quoted line</span></button></div>`,
      lineCount: 25,
      isLongUser: true,
      isExpanded: false,
    }),
    formatDuration: () => '1s',
    renderTraceSummaryText: () => 'Worked for 1s',
    renderTraceEntriesHtml: () => '<div class="trace-entry">Step</div>',
    bindStreamInteractiveElements: () => {},
    extractStepIndexFromMsgId: () => undefined,
    addExpandedUserMsgId: (id) => ctx.expandedUserMsgIds.add(id),
    addExpandedUserQuoteKey: (k) => ctx.expandedUserQuoteKeys.add(k),
    triggerLoadEarlier: () => {},
    hydrateTraceBox: (det) => {
      const b = det.querySelector('.trace-body');
      if (b) b.innerHTML = '<div class="trace-entry">Hydrated</div>';
    },
    markStreamDomMutated: () => {},
    scrollToBottom: () => {},
  });

  vm.runInContext(
    [
      revealCode,
      bindSubCode,
      renderItemsCode,
      'this.bindSubDetailsToggleEvents = bindSubDetailsToggleEvents;',
      'this.renderThreadItems = renderThreadItems;',
    ].join('\n'),
    ctx,
  );

  ctx.renderThreadItems(ctx.lastRenderedItems, false, {});

  // 1. Brief expand reveals #brief-body
  const briefBody = doc.getElementById('brief-body');
  assert.equal(briefBody.classList.contains('pt-reveal-in'), false);
  chatStream.querySelector('#btn-toggle-brief').click();
  assert.equal(briefBody.classList.contains('pt-reveal-in'), true);
  chatStream.querySelector('#btn-toggle-brief').click();
  assert.equal(briefBody.classList.contains('pt-reveal-in'), false);

  // 2. Long user message & user quote expand reveal
  const userBox = chatStream.querySelector('.msg-user[data-uid="u1"]');
  chatStream.querySelector('.user-toggle').click();
  assert.equal(userBox.classList.contains('pt-reveal-in'), true);
  const quoteText = chatStream.querySelector('.msg-user-quote-text');
  chatStream.querySelector('[data-quote-key="q1"]').click();
  assert.equal(quoteText.classList.contains('pt-reveal-in'), true);

  // 3. .trace-box manual open triggers reveal; already-open synthetic hydrate toggle stays silent
  const manualTrace = chatStream.querySelector('details.trace-box[data-trace-id="tr-manual"]');
  manualTrace.open = true;
  manualTrace.dispatchEvent({ type: 'toggle', target: manualTrace });
  assert.equal(manualTrace.querySelector('.trace-body').classList.contains('pt-reveal-in'), true);

  const alreadyOpenTrace = chatStream.querySelector('details.trace-box[data-trace-id="tr-already-open"]');
  alreadyOpenTrace.open = true;
  alreadyOpenTrace.dispatchEvent({ type: 'toggle', target: alreadyOpenTrace });
  assert.equal(
    alreadyOpenTrace.querySelector('.trace-body').classList.contains('pt-reveal-in'),
    false,
    'synthetic/hydrated toggle for already-open trace must not replay reveal',
  );

  // 4. det-id (<details class="brief-ctx">) manual open vs already-open rehydrate
  const briefCtxDet = chatStream.querySelector('details.brief-ctx');
  assert.ok(briefCtxDet);
  const briefCtxPre = briefCtxDet.querySelector('pre');
  briefCtxDet.open = true;
  briefCtxDet.dispatchEvent({ type: 'toggle', target: briefCtxDet });
  assert.equal(briefCtxPre.classList.contains('pt-reveal-in'), true);

  // Synthetic toggle when already tracked in openSubDetailIds does NOT replay
  briefCtxPre.classList.remove('pt-reveal-in');
  briefCtxDet.open = true;
  briefCtxDet.dispatchEvent({ type: 'toggle', target: briefCtxDet });
  assert.equal(briefCtxPre.classList.contains('pt-reveal-in'), false);

  // 5. Polling / signature-change DOM node replacement preserves open state WITHOUT replaying pt-reveal-in
  manualTrace.querySelector('.trace-body').classList.remove('pt-reveal-in');
  ctx.lastRenderedItems = [
    { id: 'brief-1', kind: 'task_brief', taskText: 'A'.repeat(280), contextText: 'ctx details updated' },
    { id: 'u1', kind: 'user', text: `${Array.from({ length: 25 }, (_, i) => `line-${i}`).join('\n')}` },
    { id: 'tr-manual', kind: 'trace', durationSec: 5, entries: [{ kind: 'tool', label: 'Read' }, { kind: 'tool', label: 'Edit' }] },
    { id: 'tr-already-open', kind: 'trace', durationSec: 1, entries: [{ kind: 'tool', label: 'Edit' }] },
    { id: 'm1', kind: 'assistant', text: 'Answer' },
  ];
  ctx.renderThreadItems(ctx.lastRenderedItems, false, {});
  const replacedManualTrace = chatStream.querySelector('details.trace-box[data-trace-id="tr-manual"]');
  const replacedBriefCtxDet = chatStream.querySelector('details.brief-ctx');
  assert.notEqual(replacedManualTrace, manualTrace, 'sig change must replace trace <details> node');
  assert.notEqual(replacedBriefCtxDet, briefCtxDet, 'sig change must replace brief-ctx <details> node');
  assert.equal(replacedManualTrace.hasAttribute('open'), true);
  assert.equal(replacedBriefCtxDet.hasAttribute('open'), true);
  assert.equal(replacedManualTrace.querySelector('.trace-body').classList.contains('pt-reveal-in'), false);
  assert.equal(replacedBriefCtxDet.querySelector('pre').classList.contains('pt-reveal-in'), false);

  // Simulated async Chromium toggle event after replacing open <details> nodes must also stay silent
  replacedManualTrace.open = true;
  replacedManualTrace.dispatchEvent({ type: 'toggle', target: replacedManualTrace });
  replacedBriefCtxDet.open = true;
  replacedBriefCtxDet.dispatchEvent({ type: 'toggle', target: replacedBriefCtxDet });
  assert.equal(replacedManualTrace.querySelector('.trace-body').classList.contains('pt-reveal-in'), false);
  assert.equal(replacedBriefCtxDet.querySelector('pre').classList.contains('pt-reveal-in'), false);

  // 6. Default-open live tail trace (<details data-live-tail="1">) stays silent across initial render & rebuilds;
  //    reveals ONLY after manual collapse followed by manual re-expand
  ctx.openThreadObj = { runState: 'RUN_STATE_RUNNING', archived: false };
  ctx.lastRenderedItems = [
    ...ctx.lastRenderedItems,
    { id: 'tr-live-1', kind: 'trace', durationSec: 2, activeHeader: 'Reading', entries: [{ kind: 'tool', label: 'Read', running: true }] },
  ];
  ctx.renderThreadItems(ctx.lastRenderedItems, false, {});
  const liveTrace1 = chatStream.querySelector('details.trace-box[data-trace-id="tr-live-1"]');
  assert.ok(liveTrace1);
  assert.equal(liveTrace1.dataset.liveTail, '1');
  assert.equal(liveTrace1.hasAttribute('open'), true);
  assert.equal(liveTrace1.querySelector('.trace-body').classList.contains('pt-reveal-in'), false);

  // Async toggle right after default-open live tail render must not replay
  liveTrace1.open = true;
  liveTrace1.dispatchEvent({ type: 'toggle', target: liveTrace1 });
  assert.equal(liveTrace1.querySelector('.trace-body').classList.contains('pt-reveal-in'), false);

  // Live polling sig change replaces node cleanly while open -> still no reveal
  ctx.lastRenderedItems = [
    ...ctx.lastRenderedItems.slice(0, -1),
    { id: 'tr-live-1', kind: 'trace', durationSec: 4, activeHeader: 'Editing', entries: [{ kind: 'tool', label: 'Edit', running: true }] },
  ];
  ctx.renderThreadItems(ctx.lastRenderedItems, false, {});
  const liveTrace2 = chatStream.querySelector('details.trace-box[data-trace-id="tr-live-1"]');
  assert.notEqual(liveTrace2, liveTrace1);
  assert.equal(liveTrace2.hasAttribute('open'), true);
  assert.equal(liveTrace2.querySelector('.trace-body').classList.contains('pt-reveal-in'), false);

  // User manually collapses live tail, polling rebuild keeps it closed without reveal
  liveTrace2.open = false;
  liveTrace2.dispatchEvent({ type: 'toggle', target: liveTrace2 });
  assert.equal(ctx.closedLiveTraceIds.has('tr-live-1'), true);
  assert.equal(liveTrace2.querySelector('.trace-body').classList.contains('pt-reveal-in'), false);

  ctx.lastRenderedItems = [
    ...ctx.lastRenderedItems.slice(0, -1),
    { id: 'tr-live-1', kind: 'trace', durationSec: 6, activeHeader: 'Testing', entries: [{ kind: 'tool', label: 'Test', running: true }] },
  ];
  ctx.renderThreadItems(ctx.lastRenderedItems, false, {});
  const liveTrace3 = chatStream.querySelector('details.trace-box[data-trace-id="tr-live-1"]');
  assert.equal(liveTrace3.hasAttribute('open'), false);
  assert.equal(liveTrace3.querySelector('.trace-body').classList.contains('pt-reveal-in'), false);

  // User manually re-expands live tail -> NOW triggers .pt-reveal-in
  liveTrace3.open = true;
  liveTrace3.dispatchEvent({ type: 'toggle', target: liveTrace3 });
  assert.equal(ctx.closedLiveTraceIds.has('tr-live-1'), false);
  assert.equal(liveTrace3.querySelector('.trace-body').classList.contains('pt-reveal-in'), true);
});

function extractCssRuleBlock(css, selectorPrefix) {
  const idx = css.indexOf(selectorPrefix);
  assert.notEqual(idx, -1, `Could not find CSS block "${selectorPrefix}"`);
  const openIdx = css.indexOf('{', idx);
  assert.notEqual(openIdx, -1, `Could not find opening brace for "${selectorPrefix}"`);
  let depth = 0;
  for (let i = openIdx; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(idx, i + 1);
    }
  }
  throw new Error(`Unclosed CSS block for "${selectorPrefix}"`);
}

function parseCssPct(block, varName) {
  const m = new RegExp(`${varName.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}:\\s*([0-9.]+)%`).exec(block);
  assert.ok(m, `Expected percentage variable ${varName} in block:\n${block}`);
  return Number(m[1]);
}

test('5. Goal card mood atmosphere, de-boxed .gc-focus-btn, skin/branch pill coloring, and segmented progress gradient invariants', () => {
  const cssNoComments = THEME_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false);
  assert.match(THEME_CSS, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);\s*\}/);
  assert.equal(SELF_SRC.includes('\u00b7'), false);
  assert.equal(SELF_SRC.includes('\r'), false);

  assert.match(THEME_CSS, /\.goal-card\s*\{[\s\S]*?linear-gradient\(\s*135deg/);
  assert.match(THEME_CSS, /\.goal-card::before\s*\{[\s\S]*?linear-gradient\(\s*90deg,\s*var\(--gc-card-accent\),\s*var\(--gc-card-accent-2\)\)/);
  assert.match(THEME_CSS, /#goal-kicker-text::before\s*\{[\s\S]*?background:\s*var\(--gc-card-accent\);/);
  assert.match(THEME_CSS, /\.gc-focus-btn\s*\{[\s\S]*?border:\s*1px solid transparent;[\s\S]*?background:\s*transparent;[\s\S]*?box-shadow:\s*none;/);
  assert.match(THEME_CSS, /\.gc-seg\.is-filled\s*\{\s*background:\s*linear-gradient\(\s*90deg,\s*var\(--gc-accent\),\s*var\(--gc-accent-2\)\);/);
  assert.match(THEME_CSS, /:root\[data-theme="light"\]\s+\.gc-seg:not\(\.is-filled\):not\(\.is-active\)\s*\{/);
  assert.match(THEME_CSS, /:root\[data-theme="light"\]\s+\.gc-seg\.is-filled\s*\{\s*background:\s*linear-gradient\(\s*90deg,\s*var\(--gc-accent\),\s*var\(--gc-accent-2\)\);/);
  assert.match(THEME_CSS, /\.gc-skin-btn::before\s*\{/);
  assert.match(THEME_CSS, /\.gc-pill\.is-branch\s*\{[\s\S]*?color-mix\(/);
  assert.match(APP_JS, /typeof elGoalCard !== ['"]undefined['"] && elGoalCard/);
});

test('6. Full-card 7-mood continuous tinting, inner companion layering, contrast/focus-visible preservation & repo-wide LF hygiene', () => {
  const cssNoComments = THEME_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false);
  assert.equal(THEME_CSS.includes('\u00b7'), false);
  assert.equal(APP_JS.includes('\u00b7'), false);
  assert.equal(SELF_SRC.includes('\u00b7'), false);

  // Repo-wide strict LF check on every .mjs file
  const crlfMjs = [];
  const walkMjs = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '.worktrees') continue;
      const fullPath = join(dir, ent.name);
      if (ent.isDirectory()) walkMjs(fullPath);
      else if (ent.isFile() && ent.name.endsWith('.mjs')) {
        if (readFileSync(fullPath).includes(13)) crlfMjs.push(fullPath);
      }
    }
  };
  walkMjs(REPO_ROOT);
  assert.deepEqual(crlfMjs, [], `All .mjs files must use strict LF: ${crlfMjs.join(', ')}`);

  // Outer .goal-card continuous 3-stop mood gradient (no pure var(--pt-surface) / var(--gc-card-surface) fallback in middle stop)
  const goalCardBlock = extractCssRuleBlock(cssNoComments, '.goal-card {');
  assert.equal(/overflow\s*:\s*hidden/i.test(goalCardBlock), false);
  assert.match(goalCardBlock, /--gc-card-tint-1:/);
  assert.match(goalCardBlock, /--gc-card-tint-mid:/);
  assert.match(goalCardBlock, /--gc-card-tint-2:/);
  assert.match(goalCardBlock, /--gc-card-hover-boost:/);
  const gradMatch = /background:\s*linear-gradient\(\s*135deg,([\s\S]*?)\)\s*;/.exec(goalCardBlock);
  assert.ok(gradMatch, 'Missing linear-gradient(135deg, ...) in .goal-card');
  const gradStopsText = gradMatch[1];
  assert.equal(
    /,\s*var\(--(?:gc-card-surface|pt-surface(?:-1)?)\)\s+\d+%/i.test(gradStopsText),
    false,
    'Gradient mid stop must NOT fall back to untinted surface',
  );
  assert.match(gradStopsText, /var\(--gc-card-tint-1\)[\s\S]*0%/);
  assert.match(gradStopsText, /var\(--gc-card-tint-mid\)[\s\S]*50%/);
  assert.match(gradStopsText, /var\(--gc-card-tint-2\)[\s\S]*100%/);

  // All 7 moods in dark & light themes carry continuous non-trivial tinting & matching borders
  const activeMoods = ['working', 'turbo', 'waiting', 'ready', 'alert', 'idle'];
  for (const mood of [...activeMoods, 'unbound']) {
    for (const prefix of [
      `.goal-card[data-mood="${mood}"] {`,
      `:root[data-theme="light"] .goal-card[data-mood="${mood}"] {`,
    ]) {
      const block = extractCssRuleBlock(cssNoComments, prefix);
      assert.match(block, /--gc-card-accent:/);
      assert.match(block, /--gc-card-accent-2:/);
      const t1 = parseCssPct(block, '--gc-card-tint-1');
      const tm = parseCssPct(block, '--gc-card-tint-mid');
      const t2 = parseCssPct(block, '--gc-card-tint-2');
      const bm = parseCssPct(block, '--gc-card-border-mix');
      assert.ok(t1 > tm && tm > t2, `${prefix} tint stops must descend smoothly (${t1} -> ${tm} -> ${t2})`);
      if (mood === 'unbound') {
        assert.ok(t1 >= 8 && t1 <= 12 && tm >= 6 && t2 >= 5, `${prefix} unbound tint must stay softly tinted yet restrained`);
        assert.ok(bm >= 18 && bm <= 26, `${prefix} unbound border mix expected 18-26%, got ${bm}%`);
      } else {
        assert.ok(t1 >= 14 && t1 <= 20, `${prefix} tint-1 expected 14-20%, got ${t1}%`);
        assert.ok(tm >= 11 && tm <= 15, `${prefix} tint-mid expected 11-15%, got ${tm}%`);
        assert.ok(t2 >= 9 && t2 <= 13, `${prefix} tint-2 expected 9-13%, got ${t2}%`);
        assert.ok(bm >= 30 && bm <= 38, `${prefix} border-mix expected 30-38%, got ${bm}%`);
      }
    }
  }

  // Hover lift without losing mood tinting
  for (const hoverSel of [
    '.goal-card:hover {',
    '.goal-card.clickable:hover {',
    ':root[data-theme="light"] .goal-card:hover {',
    ':root[data-theme="light"] .goal-card.clickable:hover {',
  ]) {
    const hoverBlock = extractCssRuleBlock(cssNoComments, hoverSel);
    assert.match(hoverBlock, /--gc-card-hover-boost:\s*[1-9]/);
    assert.match(hoverBlock, /border-color:/);
    assert.match(hoverBlock, /box-shadow:/);
  }

  // Inner #goal-companion translucent layered card & text contrast across dark/light themes
  const compDarkBlock = extractCssRuleBlock(cssNoComments, '.goal-companion {');
  assert.match(compDarkBlock, /background:\s*color-mix\(in srgb,\s*var\(--pt-bg\)\s+\d+%,\s*color-mix\(in srgb,\s*var\(--gc-accent\)\s+\d+%,\s*transparent\)\)/);
  const compLightBlock = extractCssRuleBlock(cssNoComments, ':root[data-theme="light"] .goal-companion {');
  assert.match(compLightBlock, /background:\s*color-mix\(in srgb,\s*#ffffff\s+\d+%,\s*color-mix\(in srgb,\s*var\(--gc-accent\)\s+\d+%,\s*transparent\)\)/);

  // Preserve c06642b light kicker contrast, readable sub-empty/stat-chips/pills & 7f22cbe :focus-visible focus rings
  const lightKickerBlock = extractCssRuleBlock(
    cssNoComments,
    ':root[data-theme="light"] .goal-card:not([data-mood="unbound"]) #goal-kicker-text {',
  );
  assert.match(lightKickerBlock, /color:\s*color-mix\(in srgb,\s*var\(--gc-card-accent\)\s+42%,\s*var\(--pt-fg\)\)/);

  const emptySubBlock = extractCssRuleBlock(cssNoComments, '.goal-sub-empty {');
  assert.match(emptySubBlock, /color:\s*var\(--pt-sub\);/);

  for (const chipSel of [
    ':root[data-theme="light"] .goal-stat-chip.is-waiting {',
    ':root[data-theme="light"] .goal-stat-chip.is-working {',
    ':root[data-theme="light"] .goal-stat-chip.is-idle {',
  ]) {
    const chipBlock = extractCssRuleBlock(cssNoComments, chipSel);
    assert.match(chipBlock, /background:\s*color-mix\([^;]*#ffffff\)/);
  }

  const parsedRules = [];
  for (const m of cssNoComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    parsedRules.push({ selector: m[1].trim(), body: m[2] });
  }
  for (const [focusSel, tokenRe] of [
    ['.gc-focus-btn:focus-visible:not(:disabled)', /color-mix\(in srgb,\s*var\(--gc-tone\)\s*76%,\s*transparent\)/],
    ['.gc-prog-btn:focus-visible:not(:disabled)', /color-mix\(in srgb,\s*var\(--gc-prog-tone,\s*var\(--gc-tone\)\)\s*76%,\s*transparent\)/],
    [':root[data-theme="light"] .gc-focus-btn:focus-visible:not(:disabled)', /color-mix\(in srgb,\s*var\(--gc-tone\)\s*78%,\s*#1e293b\)/],
    [':root[data-theme="light"] .gc-prog-btn:focus-visible:not(:disabled)', /color-mix\(in srgb,\s*var\(--gc-prog-tone,\s*var\(--gc-tone\)\)\s*78%,\s*#1e293b\)/],
  ]) {
    const dedicated = parsedRules.find((r) => r.selector === focusSel);
    assert.ok(dedicated, `Missing dedicated ${focusSel} focus ring rule`);
    assert.match(dedicated.body, /outline:\s*2px solid\b/);
    assert.match(dedicated.body, tokenRe);
    assert.match(dedicated.body, /outline-offset:\s*1px;/);
  }
  for (const r of parsedRules) {
    if (/(?:\.gc-focus-btn|\.gc-prog-btn):focus-visible/.test(r.selector)) {
      assert.equal(/outline\s*:\s*(?:none|0)\b/i.test(r.body), false, `${r.selector} must not suppress outline`);
    }
  }
});

test('5. Issue #63 P1-3 GPU compositor shimmer & full-state semantic Thread/Task tinting CSS + runtime visual status linkage', () => {
  const cssNoComments = THEME_CSS.replace(/\/\*[\s\S]*?\*\//g, '');

  // GPU compositor .animate-shimmer-text::after (zero mask-position animation, light & dark legible, shrink-wrapped, paused in reduced/off/pt-anim-paused)
  assert.equal(/mask-position/i.test(cssNoComments), false, 'theme.css must replace mask-position animation with GPU transform');
  const shimmerContainer = extractCssRuleBlock(cssNoComments, '.animate-shimmer-text {');
  assert.match(shimmerContainer, /position:\s*relative;/);
  assert.match(shimmerContainer, /overflow:\s*hidden;/);
  assert.match(shimmerContainer, /contain:\s*layout paint;/);
  assert.match(shimmerContainer, /isolation:\s*isolate;/);
  const shimmerAfter = extractCssRuleBlock(cssNoComments, '.animate-shimmer-text::after {');
  assert.match(shimmerAfter, /will-change:\s*transform,\s*opacity;/);
  assert.match(shimmerAfter, /backface-visibility:\s*hidden;/);
  assert.match(shimmerAfter, /animation:\s*ptShimmerText 1900ms linear infinite;/);
  assert.match(shimmerAfter, /rgb\(255 255 255 \/ 0\.04\)\s*24%/);
  assert.match(cssNoComments, /@keyframes ptShimmerText\s*\{[\s\S]*?translate3d\(/);
  const lightShimmerAfter = extractCssRuleBlock(cssNoComments, ':root[data-theme="light"] .animate-shimmer-text::after {');
  assert.match(lightShimmerAfter, /rgb\(255 255 255 \/ 0\.08\)\s*26%/);
  const lightAlphaMatch = lightShimmerAfter.match(/rgb\(255 255 255 \/ ([\d.]+)\)\s*50%/);
  assert.ok(lightAlphaMatch && Number(lightAlphaMatch[1]) <= 0.35, 'light shimmer peak opacity must stay soft (<= 0.35)');
  assert.match(cssNoComments, /\.o2-thn-val\.animate-shimmer-text\s*\{\s*flex:\s*0 1 auto;\s*\}/);
  assert.match(cssNoComments, /\.qrow-sub\.animate-shimmer-text\s*\{[^}]*align-self:\s*flex-start;/);
  assert.match(cssNoComments, /:root\.pt-anim-paused\s+\.animate-shimmer-text::after,/);
  assert.match(cssNoComments, /:root\[data-motion="off"\]\s+\.animate-shimmer-text::after\s*\{\s*display:\s*none;\s*animation:\s*none !important;/);

  // Strict 19 infinite rules & zero transition:all & zero --pt-surface regression
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*all\b/i.test(cssNoComments), false);
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false);

  // .o2-th.has-decision must NOT override error or archived semantic tinting (dark + light)
  assert.match(
    cssNoComments,
    /\.o2-th\.has-decision:not\(\[data-thread-status="error"\]\):not\(\[data-thread-status="archived"\]\)\s*\{/,
  );
  assert.match(
    cssNoComments,
    /:root\[data-theme="light"\]\s+\.o2-th\.has-decision:not\(\[data-thread-status="error"\]\):not\(\[data-thread-status="archived"\]\)\s*\{/,
  );
  assert.equal(
    /\.o2-th\.has-decision(?!:not\(\[data-thread-status="error"\]\):not\(\[data-thread-status="archived"\]\))/.test(cssNoComments),
    false,
    'Every .o2-th.has-decision CSS rule must exclude error and archived thread statuses',
  );

  // Active (quiet in-progress) vs Running (actively executing) coordinator task card tint separation
  const darkTaskBaseBlock = extractCssRuleBlock(cssNoComments, '.pt-ctask-card {');
  const darkTaskActiveBlock = extractCssRuleBlock(cssNoComments, '.pt-ctask-card[data-task-visual-status="active"] {');
  const darkTaskRunBlock = extractCssRuleBlock(cssNoComments, '.pt-ctask-card[data-task-visual-status="running"] {');
  assert.equal(darkTaskBaseBlock.includes('#60a5fa'), false, 'dark active .pt-ctask-card must not use running ice-blue #60a5fa');
  assert.equal(darkTaskActiveBlock.includes('#60a5fa'), false, 'dark [data-task-visual-status="active"] must use mist slate, not ice-blue');
  assert.match(darkTaskRunBlock, /--pt-tk-accent:\s*#60a5fa;/);

  const lightTaskBaseBlock = extractCssRuleBlock(cssNoComments, ':root[data-theme="light"] .pt-ctask-card {');
  const lightTaskActiveBlock = extractCssRuleBlock(cssNoComments, ':root[data-theme="light"] .pt-ctask-card[data-task-visual-status="active"] {');
  const lightTaskRunBlock = extractCssRuleBlock(cssNoComments, ':root[data-theme="light"] .pt-ctask-card[data-task-visual-status="running"] {');
  assert.equal(lightTaskBaseBlock.includes('#2563eb'), false, 'light active .pt-ctask-card must not use hard royal-blue #2563eb');
  assert.equal(lightTaskBaseBlock.includes('#3b82f6'), false, 'light active .pt-ctask-card must not use running ice-blue #3b82f6');
  assert.equal(lightTaskActiveBlock.includes('#3b82f6'), false, 'light [data-task-visual-status="active"] must use mist slate, not ice-blue');
  assert.match(lightTaskRunBlock, /--pt-tk-accent:\s*#3b82f6;/);

  // Full-state semantic tinting rules (dark + light) across unified overview card, .qrow, .o2-th, .pt-ctask-card & .pt-ctask-arch-task-item
  for (const selectorPrefix of [
    '.overview-live-card {',
    '.overview-live-card[data-overview-status="running"] {',
    '.overview-live-card[data-overview-status="waiting"] {',
    '.overview-live-card[data-overview-status="error"] {',
    '.overview-live-card[data-overview-status="ready"] {',
    ':root[data-theme="light"] .overview-live-card {',
    ':root[data-theme="light"] .overview-live-card[data-overview-status="running"] {',
    ':root[data-theme="light"] .overview-live-card[data-overview-status="waiting"] {',
    ':root[data-theme="light"] .overview-live-card[data-overview-status="error"] {',
    ':root[data-theme="light"] .overview-live-card[data-overview-status="ready"] {',
    '.overview-live-divider {',
    ':root[data-theme="light"] .overview-live-divider {',
    '.qrow[data-thread-status="running"]',
    '.qrow[data-thread-status="waiting"]',
    '.qrow[data-thread-status="error"]',
    '.qrow[data-thread-status="ready"]',
    '.qrow[data-thread-status="archived"]',
    '.qrow.active-main {',
    ':root[data-theme="light"] .qrow[data-thread-status="waiting"]',
    ':root[data-theme="light"] .qrow.active-main {',
    '.o2-th[data-thread-status="running"] {',
    '.o2-th[data-thread-status="waiting"] {',
    '.o2-th[data-thread-status="error"] {',
    '.o2-th[data-thread-status="ready"] {',
    '.o2-th[data-thread-status="archived"] {',
    ':root[data-theme="light"] .o2-th[data-thread-status="running"] {',
    ':root[data-theme="light"] .o2-th[data-thread-status="waiting"] {',
    ':root[data-theme="light"] .o2-th[data-thread-status="error"] {',
    ':root[data-theme="light"] .o2-th[data-thread-status="ready"] {',
    ':root[data-theme="light"] .o2-th[data-thread-status="archived"] {',
    ':root[data-theme="light"] .o2-th.active-main {',
    '.pt-ctask-card {',
    '.pt-ctask-card[data-task-visual-status="running"] {',
    '.pt-ctask-card[data-task-visual-status="waiting"] {',
    '.pt-ctask-card[data-task-visual-status="error"] {',
    '.pt-ctask-card[data-task-visual-status="completed"] {',
    '.pt-ctask-card[data-task-visual-status="archived"] {',
    ':root[data-theme="light"] .pt-ctask-card {',
    ':root[data-theme="light"] .pt-ctask-card[data-task-visual-status="running"] {',
    ':root[data-theme="light"] .pt-ctask-threads .o2-th {',
    '.pt-ctask-arch-task-item {',
    ':root[data-theme="light"] .pt-ctask-arch-task-item {',
  ]) {
    assert.ok(cssNoComments.includes(selectorPrefix), `Missing semantic tint rule ${selectorPrefix}`);
  }

  // Runtime VM verification for resolveThreadVisualStatus, resolveTaskVisualStatus, resolveOverviewLiveStatus, renderSwarmRow, renderRunningCard, renderOverviewLiveHeader, renderTasksCard, renderOverviewLiveCard
  const resolveThreadSrc = extractBalancedFn(APP_JS, 'function resolveThreadVisualStatus(');
  const resolveTaskSrc = extractBalancedFn(APP_JS, 'function resolveTaskVisualStatus(');
  const resolveOverviewSrc = extractBalancedFn(APP_JS, 'function resolveOverviewLiveStatus(');
  const renderSwarmRowSrc = extractBalancedFn(APP_JS, 'function renderSwarmRow(');
  const renderRunningSrc = extractBalancedFn(APP_JS, 'function renderRunningCard(');
  const renderOverviewHdrSrc = extractBalancedFn(APP_JS, 'function renderOverviewLiveHeader(');
  const renderTasksSrc = extractBalancedFn(APP_JS, 'function renderTasksCard(');
  const renderOverviewLiveSrc = extractBalancedFn(APP_JS, 'function renderOverviewLiveCard(');

  const vmCtx = vm.createContext({
    esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    L: () => ({
      cardRunning: 'Running',
      cardTasks: 'Tasks',
      secWaitConfirm: 'Waiting',
      secDone: 'Done',
      actPreview: 'Preview',
      actFolder: 'Folder',
      actArchive: 'Archive',
      actCleanWt: 'Clean WT',
      actCleanWtTip: 'Clean WT',
      actMarkReadTip: 'Mark Read',
      popoutTip: 'Popout',
      fEngineCodex: 'Codex',
      codexBadgeLabel: 'CODEX',
      stepsUnit: (n) => `${n} steps`,
      waitingChip: (n) => `${n} waiting`,
      subheadRecent: (n) => `Recent ${n}`,
      subheadWaiting: (n) => `Waiting ${n}`,
      subheadCompleted: (n) => `Completed ${n}`,
      tasksHdrHtml: (done, total) => `Tasks ${done}/${total}`,
    }),
    ICONS: {
      doneCheck: '<svg class="done-ico"></svg>',
      archCheck: '<svg class="arch-ico"></svg>',
      rowSpinner: '<svg class="row-spinner"></svg>',
      waitAlert: '<svg class="wait-ico"></svg>',
      chevronRight: '<svg class="chev-ico"></svg>',
      check: 'ok',
      popout: 'out',
    },
    relTime: () => '1m',
    renderTasksProgressRingSvg: () => '<svg class="prog-svg"></svg>',
    tasksCardCollapsed: false,
    sortMode: 'status',
    computeInlineSubtitle: () => 'Working',
    renderInlineSubtitleHtml: () => '<span class="sub-frag">Working</span>',
    getActiveMainWorkerConvId: () => 'conv-active',
    isCodexThread: () => false,
    canOpenThreadInMain: () => true,
  });
  vm.runInContext(
    `${resolveThreadSrc}\n${resolveTaskSrc}\n${resolveOverviewSrc}\n${renderSwarmRowSrc}\n${renderRunningSrc}\n${renderOverviewHdrSrc}\n${renderTasksSrc}\n${renderOverviewLiveSrc}\n` +
      `this.resolveThreadVisualStatus = resolveThreadVisualStatus;\n` +
      `this.resolveTaskVisualStatus = resolveTaskVisualStatus;\n` +
      `this.resolveOverviewLiveStatus = resolveOverviewLiveStatus;\n` +
      `this.renderSwarmRow = renderSwarmRow;\n` +
      `this.renderRunningCard = renderRunningCard;\n` +
      `this.renderOverviewLiveHeader = renderOverviewLiveHeader;\n` +
      `this.renderTasksCard = renderTasksCard;\n` +
      `this.renderOverviewLiveCard = renderOverviewLiveCard;`,
    vmCtx,
  );

  // Thread visual states (including stalled -> error even when bucket === 'working', archived ignores stalled)
  assert.equal(vmCtx.resolveThreadVisualStatus({ bucket: 'working' }), 'running');
  assert.equal(vmCtx.resolveThreadVisualStatus({ bucket: 'working', watchdog: { stalled: true } }), 'error');
  assert.equal(vmCtx.resolveThreadVisualStatus({ bucket: 'waiting', waitingReason: 'confirm' }), 'waiting');
  assert.equal(vmCtx.resolveThreadVisualStatus({ bucket: 'waiting', waitingReason: 'error' }), 'error');
  assert.equal(vmCtx.resolveThreadVisualStatus({ bucket: 'idle', codex: { abnormalExit: true } }), 'error');
  assert.equal(vmCtx.resolveThreadVisualStatus({ bucket: 'idle', codex: { abnormalExit: true }, canceledAt: '2026-01-01T00:00:00Z' }), 'ready');
  assert.equal(vmCtx.resolveThreadVisualStatus({ bucket: 'idle', archived: true, watchdog: { stalled: true } }), 'archived');

  // Task visual states priority: archived > blocked > completed > error > waiting > running > active (including decisionThreadIds & stalled)
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'archived' }, [{ bucket: 'working' }]), 'archived');
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'blocked' }, [{ bucket: 'working' }]), 'blocked');
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'completed' }, [{ bucket: 'idle' }]), 'completed');
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'active' }, [{ bucket: 'working' }, { bucket: 'waiting', waitingReason: 'error' }]), 'error');
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'active' }, [{ bucket: 'working' }, { bucket: 'waiting', waitingReason: 'confirm' }]), 'waiting');
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'active' }, [{ bucket: 'working' }, { threadId: 't-dec', bucket: 'idle' }], new Set(['t-dec'])), 'waiting');
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'active' }, [{ bucket: 'working' }, { bucket: 'idle' }]), 'running');
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'active' }, [{ bucket: 'idle' }]), 'active');
  assert.equal(vmCtx.resolveTaskVisualStatus({ status: 'active' }, [{ bucket: 'working', watchdog: { stalled: true } }]), 'error');

  // Rendered HTML attributes
  const rowRunning = vmCtx.renderSwarmRow({ threadId: 't1', localId: 'thr-1', title: 'R', bucket: 'working', conversationId: 'conv-active' });
  assert.match(rowRunning, /data-thread-status="running"/);
  assert.match(rowRunning, /active-main/);
  const rowStalled = vmCtx.renderSwarmRow({ threadId: 't2', localId: 'thr-2', title: 'S', bucket: 'working', watchdog: { stalled: true } });
  assert.match(rowStalled, /data-thread-status="error"/);
  assert.match(rowStalled, /is-stalled/);

  assert.match(vmCtx.renderRunningCard([{ threadId: 't1', title: 'A', bucket: 'working' }]), /data-running-status="running"/);
  assert.match(vmCtx.renderRunningCard([{ threadId: 't1', title: 'A', bucket: 'working', watchdog: { stalled: true } }]), /data-running-status="error"/);
  assert.match(vmCtx.renderTasksCard([], [{ threadId: 't2', title: 'Done', bucket: 'idle' }], 0, 1), /data-tasks-status="ready"/);
  assert.match(vmCtx.renderTasksCard([{ threadId: 't3', title: 'Wait', bucket: 'waiting' }], [{ threadId: 't2', title: 'Done', bucket: 'idle' }], 0, 2), /data-tasks-status="waiting"/);
  assert.match(vmCtx.renderTasksCard([{ threadId: 't4', title: 'Err', bucket: 'waiting', waitingReason: 'error' }], [], 0, 1), /data-tasks-status="error"/);
  // renderTasksCard recognizes stalled thread inside working list (consistent with renderRunningCard)
  assert.match(
    vmCtx.renderTasksCard(
      [],
      [{ threadId: 't2', title: 'Done', bucket: 'idle' }],
      1,
      2,
      [{ threadId: 't1', title: 'Stalled', bucket: 'working', watchdog: { stalled: true } }],
    ),
    /data-tasks-status="error"/,
  );
  assert.match(
    vmCtx.renderTasksCard(
      [],
      [{ threadId: 't2', title: 'Done', bucket: 'idle' }],
      1,
      2,
      [{ threadId: 't1', title: 'Healthy', bucket: 'working' }],
    ),
    /data-tasks-status="running"/,
  );

  // renderSwarmRow & renderTasksCard respect decisionThreadIds parity while keeping error/archived precedence
  const rowReadyDec = vmCtx.renderSwarmRow(
    { threadId: 't-dec', localId: 'thr-5', title: 'Dec', bucket: 'idle' },
    new Set(['t-dec']),
  );
  assert.match(rowReadyDec, /data-thread-status="waiting"/);
  const rowErrDec = vmCtx.renderSwarmRow(
    { threadId: 't-err', localId: 'thr-6', title: 'ErrDec', bucket: 'waiting', waitingReason: 'error' },
    new Set(['t-err']),
  );
  assert.match(rowErrDec, /data-thread-status="error"/);
  const rowArchDec = vmCtx.renderSwarmRow(
    { threadId: 't-arch', localId: 'thr-7', title: 'ArchDec', bucket: 'idle', archived: true },
    new Set(['t-arch']),
  );
  assert.match(rowArchDec, /data-thread-status="archived"/);
  const tasksWithDec = vmCtx.renderTasksCard(
    [],
    [{ threadId: 't-dec', localId: 'thr-5', title: 'Dec', bucket: 'idle' }],
    0,
    1,
    [],
    new Set(['t-dec']),
  );
  assert.match(tasksWithDec, /data-tasks-status="waiting"/);
  assert.match(tasksWithDec, /data-thread-status="waiting"/);
  const runningWithDec = vmCtx.renderRunningCard(
    [{ threadId: 't-run-dec', localId: 'thr-8', title: 'RunDec', bucket: 'working' }],
    new Set(['t-run-dec']),
  );
  assert.match(runningWithDec, /data-thread-status="waiting"/);

  // Plan A unified Title-Header card structure:
  // 1) Top unified title header always first; 2) running-only -> static div.is-static (no chevron/toggle);
  // 3) ready-only collapsed/expanded -> button + chevron, no divider;
  // 4) running + ready collapsed -> running visible, tasks hidden, no divider;
  // 5) running + ready expanded -> header -> running -> single divider -> tasks; empty -> ''
  assert.equal(vmCtx.renderOverviewLiveCard([], [], [], 0), '');
  assert.equal(vmCtx.renderTasksCard([], [], 1, 1), '');

  const onlyRunningHtml = vmCtx.renderOverviewLiveCard(
    [{ threadId: 't1', title: 'RunOnly', bucket: 'working' }],
    [],
    [],
    1,
  );
  assert.match(onlyRunningHtml, /class="pt-card overview-live-card has-running is-running-only"/);
  assert.match(onlyRunningHtml, /data-overview-status="running"/);
  assert.match(onlyRunningHtml, /<div class="overview-live-hdr tasks-hdr is-static">/);
  assert.match(onlyRunningHtml, /overview-live-hdr tasks-hdr is-static[\s\S]*Tasks 0\/1[\s\S]*class="[^"]*\brunning-card\b/);
  assert.equal(onlyRunningHtml.includes('tasks-chev'), false, 'running-only static header must hide chevron');
  assert.equal(onlyRunningHtml.includes('data-action="toggle-tasks"'), false, 'running-only static header must not toggle');
  assert.equal(onlyRunningHtml.includes('aria-expanded'), false, 'running-only static header must omit aria-expanded');
  assert.equal(onlyRunningHtml.includes('overview-live-divider'), false, 'running-only card must not render divider');
  assert.equal(onlyRunningHtml.includes('tasks-progress-card'), false, 'running-only card must not render ready section');

  vmCtx.tasksCardCollapsed = true;
  const onlyReadyCollapsedHtml = vmCtx.renderOverviewLiveCard(
    [],
    [],
    [{ threadId: 't2', title: 'ReadyOnly', bucket: 'idle' }],
    1,
  );
  assert.match(onlyReadyCollapsedHtml, /class="pt-card overview-live-card is-tasks-collapsed"/);
  assert.match(onlyReadyCollapsedHtml, /data-overview-status="ready"/);
  assert.match(onlyReadyCollapsedHtml, /<button type="button" class="overview-live-hdr tasks-hdr" data-action="toggle-tasks" aria-expanded="false">/);
  assert.match(onlyReadyCollapsedHtml, /class="tasks-chev"/);
  assert.match(onlyReadyCollapsedHtml, /id="tasks-progress-card"[^>]*hidden/);
  assert.equal(onlyReadyCollapsedHtml.includes('running-card'), false, 'ready-only card must not render running section');
  assert.equal(onlyReadyCollapsedHtml.includes('overview-live-divider'), false, 'ready-only card must not render divider');

  vmCtx.tasksCardCollapsed = false;
  const onlyReadyExpandedHtml = vmCtx.renderOverviewLiveCard(
    [],
    [],
    [{ threadId: 't2', title: 'ReadyOnly', bucket: 'idle' }],
    1,
  );
  assert.match(onlyReadyExpandedHtml, /class="pt-card overview-live-card is-tasks-expanded"/);
  assert.match(onlyReadyExpandedHtml, /<button type="button" class="overview-live-hdr tasks-hdr" data-action="toggle-tasks" aria-expanded="true">/);
  assert.match(onlyReadyExpandedHtml, /id="tasks-progress-card"/);
  assert.equal(onlyReadyExpandedHtml.includes('overview-live-divider'), false, 'ready-only expanded card must not render divider');

  vmCtx.tasksCardCollapsed = true;
  const bothCollapsedHtml = vmCtx.renderOverviewLiveCard(
    [{ threadId: 't1', title: 'Run', bucket: 'working' }],
    [{ threadId: 't3', title: 'Wait', bucket: 'waiting' }],
    [{ threadId: 't2', title: 'Done', bucket: 'idle' }],
    3,
  );
  assert.match(bothCollapsedHtml, /class="pt-card overview-live-card has-running is-tasks-collapsed"/);
  assert.match(bothCollapsedHtml, /overview-live-hdr tasks-hdr" data-action="toggle-tasks" aria-expanded="false"[\s\S]*Tasks 1\/3[\s\S]*1 waiting[\s\S]*class="[^"]*\brunning-card\b[\s\S]*id="tasks-progress-card"[^>]*hidden/);
  assert.equal(bothCollapsedHtml.includes('overview-live-divider'), false, 'running + collapsed tasks must not render divider');

  vmCtx.tasksCardCollapsed = false;
  const bothSectionsHtml = vmCtx.renderOverviewLiveCard(
    [{ threadId: 't1', title: 'Run', bucket: 'working' }],
    [{ threadId: 't3', title: 'Wait', bucket: 'waiting' }],
    [{ threadId: 't2', title: 'Done', bucket: 'idle' }],
    3,
  );
  assert.equal((bothSectionsHtml.match(/\boverview-live-card\b/g) || []).length, 1, 'must render strictly one outer card');
  assert.match(bothSectionsHtml, /class="pt-card overview-live-card has-running is-tasks-expanded"/);
  assert.match(bothSectionsHtml, /data-overview-status="waiting"/);
  assert.match(bothSectionsHtml, /overview-live-hdr tasks-hdr" data-action="toggle-tasks" aria-expanded="true"[\s\S]*class="[^"]*\brunning-card\b[\s\S]*overview-live-divider[\s\S]*id="tasks-progress-card"/);
  assert.equal((bothSectionsHtml.match(/class="overview-live-divider"/g) || []).length, 1, 'must render exactly one divider when both running and expanded tasks exist');
  assert.equal((bothSectionsHtml.match(/class="overview-live-hdr/g) || []).length, 1, 'must not render duplicate header inside #tasks-progress-card');

  const stalledBothHtml = vmCtx.renderOverviewLiveCard(
    [{ threadId: 't1', title: 'RunStall', bucket: 'working', watchdog: { stalled: true } }],
    [{ threadId: 't3', title: 'Wait', bucket: 'waiting' }],
    [{ threadId: 't2', title: 'Done', bucket: 'idle' }],
    3,
  );
  assert.match(stalledBothHtml, /data-overview-status="error"/, 'stalled running overrides waiting on unified card');

  // Coordinator task card & archived item templates wire resolveTaskVisualStatus / archived & overview-top passes unified args
  const coordTaskFnSrc = extractBalancedFn(APP_JS, 'function renderCoordTaskCardHtml(');
  assert.match(coordTaskFnSrc, /resolveTaskVisualStatus/);
  assert.match(coordTaskFnSrc, /data-task-visual-status=/);
  const archTaskFnSrc = extractBalancedFn(APP_JS, 'function renderArchivedTasksSection(');
  assert.match(archTaskFnSrc, /data-task-visual-status="archived"/);
  const o2CardFnSrc = extractBalancedFn(APP_JS, 'function renderO2ThreadCard(');
  assert.match(o2CardFnSrc, /resolveThreadVisualStatus/);
  assert.match(o2CardFnSrc, /data-thread-status=/);
  const renderBoardSlice = extractBalancedFn(APP_JS, 'function renderBoard(');
  assert.match(renderBoardSlice, /renderOverviewLiveCard\(working,\s*waiting,\s*idle,\s*active\.length,\s*decisionThreadIds\)/);
  assert.match(renderBoardSlice, /renderRunningCard\(working,\s*decisionThreadIds\)/);
  assert.match(renderBoardSlice, /renderTasksCard\(waiting,\s*idle,\s*working\.length,\s*active\.length,\s*working,\s*decisionThreadIds\)/);
  assert.match(renderBoardSlice, /nextOverviewTopKey\s*=\s*JSON\.stringify\(\{[\s\S]*?decIds:/);
});

test('7. [tsk-029] Sidebar column goal-card left-edge parity, zero 3px bars, desaturated mist tint hierarchy, .active-main soft halo & nested layering', () => {
  const cssNoComments = THEME_CSS.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\r\n/g, '\n');

  // 1. Strict CSS engineering redlines
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19, 'theme.css must maintain exact 19 infinite rules');
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false, 'zero transition: all');
  assert.equal(/transition-property\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false, 'zero transition-property: all');
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false, 'zero un-suffixed --pt-surface');
  assert.equal(THEME_CSS.includes('\u00b7'), false, 'zero U+00B7 in theme.css');
  assert.equal(SELF_SRC.includes('\u00b7'), false, 'zero U+00B7 in test file');
  assert.equal(SELF_SRC.includes('\r'), false, 'strict LF in test file');

  // Every custom percentage variable for card/row tint, border-mix & hover-boost must carry explicit % unit
  for (const m of cssNoComments.matchAll(/(--(?:gc|pt)-(?:card|ol|rc|tc|th|row|tk)-(?:tint(?:-[a-z0-9]+)?|border-mix|hover-boost))\s*:\s*([^;]+);/g)) {
    assert.match(
      m[2].trim(),
      /^-?[0-9.]+%$/,
      `Custom percentage token ${m[1]} must include explicit % unit, got "${m[2].trim()}"`,
    );
  }

  // 2. Zero left solid accent bars across the entire sidebar column (.overview-live-card, .running-card, .tasks-card, .qrow, .o2-th, .pt-ctask-card, .pt-ctask-arch-task-item)
  for (const forbiddenToken of [
    '--pt-th-bar-width',
    '--pt-th-bar-alpha',
    '--pt-row-bar-width',
    '--pt-row-bar-alpha',
    '--pt-tk-bar-alpha',
  ]) {
    assert.equal(cssNoComments.includes(forbiddenToken), false, `Left-bar variable ${forbiddenToken} must be completely removed`);
  }

  const parsedRules = [];
  for (const m of cssNoComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    parsedRules.push({ selector: m[1].trim(), body: m[2] });
  }
  const getExactRuleBody = (exactSelector) => {
    const found = parsedRules.find((r) => r.selector === exactSelector);
    assert.ok(found, `Expected exact CSS rule "${exactSelector}"`);
    return found.body;
  };
  const columnSelectorRe = /\.(?:overview-live-card|running-card|tasks-card|qrow|o2-th|pt-ctask-card|pt-ctask-arch-task-item|decision-card)(?![a-zA-Z0-9_-])/;
  const matchedColumnRules = parsedRules.filter((r) => columnSelectorRe.test(r.selector));
  assert.ok(matchedColumnRules.length >= 40, 'Expected full set of sidebar card/row rules');
  for (const rule of matchedColumnRules) {
    assert.equal(
      /\bborder-left(?:-width|-style|-color)?\s*:/i.test(rule.body),
      false,
      `Selector "${rule.selector}" must not use border-left`,
    );
    assert.equal(
      /\binset\s+(?!0(?:\s|px\b))-?[0-9.]+px\s+0\b/i.test(rule.body),
      false,
      `Selector "${rule.selector}" must not use horizontal inset left bar`,
    );
  }

  // Uniform 1px hairline border + top 1px specular highlight matching .goal-card (and zero overflow: hidden clipping .active-main 2px ring)
  for (const baseSel of [
    '.overview-live-card',
    ':root[data-theme="light"] .overview-live-card',
    '.o2-th',
    ':root[data-theme="light"] .o2-th',
    '.qrow',
    ':root[data-theme="light"] .qrow',
    '.pt-ctask-card',
    ':root[data-theme="light"] .pt-ctask-card',
    '.pt-ctask-arch-task-item',
    ':root[data-theme="light"] .pt-ctask-arch-task-item',
    '.decision-card',
    ':root[data-theme="light"] .decision-card',
    ':root[data-status-tint="off"] .decision-card',
    ':root[data-theme="light"][data-status-tint="off"] .decision-card',
  ]) {
    const block = getExactRuleBody(baseSel);
    assert.match(block, /box-shadow:\s*inset 0 1px 0\b/, `${baseSel} must mirror .goal-card top subtle highlight without left bar`);
  }
  for (const unclippedSel of [
    '.overview-live-card',
    '.overview-live-running,\n.running-card',
    '.overview-live-tasks,\n.tasks-card',
    '.tasks-body',
  ]) {
    const block = getExactRuleBody(unclippedSel);
    assert.equal(/\boverflow\s*:\s*hidden\b/i.test(block), false, `${unclippedSel} must not clip .qrow.active-main 2px outer ring`);
  }

  // Unified top title header: radius, hairline separator, static state, and running subsection header downgrade
  const topHdrBlk = getExactRuleBody('.overview-live-card > .overview-live-hdr');
  assert.match(topHdrBlk, /border-radius:\s*calc\(var\(--pt-r-lg\) - 1px\)\s+calc\(var\(--pt-r-lg\) - 1px\)\s+0\s+0;/);
  assert.match(topHdrBlk, /border-bottom:\s*1px solid/);
  const singleLineHdrBlk = getExactRuleBody('.overview-live-card:not(.has-running).is-tasks-collapsed > .overview-live-hdr');
  assert.match(singleLineHdrBlk, /border-radius:\s*calc\(var\(--pt-r-lg\) - 1px\);/);
  assert.match(singleLineHdrBlk, /border-bottom:\s*0;/);
  const lightTopHdrBlk = getExactRuleBody(':root[data-theme="light"] .overview-live-card > .overview-live-hdr');
  assert.match(lightTopHdrBlk, /border-bottom-color:/);
  const staticHdrBlk = getExactRuleBody('.tasks-hdr.is-static');
  assert.match(staticHdrBlk, /cursor:\s*default;/);
  const hdrHoverBlk = getExactRuleBody('.tasks-hdr:not(.is-static):hover:not(:disabled)');
  assert.equal(/\bborder-color\s*:/i.test(hdrHoverBlk), false, 'header hover must not clobber border-bottom-color');
  const runningHdrBlk = getExactRuleBody('.running-hdr');
  assert.match(runningHdrBlk, /font-size:\s*10\.5px;/);
  assert.match(runningHdrBlk, /font-weight:\s*600;/);
  assert.match(runningHdrBlk, /text-transform:\s*uppercase;/);
  const nestedTasksBodyBlk = getExactRuleBody('.overview-live-card > .overview-live-tasks > .tasks-body');
  assert.match(nestedTasksBodyBlk, /border-top:\s*0;/);

  // 3. Desaturated mist tint & border hierarchy across dark and light themes
  const assertRange = (val, min, max, label) => {
    assert.ok(val >= min && val <= max, `${label} expected [${min}%, ${max}%], got ${val}%`);
  };

  // Outer unified tray: .overview-live-card (light 3-5.5%, dark 4.5-7.5%, border 14-18%)
  for (const darkTraySel of [
    '.overview-live-card',
    '.overview-live-card[data-overview-status="running"]',
    '.overview-live-card[data-overview-status="waiting"]',
    '.overview-live-card[data-overview-status="error"]',
    '.overview-live-card[data-overview-status="ready"]',
  ]) {
    const b = getExactRuleBody(darkTraySel);
    const t1 = parseCssPct(b, '--pt-ol-tint-1');
    const tm = parseCssPct(b, '--pt-ol-tint-mid');
    const t2 = parseCssPct(b, '--pt-ol-tint-2');
    const bm = parseCssPct(b, '--pt-ol-border-mix');
    assert.ok(t1 > tm && tm > t2, `${darkTraySel} gradient stops must descend`);
    assertRange(t1, 4.5, 7.5, `${darkTraySel} tint-1`);
    assertRange(t2, 4.5, 7.5, `${darkTraySel} tint-2`);
    assertRange(bm, 14, 18, `${darkTraySel} border-mix`);
  }
  for (const lightTraySel of [
    ':root[data-theme="light"] .overview-live-card',
    ':root[data-theme="light"] .overview-live-card[data-overview-status="running"]',
    ':root[data-theme="light"] .overview-live-card[data-overview-status="waiting"]',
    ':root[data-theme="light"] .overview-live-card[data-overview-status="error"]',
    ':root[data-theme="light"] .overview-live-card[data-overview-status="ready"]',
  ]) {
    const b = getExactRuleBody(lightTraySel);
    const t1 = parseCssPct(b, '--pt-ol-tint-1');
    const tm = parseCssPct(b, '--pt-ol-tint-mid');
    const t2 = parseCssPct(b, '--pt-ol-tint-2');
    const bm = parseCssPct(b, '--pt-ol-border-mix');
    assert.ok(t1 > tm && tm > t2, `${lightTraySel} gradient stops must descend`);
    assertRange(t1, 3, 5.5, `${lightTraySel} tint-1`);
    assertRange(t2, 3, 5.5, `${lightTraySel} tint-2`);
    assertRange(bm, 14, 18, `${lightTraySel} border-mix`);
  }

  // Running vs Waiting vs Error vs Ready/Completed vs Active hierarchy on .o2-th, .pt-ctask-card & .qrow
  const checkTriadRanges = (sel, prefix, tintRange, borderRange) => {
    const b = extractCssRuleBlock(cssNoComments, sel);
    const t1 = parseCssPct(b, `${prefix}-tint-1`);
    const tm = parseCssPct(b, `${prefix}-tint-mid`);
    const t2 = parseCssPct(b, `${prefix}-tint-2`);
    const bm = parseCssPct(b, `${prefix}-border-mix`);
    assert.ok(t1 > tm && tm > t2, `${sel} stops must descend (${t1} -> ${tm} -> ${t2})`);
    assertRange(t1, tintRange[0], tintRange[1], `${sel} tint-1`);
    assertRange(t2, tintRange[0], tintRange[1], `${sel} tint-2`);
    assertRange(bm, borderRange[0], borderRange[1], `${sel} border-mix`);
    return { t1, bm };
  };

  const darkThRun = checkTriadRanges('.o2-th.running,\n.o2-th[data-thread-status="running"] {', '--pt-th', [6, 9.5], [20, 26]);
  checkTriadRanges('.o2-th.needs,\n.o2-th.waiting,\n.o2-th[data-thread-status="waiting"] {', '--pt-th', [5.5, 9], [20, 26]);
  checkTriadRanges('.o2-th.has-decision:not([data-thread-status="error"]):not([data-thread-status="archived"]) {', '--pt-th', [5.5, 9], [20, 26]);
  checkTriadRanges('.o2-th.stuck,\n.o2-th.error,\n.o2-th[data-thread-status="error"] {', '--pt-th', [6, 9.5], [22, 28]);
  checkTriadRanges('.o2-th.stalled {', '--pt-th', [6, 9.5], [22, 28]);
  const darkThReady = checkTriadRanges('.o2-th.done,\n.o2-th[data-thread-status="ready"] {', '--pt-th', [3.5, 6], [14, 19]);

  const lightThRun = checkTriadRanges(':root[data-theme="light"] .o2-th.running,\n:root[data-theme="light"] .o2-th[data-thread-status="running"] {', '--pt-th', [4, 7.5], [18, 24]);
  checkTriadRanges(':root[data-theme="light"] .o2-th.needs,\n:root[data-theme="light"] .o2-th.waiting,\n:root[data-theme="light"] .o2-th[data-thread-status="waiting"] {', '--pt-th', [4, 7], [18, 24]);
  checkTriadRanges(':root[data-theme="light"] .o2-th.has-decision:not([data-thread-status="error"]):not([data-thread-status="archived"]) {', '--pt-th', [4, 7], [18, 24]);
  checkTriadRanges(':root[data-theme="light"] .o2-th.stuck,\n:root[data-theme="light"] .o2-th.error,\n:root[data-theme="light"] .o2-th[data-thread-status="error"] {', '--pt-th', [4, 7.5], [20, 26]);
  checkTriadRanges(':root[data-theme="light"] .o2-th.stalled {', '--pt-th', [4, 7.5], [20, 26]);
  const lightThReady = checkTriadRanges(':root[data-theme="light"] .o2-th.done,\n:root[data-theme="light"] .o2-th[data-thread-status="ready"] {', '--pt-th', [2.5, 4.8], [12, 17]);

  const darkTkActive = checkTriadRanges('.pt-ctask-card[data-task-visual-status="active"] {', '--pt-tk', [2, 3.8], [11, 15]);
  const darkTkRun = checkTriadRanges('.pt-ctask-card[data-task-visual-status="running"] {', '--pt-tk', [6, 9.5], [20, 26]);
  checkTriadRanges('.pt-ctask-card.is-blocked,\n.pt-ctask-card[data-task-visual-status="blocked"],\n.pt-ctask-card[data-task-visual-status="waiting"] {', '--pt-tk', [5.5, 9], [20, 26]);
  checkTriadRanges('.pt-ctask-card[data-task-visual-status="error"] {', '--pt-tk', [6, 9.5], [22, 28]);
  const darkTkDone = checkTriadRanges('.pt-ctask-card.is-completed,\n.pt-ctask-card[data-task-visual-status="ready"],\n.pt-ctask-card[data-task-visual-status="completed"] {', '--pt-tk', [3.5, 6], [14, 19]);

  const lightTkActive = checkTriadRanges(':root[data-theme="light"] .pt-ctask-card[data-task-visual-status="active"] {', '--pt-tk', [2, 3.8], [11, 15]);
  const lightTkRun = checkTriadRanges(':root[data-theme="light"] .pt-ctask-card[data-task-visual-status="running"] {', '--pt-tk', [4, 7.5], [18, 24]);
  checkTriadRanges(':root[data-theme="light"] .pt-ctask-card.is-blocked,\n:root[data-theme="light"] .pt-ctask-card[data-task-visual-status="blocked"],\n:root[data-theme="light"] .pt-ctask-card[data-task-visual-status="waiting"] {', '--pt-tk', [4, 7], [18, 24]);
  checkTriadRanges(':root[data-theme="light"] .pt-ctask-card[data-task-visual-status="error"] {', '--pt-tk', [4, 7.5], [20, 26]);
  const lightTkDone = checkTriadRanges(':root[data-theme="light"] .pt-ctask-card.is-completed,\n:root[data-theme="light"] .pt-ctask-card[data-task-visual-status="ready"],\n:root[data-theme="light"] .pt-ctask-card[data-task-visual-status="completed"] {', '--pt-tk', [2.5, 4.8], [12, 17]);

  // Completed/ready must recede cleanly behind running; quiet active recedes behind completed
  assert.ok(darkThReady.t1 < darkThRun.t1 && darkThReady.bm < darkThRun.bm, 'dark ready .o2-th must stay calmer than running');
  assert.ok(lightThReady.t1 < lightThRun.t1 && lightThReady.bm < lightThRun.bm, 'light ready .o2-th must stay calmer than running');
  assert.ok(darkTkActive.t1 < darkTkDone.t1 && darkTkDone.t1 < darkTkRun.t1, 'dark task hierarchy: active < completed < running');
  assert.ok(lightTkActive.t1 < lightTkDone.t1 && lightTkDone.t1 < lightTkRun.t1, 'light task hierarchy: active < completed < running');

  // .qrow dual-stop ranges
  const checkQrowRanges = (sel, tintRange, borderRange) => {
    const b = extractCssRuleBlock(cssNoComments, sel);
    const t1 = parseCssPct(b, '--pt-row-tint');
    const t2 = parseCssPct(b, '--pt-row-tint-2');
    const bm = parseCssPct(b, '--pt-row-border-mix');
    assert.ok(t1 > t2, `${sel} row stops must descend`);
    assertRange(t1, tintRange[0], tintRange[1], `${sel} row-tint`);
    assertRange(t2, tintRange[0], tintRange[1], `${sel} row-tint-2`);
    assertRange(bm, borderRange[0], borderRange[1], `${sel} row-border-mix`);
  };
  checkQrowRanges('.qrow[data-thread-status="running"] {', [6, 9.5], [20, 26]);
  checkQrowRanges('.qrow[data-thread-status="waiting"] {', [5.5, 9], [20, 26]);
  checkQrowRanges('.qrow[data-thread-status="error"],\n.qrow.is-error {', [6, 9.5], [22, 28]);
  checkQrowRanges('.qrow[data-thread-status="ready"] {', [3.5, 6], [14, 19]);
  checkQrowRanges(':root[data-theme="light"] .qrow[data-thread-status="running"] {', [4, 7.5], [18, 24]);
  checkQrowRanges(':root[data-theme="light"] .qrow[data-thread-status="waiting"] {', [4, 7], [18, 24]);
  checkQrowRanges(':root[data-theme="light"] .qrow[data-thread-status="error"],\n:root[data-theme="light"] .qrow.is-error {', [4, 7.5], [20, 26]);
  checkQrowRanges(':root[data-theme="light"] .qrow[data-thread-status="ready"] {', [2.5, 4.8], [12, 17]);

  // 4. .active-main focus elevation via crisp 1px border + soft 2px outer halo + 0 2px 8px shadow (zero left bar)
  for (const [activeSel, accentVar] of [
    ['.o2-th.active-main {', '--pt-th-accent'],
    [':root[data-theme="light"] .o2-th.active-main {', '--pt-th-accent'],
    ['.qrow.active-main {', '--pt-row-accent'],
    [':root[data-theme="light"] .qrow.active-main {', '--pt-row-accent'],
  ]) {
    const activeBlock = extractCssRuleBlock(cssNoComments, activeSel);
    assert.match(activeBlock, /border-color:\s*color-mix\(in srgb,/);
    assert.match(
      activeBlock,
      new RegExp(`0 0 0 2px color-mix\\(in srgb,\\s*var\\(${accentVar}\\)\\s*1[45]%,\\s*transparent\\)`),
      `${activeSel} must render soft 2px outer halo`,
    );
    assert.match(activeBlock, /0 2px 8px color-mix\(/, `${activeSel} must include soft ambient elevation shadow`);
  }

  // 5. Nested .pt-ctask-threads .o2-th anti-muddy layering & subtle hover boost (+2%~3.5% fill, +4%~6% border)
  const darkNested = extractCssRuleBlock(cssNoComments, '.pt-ctask-threads .o2-th {');
  assert.match(darkNested, /--pt-th-surface:\s*color-mix\(in srgb,\s*var\(--pt-bg\)\s+\d+%,\s*var\(--pt-surface-1\)\)/);
  const lightNestedRelief = extractCssRuleBlock(cssNoComments, ':root[data-theme="light"] .pt-ctask-threads .o2-th:not(.active-main) {');
  assert.match(lightNestedRelief, /linear-gradient\(180deg,\s*rgba\(255,\s*255,\s*255,\s*0\.46\)/);

  for (const [hoverSel, boostVar] of [
    ['.o2-th:hover {', '--pt-th-hover-boost'],
    [':root[data-theme="light"] .o2-th:hover {', '--pt-th-hover-boost'],
    ['.pt-ctask-card:hover {', '--pt-tk-hover-boost'],
    [':root[data-theme="light"] .pt-ctask-card:hover {', '--pt-tk-hover-boost'],
  ]) {
    const hb = extractCssRuleBlock(cssNoComments, hoverSel);
    const boost = parseCssPct(hb, boostVar);
    assertRange(boost, 2, 3.5, `${hoverSel} ${boostVar}`);
    const borderDelta = /calc\([^+]*\+\s*([0-9.]+)%\)/.exec(hb);
    assert.ok(borderDelta, `Expected calc(... + X%) border lift in ${hoverSel}`);
    assertRange(Number(borderDelta[1]), 4, 6, `${hoverSel} border hover lift`);
  }
  for (const [qHoverBoostSel, qHoverBorderSel] of [
    ['.qrow:hover,\n.qrow:focus-within', '.qrow:hover'],
    [':root[data-theme="light"] .qrow:hover,\n:root[data-theme="light"] .qrow:focus-within', ':root[data-theme="light"] .qrow:hover'],
  ]) {
    const boostBody = getExactRuleBody(qHoverBoostSel);
    assertRange(parseCssPct(boostBody, '--pt-row-hover-boost'), 2, 3.5, `${qHoverBoostSel} --pt-row-hover-boost`);
    const borderBody = getExactRuleBody(qHoverBorderSel);
    const qBorderDelta = /calc\([^+]*\+\s*([0-9.]+)%\)/.exec(borderBody);
    assert.ok(qBorderDelta, `Expected calc(... + X%) border lift in ${qHoverBorderSel}`);
    assertRange(Number(qBorderDelta[1]), 4, 6, `${qHoverBorderSel} border hover lift`);
  }
});
