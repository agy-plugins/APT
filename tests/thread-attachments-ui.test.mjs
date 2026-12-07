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

function createAttachDom() {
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
    return {
      nodeType: 3,
      nodeValue: String(val ?? ''),
      textContent: String(val ?? ''),
      parentNode: null,
    };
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
      accept: '',
      multiple: false,
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 500,
      style: {},
      _rect: { left: 120, right: 320, top: 240, bottom: 264, width: 200, height: 24 },
      classList: null,
      dataset: null,
      innerHtmlWriteCount: 0,
      clickedCount: 0,
      scrollIntoViewCount: 0,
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
        if (key === 'hidden') el.hidden = val !== 'false';
      },
      getAttribute(k) {
        return attrs.has(String(k)) ? attrs.get(String(k)) : null;
      },
      removeAttribute(k) {
        const key = String(k);
        attrs.delete(key);
        if (key === 'hidden') el.hidden = false;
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
      focus() {
        doc.activeElement = el;
      },
      click() {
        el.clickedCount += 1;
        return el.dispatchEvent({ type: 'click', bubbles: true });
      },
      scrollIntoView() {
        el.scrollIntoViewCount += 1;
      },
      addEventListener(type, fn, opts = false) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
        listeners.push({ type, fn, capture });
      },
      _getListeners() {
        return listeners;
      },
      dispatchEvent(evt) {
        const e = {
          defaultPrevented: false,
          propagationStopped: false,
          bubbles: evt?.bubbles !== undefined ? Boolean(evt.bubbles) : evt?.type !== 'error',
          preventDefault() {
            e.defaultPrevented = true;
          },
          stopPropagation() {
            e.propagationStopped = true;
          },
          target: el,
          currentTarget: el,
          ...evt,
        };
        const ancestors = [];
        let p = el.parentNode;
        while (p) {
          ancestors.unshift(p);
          p = p.parentNode;
        }
        // Capture phase on ancestors
        for (const anc of ancestors) {
          if (e.propagationStopped) break;
          for (const entry of anc._getListeners?.() || []) {
            if (entry.capture && entry.type === e.type) {
              e.currentTarget = anc;
              entry.fn(e);
            }
          }
        }
        // Target phase
        if (!e.propagationStopped) {
          for (const entry of listeners) {
            if (entry.type === e.type) {
              e.currentTarget = el;
              entry.fn(e);
            }
          }
        }
        // Bubble phase
        if (e.bubbles && !e.propagationStopped) {
          for (let i = ancestors.length - 1; i >= 0; i -= 1) {
            if (e.propagationStopped) break;
            const anc = ancestors[i];
            for (const entry of anc._getListeners?.() || []) {
              if (!entry.capture && entry.type === e.type) {
                e.currentTarget = anc;
                entry.fn(e);
              }
            }
          }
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

  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: { lang: 'en', dataset: {} },
    getElementById: (id) => getEl(id),
    createElement: (tag) => makeEl(tag),
    createDocumentFragment: () => makeFragment(),
    querySelector: (sel) => {
      if (sel === '.composer-wrap') return getEl('composer-wrap');
      if (sel === '.composer-pill') return getEl('composer-pill');
      return null;
    },
    querySelectorAll: () => [],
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

  return { doc, win, getEl, makeEl, makeTextNode, makeFragment };
}

function makeFakeFile({ name, type = '', bytes = [137, 80, 78, 71], dataUrl = '', failRead = false } = {}) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const resolvedDataUrl = dataUrl || `data:${type || 'application/octet-stream'};base64,${Buffer.from(arr).toString('base64')}`;
  return {
    name,
    type,
    size: arr.byteLength,
    _bytes: arr,
    _dataUrl: resolvedDataUrl,
    _failRead: failRead,
    async arrayBuffer() {
      if (failRead) throw new Error('Read failed');
      return arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength);
    },
  };
}

class FakeFileReader {
  constructor() {
    this.onload = null;
    this.onerror = null;
    this.result = null;
    this.error = null;
  }
  readAsDataURL(file) {
    Promise.resolve().then(() => {
      if (file?._failRead) {
        this.error = new Error('Simulated file read failure');
        this.onerror?.();
        return;
      }
      this.result = file?._dataUrl || '';
      this.onload?.();
    });
  }
}

