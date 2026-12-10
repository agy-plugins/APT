import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const APP_JS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const THEME_CSS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const SELF_PATH = fileURLToPath(import.meta.url);

function readLf(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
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

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function parseSelectorPart(part) {
  let rem = part.trim();
  const res = { tag: '', id: '', classes: [], attrs: [] };
  const tagMatch = rem.match(/^([a-zA-Z][a-zA-Z0-9_-]*|\*)/);
  if (tagMatch) {
    res.tag = tagMatch[1] === '*' ? '' : tagMatch[1].toLowerCase();
    rem = rem.slice(tagMatch[0].length);
  }
  while (rem.length > 0) {
    if (rem[0] === '#') {
      const m = rem.match(/^#([A-Za-z0-9_-]+)/);
      assert.ok(m, `Unsupported selector id: ${part}`);
      res.id = m[1];
      rem = rem.slice(m[0].length);
    } else if (rem[0] === '.') {
      const m = rem.match(/^\.([A-Za-z0-9_-]+)/);
      assert.ok(m, `Unsupported selector class: ${part}`);
      res.classes.push(m[1]);
      rem = rem.slice(m[0].length);
    } else if (rem[0] === '[') {
      const m = rem.match(/^\[([A-Za-z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      assert.ok(m, `Unsupported selector attr: ${part}`);
      const attrName = m[1].toLowerCase();
      const hasVal = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
      const attrVal = m[2] ?? m[3] ?? m[4] ?? '';
      res.attrs.push({ name: attrName, hasVal, val: attrVal });
      rem = rem.slice(m[0].length);
    } else {
      throw new Error(`Unsupported selector in MiniDom: "${part}"`);
    }
  }
  return res;
}

function tokenizeComplexSelector(sel) {
  const clean = String(sel || '')
    .trim()
    .replace(/\s*>\s*/g, ' > ');
  const rawTokens = clean.split(/\s+/).filter(Boolean);
  const steps = [];
  let combinator = 'desc';
  for (const tok of rawTokens) {
    if (tok === '>') {
      combinator = 'child';
      continue;
    }
    steps.push({ combinator, part: parseSelectorPart(tok) });
    combinator = 'desc';
  }
  return steps;
}

function createMiniDom(htmlSource) {
  const elementsById = new Map();
  let activeElement = null;

  class MiniElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this._attrs = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this._text = '';
      this._value = undefined;
      this._innerHTMLWrites = 0;
      this.scrollTop = 0;
      this.scrollHeight = 1200;
      this.clientHeight = 600;
      this.style = {
        _props: new Map(),
        setProperty: (k, v) => {
          this.style._props.set(String(k), String(v ?? ''));
          this.style[k] = String(v ?? '');
        },
        getPropertyValue: (k) => this.style._props.get(String(k)) || '',
      };
      const self = this;
      this.attributes = {
        *[Symbol.iterator]() {
          for (const [name, value] of self._attrs.entries()) {
            yield { name, value };
          }
        },
      };
      this.dataset = new Proxy(
        {},
        {
          get: (_, prop) => {
            const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            return self._attrs.has(attr) ? self._attrs.get(attr) : undefined;
          },
          set: (_, prop, value) => {
            const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            self.setAttribute(attr, String(value ?? ''));
            return true;
          },
        },
      );
      this.classList = {
        add: (...names) => {
          const cur = new Set(String(self.className || '').split(/\s+/).filter(Boolean));
          for (const n of names) if (n) cur.add(String(n));
          self.className = [...cur].join(' ');
        },
        remove: (...names) => {
          const drop = new Set(names.map(String));
          const cur = String(self.className || '')
            .split(/\s+/)
            .filter((x) => x && !drop.has(x));
          self.className = cur.join(' ');
        },
        toggle: (name, force) => {
          const cur = new Set(String(self.className || '').split(/\s+/).filter(Boolean));
          const has = cur.has(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) cur.add(name);
          else cur.delete(name);
          self.className = [...cur].join(' ');
          return next;
        },
        contains: (name) =>
          String(self.className || '')
            .split(/\s+/)
            .filter(Boolean)
            .includes(name),
      };
    }

    get childNodes() {
      return this.children;
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.children.length
        ? this.parentNode.children[idx + 1]
        : null;
    }
    get parentElement() {
      return this.parentNode;
    }
    get options() {
      return this.querySelectorAll('option');
    }
    get id() {
      return this._attrs.get('id') || '';
    }
    set id(v) {
      this.setAttribute('id', v);
    }
    get className() {
      return this._attrs.get('class') || '';
    }
    set className(v) {
      const s = String(v ?? '');
      if (s) this._attrs.set('class', s);
      else this._attrs.delete('class');
    }
    get hidden() {
      return this._attrs.has('hidden');
    }
    set hidden(v) {
      if (v) this._attrs.set('hidden', '');
      else this._attrs.delete('hidden');
    }
    get disabled() {
      return this._attrs.has('disabled');
    }
    set disabled(v) {
      if (v) this._attrs.set('disabled', '');
      else this._attrs.delete('disabled');
    }
    get value() {
      if (this._value !== undefined) return this._value;
      if (this.tagName === 'SELECT') {
        const opts = this.querySelectorAll('option');
        const sel = opts.find((o) => o.hasAttribute('selected')) || opts[0];
        return sel ? sel.value : '';
      }
      return this._attrs.get('value') || '';
    }
    set value(v) {
      this._value = String(v ?? '');
      if (this.tagName === 'SELECT') {
        for (const o of this.querySelectorAll('option')) {
          if (o.value === this._value) o.setAttribute('selected', '');
          else o.removeAttribute('selected');
        }
      } else {
        this._attrs.set('value', this._value);
      }
    }
    get title() {
      return this._attrs.get('title') || '';
    }
    set title(v) {
      this.setAttribute('title', String(v ?? ''));
    }
    get placeholder() {
      return this._attrs.get('placeholder') || '';
    }
    set placeholder(v) {
      this.setAttribute('placeholder', String(v ?? ''));
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._text = String(v ?? '');
    }
    get innerHTML() {
      if (this.children.length === 0) return escapeText(this._text);
      return this.children.map((c) => c.outerHTML).join('');
    }
    set innerHTML(html) {
      this._innerHTMLWrites += 1;
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._text = '';
      parseFragmentInto(String(html ?? ''), this);
      indexSubtree(this);
    }
    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrs = [];
      for (const [k, v] of this._attrs.entries()) {
        if (v === '') attrs.push(k);
        else attrs.push(`${k}="${escapeAttr(v)}"`);
      }
      const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';
      if (VOID_TAGS.has(tag)) return `<${tag}${attrStr}>`;
      return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
    }

    setAttribute(name, value) {
      const k = String(name).toLowerCase();
      const prevId = this._attrs.get('id');
      this._attrs.set(k, String(value ?? ''));
      if (k === 'id') {
        if (prevId && elementsById.get(prevId) === this) elementsById.delete(prevId);
        if (value) elementsById.set(String(value), this);
      }
      if (k === 'value') this._value = String(value ?? '');
    }
    getAttribute(name) {
      const k = String(name).toLowerCase();
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(name) {
      return this._attrs.has(String(name).toLowerCase());
    }
    removeAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === 'id') {
        const prevId = this._attrs.get('id');
        if (prevId && elementsById.get(prevId) === this) elementsById.delete(prevId);
      }
      this._attrs.delete(k);
    }
    appendChild(child) {
      if (!child) return child;
      if (child.isFragment) {
        for (const item of [...child.children]) this.appendChild(item);
        return child;
      }
      if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.push(child);
      indexSubtree(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    replaceChild(nextChild, oldChild) {
      const idx = this.children.indexOf(oldChild);
      if (idx < 0) return oldChild;
      if (nextChild.parentNode && typeof nextChild.parentNode.removeChild === 'function') {
        nextChild.parentNode.removeChild(nextChild);
      }
      oldChild.parentNode = null;
      nextChild.parentNode = this;
      this.children[idx] = nextChild;
      indexSubtree(nextChild);
      return oldChild;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode && newNode.isFragment) {
        let offset = 0;
        for (const item of [...newNode.children]) {
          if (item.parentNode && typeof item.parentNode.removeChild === 'function') {
            item.parentNode.removeChild(item);
          }
          item.parentNode = this;
          this.children.splice(idx + offset, 0, item);
          indexSubtree(item);
          offset += 1;
        }
        return newNode;
      }
      if (newNode.parentNode && typeof newNode.parentNode.removeChild === 'function') {
        newNode.parentNode.removeChild(newNode);
      }
      newNode.parentNode = this;
      this.children.splice(idx, 0, newNode);
      indexSubtree(newNode);
      return newNode;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) {
        if (typeof n === 'string') this._text += n;
        else if (n) this.appendChild(n);
      }
      indexSubtree(this);
    }
    insertAdjacentHTML(position, html) {
      if (String(position || '').toLowerCase() !== 'beforeend') {
        throw new Error(`Unsupported insertAdjacentHTML position: ${position}`);
      }
      const tmp = new MiniElement('div');
      parseFragmentInto(String(html ?? ''), tmp);
      for (const ch of [...tmp.children]) this.appendChild(ch);
      indexSubtree(this);
    }
    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
        this.parentNode.removeChild(this);
      }
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    focus() {
      activeElement = this;
      const list = this.listeners.get('focus') || [];
      for (const fn of list) {
        fn.call(this, { type: 'focus', target: this, currentTarget: this });
      }
    }
    blur() {
      if (activeElement === this) activeElement = null;
    }
    scrollIntoView() {}
    addEventListener(type, fn) {
      const k = String(type);
      if (!this.listeners.has(k)) this.listeners.set(k, []);
      this.listeners.get(k).push(fn);
    }
    removeEventListener(type, fn) {
      const k = String(type);
      if (!this.listeners.has(k)) return;
      this.listeners.set(k, this.listeners.get(k).filter((f) => f !== fn));
    }
    async dispatchEvent(evt) {
      const e = evt && typeof evt === 'object' ? evt : { type: String(evt || 'click') };
      if (!e.target) e.target = this;
      if (!e.preventDefault) {
        e.defaultPrevented = false;
        e.preventDefault = () => {
          e.defaultPrevented = true;
        };
      }
      if (!e.stopPropagation) {
        e._stopped = false;
        e.stopPropagation = () => {
          e._stopped = true;
        };
      }
      let cur = this;
      while (cur) {
        e.currentTarget = cur;
        const handlers = [...(cur.listeners.get(e.type) || [])];
        for (const fn of handlers) {
          await fn.call(cur, e);
        }
        if (e._stopped || e.bubbles === false) break;
        cur = cur.parentNode;
      }
      return !e.defaultPrevented;
    }
    async click() {
      if (this.disabled) return;
      await this.dispatchEvent({ type: 'click', bubbles: true });
    }
    matches(selector) {
      return String(selector || '')
        .split(',')
        .some((s) => matchesComplex(this, tokenizeComplexSelector(s)));
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.tagName !== '#ROOT') {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const selectors = String(selector || '')
        .split(',')
        .map((s) => tokenizeComplexSelector(s));
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (selectors.some((steps) => matchesComplex(ch, steps))) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function escapeText(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escapeAttr(s) {
    return escapeText(s).replace(/"/g, '&quot;');
  }

  function matchesPart(el, part) {
    if (!el || el.tagName === '#ROOT') return false;
    if (part.tag && el.tagName.toLowerCase() !== part.tag) return false;
    if (part.id && el.id !== part.id) return false;
    for (const cls of part.classes) {
      if (!el.classList.contains(cls)) return false;
    }
    for (const a of part.attrs) {
      if (!el.hasAttribute(a.name)) return false;
      if (a.hasVal && el.getAttribute(a.name) !== a.val) return false;
    }
    return true;
  }

  function matchesComplex(el, steps) {
    if (!steps.length || !matchesPart(el, steps[steps.length - 1].part)) return false;
    let cur = el;
    for (let i = steps.length - 2; i >= 0; i -= 1) {
      const comb = steps[i + 1].combinator;
      const part = steps[i].part;
      if (comb === 'child') {
        cur = cur.parentNode;
        if (!matchesPart(cur, part)) return false;
      } else {
        let p = cur.parentNode;
        while (p && !matchesPart(p, part)) p = p.parentNode;
        if (!p) return false;
        cur = p;
      }
    }
    return true;
  }

  function parseAttrs(raw) {
    const out = [];
    const re = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = re.exec(raw))) {
      const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
      out.push([m[1].toLowerCase(), decodeHtmlEntities(val)]);
    }
    return out;
  }

  function parseFragmentInto(html, rootEl) {
    const cleaned = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
    const tokenRe = /<(\/?)([A-Za-z][A-Za-z0-9-]*)([^>]*?)(\/?)>|([^<]+)/g;
    const stack = [rootEl];
    let m;
    while ((m = tokenRe.exec(cleaned))) {
      if (m[5] !== undefined) {
        const text = decodeHtmlEntities(m[5]);
        if (text && stack[stack.length - 1]) {
          const cur = stack[stack.length - 1];
          if (cur.children.length === 0) cur._text += text;
        }
        continue;
      }
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const attrRaw = m[3] || '';
      const selfClose = m[4] === '/' || VOID_TAGS.has(tag);
      if (isClose) {
        for (let i = stack.length - 1; i > 0; i -= 1) {
          if (stack[i].tagName.toLowerCase() === tag) {
            stack.length = i;
            break;
          }
        }
      } else {
        const el = new MiniElement(tag);
        for (const [k, v] of parseAttrs(attrRaw)) {
          el.setAttribute(k, v);
        }
        stack[stack.length - 1].appendChild(el);
        if (!selfClose) stack.push(el);
      }
    }
  }

  function indexSubtree(node) {
    if (node.id) elementsById.set(node.id, node);
    for (const ch of node.children) indexSubtree(ch);
  }

  const root = new MiniElement('#ROOT');
  const docEl = new MiniElement('html');
  root.appendChild(docEl);
  parseFragmentInto(htmlSource, docEl);
  indexSubtree(docEl);

  const listeners = new Map();
  const doc = {
    documentElement: docEl,
    visibilityState: 'visible',
    get activeElement() {
      return activeElement;
    },
    getElementById: (id) => elementsById.get(String(id)) || null,
    querySelectorAll: (sel) => docEl.querySelectorAll(sel),
    querySelector: (sel) => docEl.querySelector(sel),
    createElement: (tag) => new MiniElement(tag),
    createDocumentFragment: () => {
      const frag = new MiniElement('#fragment');
      frag.isFragment = true;
      return frag;
    },
    addEventListener: (type, fn) => {
      const k = String(type);
      if (!listeners.has(k)) listeners.set(k, []);
      listeners.get(k).push(fn);
    },
    dispatchEvent: async (evt) => {
      const e = evt && typeof evt === 'object' ? evt : { type: String(evt || '') };
      for (const fn of listeners.get(e.type) || []) await fn.call(doc, e);
    },
  };
  return { doc, root, docEl };
}

function bootGitHubSearchSandbox({
  initialLocale = 'en',
  initialApiRevision = 38,
  initialCapabilities = [
    'compact_state_payload',
    'coordinator_tasks',
    'coordinator_task_labels',
    'coordinator_task_archive_threads',
    'coordinator_task_dossier',
    'batch_archive_worktrees',
  ],
  onFetch = null,
} = {}) {
  const html = readLf(INDEX_HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc } = createMiniDom(html);

  const memStore = new Map();
  const fetchCalls = [];
  const fetchImpl = async (url, init = {}) => {
    const urlStr = String(url || '');
    const method = String(init?.method || 'GET').toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
    fetchCalls.push({ url: urlStr, method, body: parsedBody });
    if (typeof onFetch === 'function') {
      const resPayload = await onFetch({ url: urlStr, method, body: parsedBody, fetchCalls });
      const rawJson = resPayload?.json ?? resPayload ?? {};
      const finalJson =
        rawJson && typeof rawJson === 'object' && !('serverInfo' in rawJson)
          ? {
              ...rawJson,
              serverInfo: {
                apiRevision: initialApiRevision,
                capabilities: initialCapabilities,
                version: '2.8.0-rc.3',
              },
            }
          : rawJson;
      return {
        ok: resPayload?.status ? resPayload.status < 400 : true,
        status: resPayload?.status || 200,
        async text() {
          return JSON.stringify(finalJson);
        },
        async json() {
          return finalJson;
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          ok: true,
          scopeKey: 'ws:/repo',
          projectId: 'proj-test',
          hasGitRepo: true,
          coordinator: { conversationId: 'conv-coord-1' },
          threads: [],
          tasks: [],
          decisions: [],
          settings: { coordinator: {}, workers: {} },
          models: [],
          serverInfo: { apiRevision: initialApiRevision, capabilities: initialCapabilities },
        });
      },
    };
  };

  class MockIntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  let curWs = '/repo';
  const sandbox = {
    document: doc,
    window: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    CSS: { escape: (s) => String(s) },
    location: { search: '' },
    navigator: { language: initialLocale },
    localStorage: {
      getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
      setItem: (k, v) => memStore.set(k, String(v)),
    },
    fetch: fetchImpl,
    URL,
    URLSearchParams,
    IntersectionObserver: MockIntersectionObserver,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    getComputedStyle: () => ({ color: 'rgb(20, 20, 20)' }),
    AbortController: class {
      constructor() {
        this.signal = {};
      }
      abort() {}
    },
    Event: class {
      constructor(type, opts = {}) {
        this.type = type;
        this.bubbles = Boolean(opts.bubbles);
      }
    },
    CustomEvent: class {
      constructor(type, opts = {}) {
        this.type = type;
        this.detail = opts.detail;
      }
    },
    agySidecar: {
      getWorkspaceUris: async () => [`file://${curWs}`],
      getHostConversationId: async () => 'conv-coord-1',
      openExternal: () => true,
      onWorkspaceChange: () => {},
      onConversationChange: () => {},
    },
    setImmediate,
    clearImmediate,
    Date,
    Math,
    JSON,
    RegExp,
    Error,
    Promise,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakSet,
    console: { log() {}, warn() {}, error() {}, debug() {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  const injected = appSrc.replace(
    /\n\s*start\(\);\s*\n\}\)\(\);\s*$/,
    `
  globalThis.__PT_TEST__ = {
    I18N,
    applyLocale,
    renderBoard,
    refreshBoard,
    switchBoardTab,
    setArchivedSubtab,
    resetScopeOnWorkspaceChange,
    parseArchivedSearchQuery,
    collectArchivedFilterLabelPool,
    buildArchivedTaskLookupMaps,
    filterArchivedTasks,
    filterArchivedThreads,
    filterArchivedItems,
    renderTaskLabelsHtml,
    renderCoordTaskCardHtml,
    openArchivedLabelPopover,
    closeArchivedLabelPopover,
    clearArchivedLabelFilters,
    setArchivedSearchQuery,
    setArchivedFilterMode,
    setArchivedTaskFilter,
    toggleArchivedLabelFilter,
    resetArchivedSearchAndLabels,
    loadAllTasksForArchivedScope,
    getState: () => ({
      curLocale,
      currentTab,
      archivedSubtab,
      archivedFilterMode,
      archivedTaskFilter,
      archivedSearchQuery,
      archivedSelectedLabels: [...archivedSelectedLabels],
      archivedTasksSectionExpanded,
      archivedTasksListLoaded,
      archivedTasksListScopeKey,
      archivedLabelPopoverOpen,
      archivedLabelMenuFilterQuery,
      archivedLabelMenuActiveIdx,
      archivedLabelMenuActiveLower,
      archivedLabelMenuFrozenOrder: [...archivedLabelMenuFrozenOrder],
      expandedTaskLabelKeys: [...expandedTaskLabelKeys],
      collapsedTaskIds: [...collapsedTaskIds],
    }),
    setWorkspace: (nextWs) => { curWs = nextWs; },
  };
  if (typeof bindArchivedFilterEvents === 'function') bindArchivedFilterEvents(document);
  if (typeof bindCoordinatorTasksEvents === 'function') bindCoordinatorTasksEvents(document);
  if (typeof bindArchivedSubtabsEvents === 'function') bindArchivedSubtabsEvents(document);
  if (typeof applyLocale === 'function') applyLocale('${initialLocale}');
})();
`,
  );
  assert.notEqual(injected, appSrc, 'Expected start() footer replacement');
  vm.runInContext(injected, sandbox);
  const api = sandbox.__PT_TEST__;
  assert.ok(api, '__PT_TEST__ must initialize');
  return { api, doc, fetchCalls };
}

test('Static CSS specificity, 4-theme parity, 19 infinite, 0 transition:all, 3-locale I18N & dual coord-task-toggle exclusion', () => {
  const html = readLf(INDEX_HTML_PATH);
  const css = readLf(THEME_CSS_PATH);
  const app = readLf(APP_JS_PATH);
  const selfRaw = fs.readFileSync(SELF_PATH, 'utf8');

  assert.equal(selfRaw.includes('\r'), false, 'Test file must use strict LF');
  assert.equal(html.includes('\u00b7'), false);
  assert.equal(css.includes('\u00b7'), false);
  assert.equal(app.includes('\u00b7'), false);
  assert.equal(selfRaw.includes('\u00b7'), false);
  assert.doesNotThrow(() => new vm.Script(app, { filename: 'app.js' }));

  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19, 'CSS must keep exact 19 infinite rules');
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false, 'Zero transition: all');
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false, 'Zero bare --pt-surface');

  const rules = parseCssRules(cssNoComments);
  const expanded = rules.flatMap((r) =>
    r.selector
      .split(',')
      .map((s) => ({ selector: s.trim(), body: r.body, spec: calcSelectorSpecificity(s.trim()) })),
  );
  const findRule = (sel) => {
    const r = expanded.find((x) => x.selector === sel);
    assert.ok(r, `Missing CSS rule for ${sel}`);
    return r;
  };

  // Specificity: input[type="text"].pt-arch-search-input > input[type="text"] and padding >= 28px
  const genericInput = findRule('input[type="text"]');
  const genericFocus = findRule('input[type="text"]:focus');
  const archInput = findRule('input[type="text"].pt-arch-search-input');
  const archFocus = findRule('input[type="text"].pt-arch-search-input:focus');
  const archLight = findRule(':root[data-theme="light"] input[type="text"].pt-arch-search-input');
  assert.ok(cmpSpecificity(archInput.spec, genericInput.spec) > 0);
  assert.ok(cmpSpecificity(archFocus.spec, genericFocus.spec) > 0);
  assert.ok(cmpSpecificity(archLight.spec, archInput.spec) > 0);
  assert.match(archInput.body, /padding-left:\s*30px/);
  assert.match(archInput.body, /padding-right:\s*30px/);
  assert.match(archInput.body, /height:\s*30px/);
  assert.match(archInput.body, /line-height:\s*28px/);
  assert.match(archInput.body, /font-size:\s*12px/);

  // Icon centering & pointer-events guard
  const archIcon = findRule('.pt-arch-search-icon');
  assert.match(archIcon.body, /left:\s*10px/);
  assert.match(archIcon.body, /pointer-events:\s*none/);
  assert.match(archIcon.body, /z-index:\s*1/);

  // Modal chip label input & label menu search input specificity guards
  const modalLblInput = findRule('input[type="text"].pt-ctask-labels-input');
  const modalLblFocus = findRule('input[type="text"].pt-ctask-labels-input:focus');
  const menuInput = findRule('input[type="text"].pt-arch-label-menu-input');
  const menuFocus = findRule('input[type="text"].pt-arch-label-menu-input:focus');
  assert.ok(cmpSpecificity(modalLblInput.spec, genericInput.spec) > 0);
  assert.ok(cmpSpecificity(modalLblFocus.spec, genericFocus.spec) > 0);
  assert.ok(cmpSpecificity(menuInput.spec, genericInput.spec) > 0);
  assert.ok(cmpSpecificity(menuFocus.spec, genericFocus.spec) > 0);

  // 4-theme parity for new classes
  for (const sel of [
    '#btn-archived-label-menu',
    '#archived-label-popover',
    '#archived-label-menu-input',
    '#archived-label-menu-list',
    '#btn-archived-label-pop-clear',
    '#btn-archived-label-pop-close',
  ]) {
    assert.ok(html.includes(`id="${sel.slice(1)}"`), `index.html missing ${sel}`);
  }
  for (const sel of [
    '.pt-arch-label-popover',
    ':root[data-theme="light"] .pt-arch-label-popover',
    '.pt-arch-label-pop-item.is-selected.is-focused',
    ':root[data-theme="light"] .pt-arch-label-pop-item.is-selected.is-focused',
    '.pt-ctask-label-pill',
    '.pt-ctask-label-pill.is-more',
    '.pt-ctask-label-pill.is-less',
    ':root[data-theme="light"] .pt-ctask-label-pill',
    ':root[data-theme="light"] .pt-ctask-label-pill.is-more',
    ':root[data-theme="light"] .pt-ctask-label-pill.is-less',
    ':root[data-status-tint="off"] .pt-ctask-label-pill',
    ':root[data-status-tint="off"] .pt-ctask-label-pill.is-more',
    ':root[data-status-tint="off"] .pt-ctask-label-pill.is-less',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-label-pill',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-label-pill.is-more',
    ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-label-pill.is-less',
  ]) {
    assert.ok(cssNoComments.includes(sel), `theme.css missing ${sel}`);
  }
  assert.ok(html.includes('id="archived-label-menu-input"') && html.includes('aria-controls="archived-label-menu-list"'));
  const archPopRule = findRule('.pt-arch-label-popover');
  assert.match(archPopRule.body, /right:\s*0/);
  assert.match(archPopRule.body, /left:\s*auto/);
  assert.match(archPopRule.body, /max-width:\s*100%/);
  assert.match(archPopRule.body, /box-sizing:\s*border-box/);
  assert.equal(/100vw/i.test(archPopRule.body), false, 'Popover width must use 100% of search row instead of 100vw');
  const resetBtnRule = findRule('.pt-arch-filter-reset');
  assert.match(resetBtnRule.body, /height:\s*30px/);

  // 3-locale I18N parity
  const i18nSlice = sliceBetween(app, '  const I18N = {', '\n  let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-TW']).sort(), enKeys);
  for (const k of [
    'archivedLabelMenuBtn',
    'archivedLabelMenuTip',
    'archivedLabelPopTitle',
    'archivedLabelPopClearBtn',
    'archivedLabelMenuSearchPh',
    'archivedLabelMoreBtn',
    'coordTaskLabelsExpandTip',
    'coordTaskLabelsCollapseBtn',
  ]) {
    assert.ok(enKeys.includes(k), `Missing I18N key ${k}`);
  }

  // Two coord-task-toggle exclusion selectors stay identical and include [data-action="coord-task-labels-toggle"]
  const overviewSrc = extractBalancedFn(app, 'bindOverviewEvents');
  const coordSrc = extractBalancedFn(app, 'bindCoordinatorTasksEvents');
  const clickMatch = overviewSrc.match(
    /if\s*\(\s*action\s*===\s*['"]coord-task-toggle['"]\s*\)\s*\{[\s\S]*?e\.target\?\.closest\?\.\(\s*(['"`])([\s\S]*?)\1/,
  );
  const keyMatch = coordSrc.match(
    /\.pt-ctask-hdr\[data-action="coord-task-toggle"\][\s\S]*?e\.target\?\.closest\?\.\(\s*(['"`])([\s\S]*?)\1/,
  );
  assert.ok(clickMatch && keyMatch);
  assert.equal(clickMatch[2].trim(), keyMatch[2].trim());
  assert.ok(clickMatch[2].includes('[data-action="coord-task-labels-toggle"]'));
});

