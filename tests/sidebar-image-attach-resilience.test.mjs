import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const ATTACH_TEST_PATH = join(REPO_ROOT, 'tests', 'thread-attachments-ui.test.mjs');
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

function decodeHtmlAttr(val) {
  return String(val || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function makeFakeFile({ name, type = '', bytes = [137, 80, 78, 71], dataUrl = '' } = {}) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const resolvedDataUrl =
    dataUrl || `data:${type || 'application/octet-stream'};base64,${Buffer.from(arr).toString('base64')}`;
  return {
    name,
    type,
    size: arr.byteLength,
    _bytes: arr,
    _dataUrl: resolvedDataUrl,
    slice(start = 0, end = arr.byteLength) {
      const sub = arr.slice(start, end);
      return {
        size: sub.byteLength,
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
    async arrayBuffer() {
      return arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength);
    },
  };
}

class SmartFakeFileReader {
  constructor() {
    this.onload = null;
    this.onerror = null;
    this.result = null;
    this.error = null;
  }
  readAsDataURL(file) {
    Promise.resolve()
      .then(async () => {
        if (file?._dataUrl) {
          this.result = file._dataUrl;
          this.onload?.();
          return;
        }
        if (typeof file?.arrayBuffer === 'function') {
          const buf = await file.arrayBuffer();
          const mime = file.type || 'application/octet-stream';
          this.result = `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
          this.onload?.();
          return;
        }
        this.error = new Error('Simulated missing file content');
        this.onerror?.();
      })
      .catch((err) => {
        this.error = err;
        this.onerror?.();
      });
  }
}

function createInteractiveDom({ bootMeta = null, canvasHooks = null } = {}) {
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
    let rest = sel.trim();
    if (!rest) return false;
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

  function makeTextNode(val) {
    return {
      nodeType: 3,
      nodeValue: String(val ?? ''),
      textContent: String(val ?? ''),
      parentNode: null,
    };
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
        if (textVal) stack[stack.length - 1].appendChild(makeTextNode(textVal));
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
      if (tailText) stack[stack.length - 1].appendChild(makeTextNode(tailText));
    }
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
      classList: null,
      dataset: null,
      innerHtmlWriteCount: 0,
      clickedCount: 0,
      onClickSpy: null,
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
        return innerHtmlValue;
      },
      set innerHTML(v) {
        el.innerHtmlWriteCount += 1;
        innerHtmlValue = String(v || '');
        el._htmlDirty = false;
        el.childNodes = [];
        el.children = [];
        if (innerHtmlValue) parseHtmlIntoChildren(el, innerHtmlValue);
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
        child.parentNode = el;
        el.childNodes.push(child);
        if (child.nodeType === 1) el.children.push(child);
        el._htmlDirty = true;
        return child;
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
      focus() {
        doc.activeElement = el;
      },
      click() {
        el.clickedCount += 1;
        if (typeof el.onClickSpy === 'function') el.onClickSpy(el);
        return el.dispatchEvent({ type: 'click', bubbles: true });
      },
      addEventListener(type, fn, opts = false) {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
        listeners.push({ type, fn, capture });
      },
      dispatchEvent(evt) {
        const e = {
          defaultPrevented: false,
          propagationStopped: false,
          bubbles: evt?.bubbles !== undefined ? Boolean(evt.bubbles) : true,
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
        for (const anc of ancestors) {
          if (e.propagationStopped) break;
          for (const entry of anc._listeners || []) {
            if (entry.capture && entry.type === e.type) {
              e.currentTarget = anc;
              entry.fn(e);
            }
          }
        }
        if (!e.propagationStopped) {
          for (const entry of listeners) {
            if (entry.type === e.type) {
              e.currentTarget = el;
              entry.fn(e);
            }
          }
        }
        if (e.bubbles && !e.propagationStopped) {
          for (let i = ancestors.length - 1; i >= 0; i -= 1) {
            if (e.propagationStopped) break;
            const anc = ancestors[i];
            for (const entry of anc._listeners || []) {
              if (!entry.capture && entry.type === e.type) {
                e.currentTarget = anc;
                entry.fn(e);
              }
            }
          }
          if (!e.propagationStopped) {
            for (const entry of docListeners) {
              if (!entry.capture && entry.type === e.type) {
                e.currentTarget = doc;
                entry.fn(e);
              }
            }
          }
        }
        return e;
      },
      _listeners: listeners,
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
    documentElement: { lang: 'zh-CN', dataset: {} },
    getElementById: (id) => getEl(id),
    createElement: (tag) => {
      if (String(tag).toLowerCase() === 'canvas' && canvasHooks) {
        return canvasHooks.createCanvas();
      }
      return makeEl(tag);
    },
    querySelector: (sel) => {
      if (sel === 'meta[name="pt-client-boot"]' && bootMeta) {
        return {
          getAttribute: (name) => (name === 'content' ? JSON.stringify(bootMeta) : null),
        };
      }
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
        bubbles: true,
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
      const e = { defaultPrevented: false, propagationStopped: false, ...evt };
      for (const entry of winListeners) {
        if (entry.type === e.type) entry.fn(e);
      }
      return e;
    },
  };

  return { doc, win, getEl, makeEl };
}

function createResilienceSandbox(options = {}) {
  const appJs = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const constSlice = sliceBetween(appJs, 'const BOARD_POLL_MS', '\n  const params =');
  const i18nSlice = sliceBetween(appJs, 'const I18N = {', '\n  let curLocale =');
  const iconsSlice = sliceBetween(appJs, 'const ICONS = {', '\n  // ---------- Application State ----------');
  const escSlice = sliceBetween(appJs, 'const esc = (s) =>', '\n  const isPanelHidden =');
  const relTimeSlice = sliceBetween(appJs, 'function relTimeAgo(isoStr) {', '\n  function formatWatchdogPatrolTime(');
  const fmtDurSlice = sliceBetween(appJs, 'function fmtWorkedDuration(sec) {', '\n  function formatModelDisplay(');
  const traceHdrSlice = sliceBetween(appJs, 'function normalizeActivityText(raw) {', '\n  function formatToolLabel(');
  const apiStart = appJs.indexOf('function createApiError(');
  const apiEnd = appJs.indexOf('// ---------- Rich Markdown', apiStart);
  assert.ok(apiStart > 0 && apiEnd > apiStart);
  const apiAndBootSlice = appJs.slice(apiStart, apiEnd);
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

  const dom = createInteractiveDom({
    bootMeta: options.bootMeta || null,
    canvasHooks: options.canvasHooks || null,
  });
  for (const id of [
    'board-screen',
    'thread-screen',
    'settings-screen',
    'task-dossier-screen',
    'chat-stream',
    'chat-msg-child',
    'composer-wrap',
    'composer-pill',
    'composer-model-banner',
    'composer-quote-bar',
    'composer-attach-bar',
    'composer-skill-bar',
    'composer-host-cmd-banner',
    'composer-meta',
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
    'btn-settings',
    'settings-update-dot',
    'board-drift-banner',
    'btn-board-drift-pill',
    'lbl-board-drift-pill',
    'board-drift-title',
    'board-drift-desc',
  ]) {
    dom.getEl(id);
  }
  const threadEl = dom.getEl('thread-screen');
  const streamEl = dom.getEl('chat-stream');
  const msgChildEl = dom.getEl('chat-msg-child');
  const wrapEl = dom.getEl('composer-wrap');
  const pillEl = dom.getEl('composer-pill');
  pillEl.className = 'composer-pill';
  const menuEl = dom.getEl('pt-attach-menu');
  const inputFileEl = dom.getEl('pt-attach-file-input');
  inputFileEl.tagName = 'INPUT';
  inputFileEl.className = 'sr-only';
  inputFileEl.hidden = false;

  threadEl.appendChild(streamEl);
  streamEl.appendChild(msgChildEl);
  threadEl.appendChild(wrapEl);
  wrapEl.appendChild(menuEl);
  wrapEl.appendChild(inputFileEl);
  wrapEl.appendChild(pillEl);
  pillEl.appendChild(dom.getEl('composer-model-banner'));
  pillEl.appendChild(dom.getEl('composer-quote-bar'));
  pillEl.appendChild(dom.getEl('composer-attach-bar'));
  pillEl.appendChild(dom.getEl('composer-skill-bar'));
  pillEl.appendChild(dom.getEl('chat-input'));
  pillEl.appendChild(dom.getEl('composer-meta'));

  dom.getEl('board-screen').hidden = true;
  threadEl.hidden = false;
  dom.getEl('settings-screen').hidden = true;
  dom.getEl('task-dossier-screen').hidden = true;
  dom.getEl('composer-quote-bar').hidden = true;
  dom.getEl('composer-attach-bar').hidden = true;
  dom.getEl('composer-skill-bar').hidden = true;
  dom.getEl('composer-model-banner').hidden = true;
  dom.getEl('composer-host-cmd-banner').hidden = true;
  menuEl.hidden = true;
  dom.getEl('pt-modal-backdrop').hidden = true;
  dom.getEl('pt-modal-media-box').hidden = true;
  dom.getEl('pt-modal-batch-list').hidden = true;

  let fetchImpl = options.fetchImpl || (async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ ok: true }) }));
  const toastCalls = [];
  let clipboardReadImpl = options.clipboardReadImpl || null;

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
    DataView,
    ArrayBuffer,
    URLSearchParams,
    AbortController,
    CSS: { escape: (x) => String(x) },
    FileReader: SmartFakeFileReader,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout: options.setTimeout || setTimeout,
    clearTimeout: options.clearTimeout || clearTimeout,
    requestAnimationFrame: (fn) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
    createImageBitmap: options.createImageBitmap || undefined,
    navigator: {
      platform: 'Win32',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0)',
      clipboard: {
        read: (...args) => {
          if (typeof clipboardReadImpl === 'function') return clipboardReadImpl(...args);
          return Promise.reject(new Error('NotAllowedError'));
        },
      },
    },
    document: dom.doc,
    window: dom.win,
    doFetch: (...args) => fetchImpl(...args),
    fetch: (...args) => fetchImpl(...args),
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
    let lastThreadsCardsRenderKey = '';
    let boardScrollTop = 0;
    let lastSnap = { scopeKey: '/repo/demo', threads: [] };
    let cachedThreads = [];
    let cachedArchivedThreads = [];
    let openThreadId = 'pt-thr-001';
    let openThreadObj = ${JSON.stringify(
      options.openThreadObj || {
        threadId: 'pt-thr-001',
        localId: 'thr-001',
        title: 'Resilience test thread',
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
    let lastThreadRefreshAt = 0;
    let openThreadReqSeq = 0;
    let openThreadAbortController = null;
    let openThreadEpochRetryCount = 0;
    let briefExpanded = false;
    let isImeComposing = false;
    let sendFollowUpInFlight = false;
    let activeModalCtx = null;
    let settingsScreenOpen = false;
    let sidecarFetchSupportsSignal = null;
    let pluginUpdateState = null;
    let pluginUpdateAppliedVersion = '';
    let backendVersionMismatch = null;
    let serverCapabilities = new Set(${JSON.stringify(options.initialCapabilities || [])});
    let cachedDecisions = [];
    let lastDecisionsRenderKey = '';
    let memorySnapshot = null;
    let lastMemoryTopicsKey = '';
    let modelMenuOpen = false;
    let modelMenuFamilyKey = '';
    let modelMenuHoverFamilyKey = '';
    let slashMenuOpen = false;
    let pendingHostCmdPrompt = null;
    let activeSlashSkill = null;
    let ctxPopoverOpen = false;
    let openExternalCodexSessionId = '';
    let openExternalCodexSessionObj = null;
    let dossierReturnTaskKey = '';
    let dossierReturnView = 'overview';
    let dossierReturnDocPath = '';
    let dossierReturnInternalThreadId = '';
    let openDossierTaskKey = '';
    let pendingComposerQuotes = [];
    let quoteSeqCounter = 0;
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
    let selectableModels = ${JSON.stringify(
      options.selectableModels || [
        {
          id: 'gemini-3-pro',
          modelId: 'gemini-3-pro',
          modelEnum: 'MODEL_PLACEHOLDER_M26',
          label: 'Gemini 3.1 Pro (High)',
          supportsImages: true,
          supportedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf'],
        },
      ],
    )};
    let selectableModelsLoadedAt = 0;
    let selectableModelsLoading = false;
    let selectableModelsPromise = null;
    const pendingModelByThread = new Map();
    const cancelingThreadIds = new Set();
    const isPanelHidden = () => false;
    const isWindowUnfocused = () => false;
    const buildScopePayload = (extra = {}) => ({ workspacePath: workspace, coordinatorId: 'coord-1', ...extra });
    const renderBoard = () => {};
    const renderBoardDriftNotice = () => {};
    const syncSettingsUpdateDot = () => {};
    const renderUpdateCard = () => {};
    const flashToast = (msg, tone, dur) => { toastCalls.push({ msg, tone, dur }); };
    const clearToast = () => {};
    const clearExpiredToastOnRecovery = () => {};
    const abortOpenThreadRequest = () => {};
    const closeModelMenu = () => { modelMenuOpen = false; };
    const closeSlashMenu = () => { slashMenuOpen = false; };
    const resetSlashComposerState = () => { closeSlashMenu(); activeSlashSkill = null; };
    const closeThreadContextPopover = () => { ctxPopoverOpen = false; };
    const hideSelectionQuotePopover = () => {};
    const renderComposerSkillBar = () => {};
    const renderComposerQuoteBar = () => {};
    const formatModelDisplay = (m) => String(m || 'Gemini');
    const sanitizeModelDisplayText = (m) => String(m || '');
    const renderThreadItems = () => {};
    const renderThreadLoadError = () => {};
    const syncSendButtonState = () => {};
    const syncDispatchModelSelectForState = () => {};
    const updateCoordinatorControls = () => {};
    const applyLocale = (loc) => { if (I18N[loc]) curLocale = loc; };

    const elThreadScreen = document.getElementById('thread-screen');
    const elChatStream = document.getElementById('chat-stream');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('btn-send');
    const elLiveBar = document.getElementById('live-bar');
    const elComposerWrap = document.getElementById('composer-wrap');
    const elComposerMeta = document.getElementById('composer-meta');
    const elAttachMenu = document.getElementById('pt-attach-menu');
    const elAttachFileInput = document.getElementById('pt-attach-file-input');
    const elComposerAttachBar = document.getElementById('composer-attach-bar');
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

    ${apiAndBootSlice}
    ${mdAndMediaSlice}
    ${extractBalancedFn(appJs, 'renderThreadHeader')}
    ${extractBalancedFn(appJs, 'loadSelectableModels')}
    ${extractBalancedFn(appJs, 'refreshOpenThread')}
    ${attachModuleSlice}
    ${docClickSlice}

    const applyLocaleTest = (loc) => {
      curLocale = I18N[loc] ? loc : 'en';
      document.documentElement.lang = curLocale;
      syncThreadAttachmentsLocale();
    };

    bindThreadAttachmentsEvents();

    this.api = {
      I18N,
      EXPECTED_SERVER_API_REVISION,
      applyLocaleTest,
      inspectServerInfo,
      supportsThreadAttachments,
      supportsSlashCommands,
      canUseThreadAttachments,
      loadSelectableModels,
      refreshOpenThread,
      renderThreadHeader,
      renderComposerAttachBar,
      clearComposerAttachments,
      openAttachMenu,
      closeAttachMenu,
      triggerAttachFileUpload,
      triggerAttachClipboardPaste,
      extractImagesFromHtmlClipboard,
      extractFilesFromClipboard,
      transcodeImageFileToPng,
      handleComposerPaste,
      handleComposerDragEnter,
      handleComposerDragOver,
      handleComposerDragLeave,
      handleComposerDrop,
      addComposerAttachmentFiles,
      ...(typeof buildUserMessageBubbleHtml === 'function' ? { buildUserMessageBubbleHtml } : {}),
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      getCapabilities: () => [...serverCapabilities],
      setOpenThread: (obj) => {
        openThreadObj = obj;
        openThreadId = obj?.threadId || '';
      },
      getState: () => ({
        openThreadId,
        openThreadObj,
        backendVersionMismatch,
        attachMenuOpen,
        attachDragDepth,
        pendingComposerAttachments: JSON.parse(JSON.stringify(pendingComposerAttachments)),
        curLocale,
      }),
    };
    `,
    ctx,
  );

  return {
    dom,
    api: ctx.api,
    toastCalls,
    setFetchImpl: (fn) => {
      fetchImpl = fn;
    },
    setClipboardReadImpl: (fn) => {
      clipboardReadImpl = fn;
    },
  };
}

function startMockLs(t) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const p = String(req.url || '').split('?')[0];
      res.setHeader('Content-Type', 'application/json');
      if (p.endsWith('/GetWorkspaceUris')) {
        res.end(JSON.stringify({ workspaceUris: [] }));
        return;
      }
      if (p.endsWith('/GetCascadeModelConfigData')) {
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              {
                label: 'Gemini 3.1 Pro (High)',
                modelOrAlias: { model: 'MODEL_PLACEHOLDER_M26' },
                supportedMimeTypes: {
                  'image/png': true,
                  'image/jpeg': true,
                  'application/pdf': true,
                },
              },
            ],
          }),
        );
        return;
      }
      res.end(JSON.stringify({}));
    });
  });
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => server.close());
      resolveStart(`127.0.0.1:${addr.port}`);
    });
  });
}