function createAttachSandbox(options = {}) {
  const appJs = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const constSlice = sliceBetween(appJs, 'const BOARD_POLL_MS', '\n  const params =');
  const i18nSlice = sliceBetween(appJs, 'const I18N = {', '\n  let curLocale =');
  const iconsSlice = sliceBetween(appJs, 'const ICONS = {', '\n  // ---------- Application State ----------');
  const escSlice = sliceBetween(appJs, 'const esc = (s) =>', '\n  const isPanelHidden =');
  const relTimeSlice = sliceBetween(appJs, 'function relTimeAgo(isoStr) {', '\n  function formatWatchdogPatrolTime(');
  const fmtDurSlice = sliceBetween(appJs, 'function fmtWorkedDuration(sec) {', '\n  function formatModelDisplay(');
  const traceHdrSlice = sliceBetween(appJs, 'function normalizeActivityText(raw) {', '\n  function formatToolLabel(');
  const mdAndMediaSlice = sliceBetween(
    appJs,
    'function extractFileExtBadge(label, uri) {',
    '\n  // ---------- Swarm-Style Overview Cards, .o2-th Cards & Dual Navigation ----------',
  );
  const attachModuleSlice = sliceBetween(
    appJs,
    '// ---------- View B Composer Attachments, Workspace Files & Media Preview (#54) ----------',
    '\n  // ---------- View B Context Window Ring & Detail Popover (#54) ----------',
  );
  const docClickSlice = sliceBetween(
    appJs,
    "\n  document.addEventListener('click', (e) => {",
    "\n  if (elToast) {",
  );
  const docKeyStart = appJs.indexOf("\n  document.addEventListener('keydown', (e) => {");
  const docKeyCloseRel = appJs.slice(docKeyStart).search(/\n  \}\);/);
  const docKeydownSlice = appJs.slice(docKeyStart, docKeyStart + docKeyCloseRel + 5);

  const dom = createAttachDom();
  for (const id of [
    'board-screen',
    'thread-screen',
    'settings-screen',
    'task-dossier-screen',
    'composer-wrap',
    'composer-pill',
    'composer-model-banner',
    'composer-quote-bar',
    'composer-attach-bar',
    'composer-skill-bar',
    'composer-host-cmd-banner',
    'composer-meta',
    'chat-stream',
    'chat-input',
    'btn-send',
    'live-bar',
    'pt-attach-menu',
    'pt-attach-file-input',
    'pt-quote-popover',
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
    'pt-modal-backdrop',
    'pt-modal',
    'pt-modal-title',
    'pt-modal-close',
    'pt-modal-thread',
    'pt-modal-wt-info',
    'pt-modal-warn',
    'pt-modal-remove-row',
    'pt-modal-branch-row',
    'pt-modal-force-row',
    'pt-modal-batch-list',
    'pt-modal-media-box',
    'pt-modal-err',
    'pt-modal-cancel',
    'pt-modal-confirm',
  ]) {
    dom.getEl(id);
  }
  const wrapEl = dom.getEl('composer-wrap');
  const pillEl = dom.getEl('composer-pill');
  pillEl.className = 'composer-pill';
  const menuEl = dom.getEl('pt-attach-menu');
  const inputFileEl = dom.getEl('pt-attach-file-input');
  inputFileEl.tagName = 'INPUT';
  wrapEl.appendChild(menuEl);
  wrapEl.appendChild(inputFileEl);
  wrapEl.appendChild(pillEl);
  pillEl.appendChild(dom.getEl('composer-model-banner'));
  pillEl.appendChild(dom.getEl('composer-quote-bar'));
  pillEl.appendChild(dom.getEl('composer-attach-bar'));
  pillEl.appendChild(dom.getEl('composer-skill-bar'));
  pillEl.appendChild(dom.getEl('chat-input'));
  pillEl.appendChild(dom.getEl('composer-meta'));

  dom.getEl('composer-quote-bar').hidden = true;
  dom.getEl('composer-attach-bar').hidden = true;
  dom.getEl('composer-skill-bar').hidden = true;
  dom.getEl('composer-model-banner').hidden = true;
  dom.getEl('composer-host-cmd-banner').hidden = true;
  dom.getEl('pt-attach-menu').hidden = true;
  dom.getEl('pt-attach-file-input').hidden = true;
  dom.getEl('pt-quote-popover').hidden = true;
  dom.getEl('pt-ctx-popover').hidden = true;
  dom.getEl('pt-model-menu').hidden = true;
  dom.getEl('pt-slash-menu').hidden = true;
  dom.getEl('pt-modal-backdrop').hidden = true;
  dom.getEl('pt-modal-media-box').hidden = true;
  dom.getEl('pt-modal-batch-list').hidden = true;
  dom.getEl('board-screen').hidden = true;
  dom.getEl('thread-screen').hidden = false;
  dom.getEl('settings-screen').hidden = true;
  dom.getEl('task-dossier-screen').hidden = true;

  const fetchCalls = [];
  const toastCalls = [];
  let postApiImpl = options.postApiImpl || (async () => ({ ok: true, action: 'send' }));
  let getApiImpl =
    options.getApiImpl ||
    (async () => ({ ok: true, rootLabel: 'worktree', total: 0, truncated: false, files: [] }));
  let refreshThreadImpl = options.refreshThreadImpl || (async () => {});

  const defaultModels = options.selectableModels || [
    {
      id: 'gemini-3-pro',
      modelId: 'gemini-3-pro',
      modelEnum: 'MODEL_PLACEHOLDER_M26',
      label: 'Gemini 3.1 Pro (High)',
      supportsImages: true,
      supportedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'],
    },
    {
      id: 'claude-4-sonnet',
      modelId: 'claude-4-sonnet',
      modelEnum: 'MODEL_CLAUDE_SONNET',
      label: 'Claude Sonnet 4',
      supportsImages: true,
      supportedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    },
    {
      id: 'legacy-no-mimes',
      modelId: 'legacy-no-mimes',
      label: 'Legacy No-MIME Model',
      supportsImages: true,
    },
  ];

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
    Uint8Array,
    URLSearchParams,
    AbortController,
    CSS: { escape: (x) => String(x) },
    FileReader: options.noFileReader ? undefined : FakeFileReader,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
    navigator: { platform: options.platform || 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' },
    document: dom.doc,
    window: dom.win,
    postApiImpl: async (p, g, payload, opts) => {
      fetchCalls.push({ method: 'POST', p, g, payload, opts });
      return postApiImpl(p, g, payload, opts);
    },
    getApiImpl: async (p, g, opts) => {
      fetchCalls.push({ method: 'GET', p, g, opts });
      return getApiImpl(p, g, opts);
    },
    refreshThreadImpl: async (...args) => refreshThreadImpl(...args),
    loadSelectableModelsImpl: options.loadSelectableModelsImpl || null,
    toastCalls,
  };

  vm.runInNewContext(
    `
    ${constSlice}
    ${i18nSlice}
    let curLocale = ${JSON.stringify(options.locale || 'zh-CN')};
    const L = () => I18N[curLocale] || I18N.en;
    ${iconsSlice}
    ${escSlice}
    ${relTimeSlice}
    ${fmtDurSlice}
    ${traceHdrSlice}

    let workspace = '/repo/demo';
    let coordinatorId = 'coord-1';
    let activeScopeKey = '/repo/demo';
    let lastHostConvId = '';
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
    let openThreadObj = ${JSON.stringify(
      options.openThreadObj || {
        threadId: 'pt-thr-001',
        localId: 'thr-001',
        title: 'Attachment test thread',
        engine: 'antigravity',
        model: 'gemini-3-pro',
        modelDisplayName: 'Gemini 3.1 Pro (High)',
        runState: 'RUN_STATE_IDLE',
        hasPendingBgTask: false,
        archived: false,
      },
    )};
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
    let openExternalCodexReqSeq = 0;
    let openExternalCodexAbortController = null;
    let externalCodexSessions = [];
    let externalCodexArchivedSessions = [];
    let dossierReturnTaskKey = '';
    let dossierReturnView = 'overview';
    let dossierReturnDocPath = '';
    let dossierReturnInternalThreadId = '';
    let openDossierTaskKey = '';
    let serverCapabilities = new Set(${JSON.stringify(
      options.capabilities || ['thread_attachments', 'thread_message_quotes', 'thread_cancel', 'slash_commands'],
    )});
    let pendingComposerQuotes = [];
    let quoteSeqCounter = 0;
    let selectionQuotePopoverOpen = false;
    let selectionQuoteSyncRaf = null;
    let selectionQuoteEventsBound = false;
    let pendingComposerAttachments = [];
    let attachSeqCounter = 0;
    let attachMenuOpen = false;
    let attachWsSearchMode = false;
    let attachWsSearchQuery = '';
    let attachWsSearchResults = [];
    let attachWsSearchTotal = 0;
    let attachWsSearchTruncated = false;
    let attachWsSearchRootLabel = 'workspace';
    let attachWsSearchLoading = false;
    let attachWsSearchError = '';
    let attachWsSearchReqSeq = 0;
    let attachWsSearchActiveIdx = 0;
    let attachWsSearchTimer = null;
    let attachWsSearchAbortController = null;
    let attachDragDepth = 0;
    let attachEventsBound = false;
    let threadVisibleCount = THREAD_HISTORY_PAGE_SIZE;
    const expandedUserMsgIds = new Set();
    const expandedUserQuoteKeys = new Set();
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    let selectableModels = ${JSON.stringify(defaultModels)};
    let codexDefaultModel = 'gpt-5.4';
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
    const elComposerMeta = document.getElementById('composer-meta');
    const elExtReadonlyFooter = document.getElementById('ext-readonly-footer');
    const elExtSessionMetaBar = document.getElementById('ext-session-meta-bar');
    const elBtnExtDetailRefresh = document.getElementById('btn-ext-detail-refresh');
    const elModelMenu = document.getElementById('pt-model-menu');
    const elSlashMenu = document.getElementById('pt-slash-menu');
    const elAttachMenu = document.getElementById('pt-attach-menu');
    const elAttachFileInput = document.getElementById('pt-attach-file-input');
    const elComposerAttachBar = document.getElementById('composer-attach-bar');
    const elComposerSkillBar = document.getElementById('composer-skill-bar');
    const elComposerHostCmdBanner = document.getElementById('composer-host-cmd-banner');
    const elBtnChatCoord = document.getElementById('btn-chat-coord');
    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalForceRow = document.getElementById('pt-modal-force-row');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    const elBtnOpenCoord = null;
    const elGoalCard = null;
    const elBtnCardCoord = null;
    const elBtnRebindCoord = null;

    const buildScopePayload = (extra = {}) => ({ workspacePath: workspace, coordinatorId: 'coord-1', ...extra });
    const postApi = (p, g, payload, opts) => postApiImpl(p, g, payload, opts);
    const getApi = (p, g, opts) => getApiImpl(p, g, opts);
    const fetchJsonWithTimeout = async (url, reqOpts, extraOpts) => {
      const data = await getApiImpl(url, reqOpts, extraOpts);
      return { data, res: { ok: Boolean(data?.ok !== false) } };
    };
    const refreshOpenThread = (...args) => refreshThreadImpl(...args);
    const refreshBoard = async () => {};
    const abortOpenThreadRequest = () => {};
    const abortOpenExternalCodexRequest = () => {};
    const closeModelMenu = () => { modelMenuOpen = false; };
    const closeSlashMenu = () => { slashMenuOpen = false; };
    const resetSlashComposerState = () => { closeSlashMenu(); activeSlashSkill = null; };
    const clearActiveSlashSkill = () => { activeSlashSkill = null; };
    const renderComposerSkillBar = () => {};
    const getAuthorizedActiveSkillName = () => (activeSlashSkill?.name || '');
    const detectHostCommandTrigger = () => null;
    const clearHostCommandBanner = () => { pendingHostCmdPrompt = null; };
    const closeThreadContextPopover = () => { ctxPopoverOpen = false; };
    const resetThreadContextPopoverState = () => { ctxPopoverOpen = false; };
    const clearSelectionQuote = () => { pendingComposerQuotes = []; };
    const hideSelectionQuotePopover = () => { selectionQuotePopoverOpen = false; };
    const clearComposerQuotes = () => { pendingComposerQuotes = []; };
    const renderComposerQuoteBar = () => {};
    const formatComposerQuotesAsMarkdown = () => '';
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
    const refreshOpenExternalCodexSession = async () => {};
    const loadSelectableModels = async (force = false) => {
      if (typeof loadSelectableModelsImpl === 'function') {
        const res = await loadSelectableModelsImpl(force, {
          setModels: (list) => { selectableModels = Array.isArray(list) ? list : []; },
          getModels: () => selectableModels,
        });
        if (Array.isArray(res)) selectableModels = res;
      }
      return selectableModels;
    };
    const loadMemory = () => {};
    const setLiveStatus = () => {};
    const syncSettingsUpdateDot = () => {};
    const loadSlashCatalog = () => {};
    const isModalBackdropOpen = () => !elModalBackdrop.hidden;

    ${extractBalancedFn(appJs, 'supportsSlashCommands')}
    ${extractBalancedFn(appJs, 'supportsThreadCancel')}
    ${extractBalancedFn(appJs, 'supportsCompactStatePayload')}
    ${extractBalancedFn(appJs, 'supportsCoordinatorTaskDossier')}
    ${extractBalancedFn(appJs, 'supportsThreadMessageQuotes')}
    ${extractBalancedFn(appJs, 'supportsThreadAttachments')}
    ${extractBalancedFn(appJs, 'syncModalConfirmButton')}
    ${extractBalancedFn(appJs, 'resetExtraModalBoxes')}
    ${extractBalancedFn(appJs, 'closePtModal')}
    ${extractBalancedFn(appJs, 'resetScopeOnWorkspaceChange')}
    ${extractBalancedFn(appJs, 'syncSendButtonState')}
    ${extractBalancedFn(appJs, 'applyExternalReadOnlyUiState')}
    ${extractBalancedFn(appJs, 'applyInternalDossierReadOnlyUiState')}
    ${extractBalancedFn(appJs, 'openExternalCodexSessionDrawer')}
    ${mdAndMediaSlice}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'addExpandedUserMsgId')}
    ${sliceBetween(appJs, 'function renderThreadItems(items, scrollForceBottom = false, opts = {}) {', '\n  function autoResizeInput(')}
    ${extractBalancedFn(appJs, 'autoResizeInput')}
    ${extractBalancedFn(appJs, 'openThreadDrawer')}
    ${extractBalancedFn(appJs, 'closeThreadDrawer')}
    ${extractBalancedFn(appJs, 'sendChatFollowUp')}
    ${extractBalancedFn(appJs, 'isSendButtonStopMode')}
    ${attachModuleSlice}
    ${extractBalancedFn(appJs, 'switchBoardTab')}
    ${docClickSlice}
    ${docKeydownSlice}

    const applyLocaleTest = (loc) => {
      curLocale = I18N[loc] ? loc : 'en';
      document.documentElement.lang = curLocale;
      syncThreadAttachmentsLocale();
      if (activeModalCtx?.mode === 'media_preview') syncMediaPreviewModalLocale();
      if (Array.isArray(lastRenderedItems)) renderThreadItems(lastRenderedItems, false);
    };

    bindThreadAttachmentsEvents();

    this.api = {
      I18N,
      applyLocaleTest,
      supportsThreadAttachments,
      canUseThreadAttachments,
      getThreadAttachmentPolicy,
      validateBinaryMimeAgainstPolicy,
      validatePendingAttachmentsForThread,
      addComposerAttachmentFiles,
      addWorkspaceFileAttachment,
      removeComposerAttachmentAt,
      clearComposerAttachments,
      renderComposerAttachBar,
      openAttachMenu,
      closeAttachMenu,
      toggleAttachMenu,
      fetchAttachWorkspaceFiles,
      scheduleAttachWorkspaceFileSearch,
      enterAttachWorkspaceSearchMode,
      exitAttachWorkspaceSearchMode,
      moveAttachWorkspaceSelection,
      openAttachmentPreviewModal,
      handleComposerPaste,
      handleComposerDragEnter,
      handleComposerDragOver,
      handleComposerDragLeave,
      handleComposerDrop,
      resetThreadAttachmentsState,
      formatAttachmentBytes,
      buildThreadMediaUrl,
      normalizeMessageAttachmentsList,
      buildUserMessageBubbleHtml,
      renderThreadHeader,
      renderThreadItems,
      bindStreamInteractiveElements,
      openThreadDrawer,
      closeThreadDrawer,
      openExternalCodexSessionDrawer,
      applyExternalReadOnlyUiState,
      applyInternalDossierReadOnlyUiState,
      closePtModal,
      resetExtraModalBoxes,
      resetScopeOnWorkspaceChange,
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
      setSelectableModels: (list) => { selectableModels = list; },
      setPendingModel: (tid, modelId) => {
        if (modelId) pendingModelByThread.set(tid, { id: modelId, modelId, label: modelId });
        else pendingModelByThread.delete(tid);
      },
      setModalCtx: (m) => { activeModalCtx = m; },
      setExternalSessionId: (sid) => { openExternalCodexSessionId = sid; },
      getState: () => ({
        openThreadId,
        openThreadObj,
        openExternalCodexSessionId,
        pendingComposerAttachments: JSON.parse(JSON.stringify(pendingComposerAttachments)),
        attachMenuOpen,
        attachWsSearchMode,
        attachWsSearchQuery,
        attachWsSearchResults: JSON.parse(JSON.stringify(attachWsSearchResults)),
        attachWsSearchRootLabel,
        attachWsSearchTruncated,
        attachWsSearchActiveIdx,
        attachWsSearchError,
        attachDragDepth,
        activeModalCtx,
        sendFollowUpInFlight,
        curLocale,
      }),
    };
    `,
    ctx,
  );

  return {
    dom,
    api: ctx.api,
    fetchCalls,
    toastCalls,
    setPostApiImpl: (fn) => {
      postApiImpl = fn;
    },
    setGetApiImpl: (fn) => {
      getApiImpl = fn;
    },
    setRefreshThreadImpl: (fn) => {
      refreshThreadImpl = fn;
    },
  };
}