test('Auto-preload on Archived tab, cross-state label pool (completed/active tasks with archived threads) & count parity', async () => {
  let apiTasksListCalls = 0;
  const completedTask57 = {
    taskKey: 'pt-proj-tsk-057',
    localId: 'tsk-057',
    title: 'Compact 2-Row Header',
    status: 'completed',
    issueRef: '#57',
    labels: ['#57', 'v2.8.0-rc.2', 'sidecar-ui', 'release'],
    counts: { active: 0, archived: 2, total: 2 },
  };
  const activeTask58 = {
    taskKey: 'pt-proj-tsk-058',
    localId: 'tsk-058',
    title: 'Claude Code Mirror Write',
    status: 'active',
    issueRef: '#82',
    labels: ['#82', 'v2.8.0-rc.2', 'claude-code'],
    counts: { active: 1, archived: 1, total: 2 },
  };
  const activeNoArchived = {
    taskKey: 'pt-proj-tsk-059',
    localId: 'tsk-059',
    title: 'Active Only Task',
    status: 'active',
    issueRef: '#99',
    labels: ['never-in-archived-pool'],
    counts: { active: 1, archived: 0, total: 1 },
  };
  const archivedTask10 = {
    taskKey: 'pt-proj-tsk-010',
    localId: 'tsk-010',
    title: 'Legacy Archived Task',
    status: 'archived',
    issueRef: '#10',
    labels: ['sidecar-ui', 'legacy-tag'],
    archivedAt: '2026-11-20T00:00:00Z',
    counts: { active: 0, archived: 1, total: 1 },
  };
  const archivedThreads = [
    { threadId: 'th-57-1', localId: 'thr-571', title: 'Header Impl', archived: true, bucket: 'archived', taskId: 'pt-proj-tsk-057' },
    { threadId: 'th-57-2', localId: 'thr-572', title: 'Header Tests', archived: true, bucket: 'archived', taskId: 'tsk-057' },
    { threadId: 'th-82-1', localId: 'thr-581', title: 'Claude Diff', archived: true, bucket: 'archived', taskId: 'pt-proj-tsk-058' },
    { threadId: 'th-10-1', localId: 'thr-101', title: 'Legacy Worker', archived: true, bucket: 'archived', taskId: 'pt-proj-tsk-010' },
  ];

  const { api, doc } = bootGitHubSearchSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo',
            archivedThreads,
            archivedCount: archivedThreads.length,
            archivedDigest: 'arch-dig-cross-1',
          },
        };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo',
            projectId: 'proj-1',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [],
            tasks: [completedTask57, activeTask58, activeNoArchived],
            tasksDigest: 'dig-cross-1',
            archivedTasksCount: 1,
            archivedTasksDigest: 'arch-t-dig-1',
            archivedCount: archivedThreads.length,
            archivedDigest: 'arch-dig-cross-1',
            decisions: [],
          },
        };
      }
      if (url.startsWith('/api/tasks') && url.includes('includeArchived=1')) {
        apiTasksListCalls += 1;
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo',
            tasksDigest: 'dig-cross-1',
            tasks: [completedTask57, activeTask58, activeNoArchived, archivedTask10],
          },
        };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await api.refreshBoard(true);
  assert.equal(apiTasksListCalls, 0);

  // Switch to Archived tab while #archived-tasks-section stays collapsed -> auto-preloads in background
  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(apiTasksListCalls, 1, 'Entering Archived tab must preload /api/tasks even when section collapsed');
  assert.equal(api.getState().archivedTasksSectionExpanded, false, 'Archived tasks section stays visually collapsed');
  assert.equal(doc.getElementById('coord-tasks-arch-sec-body').hidden, true);
  assert.equal(api.getState().archivedTasksListLoaded, true);

  const labelBar = doc.getElementById('archived-label-filter-bar');
  const barText = labelBar.textContent;
  assert.ok(barText.includes('v2.8.0-rc.2'));
  assert.ok(barText.includes('sidecar-ui'));
  assert.ok(barText.includes('claude-code'));
  assert.ok(barText.includes('release'));
  assert.ok(barText.includes('legacy-tag'));
  assert.equal(barText.includes('never-in-archived-pool'), false, 'Active task with 0 archived threads must not enter Archived pool');

  // Verify count parity: sidecar-ui -> 1 archived task + 3 archived threads = 4; v2.8.0-rc.2 -> 0 archived tasks + 3 archived threads = 3; #82 -> 0 + 1 = 1
  const maps = api.buildArchivedTaskLookupMaps();
  const fullPool = api.collectArchivedFilterLabelPool([...maps.taskByKey.values()], [], {
    threadsByTaskKey: maps.threadsByTaskKey,
    archivedThreadsReady: maps.archivedThreadsReady,
  });
  const byLower = new Map(fullPool.map((x) => [x.lower, x]));
  assert.equal(byLower.get('sidecar-ui').count, 4);
  assert.equal(byLower.get('v2.8.0-rc.2').count, 3);
  assert.equal(byLower.get('claude-code').count, 1);
  assert.equal(byLower.get('#82').count, 1);

  // Custom/semver labels sort above single-task #NN issue refs
  const sidecarIdx = fullPool.findIndex((x) => x.lower === 'sidecar-ui');
  const releaseIdx = fullPool.findIndex((x) => x.lower === 'release');
  const issue82Idx = fullPool.findIndex((x) => x.lower === '#82');
  assert.ok(sidecarIdx < issue82Idx && releaseIdx < issue82Idx, 'Custom labels must rank above single-task #NN issue refs');

  // Selecting v2.8.0-rc.2 hits archived threads from completed tsk-057 (both taskKey and localId links) AND active tsk-058
  await api.toggleArchivedLabelFilter('v2.8.0-rc.2');
  const archList = doc.getElementById('archived-list');
  assert.equal(archList.querySelectorAll('.qrow').length, 3);
  assert.ok(archList.innerHTML.includes('thr-571'));
  assert.ok(archList.innerHTML.includes('thr-572'));
  assert.ok(archList.innerHTML.includes('thr-581'));
  assert.equal(doc.getElementById('archived-search-stats').textContent, api.I18N.en.archivedSearchStatsText(0, 3));

  // Filtering #82 hits thr-581
  api.clearArchivedLabelFilters();
  await api.toggleArchivedLabelFilter('#82');
  assert.equal(archList.querySelectorAll('.qrow').length, 1);
  assert.ok(archList.innerHTML.includes('thr-581'));
  assert.equal(doc.getElementById('archived-search-stats').textContent, api.I18N.en.archivedSearchStatsText(0, 1));
});

