import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const INDEX_HTML_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const APP_JS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');

const UNICODE_TRIANGLE_RE = /[\u25B8\u25BE\u25B4\u25BA\u25BC\u25B6\u25C0\u25C2\u25C4]/;

function readLf(filePath) {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function sliceBetween(source, startMarker, endMarker) {
  const startIdx = source.indexOf(startMarker);
  assert.ok(startIdx >= 0, `Missing start marker: ${startMarker}`);
  const endIdx = source.indexOf(endMarker, startIdx);
  assert.ok(endIdx > startIdx, `Missing end marker: ${endMarker}`);
  return source.slice(startIdx, endIdx);
}

function extractBalancedFn(source, fnName) {
  const sig = `function ${fnName}(`;
  const asyncSig = `async function ${fnName}(`;
  let idx = source.indexOf(sig);
  if (idx < 0) idx = source.indexOf(asyncSig);
  assert.ok(idx >= 0, `Missing function ${fnName}`);
  let parenOpen = source.indexOf('(', idx);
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

function createMiniDom() {
  const idMap = new Map();

  function parseTagAttrs(attrStr) {
    const attrs = new Map();
    const re = /([a-zA-Z0-9_:-]+)(?:="([^"]*)"|='([^']*)')?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      const k = m[1];
      const v = (m[2] ?? m[3] ?? '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      attrs.set(k, v);
    }
    return attrs;
  }

  function decodeEntities(str) {
    return String(str || '')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function matchesSimple(el, part) {
    if (!el || el.nodeType !== 1 || !part) return false;
    let rem = part.trim();
    const attrs = [];
    rem = rem.replace(/\[([A-Za-z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, k, a, b, c) => {
      attrs.push({ k, hasVal: a !== undefined || b !== undefined || c !== undefined, v: a ?? b ?? c ?? '' });
      return '';
    });
    const ids = [];
    rem = rem.replace(/#([A-Za-z0-9_-]+)/g, (_, v) => {
      ids.push(v);
      return '';
    });
    const classes = [];
    rem = rem.replace(/\.([A-Za-z0-9_-]+)/g, (_, v) => {
      classes.push(v);
      return '';
    });
    const tag = rem.trim().toUpperCase();
    if (tag && el.tagName !== tag) return false;
    for (const id of ids) if (el.id !== id) return false;
    for (const cls of classes) if (!el.classList.contains(cls)) return false;
    for (const { k, hasVal, v } of attrs) {
      const actual = el.getAttribute(k);
      if (actual === null) return false;
      if (hasVal && actual !== v) return false;
    }
    return true;
  }

  function matchesComplex(el, sel) {
    const raw = String(sel || '').trim().replace(/\s*>\s*/g, ' > ');
    const tokens = raw.split(/\s+/).filter(Boolean);
    if (!tokens.length) return false;
    const steps = [];
    let comb = 'desc';
    for (const tok of tokens) {
      if (tok === '>') {
        comb = 'child';
        continue;
      }
      steps.push({ comb, part: tok });
      comb = 'desc';
    }
    if (!matchesSimple(el, steps[steps.length - 1].part)) return false;
    let cur = el;
    for (let i = steps.length - 2; i >= 0; i -= 1) {
      const needComb = steps[i + 1].comb;
      if (needComb === 'child') {
        cur = cur.parentNode;
        if (!cur || !matchesSimple(cur, steps[i].part)) return false;
      } else {
        cur = cur.parentNode;
        while (cur && !matchesSimple(cur, steps[i].part)) {
          cur = cur.parentNode;
        }
        if (!cur) return false;
      }
    }
    return true;
  }

  function makeText(val) {
    const tn = {
      nodeType: 3,
      parentNode: null,
      _val: String(val ?? ''),
      get textContent() {
        return tn._val;
      },
      set textContent(next) {
        tn._val = String(next ?? '');
      },
    };
    return tn;
  }

  const voidTags = new Set(['BR', 'HR', 'INPUT', 'IMG', 'LINE', 'POLYLINE', 'CIRCLE', 'RECT', 'POLYGON', 'PATH']);

  function parseHtmlInto(parent, html) {
    const src = String(html || '');
    const stack = [parent];
    const tagRe = /<\/?([a-zA-Z0-9-]+)([^>]*)>/g;
    let lastIdx = 0;
    let m;
    while ((m = tagRe.exec(src)) !== null) {
      if (m.index > lastIdx) {
        const txt = decodeEntities(src.slice(lastIdx, m.index));
        if (txt) stack[stack.length - 1].appendChild(makeText(txt));
      }
      lastIdx = tagRe.lastIndex;
      const rawTag = m[0];
      const tagName = m[1].toUpperCase();
      if (rawTag.startsWith('</')) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName === tagName) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = makeEl(tagName);
      const attrs = parseTagAttrs(m[2] || '');
      for (const [k, v] of attrs.entries()) el.setAttribute(k, v);
      stack[stack.length - 1].appendChild(el);
      if (!rawTag.endsWith('/>') && !voidTags.has(tagName)) {
        stack.push(el);
      }
    }
    if (lastIdx < src.length) {
      const tail = decodeEntities(src.slice(lastIdx));
      if (tail) stack[stack.length - 1].appendChild(makeText(tail));
    }
  }

  function serializeNode(node) {
    if (!node) return '';
    if (node.nodeType === 3) {
      return node.textContent.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    const attrs = [];
    for (const [k, v] of node._attrs.entries()) {
      attrs.push(v === '' && (k === 'open' || k === 'disabled' || k === 'hidden') ? k : `${k}="${String(v).replace(/"/g, '&quot;')}"`);
    }
    const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';
    if (voidTags.has(node.tagName)) return `<${tag}${attrStr}>`;
    return `<${tag}${attrStr}>${node.childNodes.map(serializeNode).join('')}</${tag}>`;
  }

  function makeEl(tagName = 'div', id = '') {
    const el = {
      nodeType: 1,
      tagName: String(tagName).toUpperCase(),
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      _attrs: new Map(),
      dataset: {},
      style: {},
      childNodes: [],
      children: [],
      parentNode: null,
      _listeners: new Map(),
      get id() {
        return el._attrs.get('id') || '';
      },
      set id(val) {
        const next = String(val || '');
        if (next) {
          el._attrs.set('id', next);
          idMap.set(next, el);
        } else {
          el._attrs.delete('id');
        }
      },
      get className() {
        return el._attrs.get('class') || '';
      },
      set className(val) {
        el._attrs.set('class', String(val || ''));
      },
      get hidden() {
        return el._attrs.has('hidden');
      },
      set hidden(val) {
        if (val) el._attrs.set('hidden', '');
        else el._attrs.delete('hidden');
      },
      get disabled() {
        return el._attrs.has('disabled');
      },
      set disabled(val) {
        if (val) el._attrs.set('disabled', '');
        else el._attrs.delete('disabled');
      },
      get title() {
        return el._attrs.get('title') || '';
      },
      set title(val) {
        el._attrs.set('title', String(val ?? ''));
      },
      get firstElementChild() {
        return el.children[0] || null;
      },
      get nextElementSibling() {
        if (!el.parentNode) return null;
        const sibs = el.parentNode.children;
        const i = sibs.indexOf(el);
        return i >= 0 ? sibs[i + 1] || null : null;
      },
      get attributes() {
        return [...el._attrs.entries()].map(([name, value]) => ({ name, value }));
      },
      classList: {
        _tokens() {
          return String(el._attrs.get('class') || '').trim().split(/\s+/).filter(Boolean);
        },
        contains(c) {
          return el.classList._tokens().includes(c);
        },
        add(...cs) {
          const s = new Set(el.classList._tokens());
          for (const c of cs) if (c) s.add(c);
          el._attrs.set('class', [...s].join(' '));
        },
        remove(...cs) {
          const rm = new Set(cs);
          el._attrs.set('class', el.classList._tokens().filter((c) => !rm.has(c)).join(' '));
        },
        toggle(c, force) {
          const want = force !== undefined ? Boolean(force) : !el.classList.contains(c);
          if (want) el.classList.add(c);
          else el.classList.remove(c);
          return want;
        },
      },
      setAttribute(k, v) {
        const key = String(k);
        const val = String(v ?? '');
        el._attrs.set(key, val);
        if (key === 'id' && val) idMap.set(val, el);
        if (key.startsWith('data-')) {
          const camel = key.slice(5).replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
          el.dataset[camel] = val;
        }
      },
      getAttribute(k) {
        return el._attrs.has(k) ? el._attrs.get(k) : null;
      },
      removeAttribute(k) {
        el._attrs.delete(k);
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
          delete el.dataset[camel];
        }
      },
      hasAttribute(k) {
        return el._attrs.has(k);
      },
      appendChild(child) {
        if (!child) return child;
        if (child.nodeType === 11) {
          for (const c of [...child.childNodes]) el.appendChild(c);
          return child;
        }
        child.parentNode = el;
        el.childNodes.push(child);
        if (child.nodeType === 1) el.children.push(child);
        return child;
      },
      insertBefore(node, ref) {
        if (!node) return node;
        if (node.nodeType === 11) {
          for (const c of [...node.childNodes]) el.insertBefore(c, ref);
          return node;
        }
        node.remove?.();
        node.parentNode = el;
        if (!ref) {
          el.childNodes.push(node);
          if (node.nodeType === 1) el.children.push(node);
          return node;
        }
        const cnIdx = el.childNodes.indexOf(ref);
        if (cnIdx >= 0) el.childNodes.splice(cnIdx, 0, node);
        else el.childNodes.push(node);
        if (node.nodeType === 1) {
          const chIdx = el.children.indexOf(ref);
          if (chIdx >= 0) el.children.splice(chIdx, 0, node);
          else el.children.push(node);
        }
        return node;
      },
      replaceChild(next, old) {
        const idx = el.childNodes.indexOf(old);
        if (idx >= 0) {
          next.remove?.();
          next.parentNode = el;
          el.childNodes[idx] = next;
          old.parentNode = null;
          el.children = el.childNodes.filter((c) => c.nodeType === 1);
        }
        return old;
      },
      replaceChildren(...nodes) {
        el.childNodes = [];
        el.children = [];
        for (const n of nodes) el.appendChild(n);
      },
      remove() {
        if (!el.parentNode) return;
        const p = el.parentNode;
        p.childNodes = p.childNodes.filter((c) => c !== el);
        p.children = p.children.filter((c) => c !== el);
        el.parentNode = null;
      },
      get textContent() {
        return el.childNodes.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        el.childNodes = [];
        el.children = [];
        const str = String(v ?? '');
        if (str) el.appendChild(makeText(str));
      },
      get innerHTML() {
        return el.childNodes.map(serializeNode).join('');
      },
      set innerHTML(v) {
        el.childNodes = [];
        el.children = [];
        parseHtmlInto(el, v);
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const ch of n.children) {
            if (matchesComplex(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] || null;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchesComplex(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      addEventListener(type, fn) {
        if (!el._listeners.has(type)) el._listeners.set(type, []);
        el._listeners.get(type).push(fn);
      },
      dispatchEvent(evt) {
        const e = evt && typeof evt === 'object' ? evt : { type: String(evt) };
        if (!e.target) e.target = el;
        if (!e.stopPropagation) e.stopPropagation = () => {};
        if (!e.preventDefault) e.preventDefault = () => {};
        let cur = el;
        while (cur) {
          const list = cur._listeners.get(e.type) || [];
          for (const fn of list) fn(e);
          cur = cur.parentNode;
        }
        return e;
      },
      click() {
        el.dispatchEvent({ type: 'click', target: el, stopPropagation() {}, preventDefault() {} });
      },
      focus() {},
      scrollIntoView() {},
    };
    if (id) el.id = id;
    return el;
  }

  const hiddenNullIds = new Set();
  const doc = {
    documentElement: { lang: 'en', classList: { toggle() {}, add() {}, remove() {}, contains: () => false } },
    getElementById(id) {
      if (hiddenNullIds.has(id)) return null;
      if (!idMap.has(id)) {
        const tag = id.startsWith('btn-') || id.endsWith('-toggle') ? 'BUTTON' : 'DIV';
        idMap.set(id, makeEl(tag, id));
      }
      return idMap.get(id);
    },
    createElement(tag) {
      return makeEl(tag);
    },
    createDocumentFragment() {
      const frag = {
        nodeType: 11,
        childNodes: [],
        children: [],
        appendChild(ch) {
          frag.childNodes.push(ch);
          if (ch.nodeType === 1) frag.children.push(ch);
          return ch;
        },
      };
      return frag;
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
  };

  return { doc, makeEl, idMap, hiddenNullIds };
}

test('Static hygiene & collapsible design system invariants: zero Unicode triangles, unified chevronRight + 0deg->90deg, A/B tier parity, 19 infinite CSS blocks, rev 33 aligned', () => {
  const selfRaw = fs.readFileSync(__filename, 'utf8');
  assert.equal(selfRaw.includes('\r'), false, 'collapsible-design-consistency.test.mjs must use strict LF');
  assert.equal(selfRaw.endsWith('\n'), true);
  assert.equal(selfRaw.endsWith('\n\n'), false);
  assert.equal(selfRaw.includes('\u00B7'), false, 'Test file must not contain U+00B7');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const html = readLf(INDEX_HTML_PATH);
  const app = readLf(APP_JS_PATH);
  const css = readLf(THEME_CSS_PATH);
  const mainMjs = readLf(MAIN_MJS_PATH);

  // 1. Backend & frontend aligned: rev 33 & 43 capabilities
  assert.match(mainMjs, /const SERVER_API_REVISION = 33;/);
  assert.match(app, /const EXPECTED_SERVER_API_REVISION = 33;/);
  const capsMatch = mainMjs.match(/const SERVER_CAPABILITIES = \[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch, 'SERVER_CAPABILITIES array must exist');
  const capItems = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(capItems.length, 43, `SERVER_CAPABILITIES must have 43 items, got ${capItems.length}`);

  // 2. Zero U+00B7, zero native dialogs, zero Unicode triangles in index.html / app.js / theme.css
  for (const [name, src] of [
    ['sidecars/threads/index.html', html],
    ['sidecars/threads/app.js', app],
    ['sidecars/threads/theme.css', css],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${name} must contain zero U+00B7 middle dots`);
    assert.equal(UNICODE_TRIANGLE_RE.test(src), false, `${name} must contain zero Unicode triangles`);
  }
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(app), false);

  // 3. Strictly 19 infinite CSS animations and complete :root.pt-anim-paused coverage
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const infSelectors = [];
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let bm;
  while ((bm = blockRe.exec(cssNoComments)) !== null) {
    if (/\binfinite\b/.test(bm[2])) {
      infSelectors.push(bm[1].trim());
    }
  }
  assert.equal(infSelectors.length, 19, `theme.css must preserve strictly 19 infinite rules, got ${infSelectors.length}`);
  const pausedMatch = cssNoComments.match(/(:root\.pt-anim-paused[\s\S]*?)\{([^}]*animation-play-state:\s*paused\s*!important;[^}]*)\}/);
  assert.ok(pausedMatch);
  for (const selGroup of infSelectors) {
    for (const part of selGroup.split(',').map((s) => s.trim()).filter(Boolean)) {
      assert.ok(pausedMatch[1].includes(`:root.pt-anim-paused ${part}`), `Missing :root.pt-anim-paused ${part}`);
    }
  }

  // 4. Preserve ICONS.foldAll / ICONS.unfoldAll polyline geometry & ICONS.chevronRight SVG
  assert.ok(app.includes('<polyline points="7 4 12 9 17 4"/><polyline points="7 20 12 15 17 20"/>'), 'ICONS.foldAll polyline coordinates must stay intact');
  assert.ok(app.includes('<polyline points="7 10 12 5 17 10"/><polyline points="7 14 12 19 17 14"/>'), 'ICONS.unfoldAll polyline coordinates must stay intact');
  assert.ok(app.includes("chevronRight: '<svg class=\"ico ico-sm\" viewBox=\"0 0 24 24\"><polyline points=\"9 18 15 12 9 6\"/></svg>'"));

  // 5. Preserve exact preview-chat-stream-layout selectors + verify .brief-ctx transition added
  for (const sel of [
    '.brief-ctx summary {',
    '.trace-box > summary {',
    '.trace-thought > summary,\n.trace-step > summary {',
  ]) {
    const blk = extractCssRuleBlock(css, sel);
    assert.match(blk, /display:\s*flex;/);
    assert.match(blk, /width:\s*fit-content;/);
    assert.match(blk, /max-width:\s*100%;/);
  }
  assert.match(css, /\.brief-ctx\s*>\s*summary\s*>\s*svg\.ico,\s*\n\.brief-ctx\s*>\s*summary\s*>\s*\.trace-chev\s*\{[\s\S]*?transition:\s*transform 0\.16s var\(--pt-ease\)/);
  assert.match(css, /\.brief-ctx\[open\]\s*>\s*summary\s*>\s*svg\.ico,\s*\n\.brief-ctx\[open\]\s*>\s*summary\s*>\s*\.trace-chev\s*\{\s*transform:\s*rotate\(90deg\);/);
  // Guard against double rotation (parent .trace-chev 90deg + child svg.ico 90deg = 180deg) via descendant selectors
  for (const forbiddenBrief of [
    /\.brief-ctx(?:\[open\])?\s+summary\b[^{]*(?:svg\.ico|\.trace-chev)/,
    /\.brief-ctx(?:\[open\])?[^{]*\bsummary\b(?::hover)?\s+(?:svg\.ico|\.trace-chev)/,
  ]) {
    assert.doesNotMatch(css, forbiddenBrief, `Descendant .brief-ctx selector risks 180deg double rotation: ${forbiddenBrief}`);
  }

  // 6. All collapsible chevrons follow 0deg -> 90deg clockwise rotation with zero -90deg / 180deg / -45deg overrides
  for (const forbidden of [
    /\.tasks-card\.collapsed\s+\.tasks-chev\s*\{[^}]*180deg/,
    /\.decisions-panel\.collapsed\s+\.decisions-chev\s*\{[^}]*-90deg/,
    /\.archived-card\.is-collapsed\s+\.archived-card-toggle\s+\.sec-chev\s*\{[^}]*-90deg/,
    /\.group-block\.collapsed\s+\.group-chev\s*\{[^}]*-90deg/,
    /\.msg-user-quote-card\.is-expanded\s+\.msg-user-quote-chev\s*\{[^}]*180deg/,
    /\.o2-chev:empty\s*\{[^}]*-45deg/,
  ]) {
    assert.doesNotMatch(css, forbidden, `Forbidden legacy chevron rotation found: ${forbidden}`);
  }
  for (const required of [
    /\.tasks-chev\s*\{[\s\S]*?width:\s*14px;[\s\S]*?height:\s*14px;[\s\S]*?transform:\s*rotate\(90deg\);[\s\S]*?transition:\s*transform 0\.16s var\(--pt-ease\)/,
    /\.tasks-card\.collapsed\s+\.tasks-chev\s*\{\s*transform:\s*rotate\(0deg\);/,
    /\.overview-live-card\.is-tasks-collapsed\s+\.tasks-chev,\s*\n\.tasks-hdr\[aria-expanded="false"\]\s+\.tasks-chev\s*\{\s*transform:\s*rotate\(0deg\);/,
    /\.decisions-chev\s*\{[\s\S]*?width:\s*14px;[\s\S]*?height:\s*14px;[\s\S]*?transform:\s*rotate\(90deg\);[\s\S]*?transition:\s*transform 0\.16s var\(--pt-ease\)/,
    /\.decisions-panel\.collapsed\s+\.decisions-chev\s*\{\s*transform:\s*rotate\(0deg\);/,
    /\.archived-card-toggle\s+\.sec-chev\s*\{[\s\S]*?width:\s*14px;[\s\S]*?height:\s*14px;[\s\S]*?transform:\s*rotate\(90deg\);[\s\S]*?transition:\s*transform 0\.16s var\(--pt-ease\)/,
    /\.archived-card\.is-collapsed\s+\.archived-card-toggle\s+\.sec-chev\s*\{\s*transform:\s*rotate\(0deg\);/,
    /\.msg-user-quote-card\.is-expanded\s+\.msg-user-quote-chev\s*\{\s*transform:\s*rotate\(90deg\);/,
    /\.o2-th\.open\s+\.o2-chev,\s*\n\.o2-th\.open\s+\.o2-fold-btn\s+\.o2-chev\s*\{\s*transform:\s*rotate\(90deg\);/,
    /\.pt-inline-chev\s*\{[\s\S]*?transform:\s*rotate\(0deg\);[\s\S]*?transition:\s*transform 0\.16s var\(--pt-ease\)/,
    /\.expand-link\.is-expanded\s+\.pt-inline-chev,\s*\n\.user-toggle\.is-expanded\s+\.pt-inline-chev\s*\{\s*transform:\s*rotate\(90deg\);/,
  ]) {
    assert.match(css, required, `Missing unified rotation CSS rule: ${required}`);
  }

  // 7. Archived Tasks & Archived Threads visual parity + #coord-tasks-ungrouped non-italic count pill
  assert.ok(html.includes('<span class="sec-chev" aria-hidden="true"><svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"/></svg></span>'));
  assert.ok(html.includes('<span id="cnt-coord-tasks-arch-sec" class="pt-ctask-arch-sec-cnt pt-count-pill tabular">0</span>'));
  assert.ok(html.includes('<span id="archived-card-count" class="archived-card-count pt-count-pill tabular">0</span>'));
  assert.ok(html.includes('<span id="archived-card-title">Archived</span>'));

  const archSecToggleBlk = extractCssRuleBlock(css, '.pt-ctask-arch-sec-toggle {');
  const archCardToggleBlk = extractCssRuleBlock(css, '.archived-card-toggle {');
  for (const blk of [archSecToggleBlk, archCardToggleBlk]) {
    assert.match(blk, /padding:\s*2px 6px 2px 2px;/);
    assert.match(blk, /margin-left:\s*-2px;/);
    assert.match(blk, /gap:\s*6px;/);
    assert.match(blk, /font-size:\s*var\(--pt-text-sm\);/);
    assert.match(blk, /font-weight:\s*600;/);
    assert.match(blk, /color:\s*var\(--pt-fg\);/);
  }
  const archSubheadBlk = extractCssRuleBlock(css, '.archived-card-hdr .archived-subhead {');
  assert.match(archSubheadBlk, /font-size:\s*var\(--pt-text-sm\);/);
  assert.match(archSubheadBlk, /font-weight:\s*600;/);
  assert.match(archSubheadBlk, /text-transform:\s*none;/);
  assert.match(archSubheadBlk, /color:\s*var\(--pt-fg\);/);

  const countPillBlk = extractCssRuleBlock(css, '.pt-count-pill,');
  assert.match(countPillBlk, /\.o2-h em/);
  assert.match(countPillBlk, /\.pt-ctask-ungrouped-toggle em/);
  assert.match(countPillBlk, /\.pt-ctask-arch-sec-cnt/);
  assert.match(countPillBlk, /\.archived-card-count/);
  assert.match(countPillBlk, /\.ext-codex-count/);
  assert.match(countPillBlk, /font-style:\s*normal;/);
  assert.match(countPillBlk, /border-radius:\s*var\(--pt-r-pill\);/);
  assert.ok(app.includes('<em class="tabular">${active.length}</em>'), 'Must preserve <em class="tabular"> DOM tag on #o2-threads-section');
  assert.ok(app.includes('<em class="tabular">${ungrouped.length}</em>'), 'Must preserve <em class="tabular"> DOM tag on #coord-tasks-ungrouped');

  // 8. 3-locale I18N symmetry & zero Unicode triangles in userExpand / userCollapse / archivedCardTitle
  const i18nSrc = sliceBetween(app, 'const I18N = {', '\n  let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSrc}\nthis.I18N = I18N;`, i18nCtx);
  assert.equal(i18nCtx.I18N.en.archivedCardTitle, 'Archived');
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const d = i18nCtx.I18N[loc];
    assert.equal(UNICODE_TRIANGLE_RE.test(d.userExpand(42)), false, `${loc}.userExpand must not contain Unicode triangle`);
    assert.equal(UNICODE_TRIANGLE_RE.test(d.userCollapse), false, `${loc}.userCollapse must not contain Unicode triangle`);
    assert.equal(UNICODE_TRIANGLE_RE.test(d.briefExpand), false);
    assert.equal(UNICODE_TRIANGLE_RE.test(d.briefCollapse), false);
    assert.equal(UNICODE_TRIANGLE_RE.test(d.archivedCardTitle), false);
  }
});

test('Runtime A-tier & B-tier rendering, left/right chevron placement, aria-expanded, preserved textContent & non-destructive toggle updates', () => {
  const app = readLf(APP_JS_PATH);
  const { doc, hiddenNullIds } = createMiniDom();

  const i18nSrc = sliceBetween(app, 'const I18N = {', '\n  let curLocale =');
  const iconsSrc = sliceBetween(app, 'const ICONS = {', '\n  // ---------- Application State ----------');
  const escSrc = sliceBetween(app, 'const esc = (s) =>', '\n  const isPanelHidden =');
  const relSrc = sliceBetween(app, 'function relTimeAgo(isoStr) {', '\n  function formatWatchdogPatrolTime(');
  const durSrc = sliceBetween(app, 'function fmtWorkedDuration(sec) {', '\n  function formatModelDisplay(');
  const traceHdrSrc = sliceBetween(app, 'function normalizeActivityText(raw) {', '\n  function formatToolLabel(');
  const mdQuoteSrc = sliceBetween(app, 'function extractFileExtBadge(label, uri) {', '\n  function bindStreamInteractiveElements(');
  const traceBodySrc = sliceBetween(app, 'function renderTraceToolInnerHtml(e) {', '\n  function getCurrentEffectiveSettings(');
  const ctxMetaSrc = sliceBetween(app, 'const CTX_BREAKDOWN_GROUPS_META = [', '\n  function extractThreadContextMetrics(');
  const renderItemsSrc = sliceBetween(app, 'function renderThreadItems(items, scrollForceBottom = false, opts = {}) {', '\n  function autoResizeInput(');

  const ctx = {
    document: doc,
    window: { innerWidth: 420, innerHeight: 720 },
    CSS: { escape: (v) => String(v).replace(/["\\]/g, '\\$&') },
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    JSON,
    RegExp,
    URLSearchParams,
    Promise,
    setTimeout,
    clearTimeout,
    console,
  };
  ctx.globalThis = ctx;

  const stubHeader = `
    let curLocale = 'en';
    const L = () => I18N[curLocale] || I18N.en;
    let activeScopeKey = 'ws:/repo';
    let lastSnap = { scopeKey: 'ws:/repo', currentBranch: 'dev', tasks: [] };
    let sortMode = 'priority';
    let openThreadId = 'thr-001';
    let openThreadObj = { threadId: 'thr-001', localId: 'thr-001', title: 'Test', archived: false };
    let openExternalCodexSessionId = '';
    let briefExpanded = false;
    let tasksCardCollapsed = false;
    let threadsSectionCollapsed = false;
    let archivedThreadsCollapsed = false;
    let ungroupedTasksCollapsed = false;
    let archivedTasksSectionExpanded = true;
    let archivedTasksListLoaded = true;
    let archivedTasksListLoading = false;
    let archivedTasksListError = '';
    let archivedVisibleLimit = 40;
    let archivedFilterMode = 'all';
    let archivedTaskFilter = 'all';
    let archivedSubtab = 'threads';
    let currentTab = 'archived';
    let externalCodexExpanded = false;
    let externalCodexLoaded = true;
    let externalCodexLoading = false;
    let externalCodexError = '';
    let externalCodexSessions = [];
    let externalCodexArchivedSessions = [];
    let externalCodexView = 'active';
    let lastExternalCodexRenderKey = '';
    let lastExternalCodexHeaderKey = '';
    let lastExternalCodexListKey = '';
    let cachedAllTasks = [];
    const cachedTaskDetailByKey = new Map();
    const collapsedTaskIds = new Set();
    const expandedArchivedTaskThreadIds = new Set();
    const taskBusyKeys = new Set();
    const pendingDecisionIds = new Set();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const threadOpenState = new Map();
    const openTraceIds = new Set(['tc1']);
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const expandedUserMsgIds = new Set();
    const expandedUserQuoteKeys = new Set();
    const highlightedUserQuoteKeys = new Set();
    const ctxPopoverExpandedGroups = new Set();
    const elChatStream = document.getElementById('chat-stream');
    const elChatInput = document.getElementById('chat-input');
    function getLocalizedDecisionDisplay(dec) {
      return { title: dec?.title || '', summary: dec?.summary || '', options: dec?.options || [] };
    }
    function isThreadCardOpen(th) { return threadOpenState.has(th.threadId) ? Boolean(threadOpenState.get(th.threadId)) : true; }
    function computeThreadsBulkFoldState() {
      return { mode: 'collapse', hidden: false, hasTargets: true, label: 'Collapse All', tip: 'Collapse All', iconHtml: ICONS.foldAll };
    }
    function getThreadActions() { return []; }
    function getThreadStallInfo() { return { isStalled: false, isSnoozed: false, snoozeLabel: '' }; }
    function formatStepsSummary() { return ''; }
    function getThreadDetailLines() { return { now: '', usage: '' }; }
    function getTaskByIdInSnap() { return null; }
    function addExpandedUserMsgId(id) { expandedUserMsgIds.add(id); }
    function addExpandedUserQuoteKey(k) { expandedUserQuoteKeys.add(k); }
    function saveRenderedUserQuoteMeta() {}
    function buildInlineQuotePreviewInnerHtml() { return ''; }
    function renderTasksProgressRingSvg() { return '<svg class="tasks-ring"></svg>'; }
    function renderSwarmRow(th) { return '<div class="qrow">' + esc(th.title || th.threadId || '') + '</div>'; }
    function renderExternalCodexCard(s) { return '<div class="ext-codex-card">' + esc(s.title || s.sessionId || '') + '</div>'; }
    function formatModelDisplay(m) { return String(m || ''); }
    function getThreadSandboxLabel() { return ''; }
    function getThreadMergeButtonState() { return { visible: false, canClick: false, title: '' }; }
    function supportsBatchArchiveWorktrees() { return false; }
    function supportsCoordinatorTasks() { return true; }
    function supportsCoordinatorTaskDossier() { return true; }
    function supportsExternalCodexSessions() { return true; }
    function supportsExternalCodexArchive() { return true; }
    function supportsThreadAttachments() { return false; }
    function supportsThreadMessageQuotes() { return true; }
    function supportsCompactStatePayload() { return false; }
    function resolveBoardGroupMode() { return 'grouped'; }
    function getActiveSnapTasks(s) { return Array.isArray(s?.tasks) ? s.tasks : []; }
    function getTaskLocalDisplayId(tk) { return tk.localId || tk.taskKey || 'tsk-001'; }
    function getTaskStatusBadgeInfo(st) { return { cls: 'is-active', label: String(st || 'active') }; }
    function renderTaskIssueRefHtml() { return ''; }
    function getActiveMainWorkerConvId() { return ''; }
    function relTime() { return '1m'; }
    function cleanGoalSnippet() { return ''; }
    function computeInlineSubtitle() { return ''; }
    function renderThreadUsageRow() { return ''; }
    function getCoordTaskStatusInfo(st) { return { cls: 'is-active', label: String(st || 'active') }; }
    function formatCoordTaskIssueRef() { return ''; }
    function buildCoordTaskDocPillsHtml() { return ''; }
    function renderCoordTaskControlsHtml() { return ''; }
    function getArchivableWorktreeThreads() { return []; }
    function buildTaskDetailCacheStamp() { return 's1'; }
    function buildArchivedRenderKey() { return 'ak1'; }
    function scheduleExpandedTaskDetailsRefresh() {}
    function loadCoordTaskDetail() {}
    function bindOverviewEvents() {}
    function bindStreamInteractiveElements() {}
    function hydrateTraceBox() {}
    function hideSelectionQuotePopover() {}
    function isThreadHeaderRunning() { return false; }
    function isThreadWaiting() { return false; }
    function isThreadPendingConfirmation() { return false; }
    function isThreadPendingReview() { return false; }
    function resolveThreadDisplayId(th) { return th.localId || th.threadId || ''; }
    function getThreadTimeInfo() { return { text: '1m', iso: '' }; }
    function renderSegmentedMbar() { return ''; }
    function getHostConvId() { return ''; }
    function autoResizeInput() {}
    function updateChatStickyState() {}
    function scrollToBottom() {}
    function refreshRelativeTimeElements() {}
    function hasPendingCleanupWorktree() { return false; }
    function filterArchivedThreads(list) { return list; }
    function syncArchivedTaskFilterSelect() {}
    function syncArchivedSubtabs() {}
    function renderArchivedFilterBar() {}
  `;

  const fns = [
    extractBalancedFn(app, 'renderDecisionsPanelHtml'),
    extractBalancedFn(app, 'resolveOverviewLiveStatus'),
    extractBalancedFn(app, 'renderRunningCard'),
    extractBalancedFn(app, 'renderOverviewLiveHeader'),
    extractBalancedFn(app, 'renderTasksCard'),
    extractBalancedFn(app, 'renderOverviewLiveCard'),
    extractBalancedFn(app, 'renderO2ThreadCard'),
    extractBalancedFn(app, 'renderCoordTaskCardHtml'),
    extractBalancedFn(app, 'renderCoordTasksGroupedHtml'),
    extractBalancedFn(app, 'renderO2ThreadsSection'),
    extractBalancedFn(app, 'renderArchivedTasksSection'),
    extractBalancedFn(app, 'bindCoordinatorTasksEvents'),
    extractBalancedFn(app, 'syncArchivedThreadsCollapsedUi'),
    extractBalancedFn(app, 'setArchivedThreadsCollapsed'),
    extractBalancedFn(app, 'syncArchivedFilterBar'),
    extractBalancedFn(app, 'bindArchivedFilterEvents'),
    extractBalancedFn(app, 'renderArchivedPane'),
    extractBalancedFn(app, 'renderExternalCodexSection'),
    extractBalancedFn(app, 'buildUserMessageBubbleHtml'),
    extractBalancedFn(app, 'renderTraceEntriesHtml'),
    extractBalancedFn(app, 'resolveCtxBreakdownMeta'),
    extractBalancedFn(app, 'buildThreadContextPopoverHtml'),
  ].join('\n\n');

  const script = `
    ${i18nSrc}
    ${iconsSrc}
    ${escSrc}
    ${relSrc}
    ${durSrc}
    ${traceHdrSrc}
    ${mdQuoteSrc}
    ${traceBodySrc}
    ${ctxMetaSrc}
    ${stubHeader}
    ${fns}
    ${renderItemsSrc}
    this.__api = {
      I18N,
      ICONS,
      setLocale: (loc) => { curLocale = loc; },
      setAllTasks: (t) => { cachedAllTasks = t; },
      setArchivedSubtab: (tab) => { archivedSubtab = tab; },
      setExtSessions: (list) => { externalCodexSessions = list; },
      renderDecisionsPanelHtml,
      renderOverviewLiveHeader,
      renderTasksCard,
      renderOverviewLiveCard,
      renderO2ThreadCard,
      renderCoordTasksGroupedHtml,
      renderO2ThreadsSection,
      renderArchivedTasksSection,
      bindCoordinatorTasksEvents,
      renderArchivedPane,
      renderExternalCodexSection,
      renderThreadItems,
      buildThreadContextPopoverHtml,
    };
  `;
  vm.runInNewContext(script, ctx);
  const api = ctx.__api;

  const normChevProbe = doc.createElement('div');
  normChevProbe.innerHTML = api.ICONS.chevronRight;
  const EXPECTED_CHEV_HTML = normChevProbe.innerHTML;
  const probedPoly = normChevProbe.querySelector('svg.ico.ico-sm polyline');
  assert.ok(probedPoly && probedPoly.getAttribute('points') === '9 18 15 12 9 6');

  // 1. #decisions-panel: left-placed .decisions-chev with ICONS.chevronRight
  const decBox = doc.createElement('div');
  decBox.innerHTML = api.renderDecisionsPanelHtml([
    { id: 'd1', threadId: 'thr-1', title: 'Merge?', actions: [{ id: 'a1', label: 'Yes' }] },
  ]);
  const decHdr = decBox.querySelector('.decisions-hdr');
  assert.ok(decHdr);
  assert.equal(decHdr.children[0].classList.contains('decisions-chev'), true, '.decisions-chev must be leftmost child');
  assert.equal(decHdr.children[0].innerHTML, EXPECTED_CHEV_HTML);

  // 2. #o2-threads-section + .pt-ctask-card + #coord-tasks-ungrouped + .pt-ctask-arch-sub
  const task1 = { taskKey: 'tsk-001', localId: 'tsk-001', title: 'Task 1', status: 'active', counts: { active: 1, archived: 1 } };
  const thr1 = { threadId: 'pt-1', localId: 'thr-001', title: 'Thread 1', taskId: 'tsk-001', bucket: 'working', status: 'running' };
  const thr2 = { threadId: 'pt-2', localId: 'thr-002', title: 'Ungrouped', taskId: '', bucket: 'idle', status: 'idle' };
  const secWrap = doc.createElement('div');
  secWrap.innerHTML = api.renderO2ThreadsSection([], [], [thr2], [thr1, thr2], new Set(), {
    snap: { scopeKey: 'ws:/repo', tasks: [task1] },
  });
  const threadsToggle = secWrap.querySelector('#btn-threads-toggle');
  assert.equal(threadsToggle.children[0].classList.contains('o2-h-chev'), true);
  assert.equal(threadsToggle.children[0].innerHTML, EXPECTED_CHEV_HTML);
  assert.ok(threadsToggle.querySelector('em.tabular'));
  const ungroupedToggle = secWrap.querySelector('.pt-ctask-ungrouped-toggle');
  assert.equal(ungroupedToggle.children[0].classList.contains('pt-ctask-chev'), true);
  assert.equal(ungroupedToggle.children[0].innerHTML, EXPECTED_CHEV_HTML);
  assert.ok(ungroupedToggle.querySelector('em.tabular'));
  const taskArchBtn = secWrap.querySelector('.pt-ctask-arch-toggle[data-action="coord-task-arch-toggle"]');
  assert.equal(taskArchBtn.children[0].classList.contains('pt-ctask-chev'), true);
  assert.equal(taskArchBtn.children[0].innerHTML, EXPECTED_CHEV_HTML);
  const cardFoldChev = secWrap.querySelector('.o2-th .o2-fold-btn .o2-chev');
  assert.equal(cardFoldChev.innerHTML, EXPECTED_CHEV_HTML);

  // 3. #archived-tasks-section child button: left ICONS.chevronRight + aria-expanded + exact textContent
  const archSecEl = doc.getElementById('archived-tasks-section');
  archSecEl.innerHTML = '<div class="pt-ctask-arch-sec-hdr"><button type="button" id="coord-tasks-arch-sec-toggle" class="pt-ctask-arch-sec-toggle" data-action="coord-arch-tasks-toggle" aria-expanded="false"><span class="pt-ctask-chev"></span><span id="lbl-coord-tasks-arch-sec">Archived Tasks</span><span id="cnt-coord-tasks-arch-sec" class="pt-ctask-arch-sec-cnt pt-count-pill tabular">0</span></button></div><div id="coord-tasks-arch-sec-body" class="pt-ctask-arch-sec-body"></div>';
  api.bindCoordinatorTasksEvents(doc);
  api.setAllTasks([
    { taskKey: 'tsk-099', localId: 'tsk-099', title: 'Old Task', status: 'archived', counts: { archived: 1, total: 1 } },
  ]);
  api.renderArchivedTasksSection({ scopeKey: 'ws:/repo', archivedTasksCount: 1 });
  const archSecBody = doc.getElementById('coord-tasks-arch-sec-body');
  const archThreadsBtn = archSecBody.querySelector('button[data-action="coord-arch-task-threads"]');
  assert.ok(archThreadsBtn);
  assert.equal(archThreadsBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(archThreadsBtn.children[0].classList.contains('pt-ctask-chev'), true);
  assert.equal(archThreadsBtn.children[0].innerHTML, EXPECTED_CHEV_HTML);
  assert.equal(archThreadsBtn.textContent, api.I18N.en.coordTaskArchToggleLabel(1));
  archThreadsBtn.click();
  const archThreadsBtnOpen = doc.getElementById('coord-tasks-arch-sec-body').querySelector('button[data-action="coord-arch-task-threads"]');
  assert.equal(archThreadsBtnOpen.getAttribute('aria-expanded'), 'true');
  assert.equal(archThreadsBtnOpen.closest('.pt-ctask-arch-task-item').classList.contains('collapsed'), false);

  // 4. Fallback #archived-card & #external-codex-section
  hiddenNullIds.add('archived-card');
  api.renderArchivedPane([{ threadId: 'pt-arch-1', title: 'Arch', archived: true }], 1, { scopeKey: 'ws:/repo', archivedCount: 1 });
  const archList = doc.getElementById('archived-list');
  const fbToggle = archList.querySelector('#btn-archived-threads-toggle');
  assert.ok(fbToggle);
  assert.equal(fbToggle.querySelector('.sec-chev').innerHTML, EXPECTED_CHEV_HTML);
  assert.equal(UNICODE_TRIANGLE_RE.test(archList.innerHTML), false);
  assert.equal(archList.querySelector('#archived-card-title').textContent, 'Archived');
  assert.ok(archList.querySelector('#archived-card-count').classList.contains('pt-count-pill'));

  api.setArchivedSubtab('external_codex');
  api.setExtSessions([{ sessionId: 'ext-1', title: 'Ext' }]);
  api.renderExternalCodexSection({ scopeKey: 'ws:/repo', scopeKind: 'workspace', hasGitRepo: true });
  const extSec = doc.getElementById('external-codex-section');
  assert.equal(extSec.querySelector('.ext-codex-toggle-chev').innerHTML, EXPECTED_CHEV_HTML);
  assert.ok(extSec.querySelector('.ext-codex-count').classList.contains('pt-count-pill'));

  // 5. #tasks-progress-card & unified .overview-live-hdr use ICONS.chevronRight (not chevronUp) & aria-expanded; running-only stays static without chevron
  const tasksHtml = api.renderTasksCard([], [{ threadId: 't1', title: 'Done', bucket: 'idle' }], 0, 1);
  const tasksWrap = doc.createElement('div');
  tasksWrap.innerHTML = tasksHtml;
  const tasksHdr = tasksWrap.querySelector('.tasks-hdr');
  assert.equal(tasksHdr.getAttribute('aria-expanded'), 'true');
  assert.equal(tasksHdr.querySelector('.tasks-chev').innerHTML, EXPECTED_CHEV_HTML);

  const liveRunOnlyWrap = doc.createElement('div');
  liveRunOnlyWrap.innerHTML = api.renderOverviewLiveCard([{ threadId: 't-run', title: 'Run', bucket: 'working' }], [], [], 1);
  const liveRunHdr = liveRunOnlyWrap.querySelector('.overview-live-hdr');
  assert.ok(liveRunHdr);
  assert.equal(liveRunHdr.classList.contains('is-static'), true);
  assert.equal(liveRunHdr.getAttribute('aria-expanded'), null);
  assert.equal(liveRunHdr.querySelector('.tasks-chev'), null);

  const liveBothWrap = doc.createElement('div');
  liveBothWrap.innerHTML = api.renderOverviewLiveCard(
    [{ threadId: 't-run', title: 'Run', bucket: 'working' }],
    [],
    [{ threadId: 't-done', title: 'Done', bucket: 'idle' }],
    2,
  );
  const liveBothHdr = liveBothWrap.querySelector('.overview-live-hdr');
  assert.ok(liveBothHdr);
  assert.equal(liveBothHdr.getAttribute('aria-expanded'), 'true');
  assert.equal(liveBothHdr.querySelector('.tasks-chev').innerHTML, EXPECTED_CHEV_HTML);

  // 6. View B chat stream: #btn-toggle-brief, .brief-ctx, .user-toggle, .msg-user-quote-card, .task-banner, .trace-box, .trace-thought, .trace-step
  const stream = doc.getElementById('chat-stream');
  const longText = Array.from({ length: 24 }, (_, i) => `Line ${i + 1}`).join('\n');
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    api.setLocale(loc);
    api.renderThreadItems([
      { id: 'b1', kind: 'task_brief', taskText: longText, contextText: 'Inherited rules' },
      { id: 'u1', kind: 'user', text: longText, quotes: [{ label: 'Quote', text: 'A'.repeat(160) }] },
      { id: 'tr1', kind: 'task_result', title: 'Done', output: 'OK' },
      {
        id: 'tc1',
        kind: 'trace',
        durationSec: 5,
        entries: [
          { kind: 'thought', durationSec: 2, text: 'Thinking' },
          { kind: 'tool', category: 'cmd', target: 'git status', outputPreview: 'clean' },
        ],
      },
    ]);

    assert.equal(UNICODE_TRIANGLE_RE.test(stream.innerHTML), false, `${loc} stream must have zero Unicode triangles`);

    const briefBtn = stream.querySelector('#btn-toggle-brief');
    assert.ok(briefBtn);
    assert.equal(briefBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(briefBtn.querySelector('.pt-inline-chev').innerHTML, EXPECTED_CHEV_HTML);
    assert.equal(briefBtn.querySelector('.expand-link-lbl').textContent, api.I18N[loc].briefExpand);
    briefBtn.click();
    assert.equal(briefBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(briefBtn.classList.contains('is-expanded'), true);
    assert.equal(briefBtn.querySelector('.expand-link-lbl').textContent, api.I18N[loc].briefCollapse);
    assert.equal(briefBtn.querySelector('.pt-inline-chev').innerHTML, EXPECTED_CHEV_HTML, 'brief toggle must preserve SVG chevron');
    briefBtn.click();
    assert.equal(briefBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(briefBtn.querySelector('.pt-inline-chev').innerHTML, EXPECTED_CHEV_HTML);

    const briefCtxSum = stream.querySelector('.brief-ctx > summary');
    assert.equal(briefCtxSum.children[1].classList.contains('trace-chev'), true, '.brief-ctx chevron must be right-placed');
    assert.equal(briefCtxSum.children[1].innerHTML, EXPECTED_CHEV_HTML);

    const userBtn = stream.querySelector('.user-toggle');
    assert.ok(userBtn);
    assert.equal(userBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(userBtn.querySelector('.pt-inline-chev').innerHTML, EXPECTED_CHEV_HTML);
    assert.equal(userBtn.querySelector('.user-toggle-lbl').textContent, api.I18N[loc].userExpand(24));
    userBtn.click();
    assert.equal(userBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(userBtn.classList.contains('is-expanded'), true);
    assert.equal(userBtn.querySelector('.user-toggle-lbl').textContent, api.I18N[loc].userCollapse);
    assert.equal(userBtn.querySelector('.pt-inline-chev').innerHTML, EXPECTED_CHEV_HTML, 'user toggle must preserve SVG chevron');
    userBtn.click();
    assert.equal(userBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(userBtn.querySelector('.pt-inline-chev').innerHTML, EXPECTED_CHEV_HTML);

    assert.equal(stream.querySelector('.msg-user-quote-card .msg-user-quote-chev').innerHTML, EXPECTED_CHEV_HTML);
    assert.equal(stream.querySelector('.task-banner .trace-chev').innerHTML, EXPECTED_CHEV_HTML);
    assert.equal(stream.querySelector('.trace-box > summary > .trace-chev').innerHTML, EXPECTED_CHEV_HTML);
    assert.equal(stream.querySelector('.trace-thought > summary > .trace-chev').innerHTML, EXPECTED_CHEV_HTML);
    assert.equal(stream.querySelector('.trace-step > summary > .trace-chev').innerHTML, EXPECTED_CHEV_HTML);
  }

  // 7. #pt-ctx-popover .pt-ctx-row-btn
  api.setLocale('en');
  const ctxHtml = api.buildThreadContextPopoverHtml(
    {
      context: { usedTokens: 1000, maxTokens: 10000, percent: 10 },
      breakdown: {
        supported: true,
        totalTokens: 1000,
        groups: [{ key: 'tools', numTokens: 500, children: [{ name: 'read_file', numTokens: 500 }] }],
      },
    },
    null,
    { pinned: true },
  );
  const ctxWrap = doc.createElement('div');
  ctxWrap.innerHTML = ctxHtml;
  const ctxBtn = ctxWrap.querySelector('.pt-ctx-row-btn');
  assert.ok(ctxBtn);
  assert.equal(ctxBtn.querySelector('.pt-ctx-chev').innerHTML, EXPECTED_CHEV_HTML);
});

test('Plan A unified overview card preserves apt.tasksCollapsed persistence and fallback safety', () => {
  const app = readLf(APP_JS_PATH);
  const css = readLf(THEME_CSS_PATH);
  const prefSlice = sliceBetween(app, "  const TASKS_CARD_COLLAPSED_STORAGE_KEY = 'apt.tasksCollapsed';", '\n  let threadsSectionCollapsed =');
  const store = new Map();
  let throwOnAccess = false;
  const ctx = vm.createContext({
    getSafeLocalStorage: () => {
      if (throwOnAccess) throw new Error('SecurityError');
      return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
      };
    },
  });
  vm.runInContext(
    `${prefSlice}\nthis.readTasksCardCollapsedPref = readTasksCardCollapsedPref;\nthis.writeTasksCardCollapsedPref = writeTasksCardCollapsedPref;\nthis.getInitCollapsed = () => tasksCardCollapsed;`,
    ctx,
  );
  assert.equal(ctx.getInitCollapsed(), true, 'apt.tasksCollapsed defaults to collapsed');
  assert.equal(ctx.writeTasksCardCollapsedPref(false), true);
  assert.equal(store.get('apt.tasksCollapsed'), '0');
  assert.equal(ctx.readTasksCardCollapsedPref(), false);
  assert.equal(ctx.writeTasksCardCollapsedPref(true), true);
  assert.equal(store.get('apt.tasksCollapsed'), '1');
  assert.equal(ctx.readTasksCardCollapsedPref(), true);
  store.set('apt.tasksCollapsed', 'false');
  assert.equal(ctx.readTasksCardCollapsedPref(), false);
  throwOnAccess = true;
  assert.equal(ctx.readTasksCardCollapsedPref(), true);
  assert.equal(ctx.writeTasksCardCollapsedPref(false), false);

  const overviewCardBlk = extractCssRuleBlock(css, '.overview-live-card {');
  assert.equal(/\boverflow\s*:\s*hidden\b/i.test(overviewCardBlk), false);
});