test('Static hygiene: trilingual I18N parity, zero U+00B7, strict LF, rev 28, 19 CSS infinite blocks, HTML/CSS contracts', () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const testSrc = readFileSync(TEST_SELF_PATH, 'utf8');

  for (const [label, content] of [
    ['app.js', appJs],
    ['theme.css', themeCss],
    ['index.html', indexHtml],
    ['thread-attachments-ui.test.mjs', testSrc],
  ]) {
    if (label.endsWith('.mjs')) {
      assert.equal(content.includes('\r'), false, `${label} must use strict LF line endings`);
    }
    assert.equal(content.includes('\u00b7'), false, `${label} must not contain U+00B7 middle dot`);
  }

  // Zero native dialogs
  assert.equal(/\b(?:alert|confirm|prompt)\s*\(/.test(appJs), false, 'app.js must never call native alert/confirm/prompt');
  assert.equal(/window\.open\s*\(/.test(appJs), false, 'app.js must never call window.open');

  // Preserve EXPECTED_SERVER_API_REVISION = 28
  assert.match(appJs, /const EXPECTED_SERVER_API_REVISION = 28;/);

  // Strictly 19 infinite CSS animations preserved (strip comments first)
  const cssNoComments = themeCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const infiniteMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infiniteMatches.length, 19, `Expected strictly 19 infinite CSS matches, got ${infiniteMatches.length}`);

  // z-index: 47 and required HTML placement
  assert.match(themeCss, /\.pt-attach-menu\s*\{[^}]*z-index:\s*47;/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.pt-attach-menu-card/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.composer-attach-chip/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.composer-pill\.is-drag-over/);
  assert.match(themeCss, /:root\[data-theme="light"\]\s+\.pt-modal-media-box/);
  assert.match(themeCss, /\.msg-user\.has-attachments\.clamped\s*\{/);
  assert.match(themeCss, /\.msg-user\.has-attachments\.clamped\s*>\s*\.msg-user-body\s*\{/);

  const pillStart = indexHtml.indexOf('<div class="composer-pill">');
  const quoteBarPos = indexHtml.indexOf('<div id="composer-quote-bar"', pillStart);
  const attachBarPos = indexHtml.indexOf('<div id="composer-attach-bar"', pillStart);
  const skillBarPos = indexHtml.indexOf('<div id="composer-skill-bar"', pillStart);
  assert.ok(pillStart > 0 && quoteBarPos > pillStart && attachBarPos > quoteBarPos && skillBarPos > attachBarPos);
  assert.match(indexHtml, /id="pt-attach-menu"/);
  assert.match(indexHtml, /id="pt-attach-file-input"/);
  assert.match(indexHtml, /id="pt-modal-media-box"/);

  // Trilingual I18N parity across en, zh-CN, zh-TW
  const sb = createAttachSandbox();
  const { I18N } = sb.api;
  const enAttachKeys = Object.keys(I18N.en).filter((k) => k.startsWith('attach')).sort();
  const zhCnAttachKeys = Object.keys(I18N['zh-CN']).filter((k) => k.startsWith('attach')).sort();
  const zhTwAttachKeys = Object.keys(I18N['zh-TW']).filter((k) => k.startsWith('attach')).sort();
  assert.equal(enAttachKeys.length, 36);
  assert.deepEqual(zhCnAttachKeys, enAttachKeys);
  assert.deepEqual(zhTwAttachKeys, enAttachKeys);

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const k of enAttachKeys) {
      assert.equal(typeof I18N[loc][k], typeof I18N.en[k], `Locale ${loc} key ${k} type mismatch`);
      if (typeof I18N[loc][k] === 'function') {
        const rendered = I18N[loc][k](5, 4, 'foo.bin', 'Ctrl+V');
        assert.ok(rendered && typeof rendered === 'string');
        assert.equal(rendered.includes('\u00b7'), false);
        assert.equal(rendered.includes('undefined'), false);
      } else {
        assert.equal(I18N[loc][k].includes('\u00b7'), false);
      }
    }
  }
});