test('GitHub Issue searchable Labels popover (>30 labels zero-truncation, keyboard nav, multi-select, Escape, outside click) & inline +N bar', async () => {
  // 30 distinct labels on archived/completed tasks -> full pool preserves all 30+, inline bar caps unselected at 6 + "+N"
  const customLabels = Array.from({ length: 28 }, (_, i) => `mod-${String(i + 1).padStart(2, '0')}`);
  const tasks = [
    {
      taskKey: 'tsk-a',
      localId: 'tsk-a',
      title: 'Many Labels A',
      status: 'completed',
      issueRef: '#83',
      labels: ['v2.8.0-rc.3', ...customLabels.slice(0, 11)],
      counts: { active: 0, archived: 2, total: 2 },
    },
    {
      taskKey: 'tsk-b',
      localId: 'tsk-b',
      title: 'Many Labels B',
      status: 'archived',
      issueRef: '#84',
      labels: ['v2.8.0-rc.3', ...customLabels.slice(11, 22)],
      archivedAt: '2026-12-01T00:00:00Z',
      counts: { active: 0, archived: 1, total: 1 },
    },
    {
      taskKey: 'tsk-c',
      localId: 'tsk-c',
      title: 'Tail Labels C',
      status: 'archived',
      issueRef: '#85',
      labels: ['tail-needle-label', ...customLabels.slice(22)],
      archivedAt: '2026-12-02T00:00:00Z',
      counts: { active: 0, archived: 1, total: 1 },
    },
  ];
  const archivedThreads = [
    { threadId: 'th-a1', localId: 'thr-101', title: 'Worker A1', archived: true, bucket: 'archived', taskId: 'tsk-a' },
    { threadId: 'th-a2', localId: 'thr-102', title: 'Worker A2', archived: true, bucket: 'archived', taskId: 'tsk-a' },
    { threadId: 'th-b1', localId: 'thr-103', title: 'Worker B1', archived: true, bucket: 'archived', taskId: 'tsk-b' },
    { threadId: 'th-c1', localId: 'thr-104', title: 'Worker C1', archived: true, bucket: 'archived', taskId: 'tsk-c' },
  ];

  const { api, doc } = bootGitHubSearchSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return {
          json: { ok: true, scopeKey: 'ws:/repo', archivedThreads, archivedCount: archivedThreads.length, archivedDigest: 'ad-30' },
        };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo',
            projectId: 'proj-1',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [],
            tasks: [tasks[0]],
            tasksDigest: 'td-30',
            archivedTasksCount: 2,
            archivedTasksDigest: 'atd-30',
            archivedCount: archivedThreads.length,
            archivedDigest: 'ad-30',
            decisions: [],
          },
        };
      }
      if (url.startsWith('/api/tasks') && url.includes('includeArchived=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo', tasksDigest: 'td-30', tasks } };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await api.refreshBoard(true);
  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 30));

  // Verify full pool >= 30 labels without 24-cap truncation, and explicit maxPills compat
  const maps = api.buildArchivedTaskLookupMaps();
  const fullPool = api.collectArchivedFilterLabelPool([...maps.taskByKey.values()], [], {
    threadsByTaskKey: maps.threadsByTaskKey,
    archivedThreadsReady: maps.archivedThreadsReady,
  });
  assert.ok(fullPool.length >= 33, `Expected >= 33 labels in pool without 24-cap truncation, got ${fullPool.length}`);
  assert.equal(api.collectArchivedFilterLabelPool([...maps.taskByKey.values()], [], 10).length, 10);

  // Scenario A: inline #archived-label-filter-bar shows 6 unselected pills + "+N" button
  const labelBar = doc.getElementById('archived-label-filter-bar');
  const inlinePills = labelBar.querySelectorAll('button[data-action="arch-label-pill-toggle"]');
  const moreBtn = labelBar.querySelector('.pt-arch-label-more-btn');
  assert.equal(inlinePills.length, 6, 'Quick label bar must cap unselected pills at 6');
  assert.ok(moreBtn, 'Expected +N overflow button when labels exceed 6');
  assert.equal(moreBtn.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(moreBtn.getAttribute('aria-controls'), 'archived-label-popover');
  assert.ok(moreBtn.textContent.includes(`+${fullPool.length - 6}`));
  assert.ok(moreBtn.title.length > 0);

  // Clicking "+N" opens popover and focuses #archived-label-menu-input
  const popover = doc.getElementById('archived-label-popover');
  const menuInput = doc.getElementById('archived-label-menu-input');
  const menuList = doc.getElementById('archived-label-menu-list');
  const menuBtn = doc.getElementById('btn-archived-label-menu');
  assert.equal(popover.hidden, true);
  await moreBtn.click();
  assert.equal(popover.hidden, false);
  assert.equal(api.getState().archivedLabelPopoverOpen, true);
  assert.equal(doc.activeElement, menuInput);
  assert.equal(menuBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(menuList.querySelectorAll('.pt-arch-label-pop-item').length, fullPool.length);

  // Real-time search filters tail label beyond index 24 and keyboard ArrowDown/Enter selects it (keeps popover open!)
  menuInput.value = 'tail-needle';
  await menuInput.dispatchEvent({ type: 'input' });
  assert.equal(menuList.querySelectorAll('.pt-arch-label-pop-item').length, 1);
  assert.ok(menuList.textContent.includes('tail-needle-label'));

  await menuInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.deepEqual([...api.getState().archivedSelectedLabels], ['tail-needle-label']);
  assert.equal(popover.hidden, false, 'Selecting label inside popover keeps menu open for multi-select');
  assert.equal(doc.getElementById('cnt-archived-label-menu').textContent, '1');
  assert.equal(doc.getElementById('btn-archived-label-pop-clear').hidden, false);

  // Selected tail label ALWAYS renders inline in #archived-label-filter-bar alongside the 6 unselected pills!
  const inlineAfterSel = labelBar.querySelectorAll('button[data-action="arch-label-pill-toggle"]');
  assert.equal(inlineAfterSel.length, 7, 'All selected labels + 6 unselected pills must render inline');
  assert.equal(inlineAfterSel[0].classList.contains('active'), true);
  assert.ok(inlineAfterSel[0].textContent.includes('tail-needle-label'));

  // Search empty state
  menuInput.value = 'no-such-label-xyz';
  await menuInput.dispatchEvent({ type: 'input' });
  assert.equal(menuList.querySelectorAll('.pt-arch-label-pop-item').length, 0);
  assert.ok(menuList.querySelector('.pt-arch-label-pop-empty'));

  // Reset filter inside menu -> frozen order + P1-1 keyboard multi-select lock on same label!
  menuInput.value = 'mod-0';
  await menuInput.dispatchEvent({ type: 'input' });
  const modItemsBefore = menuList.querySelectorAll('.pt-arch-label-pop-item');
  assert.ok(modItemsBefore.length >= 9);
  const thirdLabel = modItemsBefore[2].dataset.archLabel;
  await menuInput.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  await menuInput.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  assert.equal(api.getState().archivedLabelMenuActiveIdx, 2);
  assert.equal(api.getState().archivedLabelMenuActiveLower, thirdLabel.toLowerCase());

  // First Enter selects 3rd item without reordering list while open -> second Enter toggles SAME label off!
  await menuInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.ok(api.getState().archivedSelectedLabels.includes(thirdLabel));
  const itemsAfterFirstEnter = menuList.querySelectorAll('.pt-arch-label-pop-item');
  assert.equal(itemsAfterFirstEnter[2].dataset.archLabel, thirdLabel, 'P1-1: Order must stay frozen while popover open');
  assert.equal(itemsAfterFirstEnter[2].classList.contains('is-selected'), true);
  assert.equal(itemsAfterFirstEnter[2].classList.contains('is-focused'), true);
  assert.equal(api.getState().archivedLabelMenuActiveIdx, 2);
  await menuInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(api.getState().archivedSelectedLabels.includes(thirdLabel), false, 'P1-1: Second Enter must untoggle the exact same label');

  // Re-select thirdLabel, trigger background refreshBoard(false) while open -> preserves open state, input filter & focused label
  await menuInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.ok(api.getState().archivedSelectedLabels.includes(thirdLabel));
  await api.refreshBoard(false);
  assert.equal(popover.hidden, false);
  assert.equal(menuInput.value, 'mod-0');
  assert.equal(api.getState().archivedLabelMenuFilterQuery, 'mod-0');
  assert.equal(api.getState().archivedLabelMenuActiveLower, thirdLabel.toLowerCase());
  const itemsAfterPoll = menuList.querySelectorAll('.pt-arch-label-pop-item');
  assert.equal(itemsAfterPoll[2].dataset.archLabel, thirdLabel);
  assert.equal(itemsAfterPoll[2].classList.contains('is-focused'), true);

  // Filter changes to something excluding thirdLabel -> gracefully resets active highlight to row 0
  menuInput.value = 'mod-05';
  await menuInput.dispatchEvent({ type: 'input' });
  assert.equal(api.getState().archivedLabelMenuActiveIdx, 0);
  assert.equal(api.getState().archivedLabelMenuActiveLower, 'mod-05');

  // Clear filter & mouse click item -> toggles selection and returns focus to #archived-label-menu-input (P3-9)
  menuInput.value = '';
  await menuInput.dispatchEvent({ type: 'input' });
  const clickTarget = menuList.querySelector('.pt-arch-label-pop-item[data-arch-label="mod-02"]');
  assert.ok(clickTarget);
  await clickTarget.click();
  assert.ok(api.getState().archivedSelectedLabels.includes('mod-02'));
  assert.equal(doc.activeElement, menuInput, 'P3-9: Mouse toggle must return focus to search input');

  // Close & reopen -> selected labels re-sort to top on fresh open
  await menuInput.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(popover.hidden, true);
  await menuBtn.click();
  assert.equal(popover.hidden, false);
  const itemsReopened = menuList.querySelectorAll('.pt-arch-label-pop-item');
  assert.equal(itemsReopened[0].classList.contains('is-selected'), true);
  assert.equal(itemsReopened[1].classList.contains('is-selected'), true);

  // Clear button inside popover clears labels while keeping popover open
  await doc.getElementById('btn-archived-label-pop-clear').click();
  assert.deepEqual([...api.getState().archivedSelectedLabels], []);
  assert.equal(popover.hidden, false);

  // Escape closes popover and restores focus to menu button
  await menuInput.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(popover.hidden, true);
  assert.equal(doc.activeElement, menuBtn);

  // Reopen & click outside closes popover
  await menuBtn.click();
  assert.equal(popover.hidden, false);
  await doc.getElementById('archived-list').click();
  assert.equal(popover.hidden, true);

  // Reopen & switch subtab/tab closes popover
  await menuBtn.click();
  assert.equal(popover.hidden, false);
  api.switchBoardTab('threads');
  assert.equal(popover.hidden, true);

  // Reopen on Archived, filter, then workspace switch resets popover & filters cleanly
  api.switchBoardTab('archived');
  await menuBtn.click();
  menuInput.value = 'mod-';
  await menuInput.dispatchEvent({ type: 'input' });
  await doc.getElementById('archived-label-menu-list').querySelector('.pt-arch-label-pop-item').click();
  assert.equal(popover.hidden, false);
  api.resetScopeOnWorkspaceChange('/other-workspace');
  assert.equal(popover.hidden, true);
  assert.equal(api.getState().archivedLabelMenuFilterQuery, '');
  assert.equal(api.getState().archivedLabelMenuActiveLower, '');
  assert.deepEqual([...api.getState().archivedSelectedLabels], []);
});