async function startSidecarHttpServer(t, env, lsAddress) {
  const { tempRoot, geminiDir, appDataDir } = env;
  const sdkStub = join(tempRoot, 'sidecar_sdk_stub.mjs');
  writeFileSync(
    sdkStub,
    `export class SidecarApp {
  constructor() {
    globalThis.__PT_PAGES = [];
    globalThis.__PT_ROUTES = [];
  }
  page(path, handler) { globalThis.__PT_PAGES.push({ path, handler }); }
  api(path, handler, method = 'POST') { globalThis.__PT_ROUTES.push({ path, method: String(method).toUpperCase(), handler }); }
  run() {}
  start() {}
}
export class Response {
  constructor(body = '', init = {}) { this.body = body; this.init = init; }
}
`,
    'utf8',
  );

  const loader = join(tempRoot, 'sdk-loader.mjs');
  writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driver = join(tempRoot, 'sidecar-driver.mjs');
  writeFileSync(
    driver,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(MAIN_MJS_PATH)}).href);

const pages = globalThis.__PT_PAGES || [];
const routes = globalThis.__PT_ROUTES || [];

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET') {
    const page = pages.find((p) => p.path === u.pathname);
    if (page) {
      const out = await page.handler();
      const headers = out?.init?.headers || {};
      if (out?.init?.contentType) res.setHeader('Content-Type', out.init.contentType);
      for (const [hk, hv] of Object.entries(headers)) res.setHeader(hk, hv);
      res.statusCode = Number(out?.init?.status) || 200;
      res.end(String(out?.body ?? ''));
      return;
    }
  }
  const samePathRoutes = routes.filter((r) => r.path === u.pathname);
  if (!samePathRoutes.length) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 404, error: 'Not Found' }));
    return;
  }
  const route = samePathRoutes.find((r) => r.method === method);
  if (!route) {
    res.statusCode = 405;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 405, error: 'Method Not Allowed' }));
    return;
  }
  const data = Object.fromEntries(u.searchParams.entries());
  const result = await route.handler(data, { method, path: u.pathname });
  res.statusCode = Number(result?.statusCode) >= 400 ? Number(result.statusCode) : 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(result));
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ port: server.address().port }) + '\\n');
});
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driver], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      APT_STATE_DIR: env.stateDir,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      APT_LS_ADDRESS: lsAddress,
      PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      PT_DISABLE_AUTO_WATCHDOG: '1',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  });

  const port = await new Promise((resolvePort, rejectPort) => {
    let outBuf = '';
    let errBuf = '';
    const timer = setTimeout(() => rejectPort(new Error(`Timeout: ${outBuf} ${errBuf}`)), 10_000);
    child.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      const nl = outBuf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        resolvePort(JSON.parse(outBuf.slice(0, nl).trim()).port);
      }
    });
    child.stderr.on('data', (chunk) => {
      errBuf += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`Sidecar exited (${code}): ${errBuf}`));
    });
  });

  return {
    async request(path) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // html page
      }
      return { status: res.status, text, json };
    },
  };
}