test('Capability gating, model/engine MIME policy, and read-only lock block unauthorized attachment paths', async () => {
  // 1. Legacy backend without thread_attachments hides + button and no-ops safely
  const legacySb = createAttachSandbox({ capabilities: ['thread_message_quotes'] });
  assert.equal(legacySb.api.supportsThreadAttachments(), false);
  assert.equal(legacySb.api.canUseThreadAttachments(), false);
  legacySb.api.renderThreadHeader(legacySb.api.getState().openThreadObj);
  assert.equal(legacySb.dom.getEl('composer-meta').innerHTML.includes('btn-comp-attach'), false);
  assert.equal(legacySb.api.openAttachMenu(), false);
  const resAddLegacy = await legacySb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'a.png', type: 'image/png' }),
  ]);
  assert.equal(resAddLegacy, 0);
  assert.equal(legacySb.fetchCalls.length, 0);

  // 2. Antigravity + Gemini supports PDF & images
  const sb = createAttachSandbox();
  assert.equal(sb.api.supportsThreadAttachments(), true);
  assert.equal(sb.api.canUseThreadAttachments(), true);
  sb.api.renderThreadHeader(sb.api.getState().openThreadObj);
  assert.equal(sb.dom.getEl('composer-meta').innerHTML.includes('btn-comp-attach'), true);

  const geminiPolicy = sb.api.getThreadAttachmentPolicy();
  assert.equal(geminiPolicy.allowPdf, true);
  assert.equal(geminiPolicy.isCodex, false);

  const geminiAdd = await sb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'shot.png', type: 'image/png' }),
    makeFakeFile({ name: 'spec.pdf', type: 'application/pdf', bytes: [37, 80, 68, 70] }),
  ]);
  assert.equal(geminiAdd, 2);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 2);
  sb.api.clearComposerAttachments();

  // 3. Antigravity + Claude (no application/pdf) allows PNG and blocks PDF with toast
  sb.api.setPendingModel('pt-thr-001', 'claude-4-sonnet');
  const claudePolicy = sb.api.getThreadAttachmentPolicy();
  assert.equal(claudePolicy.allowPdf, false);
  const claudeAdd = await sb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'spec.pdf', type: 'application/pdf', bytes: [37, 80, 68, 70] }),
  ]);
  assert.equal(claudeAdd, 0);
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachModelPdfBlockedToast);

  // 4. Antigravity model missing supportedMimeTypes falls back to 6 base image MIMEs
  sb.api.setPendingModel('pt-thr-001', 'legacy-no-mimes');
  const fallbackPolicy = sb.api.getThreadAttachmentPolicy();
  assert.equal(fallbackPolicy.allowPdf, false);
  assert.ok(fallbackPolicy.allowedImageMimes.includes('image/heic'));
  assert.ok(fallbackPolicy.allowedImageMimes.includes('image/heif'));
  const heicAdd = await sb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'photo.heic', type: 'image/heic' }),
    makeFakeFile({ name: 'archive.zip', type: 'application/zip' }),
  ]);
  assert.equal(heicAdd, 1);
  assert.equal(sb.api.getState().pendingComposerAttachments[0].name, 'photo.heic');

  // 5. Codex CLI allows PNG/JPEG/WebP/GIF only, rejects PDF & HEIC with clear toast
  sb.api.clearComposerAttachments();
  sb.api.setOpenThread({
    threadId: 'pt-thr-codex',
    engine: 'codex',
    model: 'gpt-5.4',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  const codexPolicy = sb.api.getThreadAttachmentPolicy();
  assert.equal(codexPolicy.isCodex, true);
  assert.equal(codexPolicy.allowPdf, false);
  const codexBlocked = await sb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'codex.pdf', type: 'application/pdf', bytes: [37, 80, 68, 70] }),
    makeFakeFile({ name: 'photo.heic', type: 'image/heic' }),
    makeFakeFile({ name: 'ok.webp', type: 'image/webp' }),
  ]);
  assert.equal(codexBlocked, 1);
  assert.equal(sb.api.getState().pendingComposerAttachments[0].name, 'ok.webp');
  assert.ok(sb.toastCalls.some((x) => x.msg === sb.api.I18N['zh-CN'].attachCodexPdfBlockedToast));
  assert.ok(sb.toastCalls.some((x) => x.msg === sb.api.I18N['zh-CN'].attachCodexTypeBlockedToast('photo.heic')));

  // 6. Read-only guards: External Codex, task_dossier_refresh, archived, disabled input, open modal
  sb.api.setExternalSessionId('codex:ext-1');
  assert.equal(sb.api.canUseThreadAttachments(), false);
  sb.api.setExternalSessionId('');

  sb.api.setOpenThread({
    threadId: 'pt-thr-dossier',
    purpose: 'task_dossier_refresh',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  assert.equal(sb.api.canUseThreadAttachments(), false);
  sb.api.renderThreadHeader(sb.api.getState().openThreadObj);
  assert.equal(sb.dom.getEl('composer-meta').innerHTML.includes('btn-comp-attach'), false);

  sb.api.setOpenThread({ threadId: 'pt-thr-arch', runState: 'RUN_STATE_IDLE', archived: true });
  assert.equal(sb.api.canUseThreadAttachments(), false);

  sb.api.setOpenThread({ threadId: 'pt-thr-normal', runState: 'RUN_STATE_IDLE', archived: false });
  sb.dom.getEl('chat-input').disabled = true;
  assert.equal(sb.api.canUseThreadAttachments(), false);
  sb.dom.getEl('chat-input').disabled = false;

  sb.dom.getEl('pt-modal-backdrop').hidden = false;
  assert.equal(sb.api.canUseThreadAttachments(), false);
  sb.dom.getEl('pt-modal-backdrop').hidden = true;
});

