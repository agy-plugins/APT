import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const SELF_PATH = fileURLToPath(import.meta.url);

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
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

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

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

function createReconcilableMiniDom({ initialHtml = '<div id="threads-cards"></div>' } = {}) {
  const elementsById = new Map();

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this._attrs = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this._text = '';
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this.style = {};
      const self = this;
      this.attributes = {
        *[Symbol.iterator]() {
          for (const [name, value] of self._attrs.entries()) {
            yield { name, value };
          }
        },
      };
      this.classList = {
        contains: (cls) => self._getClasses().includes(cls),
        add: (...clsList) => {
          const cur = new Set(self._getClasses());
          for (const c of clsList) if (c) cur.add(c);
          self.className = [...cur].join(' ');
        },
        remove: (...clsList) => {
          const cur = new Set(self._getClasses());
          for (const c of clsList) cur.delete(c);
          self.className = [...cur].join(' ');
        },
        toggle: (c, force) => {
          const cur = new Set(self._getClasses());
          const next = force === undefined ? !cur.has(c) : Boolean(force);
          if (next) cur.add(c);
          else cur.delete(c);
          self.className = [...cur].join(' ');
          return next;
        },
      };
      this.dataset = new Proxy(
        {},
        {
          get: (_, prop) => {
            const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            return self._attrs.get(attr);
          },
          set: (_, prop, val) => {
            const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            self.setAttribute(attr, String(val));
            return true;
          },
        },
      );
    }
    _getClasses() {
      return String(this._attrs.get('class') || '')
        .split(/\s+/)
        .filter(Boolean);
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
    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
        this.parentNode.removeChild(this);
      }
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
      const s = String(v || '').trim();
      if (s) this._attrs.set('class', s);
      else this._attrs.delete('class');
    }
    get title() {
      return this._attrs.get('title') || '';
    }
    set title(v) {
      if (v) this._attrs.set('title', String(v));
      else this._attrs.delete('title');
    }
    get href() {
      return this._attrs.get('href') || '';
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
    getAttribute(name) {
      const k = String(name).toLowerCase();
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(name) {
      return this._attrs.has(String(name).toLowerCase());
    }
    setAttribute(name, val) {
      const k = String(name).toLowerCase();
      const s = String(val ?? '');
      if (k === 'id') {
        const old = this._attrs.get('id');
        if (old && elementsById.get(old) === this) elementsById.delete(old);
        if (s) elementsById.set(s, this);
      }
      this._attrs.set(k, s);
      if (k === 'style') {
        const nextStyle = {};
        for (const decl of s.split(';')) {
          const idx = decl.indexOf(':');
          if (idx > 0) {
            const prop = decl.slice(0, idx).trim().toLowerCase();
            const v = decl.slice(idx + 1).trim();
            if (prop) nextStyle[prop] = v;
          }
        }
        this.style = nextStyle;
      }
    }
    removeAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === 'id') {
        const old = this._attrs.get('id');
        if (old && elementsById.get(old) === this) elementsById.delete(old);
      }
      this._attrs.delete(k);
      if (k === 'style') this.style = {};
    }
    appendChild(child) {
      if (child && child.isFragment) {
        const list = [...child.children];
        for (const item of list) this.appendChild(item);
        return child;
      }
      if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.push(child);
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
      return oldChild;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode && newNode.isFragment) {
        const list = [...newNode.children];
        let offset = 0;
        for (const item of list) {
          if (item.parentNode && typeof item.parentNode.removeChild === 'function') {
            item.parentNode.removeChild(item);
          }
          item.parentNode = this;
          this.children.splice(idx + offset, 0, item);
          offset += 1;
        }
        return newNode;
      }
      if (newNode.parentNode && typeof newNode.parentNode.removeChild === 'function') {
        newNode.parentNode.removeChild(newNode);
      }
      newNode.parentNode = this;
      this.children.splice(idx, 0, newNode);
      return newNode;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) {
        if (typeof n === 'string') {
          this._text += n;
        } else if (n) {
          this.appendChild(n);
        }
      }
    }
    get textContent() {
      if (!this.children.length) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._text = String(v ?? '');
    }
    get innerHTML() {
      const escText = (s) =>
        String(s || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
      const parts = [];
      if (this._text) parts.push(escText(this._text));
      for (const c of this.children) parts.push(c.outerHTML);
      return parts.join('');
    }
    set innerHTML(html) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._text = '';
      parseHtmlInto(this, String(html || ''));
    }
    get outerHTML() {
      const escAttr = (s) =>
        String(s || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      const tag = this.tagName.toLowerCase();
      const attrs = [...this._attrs.entries()]
        .map(([k, v]) => (v === '' && (k === 'hidden' || k === 'disabled') ? k : `${k}="${escAttr(v)}"`))
        .join(' ');
      const open = attrs ? `<${tag} ${attrs}>` : `<${tag}>`;
      if (VOID_TAGS.has(tag)) return open;
      return `${open}${this.innerHTML}</${tag}>`;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    async dispatchEvent(evt) {
      const event = {
        type: evt.type,
        key: evt.key || '',
        target: evt.target || this,
        currentTarget: this,
        defaultPrevented: false,
        stopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.stopped = true;
        },
      };
      let node = this;
      while (node) {
        event.currentTarget = node;
        const handlers = node.listeners.get(event.type) || [];
        for (const fn of handlers) {
          await fn(event);
        }
        if (event.stopped) break;
        node = node.parentNode;
      }
      return !event.defaultPrevented;
    }
    async click() {
      return this.dispatchEvent({ type: 'click', target: this });
    }
    focus() {}
    scrollIntoView() {}
    _matchesPart(part) {
      if (part.tag && this.tagName.toLowerCase() !== part.tag) return false;
      if (part.id && this.id !== part.id) return false;
      for (const cls of part.classes) {
        if (!this.classList.contains(cls)) return false;
      }
      for (const attr of part.attrs) {
        if (!this.hasAttribute(attr.name)) return false;
        if (attr.hasVal && this.getAttribute(attr.name) !== attr.val) return false;
      }
      return true;
    }
    _matchesSteps(steps, idx, boundary = null) {
      if (!this._matchesPart(steps[idx].part)) return false;
      if (idx === 0) return true;
      const comb = steps[idx].combinator;
      if (comb === 'child') {
        const p = this.parentNode;
        if (!p || p === boundary) return false;
        return p._matchesSteps(steps, idx - 1, boundary);
      }
      let cur = this.parentNode;
      while (cur && cur !== boundary) {
        if (cur._matchesSteps(steps, idx - 1, boundary)) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    matches(selectorList) {
      return String(selectorList || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .some((sel) => {
          const steps = tokenizeComplexSelector(sel);
          return steps.length > 0 && this._matchesSteps(steps, steps.length - 1, null);
        });
    }
    closest(selectorList) {
      let cur = this;
      while (cur) {
        if (cur.matches(selectorList)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selectorList) {
      const sels = String(selectorList || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(tokenizeComplexSelector);
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (sels.some((steps) => steps.length > 0 && ch._matchesSteps(steps, steps.length - 1, this))) {
            out.push(ch);
          }
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }
  }

  function parseHtmlInto(rootEl, html) {
    const tokenRe = /<(\/)?([A-Za-z][A-Za-z0-9-]*)((?:\s+[A-Za-z0-9_:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/)?>|([^<]+)/g;
    const stack = [rootEl];
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      if (m[5] !== undefined) {
        const txt = decodeHtmlEntities(m[5]);
        if (txt.trim() || stack[stack.length - 1] !== rootEl) {
          const parent = stack[stack.length - 1];
          if (!parent.children.length) parent._text += txt;
          else parent._text += txt;
        }
        continue;
      }
      const isClose = Boolean(m[1]);
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || '';
      const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
      if (isClose) {
        while (stack.length > 1 && stack[stack.length - 1].tagName.toLowerCase() !== tag) {
          stack.pop();
        }
        if (stack.length > 1) stack.pop();
        continue;
      }
      const el = new MiniElement(tag);
      const attrRe = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        const aName = am[1].toLowerCase();
        const aVal = am[2] ?? am[3] ?? am[4] ?? '';
        el.setAttribute(aName, decodeHtmlEntities(aVal));
      }
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
  }

  const root = new MiniElement('body');
  parseHtmlInto(root, initialHtml);
  const doc = {
    body: root,
    documentElement: new MiniElement('html'),
    createElement: (tag) => new MiniElement(tag),
    createDocumentFragment: () => {
      const frag = new MiniElement('#fragment');
      frag.isFragment = true;
      return frag;
    },
    getElementById: (id) => elementsById.get(id) || null,
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
  };
  return { doc };
}

function extractHeaderToggleExclusionSelectors(appSrc) {
  const overviewSrc = extractBalancedFn(appSrc, 'bindOverviewEvents');
  const coordSrc = extractBalancedFn(appSrc, 'bindCoordinatorTasksEvents');
  const clickMatch = overviewSrc.match(
    /if\s*\(\s*action\s*===\s*['"]coord-task-toggle['"]\s*\)\s*\{[\s\S]*?e\.target\?\.closest\?\.\(\s*(['"`])([\s\S]*?)\1/,
  );
  assert.ok(clickMatch, 'Expected coord-task-toggle click exclusion selector in bindOverviewEvents');
  const keyMatch = coordSrc.match(
    /\.pt-ctask-hdr\[data-action="coord-task-toggle"\][\s\S]*?e\.target\?\.closest\?\.\(\s*(['"`])([\s\S]*?)\1/,
  );
  assert.ok(keyMatch, 'Expected coord-task-toggle keydown exclusion selector in bindCoordinatorTasksEvents');
  const normalizeSel = (s) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .join(', ');
  const clickSel = normalizeSel(clickMatch[2]);
  const keySel = normalizeSel(keyMatch[2]);
  assert.equal(clickSel, keySel, 'Click and keydown coord-task-toggle exclusion selectors in app.js must match');
  return { clickSel, keySel };
}

function bootTaskHeaderVm() {
  const app = readLf(APP_JS_PATH);
  const { clickSel, keySel } = extractHeaderToggleExclusionSelectors(app);
  const i18nSlice = sliceBetween(app, '  const I18N = {', '\n  let curLocale =');
  const iconsSlice = sliceBetween(app, '  const ICONS = {', '\n  // ---------- Application State ----------');
  const escSlice = sliceBetween(app, '  const esc = (s) =>', '\n\n  const lowerFirst =');
  const validateIssueSlice = sliceBetween(
    app,
    '  function validateClientTaskIssueRefInput(raw) {',
    '\n\n  function formatIssueRefDisplayText(',
  );
  const formatIssueSlice = extractBalancedFn(app, 'formatIssueRefDisplayText');
  const renderIssueSlice = extractBalancedFn(app, 'renderTaskIssueRefHtml');
  const normalizeLabelsSlice = extractBalancedFn(app, 'normalizeClientTaskLabels');
  const classifyLabelSlice = extractBalancedFn(app, 'classifyTaskLabelClass');
  const getIssueDedupeSlice = extractBalancedFn(app, 'getTaskIssueDedupeLowerKeys');
  const renderLabelsSlice = extractBalancedFn(app, 'renderTaskLabelsHtml');
  const getStatusInfoSlice = extractBalancedFn(app, 'getTaskStatusBadgeInfo');
  const getLocalIdSlice = extractBalancedFn(app, 'getTaskLocalDisplayId');
  const resolveVisualSlice = extractBalancedFn(app, 'resolveTaskVisualStatus');
  const renderCardSlice = extractBalancedFn(app, 'renderCoordTaskCardHtml');
  const renderGroupedSlice = extractBalancedFn(app, 'renderCoordTasksGroupedHtml');
  const syncAttrsSlice = extractBalancedFn(app, 'syncElementAttributes');
  const patchElSlice = extractBalancedFn(app, 'patchElementInPlace');
  const reconcileSlice = extractBalancedFn(app, 'reconcileKeyedChildren');
  const getBodySlotSlice = extractBalancedFn(app, 'getCoordTaskBodySlotKey');
  const patchCardSlice = extractBalancedFn(app, 'patchCoordTaskCard');

  const { doc } = createReconcilableMiniDom({
    initialHtml: '<div id="threads-cards"><section id="o2-threads-section"><div id="o2-threads-list"></div></section></div>',
  });
  const ctx = {
    document: doc,
    window: {},
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    URL,
    JSON,
    RegExp,
  };
  vm.runInNewContext(
    `
    ${i18nSlice}
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    const TASK_LABELS_MAX_COUNT = 12;
    const TASK_LABEL_MAX_LEN = 32;
    ${iconsSlice}
    ${escSlice}
    ${validateIssueSlice}
    ${formatIssueSlice}
    ${renderIssueSlice}
    ${normalizeLabelsSlice}
    ${classifyLabelSlice}
    ${getIssueDedupeSlice}
    ${renderLabelsSlice}
    ${getStatusInfoSlice}
    ${getLocalIdSlice}
    ${resolveVisualSlice}
    const collapsedTaskIds = new Set();
    const taskBusyKeys = new Set();
    const expandedArchivedTaskThreadIds = new Set();
    const cachedTaskDetailByKey = new Map();
    let lastSnap = null;
    let ungroupedTasksCollapsed = false;
    let reviewCapEnabled = false;
    let dossierCapEnabled = false;
    const supportsTaskDossierReviewApproval = () => reviewCapEnabled;
    const supportsCoordinatorTaskDossier = () => dossierCapEnabled;
    const renderCoordTaskDocsHtml = () => '';
    const buildTaskDetailCacheStamp = () => 'stamp-1';
    const renderO2ThreadCard = (th) => '<div class="o2-th" data-th-card="' + esc(th.threadId) + '">' + esc(th.title || th.threadId) + '</div>';
    const renderSwarmRow = () => '';
    const markBoardDomMutated = () => {};
    ${renderCardSlice}
    ${renderGroupedSlice}
    ${syncAttrsSlice}
    ${patchElSlice}
    ${reconcileSlice}
    ${getBodySlotSlice}
    ${patchCardSlice}
    this.api = {
      I18N,
      setLocale: (loc) => { curLocale = loc; },
      setReviewCap: (v) => { reviewCapEnabled = Boolean(v); },
      setDossierCap: (v) => { dossierCapEnabled = Boolean(v); },
      collapsedTaskIds,
      renderCoordTaskCardHtml,
      renderCoordTasksGroupedHtml,
      patchCoordTaskCard,
      reconcileKeyedChildren,
    };
    `,
    ctx,
  );

  const reviewClicks = [];
  // Wire click & keydown handlers using exclusion selectors extracted directly from app.js
  const cardsEl = doc.getElementById('threads-cards');
  cardsEl.addEventListener('click', (e) => {
    const actionEl = e.target?.closest?.('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset?.action || '';
    if (action === 'coord-task-dossier-review') {
      e.stopPropagation?.();
      reviewClicks.push(String(actionEl.dataset?.taskKey || '').trim());
      return;
    }
    if (action === 'coord-task-toggle') {
      if (e.target?.closest?.(clickSel)) {
        return;
      }
      e.stopPropagation?.();
      const tkKey = String(actionEl.dataset?.taskKey || '').trim();
      const nextCollapsed = !ctx.api.collapsedTaskIds.has(tkKey);
      if (nextCollapsed) ctx.api.collapsedTaskIds.add(tkKey);
      else ctx.api.collapsedTaskIds.delete(tkKey);
      const cardEl = actionEl.closest('.pt-ctask-card');
      cardEl.classList.toggle('collapsed', nextCollapsed);
      actionEl.setAttribute('aria-expanded', nextCollapsed ? 'false' : 'true');
      const bodyEl = cardEl.querySelector('.pt-ctask-body');
      if (bodyEl) bodyEl.hidden = nextCollapsed;
    }
  });
  cardsEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const hdrEl = e.target?.closest?.('.pt-ctask-hdr[data-action="coord-task-toggle"]');
    if (!hdrEl || e.target?.closest?.(keySel)) {
      return;
    }
    e.preventDefault();
    hdrEl.click();
  });

  return { doc, cardsEl, api: ctx.api, reviewClicks, clickSel, keySel };
}

test('Static invariants (tsk-057 Scheme A): theme.css 19 infinite, 0 transition:all, 4-theme symmetry & specificity, 3-locale I18N parity (>=1497), zero U+00B7, strict LF', () => {
  const appRaw = readFileSync(APP_JS_PATH, 'utf8');
  const cssRaw = readFileSync(THEME_CSS_PATH, 'utf8');
  const selfRaw = readFileSync(SELF_PATH, 'utf8');
  const app = appRaw.replace(/\r\n/g, '\n');
  const css = cssRaw.replace(/\r\n/g, '\n');
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

  assert.equal(selfRaw.includes('\r'), false, 'Test file must use strict LF line endings');
  assert.equal(app.includes('\u00b7'), false, 'app.js must not contain U+00B7');
  assert.equal(css.includes('\u00b7'), false, 'theme.css must not contain U+00B7');
  assert.equal(selfRaw.includes('\u00b7'), false, 'Test file must not contain U+00B7');

  // Verify vm.Script(app.js) compiles cleanly
  assert.doesNotThrow(() => new vm.Script(app, { filename: 'app.js' }));

  // Verify 3-locale I18N dictionaries stay strictly 1:1 symmetric and preserve >=1497 baseline
  const i18nSlice = sliceBetween(app, 'const I18N = {', '\n  let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const enI18nKeys = Object.keys(i18nCtx.I18N.en).sort();
  assert.ok(enI18nKeys.length >= 1497, `en I18N key count must be >= 1497 (got ${enI18nKeys.length})`);
  for (const loc of ['zh-CN', 'zh-TW']) {
    assert.deepEqual(
      Object.keys(i18nCtx.I18N[loc]).sort(),
      enI18nKeys,
      `${loc} I18N keys must remain 1:1 symmetric with en`,
    );
  }

  // CSS animation & redline checks
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19, 'theme.css must maintain exact 19 infinite rules');
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false, 'zero transition: all');
  assert.equal(/transition-property\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false, 'zero transition-property: all');
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false, 'zero bare --pt-surface');

  const parsedRules = parseCssRules(cssNoComments);
  const expanded = parsedRules.flatMap((r) =>
    r.selector
      .split(',')
      .map((s) => ({ selector: s.trim(), body: r.body, spec: calcSelectorSpecificity(s.trim()) })),
  );

  // Structural & layout rules for 2-row compact header + todo capsule + borderless archived count
  const hdrRule = expanded.find((r) => r.selector === '.pt-ctask-hdr');
  assert.ok(hdrRule);
  assert.match(hdrRule.body, /flex-direction:\s*column/);
  const hdrMainRule = expanded.find((r) => r.selector === '.pt-ctask-hdr-main');
  assert.ok(hdrMainRule);
  assert.match(hdrMainRule.body, /flex-wrap:\s*nowrap/);
  const titleRule = expanded.find((r) => r.selector === '.pt-ctask-title');
  assert.ok(titleRule);
  assert.match(titleRule.body, /min-width:\s*0/);
  assert.match(titleRule.body, /flex:\s*1\s+1\s+120px/, 'Shared .pt-ctask-title must preserve 120px basis for archived task row');
  assert.match(titleRule.body, /text-overflow:\s*ellipsis/);
  assert.match(titleRule.body, /white-space:\s*nowrap/);
  const hdrMainTitleRule = expanded.find((r) => r.selector === '.pt-ctask-hdr-main .pt-ctask-title');
  assert.ok(hdrMainTitleRule, '2-row primary line must scope flex: 1 1 0 under .pt-ctask-hdr-main .pt-ctask-title');
  assert.match(hdrMainTitleRule.body, /flex:\s*1\s+1\s+0/);
  const subRule = expanded.find((r) => r.selector === '.pt-ctask-hdr-sub');
  assert.ok(subRule);
  assert.match(subRule.body, /padding-left:\s*20px/);
  const trackRule = expanded.find((r) => r.selector === '.pt-ctask-todo-track');
  assert.ok(trackRule);
  assert.match(trackRule.body, /width:\s*28px/);
  assert.match(trackRule.body, /height:\s*4px/);
  const fillRule = expanded.find((r) => r.selector === '.pt-ctask-todo-fill');
  assert.ok(fillRule);
  assert.equal(/\btransition(?:-property)?\s*:/i.test(fillRule.body), false, '.pt-ctask-todo-fill must not carry dead transition rule');
  const archInlineRule = expanded.find((r) => r.selector === '.pt-ctask-arch-inline');
  assert.ok(archInlineRule);
  assert.match(archInlineRule.body, /border:\s*0/);
  assert.match(archInlineRule.body, /background:\s*transparent/);
  assert.match(archInlineRule.body, /color:\s*var\(--pt-dim\)/);

  // Responsive <=320px scopes flex-basis: 100% strictly to .pt-ctask-arch-task-top .pt-ctask-title
  const media320 = cssNoComments.slice(cssNoComments.indexOf('@media (max-width: 320px)'));
  assert.equal(/(?<!\.pt-ctask-arch-task-top\s)\.pt-ctask-title\s*\{[^}]*flex-basis:\s*100%/.test(media320), false);
  assert.match(media320, /\.pt-ctask-arch-task-top\s+\.pt-ctask-title\s*\{[^}]*flex-basis:\s*100%/);
  assert.ok(cssNoComments.includes('@media (max-width: 360px)'));

  // 4-theme symmetry & pair-by-pair base-selector specificity check (dark on, light on, dark off, light off)
  const themePairs = [
    {
      label: 'header issue',
      darkOn: '.pt-ctask-hdr-tags .pt-ctask-issue',
      lightOn: ':root[data-theme="light"] .pt-ctask-hdr-tags .pt-ctask-issue',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-issue',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-issue',
    },
    {
      label: 'header issue link',
      darkOn: '.pt-ctask-hdr-tags .pt-ctask-issue.is-link',
      lightOn: ':root[data-theme="light"] .pt-ctask-hdr-tags .pt-ctask-issue.is-link',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-issue.is-link',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-issue.is-link',
    },
    {
      label: 'header label base',
      darkOn: '.pt-ctask-hdr-tags .pt-ctask-label',
      lightOn: ':root[data-theme="light"] .pt-ctask-hdr-tags .pt-ctask-label',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-label:not(.active)',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-label:not(.active)',
    },
    {
      label: 'header label is-ver',
      darkOn: '.pt-ctask-hdr-tags .pt-ctask-label.is-ver',
      lightOn: ':root[data-theme="light"] .pt-ctask-hdr-tags .pt-ctask-label.is-ver',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-label.is-ver:not(.active)',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-label.is-ver:not(.active)',
    },
    {
      label: 'header label is-ref',
      darkOn: '.pt-ctask-hdr-tags .pt-ctask-label.is-ref',
      lightOn: ':root[data-theme="light"] .pt-ctask-hdr-tags .pt-ctask-label.is-ref',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-label.is-ref:not(.active)',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-hdr-tags .pt-ctask-label.is-ref:not(.active)',
    },
    {
      label: 'todo capsule base',
      darkOn: '.pt-ctask-cnt.is-roadmap.is-todo-capsule',
      lightOn: ':root[data-theme="light"] .pt-ctask-cnt.is-roadmap.is-todo-capsule',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule',
    },
    {
      label: 'todo capsule is-done',
      darkOn: '.pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done',
      lightOn: ':root[data-theme="light"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done',
    },
    {
      label: 'todo capsule is-complete',
      darkOn: '.pt-ctask-cnt.is-roadmap.is-todo-capsule.is-complete',
      lightOn: ':root[data-theme="light"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-complete',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-complete',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-complete',
    },
    {
      label: 'todo track base',
      darkOn: '.pt-ctask-todo-track',
      lightOn: ':root[data-theme="light"] .pt-ctask-todo-track',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule .pt-ctask-todo-track',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule .pt-ctask-todo-track',
    },
    {
      label: 'todo fill base',
      darkOn: '.pt-ctask-todo-fill',
      lightOn: null,
      darkOff: ':root[data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule .pt-ctask-todo-fill',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule .pt-ctask-todo-fill',
    },
    {
      label: 'todo track is-done',
      darkOn: '.pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done .pt-ctask-todo-track',
      lightOn: ':root[data-theme="light"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done .pt-ctask-todo-track',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done .pt-ctask-todo-track',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done .pt-ctask-todo-track',
    },
    {
      label: 'todo fill is-done',
      darkOn: '.pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done .pt-ctask-todo-fill',
      lightOn: null,
      darkOff: ':root[data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done .pt-ctask-todo-fill',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-cnt.is-roadmap.is-todo-capsule.is-done .pt-ctask-todo-fill',
    },
    {
      label: 'archived inline count',
      darkOn: '.pt-ctask-arch-inline',
      lightOn: ':root[data-theme="light"] .pt-ctask-arch-inline',
      darkOff: ':root[data-status-tint="off"] .pt-ctask-arch-inline',
      lightOff: ':root[data-theme="light"][data-status-tint="off"] .pt-ctask-arch-inline',
    },
  ];
  for (const sel of ['.pt-ctask-hdr-core', '.pt-ctask-hdr-sub', '.pt-ctask-hdr-tags', '.pt-ctask-todo-label']) {
    assert.ok(expanded.some((r) => r.selector === sel), `Missing CSS rule for ${sel}`);
  }
  const findRule = (sel) => {
    const rule = expanded.find((r) => r.selector === sel);
    assert.ok(rule, `Missing CSS rule for ${sel}`);
    return rule;
  };
  for (const pair of themePairs) {
    const dOn = findRule(pair.darkOn);
    const lOn = pair.lightOn ? findRule(pair.lightOn) : dOn;
    const dOff = findRule(pair.darkOff);
    const lOff = findRule(pair.lightOff);
    assert.ok(
      cmpSpecificity(dOff.spec, dOn.spec) > 0,
      `${pair.label}: dark off [${dOff.spec}] must strictly exceed dark on [${dOn.spec}]`,
    );
    assert.ok(
      cmpSpecificity(lOff.spec, lOn.spec) > 0,
      `${pair.label}: light off [${lOff.spec}] must strictly exceed light on [${lOn.spec}]`,
    );
  }
});

test('Row 1 & Row 2 layout: zero active hides "0 active" across locales, >0 active shows core status only, empty meta omits Row 2', () => {
  const { doc, api } = bootTaskHeaderVm();

  // Case A: 0 active threads, no metadata -> strictly single row, zero "0 active" / "0 活跃"
  for (const [loc, forbiddenText] of [
    ['en', '0 active'],
    ['zh-CN', '0 活跃'],
    ['zh-TW', '0 活躍'],
  ]) {
    api.setLocale(loc);
    const wrap = doc.createElement('div');
    wrap.innerHTML = api.renderCoordTaskCardHtml(
      { taskKey: 'tsk-001', localId: 'tsk-001', title: 'Zero Active No Meta', status: 'active', counts: { archived: 0 } },
      [],
    );
    const hdr = wrap.querySelector('.pt-ctask-hdr');
    const row1 = hdr.querySelector('.pt-ctask-hdr-main');
    const row2 = hdr.querySelector('.pt-ctask-hdr-sub');
    assert.ok(row1);
    assert.equal(row2, null, 'Row 2 must not render when issue/labels/todos/archived are all empty');
    assert.equal(hdr.querySelector('.pt-ctask-cnt.is-active'), null, '0 active pill must never render');
    assert.equal(hdr.querySelector('.pt-ctask-cnt.is-running'), null);
    assert.equal(hdr.querySelector('.pt-ctask-cnt.is-waiting'), null);
    assert.equal(hdr.innerHTML.includes(forbiddenText), false, `Must never render "${forbiddenText}" in ${loc}`);
    assert.equal(row1.querySelectorAll('.pt-ctask-hdr-core > *').length, 1, 'Row 1 right must only contain status badge when active === 0');
  }

  // Case B: >0 active threads (working + waiting) + full Row 2 metadata
  api.setLocale('zh-CN');
  const wrapFull = doc.createElement('div');
  wrapFull.innerHTML = api.renderCoordTaskCardHtml(
    {
      taskKey: 'tsk-057',
      localId: 'tsk-057',
      title: '任务分组标题栏双行紧凑重构与待办进度胶囊',
      status: 'active',
      issueRef: '#57',
      labels: ['#57', 'v2.8.0-rc.2', 'sidecar-ui'],
      roadmapSummary: { total: 4, done: 3, nextTodo: '补全单测' },
      counts: { archived: 2 },
    },
    [
      { threadId: 'th-1', localId: 'thr-1', title: 'Worker 1', bucket: 'working' },
      { threadId: 'th-2', localId: 'thr-2', title: 'Worker 2', bucket: 'waiting' },
    ],
  );
  const hdrFull = wrapFull.querySelector('.pt-ctask-hdr');
  const row1Full = hdrFull.querySelector('.pt-ctask-hdr-main');
  const row2Full = hdrFull.querySelector('.pt-ctask-hdr-sub');
  assert.ok(row1Full);
  assert.ok(row2Full);

  // Row 1 must contain chevron, id, title, and .pt-ctask-hdr-core (2 active + status) ONLY
  assert.equal(row1Full.querySelector('.pt-ctask-issue'), null, 'issueRef must live in Row 2, not Row 1');
  assert.equal(row1Full.querySelector('.pt-ctask-label'), null, 'labels must live in Row 2, not Row 1');
  assert.equal(row1Full.querySelector('.is-roadmap'), null, 'todo capsule must live in Row 2, not Row 1');
  assert.equal(row1Full.querySelector('.pt-ctask-arch-inline'), null, 'archived count must live in Row 2, not Row 1');
  const coreChildren = row1Full.querySelector('.pt-ctask-hdr-core').children;
  assert.equal(coreChildren.length, 2, 'Row 1 right holds active count + status badge only');
  assert.equal(coreChildren[0].classList.contains('is-active'), true);
  assert.equal(coreChildren[0].textContent, '2 活跃');
  assert.equal(coreChildren[1].classList.contains('pt-ctask-status'), true);
  assert.equal(coreChildren[1].textContent, '进行中');

  // Row 2 left has deduped issueRef + labels; Row 2 right has todo capsule + borderless archived count to its right
  const tagsBox = row2Full.querySelector('.pt-ctask-hdr-tags');
  assert.ok(tagsBox);
  assert.equal(tagsBox.querySelector('.pt-ctask-issue').textContent, '#57');
  const labelEls = tagsBox.querySelectorAll('.pt-ctask-label');
  assert.equal(labelEls.length, 2);
  assert.equal(labelEls[0].textContent, 'v2.8.0-rc.2');
  assert.equal(labelEls[1].textContent, 'sidecar-ui');

  const countsBox = row2Full.querySelector('.pt-ctask-counts');
  assert.ok(countsBox);
  assert.equal(countsBox.children.length, 2);
  assert.equal(countsBox.children[0].classList.contains('is-todo-capsule'), true);
  assert.equal(countsBox.children[1].classList.contains('pt-ctask-arch-inline'), true);
  assert.equal(countsBox.children[1].classList.contains('pt-ctask-cnt'), false, 'Archived count must not wear pill class');
  assert.equal(countsBox.children[1].textContent, '2 已归档');

  // Complete hover title lives on .pt-ctask-hdr and is not shadowed by .pt-ctask-title
  assert.equal(row1Full.querySelector('.pt-ctask-title').getAttribute('title'), null, '.pt-ctask-title must inherit .pt-ctask-hdr full hover tooltip');
  assert.ok(hdrFull.title.includes('任务分组标题栏双行紧凑重构与待办进度胶囊'));
  assert.ok(hdrFull.title.includes('进行中'));
  assert.ok(hdrFull.title.includes('#57'));
  assert.ok(hdrFull.title.includes('v2.8.0-rc.2'));
  assert.ok(hdrFull.title.includes('2 活跃'));
  assert.ok(hdrFull.title.includes('2 已归档'));
  assert.ok(hdrFull.title.includes('待办 3/4'));
  assert.ok(hdrFull.title.includes('补全单测'));
  assert.equal(hdrFull.title.includes('\u00b7'), false);

  // Each single metadata item independently shows Row 2 cleanly
  for (const singleCase of [
    { issueRef: 'https://github.com/org/repo/issues/57', expectTags: true, expectCounts: false },
    { labels: ['sidecar-ui'], expectTags: true, expectCounts: false },
    { roadmapSummary: { total: 2, done: 1 }, expectTags: false, expectCounts: true },
    { counts: { archived: 3 }, expectTags: false, expectCounts: true },
  ]) {
    const w = doc.createElement('div');
    w.innerHTML = api.renderCoordTaskCardHtml({ taskKey: 'tsk-one', localId: 'tsk-002', title: 'Single Meta', status: 'active', ...singleCase }, []);
    const sub = w.querySelector('.pt-ctask-hdr-sub');
    assert.ok(sub, 'Row 2 must render when any single metadata item is present');
    assert.equal(Boolean(sub.querySelector('.pt-ctask-hdr-tags')), singleCase.expectTags);
    assert.equal(Boolean(sub.querySelector('.pt-ctask-counts')), singleCase.expectCounts);
  }
});

test('Todo progress capsule: percentage clamping, CSS injection defense, green done toggle & keyed DOM reconciliation', () => {
  const { doc, cardsEl, api } = bootTaskHeaderVm();
  api.setLocale('en');

  const checkCapsule = (roadmapSummary, expected) => {
    const w = doc.createElement('div');
    w.innerHTML = api.renderCoordTaskCardHtml(
      { taskKey: 'tsk-rm', localId: 'tsk-010', title: 'Roadmap Test', status: 'active', roadmapSummary },
      [],
    );
    const cap = w.querySelector('.pt-ctask-cnt.is-roadmap.is-todo-capsule');
    if (!expected) {
      assert.equal(cap, null);
      return;
    }
    assert.ok(cap);
    const fill = cap.querySelector('.pt-ctask-todo-fill');
    assert.ok(fill);
    assert.equal(fill.style.width, expected.width);
    assert.equal(cap.getAttribute('data-todo-pct'), String(expected.pct));
    assert.equal(cap.querySelector('.pt-ctask-todo-label').textContent, expected.text);
    assert.equal(cap.classList.contains('is-done'), expected.done);
    assert.equal(cap.classList.contains('is-complete'), expected.done);
  };

  checkCapsule({ total: 0, done: 0 }, null);
  checkCapsule({ total: -3, done: 1 }, null);
  checkCapsule({ total: Infinity, done: 1 }, null);
  checkCapsule({ total: NaN, done: 1 }, null);
  checkCapsule({ total: 4, done: 0 }, { width: '0%', pct: 0, text: 'Todos 0/4', done: false });
  checkCapsule({ total: 3, done: 2 }, { width: '67%', pct: 67, text: 'Todos 2/3', done: false });
  checkCapsule({ total: 3, done: 3 }, { width: '100%', pct: 100, text: 'Todos 3/3', done: true });
  checkCapsule({ total: 3, done: 99 }, { width: '100%', pct: 100, text: 'Todos 3/3', done: true });
  checkCapsule({ total: 4, done: -8 }, { width: '0%', pct: 0, text: 'Todos 0/4', done: false });
  checkCapsule({ total: 4, done: '100%;background:red' }, { width: '0%', pct: 0, text: 'Todos 0/4', done: false });

  // Live keyed reconciliation updates progress width and green done state while preserving .pt-ctask-card node
  const listEl = doc.getElementById('o2-threads-list');
  const renderTasks = (done, total) =>
    api.renderCoordTasksGroupedHtml(
      [],
      [{ taskKey: 'tsk-rec', localId: 'tsk-020', title: 'Reconcile Task', status: 'active', roadmapSummary: { total, done } }],
      new Set(),
    );

  listEl.innerHTML = renderTasks(1, 3);
  const initialCard = listEl.querySelector('.pt-ctask-card[data-task-key="tsk-rec"]');
  assert.equal(initialCard.querySelector('.pt-ctask-todo-fill').style.width, '33%');
  assert.equal(initialCard.querySelector('.pt-ctask-cnt.is-roadmap').classList.contains('is-done'), false);

  const tmp = doc.createElement('div');
  tmp.innerHTML = renderTasks(3, 3);
  const nextCard = tmp.querySelector('.pt-ctask-card[data-task-key="tsk-rec"]');
  api.patchCoordTaskCard(initialCard, nextCard);

  assert.equal(listEl.querySelector('.pt-ctask-card[data-task-key="tsk-rec"]'), initialCard);
  assert.equal(initialCard.querySelector('.pt-ctask-todo-fill').style.width, '100%');
  assert.equal(initialCard.querySelector('.pt-ctask-cnt.is-roadmap').classList.contains('is-done'), true);
  assert.equal(initialCard.querySelector('.pt-ctask-cnt.is-roadmap').classList.contains('is-complete'), true);

  // Continuous patchCoordTaskCard transition sequence:
  // 2-row -> 1-row -> 2-row, active 0 -> 2 -> 0, status active -> blocked, pending_review appear & disappear
  api.setLocale('zh-CN');
  api.setReviewCap(true);
  const runPatchSeqStep = (taskPatch, threads) => {
    const taskObj = {
      taskKey: 'tsk-seq',
      localId: 'tsk-057',
      title: '序列状态切换验证',
      ...taskPatch,
    };
    const nextHtml = api.renderCoordTasksGroupedHtml(threads, [taskObj], new Set());
    const probe = doc.createElement('div');
    probe.innerHTML = nextHtml;
    const expectedCard = probe.querySelector('.pt-ctask-card[data-task-key="tsk-seq"]');
    const currentCard = listEl.querySelector('.pt-ctask-card[data-task-key="tsk-seq"]');
    if (!currentCard) {
      listEl.innerHTML = nextHtml;
      return listEl.querySelector('.pt-ctask-card[data-task-key="tsk-seq"]');
    }
    api.patchCoordTaskCard(currentCard, expectedCard);
    const liveCard = listEl.querySelector('.pt-ctask-card[data-task-key="tsk-seq"]');
    assert.equal(liveCard, currentCard, 'patchCoordTaskCard must preserve .pt-ctask-card DOM node identity');
    assert.equal(
      liveCard.querySelector('.pt-ctask-hdr').title,
      expectedCard.querySelector('.pt-ctask-hdr').title,
      'Patched header title tooltip must match full re-render',
    );
    assert.equal(liveCard.querySelector('.pt-ctask-title').getAttribute('title'), null);
    return liveCard;
  };

  // Step 1: 2-row + 0 active + active + full meta + pending_review
  const seqCard = runPatchSeqStep(
    {
      status: 'active',
      issueRef: '#57',
      labels: ['sidecar-ui'],
      roadmapSummary: { total: 3, done: 1, nextTodo: 'Step 2' },
      counts: { archived: 2 },
      dossierPendingReview: { status: 'pending_review' },
    },
    [],
  );
  assert.equal(seqCard.querySelectorAll('.pt-ctask-hdr-sub').length, 1);
  assert.equal(seqCard.querySelectorAll('.pt-ctask-hdr-core > *').length, 1);
  assert.equal(seqCard.classList.contains('is-active'), true);
  assert.ok(seqCard.querySelector('button[data-action="coord-task-dossier-review"]'));

  // Step 2: 2-row -> 1-row (clear issueRef, labels, todos, archived, pending_review; 0 active)
  runPatchSeqStep(
    {
      status: 'active',
      issueRef: '',
      labels: [],
      roadmapSummary: null,
      counts: { archived: 0 },
      dossierPendingReview: null,
    },
    [],
  );
  assert.equal(seqCard.querySelectorAll('.pt-ctask-hdr-sub').length, 0);
  assert.equal(seqCard.querySelectorAll('.pt-ctask-hdr-core > *').length, 1);
  assert.equal(seqCard.querySelector('button[data-action="coord-task-dossier-review"]'), null);
  assert.equal(seqCard.querySelector('.pt-ctask-hdr').innerHTML.includes('0 活跃'), false);

  // Step 3: 1-row -> 2-row + active 0 -> 2 + status active -> blocked + pending_review appears
  runPatchSeqStep(
    {
      status: 'blocked',
      issueRef: '#88',
      labels: ['v2.8.0-rc.2'],
      roadmapSummary: { total: 3, done: 3 },
      counts: { archived: 1 },
      dossierPendingReview: { status: 'pending_review' },
    },
    [
      { threadId: 'seq-t1', localId: 'thr-1', title: 'W1', bucket: 'working', taskId: 'tsk-seq' },
      { threadId: 'seq-t2', localId: 'thr-2', title: 'W2', bucket: 'waiting', taskId: 'tsk-seq' },
    ],
  );
  assert.equal(seqCard.querySelectorAll('.pt-ctask-hdr-sub').length, 1);
  assert.equal(seqCard.querySelectorAll('.pt-ctask-hdr-core > *').length, 2);
  assert.equal(seqCard.querySelector('.pt-ctask-cnt.is-active').textContent, '2 活跃');
  assert.equal(seqCard.classList.contains('is-blocked'), true);
  assert.equal(seqCard.classList.contains('is-active'), false);
  assert.equal(seqCard.querySelector('.pt-ctask-status').textContent, '阻塞');
  assert.equal(seqCard.querySelector('.pt-ctask-todo-fill').style.width, '100%');
  assert.equal(seqCard.querySelector('.pt-ctask-cnt.is-roadmap').classList.contains('is-done'), true);
  assert.ok(seqCard.querySelector('button[data-action="coord-task-dossier-review"]'));

  // Step 4: active 2 -> 0 + pending_review disappears + stays 2-row
  runPatchSeqStep(
    {
      status: 'blocked',
      issueRef: '#88',
      labels: ['v2.8.0-rc.2'],
      roadmapSummary: { total: 4, done: 2 },
      counts: { archived: 1 },
      dossierPendingReview: null,
    },
    [],
  );
  assert.equal(seqCard.querySelectorAll('.pt-ctask-hdr-core > *').length, 1);
  assert.equal(seqCard.querySelector('.pt-ctask-cnt.is-active'), null);
  assert.equal(seqCard.querySelector('.pt-ctask-hdr').innerHTML.includes('0 活跃'), false);
  assert.equal(seqCard.querySelector('button[data-action="coord-task-dossier-review"]'), null);
  assert.equal(seqCard.querySelectorAll('.pt-ctask-hdr-sub').length, 1);
  assert.equal(seqCard.querySelector('.pt-ctask-todo-fill').style.width, '50%');
  assert.equal(seqCard.querySelector('.pt-ctask-cnt.is-roadmap').classList.contains('is-done'), false);
});

test('XSS escaping, unsafe issueRef suppression, click/keyboard toggle exclusion & standalone minimal slice safety', async () => {
  const { doc, cardsEl, api, reviewClicks, clickSel } = bootTaskHeaderVm();
  api.setLocale('en');
  api.setReviewCap(true);

  const listEl = doc.getElementById('o2-threads-list');
  const rawHtml = api.renderCoordTasksGroupedHtml(
    [],
    [
      {
        taskKey: 'tsk-xss',
        localId: 'tsk-<bad>',
        title: '<img src=x onerror=alert(1)>',
        status: 'blocked',
        issueRef: 'javascript:alert(1)',
        labels: ['<script>x</script>'],
        roadmapSummary: { total: 2, done: 1, nextTodo: '<img src=y>`code`' },
        counts: { archived: 1 },
        dossierPendingReview: { status: 'pending_review' },
      },
      {
        taskKey: 'tsk-link',
        localId: 'tsk-057',
        title: 'Safe Link Task',
        status: 'completed',
        issueRef: 'https://github.com/agy-plugins/APT/issues/57',
      },
    ],
    new Set(),
  );
  assert.equal(rawHtml.includes('<img'), false);
  assert.equal(rawHtml.includes('<script>x</script>'), false);
  assert.equal(rawHtml.includes('javascript:alert(1)'), false);
  listEl.innerHTML = rawHtml;

  assert.equal(cardsEl.innerHTML.includes('<img'), false);
  assert.equal(cardsEl.innerHTML.includes('<script>x</script>'), false);
  assert.equal(cardsEl.innerHTML.includes('javascript:alert(1)'), false);
  assert.equal(cardsEl.querySelectorAll('img').length, 0);
  assert.equal(cardsEl.querySelectorAll('script').length, 0);

  const xssCard = cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-xss"]');
  const reviewBtn = xssCard.querySelector('button[data-action="coord-task-dossier-review"]');
  assert.ok(reviewBtn);
  assert.ok(clickSel.includes('[data-action="coord-task-dossier-review"]'));

  // Clicking or pressing Enter on coord-task-dossier-review must NOT collapse task card
  await reviewBtn.click();
  assert.deepEqual(reviewClicks, ['tsk-xss']);
  assert.equal(xssCard.classList.contains('collapsed'), false);
  assert.equal(xssCard.querySelector('.pt-ctask-hdr').getAttribute('aria-expanded'), 'true');
  await reviewBtn.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(xssCard.classList.contains('collapsed'), false);
  assert.equal(xssCard.querySelector('.pt-ctask-hdr').getAttribute('aria-expanded'), 'true');

  // Clicking issue link inside Row 2 does NOT collapse task card
  const linkCard = cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-link"]');
  const issueAnchor = linkCard.querySelector('a.pt-ctask-issue.is-link');
  assert.ok(issueAnchor);
  await issueAnchor.click();
  assert.equal(linkCard.classList.contains('collapsed'), false);

  // Clicking header toggles collapse; pressing Enter/Space toggles collapse; Enter on issue link does not toggle
  const hdr = linkCard.querySelector('.pt-ctask-hdr');
  await hdr.click();
  assert.equal(linkCard.classList.contains('collapsed'), true);
  assert.equal(hdr.getAttribute('aria-expanded'), 'false');
  await hdr.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(linkCard.classList.contains('collapsed'), false);
  assert.equal(hdr.getAttribute('aria-expanded'), 'true');
  await issueAnchor.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(linkCard.classList.contains('collapsed'), false);

  // Minimal standalone slice compatibility (without optional label/issue-validation helpers)
  const app = readLf(APP_JS_PATH);
  const i18nSlice = sliceBetween(app, '  const I18N = {', '\n  let curLocale =');
  const renderCardSlice = extractBalancedFn(app, 'renderCoordTaskCardHtml');
  const minCtx = { String, Number, Boolean, Math, Set, Map, Array };
  vm.runInNewContext(
    `
    ${i18nSlice}
    const L = () => I18N.en;
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const ICONS = { chevronRight: '>' };
    const getTaskLocalDisplayId = (tk) => tk.localId || tk.taskKey;
    const getTaskStatusBadgeInfo = () => ({ cls: 'is-active', label: 'Active' });
    const renderTaskIssueRefHtml = () => '';
    const renderO2ThreadCard = () => '';
    ${renderCardSlice}
    this.html = renderCoordTaskCardHtml({
      taskKey: 'tsk-min',
      localId: 'tsk-001',
      title: 'Minimal Slice',
      status: 'active',
      labels: ['ui'],
      roadmapSummary: { total: 2, done: 2 },
    }, []);
    `,
    minCtx,
  );
  assert.ok(minCtx.html.includes('is-todo-capsule is-done is-complete'));
  assert.equal(minCtx.html.includes('0 active'), false);
});
