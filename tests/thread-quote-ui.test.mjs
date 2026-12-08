import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(REPO_ROOT, 'sidecars/threads/app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars/threads/theme.css');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars/threads/index.html');
const TEST_SELF_PATH = fileURLToPath(import.meta.url);

function extractBalancedFn(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `Expected function ${fnName} in app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Expected body for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = bodyStart; i < source.length; i += 1) {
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
    if (inSingle) {
      if (!escaped && ch === "'") inSingle = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (inDouble) {
      if (!escaped && ch === '"') inDouble = false;
      escaped = !escaped && ch === '\\';
      continue;
    }
    if (inTemplate) {
      if (!escaped && ch === '`') inTemplate = false;
      escaped = !escaped && ch === '\\';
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
      escaped = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      escaped = false;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      escaped = false;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.notEqual(s, -1, `Expected start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.notEqual(e, -1, `Expected end marker: ${endMarker}`);
  return src.slice(s, e);
}

function createQuoteDom() {
  const elementsById = new Map();
  const docListeners = [];
  const winListeners = [];

  class MiniClassList {
    constructor(owner) {
      this.owner = owner;
      this.set = new Set();
    }
    syncFrom(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    syncTo() {
      this.owner._className = [...this.set].join(' ');
    }
    add(...names) {
      for (const n of names) if (n) this.set.add(n);
      this.syncTo();
    }
    remove(...names) {
      for (const n of names) this.set.delete(n);
      this.syncTo();
    }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force);
      if (next) this.set.add(name);
      else this.set.delete(name);
      this.syncTo();
      return next;
    }
    contains(name) {
      return this.set.has(name);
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

  function matchesSingleSelector(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    const trimmed = sel.trim();
    if (!trimmed) return false;
    let rest = trimmed;
    const attrHits = [];
    rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:="([^"]*)")?\]/g, (_, attr, val) => {
      attrHits.push({ attr, val });
      return '';
    });
    const idHits = [];
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, idVal) => {
      idHits.push(idVal);
      return '';
    });
    const clsHits = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      clsHits.push(cls);
      return '';
    });
    const tag = rest.trim().toUpperCase();
    if (tag && el.tagName !== tag) return false;
    for (const idVal of idHits) if (el.id !== idVal) return false;
    for (const cls of clsHits) if (!el.classList.contains(cls)) return false;
    for (const { attr, val } of attrHits) {
      const actual = el.getAttribute(attr);
      if (actual === null) return false;
      if (val !== undefined && actual !== val) return false;
    }
    return true;
  }

  function matchesSelector(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    return String(sel)
      .split(',')
      .some((part) => matchesSingleSelector(el, part));
  }

  function parseHtmlIntoChildren(parent, html) {
    const src = String(html || '');
    const voidTags = new Set(['BR', 'HR', 'INPUT', 'IMG', 'LINE', 'POLYLINE', 'CIRCLE', 'RECT', 'POLYGON', 'PATH']);
    const stack = [parent];
    const tagRe = /<\/?([a-zA-Z0-9-]+)([^>]*)>/g;
    let lastIdx = 0;
    let match;
    while ((match = tagRe.exec(src)) !== null) {
      if (match.index > lastIdx) {
        const textVal = decodeEntities(src.slice(lastIdx, match.index));
        if (textVal) {
          stack[stack.length - 1].appendChild(makeTextNode(textVal));
        }
      }
      lastIdx = tagRe.lastIndex;
      const rawTag = match[0];
      const tagName = match[1].toUpperCase();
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
      const attrStr = match[2] || '';
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const k = am[1];
        const v = am[2] !== undefined ? decodeEntities(am[2]) : '';
        el.setAttribute(k, v);
      }
      stack[stack.length - 1].appendChild(el);
      if (!rawTag.endsWith('/>') && !voidTags.has(tagName)) {
        stack.push(el);
      }
    }
    if (lastIdx < src.length) {
      const tailText = decodeEntities(src.slice(lastIdx));
      if (tailText) {
        stack[stack.length - 1].appendChild(makeTextNode(tailText));
      }
    }
  }

  function makeTextNode(val) {
    let curVal = String(val ?? '');
    const tn = {
      nodeType: 3,
      parentNode: null,
      get nodeValue() {
        return curVal;
      },
      set nodeValue(next) {
        curVal = String(next ?? '');
      },
      get textContent() {
        return curVal;
      },
      set textContent(next) {
        curVal = String(next ?? '');
      },
      get length() {
        return curVal.length;
      },
      remove() {
        if (!tn.parentNode) return;
        const p = tn.parentNode;
        p.childNodes = p.childNodes.filter((c) => c !== tn);
        p._htmlDirty = true;
        tn.parentNode = null;
      },
    };
    return tn;
  }

  function makeFragment() {
    const frag = {
      nodeType: 11,
      childNodes: [],
      children: [],
      appendChild(child) {
        if (!child) return child;
        child.parentNode = frag;
        frag.childNodes.push(child);
        if (child.nodeType === 1) frag.children.push(child);
        return child;
      },
      get textContent() {
        return frag.childNodes.map((c) => c.textContent).join('');
      },
    };
    return frag;
  }

  function escapeAttr(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function escapeText(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  const voidTags = new Set(['BR', 'HR', 'INPUT', 'IMG', 'LINE', 'POLYLINE', 'CIRCLE', 'RECT', 'POLYGON', 'PATH']);

  function serializeNode(node) {
    if (!node) return '';
    if (node.nodeType === 3) return escapeText(node.nodeValue ?? node.textContent ?? '');
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    const attrs = [];
    for (const [k, v] of node._attrsMap.entries()) {
      attrs.push(v === '' && (k === 'open' || k === 'disabled' || k === 'hidden') ? k : `${k}="${escapeAttr(v)}"`);
    }
    const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';
    if (voidTags.has(node.tagName)) {
      return `<${tag}${attrStr}>`;
    }
    const inner = node.childNodes.map(serializeNode).join('');
    return `<${tag}${attrStr}>${inner}</${tag}>`;
  }

  function makeEl(tagName = 'DIV', idVal = '') {
    let innerHtmlValue = '';
    const attrs = new Map();
    const listeners = [];
    const el = {
      nodeType: 1,
      tagName: String(tagName || 'DIV').toUpperCase(),
      _id: '',
      _className: '',
      _attrsMap: attrs,
      _htmlDirty: false,
      childNodes: [],
      children: [],
      parentNode: null,
      hidden: false,
      disabled: false,
      value: '',
      title: '',
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 500,
      style: {},
      _rect: { left: 120, right: 320, top: 240, bottom: 264, width: 200, height: 24 },
      _scrollIntoViewCalls: [],
      classList: null,
      dataset: null,
      innerHtmlWriteCount: 0,
      get isContentEditable() {
        return attrs.get('contenteditable') === 'true';
      },
      get id() {
        return el._id;
      },
      set id(v) {
        const next = String(v || '');
        if (el._id && el._id !== next && elementsById.get(el._id) === el) {
          elementsById.delete(el._id);
        }
        el._id = next;
        if (next) {
          attrs.set('id', next);
          elementsById.set(next, el);
        } else {
          attrs.delete('id');
        }
      },
      get className() {
        return el._className;
      },
      set className(v) {
        el._className = String(v || '');
        el.classList.syncFrom(el._className);
        attrs.set('class', el._className);
      },
      get firstElementChild() {
        return el.children[0] || null;
      },
      get nextElementSibling() {
        if (!el.parentNode) return null;
        const sibs = el.parentNode.children;
        const idx = sibs.indexOf(el);
        return idx >= 0 && idx + 1 < sibs.length ? sibs[idx + 1] : null;
      },
      get textContent() {
        return el.childNodes.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        el.childNodes = [];
        el.children = [];
        innerHtmlValue = '';
        el._htmlDirty = false;
        if (v !== '' && v !== null && v !== undefined) {
          el.appendChild(makeTextNode(String(v)));
        }
      },
      get innerHTML() {
        if (!el._htmlDirty && innerHtmlValue) return innerHtmlValue;
        return el.childNodes.map(serializeNode).join('');
      },
      set innerHTML(v) {
        el.innerHtmlWriteCount += 1;
        innerHtmlValue = String(v || '');
        el._htmlDirty = false;
        el.childNodes = [];
        el.children = [];
        if (innerHtmlValue) {
          parseHtmlIntoChildren(el, innerHtmlValue);
        }
      },
      setAttribute(k, v) {
        const key = String(k);
        const val = String(v);
        attrs.set(key, val);
        if (key === 'id') el.id = val;
        if (key === 'class') el.className = val;
      },
      getAttribute(k) {
        return attrs.has(String(k)) ? attrs.get(String(k)) : null;
      },
      removeAttribute(k) {
        attrs.delete(String(k));
      },
      matches(sel) {
        return matchesSelector(el, sel);
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (cur.nodeType === 1 && matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      appendChild(child) {
        if (!child) return child;
        if (child.nodeType === 11) {
          for (const sub of [...child.childNodes]) {
            el.appendChild(sub);
          }
          return child;
        }
        child.parentNode = el;
        el.childNodes.push(child);
        if (child.nodeType === 1) el.children.push(child);
        el._htmlDirty = true;
        return child;
      },
      insertBefore(node, refNode) {
        if (!refNode) return el.appendChild(node);
        if (node.nodeType === 11) {
          for (const sub of [...node.childNodes]) {
            el.insertBefore(sub, refNode);
          }
          return node;
        }
        const cIdx = el.childNodes.indexOf(refNode);
        if (cIdx === -1) return el.appendChild(node);
        node.parentNode = el;
        el.childNodes.splice(cIdx, 0, node);
        if (node.nodeType === 1) {
          const eIdx = el.children.indexOf(refNode);
          if (eIdx === -1) el.children.push(node);
          else el.children.splice(eIdx, 0, node);
        }
        el._htmlDirty = true;
        return node;
      },
      replaceChild(newNode, oldNode) {
        const idx = el.childNodes.indexOf(oldNode);
        if (idx === -1) return el.appendChild(newNode);
        newNode.parentNode = el;
        oldNode.parentNode = null;
        el.childNodes[idx] = newNode;
        const eIdx = el.children.indexOf(oldNode);
        if (eIdx !== -1) el.children[eIdx] = newNode;
        el._htmlDirty = true;
        return oldNode;
      },
      replaceChildren(...nodes) {
        el.childNodes = [];
        el.children = [];
        el._htmlDirty = true;
        for (const n of nodes) el.appendChild(n);
      },
      remove() {
        if (!el.parentNode) return;
        const p = el.parentNode;
        p.childNodes = p.childNodes.filter((c) => c !== el);
        p.children = p.children.filter((c) => c !== el);
        p._htmlDirty = true;
        el.parentNode = null;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (cur) => {
          for (const ch of cur.children) {
            if (matchesSelector(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(el);
        return out;
      },
      getBoundingClientRect() {
        return { ...el._rect };
      },
      scrollIntoView(opts) {
        el._scrollIntoViewCalls.push(opts || true);
      },
      focus() {
        doc.activeElement = el;
      },
      addEventListener(type, fn, opts = false) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
        listeners.push({ type, fn, capture });
      },
      dispatchEvent(evt) {
        const e = {
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() {
            e.defaultPrevented = true;
          },
          stopPropagation() {
            e.propagationStopped = true;
          },
          target: el,
          ...evt,
        };
        for (const entry of listeners) {
          if (entry.type === e.type) entry.fn(e);
        }
        return e;
      },
    };
    el.classList = new MiniClassList(el);
    el.dataset = new Proxy(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          const k = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          return attrs.has(k) ? attrs.get(k) : undefined;
        },
        set(_t, prop, val) {
          if (typeof prop !== 'string') return true;
          const k = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          attrs.set(k, String(val));
          return true;
        },
        deleteProperty(_t, prop) {
          if (typeof prop !== 'string') return true;
          const k = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          attrs.delete(k);
          return true;
        },
      },
    );
    if (idVal) el.id = idVal;
    return el;
  }

  const getEl = (id) => {
    if (!elementsById.has(id)) elementsById.set(id, makeEl('DIV', id));
    return elementsById.get(id);
  };

  function makeRange() {
    const r = {
      START_TO_START: 0,
      START_TO_END: 1,
      END_TO_END: 2,
      END_TO_START: 3,
      startContainer: null,
      startOffset: 0,
      endContainer: null,
      endOffset: 0,
      get collapsed() {
        return r.startContainer === r.endContainer && r.startOffset === r.endOffset;
      },
      setStart(node, offset) {
        r.startContainer = node;
        r.startOffset = Number(offset) || 0;
      },
      setEnd(node, offset) {
        r.endContainer = node;
        r.endOffset = Number(offset) || 0;
      },
      setStartBefore(node) {
        const p = node?.parentNode;
        if (!p) return;
        const idx = p.childNodes.indexOf(node);
        r.setStart(p, Math.max(0, idx));
      },
      setStartAfter(node) {
        const p = node?.parentNode;
        if (!p) return;
        const idx = p.childNodes.indexOf(node);
        r.setStart(p, idx >= 0 ? idx + 1 : p.childNodes.length);
      },
      collapse(toStart = false) {
        if (toStart) {
          r.endContainer = r.startContainer;
          r.endOffset = r.startOffset;
        } else {
          r.startContainer = r.endContainer;
          r.startOffset = r.endOffset;
        }
      },
      selectNodeContents(node) {
        r.startContainer = node;
        r.startOffset = 0;
        r.endContainer = node;
        r.endOffset = node.nodeType === 3 ? (node.nodeValue || '').length : node.childNodes.length;
      },
      cloneRange() {
        const copy = makeRange();
        copy.startContainer = r.startContainer;
        copy.startOffset = r.startOffset;
        copy.endContainer = r.endContainer;
        copy.endOffset = r.endOffset;
        return copy;
      },
      deleteContents() {
        if (r.collapsed || !r.startContainer) return;
        if (r.startContainer === r.endContainer && r.startContainer.nodeType === 3) {
          const v = r.startContainer.nodeValue || '';
          r.startContainer.nodeValue = v.slice(0, r.startOffset) + v.slice(r.endOffset);
          r.endOffset = r.startOffset;
        }
      },
      insertNode(node) {
        const c = r.startContainer;
        if (!c || !node) return;
        if (c.nodeType === 3 && c.parentNode) {
          const v = c.nodeValue || '';
          const head = v.slice(0, r.startOffset);
          const tail = v.slice(r.startOffset);
          c.nodeValue = head;
          const p = c.parentNode;
          const nextSib = p.childNodes[p.childNodes.indexOf(c) + 1] || null;
          p.insertBefore(node, nextSib);
          if (tail) {
            p.insertBefore(makeTextNode(tail), node.parentNode?.childNodes?.[p.childNodes.indexOf(node) + 1] || null);
          }
        } else if (c.nodeType === 1) {
          const ref = c.childNodes[r.startOffset] || null;
          c.insertBefore(node, ref);
        }
      },
    };
    return r;
  }

  let customSelectionOverride = null;
  const activeRanges = [];
  const defaultSelection = {
    get rangeCount() {
      return activeRanges.length;
    },
    get isCollapsed() {
      return !activeRanges.length || Boolean(activeRanges[0]?.collapsed);
    },
    get anchorNode() {
      return activeRanges[0]?.startContainer || null;
    },
    get anchorOffset() {
      return activeRanges[0]?.startOffset || 0;
    },
    get focusNode() {
      return activeRanges[0]?.endContainer || null;
    },
    get focusOffset() {
      return activeRanges[0]?.endOffset || 0;
    },
    getRangeAt(idx) {
      return activeRanges[idx] || null;
    },
    removeAllRanges() {
      activeRanges.length = 0;
      customSelectionOverride = null;
    },
    addRange(range) {
      activeRanges.length = 0;
      if (range) activeRanges.push(range);
      customSelectionOverride = null;
    },
    collapse(node, offset = 0) {
      const r = makeRange();
      r.setStart(node, offset);
      r.setEnd(node, offset);
      activeRanges.length = 0;
      activeRanges.push(r);
      customSelectionOverride = null;
    },
  };

  function queryAllInRoots(sel) {
    const out = [];
    const seen = new Set();
    const walk = (cur) => {
      if (!cur || cur.nodeType !== 1 || seen.has(cur)) return;
      seen.add(cur);
      if (matchesSelector(cur, sel)) out.push(cur);
      for (const ch of cur.children || []) walk(ch);
    };
    for (const root of elementsById.values()) {
      if (!root.parentNode) walk(root);
    }
    return out;
  }

  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: { lang: 'en', dataset: {} },
    getElementById: (id) => getEl(id),
    createElement: (tag) => makeEl(tag),
    createTextNode: (val) => makeTextNode(val),
    createDocumentFragment: () => makeFragment(),
    createRange: () => makeRange(),
    querySelector: (sel) => {
      if (sel === '.composer-wrap') return getEl('composer-wrap');
      return queryAllInRoots(sel)[0] || null;
    },
    querySelectorAll: (sel) => queryAllInRoots(sel),
    addEventListener(type, fn, opts = false) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      docListeners.push({ type, fn, capture });
    },
    dispatchEvent(evt) {
      const e = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          e.defaultPrevented = true;
        },
        stopPropagation() {
          e.propagationStopped = true;
        },
        ...evt,
      };
      for (const entry of docListeners) {
        if (entry.type === e.type) entry.fn(e);
      }
      return e;
    },
  };

  const win = {
    innerWidth: 480,
    innerHeight: 720,
    getSelection: () => customSelectionOverride || defaultSelection,
    addEventListener(type, fn, opts = false) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      winListeners.push({ type, fn, capture });
    },
    dispatchEvent(evt) {
      const e = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          e.defaultPrevented = true;
        },
        stopPropagation() {
          e.propagationStopped = true;
        },
        ...evt,
      };
      for (const entry of winListeners) {
        if (entry.type === e.type) entry.fn(e);
      }
      return e;
    },
  };

  return {
    doc,
    win,
    getEl,
    makeEl,
    makeTextNode,
    makeFragment,
    makeRange,
    setSelection: (sel) => {
      if (sel === null || sel === undefined) {
        customSelectionOverride = null;
        activeRanges.length = 0;
        return;
      }
      customSelectionOverride = sel;
    },
    resetSelection: () => {
      customSelectionOverride = null;
      activeRanges.length = 0;
    },
    getSelection: () => customSelectionOverride || defaultSelection,
  };
}

function createQuoteSandbox(options = {}) {
  const appJs = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const constSlice = sliceBetween(appJs, 'const BOARD_POLL_MS', '\n  const params =');
  const i18nSlice = sliceBetween(appJs, 'const I18N = {', '\n  let curLocale =');
  const iconsSlice = sliceBetween(appJs, 'const ICONS = {', '\n  // ---------- Application State ----------');
  const escSlice = sliceBetween(appJs, 'const esc = (s) =>', '\n  const isPanelHidden =');
  const relTimeSlice = sliceBetween(
    appJs,
    'function relTimeAgo(isoStr) {',
    '\n  function formatWatchdogPatrolTime(',
  );
  const fmtDurSlice = sliceBetween(
    appJs,
    'function fmtWorkedDuration(sec) {',
    '\n  function formatModelDisplay(',
  );
  const traceHdrSlice = sliceBetween(
    appJs,
    'function normalizeActivityText(raw) {',
    '\n  function formatToolLabel(',
  );
  const mdAndQuoteSlice = sliceBetween(
    appJs,
    'function extractFileExtBadge(label, uri) {',
    '\n  // ---------- Swarm-Style Overview Cards, .o2-th Cards & Dual Navigation ----------',
  );
  const quoteModuleSlice = sliceBetween(
    appJs,
    '// ---------- View B Selection Quote, Composer Quote Bar & Bubble Pills (#54) ----------',
    '\n  // ---------- Inline Preview Slash Command & Skill Autocomplete ----------',
  );
  const docKeyStart = appJs.indexOf("  document.addEventListener('keydown', (e) => {");
  const docKeyCloseRel = appJs.slice(docKeyStart).search(/\n  \}\);/);
  const docKeydownSlice = appJs.slice(docKeyStart, docKeyStart + docKeyCloseRel + 5);
  const slashAndKeydownSlice = options.withSlashAndKeydown
    ? [
        extractBalancedFn(appJs, 'extractSlashTriggerAtCursor'),
        extractBalancedFn(appJs, 'extractLeadingSlashCommandClient'),
        extractBalancedFn(appJs, 'clearActiveSlashSkill'),
        extractBalancedFn(appJs, 'syncActiveSlashSkillWithInput'),
        extractBalancedFn(appJs, 'syncSlashMenuFromInput'),
        extractBalancedFn(appJs, 'selectSlashCommandItem'),
        extractBalancedFn(appJs, 'triggerSlashButtonEntry'),
        sliceBetween(appJs, 'async function handleComposerPaste(e) {', '\n  function hasFilesInDataTransfer('),
        sliceBetween(appJs, 'function handleChatInputKeydown(e) {', '\n  // Dispatch drawer controls'),
      ].join('\n')
    : '';

  const dom = createQuoteDom();
  for (const id of [
    'board-screen',
    'thread-screen',
    'settings-screen',
    'task-dossier-screen',
    'composer-wrap',
    'composer-model-banner',
    'composer-quote-bar',
    'composer-attach-bar',
    'composer-skill-bar',
    'composer-host-cmd-banner',
    'composer-meta',
    'chat-stream',
    'chat-input',
    'btn-send',
    'btn-slash',
    'live-bar',
    'pt-quote-popover',
    'pt-composer-quote-preview',
    'btn-selection-quote',
    'lbl-selection-quote',
    'kbd-selection-quote',
    'pt-model-menu',
    'pt-slash-menu',
    'pt-ctx-popover',
    'ext-readonly-footer',
    'ext-session-meta-bar',
    'btn-ext-archive-cur',
    'btn-ext-detail-refresh',
    'chat-tid',
    'chat-title-text',
    'chat-engine-badge',
    'chat-sandbox-badge',
    'btn-copy-codex-resume',
    'btn-popout-cur',
    'chat-status-dot',
    'btn-archive-cur',
    'btn-clean-wt-cur',
    'btn-sync-coord',
    'other-running-badge',
    'btn-back',
    'lbl-back',
    'board-body',
  ]) {
    dom.getEl(id);
  }
  const popEl = dom.getEl('pt-quote-popover');
  popEl.hidden = true;
  popEl._rect = { left: 0, right: 136, top: 0, bottom: 30, width: 136, height: 30 };
  const btnQuoteEl = dom.getEl('btn-selection-quote');
  popEl.appendChild(btnQuoteEl);
  btnQuoteEl.appendChild(dom.getEl('lbl-selection-quote'));
  btnQuoteEl.appendChild(dom.getEl('kbd-selection-quote'));

  dom.getEl('composer-quote-bar').hidden = true;
  dom.getEl('composer-attach-bar').hidden = true;
  dom.getEl('composer-skill-bar').hidden = true;
  dom.getEl('composer-model-banner').hidden = true;
  dom.getEl('composer-host-cmd-banner').hidden = true;
  dom.getEl('composer-wrap').appendChild(dom.getEl('pt-composer-quote-preview'));
  dom.getEl('pt-composer-quote-preview').hidden = true;
  dom.getEl('pt-ctx-popover').hidden = true;
  dom.getEl('pt-model-menu').hidden = true;
  dom.getEl('pt-slash-menu').hidden = true;
  const chatInputEl = dom.getEl('chat-input');
  if (options.richEditor !== false) {
    chatInputEl.classList.add('chat-input-editor');
    chatInputEl.setAttribute('contenteditable', 'true');
    chatInputEl.setAttribute('role', 'textbox');
    chatInputEl.setAttribute('aria-multiline', 'true');
  } else {
    chatInputEl.tagName = 'TEXTAREA';
  }
  dom.getEl('board-screen').hidden = true;
  dom.getEl('thread-screen').hidden = false;
  dom.getEl('settings-screen').hidden = true;
  dom.getEl('task-dossier-screen').hidden = true;
  dom.getEl('chat-stream')._rect = { left: 0, right: 480, top: 48, bottom: 600, width: 480, height: 552 };

  const fetchCalls = [];
  const toastCalls = [];
  const hostJumpCalls = [];
  let postApiImpl = options.postApiImpl || (async () => ({ ok: true, action: 'send' }));
  let refreshThreadImpl = options.refreshThreadImpl || (async () => {});
  let boardFetchImpl = options.boardFetchImpl || (async () => ({ ok: true, scopeKey: '/repo/demo', threads: [] }));
  let syncConvImpl = options.syncConvImpl || (async () => false);

  const navObj = { platform: options.platform || 'Win32', userAgent: options.userAgent || 'Mozilla/5.0 (Windows NT 10.0)' };

  const ctx = {
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Object,
    Set,
    Map,
    JSON,
    Promise,
    Error,
    RegExp,
    URLSearchParams,
    AbortController,
    CSS: { escape: (x) => String(x) },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
    navigator: navObj,
    document: dom.doc,
    window: dom.win,
    postApiImpl: async (p, g, payload, opts) => {
      fetchCalls.push({ p, g, payload, opts });
      return postApiImpl(p, g, payload, opts);
    },
    refreshThreadImpl: async (...args) => refreshThreadImpl(...args),
    boardFetchImpl: async (url) => boardFetchImpl(url),
    syncConvImpl: async () => syncConvImpl(),
    toastCalls,
    hostJumpCalls,
  };

  vm.runInNewContext(
    `
    ${constSlice}
    ${i18nSlice}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    ${iconsSlice}
    ${escSlice}
    ${relTimeSlice}
    ${fmtDurSlice}
    ${traceHdrSlice}

    let workspace = '/repo/demo';
    let activeScopeKey = '/repo/demo';
    let lastHostConvId = '';
    let eventHostConvId = '';
    let lastSdkConvId = '';
    let manualPopoutConvId = '';
    let hostProjectId = '';
    let scopeEpoch = 1;
    let lastSnapScopeEpoch = -1;
    let lastHasGitRepo = null;
    let isLiveOk = true;
    let currentTab = 'threads';
    let sortMode = 'priority';
    let archivedFilterMode = 'all';
    let lastBoardKey = '';
    let boardScrollTop = 0;
    let lastSnap = { threads: [] };
    let cachedThreads = [];
    let cachedArchivedThreads = [];
    let openThreadId = 'pt-thr-001';
    let openThreadObj = {
      threadId: 'pt-thr-001',
      localId: 'thr-001',
      title: 'Quote test thread',
      runState: 'RUN_STATE_IDLE',
      hasPendingBgTask: false,
      archived: false,
      modelDisplayName: 'Gemini 4',
    };
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let threadRefreshInFlight = false;
    let openThreadReqSeq = 0;
    let openThreadEpochRetryCount = 0;
    let briefExpanded = false;
    let isImeComposing = false;
    let sendFollowUpInFlight = false;
    let activeModalCtx = null;
    let settingsScreenOpen = false;
    let modelMenuOpen = false;
    let modelMenuFamilyKey = '';
    let modelMenuHoverFamilyKey = '';
    let slashMenuOpen = false;
    let pendingHostCmdPrompt = null;
    let activeSlashSkill = null;
    let ctxPopoverOpen = false;
    let openExternalCodexSessionId = '';
    let openExternalCodexSessionObj = null;
    let openExternalCodexStamp = '';
    let dossierReturnTaskKey = '';
    let dossierReturnView = 'overview';
    let dossierReturnDocPath = '';
    let dossierReturnInternalThreadId = '';
    let openDossierTaskKey = '';
    let serverCapabilities = new Set(${JSON.stringify(options.capabilities || ['thread_message_quotes', 'thread_cancel', 'slash_commands'])});
    let pendingComposerQuotes = [];
    let quoteSeqCounter = 0;
    const composerQuoteMetaMap = new Map();
    const composerDraftsByThread = new Map();
    let composerLastSelectionOffsets = { start: 0, end: 0 };
    let sourceLocatePulseTimer = null;
    let sourceLocatePulseNode = null;
    let selectedComposerQuoteId = '';
    let lastCompositionEndAt = 0;
    let boardRefreshInFlight = false;
    let boardRefreshQueuedForce = false;
    let lastBoardRefreshAt = 0;
    let lastCoordinatorTurnStamp = '';
    let lastRelTimeRefreshAt = 0;
    let decisionsPanelCollapsed = false;
    let memoryActiveView = 'index';
    let memoryActiveTopicId = '';
    let memoryActiveTopicData = null;
    let memorySnapshot = null;
    let memoryImeComposing = false;
    let lastMemoryTopicsKey = '';
    let settingsNeedsRefresh = false;
    let loadedSettingsData = null;
    let settingsDirtyByUser = false;
    let wdDirtyByUser = false;
    let codexDirtyByUser = false;
    let lastSettingsAutoLoadAt = 0;
    let archivedSubtab = 'threads';
    let archivedTaskFilter = 'all';
    let lastBoardHeaderKey = '';
    let lastOverviewTopRenderKey = '';
    let lastThreadsCardsRenderKey = '';
    let threadsCardsDirty = false;
    let threadsCardsRenderedExpanded = false;
    let archivedVisibleLimit = 40;
    let cachedArchivedScopeKey = '';
    let cachedArchivedDigest = '';
    let cachedArchivedLoaded = false;
    let lastArchivedRenderKey = '';
    let lastLibWtRenderKey = '';
    let lastArchivedTasksSecRenderKey = '';
    let dispatchModelSelectDirty = false;
    let lastDispatchModelSelectKey = '';
    let selectionQuotePopoverOpen = false;
    let selectionQuoteSyncRaf = null;
    let selectionQuoteEventsBound = false;
    let threadVisibleCount = THREAD_HISTORY_PAGE_SIZE;
    const expandedUserMsgIds = new Set();
    const highlightedUserQuoteKeys = new Set();
    const renderedUserQuoteMetaMap = new Map();
    const expandedUserQuoteKeys = new Set();
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const pendingModelByThread = new Map();
    const cancelingThreadIds = new Set();
    const threadOpenState = new Map();
    const expandedCustomDecisionIds = new Set();
    const decisionCustomDrafts = new Map();
    const decisionImeComposingIds = new Set();
    let deferredDecisionsList = null;
    let lastDecisionsRenderKey = '';
    const boardToastState = { detailOpen: false, text: '' };
    const threadToastState = { detailOpen: false, text: '' };

    const elBoardScreen = document.getElementById('board-screen');
    const elThreadScreen = document.getElementById('thread-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elBoardBody = document.getElementById('board-body');
    const elDrawer = document.getElementById('dispatch-drawer');
    const elNewBtn = document.getElementById('btn-new');
    const elChatStream = document.getElementById('chat-stream');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('btn-send');
    const elLiveBar = document.getElementById('live-bar');
    const elComposerWrap = document.getElementById('composer-wrap');
    const elExtReadonlyFooter = document.getElementById('ext-readonly-footer');
    const elExtSessionMetaBar = document.getElementById('ext-session-meta-bar');
    const elBtnExtDetailRefresh = document.getElementById('btn-ext-detail-refresh');
    const elModelMenu = document.getElementById('pt-model-menu');
    const elSlashMenu = document.getElementById('pt-slash-menu');
    const elComposerSkillBar = document.getElementById('composer-skill-bar');
    const elComposerHostCmdBanner = document.getElementById('composer-host-cmd-banner');
    const elBtnChatCoord = document.getElementById('btn-chat-coord');
    const elBtnOpenCoord = null;
    const elGoalCard = null;
    const elBtnCardCoord = null;
    const elBtnRebindCoord = null;

    let slashMenuQuery = '';
    let slashMenuReplaceRange = null;
    let slashMenuActiveIndex = 0;
    let slashMenuFilteredItems = [];
    let slashMenuSuppressNullMoveUntil = 0;
    const slashCatalogState = {
      skills: [
        { name: 'coord', command: '/coord', source: 'workspace' },
        { name: 'code-review', command: '/code-review', source: 'workspace' },
      ],
      hostCommands: [],
      loading: false,
      loadedAt: Date.now(),
    };

    const buildScopePayload = (extra = {}) => ({ workspacePath: workspace, coordinatorId: 'coord-1', ...extra });
    const postApi = (p, g, payload, opts) => postApiImpl(p, g, payload, opts);
    const refreshOpenThread = (...args) => refreshThreadImpl(...args);
    ${options.withRefreshBoard ? '' : 'const refreshBoard = async () => {};'}
    const isPanelHidden = () => false;
    const isWindowUnfocused = () => false;
    const getEffectiveBoardPollMs = () => 2200;
    const syncHostConversationScope = () => syncConvImpl();
    const fetchJsonWithTimeout = async (url) => ({ data: await boardFetchImpl(url) });
    const applyLocale = () => {};
    const inspectServerInfo = () => {};
    const clearExpiredToastOnRecovery = () => {};
    const renderBoardInitErrorCard = () => {};
    const clearBoardInitErrorCard = () => {};
    const setMemoryDirty = () => {};
    const resetTasksUiState = () => {};
    const syncArchivedSubtabs = () => {};
    const syncArchivedFilterBar = () => {};
    const getHostConvId = () => '';
    const getArchivableWorktreeThreads = () => [];
    const supportsBatchArchiveWorktrees = () => false;
    const supportsCoordinatorTasks = () => false;
    const supportsThreadWorktreeMergeRequest = () => false;
    const supportsMigrationTransitionNotice = () => false;
    const isSettingsDraftDirty = () => false;
    const resetSettingsRowDrafts = () => {};
    const loadSettingsData = () => {};
    const renderBoard = () => {};
    const renderArchivedPane = () => {};
    const hideMigrationTransitionBanner = () => {};
    const parseDurationEpochMs = (v) => Date.parse(v);
    const abortOpenThreadRequest = () => {};
    const abortOpenExternalCodexRequest = () => {};
    const closeModelMenu = () => { modelMenuOpen = false; };
    const closeSlashMenu = () => {
      slashMenuOpen = false;
      slashMenuQuery = '';
      slashMenuReplaceRange = null;
    };
    const resetSlashComposerState = () => { closeSlashMenu(); activeSlashSkill = null; };
    const renderSlashMenu = () => {};
    const setSlashMenuKbNav = () => {};
    const moveSlashMenuSelection = (delta) => {
      if (!slashMenuFilteredItems.length) return;
      slashMenuActiveIndex = (slashMenuActiveIndex + delta + slashMenuFilteredItems.length) % slashMenuFilteredItems.length;
    };
    const executeHostCommandJump = (cmd) => { hostJumpCalls.push(cmd); };
    ${options.withSlashAndKeydown ? '' : 'const clearActiveSlashSkill = () => { activeSlashSkill = null; };'}
    const renderComposerSkillBar = () => {};
    const getAuthorizedActiveSkillName = () => (activeSlashSkill?.name || '');
    const detectHostCommandTrigger = () => null;
    const clearHostCommandBanner = () => { pendingHostCmdPrompt = null; };
    const closeThreadContextPopover = () => { ctxPopoverOpen = false; };
    const resetThreadContextPopoverState = () => { ctxPopoverOpen = false; };
    const closePtModal = () => { activeModalCtx = null; };
    const clearToast = () => {};
    const flashToast = (msg, tone, dur) => { toastCalls.push({ msg, tone, dur }); };
    const copyText = () => {};
    const syncLiveDurationTimer = () => {};
    const renderSkeletonLoader = () => '<div class="skeleton"></div>';
    const isCodexThread = (th) => Boolean(th && (String(th.engine || '').toLowerCase() === 'codex' || String(th.conversationId || '').startsWith('codex:')));
    const canOpenThreadInMain = (th) => Boolean(th?.conversationId && !isCodexThread(th));
    const formatModelDisplay = (m) => String(m || 'Gemini');
    const sanitizeModelDisplayText = (m) => String(m || '');
    const optimisticallyMarkThreadIdle = () => {};
    const updateCoordinatorControls = () => {};
    const renderExternalCodexHeader = () => {};
    const resetExternalCodexState = () => {};
    const loadMemory = () => {};
    const setLiveStatus = () => {};
    const syncSettingsUpdateDot = () => {};
    const loadSlashCatalog = () => {};
    const supportsThreadAttachments = () => false;
    const canUseThreadAttachments = () => false;
    const extractFilesFromClipboard = () => [];
    const normalizeAttachmentMimeType = () => '';
    const addComposerAttachmentFiles = async () => {};
    const handleComposerPrimaryAction = () => sendChatFollowUp();

    ${extractBalancedFn(appJs, 'supportsSlashCommands')}
    ${extractBalancedFn(appJs, 'supportsThreadCancel')}
    ${extractBalancedFn(appJs, 'supportsCompactStatePayload')}
    ${extractBalancedFn(appJs, 'supportsCoordinatorTaskDossier')}
    ${extractBalancedFn(appJs, 'supportsThreadMessageQuotes')}
    ${extractBalancedFn(appJs, 'resetExtraModalBoxes')}
    ${extractBalancedFn(appJs, 'resetScopeOnWorkspaceChange')}
    ${extractBalancedFn(appJs, 'resetScopeOnConversationChange')}
    ${options.withRefreshBoard ? extractBalancedFn(appJs, 'refreshBoard') : ''}
    ${extractBalancedFn(appJs, 'syncSendButtonState')}
    ${extractBalancedFn(appJs, 'applyExternalReadOnlyUiState')}
    ${extractBalancedFn(appJs, 'applyInternalDossierReadOnlyUiState')}
    ${extractBalancedFn(appJs, 'openExternalCodexSessionDrawer')}
    ${mdAndQuoteSlice}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'addExpandedUserMsgId')}
    ${sliceBetween(appJs, 'function renderThreadItems(items, scrollForceBottom = false, opts = {}) {', '\n  function autoResizeInput(')}
    ${extractBalancedFn(appJs, 'autoResizeInput')}
    ${extractBalancedFn(appJs, 'openThreadDrawer')}
    ${extractBalancedFn(appJs, 'closeThreadDrawer')}
    ${extractBalancedFn(appJs, 'sendChatFollowUp')}
    ${extractBalancedFn(appJs, 'isSendButtonStopMode')}
    ${quoteModuleSlice}
    ${extractBalancedFn(appJs, 'switchBoardTab')}
    ${slashAndKeydownSlice}
    ${docKeydownSlice}

    const syncSelectionQuoteLocaleForApply = () => {
      syncSelectionQuoteLocale();
    };
    const applyLocaleTest = (loc) => {
      curLocale = I18N[loc] ? loc : 'en';
      document.documentElement.lang = curLocale;
      syncSelectionQuoteLocale();
      if (Array.isArray(lastRenderedItems)) renderThreadItems(lastRenderedItems, false);
    };

    bindSelectionQuoteEvents();

    this.api = {
      I18N,
      applyLocaleTest,
      syncSelectionQuoteLocaleForApply,
      setPlatform: (plat) => { navigator.platform = plat; syncSelectionQuoteLocale(); },
      canUseSelectionQuote,
      readValidChatStreamQuoteSelection,
      positionSelectionQuotePopover,
      showSelectionQuotePopover,
      hideSelectionQuotePopover,
      isRichComposerEditorEl,
      readComposerLogicalText,
      readComposerPlainText,
      readComposerSegments,
      cleanComposerSegmentsForSend,
      derivePlainTextFromSegments,
      formatComposerSegmentsAsMarkdown,
      isComposerEmpty,
      getComposerSelectionOffsets,
      setComposerSelectionOffsets,
      writeComposerContent,
      replaceComposerRange,
      insertComposerPlainTextAtSelection,
      saveComposerDraftForThread,
      restoreComposerDraftForThread,
      clearComposerDraftsForScope,
      selectComposerQuoteChip,
      clearComposerQuoteSelection,
      removeComposerQuoteById,
      locateQuotedSourceMessage,
      handleComposerEditorKeydown,
      handleComposerShiftEnter,
      handleComposerEditorInput,
      normalizeRichComposerDom,
      clearSourceLocatePulse,
      resetThreadQuoteUiState,
      isSentinelBrNode,
      readRichComposerProjection,
      ${options.withSlashAndKeydown ? `extractSlashTriggerAtCursor,
      extractLeadingSlashCommandClient,
      clearActiveSlashSkill,
      syncActiveSlashSkillWithInput,
      syncSlashMenuFromInput,
      selectSlashCommandItem,
      triggerSlashButtonEntry,
      handleComposerPaste,
      handleChatInputKeydown,
      setSlashFilteredItems: (items) => { slashMenuFilteredItems = items; slashMenuActiveIndex = 0; },` : ''}
      addComposerQuote,
      removeComposerQuoteAt,
      clearComposerQuotes,
      formatComposerQuotesAsMarkdown,
      extractLeadingMarkdownQuotes,
      normalizeMessageQuotesList,
      normalizeMessageSegmentsList,
      buildUserMessageBubbleHtml,
      toggleInlineUserQuote,
      closeInlineUserQuotePreview,
      renderComposerQuoteBar,
      renderThreadHeader,
      renderThreadItems,
      bindStreamInteractiveElements,
      openThreadDrawer,
      closeThreadDrawer,
      openExternalCodexSessionDrawer,
      applyExternalReadOnlyUiState,
      applyInternalDossierReadOnlyUiState,
      resetExtraModalBoxes,
      resetScopeOnWorkspaceChange,
      resetScopeOnConversationChange,
      ${options.withRefreshBoard ? 'refreshBoard,' : ''}
      switchBoardTab,
      syncSendButtonState,
      isSendButtonStopMode,
      sendChatFollowUp,
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      setOpenThread: (obj) => {
        openThreadObj = obj;
        openThreadId = obj?.threadId || '';
      },
      setCachedThreads: (list) => { cachedThreads = list; },
      setModalCtx: (m) => { activeModalCtx = m; },
      setImeComposing: (v) => { isImeComposing = Boolean(v); },
      setExternalSessionId: (sid) => { openExternalCodexSessionId = sid; },
      setActiveSlashSkill: (sk) => { activeSlashSkill = sk; },
      setWorkspace: (ws) => { workspace = String(ws || ''); },
      getState: () => ({
        openThreadId,
        openExternalCodexSessionId,
        activeSlashSkill,
        selectedComposerQuoteId,
        composerDraftIds: [...composerDraftsByThread.keys()],
        composerQuoteMetaSize: composerQuoteMetaMap.size,
        composerLastSelectionOffsets: { ...composerLastSelectionOffsets },
        highlightedUserQuoteKeys: [...highlightedUserQuoteKeys],
        renderedUserQuoteMetaSize: renderedUserQuoteMetaMap.size,
        hasSourceLocatePulseTimer: Boolean(sourceLocatePulseTimer),
        pendingComposerQuotes: pendingComposerQuotes.map((q) => ({ ...q })),
        selectionQuotePopoverOpen,
        expandedUserQuoteKeys: [...expandedUserQuoteKeys],
      }),
    };
    `,
    ctx,
  );

  return {
    api: ctx.api,
    dom,
    fetchCalls,
    toastCalls,
    hostJumpCalls,
    setPostApiImpl: (fn) => {
      postApiImpl = fn;
    },
    setBoardFetchImpl: (fn) => {
      boardFetchImpl = fn;
    },
    setSyncConvImpl: (fn) => {
      syncConvImpl = fn;
    },
  };
}

test('Static hygiene: trilingual I18N symmetry, zero U+00B7, strict LF, rev 29, 19 CSS infinite blocks, HTML/CSS contracts', () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const css = readFileSync(THEME_CSS_PATH, 'utf8');
  const html = readFileSync(INDEX_HTML_PATH, 'utf8');
  const selfBuf = readFileSync(TEST_SELF_PATH);

  // Strict LF on new .mjs test file
  assert.equal(selfBuf.includes(Buffer.from('\r')), false, 'thread-quote-ui.test.mjs must use strict LF');

  // Zero U+00B7 middle dot across all touched files
  for (const [name, content] of [
    ['index.html', html],
    ['app.js', appJs],
    ['theme.css', css],
    ['thread-quote-ui.test.mjs', selfBuf.toString('utf8')],
  ]) {
    assert.equal(content.includes('\u00b7'), false, `${name} must contain zero U+00B7 middle dots`);
  }

  // Zero native dialogs & zero dead hoverTitle branch
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);
  assert.equal(appJs.includes('hoverTitle'), false, 'Dead hoverTitle branch must remain removed');

  // Revision 26 aligned
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*29\s*;/);
  assert.match(appJs, /serverCapabilities\.has\('thread_message_quotes'\)/);

  // Strictly 19 infinite CSS rules (strip comments first)
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, 'theme.css must maintain exactly 19 infinite animations');

  // HTML structure contracts
  const bannerIdx = html.indexOf('id="composer-model-banner"');
  const quoteBarIdx = html.indexOf('id="composer-quote-bar"');
  const skillBarIdx = html.indexOf('id="composer-skill-bar"');
  assert.ok(
    bannerIdx > 0 && bannerIdx < quoteBarIdx && quoteBarIdx < skillBarIdx,
    '#composer-quote-bar must sit between #composer-model-banner and #composer-skill-bar inside .composer-pill',
  );
  const popIdx = html.indexOf('id="pt-quote-popover"');
  const modalIdx = html.indexOf('id="pt-modal-backdrop"');
  assert.ok(popIdx > 0 && popIdx < modalIdx, '#pt-quote-popover must sit immediately above #pt-modal-backdrop');
  assert.match(
    html,
    /<div\s+id="chat-input"[^>]*class="chat-input-editor"[^>]*contenteditable="true"[^>]*role="textbox"[^>]*aria-multiline="true"/,
    '#chat-input must be upgraded to contenteditable chat-input-editor',
  );
  assert.ok(
    html.includes('id="pt-composer-quote-preview"'),
    '#pt-composer-quote-preview must exist inside composer-wrap',
  );

  // CSS z-index layering & light/dark rules
  assert.match(css, /\.pt-quote-popover\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?z-index:\s*40;/);
  assert.match(css, /:root\[data-theme="light"\]\s+\.pt-quote-popover\s*\{/);
  assert.match(css, /\.composer-quote-bar\s*\{[\s\S]*?max-height:\s*92px;[\s\S]*?overflow-y:\s*auto;/);
  assert.match(css, /\.chat-input-editor\s*\{[\s\S]*?white-space:\s*pre-wrap;/);
  assert.match(css, /\.composer-quote-chip\s*\{/);
  assert.match(css, /\.composer-quote-chip\.is-selected\s*\{/);
  assert.match(css, /\.pt-composer-quote-preview\s*\{/);
  assert.match(css, /\.msg-user-quote-card\.is-expanded\s+\.msg-user-quote-text\s*\{/);
  assert.match(css, /\.msg-user-body\.is-interleaved\s*\{/);
  assert.match(css, /button\.msg-user-quote-inline\s*\{/);
  assert.match(css, /\.msg-user-quote-inline\.is-highlighted\s*\{/);
  assert.match(css, /\.msg-user-inline-quote-preview\s*\{/);
  assert.match(css, /\.pt-source-locate-pulse\s*\{/);
  // P2-3: .msg-user.has-quotes.clamped uncaps container and clamps .msg-user-body only
  assert.match(css, /\.msg-user\.has-quotes\.clamped\s*\{[\s\S]*?max-height:\s*none;[\s\S]*?overflow:\s*visible;/);
  assert.match(css, /\.msg-user\.has-quotes\.clamped::after\s*\{[\s\S]*?display:\s*none;/);
  assert.match(css, /\.msg-user\.has-quotes\.clamped\s*>\s*\.msg-user-body\s*\{[\s\S]*?max-height:\s*180px;[\s\S]*?overflow:\s*hidden;/);
  assert.match(css, /\.msg-user\.has-quotes\.clamped\s*>\s*\.msg-user-body::after\s*\{/);

  // Trilingual I18N symmetry on all quote keys
  const i18nSlice = sliceBetween(appJs.replace(/\r\n/g, '\n'), 'const I18N = {', '\n  let curLocale =');
  const i18nCtx = {};
  vm.runInNewContext(`${i18nSlice}\nthis.I18N = I18N;`, i18nCtx);
  const quoteKeys = [
    'quoteBtnLabel',
    'quoteBtnTip',
    'quoteMsgTip',
    'quoteRemoveTip',
    'quoteExpandTip',
    'quoteLimitCountToast',
    'quoteLimitCharsToast',
    'quoteCharsBadge',
    'quotePreviewLocateBtn',
    'quotePreviewLocateTip',
    'quotePreviewCloseTip',
    'quoteChipTip',
    'quoteSourceNotFoundToast',
    'quoteInlineLabel',
  ];
  for (const k of quoteKeys) {
    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      assert.ok(k in i18nCtx.I18N[loc], `Missing I18N.${loc}.${k}`);
    }
    assert.equal(typeof i18nCtx.I18N.en[k], typeof i18nCtx.I18N['zh-CN'][k]);
    assert.equal(typeof i18nCtx.I18N.en[k], typeof i18nCtx.I18N['zh-TW'][k]);
  }
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const countToast = i18nCtx.I18N[loc].quoteLimitCountToast(20);
    const charsToast = i18nCtx.I18N[loc].quoteLimitCharsToast(24000);
    assert.ok(countToast.includes('20') && !countToast.includes('\u00b7'));
    assert.ok(charsToast.includes('24000') && !charsToast.includes('\u00b7'));
  }
  assert.match(appJs, /const\s+MAX_COMPOSER_QUOTES\s*=\s*20\s*;/);
  assert.match(appJs, /const\s+MAX_COMPOSER_QUOTE_TOTAL_CHARS\s*=\s*24000\s*;/);
  assert.match(appJs, /const\s+MAX_COMPOSER_SEGMENTS\s*=\s*64\s*;/);
});

test('canUseSelectionQuote guard strictly blocks External Codex, task_dossier_refresh, hidden/disabled composer, and modals', () => {
  const { api, dom } = createQuoteSandbox();
  assert.equal(api.canUseSelectionQuote(), true);

  // Hidden thread screen
  dom.getEl('thread-screen').hidden = true;
  assert.equal(api.canUseSelectionQuote(), false);
  dom.getEl('thread-screen').hidden = false;

  // Empty openThreadId
  api.setOpenThread(null);
  assert.equal(api.canUseSelectionQuote(), false);
  api.setOpenThread({ threadId: 'pt-thr-001', runState: 'RUN_STATE_IDLE', archived: false });
  assert.equal(api.canUseSelectionQuote(), true);

  // External Codex readonly view
  api.setExternalSessionId('019a0000-0000-7000-8000-000000000101');
  assert.equal(api.canUseSelectionQuote(), false);
  api.setExternalSessionId('');
  api.applyExternalReadOnlyUiState(true);
  assert.equal(api.canUseSelectionQuote(), false);
  api.applyExternalReadOnlyUiState(false);
  assert.equal(api.canUseSelectionQuote(), true);

  // Internal task_dossier_refresh readonly view
  api.setOpenThread({
    threadId: 'pt-thr-dossier',
    purpose: 'task_dossier_refresh',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  assert.equal(api.canUseSelectionQuote(), false);
  api.setOpenThread({ threadId: 'pt-thr-001', runState: 'RUN_STATE_IDLE', archived: false });
  api.applyInternalDossierReadOnlyUiState(true);
  assert.equal(api.canUseSelectionQuote(), false);
  api.applyInternalDossierReadOnlyUiState(false);
  assert.equal(api.canUseSelectionQuote(), true);

  // Active modal blocks selection quote
  api.setModalCtx({ mode: 'archive' });
  assert.equal(api.canUseSelectionQuote(), false);
  api.setModalCtx(null);
  assert.equal(api.canUseSelectionQuote(), true);
});

test('Selection extraction strips .code-copy & UI buttons, preserves pre/code indentation & newlines, truncates at 6000, and positions cleanly', () => {
  const { api, dom } = createQuoteSandbox();
  const stream = dom.getEl('chat-stream');

  // Build simulated assistant response with paragraph + code-block (including Copy button) + msg-foot
  const wrap = dom.makeEl('DIV');
  wrap.className = 'assistant-wrap';
  const msgAst = dom.makeEl('DIV');
  msgAst.className = 'msg-assistant';
  const p = dom.makeEl('P');
  p.appendChild(dom.makeTextNode('Check this function:'));
  const codeBlock = dom.makeEl('DIV');
  codeBlock.className = 'code-block';
  const codeHdr = dom.makeEl('DIV');
  codeHdr.className = 'code-hdr';
  const langSpan = dom.makeEl('SPAN');
  langSpan.appendChild(dom.makeTextNode('js'));
  const copyBtn = dom.makeEl('BUTTON');
  copyBtn.className = 'code-copy';
  copyBtn.appendChild(dom.makeTextNode('Copy'));
  codeHdr.appendChild(langSpan);
  codeHdr.appendChild(copyBtn);
  const pre = dom.makeEl('PRE');
  const code = dom.makeEl('CODE');
  const codeText = dom.makeTextNode('function demo() {\r\n  return 42;\r\n\r\n\r\n\r\n}');
  code.appendChild(codeText);
  pre.appendChild(code);
  codeBlock.appendChild(codeHdr);
  codeBlock.appendChild(pre);
  msgAst.appendChild(p);
  msgAst.appendChild(codeBlock);

  const foot = dom.makeEl('DIV');
  foot.className = 'msg-foot';
  const footCopy = dom.makeEl('BUTTON');
  footCopy.className = 'msg-copy-ico';
  footCopy.appendChild(dom.makeTextNode('CopyAll'));
  foot.appendChild(footCopy);

  wrap.appendChild(msgAst);
  wrap.appendChild(foot);
  stream.appendChild(wrap);

  // Mock selection covering paragraph + codeBlock + foot
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      collapsed: false,
      startContainer: p.childNodes[0],
      endContainer: footCopy.childNodes[0],
      commonAncestorContainer: wrap,
      cloneContents: () => {
        const frag = dom.makeFragment();
        const clonedP = dom.makeEl('P');
        clonedP.appendChild(dom.makeTextNode('Check this function:'));
        const clonedCb = dom.makeEl('DIV');
        clonedCb.className = 'code-block';
        const clonedHdr = dom.makeEl('DIV');
        clonedHdr.className = 'code-hdr';
        const clonedLang = dom.makeEl('SPAN');
        clonedLang.appendChild(dom.makeTextNode('js'));
        const clonedCopy = dom.makeEl('BUTTON');
        clonedCopy.className = 'code-copy';
        clonedCopy.appendChild(dom.makeTextNode('Copy'));
        clonedHdr.appendChild(clonedLang);
        clonedHdr.appendChild(clonedCopy);
        const clonedPre = dom.makeEl('PRE');
        const clonedCode = dom.makeEl('CODE');
        clonedCode.appendChild(dom.makeTextNode('function demo() {\r\n  return 42;\r\n\r\n\r\n\r\n}'));
        clonedPre.appendChild(clonedCode);
        clonedCb.appendChild(clonedHdr);
        clonedCb.appendChild(clonedPre);
        const clonedFoot = dom.makeEl('DIV');
        clonedFoot.className = 'msg-foot';
        const clonedFootTime = dom.makeEl('SPAN');
        clonedFootTime.appendChild(dom.makeTextNode('2m ago'));
        clonedFoot.appendChild(clonedFootTime);
        frag.appendChild(clonedP);
        frag.appendChild(clonedCb);
        frag.appendChild(clonedFoot);
        return frag;
      },
      getClientRects: () => [
        { left: 140, right: 340, top: 200, bottom: 220, width: 200, height: 20 },
      ],
      getBoundingClientRect: () => ({ left: 140, right: 340, top: 200, bottom: 260, width: 200, height: 60 }),
    }),
  });

  const picked = api.readValidChatStreamQuoteSelection();
  assert.ok(picked, 'Valid selection inside #chat-stream must be captured');
  assert.equal(picked.text.includes('Copy'), false, '.code-copy button text must be stripped');
  assert.equal(picked.text.includes('2m ago'), false, '.msg-foot UI text must be stripped');
  assert.ok(picked.text.includes('function demo() {\n  return 42;\n\n}'), 'Code indentation and normalized double newline must be preserved');

  // Wholly excluded selection (e.g. inside .msg-foot or .empty) must be rejected
  const emptyDiv = dom.makeEl('DIV');
  emptyDiv.className = 'empty';
  emptyDiv.appendChild(dom.makeTextNode('No messages'));
  stream.appendChild(emptyDiv);
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      collapsed: false,
      startContainer: emptyDiv.childNodes[0],
      endContainer: emptyDiv.childNodes[0],
      commonAncestorContainer: emptyDiv,
      cloneContents: () => {
        const f = dom.makeFragment();
        f.appendChild(dom.makeTextNode('No messages'));
        return f;
      },
    }),
  });
  assert.equal(api.readValidChatStreamQuoteSelection(), null, 'Selection inside .empty must be rejected');

  // Selection spanning outside #chat-stream must be rejected
  const outsideNode = dom.makeEl('DIV');
  outsideNode.appendChild(dom.makeTextNode('Outside'));
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      collapsed: false,
      startContainer: p.childNodes[0],
      endContainer: outsideNode.childNodes[0],
      commonAncestorContainer: dom.doc.documentElement,
    }),
  });
  assert.equal(api.readValidChatStreamQuoteSelection(), null, 'Selection extending outside #chat-stream must be rejected');

  // 6000 char truncation + surrogate pair safety
  const longText = 'A'.repeat(5999) + '\uD83D\uDE00' + 'B'.repeat(50);
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      collapsed: false,
      startContainer: p.childNodes[0],
      endContainer: p.childNodes[0],
      commonAncestorContainer: p,
      cloneContents: () => {
        const f = dom.makeFragment();
        f.appendChild(dom.makeTextNode(longText));
        return f;
      },
      getBoundingClientRect: () => ({ left: 100, right: 300, top: 200, bottom: 220, width: 200, height: 20 }),
    }),
  });
  const longPicked = api.readValidChatStreamQuoteSelection();
  assert.ok(longPicked);
  assert.equal(longPicked.text.length, 5999, 'Truncating right on surrogate lead code unit must avoid dangling high surrogate');

  // P1-3: Cross-cell selection within a table row (direct <td>/<th> siblings in DocumentFragment without outer <tr>) separates cells with \t
  const tableEl = dom.makeEl('TABLE');
  const trEl = dom.makeEl('TR');
  const tdA = dom.makeEl('TD');
  tdA.appendChild(dom.makeTextNode('Col A'));
  const tdB = dom.makeEl('TD');
  tdB.appendChild(dom.makeTextNode('Col B'));
  trEl.appendChild(tdA);
  trEl.appendChild(tdB);
  tableEl.appendChild(trEl);
  stream.appendChild(tableEl);
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      collapsed: false,
      startContainer: tdA.childNodes[0],
      endContainer: tdB.childNodes[0],
      commonAncestorContainer: trEl,
      cloneContents: () => {
        const f = dom.makeFragment();
        const c1 = dom.makeEl('TD');
        c1.appendChild(dom.makeTextNode('Col A'));
        const c2 = dom.makeEl('TD');
        c2.appendChild(dom.makeTextNode('Col B'));
        f.appendChild(c1);
        f.appendChild(dom.makeTextNode('\n  '));
        f.appendChild(c2);
        return f;
      },
      getBoundingClientRect: () => ({ left: 100, right: 300, top: 200, bottom: 220, width: 200, height: 20 }),
    }),
  });
  const tdPicked = api.readValidChatStreamQuoteSelection();
  assert.ok(tdPicked);
  assert.equal(tdPicked.text, 'Col A\tCol B', 'P1-3: Adjacent <td> cells in DocumentFragment must be tab-separated');

  // Same check for direct <th> sibling cells in DocumentFragment
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      collapsed: false,
      startContainer: tdA.childNodes[0],
      endContainer: tdB.childNodes[0],
      commonAncestorContainer: trEl,
      cloneContents: () => {
        const f = dom.makeFragment();
        const h1 = dom.makeEl('TH');
        h1.appendChild(dom.makeTextNode('Header 1'));
        const h2 = dom.makeEl('TH');
        h2.appendChild(dom.makeTextNode('Header 2'));
        f.appendChild(h1);
        f.appendChild(h2);
        return f;
      },
      getBoundingClientRect: () => ({ left: 100, right: 300, top: 200, bottom: 220, width: 200, height: 20 }),
    }),
  });
  const thPicked = api.readValidChatStreamQuoteSelection();
  assert.ok(thPicked);
  assert.equal(thPicked.text, 'Header 1\tHeader 2', 'P1-3: Adjacent <th> cells in DocumentFragment must be tab-separated');

  // Popover positioning: above selection when room exists, flip below near .chat-hdr, clamp edges
  const pop = dom.getEl('pt-quote-popover');
  api.showSelectionQuotePopover({
    left: 160,
    right: 260,
    top: 200,
    bottom: 220,
    width: 100,
    height: 20,
    getBoundingClientRect: () => ({ left: 160, right: 260, top: 200, bottom: 220, width: 100, height: 20 }),
    getClientRects: () => [{ left: 160, right: 260, top: 200, bottom: 220, width: 100, height: 20 }],
  });
  assert.equal(pop.hidden, false);
  assert.equal(pop.style.top, '162px'); // 200 - 30 - 8

  // Near top of #chat-stream (top: 48) -> flips below selection (60 + 8 = 68px)
  api.showSelectionQuotePopover({
    getBoundingClientRect: () => ({ left: 2, right: 20, top: 44, bottom: 60, width: 18, height: 16 }),
    getClientRects: () => [{ left: 2, right: 20, top: 44, bottom: 60, width: 18, height: 16 }],
  });
  assert.equal(pop.style.top, '68px');
  assert.equal(pop.style.left, '8px'); // Clamped to 8px left edge
});

test('mousedown prevents clearing selection, Ctrl+L/Cmd+L only preventDefaults on valid selection, and auto-hide covers Escape/scroll/blur/visibility', () => {
  const { api, dom } = createQuoteSandbox({ platform: 'MacIntel' });
  const stream = dom.getEl('chat-stream');
  const msgNode = dom.makeEl('P');
  const txtNode = dom.makeTextNode('Selectable line in thread');
  msgNode.appendChild(txtNode);
  stream.appendChild(msgNode);

  // macOS platform badge check + applyLocale
  assert.equal(dom.getEl('kbd-selection-quote').textContent, '⌘L');
  api.applyLocaleTest('en');
  assert.equal(dom.getEl('lbl-selection-quote').textContent, 'Quote');
  assert.equal(dom.getEl('btn-selection-quote').getAttribute('aria-label'), 'Quote selection (⌘L)');
  api.setPlatform('Win32');
  api.applyLocaleTest('zh-CN');
  assert.equal(dom.getEl('kbd-selection-quote').textContent, 'Ctrl+L');
  assert.equal(dom.getEl('lbl-selection-quote').textContent, '引用');

  let clearedCount = 0;
  const validRange = {
    collapsed: false,
    startContainer: txtNode,
    endContainer: txtNode,
    commonAncestorContainer: msgNode,
    cloneContents: () => {
      const f = dom.makeFragment();
      f.appendChild(dom.makeTextNode('Selectable line in thread'));
      return f;
    },
    getClientRects: () => [{ left: 100, right: 260, top: 220, bottom: 240, width: 160, height: 20 }],
    getBoundingClientRect: () => ({ left: 100, right: 260, top: 220, bottom: 240, width: 160, height: 20 }),
  };

  // No selection -> Ctrl+L MUST NOT preventDefault (passes through to IDE)
  dom.setSelection({ isCollapsed: true, rangeCount: 0, removeAllRanges: () => { clearedCount += 1; } });
  const passEvt = dom.win.dispatchEvent({ type: 'keydown', key: 'l', code: 'KeyL', ctrlKey: true });
  assert.equal(passEvt.defaultPrevented, false, 'Ctrl+L with no valid selection must NOT preventDefault');

  // Valid selection + mouseup shows popover
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => validRange,
    removeAllRanges: () => {
      clearedCount += 1;
      dom.setSelection({ isCollapsed: true, rangeCount: 0 });
    },
  });
  stream.dispatchEvent({ type: 'mouseup' });
  assert.equal(dom.getEl('pt-quote-popover').hidden, false);
  assert.equal(api.getState().selectionQuotePopoverOpen, true);

  // Escape closes popover first
  const escEvt = dom.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(escEvt.defaultPrevented, true);
  assert.equal(dom.getEl('pt-quote-popover').hidden, true);
  assert.equal(api.getState().selectionQuotePopoverOpen, false);

  // Reopen, test scroll / resize / blur / visibilitychange / modal / renderThreadItems replacement auto-hide
  stream.dispatchEvent({ type: 'mouseup' });
  assert.equal(dom.getEl('pt-quote-popover').hidden, false);
  stream.dispatchEvent({ type: 'scroll' });
  assert.equal(dom.getEl('pt-quote-popover').hidden, true);

  stream.dispatchEvent({ type: 'mouseup' });
  assert.equal(dom.getEl('pt-quote-popover').hidden, false);
  dom.win.dispatchEvent({ type: 'resize' });
  assert.equal(dom.getEl('pt-quote-popover').hidden, true);

  stream.dispatchEvent({ type: 'mouseup' });
  assert.equal(dom.getEl('pt-quote-popover').hidden, false);
  api.resetExtraModalBoxes();
  assert.equal(dom.getEl('pt-quote-popover').hidden, true);

  // Switching board tab hides popover
  stream.dispatchEvent({ type: 'mouseup' });
  assert.equal(dom.getEl('pt-quote-popover').hidden, false);
  api.switchBoardTab('library');
  assert.equal(dom.getEl('pt-quote-popover').hidden, true);

  // renderThreadItems DOM node replacement hides popover; identical poll leaves it open
  api.renderThreadItems([{ id: 'ast-keep', kind: 'assistant', text: 'Keep item', showFooter: true }]);
  const keepNode = stream.querySelector('.msg-assistant');
  const keepTxt = keepNode?.childNodes?.[0]?.childNodes?.[0] || msgNode.childNodes[0];
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      collapsed: false,
      startContainer: keepTxt,
      endContainer: keepTxt,
      commonAncestorContainer: keepNode || stream,
      cloneContents: () => {
        const f = dom.makeFragment();
        f.appendChild(dom.makeTextNode('Keep item'));
        return f;
      },
      getBoundingClientRect: () => ({ left: 100, right: 240, top: 200, bottom: 220, width: 140, height: 20 }),
      getClientRects: () => [{ left: 100, right: 240, top: 200, bottom: 220, width: 140, height: 20 }],
    }),
    removeAllRanges: () => {
      clearedCount += 1;
      dom.setSelection({ isCollapsed: true, rangeCount: 0 });
    },
  });
  stream.dispatchEvent({ type: 'mouseup' });
  assert.equal(dom.getEl('pt-quote-popover').hidden, false);
  // Same items -> identical keyed DOM, popover stays open
  api.renderThreadItems([{ id: 'ast-keep', kind: 'assistant', text: 'Keep item', showFooter: true }]);
  assert.equal(dom.getEl('pt-quote-popover').hidden, false);
  // Replaced items -> DOM changed, popover hides
  api.renderThreadItems([{ id: 'ast-next', kind: 'assistant', text: 'Replaced item', showFooter: true }]);
  assert.equal(dom.getEl('pt-quote-popover').hidden, true);

  // Restore original stream message node for button click + Ctrl+L tests
  stream.appendChild(msgNode);
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => validRange,
    removeAllRanges: () => {
      clearedCount += 1;
      dom.setSelection({ isCollapsed: true, rangeCount: 0 });
    },
  });

  // mousedown on #btn-selection-quote calls preventDefault; click quotes & focuses input
  stream.dispatchEvent({ type: 'mouseup' });
  const btnQuote = dom.getEl('btn-selection-quote');
  const mdEvt = btnQuote.dispatchEvent({ type: 'mousedown', button: 0 });
  assert.equal(mdEvt.defaultPrevented, true, 'mousedown on quote button must preventDefault to preserve selection');
  btnQuote.dispatchEvent({ type: 'click' });
  assert.equal(api.getState().pendingComposerQuotes.length, 1);
  assert.equal(api.getState().pendingComposerQuotes[0].text, 'Selectable line in thread');
  assert.equal(clearedCount, 1);
  assert.equal(dom.doc.activeElement, dom.getEl('chat-input'));

  // IME composing must NOT intercept Ctrl+L
  const msgNode2 = dom.makeEl('P');
  const txtNode2 = dom.makeTextNode('Second selection via Ctrl+L');
  msgNode2.appendChild(txtNode2);
  stream.appendChild(msgNode2);
  dom.setSelection({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      collapsed: false,
      startContainer: txtNode2,
      endContainer: txtNode2,
      commonAncestorContainer: msgNode2,
      cloneContents: () => {
        const f = dom.makeFragment();
        f.appendChild(dom.makeTextNode('Second selection via Ctrl+L'));
        return f;
      },
    }),
    removeAllRanges: () => {
      dom.setSelection({ isCollapsed: true, rangeCount: 0 });
    },
  });
  const imeEvt = dom.win.dispatchEvent({ type: 'keydown', key: 'l', code: 'KeyL', ctrlKey: true, isComposing: true });
  assert.equal(imeEvt.defaultPrevented, false);

  // Non-IME Ctrl+L quotes immediately
  const ctrlLEvt = dom.win.dispatchEvent({ type: 'keydown', key: 'l', code: 'KeyL', ctrlKey: true });
  assert.equal(ctrlLEvt.defaultPrevented, true);
  assert.equal(ctrlLEvt.propagationStopped, true);
  assert.equal(api.getState().pendingComposerQuotes.length, 2);
  assert.equal(api.getState().pendingComposerQuotes[1].text, 'Second selection via Ctrl+L');
});

test('Inline composer quote chips caps/dedup, assistant footer [data-quote-msg], thread draft isolation, send/stop mode, capability fallback & failure rollback', async () => {
  const { api, dom, fetchCalls, toastCalls, setPostApiImpl } = createQuoteSandbox();
  const stream = dom.getEl('chat-stream');
  const sendBtn = dom.getEl('btn-send');
  const inputEl = dom.getEl('chat-input');

  // 1. Assistant footer renders [data-quote-msg] for normal thread, hides for external/internal readonly
  api.renderThreadItems([
    { id: 'ast-1', kind: 'assistant', text: 'Assistant full advice', showFooter: true, createdAt: '2026-12-03T01:00:00Z' },
  ]);
  assert.ok(stream.innerHTML.includes('data-quote-msg="ast-1"'));
  assert.ok(stream.innerHTML.includes('data-copy-msg="ast-1"'));

  // Clicking [data-quote-msg] inserts an inline .composer-quote-chip directly into #chat-input & keeps #composer-quote-bar hidden
  const quoteFootBtn = stream.querySelector('[data-quote-msg]');
  assert.ok(quoteFootBtn);
  stream.dispatchEvent({ type: 'click', target: quoteFootBtn });
  assert.equal(api.getState().pendingComposerQuotes.length, 1);
  assert.equal(api.getState().pendingComposerQuotes[0].text, 'Assistant full advice');
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 1);
  assert.equal(dom.getEl('composer-quote-bar').hidden, true);

  // Deduplication + max 20 quotes (>5 like 8..20 preserved) + single delete via chip click -> preview popover remove button
  assert.equal(api.addComposerQuote('Assistant full advice'), true);
  assert.equal(api.getState().pendingComposerQuotes.length, 1, 'Duplicate quote text must deduplicate');
  for (let i = 2; i <= 20; i += 1) {
    assert.equal(api.addComposerQuote(`Quote item ${i}`), true, `Quote ${i} must succeed under cap 20`);
  }
  assert.equal(api.getState().pendingComposerQuotes.length, 20);
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 20);
  toastCalls.length = 0;
  assert.equal(api.addComposerQuote('Quote item 21'), false, '21st quote must be blocked at cap 20');
  assert.ok(toastCalls.some((t) => t.tone === 'warn' && String(t.msg).includes('20')));

  // Click 1st inline chip to highlight & open preview popover, then click Remove button
  const firstChip = inputEl.querySelectorAll('.composer-quote-chip')[0];
  assert.ok(firstChip);
  inputEl.dispatchEvent({ type: 'click', target: firstChip });
  assert.equal(firstChip.classList.contains('is-selected'), true);
  assert.equal(dom.getEl('pt-composer-quote-preview').hidden, false);
  const rmPreviewBtn = dom.getEl('pt-composer-quote-preview').querySelector('[data-quote-preview-action="remove"]');
  assert.ok(rmPreviewBtn);
  dom.getEl('pt-composer-quote-preview').dispatchEvent({ type: 'click', target: rmPreviewBtn });
  assert.equal(api.getState().pendingComposerQuotes.length, 19);
  assert.equal(api.getState().pendingComposerQuotes[0].text, 'Quote item 2');
  assert.equal(dom.getEl('pt-composer-quote-preview').hidden, true);
  assert.equal(api.addComposerQuote('Quote item 21'), true, 'After removing 1, 20th slot accepts Quote item 21');
  assert.equal(api.getState().pendingComposerQuotes.length, 20);

  // Total 24000 char limit
  api.clearComposerQuotes();
  toastCalls.length = 0;
  assert.equal(api.addComposerQuote('W'.repeat(6000)), true);
  assert.equal(api.addComposerQuote('X'.repeat(6000)), true);
  assert.equal(api.addComposerQuote('Y'.repeat(6000)), true);
  assert.equal(api.addComposerQuote('Z'.repeat(6000)), true);
  assert.equal(api.addComposerQuote('Q'.repeat(1)), false, 'Exceeding 24000 total chars must be blocked');
  assert.ok(toastCalls.some((t) => t.tone === 'warn' && String(t.msg).includes('24000')));

  api.clearComposerQuotes();
  assert.equal(api.addComposerQuote('A'.repeat(6000)), true);
  assert.equal(api.addComposerQuote('B'.repeat(6000)), true);
  assert.equal(api.addComposerQuote('C'.repeat(6000)), true);
  assert.equal(api.addComposerQuote('D'.repeat(5000)), true);
  assert.equal(api.addComposerQuote('E'.repeat(1001)), false, '23000 + 1001 > 24000 must be blocked');
  assert.equal(api.addComposerQuote('E'.repeat(1000)), true, 'Exact 24000 total chars must succeed');

  // 2. Per-thread draft Map isolates threads, drawer close saves/clears active editor without losing draft, workspace switch clears all drafts
  api.setCachedThreads([
    { threadId: 'pt-thr-001', title: 'A', runState: 'RUN_STATE_IDLE', archived: false },
    { threadId: 'pt-thr-002', title: 'B', runState: 'RUN_STATE_IDLE', archived: false },
  ]);
  await api.openThreadDrawer('pt-thr-002');
  assert.equal(api.getState().pendingComposerQuotes.length, 0, 'Fresh thread B must not see thread A quotes');
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 0);

  api.addComposerQuote('Thread B quote');
  api.writeComposerContent(inputEl, [
    { type: 'quote', label: 'Quote', text: 'Thread B quote' },
    { type: 'text', text: ' Thread B follow-up' },
  ]);
  api.closeThreadDrawer({ refresh: false });
  assert.equal(api.getState().pendingComposerQuotes.length, 0, 'Closing drawer clears active DOM editor');
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 0);

  // Reopen thread B restores interleaved draft, while workspace switch clears all saved drafts
  await api.openThreadDrawer('pt-thr-002');
  assert.equal(api.getState().pendingComposerQuotes.length, 1);
  assert.equal(api.getState().pendingComposerQuotes[0].text, 'Thread B quote');
  assert.equal(api.readComposerPlainText(), ' Thread B follow-up');

  api.resetScopeOnWorkspaceChange('/repo/other');
  assert.equal(api.getState().pendingComposerQuotes.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(api.getState().composerDraftIds)), []);

  // 3. Running thread + empty input + inline quote -> send mode (NOT stop mode)
  await api.openThreadDrawer('pt-thr-001');
  api.clearComposerQuotes();
  api.writeComposerContent(inputEl, '');
  api.setOpenThread({ threadId: 'pt-thr-001', runState: 'RUN_STATE_RUNNING', archived: false });
  api.syncSendButtonState();
  assert.equal(api.isSendButtonStopMode(), true);
  assert.equal(sendBtn.dataset.mode, 'stop');

  api.addComposerQuote('Pure quote on running thread');
  assert.equal(api.isSendButtonStopMode(), false, 'Attached quote must keep send button in send mode');
  assert.equal(sendBtn.dataset.mode, 'send');
  assert.equal(sendBtn.classList.contains('ready'), true);

  // Pure quote send with capability enabled -> sends segments + quotes + empty message
  await api.sendChatFollowUp();
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].payload.message, '');
  assert.deepEqual(
    JSON.parse(JSON.stringify(fetchCalls[0].payload.quotes)),
    [{ label: 'Quote', text: 'Pure quote on running thread' }],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(fetchCalls[0].payload.segments)),
    [{ type: 'quote', label: 'Quote', text: 'Pure quote on running thread' }],
  );
  assert.equal(api.getState().pendingComposerQuotes.length, 0);

  // Failure rollback restores interleaved segments, quotes, and activeSlashSkill when still on target thread
  fetchCalls.length = 0;
  api.setCapabilities(['thread_message_quotes', 'thread_cancel', 'slash_commands']);
  api.setActiveSlashSkill({ name: 'code-review', command: '/code-review' });
  api.writeComposerContent(inputEl, [
    { type: 'quote', label: 'Quote', text: 'Rollback quote' },
    { type: 'text', text: ' /code-review Draft follow-up' },
  ]);
  setPostApiImpl(async () => ({ ok: false, error: 'Simulated failure' }));
  await api.sendChatFollowUp();
  assert.equal(api.readComposerPlainText(), ' /code-review Draft follow-up');
  assert.equal(api.getState().pendingComposerQuotes.length, 1);
  assert.equal(api.getState().pendingComposerQuotes[0].text, 'Rollback quote');
  assert.equal(api.getState().activeSlashSkill?.name, 'code-review');

  // P2-1: Closing thread drawer while send is in-flight must NOT restore draft/quotes/skill on failure
  let rejectInFlightSend = null;
  setPostApiImpl(
    () =>
      new Promise((resolve) => {
        rejectInFlightSend = () => resolve({ ok: false, error: 'Late failure after close' });
      }),
  );
  const inFlightClosePromise = api.sendChatFollowUp();
  api.closeThreadDrawer({ refresh: false });
  assert.equal(api.getState().openThreadId, '');
  rejectInFlightSend();
  await inFlightClosePromise;
  assert.equal(api.readComposerPlainText(), '', 'P2-1: Closing drawer before failure must not restore stale input draft');
  assert.equal(api.getState().pendingComposerQuotes.length, 0, 'P2-1: Closing drawer before failure must not restore stale quotes');
  assert.equal(api.getState().activeSlashSkill, null, 'P2-1: Closing drawer before failure must not restore stale slash skill');

  // P2-1: Switching to another thread while send is in-flight must NOT contaminate new thread on failure
  await api.openThreadDrawer('pt-thr-001');
  api.writeComposerContent(inputEl, [
    { type: 'quote', label: 'Quote', text: 'Thread 1 quote' },
    { type: 'text', text: ' Thread 1 draft' },
  ]);
  let rejectInFlightSwitch = null;
  setPostApiImpl(
    () =>
      new Promise((resolve) => {
        rejectInFlightSwitch = () => resolve({ ok: false, error: 'Late failure after switch' });
      }),
  );
  const inFlightSwitchPromise = api.sendChatFollowUp();
  await api.openThreadDrawer('pt-thr-002');
  rejectInFlightSwitch();
  await inFlightSwitchPromise;
  assert.equal(api.getState().openThreadId, 'pt-thr-002');
  assert.equal(api.readComposerPlainText(), '', 'P2-1: Switching thread before failure must not leak old input draft');
  assert.equal(api.getState().pendingComposerQuotes.length, 0, 'P2-1: Switching thread before failure must not leak old quotes');

  // Legacy backend degradation (missing thread_message_quotes capability) -> Markdown fallback
  await api.openThreadDrawer('pt-thr-001');
  api.writeComposerContent(inputEl, [
    { type: 'quote', label: 'Quote', text: 'Rollback quote' },
    { type: 'text', text: ' Draft follow-up' },
  ]);
  fetchCalls.length = 0;
  api.setCapabilities(['thread_cancel']);
  setPostApiImpl(async () => ({ ok: true, action: 'send' }));
  await api.sendChatFollowUp();
  assert.equal(fetchCalls.length, 1);
  assert.equal('quotes' in fetchCalls[0].payload, false);
  assert.equal('segments' in fetchCalls[0].payload, false);
  assert.equal(fetchCalls[0].payload.message, '> Rollback quote\n\nDraft follow-up');

  // External Codex & internal task_dossier_refresh hide [data-quote-msg]
  api.setExternalSessionId('019a0000-0000-7000-8000-000000000102');
  api.renderThreadItems([{ id: 'ast-ext', kind: 'assistant', text: 'Ext text', showFooter: true }]);
  assert.equal(stream.innerHTML.includes('data-quote-msg'), false);
  api.setExternalSessionId('');
  api.setOpenThread({ threadId: 'pt-thr-int', purpose: 'task_dossier_refresh', runState: 'RUN_STATE_IDLE' });
  api.renderThreadItems([{ id: 'ast-int', kind: 'assistant', text: 'Int text', showFooter: true }]);
  assert.equal(stream.innerHTML.includes('data-quote-msg'), false);
});

test('User bubble renders structured quotes & safe leading Markdown fallback, expandable >120 chars, XSS-escaped, without breaking mid-body >', () => {
  const { api, dom } = createQuoteSandbox();
  const stream = dom.getEl('chat-stream');

  // 1. Mid-message > (diff / comparison / shell prompt) must NOT be extracted as quote
  const midDiff = 'Check comparison a > b:\n> - old\n> + new';
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.extractLeadingMarkdownQuotes(midDiff))),
    { quotes: [], body: midDiff },
  );

  const noBlankSep = '> line1\nnot-a-quote';
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.extractLeadingMarkdownQuotes(noBlankSep))),
    { quotes: [], body: noBlankSep },
  );

  // 2. Clean leading Markdown quote fallback + body with mid-body >
  const cleanMd = '> quoted line 1\n>\n> quoted line 2\n\nBody text\n> keep literal >';
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.extractLeadingMarkdownQuotes(cleanMd))),
    {
      quotes: [{ label: 'Quote', text: 'quoted line 1\n\nquoted line 2' }],
      body: 'Body text\n> keep literal >',
    },
  );

  // Multi-quote Markdown fallback
  const multiMd = '> first block\n\n> second block\n\nExplain';
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.extractLeadingMarkdownQuotes(multiMd))),
    {
      quotes: [
        { label: 'Quote', text: 'first block' },
        { label: 'Quote', text: 'second block' },
      ],
      body: 'Explain',
    },
  );

  // P1-2: > 6000 single block, > 20 blocks, or > 24000 total chars MUST fallback cleanly with ZERO truncation; <= 20 blocks (e.g. 8) extract cleanly
  const oversizedSingle = `> ${'Z'.repeat(6050)}\n\nFollow up body`;
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.extractLeadingMarkdownQuotes(oversizedSingle))),
    { quotes: [], body: oversizedSingle },
    'P1-2: >6000 char leading > block must fall back intact without losing tail characters',
  );
  const eightBlocks = Array.from({ length: 8 }, (_, i) => `> block ${i + 1}`).join('\n\n') + '\n\nBody 8';
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.extractLeadingMarkdownQuotes(eightBlocks))),
    {
      quotes: Array.from({ length: 8 }, (_, i) => ({ label: 'Quote', text: `block ${i + 1}` })),
      body: 'Body 8',
    },
    '8 leading > blocks must be extracted cleanly under cap 20',
  );
  const twentyOneBlocks = Array.from({ length: 21 }, (_, i) => `> block ${i + 1}`).join('\n\n') + '\n\nTail';
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.extractLeadingMarkdownQuotes(twentyOneBlocks))),
    { quotes: [], body: twentyOneBlocks },
    'P1-2: >20 leading > blocks must fall back intact',
  );
  const overTotal = [5500, 5500, 5500, 5500, 2001].map((n) => `> ${'K'.repeat(n)}`).join('\n\n') + '\n\nEnd';
  assert.deepEqual(
    JSON.parse(JSON.stringify(api.extractLeadingMarkdownQuotes(overTotal))),
    { quotes: [], body: overTotal },
    'P1-2: >24000 total quoted chars must fall back intact',
  );

  // P2-2: Historical structured item.quotes preserves leading spaces/tabs on line 1
  const indentedCode = '    if (ready) {\n      return run();\n    }';
  const normalizedStructured = JSON.parse(
    JSON.stringify(
      api.normalizeMessageQuotesList([
        { label: 'Quote', text: `${indentedCode}\r\n\r\n` },
      ]),
    ),
  );
  assert.deepEqual(normalizedStructured, [{ label: 'Quote', text: indentedCode }]);

  // 3. Render structured quotes + pure quote + XSS payload + expandable quote toggle
  const longQuote = 'Long quote '.repeat(15).trim();
  api.renderThreadItems([
    {
      id: 'u-struct',
      kind: 'user',
      text: 'See <script>alert(1)</script>',
      quotes: [
        { label: 'Quote <img src=x onerror=alert(2)>', text: 'Short quote <b onclick=alert(3)>hi</b>' },
        { label: 'Quote', text: longQuote },
      ],
    },
    {
      id: 'u-pure',
      kind: 'user',
      text: '',
      quotes: [{ label: 'Quote', text: 'Pure quote only' }],
    },
    {
      id: 'u-fallback',
      kind: 'user',
      text: '> Legacy quoted block\n\nFollow-up body',
    },
    {
      id: 'u-plain',
      kind: 'user',
      text: 'Plain user message without quotes',
    },
    {
      id: 'u-indented-struct',
      kind: 'user',
      text: 'Check indent',
      quotes: [{ label: 'Quote', text: '    const lead = 1;\n      return lead;\n' }],
    },
    {
      id: 'u-oversized-md',
      kind: 'user',
      text: oversizedSingle,
    },
  ]);

  const html = stream.innerHTML;
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<b onclick=alert(3)>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;b onclick=alert(3)&gt;hi&lt;/b&gt;'));
  assert.ok(html.includes('msg-user-quotes'));
  assert.ok(html.includes('msg-user-body'));
  assert.ok(html.includes('Pure quote only'));
  assert.ok(html.includes('Legacy quoted block'));
  assert.ok(html.includes('Follow-up body'));
  assert.ok(html.includes('Plain user message without quotes'));
  assert.ok(html.includes('>    const lead = 1;\n      return lead;<'), 'P2-2: Leading indentation on first line of structured quote must be preserved in rendered HTML');
  const oversizedBubble = stream.querySelector('.msg-user[data-uid="u-oversized-md"]');
  assert.ok(oversizedBubble);
  assert.equal(oversizedBubble.classList.contains('has-quotes'), false, 'P1-2: Oversized leading > block renders as plain user message without truncation');
  assert.ok(oversizedBubble.textContent.includes('Z'.repeat(6050)));
  assert.ok(oversizedBubble.textContent.includes('Follow up body'));

  // Expandable quote (> 120 chars) toggles .is-expanded and aria-expanded
  const expandBtn = stream.querySelector('[data-quote-key="u-struct:1"]');
  assert.ok(expandBtn, 'Long quote (>120 chars) must render expandable button');
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'false');
  stream.dispatchEvent({ type: 'click', target: expandBtn });
  assert.equal(expandBtn.classList.contains('is-expanded'), true);
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'true');
  assert.ok(api.getState().expandedUserQuoteKeys.includes('u-struct:1'));

  stream.dispatchEvent({ type: 'click', target: expandBtn });
  assert.equal(expandBtn.classList.contains('is-expanded'), false);
  assert.equal(expandBtn.getAttribute('aria-expanded'), 'false');

  // 4. Long user follow-up body with quotes keeps .msg-user.clamped & .user-toggle harmonious
  const longBody = Array.from({ length: 24 }, (_, i) => `Line ${i + 1}`).join('\n');
  api.renderThreadItems([
    {
      id: 'u-long-with-quote',
      kind: 'user',
      text: longBody,
      quotes: [{ label: 'Quote', text: 'Short ref' }],
    },
  ]);
  const longBubble = stream.querySelector('.msg-user[data-uid="u-long-with-quote"]');
  const userToggleBtn = stream.querySelector('.user-toggle[data-uid="u-long-with-quote"]');
  assert.ok(longBubble && longBubble.classList.contains('clamped'));
  assert.ok(longBubble.classList.contains('has-quotes'));
  assert.ok(userToggleBtn);
  stream.dispatchEvent({ type: 'click', target: userToggleBtn });
  assert.equal(longBubble.classList.contains('clamped'), false);
});

test('Inline interleaved editing, click highlight + preview popover + source locate pulse, two-step Backspace, paste HTML strip, slash trigger after chip, and IME guard', async () => {
  const { api, dom, fetchCalls, toastCalls } = createQuoteSandbox({ withSlashAndKeydown: true });
  const inputEl = dom.getEl('chat-input');
  const stream = dom.getEl('chat-stream');
  const previewPop = dom.getEl('pt-composer-quote-preview');

  // Render assistant source steps including step-2
  api.renderThreadItems([
    { id: 'step-1', stepIndex: 1, kind: 'assistant', text: 'First step recommendation', showFooter: true },
    { id: 'step-2', stepIndex: 2, kind: 'assistant', text: 'Preset override condition summary for testing locate highlight', showFooter: true },
  ]);

  // 1. Compose `[quote1] 一致\n[quote2] 这里什么情况下是被预置覆盖`
  dom.resetSelection();
  api.addComposerQuote('First step recommendation', { label: 'Quote', sourceStepIndex: 1, sourceMsgId: 'step-1' });
  api.insertComposerPlainTextAtSelection(inputEl, '一致\n');
  api.addComposerQuote('Preset override condition summary for testing locate highlight', {
    label: 'Quote',
    sourceStepIndex: 2,
    sourceMsgId: 'step-2',
  });
  api.insertComposerPlainTextAtSelection(inputEl, '这里什么情况下是被预置覆盖');

  const chips = inputEl.querySelectorAll('.composer-quote-chip');
  assert.equal(chips.length, 2);
  const segs = api.readComposerSegments(inputEl);
  assert.equal(segs[0].type, 'quote');
  assert.equal(segs[0].sourceStepIndex, 1);
  assert.equal(segs[1].type, 'text');
  assert.ok(segs[1].text.includes('一致\n'));
  assert.equal(segs[2].type, 'quote');
  assert.equal(segs[2].sourceStepIndex, 2);
  assert.equal(segs[3].type, 'text');
  assert.ok(segs[3].text.includes('这里什么情况下是被预置覆盖'));
  assert.equal(api.readComposerLogicalText(inputEl).includes('\uFFFC'), true);
  assert.equal(api.readComposerPlainText(inputEl).includes('\uFFFC'), false);

  // 2. Clicking chip 2 highlights (.is-selected), shows preview popover, and Locate scrolls + pulses step-2
  inputEl.dispatchEvent({ type: 'click', target: chips[1] });
  assert.equal(chips[1].classList.contains('is-selected'), true);
  assert.equal(chips[1].getAttribute('aria-selected'), 'true');
  assert.equal(previewPop.hidden, false);
  assert.ok(previewPop.textContent.includes('Preset override condition summary'));

  const locateBtn = previewPop.querySelector('[data-quote-preview-action="locate"]');
  assert.ok(locateBtn, 'Locate source button must appear in quote preview popover');
  previewPop.dispatchEvent({ type: 'click', target: locateBtn });
  const step2Wrap = stream.querySelector('.assistant-wrap[data-msg-id="step-2"]');
  assert.ok(step2Wrap);
  assert.ok(step2Wrap._scrollIntoViewCalls.length >= 1, 'Locate source must call scrollIntoView on source message');
  assert.equal(step2Wrap.classList.contains('pt-source-locate-pulse'), true);

  // Missing source message -> friendly toast instead of error
  const orphanLocate = api.locateQuotedSourceMessage({ sourceStepIndex: 999, sourceMsgId: 'step-999' });
  assert.equal(orphanLocate, false);
  assert.ok(toastCalls.some((t) => t.tone === 'warn'));

  // Escape clears selected chip and closes preview
  dom.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(chips[1].classList.contains('is-selected'), false);
  assert.equal(previewPop.hidden, true);

  // 3. Two-step Backspace right after chip 2: 1st highlights, 2nd deletes ONLY chip 2
  const tok2End = api.readComposerLogicalText(inputEl).lastIndexOf('\uFFFC') + 1;
  api.setComposerSelectionOffsets(inputEl, tok2End, tok2End);
  const bs1 = {
    type: 'keydown',
    key: 'Backspace',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  api.handleChatInputKeydown(bs1);
  assert.equal(bs1.defaultPrevented, true);
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 2, 'First Backspace must highlight instead of deleting');
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip')[1].classList.contains('is-selected'), true);

  const bs2 = { ...bs1, defaultPrevented: false };
  api.handleChatInputKeydown(bs2);
  assert.equal(bs2.defaultPrevented, true);
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 1, 'Second Backspace must delete highlighted chip');
  assert.ok(api.readComposerPlainText(inputEl).includes('这里什么情况下是被预置覆盖'));

  // 4. Plain-text paste strips HTML markup and inserts text at cursor
  const htmlPasteEvt = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    clipboardData: {
      getData: (t) => (t === 'text/plain' ? 'PLAIN_PASTE' : '<b>RICH_HTML</b>'),
      files: [],
      items: [],
    },
  };
  await api.handleComposerPaste(htmlPasteEvt);
  assert.equal(htmlPasteEvt.defaultPrevented, true);
  assert.equal(api.readComposerPlainText(inputEl).includes('PLAIN_PASTE'), true);
  assert.equal(api.readComposerPlainText(inputEl).includes('RICH_HTML'), false);

  // 5. `/` trigger immediately after inline chip (`\uFFFC /co`) replaces only `/co` without disturbing chip
  api.writeComposerContent(inputEl, [
    { type: 'quote', label: 'Quote', text: 'Keep inline chip intact' },
    { type: 'text', text: ' /co' },
  ]);
  const fullSlashLogical = api.readComposerLogicalText(inputEl);
  api.setComposerSelectionOffsets(inputEl, fullSlashLogical.length, fullSlashLogical.length);
  api.syncSlashMenuFromInput();
  const slashTrig = api.extractSlashTriggerAtCursor(fullSlashLogical, fullSlashLogical.length, fullSlashLogical.length);
  assert.deepEqual(JSON.parse(JSON.stringify(slashTrig)), { query: 'co', replaceStart: 2, replaceEnd: 5 });
  api.selectSlashCommandItem({ name: 'coord', command: '/coord', source: 'workspace' });
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 1, 'Selecting slash skill must preserve inline quote chip');
  assert.equal(api.readComposerPlainText(inputEl), ' /coord ');
  api.clearActiveSlashSkill({ stripPrefix: true });
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 1, 'Clearing active skill stripPrefix must preserve inline quote chip');
  assert.equal(api.readComposerPlainText(inputEl).trim(), '');

  // 6. Send ordered interleaved segments via handleChatInputKeydown Enter (plus Shift+Enter & IME 40ms guard)
  api.writeComposerContent(inputEl, [
    { type: 'quote', label: 'Quote', text: 'First step recommendation', sourceStepIndex: 1 },
    { type: 'text', text: ' 一致\n' },
    { type: 'quote', label: 'Quote', text: 'Preset override condition summary for testing locate highlight', sourceStepIndex: 2 },
    { type: 'text', text: ' 这里什么情况下是被预置覆盖' },
  ]);

  // IME compositionend cooldown suppresses immediate Enter send
  inputEl.dispatchEvent({ type: 'compositionstart' });
  inputEl.dispatchEvent({ type: 'compositionend' });
  const imeEnter = inputEl.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: false });
  assert.equal(imeEnter.defaultPrevented, false, '40ms post-compositionend cooldown must not submit immediately');
  assert.equal(fetchCalls.length, 0);

  // Shift+Enter inserts newline (<br>) instead of sending
  const beforeLen = api.readComposerLogicalText(inputEl).length;
  api.setComposerSelectionOffsets(inputEl, beforeLen, beforeLen);
  const shiftEnter = {
    type: 'keydown',
    key: 'Enter',
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  api.handleChatInputKeydown(shiftEnter);
  assert.equal(shiftEnter.defaultPrevented, true);
  assert.equal(api.readComposerPlainText(inputEl).endsWith('\n'), true);

  // Direct sendChatFollowUp sends ordered segments + derived message & quotes
  await api.sendChatFollowUp();
  assert.equal(fetchCalls.length, 1);
  const sent = fetchCalls[0].payload;
  assert.equal(sent.quotes.length, 2);
  assert.equal(sent.segments.length, 4);
  assert.equal(sent.segments[0].type, 'quote');
  assert.equal(sent.segments[0].sourceStepIndex, 1);
  assert.equal(sent.segments[1].type, 'text');
  assert.ok(sent.segments[1].text.includes('一致\n'));
  assert.equal(sent.segments[2].type, 'quote');
  assert.equal(sent.segments[2].sourceStepIndex, 2);
  assert.equal(sent.segments[3].type, 'text');
  assert.ok(sent.segments[3].text.includes('这里什么情况下是被预置覆盖'));
});

test('User bubble interleaved segments render inline pills inside .msg-user-body, toggle highlight & locate source, clamp cleanly, and stay compatible with legacy TEXTAREA', async () => {
  const { api, dom } = createQuoteSandbox();
  const stream = dom.getEl('chat-stream');

  // 1. Interleaved user message renders .msg-user-body.is-interleaved with clickable inline pills + locate source
  api.renderThreadItems([
    { id: 'step-2', stepIndex: 2, kind: 'assistant', text: 'Source step two', showFooter: true },
    {
      id: 'u-interleaved',
      kind: 'user',
      segments: [
        { type: 'quote', label: 'Quote', text: 'First quoted text <img src=x onerror=alert(9)>', sourceStepIndex: 1 },
        { type: 'text', text: ' 一致\n' },
        { type: 'quote', label: 'Quote', text: 'Second quoted text from step 2', sourceStepIndex: 2 },
        { type: 'text', text: ' 这里什么情况下是被预置覆盖' },
      ],
    },
  ]);

  const userBubble = stream.querySelector('.msg-user[data-uid="u-interleaved"]');
  assert.ok(userBubble);
  assert.equal(userBubble.classList.contains('has-quotes'), true);
  assert.equal(userBubble.classList.contains('is-interleaved'), true);
  assert.equal(userBubble.innerHTML.includes('<img src=x onerror=alert(9)>'), false);
  const bodyEl = userBubble.querySelector('.msg-user-body');
  assert.ok(bodyEl && bodyEl.classList.contains('is-interleaved'));
  const inlineBtns = userBubble.querySelectorAll('button.msg-user-quote-inline');
  assert.equal(inlineBtns.length, 2);

  // Click 2nd inline pill -> highlights & renders preview card with locate button
  stream.dispatchEvent({ type: 'click', target: inlineBtns[1] });
  const activeInlineBtn = stream.querySelector('[data-inline-quote-key="u-interleaved:seg:2"]');
  assert.ok(activeInlineBtn && activeInlineBtn.classList.contains('is-highlighted'));
  const previewCard = userBubble.querySelector('.msg-user-inline-quote-preview');
  assert.ok(previewCard && previewCard.hidden === false);
  assert.ok(previewCard.textContent.includes('Second quoted text from step 2'));
  const inlineLocateBtn = previewCard.querySelector('[data-locate-inline-quote="u-interleaved:seg:2"]');
  assert.ok(inlineLocateBtn);
  stream.dispatchEvent({ type: 'click', target: inlineLocateBtn });
  const step2Wrap = stream.querySelector('.assistant-wrap[data-msg-id="step-2"]');
  assert.ok(step2Wrap && step2Wrap._scrollIntoViewCalls.length >= 1);
  assert.equal(step2Wrap.classList.contains('pt-source-locate-pulse'), true);

  // Close inline preview button un-highlights pill & hides preview
  const inlineCloseBtn = userBubble.querySelector('[data-close-inline-quote="u-interleaved:seg:2"]');
  assert.ok(inlineCloseBtn);
  stream.dispatchEvent({ type: 'click', target: inlineCloseBtn });
  assert.equal(previewCard.hidden, true);
  assert.equal(
    stream.querySelector('[data-inline-quote-key="u-interleaved:seg:2"]').classList.contains('is-highlighted'),
    false,
  );

  // 2. Long interleaved user message preserves .clamped & .user-toggle
  const longInterleavedText = Array.from({ length: 24 }, (_, i) => `Detail line ${i + 1}`).join('\n');
  api.renderThreadItems([
    {
      id: 'u-interleaved-long',
      kind: 'user',
      segments: [
        { type: 'quote', label: 'Quote', text: 'Compact ref' },
        { type: 'text', text: `\n${longInterleavedText}` },
      ],
    },
  ]);
  const longInterBubble = stream.querySelector('.msg-user[data-uid="u-interleaved-long"]');
  const longToggle = stream.querySelector('.user-toggle[data-uid="u-interleaved-long"]');
  assert.ok(longInterBubble && longInterBubble.classList.contains('clamped'));
  assert.ok(longToggle);
  stream.dispatchEvent({ type: 'click', target: longToggle });
  assert.equal(longInterBubble.classList.contains('clamped'), false);

  // 3. Legacy non-rich TEXTAREA backward compatibility
  const legacy = createQuoteSandbox({ richEditor: false });
  const legacyInput = legacy.dom.getEl('chat-input');
  assert.equal(legacy.api.isRichComposerEditorEl(legacyInput), false);
  legacy.api.addComposerQuote('Legacy bar quote');
  assert.equal(legacy.dom.getEl('composer-quote-bar').hidden, false);
  legacyInput.value = 'Legacy note';
  await legacy.api.sendChatFollowUp();
  assert.equal(legacy.fetchCalls.length, 1);
  assert.equal(legacy.fetchCalls[0].payload.message, 'Legacy note');
  assert.deepEqual(JSON.parse(JSON.stringify(legacy.fetchCalls[0].payload.quotes)), [
    { label: 'Quote', text: 'Legacy bar quote' },
  ]);
});

test('Review thr-428 P1-1 & P1-2: refreshBoard(scopeChanged), inline drawer close, resetScopeOnConversationChange & sourceLocatePulseTimer lifecycle', async () => {
  const { api, dom, setBoardFetchImpl } = createQuoteSandbox({ withRefreshBoard: true });
  const stream = dom.getEl('chat-stream');
  const inputEl = dom.getEl('chat-input');
  const previewPop = dom.getEl('pt-composer-quote-preview');

  api.setCachedThreads([
    { threadId: 'pt-thr-001', title: 'T1', runState: 'RUN_STATE_IDLE', archived: false },
    { threadId: 'pt-thr-002', title: 'T2', runState: 'RUN_STATE_IDLE', archived: false },
  ]);

  // Seed draft in sibling thread pt-thr-002
  await api.openThreadDrawer('pt-thr-002');
  api.writeComposerContent(inputEl, [
    { type: 'quote', label: 'Quote', text: 'Sibling T2 saved quote' },
    { type: 'text', text: ' Sibling T2 draft' },
  ]);

  // Switch to pt-thr-001 -> T2 saved in composerDraftsByThread
  await api.openThreadDrawer('pt-thr-001');
  assert.deepEqual(JSON.parse(JSON.stringify(api.getState().composerDraftIds)), ['pt-thr-002']);

  // Seed quote highlights + composer preview + locate pulse in pt-thr-001
  api.renderThreadItems([
    { id: 'step-2', stepIndex: 2, kind: 'assistant', text: 'Step 2 source body', showFooter: true },
    {
      id: 'u-long-expand',
      kind: 'user',
      segments: [
        { type: 'quote', label: 'Quote', text: 'Step 2 source body', sourceStepIndex: 2 },
        { type: 'text', text: ' check' },
      ],
    },
    {
      id: 'u-struct-exp',
      kind: 'user',
      text: 'body',
      quotes: [{ label: 'Quote', text: 'Long quote '.repeat(15).trim() }],
    },
  ]);
  const inlineBtn = stream.querySelector('[data-inline-quote-key="u-long-expand:seg:0"]');
  const structBtn = stream.querySelector('[data-quote-key="u-struct-exp:0"]');
  assert.ok(inlineBtn && structBtn);
  stream.dispatchEvent({ type: 'click', target: inlineBtn });
  stream.dispatchEvent({ type: 'click', target: structBtn });
  assert.equal(api.getState().highlightedUserQuoteKeys.length, 1);
  assert.equal(api.getState().expandedUserQuoteKeys.length, 1);

  api.addComposerQuote('Step 2 source body', { label: 'Quote', sourceStepIndex: 2, sourceMsgId: 'step-2' });
  const chipEl = inputEl.querySelectorAll('.composer-quote-chip')[0];
  inputEl.dispatchEvent({ type: 'click', target: chipEl });
  assert.equal(previewPop.hidden, false);
  const locateBtn = previewPop.querySelector('[data-quote-preview-action="locate"]');
  previewPop.dispatchEvent({ type: 'click', target: locateBtn });
  const step2Wrap = stream.querySelector('.assistant-wrap[data-msg-id="step-2"]');
  assert.equal(step2Wrap.classList.contains('pt-source-locate-pulse'), true);
  assert.equal(api.getState().hasSourceLocatePulseTimer, true);

  // 1. P1-2: closeThreadDrawer clears active pulse timer & class immediately
  api.closeThreadDrawer({ refresh: false });
  assert.equal(api.getState().hasSourceLocatePulseTimer, false);
  assert.equal(step2Wrap.classList.contains('pt-source-locate-pulse'), false);
  assert.equal(previewPop.hidden, true);

  // 2. P1-2: openThreadDrawer (switching threads) clears active pulse timer & class
  await api.openThreadDrawer('pt-thr-001');
  api.renderThreadItems([
    { id: 'step-2', stepIndex: 2, kind: 'assistant', text: 'Step 2 source body', showFooter: true },
  ]);
  api.locateQuotedSourceMessage({ sourceStepIndex: 2, sourceMsgId: 'step-2' }, { scroll: true });
  assert.equal(api.getState().hasSourceLocatePulseTimer, true);
  await api.openThreadDrawer('pt-thr-002');
  assert.equal(api.getState().hasSourceLocatePulseTimer, false);
  assert.equal(previewPop.hidden, true);
  // Draft restored in pt-thr-002
  assert.equal(api.readComposerPlainText(inputEl), ' Sibling T2 draft');

  // 3. Same-scope inline drawer eviction (threads: [], same scopeKey) clears drawer UI & pulse WITHOUT wiping sibling draft
  api.renderThreadItems([
    { id: 'step-2', stepIndex: 2, kind: 'assistant', text: 'Step 2 source body', showFooter: true },
  ]);
  api.locateQuotedSourceMessage({ sourceStepIndex: 2, sourceMsgId: 'step-2' }, { scroll: true });
  const chipT2 = inputEl.querySelectorAll('.composer-quote-chip')[0];
  inputEl.dispatchEvent({ type: 'click', target: chipT2 });
  assert.equal(previewPop.hidden, false);
  // Move back to thr-001 briefly to keep thr-002 in composerDraftsByThread, then reopen thr-001 with active pulse & evict
  await api.openThreadDrawer('pt-thr-001');
  api.renderThreadItems([
    { id: 'step-2', stepIndex: 2, kind: 'assistant', text: 'Step 2 source body', showFooter: true },
  ]);
  api.locateQuotedSourceMessage({ sourceStepIndex: 2, sourceMsgId: 'step-2' }, { scroll: true });
  setBoardFetchImpl(async () => ({ ok: true, scopeKey: '/repo/demo', threads: [] }));
  await api.refreshBoard(true);
  assert.equal(api.getState().openThreadId, '');
  assert.equal(api.getState().hasSourceLocatePulseTimer, false);
  assert.equal(previewPop.hidden, true);
  assert.equal(api.getState().pendingComposerQuotes.length, 0);
  // Same-scope eviction keeps pt-thr-002 draft
  assert.deepEqual(JSON.parse(JSON.stringify(api.getState().composerDraftIds)), ['pt-thr-002']);

  // 4. P1-1: refreshBoard(scopeChanged = true) symmetrically clears drafts, quote metadata, highlights, pulse & inline-closed drawer
  await api.openThreadDrawer('pt-thr-002');
  api.renderThreadItems([
    { id: 'step-2', stepIndex: 2, kind: 'assistant', text: 'Step 2 source body', showFooter: true },
    {
      id: 'u-hl',
      kind: 'user',
      segments: [{ type: 'quote', label: 'Quote', text: 'Step 2 source body', sourceStepIndex: 2 }],
    },
  ]);
  stream.dispatchEvent({ type: 'click', target: stream.querySelector('[data-inline-quote-key="u-hl:seg:0"]') });
  api.locateQuotedSourceMessage({ sourceStepIndex: 2, sourceMsgId: 'step-2' }, { scroll: true });
  inputEl.dispatchEvent({ type: 'click', target: inputEl.querySelectorAll('.composer-quote-chip')[0] });
  assert.equal(api.getState().highlightedUserQuoteKeys.length, 1);
  assert.equal(api.getState().hasSourceLocatePulseTimer, true);
  assert.equal(previewPop.hidden, false);

  setBoardFetchImpl(async () => ({ ok: true, scopeKey: '/repo/cross-project', threads: [] }));
  await api.refreshBoard(true);
  const stAfterCrossScope = api.getState();
  assert.equal(stAfterCrossScope.openThreadId, '');
  assert.deepEqual(JSON.parse(JSON.stringify(stAfterCrossScope.composerDraftIds)), []);
  assert.equal(stAfterCrossScope.composerQuoteMetaSize, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(stAfterCrossScope.highlightedUserQuoteKeys)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(stAfterCrossScope.expandedUserQuoteKeys)), []);
  assert.equal(stAfterCrossScope.renderedUserQuoteMetaSize, 0);
  assert.equal(stAfterCrossScope.hasSourceLocatePulseTimer, false);
  assert.equal(previewPop.hidden, true);
  assert.equal(inputEl.childNodes.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(stAfterCrossScope.composerLastSelectionOffsets)), { start: 0, end: 0 });

  // 5. P1-1/P1-2: resetScopeOnConversationChange resets pulse timer, drafts & quote UI state symmetrically
  api.setWorkspace('');
  api.setCachedThreads([
    { threadId: 'pt-thr-001', title: 'T1', runState: 'RUN_STATE_IDLE', archived: false },
  ]);
  await api.openThreadDrawer('pt-thr-001');
  api.renderThreadItems([
    { id: 'step-2', stepIndex: 2, kind: 'assistant', text: 'Step 2 source body', showFooter: true },
  ]);
  api.addComposerQuote('Conv quote');
  api.locateQuotedSourceMessage({ sourceStepIndex: 2, sourceMsgId: 'step-2' }, { scroll: true });
  assert.equal(api.getState().hasSourceLocatePulseTimer, true);
  api.resetScopeOnConversationChange('conv-other-workspace');
  assert.equal(api.getState().openThreadId, '');
  assert.deepEqual(JSON.parse(JSON.stringify(api.getState().composerDraftIds)), []);
  assert.equal(api.getState().composerQuoteMetaSize, 0);
  assert.equal(api.getState().hasSourceLocatePulseTimer, false);
  assert.equal(previewPop.hidden, true);
  assert.equal(inputEl.childNodes.length, 0);
});

test('Review thr-428 P1-3 & P2: Chromium empty [Text(""), <br>] / <div><br></div> & block caret offsets, draft focus cursor-to-end, host_command chip protection', async () => {
  const { api, dom, hostJumpCalls } = createQuoteSandbox({ withSlashAndKeydown: true });
  const inputEl = dom.getEl('chat-input');
  const sendBtn = dom.getEl('btn-send');

  api.setOpenThread({ threadId: 'pt-thr-001', runState: 'RUN_STATE_RUNNING', archived: false });

  // 1. P1-3: Chrome [Text(""), <br>] & [<br>, Text("")] after delete-all -> treated empty & cleared completely for :empty placeholder
  inputEl.replaceChildren(dom.makeTextNode(''), dom.doc.createElement('br'));
  assert.equal(api.readComposerLogicalText(inputEl), '');
  assert.equal(api.isComposerEmpty(inputEl), true);
  api.syncSendButtonState();
  assert.equal(sendBtn.dataset.mode, 'stop');
  api.normalizeRichComposerDom(inputEl);
  assert.equal(inputEl.childNodes.length, 0, '[Text(""), <br>] must normalize to zero childNodes for CSS :empty');

  inputEl.replaceChildren(dom.doc.createElement('br'), dom.makeTextNode(''));
  assert.equal(api.isComposerEmpty(inputEl), true);
  api.normalizeRichComposerDom(inputEl);
  assert.equal(inputEl.childNodes.length, 0);

  // 2. P1-3: Block empty lines <div><br></div> and <p><br></p> must NOT collapse newlines
  const divBlank1 = dom.doc.createElement('div');
  divBlank1.appendChild(dom.doc.createElement('br'));
  const divLine3 = dom.doc.createElement('div');
  const divLine3Text = dom.makeTextNode('line3');
  divLine3.appendChild(divLine3Text);
  inputEl.replaceChildren(dom.makeTextNode('line1'), divBlank1, divLine3);

  assert.equal(api.readComposerLogicalText(inputEl), 'line1\n\nline3');
  assert.equal(api.readComposerPlainText(inputEl), 'line1\n\nline3');

  // Cursor inside empty line 2 (divBlank1, 0) -> offset 6 ('line1\n'.length)
  dom.doc.activeElement = inputEl;
  const rEmptyLine = dom.makeRange();
  rEmptyLine.setStart(divBlank1, 0);
  rEmptyLine.setEnd(divBlank1, 0);
  dom.getSelection().removeAllRanges();
  dom.getSelection().addRange(rEmptyLine);
  assert.deepEqual(JSON.parse(JSON.stringify(api.getComposerSelectionOffsets(inputEl))), {
    start: 6,
    end: 6,
    collapsed: true,
    fromSaved: false,
  });

  // normalizeRichComposerDom flattens blocks, preserves exact double newline AND exact offset 6
  api.normalizeRichComposerDom(inputEl, { preserveSelection: true });
  assert.equal(api.readComposerLogicalText(inputEl), 'line1\n\nline3');
  assert.deepEqual(JSON.parse(JSON.stringify(api.getComposerSelectionOffsets(inputEl))), {
    start: 6,
    end: 6,
    collapsed: true,
    fromSaved: false,
  });

  // Two <p><br></p> blocks represent single blank line ('\n'), and cursor in block 2 text node resolves exact offset
  const p1 = dom.doc.createElement('p');
  p1.appendChild(dom.doc.createElement('br'));
  const p2 = dom.doc.createElement('p');
  const p2Txt = dom.makeTextNode('abc');
  p2.appendChild(p2Txt);
  inputEl.replaceChildren(p1, p2);
  assert.equal(api.readComposerLogicalText(inputEl), '\nabc');
  const rP2 = dom.makeRange();
  rP2.setStart(p2Txt, 2);
  rP2.setEnd(p2Txt, 2);
  dom.getSelection().removeAllRanges();
  dom.getSelection().addRange(rP2);
  assert.deepEqual(JSON.parse(JSON.stringify(api.getComposerSelectionOffsets(inputEl))), {
    start: 3,
    end: 3,
    collapsed: true,
    fromSaved: false,
  });

  // Two empty blocks -> '\n' (single newline, not collapsed)
  const divA = dom.doc.createElement('div');
  divA.appendChild(dom.doc.createElement('br'));
  const divB = dom.doc.createElement('div');
  divB.appendChild(dom.doc.createElement('br'));
  inputEl.replaceChildren(divA, divB);
  assert.equal(api.readComposerLogicalText(inputEl), '\n');

  // saveComposerDraftForThread saves accurate Chrome block newlines before normalization
  const divSave = dom.doc.createElement('div');
  divSave.appendChild(dom.makeTextNode('endLine'));
  const divMid = dom.doc.createElement('div');
  divMid.appendChild(dom.doc.createElement('br'));
  inputEl.replaceChildren(dom.makeTextNode('startLine'), divMid, divSave);
  api.saveComposerDraftForThread('pt-thr-draft-blk');
  api.writeComposerContent(inputEl, '');
  api.restoreComposerDraftForThread('pt-thr-draft-blk');
  assert.equal(api.readComposerPlainText(inputEl), 'startLine\n\nendLine');

  // 3. P2: openThreadDrawer restores draft, focuses input, and places cursor at END even if browser focus() resets to 0
  api.setCachedThreads([
    { threadId: 'pt-thr-001', title: 'T1', runState: 'RUN_STATE_IDLE', archived: false },
    { threadId: 'pt-thr-002', title: 'T2', runState: 'RUN_STATE_IDLE', archived: false },
  ]);
  await api.openThreadDrawer('pt-thr-002');
  api.writeComposerContent(inputEl, [
    { type: 'quote', label: 'Quote', text: 'Restored chip' },
    { type: 'text', text: ' Tail text' },
  ]);
  await api.openThreadDrawer('pt-thr-001');
  const origFocus = inputEl.focus;
  inputEl.focus = () => {
    origFocus();
    const r0 = dom.makeRange();
    r0.setStart(inputEl, 0);
    r0.setEnd(inputEl, 0);
    dom.getSelection().removeAllRanges();
    dom.getSelection().addRange(r0);
  };
  await api.openThreadDrawer('pt-thr-002');
  inputEl.focus = origFocus;
  const restoredLen = api.readComposerLogicalText(inputEl).length;
  assert.ok(restoredLen > 1);
  assert.equal(dom.doc.activeElement, inputEl);
  assert.deepEqual(JSON.parse(JSON.stringify(api.getComposerSelectionOffsets(inputEl))), {
    start: restoredLen,
    end: restoredLen,
    collapsed: true,
    fromSaved: false,
  });

  // 4. P2: selectSlashCommandItem host_command stops at trailing \uFFFC quote chip and preserves trailing chips/text
  api.writeComposerContent(inputEl, [
    { type: 'text', text: '/comp focus ' },
    { type: 'quote', label: 'Quote', text: 'Trailing protected quote' },
    { type: 'text', text: ' keep-tail' },
  ]);
  const logicBeforeHost = api.readComposerLogicalText(inputEl);
  api.setComposerSelectionOffsets(inputEl, 5, 5);
  api.syncSlashMenuFromInput();
  api.selectSlashCommandItem({
    name: 'compact',
    command: '/compact',
    kind: 'host_command',
    executionMode: 'main_window',
  });
  assert.equal(hostJumpCalls.length, 1);
  assert.equal(hostJumpCalls[0], '/compact focus', `Expected clean command without \\uFFFC, got ${JSON.stringify(hostJumpCalls[0])}`);
  assert.equal(hostJumpCalls[0].includes('\uFFFC'), false);
  assert.equal(inputEl.querySelectorAll('.composer-quote-chip').length, 1, 'Trailing quote chip must be preserved');
  assert.equal(api.readComposerPlainText(inputEl), ' keep-tail');
  assert.ok(logicBeforeHost.includes('\uFFFC'));
});

test('Quote limit fallback literals (20/24000) in VM-sliced functions & renderedUserQuoteMetaMap high-capacity non-eviction', () => {
  // 1. Standalone VM slice without top-level MAX_COMPOSER_* constants must still default to 20 quotes & 24000 total chars
  const appJs = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const normQuoteFn = extractBalancedFn(appJs, 'normalizeQuoteText');
  const truncQuoteFn = extractBalancedFn(appJs, 'truncateQuoteTextSafe');
  const extractMdFn = extractBalancedFn(appJs, 'extractLeadingMarkdownQuotes');
  const addQuoteFn = extractBalancedFn(appJs, 'addComposerQuote');
  const pendingQuotes = [];
  const sliceToasts = [];
  const sliceCtx = {
    Math,
    Number,
    String,
    Array,
    Boolean,
    Object,
    pendingComposerQuotes: pendingQuotes,
    canUseSelectionQuote: () => true,
    L: () => ({
      quoteLimitCountToast: (max) => `max:${max}`,
      quoteLimitCharsToast: (maxChars) => `chars:${maxChars}`,
    }),
    getComposerInputEl: () => null,
    isRichComposerEditorEl: () => false,
    hideSelectionQuotePopover: () => {},
    renderComposerQuoteBar: () => {},
    syncSendButtonState: () => {},
    flashToast: (msg) => sliceToasts.push(msg),
    quoteSeqCounter: 0,
  };
  vm.runInNewContext(
    `${normQuoteFn}\n${truncQuoteFn}\n${extractMdFn}\n${addQuoteFn}\n` +
      `this.extractLeadingMarkdownQuotes = extractLeadingMarkdownQuotes;\n` +
      `this.addComposerQuote = addComposerQuote;`,
    sliceCtx,
  );
  const twentyMd = Array.from({ length: 20 }, (_, i) => `> q${i + 1}`).join('\n\n') + '\n\nDone';
  const parsed20 = sliceCtx.extractLeadingMarkdownQuotes(twentyMd);
  assert.equal(parsed20.quotes.length, 20, 'Sliced extractLeadingMarkdownQuotes must allow 20 blocks without top-level consts');
  assert.equal(parsed20.body, 'Done');
  const twentyOneMd = Array.from({ length: 21 }, (_, i) => `> q${i + 1}`).join('\n\n') + '\n\nDone';
  assert.equal(sliceCtx.extractLeadingMarkdownQuotes(twentyOneMd).quotes.length, 0);

  for (let i = 1; i <= 20; i += 1) {
    assert.equal(sliceCtx.addComposerQuote(`sliced-${i}`), true);
  }
  assert.equal(sliceCtx.addComposerQuote('sliced-21'), false);
  assert.equal(sliceToasts[0], 'max:20');

  pendingQuotes.length = 0;
  sliceToasts.length = 0;
  assert.equal(sliceCtx.addComposerQuote('A'.repeat(6000)), true);
  assert.equal(sliceCtx.addComposerQuote('B'.repeat(6000)), true);
  assert.equal(sliceCtx.addComposerQuote('C'.repeat(6000)), true);
  assert.equal(sliceCtx.addComposerQuote('D'.repeat(6000)), true);
  assert.equal(sliceCtx.addComposerQuote('E'), false);
  assert.equal(sliceToasts[0], 'chars:24000');

  // 2. renderedUserQuoteMetaMap retains >500 inline quotes (e.g. 30 messages x 20 quotes = 600) without premature eviction
  const { api, dom } = createQuoteSandbox();
  const stream = dom.getEl('chat-stream');
  const bulkItems = Array.from({ length: 30 }, (_, msgIdx) => ({
    id: `u-bulk-${msgIdx}`,
    kind: 'user',
    segments: Array.from({ length: 20 }, (_unused, qIdx) => ({
      type: 'quote',
      label: 'Quote',
      text: `msg-${msgIdx}-quote-${qIdx}`,
    })),
  }));
  api.renderThreadItems(bulkItems);
  assert.equal(api.getState().renderedUserQuoteMetaSize, 600);
  const earliestPill = stream.querySelector('[data-inline-quote-key="u-bulk-0:seg:0"]');
  assert.ok(earliestPill);
  stream.dispatchEvent({ type: 'click', target: earliestPill });
  const previewCard = stream.querySelector('[data-inline-quote-preview-for="u-bulk-0"]');
  assert.ok(previewCard && previewCard.hidden === false);
  assert.ok(previewCard.textContent.includes('msg-0-quote-0'));
});