test('+ menu workspace search race guard, keyboard nav, paste, drag-drop, limits, modal preview & single removal', async () => {
  let resolveFirst;
  let resolveSecond;
  let callIndex = 0;
  const sb = createAttachSandbox({
    getApiImpl: async (rawUrl) => {
      const parsed = new URL(rawUrl, 'http://localhost');
      assert.equal(parsed.pathname, '/api/workspace_files');
      assert.equal(parsed.searchParams.get('threadId'), 'pt-thr-001');
      assert.equal(parsed.searchParams.get('limit'), '60');
      assert.equal(parsed.searchParams.get('workspacePath'), '/repo/demo');
      assert.equal(parsed.searchParams.get('coordinatorId'), 'coord-1');
      callIndex += 1;
      if (callIndex === 1) {
        return {
          ok: true,
          rootLabel: 'worktree',
          total: 2,
          truncated: false,
          files: [
            { path: 'src/app.js', name: 'app.js', dir: 'src', ext: 'JS' },
            { path: 'README.md', name: 'README.md', dir: '', ext: 'MD' },
          ],
        };
      }
      if (callIndex === 2) {
        return new Promise((r) => {
          resolveFirst = r;
        });
      }
      return new Promise((r) => {
        resolveSecond = r;
      });
    },
  });

  // Open menu and enter workspace search mode
  assert.equal(sb.api.openAttachMenu(), true);
  assert.equal(sb.api.getState().attachMenuOpen, true);
  assert.equal(sb.dom.getEl('pt-attach-menu').hidden, false);

  const entered = sb.api.enterAttachWorkspaceSearchMode();
  assert.equal(entered, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sb.api.getState().attachWsSearchMode, true);
  assert.equal(sb.api.getState().attachWsSearchRootLabel, 'worktree');
  assert.ok(sb.dom.getEl('pt-attach-menu').innerHTML.includes(sb.api.I18N['zh-CN'].attachWsScopeWorktree));

  // Keyboard navigation in workspace results (ArrowDown / ArrowUp / Enter)
  sb.api.moveAttachWorkspaceSelection(1);
  assert.equal(sb.api.getState().attachWsSearchActiveIdx, 1);
  sb.api.moveAttachWorkspaceSelection(-1);
  assert.equal(sb.api.getState().attachWsSearchActiveIdx, 0);

  // Race guard: start slow query 'old', then start fast query 'app', resolve 'app' BEFORE 'old'
  const pSlow = sb.api.fetchAttachWorkspaceFiles('old');
  const pFast = sb.api.fetchAttachWorkspaceFiles('app');
  resolveSecond({
    ok: true,
    rootLabel: 'worktree',
    total: 1,
    truncated: false,
    files: [{ path: 'src/fresh.mjs', name: 'fresh.mjs', dir: 'src', ext: 'MJS' }],
  });
  await pFast;
  assert.equal(sb.api.getState().attachWsSearchResults.length, 1);
  assert.equal(sb.api.getState().attachWsSearchResults[0].path, 'src/fresh.mjs');

  resolveFirst({
    ok: true,
    rootLabel: 'worktree',
    total: 1,
    truncated: false,
    files: [{ path: 'src/stale.mjs', name: 'stale.mjs', dir: 'src', ext: 'MJS' }],
  });
  await pSlow;
  // Stale response must be dropped!
  assert.equal(sb.api.getState().attachWsSearchResults[0].path, 'src/fresh.mjs');

  // Add via workspace file entry + duplicate guard
  const addWs1 = sb.api.addWorkspaceFileAttachment(sb.api.getState().attachWsSearchResults[0]);
  assert.equal(addWs1, true);
  const addWsDup = sb.api.addWorkspaceFileAttachment(sb.api.getState().attachWsSearchResults[0]);
  assert.equal(addWsDup, false);
  assert.ok(sb.toastCalls.at(-1)?.msg.includes('src/fresh.mjs'));

  // Escape & outside click close attach menu
  sb.dom.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(sb.api.getState().attachMenuOpen, false);

  // Paste: image-only calls preventDefault; image+text does NOT call preventDefault
  const imageOnlyPasteEvt = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    clipboardData: {
      getData: () => '',
      items: [
        {
          kind: 'file',
          type: 'image/png',
          getAsFile: () => makeFakeFile({ name: 'pasted.png', type: 'image/png', bytes: [1, 2, 3, 4] }),
        },
      ],
    },
  };
  await sb.api.handleComposerPaste(imageOnlyPasteEvt);
  assert.equal(imageOnlyPasteEvt.defaultPrevented, true);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 2);

  const imageAndTextPasteEvt = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    clipboardData: {
      getData: (t) => (t === 'text/plain' ? 'keep this text' : ''),
      items: [
        {
          kind: 'file',
          type: 'image/jpeg',
          getAsFile: () => makeFakeFile({ name: 'pasted2.jpg', type: 'image/jpeg', bytes: [5, 6, 7, 8] }),
        },
      ],
    },
  };
  await sb.api.handleComposerPaste(imageAndTextPasteEvt);
  assert.equal(imageAndTextPasteEvt.defaultPrevented, false);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 3);

  // Drag & Drop toggles .is-drag-over and adds files on drop
  const pill = sb.dom.getEl('composer-pill');
  const dragEvtBase = {
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    dataTransfer: { types: ['Files'] },
  };
  sb.api.handleComposerDragEnter({ ...dragEvtBase });
  assert.equal(pill.classList.contains('is-drag-over'), true);
  sb.api.handleComposerDrop({
    ...dragEvtBase,
    dataTransfer: {
      types: ['Files'],
      files: [makeFakeFile({ name: 'dropped.webp', type: 'image/webp', bytes: [9, 10, 11] })],
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pill.classList.contains('is-drag-over'), false);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 4);

  // Max 5 attachments limit + single 4MB & total 8MB binary limits
  sb.api.addWorkspaceFileAttachment({ path: 'docs/five.md', name: 'five.md' });
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 5);
  const sixth = sb.api.addWorkspaceFileAttachment({ path: 'docs/six.md', name: 'six.md' });
  assert.equal(sixth, false);
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachLimitCountToast(5));

  // Clear and test 4MB single limit and 8MB total limit
  sb.api.clearComposerAttachments();
  const tooBigSingle = new Uint8Array(4 * 1024 * 1024 + 1);
  const singleRes = await sb.api.addComposerAttachmentFiles([
    makeFakeFile({
      name: 'huge.png',
      type: 'image/png',
      bytes: tooBigSingle,
      dataUrl: 'data:image/png;base64,AAAA',
    }),
  ]);
  assert.equal(singleRes, 0);
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachLimitSingleSizeToast('huge.png'));

  const chunk3Mb = new Uint8Array(3 * 1024 * 1024);
  const b64Chunk3Mb = Buffer.from(chunk3Mb).toString('base64');
  const okTotal = await sb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'm1.png', type: 'image/png', bytes: chunk3Mb, dataUrl: `data:image/png;base64,${b64Chunk3Mb}` }),
    makeFakeFile({ name: 'm2.png', type: 'image/png', bytes: chunk3Mb, dataUrl: `data:image/png;base64,${b64Chunk3Mb}` }),
    makeFakeFile({ name: 'm3.png', type: 'image/png', bytes: chunk3Mb, dataUrl: `data:image/png;base64,${b64Chunk3Mb}` }),
  ]);
  assert.equal(okTotal, 2);
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachLimitTotalSizeToast);

  // Preview modal opens via #pt-modal-media-box, hides Confirm, supports live locale switch & close reset, and single remove works
  const firstAtt = sb.api.getState().pendingComposerAttachments[0];
  const opened = sb.api.openAttachmentPreviewModal({
    src: firstAtt.previewDataUrl,
    name: firstAtt.name,
    mimeType: firstAtt.mimeType,
    byteSize: firstAtt.byteSize,
  });
  assert.equal(opened, true);
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, false);
  assert.equal(sb.dom.getEl('pt-modal').classList.contains('is-media-preview'), true);
  assert.equal(sb.dom.getEl('pt-modal-media-box').hidden, false);
  assert.equal(sb.dom.getEl('pt-modal-confirm').hidden, true);
  assert.equal(sb.dom.getEl('pt-modal-cancel').textContent, sb.api.I18N['zh-CN'].attachPreviewCloseBtn);
  sb.api.applyLocaleTest('en');
  assert.equal(sb.dom.getEl('pt-modal-cancel').textContent, sb.api.I18N.en.attachPreviewCloseBtn);
  const previewImg = sb.dom.getEl('pt-modal-media-box').querySelector('#pt-modal-media-img');
  const previewErr = sb.dom.getEl('pt-modal-media-box').querySelector('#pt-modal-media-err');
  assert.ok(previewImg && previewErr);
  assert.equal(previewErr.hidden, true);
  previewImg.dispatchEvent({ type: 'error', bubbles: false });
  assert.equal(previewImg.hidden, true);
  assert.equal(previewErr.hidden, false);
  sb.api.closePtModal();
  assert.equal(sb.dom.getEl('pt-modal-media-box').hidden, true);
  assert.equal(sb.dom.getEl('pt-modal').classList.contains('is-media-preview'), false);

  // Removing single attachment syncs count + arrayBuffer fallback works without FileReader
  sb.api.removeComposerAttachmentAt(0);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);

  const noReaderSb = createAttachSandbox({ noFileReader: true });
  const bufAdded = await noReaderSb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'fallback.png', type: 'image/png', bytes: [71, 73, 70, 56] }),
  ]);
  assert.equal(bufAdded, 1);
  assert.equal(
    noReaderSb.api.getState().pendingComposerAttachments[0].dataBase64,
    Buffer.from([71, 73, 70, 56]).toString('base64'),
  );
});