test('GitHub Issue search syntax: label:, label:"...", -label:, -is:, -task:, is:archived/unknown, unclosed quotes & real DOM pipeline', async () => {
  const tasks = [
    {
      taskKey: 'pt-1-tsk-052',
      localId: 'tsk-052',
      title: 'Auth Sync',
      status: 'archived',
      labels: ['sidecar-ui', 'auth'],
      summary: 'diff engine',
      archivedAt: '2026-12-01T00:00:00Z',
      counts: { active: 0, archived: 1, total: 1 },
    },
    {
      taskKey: 'pt-1-tsk-053',
      localId: 'tsk-053',
      title: 'Release UI',
      status: 'archived',
      labels: ['sidecar-ui', 'v2.8.0-rc.2'],
      summary: 'diff preview',
      archivedAt: '2026-12-02T00:00:00Z',
      counts: { active: 0, archived: 1, total: 1 },
    },
    {
      taskKey: 'pt-1-tsk-057',
      localId: 'tsk-057',
      title: 'Completed UI',
      status: 'completed',
      labels: ['sidecar-ui'],
      counts: { active: 0, archived: 1, total: 1 },
    },
  ];
  const threads = [
    { threadId: 'th-1', localId: 'thr-1', title: 'Auth diff fix', archived: true, bucket: 'archived', taskId: 'pt-1-tsk-052', worktreePath: '/wt/1', git: { exists: true } },
    { threadId: 'th-2', localId: 'thr-2', title: 'Release diff', archived: true, bucket: 'archived', taskId: 'pt-1-tsk-053', worktreePath: '', git: { exists: false } },
    { threadId: 'th-3', localId: 'thr-3', title: 'Completed thread', archived: true, bucket: 'archived', taskId: 'tsk-057', worktreePath: '/wt/3', git: { exists: true } },
    { threadId: 'th-4', localId: 'thr-4', title: 'Ungrouped wt', archived: true, bucket: 'archived', worktreePath: '/wt/4', git: { exists: true } },
  ];

  const { api, doc } = bootGitHubSearchSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo', archivedThreads: threads, archivedCount: threads.length, archivedDigest: 'ad-syn' } };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo',
            projectId: 'proj-syn',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [],
            tasks: [tasks[2]],
            tasksDigest: 'td-syn',
            archivedTasksCount: 2,
            archivedTasksDigest: 'atd-syn',
            archivedCount: threads.length,
            archivedDigest: 'ad-syn',
            decisions: [],
          },
        };
      }
      if (url.startsWith('/api/tasks') && url.includes('includeArchived=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo', tasksDigest: 'td-syn', tasks } };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  // Unit parser verification (incl. P2-2 -is:/-task:/is:archived/is:unknown and P3-1 unclosed quote)
  const parsed = api.parseArchivedSearchQuery('label:sidecar-ui -label:"v2.8.0-rc.2" tag:Auth is:thread -task:tsk-053 diff fix');
  assert.deepEqual([...parsed.includeLabels], ['sidecar-ui', 'Auth']);
  assert.deepEqual([...parsed.excludeLabels], ['v2.8.0-rc.2']);
  assert.equal(parsed.onlyThreads, true);
  assert.equal(parsed.onlyTasks, false);
  assert.deepEqual([...parsed.excludeTaskFilters], ['tsk-053']);
  assert.deepEqual([...parsed.textTokens], ['diff', 'fix']);

  const parsedUnclosed = api.parseArchivedSearchQuery('label:"v2.8.0-rc.2 diff');
  assert.deepEqual([...parsedUnclosed.includeLabels], ['v2.8.0-rc.2']);
  assert.deepEqual([...parsedUnclosed.textTokens], ['diff'], 'P3-1: Unclosed quote stops at whitespace');

  // Real DOM integration flow
  await api.refreshBoard(true);
  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 30));
  await doc.getElementById('coord-tasks-arch-sec-toggle').click();
  await new Promise((r) => setTimeout(r, 20));

  const searchInput = doc.getElementById('archived-search-input');
  const secBody = doc.getElementById('coord-tasks-arch-sec-body');
  const archList = doc.getElementById('archived-list');
  const statsEl = doc.getElementById('archived-search-stats');

  const runSearchInput = async (qStr) => {
    searchInput.value = qStr;
    api.setArchivedSearchQuery(qStr, { immediate: true });
    await new Promise((r) => setTimeout(r, 15));
    return {
      taskIds: secBody.querySelectorAll('.pt-ctask-arch-task-item').map((el) => el.getAttribute('data-task-key')),
      threadRows: archList.querySelectorAll('.qrow').map((el) => el.getAttribute('data-tid')),
      statsText: statsEl.textContent,
    };
  };

  // label:sidecar-ui -label:"v2.8.0-rc.2"
  const rExcl = await runSearchInput('label:sidecar-ui -label:"v2.8.0-rc.2"');
  assert.deepEqual(rExcl.taskIds, ['pt-1-tsk-052']);
  assert.deepEqual(rExcl.threadRows, ['th-1', 'th-3']);
  assert.equal(rExcl.statsText, api.I18N.en.archivedSearchStatsText(1, 2));

  // is:task / type:task -> tasks only
  const rIsTask = await runSearchInput('is:task sidecar-ui');
  assert.deepEqual(rIsTask.taskIds, ['pt-1-tsk-052', 'pt-1-tsk-053']);
  assert.deepEqual(rIsTask.threadRows, []);
  assert.equal(rIsTask.statsText, api.I18N.en.archivedSearchStatsText(2, 0));

  // -is:thread -> tasks only
  const rNotThread = await runSearchInput('-is:thread sidecar-ui');
  assert.deepEqual(rNotThread.taskIds, ['pt-1-tsk-052', 'pt-1-tsk-053']);
  assert.deepEqual(rNotThread.threadRows, []);

  // -is:task -> threads only (keeps ungrouped thr-4 too)
  const rNotTask = await runSearchInput('-is:task');
  assert.deepEqual(rNotTask.taskIds, []);
  assert.equal(rNotTask.threadRows.length, 4);

  // -is:worktree -> excludes pending worktree threads th-1, th-3, th-4; keeps tsk-052, tsk-053 + th-2
  const rNotWt = await runSearchInput('-is:worktree');
  assert.deepEqual(rNotWt.taskIds, ['pt-1-tsk-052', 'pt-1-tsk-053']);
  assert.deepEqual(rNotWt.threadRows, ['th-2']);

  // -task:tsk-052 -> excludes task & its thread thr-1
  const rNotTaskId = await runSearchInput('-task:tsk-052');
  assert.deepEqual(rNotTaskId.taskIds, ['pt-1-tsk-053']);
  assert.deepEqual(rNotTaskId.threadRows, ['th-2', 'th-3', 'th-4']);

  // GitHub habitual qualifiers (is:archived / is:closed) + unknown is:foo / -is:bar -> naturally preserved
  const rHabit = await runSearchInput('is:archived is:closed is:unknown -is:open sidecar-ui');
  assert.deepEqual(rHabit.taskIds, ['pt-1-tsk-052', 'pt-1-tsk-053']);
  assert.deepEqual(rHabit.threadRows, ['th-1', 'th-2', 'th-3']);

  // Real input event debounce check on plain multi-word AND keywords
  searchInput.value = 'auth diff';
  await searchInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(secBody.querySelectorAll('.pt-ctask-arch-task-item').map((el) => el.getAttribute('data-task-key')), ['pt-1-tsk-052']);
  assert.deepEqual(archList.querySelectorAll('.qrow').map((el) => el.getAttribute('data-tid')), ['th-1']);
});