test('Static contracts: rev 38 / 48 caps, sr-only file input, CSS infinite=19 & transition:all=0, is-incompatible dark/light, LF & I18N parity', () => {
  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const themeCss = readFileSync(THEME_CSS_PATH, 'utf8');
  const indexHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
  const attachTestSrc = readFileSync(ATTACH_TEST_PATH, 'utf8');
  const selfSrc = readFileSync(TEST_SELF_PATH, 'utf8');

  for (const [lbl, txt] of [
    ['main.mjs', mainSrc],
    ['thread-attachments-ui.test.mjs', attachTestSrc],
    ['sidebar-image-attach-resilience.test.mjs', selfSrc],
  ]) {
    assert.equal(txt.includes('\r'), false, `${lbl} must use strict LF`);
  }
  for (const [lbl, txt] of [
    ['main.mjs', mainSrc],
    ['app.js', appJs],
    ['theme.css', themeCss],
    ['index.html', indexHtml],
    ['sidebar-image-attach-resilience.test.mjs', selfSrc],
  ]) {
    assert.equal(txt.includes('\u00b7'), false, `${lbl} must not contain U+00B7`);
  }

  assert.match(mainSrc, /const SERVER_API_REVISION = 47;/);
  assert.match(appJs, /const EXPECTED_SERVER_API_REVISION = 47;/);
  assert.match(indexHtml, /<input[^>]*id="pt-attach-file-input"[^>]*class="[^"]*\bsr-only\b/);
  assert.equal(/<input[^>]*id="pt-attach-file-input"[^>]*\s+hidden(?:\s|>|\/|=)/.test(indexHtml), false);

  const cssNoComments = themeCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false);
  assert.match(cssNoComments, /\.composer-attach-thumb-card\.is-incompatible\s+button\.composer-attach-thumb-btn/);
  assert.match(cssNoComments, /:root\[data-theme="light"\]\s+\.composer-attach-thumb-card\.is-incompatible\s+button\.composer-attach-thumb-btn/);
  assert.match(cssNoComments, /\.composer-attach-chip\.is-incompatible\s*\{/);
  assert.match(cssNoComments, /:root\[data-theme="light"\]\s+\.composer-attach-chip\.is-incompatible\s*\{/);
  assert.match(cssNoComments, /\.pt-attach-kbd\s*\{/);
  assert.match(cssNoComments, /:root\[data-theme="light"\]\s+\.pt-attach-kbd\s*\{/);

  const sb = createResilienceSandbox();
  const { I18N } = sb.api;
  const enKeys = Object.keys(I18N.en).sort();
  assert.deepEqual(Object.keys(I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(I18N['zh-TW']).sort(), enKeys);
  for (const k of [
    'attachMenuPasteTitle',
    'attachMenuPasteDesc',
    'attachClipboardFallbackToast',
    'attachClipboardEmptyToast',
    'attachClipboardUnreadableToast',
    'attachArchivedBlockedToast',
    'attachReadonlyBlockedToast',
  ]) {
    assert.ok(enKeys.includes(k), `Missing I18N key: ${k}`);
    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      const val = typeof I18N[loc][k] === 'function' ? I18N[loc][k]('Ctrl+V') : I18N[loc][k];
      assert.ok(val && typeof val === 'string');
      assert.equal(val.includes('\u00b7'), false);
    }
  }
});

test('Sidecar HTTP E2E: pt-client-boot seeds 48 capabilities, and GET /api/models + GET /api/thread_messages return serverInfo', async (t) => {
  const tempRoot = makeTestTempDir('apt-resilience-http-');
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  const repoDir = join(tempRoot, 'demo-repo');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  t.after(() => removeTestTempDir(tempRoot));

  const prev = {
    APT_STATE_DIR: process.env.APT_STATE_DIR,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
  };
  process.env.APT_STATE_DIR = stateDir;
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const storeMod = await import(`${pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href}?t=${Date.now()}`);
  const regKey = storeMod.normalizeKey(repoDir);
  storeMod.saveRegistry({
    coordinators: {
      [regKey]: {
        key: regKey,
        workspaceKey: regKey,
        workspacePath: repoDir,
        repoRoot: repoDir,
        conversationId: 'conv-coord-http-1',
        title: '[Coordinator] Demo',
      },
    },
    threads: {
      'pt-http-thr-1': {
        threadId: 'pt-http-thr-1',
        localId: 'thr-001',
        displayId: 'thr-001',
        title: 'HTTP E2E thread',
        engine: 'claude',
        conversationId: 'claude:11111111-1111-4111-8111-111111111111',
        workspaceKey: regKey,
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-http-1',
        runState: 'RUN_STATE_IDLE',
        archived: false,
      },
    },
  });

  const lsAddr = await startMockLs(t);
  const sidecar = await startSidecarHttpServer(t, { tempRoot, geminiDir, appDataDir, stateDir }, lsAddr);

  const page = await sidecar.request('/');
  assert.equal(page.status, 200);
  const metaMatch = page.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(metaMatch, 'GET / must include pt-client-boot');
  const boot = JSON.parse(decodeHtmlAttr(metaMatch[1]));
  assert.equal(boot.apiRevision, 47);
  assert.equal(Array.isArray(boot.capabilities), true);
  assert.equal(boot.capabilities.length, 58);
  assert.equal(boot.capabilities.includes('thread_attachments'), true);

  const modelsRes = await sidecar.request('/api/models');
  assert.equal(modelsRes.status, 200);
  assert.equal(modelsRes.json.serverInfo?.apiRevision, 47);
  assert.equal(modelsRes.json.serverInfo?.capabilities?.length, 58);
  assert.equal(modelsRes.json.serverInfo?.capabilities?.includes('thread_attachments'), true);

  const msgsRes = await sidecar.request(
    `/api/thread_messages?threadId=pt-http-thr-1&workspacePath=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-http-1`,
  );
  assert.equal(msgsRes.status, 200);
  assert.equal(msgsRes.json.ok, true);
  assert.equal(msgsRes.json.serverInfo?.apiRevision, 47);
  assert.equal(msgsRes.json.serverInfo?.capabilities?.length, 58);
  assert.equal(msgsRes.json.serverInfo?.capabilities?.includes('thread_attachments'), true);
});

test('Capability resilience: pt-client-boot cold seed, error responses preserve serverCapabilities, legacy success still detects missing_server_info, and View B polls self-heal', async () => {
  // 1. Cold boot with pt-client-boot pre-seeds serverCapabilities before /api/state arrives
  const sb = createResilienceSandbox({
    bootMeta: {
      startedVersion: '2.8.0-rc.4',
      apiRevision: 47,
      bootToken: 'boot-tok-1',
      capabilities: ['thread_attachments', 'slash_commands', 'thread_cancel'],
    },
  });
  assert.equal(sb.api.supportsThreadAttachments(), true);
  assert.equal(sb.api.supportsSlashCommands(), true);
  sb.api.renderThreadHeader(sb.api.getState().openThreadObj);
  const compMeta = sb.dom.getEl('composer-meta');
  assert.match(compMeta.innerHTML, /id="btn-comp-attach"/);
  assert.match(compMeta.innerHTML, /id="btn-comp-slash"/);
  assert.equal(compMeta.innerHTML.includes('comp-plus-ico'), false);

  // Add a pending image attachment before simulating transient error responses
  await sb.api.addComposerAttachmentFiles([makeFakeFile({ name: 'keep.png', type: 'image/png' })]);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);

  // 2. Error JSON payloads lacking serverInfo with expectServerInfo:true MUST NOT clear serverCapabilities
  for (const errPayload of [
    { error: 'Payload too large' },
    { ok: false, error: 'Transient 500' },
    { ok: false, errorCode: 'gateway_timeout' },
    { statusCode: 502, message: 'Bad Gateway' },
    { message: 'Upstream timeout' },
  ]) {
    sb.api.inspectServerInfo(errPayload, { expectServerInfo: true });
    assert.equal(sb.api.supportsThreadAttachments(), true);
    assert.equal(sb.api.supportsSlashCommands(), true);
    assert.equal(sb.api.getState().backendVersionMismatch, null);
    assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);
    assert.match(compMeta.innerHTML, /id="btn-comp-attach"/);
    assert.equal(compMeta.innerHTML.includes('comp-plus-ico'), false);
  }

  // 3. True legacy backend success payloads lacking serverInfo STILL trigger missing_server_info & clear capabilities
  sb.api.inspectServerInfo({ threads: [], scopeKey: '/repo/demo' }, { fromState: true });
  assert.equal(sb.api.getState().backendVersionMismatch?.kind, 'stale_backend');
  assert.equal(sb.api.getState().backendVersionMismatch?.reason, 'missing_server_info');
  assert.equal(sb.api.supportsThreadAttachments(), false);
  assert.match(compMeta.innerHTML, /comp-plus-ico/);

  // 4. View B polling via refreshOpenThread() heals serverCapabilities from serverInfo
  sb.setFetchImpl(async (url) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () =>
      JSON.stringify(
        String(url).startsWith('/api/thread_messages')
          ? {
              ok: true,
              unchanged: true,
              thread: sb.api.getState().openThreadObj,
              serverInfo: {
                startedVersion: '2.8.0-rc.4',
                apiRevision: 47,
                capabilities: [
                  'update_status',
                  'update_check',
                  'update_apply',
                  'thread_attachments',
                  'slash_commands',
                  'thread_cancel',
                ],
              },
            }
          : { ok: true },
      ),
  }));
  await sb.api.refreshOpenThread(false, false);
  assert.equal(sb.api.supportsThreadAttachments(), true);
  assert.equal(sb.api.supportsSlashCommands(), true);
  assert.equal(sb.api.getState().backendVersionMismatch, null);
  assert.match(compMeta.innerHTML, /id="btn-comp-attach"/);
  assert.match(compMeta.innerHTML, /id="btn-comp-slash"/);

  // 5. Legacy expectServerInfo:true success payload ({ ok: true, currentVersion }) still detects missing_server_info,
  //    and loadSelectableModels() also self-heals serverCapabilities from /api/models serverInfo
  sb.api.inspectServerInfo({ ok: true, channel: 'dev', currentVersion: '1.1.0' }, { expectServerInfo: true });
  assert.equal(sb.api.getState().backendVersionMismatch?.reason, 'missing_server_info');
  assert.equal(sb.api.supportsThreadAttachments(), false);

  sb.setFetchImpl(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () =>
      JSON.stringify({
        ok: true,
        models: [
          {
            id: 'gemini-3-pro',
            modelId: 'gemini-3-pro',
            supportsImages: true,
            supportedMimeTypes: ['image/png', 'application/pdf'],
          },
        ],
        serverInfo: {
          startedVersion: '2.8.0-rc.4',
          apiRevision: 47,
          capabilities: [
            'update_status',
            'update_check',
            'update_apply',
            'thread_attachments',
            'slash_commands',
          ],
        },
      }),
  }));
  await sb.api.loadSelectableModels(true);
  assert.equal(sb.api.supportsThreadAttachments(), true);
  assert.equal(sb.api.supportsSlashCommands(), true);
  assert.equal(sb.api.getState().backendVersionMismatch, null);
});