test('Scope isolation, send/stop mode, empty-msg send payload, optimistic bubble, and same-thread failure rollback', async () => {
  const sb = createAttachSandbox();
  sb.api.renderThreadHeader(sb.api.getState().openThreadObj);

  // 1. Running thread switches Send/Stop mode cleanly with attachments
  sb.api.setOpenThread({
    threadId: 'pt-thr-001',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  });
  assert.equal(sb.api.isSendButtonStopMode(), true);
  sb.api.addWorkspaceFileAttachment({ path: 'src/index.mjs', name: 'index.mjs' });
  assert.equal(sb.api.isSendButtonStopMode(), false);
  sb.api.syncSendButtonState();
  assert.equal(sb.dom.getEl('btn-send').disabled, false);
  sb.api.clearComposerAttachments();
  assert.equal(sb.api.isSendButtonStopMode(), true);

  // 2. Empty message + empty attachments => 0 fetches
  sb.dom.getEl('chat-input').value = '   ';
  await sb.api.sendChatFollowUp();
  assert.equal(sb.fetchCalls.length, 0);

  // 3. Empty text + 2 attachments => POST /api/thread_send with message === '' and attachments payload
  await sb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'ui.png', type: 'image/png', bytes: [1, 2, 3] }),
  ]);
  sb.api.addWorkspaceFileAttachment({ path: 'src/ui.js', name: 'ui.js' });
  sb.dom.getEl('chat-input').value = '';
  let postCountBefore = sb.fetchCalls.length;
  await sb.api.sendChatFollowUp();
  assert.equal(sb.fetchCalls.length, postCountBefore + 1);
  const sendCall = sb.fetchCalls.at(-1);
  assert.equal(sendCall.p, '/api/thread_send');
  assert.deepEqual({ ...sendCall.opts }, { timeoutMs: 0, allowGetFallback: false, expectServerInfo: true });
  assert.equal(sendCall.payload.message, '');
  assert.equal(sendCall.payload.attachments.length, 2);
  assert.equal(sendCall.payload.attachments[0].kind, 'image');
  assert.equal(sendCall.payload.attachments[0].dataBase64, Buffer.from([1, 2, 3]).toString('base64'));
  assert.equal(sendCall.payload.attachments[1].kind, 'workspace_file');
  assert.equal(sendCall.payload.attachments[1].path, 'src/ui.js');
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);
  // Optimistic bubble rendered in #chat-stream
  assert.ok(sb.dom.getEl('chat-stream').innerHTML.includes('msg-user-attachments'));
  assert.ok(sb.dom.getEl('chat-stream').innerHTML.includes('src/ui.js'));

  // 4. Same-thread send failure rolls back attachments + text
  sb.setPostApiImpl(async () => ({ ok: false, error: 'Simulated send failure' }));
  sb.api.addWorkspaceFileAttachment({ path: 'src/rollback.js', name: 'rollback.js' });
  sb.dom.getEl('chat-input').value = 'draft';
  await sb.api.sendChatFollowUp();
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);
  assert.equal(sb.api.getState().pendingComposerAttachments[0].path, 'src/rollback.js');
  assert.equal(sb.dom.getEl('chat-input').value, 'draft');

  // 5. Thread switch during in-flight send failure must NOT overwrite new thread's attachments
  let rejectInFlight;
  sb.setPostApiImpl(
    () =>
      new Promise((_, reject) => {
        rejectInFlight = reject;
      }),
  );
  sb.dom.getEl('chat-input').value = '';
  const inflightPromise = sb.api.sendChatFollowUp();
  // User closes or switches thread while request is still in-flight
  sb.api.closeThreadDrawer();
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);
  rejectInFlight(new Error('Late network error'));
  await inflightPromise;
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);

  // 6. Switching to incompatible pending model blocks PDF send before fetch
  sb.dom.getEl('thread-screen').hidden = false;
  sb.dom.getEl('board-screen').hidden = true;
  sb.api.setOpenThread({
    threadId: 'pt-thr-002',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  const countBeforePdfBlock = sb.fetchCalls.length;
  await sb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'manual.pdf', type: 'application/pdf', bytes: [37, 80, 68, 70] }),
  ]);
  sb.api.setPendingModel('pt-thr-002', 'claude-4-sonnet');
  await sb.api.sendChatFollowUp();
  assert.equal(sb.fetchCalls.length, countBeforePdfBlock);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);

  // 7. Workspace change, External Codex preview, and thread switch all isolate/clear attachments & menu state
  sb.api.openAttachMenu();
  assert.equal(sb.api.getState().attachMenuOpen, true);
  await sb.api.openExternalCodexSessionDrawer('019abcdef-1234-7000-8000-0123456789ab');
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);
  assert.equal(sb.api.getState().attachMenuOpen, false);

  sb.api.setExternalSessionId('');
  sb.api.setCachedThreads([
    { threadId: 'pt-thr-002', engine: 'antigravity', model: 'gemini-3-pro', runState: 'RUN_STATE_IDLE', archived: false },
    { threadId: 'pt-thr-003', engine: 'antigravity', model: 'gemini-3-pro', runState: 'RUN_STATE_IDLE', archived: false },
  ]);
  sb.api.setOpenThread({ threadId: 'pt-thr-002', engine: 'antigravity', model: 'gemini-3-pro', runState: 'RUN_STATE_IDLE', archived: false });
  sb.dom.getEl('thread-screen').hidden = false;
  sb.api.addWorkspaceFileAttachment({ path: 'src/switch-check.js', name: 'switch-check.js' });
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);
  await sb.api.openThreadDrawer('pt-thr-003');
  assert.equal(sb.api.getState().openThreadId, 'pt-thr-003');
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);

  sb.api.addWorkspaceFileAttachment({ path: 'src/ws.js', name: 'ws.js' });
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);
  sb.api.resetScopeOnWorkspaceChange('/repo/other');
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);
});