test('Scenario B: Task card labels (>4 incl. issueRef) truncate to +N, expand/collapse in-place in View A & Archived Tasks without toggling card collapse', async () => {
  const taskFourTotal = {
    taskKey: 'tsk-4',
    localId: 'tsk-004',
    title: 'Four Total Tags',
    status: 'active',
    issueRef: '#40',
    labels: ['v2.8.0', 'ui', 'perf'],
    counts: { active: 1, archived: 0, total: 1 },
  };
  const taskManyActive = {
    taskKey: 'tsk-6',
    localId: 'tsk-006',
    title: 'Six Total Tags',
    status: 'active',
    issueRef: '#60',
    labels: ['#60', 'v2.8.0-rc.3', 'sidecar-ui', 'claude-code', 'release', 'p1'],
    counts: { active: 1, archived: 0, total: 1 },
  };
  const taskManyArchived = {
    taskKey: 'tsk-arch-6',
    localId: 'tsk-007',
    title: 'Archived Six Tags',
    status: 'archived',
    labels: ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'],
    archivedAt: '2026-12-01T00:00:00Z',
    counts: { active: 0, archived: 0, total: 0 },
  };

  const { api, doc } = bootGitHubSearchSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo', archivedThreads: [], archivedCount: 0, archivedDigest: 'ad-0' } };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo',
            projectId: 'proj-1',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [
              { threadId: 'th-4', localId: 'thr-4', title: 'W4', bucket: 'working', taskId: 'tsk-4' },
              { threadId: 'th-6', localId: 'thr-6', title: 'W6', bucket: 'working', taskId: 'tsk-6' },
            ],
            tasks: [taskFourTotal, taskManyActive],
            tasksDigest: 'td-b1',
            archivedTasksCount: 1,
            archivedTasksDigest: 'atd-b1',
            archivedCount: 0,
            archivedDigest: 'ad-0',
            decisions: [],
          },
        };
      }
      if (url.startsWith('/api/tasks') && url.includes('includeArchived=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo', tasksDigest: 'td-b1', tasks: [taskFourTotal, taskManyActive, taskManyArchived] } };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await api.refreshBoard(true);
  const cardsEl = doc.getElementById('threads-cards');

  // Task with exact 4 total (#40 + 3 labels) does NOT show +N button
  const card4 = cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-4"]');
  assert.equal(card4.querySelectorAll('.pt-ctask-label').length, 3);
  assert.equal(card4.querySelector('.pt-ctask-label-pill.is-more'), null);

  // Task with 6 total (#60 + 5 deduped labels) shows #60 + 3 labels + "+2" pill (4 visible tag capsules + "+2")
  const card6 = cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-6"]');
  assert.ok(card6.querySelector('.pt-ctask-issue'));
  assert.equal(card6.querySelectorAll('.pt-ctask-label').length, 3);
  const moreBtn6 = card6.querySelector('.pt-ctask-label-pill.is-more[data-action="coord-task-labels-toggle"]');
  assert.ok(moreBtn6);
  assert.equal(moreBtn6.textContent, '+2');
  assert.ok(moreBtn6.title.includes('release') && moreBtn6.title.includes('p1'));

  // Click "+2" -> expands all 5 labels in-place on SAME .pt-ctask-card node, does NOT collapse card!
  await moreBtn6.click();
  assert.equal(cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-6"]'), card6, 'Expanding labels must preserve .pt-ctask-card DOM node');
  assert.equal(card6.classList.contains('collapsed'), false, 'Clicking +N must NOT toggle task card collapse');
  assert.equal(card6.querySelectorAll('.pt-ctask-label').length, 5);
  const lessBtn6 = card6.querySelector('.pt-ctask-label-pill.is-less[data-action="coord-task-labels-toggle"]');
  assert.ok(lessBtn6);
  assert.equal(lessBtn6.textContent, api.I18N.en.coordTaskLabelsCollapseBtn);

  // Click Collapse -> folds back to 3 labels + "+2"
  await lessBtn6.click();
  assert.equal(card6.classList.contains('collapsed'), false);
  assert.equal(card6.querySelectorAll('.pt-ctask-label').length, 3);
  assert.equal(card6.querySelector('.pt-ctask-label-pill.is-more').textContent, '+2');

  // Figure 2 Archived Tasks: expand section -> 6 labels without issueRef shows 4 + "+2", clicks expand/collapse cleanly
  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 30));
  await doc.getElementById('coord-tasks-arch-sec-toggle').click();
  await new Promise((r) => setTimeout(r, 20));
  const secBody = doc.getElementById('coord-tasks-arch-sec-body');
  const archCard = secBody.querySelector('.pt-ctask-arch-task-item[data-task-key="tsk-arch-6"]');
  assert.ok(archCard);
  assert.equal(archCard.querySelectorAll('.pt-ctask-label').length, 4);
  const archMoreBtn = archCard.querySelector('.pt-ctask-label-pill.is-more[data-action="coord-task-labels-toggle"]');
  assert.ok(archMoreBtn);
  assert.equal(archMoreBtn.textContent, '+2');
  await archMoreBtn.click();
  const archCardAfter = secBody.querySelector('.pt-ctask-arch-task-item[data-task-key="tsk-arch-6"]');
  assert.equal(archCardAfter.querySelectorAll('.pt-ctask-label').length, 6);
  const archLessBtn = archCardAfter.querySelector('.pt-ctask-label-pill.is-less');
  assert.ok(archLessBtn);
  await archLessBtn.click();
  assert.equal(secBody.querySelector('.pt-ctask-arch-task-item[data-task-key="tsk-arch-6"]').querySelectorAll('.pt-ctask-label').length, 4);

  // Standalone VM slice guard check without expandedTaskLabelKeys + P3-12 production esc()
  const app = readLf(APP_JS_PATH);
  const i18nSlice = sliceBetween(app, '  const I18N = {', '\n  let curLocale =');
  const escSlice = sliceBetween(app, '  const esc = (s) =>', '\n\n  const lowerFirst =');
  const renderLabelsSlice = extractBalancedFn(app, 'renderTaskLabelsHtml');
  const normalizeSlice = extractBalancedFn(app, 'normalizeClientTaskLabels');
  const classifySlice = extractBalancedFn(app, 'classifyTaskLabelClass');
  const dedupeSlice = extractBalancedFn(app, 'getTaskIssueDedupeLowerKeys');
  const validateSlice = sliceBetween(app, '  function validateClientTaskIssueRefInput(', '\n  function formatIssueRefDisplayText(');
  const formatSlice = extractBalancedFn(app, 'formatIssueRefDisplayText');
  const sliceCtx = { String, Number, Boolean, Math, Set, Map, Array, URL };
  vm.runInNewContext(
    `
    ${i18nSlice}
    const L = () => I18N.en;
    const TASK_LABELS_MAX_COUNT = 12;
    const TASK_LABEL_MAX_LEN = 32;
    ${escSlice}
    ${validateSlice}
    ${formatSlice}
    ${normalizeSlice}
    ${classifySlice}
    ${dedupeSlice}
    ${renderLabelsSlice}
    this.html = renderTaskLabelsHtml({ taskKey: 't1', labels: ["a'b", 'b', 'c', 'd', 'e'] });
    `,
    sliceCtx,
  );
  assert.ok(sliceCtx.html.includes('pt-ctask-label-pill is-more'));
  assert.ok(sliceCtx.html.includes('+1'));
  assert.ok(sliceCtx.html.includes('a&#39;b'), 'P3-12: Single quote must escape via production esc()');
});