test('+ menu upload gesture timing & explicit "Paste image from clipboard" action', async () => {
  const sb = createResilienceSandbox({
    initialCapabilities: ['thread_attachments', 'slash_commands'],
  });
  sb.api.openAttachMenu();
  const menuEl = sb.dom.getEl('pt-attach-menu');
  const fileInput = sb.dom.getEl('pt-attach-file-input');
  const uploadBtn = menuEl.querySelector('#pt-attach-opt-upload');
  const pasteBtn = menuEl.querySelector('#pt-attach-opt-paste');
  assert.ok(uploadBtn, '+ menu must render Upload button');
  assert.ok(pasteBtn, '+ menu must render Paste image from clipboard button');
  assert.match(menuEl.innerHTML, /pt-attach-kbd/);

  // 1. Spy on fileInput.click(): menu DOM MUST still be open and contain uploadBtn during click()
  let menuOpenDuringClick = null;
  let uploadBtnStillInDomDuringClick = false;
  fileInput.value = 'stale-path.png';
  fileInput.onClickSpy = () => {
    menuOpenDuringClick = sb.api.getState().attachMenuOpen;
    uploadBtnStillInDomDuringClick = Boolean(menuEl.querySelector('#pt-attach-opt-upload'));
  };
  uploadBtn.click();
  assert.equal(fileInput.clickedCount, 1);
  assert.equal(fileInput.value, '');
  assert.equal(fileInput.hidden, false);
  assert.equal(fileInput.classList.contains('sr-only'), true);
  assert.equal(menuOpenDuringClick, true, 'fileInput.click() must run while clicked menu button is still in DOM');
  assert.equal(uploadBtnStillInDomDuringClick, true);
  await Promise.resolve();
  assert.equal(sb.api.getState().attachMenuOpen, false);
  assert.equal(menuEl.hidden, true);

  // 2. Clipboard paste menu item reads image/* via navigator.clipboard.read()
  sb.setClipboardReadImpl(async () => [
    {
      types: ['text/html', 'image/png'],
      getType: async (tp) => {
        assert.equal(tp, 'image/png');
        return makeFakeFile({ name: '', type: 'image/png', bytes: [137, 80, 78, 71, 13, 10] });
      },
    },
  ]);
  sb.api.openAttachMenu();
  menuEl.querySelector('#pt-attach-opt-paste').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);
  assert.equal(sb.api.getState().pendingComposerAttachments[0].kind, 'image');
  assert.equal(sb.api.getState().attachMenuOpen, false);

  // 3. Clipboard permission denied focuses #chat-input & shows fallback toast
  sb.setClipboardReadImpl(async () => {
    throw new Error('NotAllowedError');
  });
  sb.dom.doc.activeElement = sb.dom.getEl('chat-stream');
  sb.api.openAttachMenu();
  menuEl.querySelector('#pt-attach-opt-paste').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sb.dom.doc.activeElement, sb.dom.getEl('chat-input'));
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachClipboardFallbackToast('Ctrl+V'));

  // 4. Empty clipboard shows empty toast & focuses #chat-input
  sb.setClipboardReadImpl(async () => []);
  sb.api.openAttachMenu();
  menuEl.querySelector('#pt-attach-opt-paste').click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachClipboardEmptyToast('Ctrl+V'));
});