test('Historical .msg-user bubble attachments, /api/thread_media URL, fallback badge, External Codex readonly, clamp & XSS defense', () => {
  const sb = createAttachSandbox();
  const streamEl = sb.dom.getEl('chat-stream');
  sb.api.bindStreamInteractiveElements(streamEl);

  const built = sb.api.buildUserMessageBubbleHtml({
    id: 'msg-1',
    text: `${Array.from({ length: 22 }, (_, i) => `line${i + 1}`).join('\n')}\n<script>alert(1)</script>`,
    quotes: [{ text: 'quoted snippet', label: 'Quote' }],
    attachments: [
      {
        kind: 'image',
        name: 'screen<img src=x>.png',
        mimeType: 'image/png',
        mediaName: 'att-01.png',
        byteSize: 2048,
      },
      {
        kind: 'image',
        name: 'codex-shot.png',
        mimeType: 'image/png',
        readOnly: true,
      },
      {
        kind: 'workspace_file',
        name: 'main.mjs',
        path: 'sidecars/threads/main.mjs',
      },
      {
        kind: 'file',
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        byteSize: 4096,
      },
      {
        kind: 'image',
        name: 'xss-svg.svg',
        mimeType: 'image/png',
        previewDataUrl: 'javascript:alert(1)',
      },
    ],
  });

  // Coexistence: .has-quotes + .has-attachments + .clamped wrapping only .msg-user-body
  assert.match(built.html, /class="msg-user clamped has-quotes has-attachments"/);
  const qPos = built.html.indexOf('class="msg-user-quotes"');
  const aPos = built.html.indexOf('class="msg-user-attachments"');
  const bPos = built.html.indexOf('class="msg-user-body"');
  assert.ok(qPos !== -1 && aPos > qPos && bPos > aPos);

  // /api/thread_media URL built properly + XSS escaped + unsafe previewDataUrl stripped
  assert.ok(built.html.includes('/api/thread_media?'));
  assert.ok(built.html.includes('threadId=pt-thr-001'));
  assert.ok(built.html.includes('name=att-01.png'));
  assert.equal(built.html.includes('<script>'), false);
  assert.equal(built.html.includes('javascript:alert(1)'), false);
  assert.ok(built.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(built.html.includes('is-readonly-image'));
  assert.ok(built.html.includes('sidecars/threads/main.mjs'));
  assert.ok(built.html.includes('spec.pdf'));

  // DOM interaction: click thumbnail opens #pt-modal preview; image error switches to fallback badge
  streamEl.innerHTML = built.html;
  const thumbBtn = streamEl.querySelector('.msg-user-att-thumb-btn');
  assert.ok(thumbBtn);
  thumbBtn.click();
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, false);
  assert.equal(sb.dom.getEl('pt-modal').classList.contains('is-media-preview'), true);
  assert.ok(sb.dom.getEl('pt-modal-media-box').innerHTML.includes('/api/thread_media?'));
  sb.api.closePtModal();

  const imgEl = streamEl.querySelector('img');
  assert.ok(imgEl);
  assert.equal(imgEl.hidden, false);
  imgEl.dispatchEvent({ type: 'error', bubbles: false });
  assert.equal(imgEl.hidden, true);
  assert.equal(thumbBtn.classList.contains('is-fallback'), true);
  assert.equal(thumbBtn.disabled, true);
  const fallbackBadge = thumbBtn.querySelector('.is-image-fallback');
  assert.equal(fallbackBadge.hidden, false);
});