test('P2-1 & P3-10: pending_worktree & archivedTaskFilter keep label pool counts self-consistent with rendered matches, and canonical scopeKey prevents redundant reloads', async () => {
  let tasksFetchCalls = 0;
  const tasks = [
    {
      taskKey: 'pt-p21-t1',
      localId: 'tsk-01',
      title: 'Pending Worktree Task',
      status: 'completed',
      labels: ['wt-shared', 'only-wt'],
      counts: { active: 0, archived: 2, total: 2 },
    },
    {
      taskKey: 'pt-p21-t2',
      localId: 'tsk-02',
      title: 'Clean Completed Task',
      status: 'completed',
      labels: ['wt-shared', 'no-wt-only'],
      counts: { active: 0, archived: 1, total: 1 },
    },
    {
      taskKey: 'pt-p21-t3',
      localId: 'tsk-03',
      title: 'Archived Task Keep',
      status: 'archived',
      labels: ['arch-task-only'],
      archivedAt: '2026-12-01T00:00:00Z',
      counts: { active: 0, archived: 1, total: 1 },
    },
  ];
  const archivedThreads = [
    { threadId: 'th-1', localId: 'thr-1', title: 'Wt 1', archived: true, bucket: 'archived', taskId: 'pt-p21-t1', worktreePath: '/wt/1', git: { exists: true } },
    { threadId: 'th-2', localId: 'thr-2', title: 'Clean 1', archived: true, bucket: 'archived', taskId: 'pt-p21-t1', worktreePath: '', git: { exists: false } },
    { threadId: 'th-3', localId: 'thr-3', title: 'Clean 2', archived: true, bucket: 'archived', taskId: 'pt-p21-t2', worktreePath: '', git: { exists: false } },
    { threadId: 'th-4', localId: 'thr-4', title: 'Clean 3', archived: true, bucket: 'archived', taskId: 'pt-p21-t3', worktreePath: '', git: { exists: false } },
  ];

  const { api, doc } = bootGitHubSearchSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo', archivedThreads, archivedCount: archivedThreads.length, archivedDigest: 'ad-p21' } };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo',
            projectId: 'proj-p21',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [],
            tasks: [tasks[0], tasks[1]],
            tasksDigest: 'td-p21',
            archivedTasksCount: 1,
            archivedTasksDigest: 'atd-p21',
            archivedCount: archivedThreads.length,
            archivedDigest: 'ad-p21',
            decisions: [],
          },
        };
      }
      if (url.startsWith('/api/tasks') && url.includes('includeArchived=1')) {
        tasksFetchCalls += 1;
        return { json: { ok: true, scopeKey: 'proj-p21-formatted', tasksDigest: 'td-p21', tasks } };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await api.refreshBoard(true);
  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(tasksFetchCalls, 1);
  // P3-10: archivedTasksListScopeKey records canonical curScope ('ws:/repo'), so subsequent poll does not re-fetch
  assert.equal(api.getState().archivedTasksListScopeKey, 'ws:/repo');
  await api.refreshBoard(false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tasksFetchCalls, 1, 'P3-10: ScopeKey format difference from /api/tasks must not cause reload loop');

  const labelBar = doc.getElementById('archived-label-filter-bar');
  const getBarCount = (lbl) => {
    const btn = labelBar.querySelectorAll('button[data-action="arch-label-pill-toggle"]').find((b) => b.dataset.archLabel === lbl);
    if (!btn) return null;
    const cnt = btn.querySelector('.pt-arch-label-pill-cnt');
    return cnt ? Number(cnt.textContent) : 0;
  };
  assert.equal(getBarCount('wt-shared'), 3);

  // Switch to pending_worktree -> wt-shared count drops from 3 to 1, no-wt-only excluded from pool
  api.setArchivedFilterMode('pending_worktree');
  assert.equal(getBarCount('wt-shared'), 1);
  assert.equal(getBarCount('no-wt-only'), null);
  await api.toggleArchivedLabelFilter('wt-shared');
  assert.equal(doc.getElementById('archived-search-stats').textContent, api.I18N.en.archivedSearchStatsText(0, 1));
  api.clearArchivedLabelFilters();

  // Switch back to all + filter by task pt-p21-t2 -> only-wt drops from 2 to 0, wt-shared drops to 1
  api.setArchivedFilterMode('all');
  api.setArchivedTaskFilter('pt-p21-t2');
  assert.equal(getBarCount('wt-shared'), 1);
  assert.equal(getBarCount('no-wt-only'), 1);
  await api.toggleArchivedLabelFilter('wt-shared');
  assert.equal(doc.getElementById('archived-search-stats').textContent, api.I18N.en.archivedSearchStatsText(0, 1));
});