test('Global View B paste, items+files merge, text/html data:image decode, Windows BMP->PNG transcode, no silent swallow, full-screen drop, & attach bar memoization', async () => {
  let bmpCreated = 0;
  const sb = createResilienceSandbox({
    initialCapabilities: ['thread_attachments', 'slash_commands'],
    createImageBitmap: async () => {
      bmpCreated += 1;
      return { width: 4, height: 4, closed: false, close() { this.closed = true; } };
    },
    canvasHooks: {
      createCanvas() {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage() {} }),
          toBlob: (cb) =>
            cb({
              size: 8,
              type: 'image/png',
              _dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              async arrayBuffer() {
                return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;
              },
            }),
        };
      },
    },
  });

  // 1. Focus on #chat-stream (NOT #chat-input) -> Ctrl+V paste bubbles to document listener & attaches PNG
  const streamEl = sb.dom.getEl('chat-stream');
  streamEl.focus();
  const streamPasteEvt = streamEl.dispatchEvent({
    type: 'paste',
    bubbles: true,
    clipboardData: {
      types: ['Files'],
      getData: () => '',
      items: [
        {
          kind: 'file',
          type: 'image/png',
          getAsFile: () => makeFakeFile({ name: 'stream-paste.png', type: 'image/png', bytes: [1, 2, 3, 4] }),
        },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(streamPasteEvt.defaultPrevented, true);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);
  assert.equal(sb.api.getState().pendingComposerAttachments[0].name, 'stream-paste.png');

  // 2. Focus on another independent <input> (#pt-attach-ws-search) MUST NOT be hijacked by document paste fallback
  const wsSearch = sb.dom.makeEl('INPUT', 'pt-attach-ws-search');
  sb.dom.getEl('pt-attach-menu').appendChild(wsSearch);
  wsSearch.focus();
  const otherInputEvt = wsSearch.dispatchEvent({
    type: 'paste',
    bubbles: true,
    clipboardData: {
      types: ['Files'],
      getData: () => '',
      files: [makeFakeFile({ name: 'ignored.png', type: 'image/png', bytes: [5, 6] })],
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(otherInputEvt.defaultPrevented, false);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);

  // 3. items + files merge deduplicates same file & preserves extra file in files
  const dupFileA = makeFakeFile({ name: 'a.png', type: 'image/png', bytes: [1, 2, 3] });
  const dupFileAClone = makeFakeFile({ name: 'a.png', type: 'image/png', bytes: [1, 2, 3] });
  const extraFileB = makeFakeFile({ name: 'b.png', type: 'image/png', bytes: [4, 5, 6, 7] });
  const merged = sb.api.extractFilesFromClipboard({
    items: [{ kind: 'file', type: 'image/png', getAsFile: () => dupFileA }],
    files: [dupFileAClone, extraFileB],
    getData: () => '',
  });
  assert.equal(merged.length, 2);
  assert.equal(merged[0].name, 'a.png');
  assert.equal(merged[1].name, 'b.png');

  // 4. text/html <img src="data:image/png;base64,..."> fallback (and skips > 4MB oversized HTML data URI)
  sb.api.clearComposerAttachments();
  const smallB64 = Buffer.from([137, 80, 78, 71, 1, 2, 3]).toString('base64');
  const bigB64 = 'A'.repeat(Math.ceil((4 * 1024 * 1024 * 4) / 3) + 128);
  const htmlFiles = sb.api.extractFilesFromClipboard({
    items: [],
    files: [],
    getData: (t) =>
      t === 'text/html'
        ? `<div><img src="data:image/png;base64,${smallB64}"><img src="data:image/png;base64,${bigB64}"></div>`
        : '',
  });
  assert.equal(htmlFiles.length, 1);
  assert.equal(htmlFiles[0].type, 'image/png');

  // 5. Windows image/bmp lossless transcode -> image/png
  const bmpAdded = await sb.api.addComposerAttachmentFiles([
    makeFakeFile({ name: 'win-snip.bmp', type: 'image/bmp', bytes: [66, 77, 1, 2, 3] }),
  ]);
  assert.equal(bmpAdded, 1);
  assert.equal(bmpCreated, 1);
  assert.equal(sb.api.getState().pendingComposerAttachments[0].name, 'win-snip.png');
  assert.equal(sb.api.getState().pendingComposerAttachments[0].mimeType, 'image/png');

  // 6. Never silently swallow pasted images when disallowed or unreadable
  sb.toastCalls.length = 0;
  sb.api.setOpenThread({
    threadId: 'pt-ssh-mirror',
    engine: 'claude',
    claude: { transport: 'ssh', ssh: { mode: 'remote_mirror' } },
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  await sb.api.handleComposerPaste({
    clipboardData: {
      types: ['Files'],
      getData: () => '',
      files: [makeFakeFile({ name: 'blocked.png', type: 'image/png', bytes: [1, 2] })],
    },
  });
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].claudeSshAttachMirrorNoImageToast);

  sb.api.setCapabilities(['slash_commands']);
  await sb.api.handleComposerPaste({
    clipboardData: {
      types: ['Files'],
      getData: () => '',
      files: [makeFakeFile({ name: 'nocap.png', type: 'image/png', bytes: [1, 2] })],
    },
  });
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachUnsupportedBackendErr);

  sb.api.setCapabilities(['thread_attachments', 'slash_commands']);
  sb.api.setOpenThread({
    threadId: 'pt-thr-001',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  await sb.api.handleComposerPaste({
    clipboardData: {
      types: ['image/png'],
      getData: () => '',
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
    },
  });
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachClipboardUnreadableToast);

  // 7. Full-screen drag & drop on #thread-screen (#chat-stream / #chat-msg-child) without child flicker
  const pill = sb.dom.getEl('composer-pill');
  const threadScreen = sb.dom.getEl('thread-screen');
  const msgChild = sb.dom.getEl('chat-msg-child');
  const enterStream = streamEl.dispatchEvent({
    type: 'dragenter',
    bubbles: true,
    dataTransfer: { types: ['Files'] },
  });
  assert.equal(enterStream.defaultPrevented, true);
  assert.equal(pill.classList.contains('is-drag-over'), true);
  assert.equal(threadScreen.classList.contains('is-drag-over'), true);

  msgChild.dispatchEvent({
    type: 'dragenter',
    bubbles: true,
    dataTransfer: { types: ['Files'] },
  });
  streamEl.dispatchEvent({
    type: 'dragleave',
    bubbles: true,
    relatedTarget: msgChild,
    dataTransfer: { types: ['Files'] },
  });
  assert.equal(pill.classList.contains('is-drag-over'), true, 'Crossing child elements inside #thread-screen must not flicker off');

  const countBeforeDrop = sb.api.getState().pendingComposerAttachments.length;
  const dropStreamEvt = streamEl.dispatchEvent({
    type: 'drop',
    bubbles: true,
    dataTransfer: {
      types: ['Files'],
      files: [makeFakeFile({ name: 'fullscreen-drop.png', type: 'image/png', bytes: [9, 8, 7] })],
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(dropStreamEvt.defaultPrevented, true);
  assert.equal(pill.classList.contains('is-drag-over'), false);
  assert.equal(threadScreen.classList.contains('is-drag-over'), false);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, countBeforeDrop + 1);

  // 8. renderComposerAttachBar() signature short-circuit avoids redundant innerHTML writes on 1.2s polling
  const attachBar = sb.dom.getEl('composer-attach-bar');
  const writesAfterDrop = attachBar.innerHtmlWriteCount;
  for (let i = 0; i < 5; i += 1) {
    sb.api.renderComposerAttachBar();
  }
  assert.equal(attachBar.innerHtmlWriteCount, writesAfterDrop, 'Unchanged poll must not rewrite #composer-attach-bar innerHTML');

  sb.api.applyLocaleTest('en');
  assert.equal(attachBar.innerHtmlWriteCount, writesAfterDrop + 1, 'Locale switch invalidates signature & re-renders');
  sb.api.renderComposerAttachBar();
  assert.equal(attachBar.innerHtmlWriteCount, writesAfterDrop + 1);
  assert.match(attachBar.innerHTML, /<img[^>]*class="composer-attach-thumb-img"[^>]*\bdraggable="false"/);
});

test('Review hardening (thr-777): rich-text/Office paste guards, data-src rejection, clipboard.read race/timeout, BMP dimension bomb, error-envelope tightening, and draggable="false"', async () => {
  const smallPngB64 = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]).toString('base64');
  let createBitmapCalls = 0;
  let lastCanvas = null;
  let forceTimeoutOnce = false;
  const sb = createResilienceSandbox({
    initialCapabilities: ['thread_attachments', 'slash_commands'],
    setTimeout: (fn, ms, ...args) => {
      if (forceTimeoutOnce && ms >= 5000) {
        forceTimeoutOnce = false;
        return setTimeout(fn, 1, ...args);
      }
      return setTimeout(fn, ms, ...args);
    },
    clearTimeout,
    createImageBitmap: async () => {
      createBitmapCalls += 1;
      return { width: 4, height: 4, closed: false, close() { this.closed = true; } };
    },
    canvasHooks: {
      createCanvas() {
        lastCanvas = {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage() {} }),
          toBlob: (cb) =>
            cb({
              size: 8,
              type: 'image/png',
              _dataUrl: `data:image/png;base64,${smallPngB64}`,
              async arrayBuffer() {
                return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;
              },
            }),
        };
        return lastCanvas;
      },
    },
  });

  // 1. P1-1: Feishu/web rich-text paste with non-empty text/plain + HTML inline emoji MUST extract 0 images and fire 0 false toasts (even in remote_mirror)
  sb.toastCalls.length = 0;
  const feishuCd = {
    types: ['text/plain', 'text/html'],
    items: [],
    files: [],
    getData: (t) => {
      if (t === 'text/plain') return 'Hello Feishu text';
      if (t === 'text/html') {
        return `<p>Hello <img src="data:image/png;base64,${smallPngB64}" alt="emoji"></p>`;
      }
      return '';
    },
  };
  assert.equal(sb.api.extractFilesFromClipboard(feishuCd).length, 0);

  sb.api.setOpenThread({
    threadId: 'pt-ssh-mirror-rich',
    engine: 'claude',
    claude: { transport: 'ssh', ssh: { mode: 'remote_mirror' } },
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  await sb.api.handleComposerPaste({ clipboardData: feishuCd });
  assert.equal(sb.toastCalls.length, 0, 'Rich-text paste in remote_mirror must not trigger image warning toast');
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);

  // Switch back to normal thread for remaining paste checks
  sb.api.setOpenThread({
    threadId: 'pt-thr-001',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });

  // 1b. Empty/whitespace text/plain + HTML <img> extracts image while rejecting lazy data-src= placeholder
  const htmlOnlyCd = {
    types: ['text/plain', 'text/html'],
    items: [],
    files: [],
    getData: (t) => {
      if (t === 'text/plain') return '   \n  ';
      if (t === 'text/html') {
        return `<div><IMG data-src="data:image/png;base64,${smallPngB64}"><img class="shot" src="data:image/png;base64,${smallPngB64}"></div>`;
      }
      return '';
    },
  };
  const htmlOnlyFiles = sb.api.extractFilesFromClipboard(htmlOnlyCd);
  assert.equal(htmlOnlyFiles.length, 1);
  assert.equal(htmlOnlyFiles[0].type, 'image/png');

  // 1c. Document fallback paste reuses extractedFiles without double-parsing clipboard
  let htmlGetCount = 0;
  const streamEl = sb.dom.getEl('chat-stream');
  streamEl.focus();
  sb.api.clearComposerAttachments();
  const reuseEvt = streamEl.dispatchEvent({
    type: 'paste',
    bubbles: true,
    clipboardData: {
      types: ['text/html'],
      items: [],
      files: [],
      getData: (t) => {
        if (t === 'text/html') {
          htmlGetCount += 1;
          return `<img src="data:image/png;base64,${smallPngB64}">`;
        }
        return '';
      },
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(reuseEvt.defaultPrevented, true);
  assert.equal(htmlGetCount, 1, 'document paste listener + handleComposerPaste must parse clipboard only once');
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 1);
  sb.api.clearComposerAttachments();

  // 2. P2-3: Word/Excel/WPS copy (non-empty text/plain + text/rtf OR Office XML + synthesized image/png) ignores synthesized snapshot
  const officeRtfCd = {
    types: ['text/plain', 'text/rtf', 'Files'],
    items: [
      {
        kind: 'file',
        type: 'image/png',
        getAsFile: () => makeFakeFile({ name: 'word-snapshot.png', type: 'image/png', bytes: [1, 2, 3, 4] }),
      },
    ],
    files: [makeFakeFile({ name: 'word-snapshot.png', type: 'image/png', bytes: [1, 2, 3, 4] })],
    getData: (t) => (t === 'text/plain' ? 'Copied Word paragraph' : ''),
  };
  assert.equal(sb.api.extractFilesFromClipboard(officeRtfCd).length, 0);

  const officeXmlCd = {
    types: ['text/plain', 'text/html', 'image/png'],
    items: [
      {
        kind: 'file',
        type: 'image/png',
        getAsFile: () => makeFakeFile({ name: 'excel-range.png', type: 'image/png', bytes: [5, 6, 7] }),
      },
    ],
    files: [],
    getData: (t) => {
      if (t === 'text/plain') return 'CellA1\tCellB1';
      if (t === 'text/html') {
        return '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><body><table></table></body></html>';
      }
      return '';
    },
  };
  assert.equal(sb.api.extractFilesFromClipboard(officeXmlCd).length, 0);

  sb.toastCalls.length = 0;
  const officeDropEvt = streamEl.dispatchEvent({
    type: 'paste',
    bubbles: true,
    clipboardData: officeRtfCd,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(officeDropEvt.defaultPrevented, false);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);
  assert.equal(sb.toastCalls.length, 0);

  // 3. P2-1: triggerAttachClipboardPaste aborts cleanly if user switches openThreadId while clipboard.read() is in flight
  let resolveClipboardRead = null;
  sb.setClipboardReadImpl(
    () =>
      new Promise((resolve) => {
        resolveClipboardRead = resolve;
      }),
  );
  sb.toastCalls.length = 0;
  const pastePendingPromise = sb.api.triggerAttachClipboardPaste();
  sb.api.setOpenThread({
    threadId: 'pt-thr-switched',
    engine: 'antigravity',
    model: 'gemini-3-pro',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  });
  resolveClipboardRead([
    {
      types: ['image/png'],
      getType: async () => makeFakeFile({ name: 'late.png', type: 'image/png', bytes: [137, 80, 78, 71] }),
    },
  ]);
  const switchedOk = await pastePendingPromise;
  assert.equal(switchedOk, false);
  assert.equal(sb.api.getState().pendingComposerAttachments.length, 0);
  assert.equal(sb.toastCalls.length, 0);

  // 3b. triggerAttachClipboardPaste falls back cleanly when clipboard.read() hangs past timeout
  forceTimeoutOnce = true;
  sb.setClipboardReadImpl(() => new Promise(() => {}));
  sb.toastCalls.length = 0;
  const timeoutOk = await sb.api.triggerAttachClipboardPaste();
  assert.equal(timeoutOk, false);
  assert.equal(sb.toastCalls.at(-1)?.msg, sb.api.I18N['zh-CN'].attachClipboardFallbackToast('Ctrl+V'));

  // 4. P2-2: Oversized BMP header (20000x20000) is blocked pre-decode; valid 4x4 BMP transcodes & resets canvas dimensions
  const makeBmpBytes = (w, h) => {
    const buf = new Uint8Array(54);
    buf[0] = 0x42;
    buf[1] = 0x4d;
    const dv = new DataView(buf.buffer);
    dv.setUint32(2, 54, true);
    dv.setUint32(10, 54, true);
    dv.setUint32(14, 40, true);
    dv.setInt32(18, w, true);
    dv.setInt32(22, h, true);
    return buf;
  };
  createBitmapCalls = 0;
  const bombBmp = makeFakeFile({ name: 'bomb.bmp', type: 'image/bmp', bytes: makeBmpBytes(20000, 20000) });
  const bombRes = await sb.api.transcodeImageFileToPng(bombBmp);
  assert.equal(bombRes, null);
  assert.equal(createBitmapCalls, 0, 'Oversized BMP header must reject before createImageBitmap');

  const validBmp = makeFakeFile({ name: 'valid-4x4.bmp', type: 'image/bmp', bytes: makeBmpBytes(4, 4) });
  const validRes = await sb.api.transcodeImageFileToPng(validBmp);
  assert.equal(validRes?.type, 'image/png');
  assert.equal(createBitmapCalls, 1);
  assert.equal(lastCanvas.width, 0, 'canvas.width must reset to 0 after transcode');
  assert.equal(lastCanvas.height, 0, 'canvas.height must reset to 0 after transcode');

  // 5. P3-1 & P3-8: Legacy success payload WITH message still detects missing_server_info; message-stream user img has draggable="false"
  sb.api.inspectServerInfo(
    { ok: true, message: 'legacy done', thread: { threadId: 'pt-thr-1' } },
    { expectServerInfo: true },
  );
  assert.equal(sb.api.getState().backendVersionMismatch?.reason, 'missing_server_info');
  assert.equal(sb.api.supportsThreadAttachments(), false);

  sb.api.setCapabilities(['thread_attachments']);
  if (typeof sb.api.buildUserMessageBubbleHtml === 'function') {
    const bubble = sb.api.buildUserMessageBubbleHtml({
      id: 'u1',
      text: 'hi',
      attachments: [
        {
          kind: 'image',
          name: 'shot.png',
          mimeType: 'image/png',
          byteSize: 12,
          previewDataUrl: `data:image/png;base64,${smallPngB64}`,
        },
      ],
    });
    assert.match(bubble.html, /<img[^>]*class="msg-user-att-thumb"[^>]*\bdraggable="false"/);
  }
  const appJsSrc = readFileSync(APP_JS_PATH, 'utf8');
  assert.match(appJsSrc, /<img class="msg-user-att-thumb"[^>]*\bdraggable="false"/);
  assert.match(appJsSrc, /<img class="composer-attach-thumb-img"[^>]*\bdraggable="false"/);
});