test('Review thr-403 P2-1 & P2-2: preview src whitelist, cancel label reset, and on-demand catalog warmup before drop/paste PDF check', async () => {
  // P2-1: Reject blob:, whitespace/unsafe chars, unanchored trailing text, empty query; allow strict data URI & anchored /api/thread_media?
  const sb = createAttachSandbox();
  assert.equal(sb.api.openAttachmentPreviewModal({ src: 'blob:https://example.com/123', name: 'blob.png' }), false);
  assert.equal(sb.api.openAttachmentPreviewModal({ src: '/api/thread_media?threadId=1 name=foo.png', name: 'ws.png' }), false);
  assert.equal(sb.api.openAttachmentPreviewModal({ src: '/api/thread_media?threadId=1<bad>', name: 'lt.png' }), false);
  assert.equal(sb.api.openAttachmentPreviewModal({ src: '/api/thread_media?threadId=1"quoted', name: 'qt.png' }), false);
  assert.equal(sb.api.openAttachmentPreviewModal({ src: '/api/thread_media?threadId=1\\slash', name: 'bs.png' }), false);
  assert.equal(sb.api.openAttachmentPreviewModal({ src: '/api/thread_media?', name: 'emptyq.png' }), false);
  assert.equal(sb.api.openAttachmentPreviewModal({ src: 'data:image/png;base64,AAAA trailing', name: 'trail.png' }), false);
  assert.equal(sb.api.openAttachmentPreviewModal({ src: 'data:image/svg+xml;base64,AAAA', name: 'svg.svg' }), false);
  assert.equal(sb.dom.getEl('pt-modal-backdrop').hidden, true);

  // Open valid preview (sets #pt-modal-cancel to attachPreviewCloseBtn = '关闭'), then closePtModal restores it to L().fCancel = '取消'
  assert.equal(
    sb.api.openAttachmentPreviewModal({
      src: '/api/thread_media?threadId=pt-thr-001&name=att-01.png',
      name: 'att-01.png',
      mimeType: 'image/png',
    }),
    true,
  );
  assert.equal(sb.dom.getEl('pt-modal-cancel').textContent, sb.api.I18N['zh-CN'].attachPreviewCloseBtn);
  sb.api.closePtModal();
  assert.equal(sb.dom.getEl('pt-modal-cancel').textContent, sb.api.I18N['zh-CN'].fCancel);

  sb.api.applyLocaleTest('en');
  assert.equal(
    sb.api.openAttachmentPreviewModal({
      src: 'data:image/png;base64,AAAA',
      name: 'att-02.png',
      mimeType: 'image/png',
    }),
    true,
  );
  assert.equal(sb.dom.getEl('pt-modal-cancel').textContent, sb.api.I18N.en.attachPreviewCloseBtn);
  sb.api.closePtModal();
  assert.equal(sb.dom.getEl('pt-modal-cancel').textContent, sb.api.I18N.en.fCancel);

  // P2-2: Cold selectableModels ([]) on Gemini Antigravity thread warms catalog via loadSelectableModels(false) before checking PDF policy
  let loadCalls = 0;
  const coldSb = createAttachSandbox({
    selectableModels: [],
    loadSelectableModelsImpl: async (force) => {
      loadCalls += 1;
      assert.equal(force, false);
      return [
        {
          id: 'gemini-3-pro',
          modelId: 'gemini-3-pro',
          label: 'Gemini 3.1 Pro (High)',
          supportsImages: true,
          supportedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
        },
      ];
    },
  });
  const pdfDropEvt = {
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    dataTransfer: {
      types: ['Files'],
      files: [makeFakeFile({ name: 'spec.pdf', type: 'application/pdf', bytes: [37, 80, 68, 70] })],
    },
  };
  await coldSb.api.handleComposerDrop(pdfDropEvt);
  assert.equal(loadCalls, 1);
  assert.equal(coldSb.api.getState().pendingComposerAttachments.length, 1);
  assert.equal(coldSb.api.getState().pendingComposerAttachments[0].kind, 'file');
  assert.equal(coldSb.api.getState().pendingComposerAttachments[0].mimeType, 'application/pdf');

  // P2-2 race guard: if user switches threads while loadSelectableModels(false) is in flight, dropped PDF must NOT leak to new thread
  let resolveSlowModels;
  const raceSb = createAttachSandbox({
    selectableModels: [],
    loadSelectableModelsImpl: () =>
      new Promise((resolve) => {
        resolveSlowModels = resolve;
      }),
  });
  const pendingAdd = raceSb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'late.pdf', type: 'application/pdf', bytes: [37, 80, 68, 70] }),
  ]);
  raceSb.api.setOpenThread({
    threadId: 'pt-thr-other',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  resolveSlowModels([
    {
      id: 'gemini-3-pro',
      modelId: 'gemini-3-pro',
      supportsImages: true,
      supportedMimeTypes: ['image/png', 'application/pdf'],
    },
  ]);
  const raceCount = await pendingAdd;
  assert.equal(raceCount, 0);
  assert.equal(raceSb.api.getState().pendingComposerAttachments.length, 0);
});