test('XSS safety & P3-11 VM slice guards: malicious labels escape safely and click restores exact label; popover helpers tolerate missing globals', async () => {
  const malicious1 = '<img src=x onerror=alert(1)>';
  const malicious2 = `tag-"quoted" 'single' end`;
  const tasks = [
    {
      taskKey: 'pt-xss-1',
      localId: 'tsk-90',
      title: 'XSS Label Task',
      status: 'archived',
      labels: [malicious1, malicious2, 'safe-a', 'safe-b', 'safe-c', 'safe-d', 'safe-e'],
      archivedAt: '2026-12-01T00:00:00Z',
      counts: { active: 0, archived: 1, total: 1 },
    },
  ];
  const archivedThreads = [
    { threadId: 'th-xss-1', localId: 'thr-901', title: 'XSS Worker', archived: true, bucket: 'archived', taskId: 'pt-xss-1' },
  ];

  const { api, doc } = bootGitHubSearchSandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo', archivedThreads, archivedCount: 1, archivedDigest: 'ad-xss' } };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo',
            projectId: 'proj-xss',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [],
            tasks: [],
            tasksDigest: 'td-xss',
            archivedTasksCount: 1,
            archivedTasksDigest: 'atd-xss',
            archivedCount: 1,
            archivedDigest: 'ad-xss',
            decisions: [],
          },
        };
      }
      if (url.startsWith('/api/tasks') && url.includes('includeArchived=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo', tasksDigest: 'td-xss', tasks } };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await api.refreshBoard(true);
  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 30));
  await doc.getElementById('coord-tasks-arch-sec-toggle').click();
  await new Promise((r) => setTimeout(r, 20));
  await doc.getElementById('btn-archived-label-menu').click();

  const labelBar = doc.getElementById('archived-label-filter-bar');
  const popList = doc.getElementById('archived-label-menu-list');
  const archSec = doc.getElementById('coord-tasks-arch-sec-body');
  assert.equal(doc.querySelectorAll('img').length, 0, 'Zero unescaped <img> nodes anywhere in DOM');
  assert.ok(labelBar.innerHTML.includes('&lt;img') || popList.innerHTML.includes('&lt;img'));
  assert.ok(archSec.innerHTML.includes('&lt;img'));

  // Clicking malicious pill in popover still toggles exact original unescaped label
  const malPopBtn = popList.querySelectorAll('.pt-arch-label-pop-item').find((b) => b.dataset.archLabel === malicious1);
  assert.ok(malPopBtn);
  await malPopBtn.click();
  assert.deepEqual([...api.getState().archivedSelectedLabels], [malicious1]);
  assert.equal(doc.getElementById('archived-list').querySelectorAll('.qrow').length, 1);

  const mal2PopBtn = popList.querySelectorAll('.pt-arch-label-pop-item').find((b) => b.dataset.archLabel === malicious2);
  assert.ok(mal2PopBtn);
  await mal2PopBtn.click();
  assert.deepEqual([...api.getState().archivedSelectedLabels], [malicious1, malicious2]);

  // P3-11: Minimal VM slice guard check for popover & toolbar helpers without optional globals
  const app = readLf(APP_JS_PATH);
  const escSlice = sliceBetween(app, '  const esc = (s) =>', '\n\n  const lowerFirst =');
  const getElSlice = extractBalancedFn(app, 'getArchivedLabelPopoverElements');
  const syncAriaSlice = extractBalancedFn(app, 'syncArchivedLabelPopoverTriggerAria');
  const displayPoolSlice = extractBalancedFn(app, 'getArchivedLabelMenuDisplayPool');
  const filteredSlice = extractBalancedFn(app, 'getFilteredArchivedLabelMenuItems');
  const renderPopSlice = extractBalancedFn(app, 'renderArchivedLabelPopover');
  const openPopSlice = extractBalancedFn(app, 'openArchivedLabelPopover');
  const closePopSlice = extractBalancedFn(app, 'closeArchivedLabelPopover');
  const setFilterSlice = extractBalancedFn(app, 'setArchivedLabelMenuFilter');
  const moveFocusSlice = extractBalancedFn(app, 'moveArchivedLabelMenuFocus');
  const syncToolbarSlice = extractBalancedFn(app, 'syncArchivedSearchToolbar');
  const sliceCtx = { String, Number, Boolean, Math, Set, Map, Array, JSON, document: undefined };
  vm.runInNewContext(
    `
    ${escSlice}
    const supportsCoordinatorTasks = () => true;
    const supportsCoordinatorTaskLabels = () => true;
    const normalizeArchivedSelectedLabels = (a) => Array.isArray(a) ? a : [];
    const buildArchivedTaskLookupMaps = () => ({ taskByKey: new Map(), taskByAnyId: new Map(), archivedTasks: [], threadsByTaskKey: new Map(), archivedThreads: [], archivedThreadsReady: true });
    const collectArchivedFilterLabelPool = () => [];
    const classifyTaskLabelClass = () => '';
    const L = () => ({});
    ${getElSlice}
    ${syncAriaSlice}
    ${displayPoolSlice}
    ${filteredSlice}
    ${renderPopSlice}
    ${openPopSlice}
    ${closePopSlice}
    ${setFilterSlice}
    ${moveFocusSlice}
    ${syncToolbarSlice}
    openArchivedLabelPopover({ focusInput: false });
    setArchivedLabelMenuFilter('x');
    moveArchivedLabelMenuFocus(1);
    syncArchivedSearchToolbar({});
    closeArchivedLabelPopover({ restoreFocus: false });
    `,
    sliceCtx,
  );
  // Also verify syncArchivedSearchToolbar with a real mock DOM toolbar element & undefined optional globals
  const mockToolbar = doc.createElement('div');
  const sliceDomCtx = {
    String,
    Number,
    Boolean,
    Math,
    Set,
    Map,
    Array,
    JSON,
    document: { getElementById: (id) => (id === 'archived-search-toolbar' ? mockToolbar : null) },
  };
  vm.runInNewContext(
    `
    ${escSlice}
    const supportsCoordinatorTasks = () => true;
    const supportsCoordinatorTaskLabels = () => true;
    const normalizeArchivedSelectedLabels = (a) => Array.isArray(a) ? a : [];
    const buildArchivedTaskLookupMaps = () => ({ taskByKey: new Map(), taskByAnyId: new Map(), archivedTasks: [], threadsByTaskKey: new Map(), archivedThreads: [{ threadId: 't1', archived: true }], archivedThreadsReady: true });
    const collectArchivedFilterLabelPool = () => [{ label: 'alpha', lower: 'alpha', count: 1 }];
    const classifyTaskLabelClass = () => '';
    const L = () => ({});
    ${getElSlice}
    ${syncAriaSlice}
    ${displayPoolSlice}
    ${filteredSlice}
    ${renderPopSlice}
    ${closePopSlice}
    ${syncToolbarSlice}
    syncArchivedSearchToolbar({ archivedCount: 1 });
    `,
    sliceDomCtx,
  );
  assert.equal(mockToolbar.hidden, false);
});
