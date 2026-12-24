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

const APP_JS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const THEME_CSS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const HOOK_HANDLER_MJS_PATH = path.join(REPO_ROOT, 'scripts', 'hook-handler.mjs');

function sliceBetween(source, startMarker, endMarker) {
  const startIdx = source.indexOf(startMarker);
  assert.ok(startIdx >= 0, `Missing start marker: ${startMarker}`);
  const endIdx = source.indexOf(endMarker, startIdx);
  assert.ok(endIdx > startIdx, `Missing end marker: ${endMarker}`);
  return source.slice(startIdx, endIdx);
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function kebabToCamel(str) {
  return String(str || '').replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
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
      assert.ok(m, `Unsupported selector id part: ${part}`);
      res.id = m[1];
      rem = rem.slice(m[0].length);
    } else if (rem[0] === '.') {
      const m = rem.match(/^\.([A-Za-z0-9_-]+)/);
      assert.ok(m, `Unsupported selector class part: ${part}`);
      res.classes.push(m[1]);
      rem = rem.slice(m[0].length);
    } else if (rem[0] === '[') {
      const m = rem.match(/^\[([A-Za-z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      assert.ok(m, `Unsupported selector attr part: ${part}`);
      const attrName = m[1].toLowerCase();
      const hasVal = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
      const attrVal = m[2] ?? m[3] ?? m[4] ?? '';
      res.attrs.push({ name: attrName, hasVal, val: attrVal });
      rem = rem.slice(m[0].length);
    } else {
      throw new Error(`Unsupported CSS selector syntax in test MiniDom: "${part}"`);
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

function createHtmlDom(htmlSource, { docRef = null } = {}) {
  const idMap = new Map();

  class MiniClassList {
    constructor(el) {
      this._el = el;
    }
    _tokens() {
      return String(this._el._attrs.class || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    }
    _write(list) {
      this._el._attrs.class = list.join(' ');
    }
    contains(c) {
      return this._tokens().includes(c);
    }
    add(...cs) {
      const set = new Set(this._tokens());
      for (const c of cs) if (c) set.add(c);
      this._write([...set]);
    }
    remove(...cs) {
      const rm = new Set(cs);
      this._write(this._tokens().filter((c) => !rm.has(c)));
    }
    toggle(c, force) {
      const has = this.contains(c);
      const want = force !== undefined ? Boolean(force) : !has;
      if (want) this.add(c);
      else this.remove(c);
      return want;
    }
  }

  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this._attrs = {};
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this._listeners = new Map();
      this._text = '';
      this._rawHtml = '';
      this._value = '';
      this._hasExplicitValue = false;
      this._checked = false;
      this._selected = false;
      this.classList = new MiniClassList(this);
    }

    get nodeType() {
      return 1;
    }

    get id() {
      return this._attrs.id || '';
    }
    set id(v) {
      const prev = this._attrs.id || '';
      if (prev && idMap.get(prev) === this) idMap.delete(prev);
      const next = String(v || '');
      if (next) {
        this._attrs.id = next;
        idMap.set(next, this);
      } else {
        delete this._attrs.id;
      }
    }

    get className() {
      return this._attrs.class || '';
    }
    set className(v) {
      this._attrs.class = String(v || '');
    }

    get hidden() {
      return Object.prototype.hasOwnProperty.call(this._attrs, 'hidden');
    }
    set hidden(v) {
      if (v) this._attrs.hidden = '';
      else delete this._attrs.hidden;
    }

    get disabled() {
      return Object.prototype.hasOwnProperty.call(this._attrs, 'disabled');
    }
    set disabled(v) {
      if (v) this._attrs.disabled = '';
      else delete this._attrs.disabled;
    }

    get checked() {
      return this._checked;
    }
    set checked(v) {
      this._checked = Boolean(v);
      if (this._checked) this._attrs.checked = '';
      else delete this._attrs.checked;
    }

    get selected() {
      return this._selected;
    }
    set selected(v) {
      this._selected = Boolean(v);
      if (this._selected) this._attrs.selected = '';
      else delete this._attrs.selected;
    }

    get title() {
      return this._attrs.title || '';
    }
    set title(v) {
      this._attrs.title = String(v ?? '');
    }

    get placeholder() {
      return this._attrs.placeholder || '';
    }
    set placeholder(v) {
      this._attrs.placeholder = String(v ?? '');
    }

    get href() {
      return this._attrs.href || '';
    }
    set href(v) {
      this._attrs.href = String(v ?? '');
    }

    get options() {
      if (this.tagName !== 'SELECT') return [];
      const out = [];
      const walk = (n) => {
        for (const ch of n.children) {
          if (ch.tagName === 'OPTION') out.push(ch);
          else walk(ch);
        }
      };
      walk(this);
      return out;
    }

    get value() {
      if (this.tagName === 'SELECT') {
        const opts = this.options;
        const selOpt = opts.find((o) => o.selected);
        if (selOpt) return selOpt.value;
        return opts.length > 0 ? opts[0].value : this._value;
      }
      if (this.tagName === 'OPTION') {
        return this._hasExplicitValue ? this._value : this.textContent;
      }
      if (this.tagName === 'TEXTAREA') {
        return this._hasExplicitValue ? this._value : this._text;
      }
      return this._value;
    }

    set value(v) {
      const s = String(v ?? '');
      this._value = s;
      this._hasExplicitValue = true;
      if (this.tagName === 'SELECT') {
        for (const opt of this.options) {
          opt.selected = opt.value === s;
        }
      }
    }

    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }

    set textContent(v) {
      for (const ch of this.children) ch._unregisterSubtree();
      this.children = [];
      this._rawHtml = '';
      this._text = String(v ?? '');
      if (this.tagName === 'TEXTAREA') {
        this._value = this._text;
        this._hasExplicitValue = true;
      }
    }

    get innerHTML() {
      if (this._rawHtml) return this._rawHtml;
      if (this.children.length === 0) return this._text;
      const escText = (s) =>
        String(s || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
      const escAttr = (s) => escText(s).replace(/"/g, '&quot;');
      const serialize = (node) => {
        const tag = node.tagName.toLowerCase();
        const attrPairs = Object.entries(node._attrs)
          .map(([k, v]) =>
            v === '' && (k === 'hidden' || k === 'disabled' || k === 'checked' || k === 'selected')
              ? k
              : `${k}="${escAttr(v)}"`,
          )
          .join(' ');
        const open = attrPairs ? `<${tag} ${attrPairs}>` : `<${tag}>`;
        if (VOID_TAGS.has(tag)) return open;
        const inner = node._rawHtml || escText(node._text) + node.children.map(serialize).join('');
        return `${open}${inner}</${tag}>`;
      };
      return escText(this._text) + this.children.map(serialize).join('');
    }

    set innerHTML(html) {
      for (const ch of this.children) ch._unregisterSubtree();
      this.children = [];
      this._text = '';
      const raw = String(html ?? '');
      this._rawHtml = raw;
      parseHtmlInto(this, raw);
      if (this.tagName === 'SELECT') {
        const opts = this.options;
        if (opts.length > 0 && !opts.some((o) => o.selected)) {
          opts[0].selected = true;
          this._value = opts[0].value;
        } else if (opts.length === 0) {
          this._value = '';
        }
      }
    }

    insertAdjacentHTML(position, html) {
      if (position === 'beforeend') {
        this._rawHtml += String(html ?? '');
        parseHtmlInto(this, String(html ?? ''));
      }
    }

    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      child._registerSubtree();
      return child;
    }

    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
      this._unregisterSubtree();
    }

    _registerSubtree() {
      if (this.id) idMap.set(this.id, this);
      for (const ch of this.children) ch._registerSubtree();
    }

    _unregisterSubtree() {
      if (this.id && idMap.get(this.id) === this) idMap.delete(this.id);
      for (const ch of this.children) ch._unregisterSubtree();
    }

    setAttribute(name, value) {
      const k = String(name || '').toLowerCase();
      const s = String(value ?? '');
      this._attrs[k] = s;
      if (k === 'id') this.id = s;
      else if (k === 'value') {
        this._value = s;
        this._hasExplicitValue = true;
      } else if (k === 'checked') {
        this._checked = true;
      } else if (k === 'selected') {
        this._selected = true;
      } else if (k.startsWith('data-')) {
        this.dataset[kebabToCamel(k.slice(5))] = s;
      }
    }

    getAttribute(name) {
      const k = String(name || '').toLowerCase();
      if (k.startsWith('data-')) {
        const dk = kebabToCamel(k.slice(5));
        if (Object.prototype.hasOwnProperty.call(this.dataset, dk)) {
          return String(this.dataset[dk]);
        }
      }
      return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null;
    }

    removeAttribute(name) {
      const k = String(name || '').toLowerCase();
      delete this._attrs[k];
      if (k.startsWith('data-')) {
        delete this.dataset[kebabToCamel(k.slice(5))];
      }
    }

    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, String(name || '').toLowerCase());
    }

    _matchesPart(part) {
      if (part.tag && this.tagName.toLowerCase() !== part.tag) return false;
      if (part.id && this.id !== part.id) return false;
      for (const cls of part.classes) {
        if (!this.classList.contains(cls)) return false;
      }
      for (const attr of part.attrs) {
        const cur = this.getAttribute(attr.name);
        if (cur === null) return false;
        if (attr.hasVal && cur !== attr.val) return false;
      }
      return true;
    }

    matches(selector) {
      const groups = String(selector || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return groups.some((grp) => {
        const steps = tokenizeComplexSelector(grp);
        if (!steps.length) return false;
        let idx = steps.length - 1;
        let cur = this;
        if (!cur._matchesPart(steps[idx].part)) return false;
        while (idx > 0) {
          const comb = steps[idx].combinator;
          idx -= 1;
          if (comb === 'child') {
            cur = cur.parentNode;
            if (!cur || !cur._matchesPart(steps[idx].part)) return false;
          } else {
            let anc = cur.parentNode;
            while (anc && !anc._matchesPart(steps[idx].part)) {
              anc = anc.parentNode;
            }
            if (!anc) return false;
            cur = anc;
          }
        }
        return true;
      });
    }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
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
      const found = [];
      const seen = new Set();
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.matches(selector) && !seen.has(ch)) {
            seen.add(ch);
            found.push(ch);
          }
          walk(ch);
        }
      };
      walk(this);
      return found;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    addEventListener(type, fn) {
      if (typeof fn !== 'function') return;
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }

    dispatchEvent(evt) {
      const eventObj =
        evt && typeof evt === 'object'
          ? evt
          : { type: String(evt || 'click') };
      eventObj.target = eventObj.target || this;
      let stopped = false;
      let defaultPrevented = false;
      eventObj.stopPropagation = () => {
        stopped = true;
      };
      eventObj.preventDefault = () => {
        defaultPrevented = true;
        eventObj.defaultPrevented = true;
      };
      let cur = this;
      const promises = [];
      while (cur && !stopped) {
        const list = cur._listeners.get(eventObj.type) || [];
        for (const fn of list) {
          eventObj.currentTarget = cur;
          const out = fn.call(cur, eventObj);
          if (out && typeof out.then === 'function') promises.push(out);
        }
        if (eventObj.bubbles === false) break;
        cur = cur.parentNode;
      }
      void defaultPrevented;
      return promises.length ? Promise.all(promises) : true;
    }

    click() {
      if (this.disabled) return;
      if (this.tagName === 'INPUT' && this.getAttribute('type') === 'checkbox') {
        this.checked = !this.checked;
      }
      return this.dispatchEvent({ type: 'click', target: this, bubbles: true });
    }

    focus() {
      if (docRef) docRef.activeElement = this;
    }

    scrollIntoView() {}
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 320, height: 24, right: 320, bottom: 24 };
    }
  }

  function parseHtmlInto(rootEl, html) {
    const bodyMatch = String(html || '').match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    const content = bodyMatch ? bodyMatch[1] : String(html || '');
    const stack = [rootEl];
    const tokenRe = /<!--[\s\S]*?-->|<\/([A-Za-z][A-Za-z0-9-]*)\s*>|<([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;
    let lastIdx = 0;
    let m;
    while ((m = tokenRe.exec(content)) !== null) {
      if (m.index > lastIdx) {
        const rawText = content.slice(lastIdx, m.index);
        const curParent = stack[stack.length - 1];
        if (curParent) curParent._text += decodeHtmlEntities(rawText);
      }
      lastIdx = tokenRe.lastIndex;
      if (m[0].startsWith('<!--')) continue;
      if (m[1]) {
        const closeTag = m[1].toLowerCase();
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName.toLowerCase() === closeTag) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const tag = m[2].toLowerCase();
      if (tag === 'script' || tag === 'style') continue;
      const el = new MiniElement(tag);
      const attrStr = m[3] || '';
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const name = am[1].toLowerCase();
        const val = am[2] ?? am[3] ?? am[4] ?? '';
        el.setAttribute(name, decodeHtmlEntities(val));
      }
      const parent = stack[stack.length - 1];
      parent.appendChild(el);
      const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
      if (!selfClose) {
        stack.push(el);
      }
    }
    if (lastIdx < content.length && stack[stack.length - 1]) {
      stack[stack.length - 1]._text += decodeHtmlEntities(content.slice(lastIdx));
    }
  }

  const root = new MiniElement('body');
  parseHtmlInto(root, htmlSource);
  return { root, idMap, MiniElement };
}

function bootCoordinatorTasksSandbox({
  storageMode = 'memory',
  initialWorkspace = '/repo/app',
  initialCapabilities = ['coordinator_tasks', 'batch_archive_worktrees', 'compact_state'],
  initialApiRevision = 20,
  initialLocale = 'en',
  onFetch = null,
} = {}) {
  const htmlSource = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const appSourceRaw = fs.readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');

  const docListeners = new Map();
  const winListeners = new Map();
  const docElDataset = {};

  const docProxy = {
    hidden: false,
    activeElement: null,
    documentElement: {
      dataset: docElDataset,
      classList: { add() {}, remove() {}, toggle() {} },
      appendChild() {},
    },
    createElement(tag) {
      return new dom.MiniElement(tag);
    },
    getElementById(id) {
      return dom.idMap.get(id) || null;
    },
    querySelector(sel) {
      return dom.root.querySelector(sel);
    },
    querySelectorAll(sel) {
      return dom.root.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const dom = createHtmlDom(htmlSource, { docRef: docProxy });
  docProxy.body = dom.root;

  const memStore = new Map();
  const localStorageObj =
    storageMode === 'throw'
      ? {
          getItem() {
            throw new Error('localStorage disabled');
          },
          setItem() {
            throw new Error('localStorage disabled');
          },
        }
      : {
          getItem(k) {
            return memStore.has(k) ? memStore.get(k) : null;
          },
          setItem(k, v) {
            memStore.set(k, String(v));
          },
        };

  let curWorkspace = initialWorkspace;
  let workspaceListener = null;
  let conversationListener = null;
  const fetchCalls = [];
  const nextTimer = 1;

  const fetchImpl = async (url, init = {}) => {
    const urlStr = String(url || '');
    const method = String(init?.method || 'GET').toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
    fetchCalls.push({ url: urlStr, method, body: parsedBody });
    if (typeof onFetch === 'function') {
      const resPayload = await onFetch({ url: urlStr, method, body: parsedBody, fetchCalls });
      const rawJson = resPayload?.json ?? resPayload ?? {};
      const isBareNotFound =
        Number(resPayload?.status) === 404 && !rawJson?.errorCode && !rawJson?.action;
      const finalJson =
        rawJson &&
        typeof rawJson === 'object' &&
        !('serverInfo' in rawJson) &&
        !isBareNotFound
          ? {
              ...rawJson,
              serverInfo: {
                apiRevision: initialApiRevision,
                capabilities: initialCapabilities,
                version: '2.1.0',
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
    if (urlStr.startsWith('/api/state')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            ok: true,
            locale: initialLocale,
            scopeKey: `ws:${curWorkspace}`,
            projectId: 'proj-test',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [],
            tasks: [],
            tasksDigest: 'dig-0',
            archivedTasksCount: 0,
            archivedCount: 0,
            archivedDigest: 'arch-0',
            decisions: [],
            serverInfo: {
              apiRevision: initialApiRevision,
              capabilities: initialCapabilities,
              version: '2.0.1',
            },
          });
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          ok: true,
          settings: { coordinator: {}, workers: {} },
          models: [],
          memory: { indexContent: '', topics: [] },
          status: { updateAvailable: false, currentVersion: '2.0.1' },
          serverInfo: {
            apiRevision: initialApiRevision,
            capabilities: initialCapabilities,
            version: '2.0.1',
          },
        });
      },
    };
  };

  const toggledConversations = [];
  const windowObj = {
    location: { search: '' },
    localStorage: localStorageObj,
    sidecar: {
      async getWorkspaceUris() {
        return curWorkspace ? [curWorkspace] : [];
      },
      onWorkspaceChange(fn) {
        workspaceListener = fn;
      },
      onConversationChange(fn) {
        conversationListener = fn;
      },
      async getConversationId() {
        return 'conv-coord-1';
      },
      ui: {
        toggleConversation(id) {
          toggledConversations.push(id);
        },
      },
      openUrl() {},
      openFolder() {},
      postMessage() {},
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    navigator: { clipboard: { async writeText() {} } },
  };

  const sandbox = {
    window: windowObj,
    document: docProxy,
    navigator: windowObj.navigator,
    localStorage: localStorageObj,
    location: windowObj.location,
    fetch: fetchImpl,
    URL,
    URLSearchParams,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Math,
    Date,
    RegExp,
    Error,
    Promise,
    Number,
    String,
    Boolean,
    AbortController: class AbortController {
      constructor() {
        this.signal = {};
      }
      abort() {}
    },
    setTimeout,
    clearTimeout,
    setInterval() {
      return nextTimer;
    },
    clearInterval() {},
    requestAnimationFrame(cb) {
      return setTimeout(cb, 0);
    },
    cancelAnimationFrame(id) {
      clearTimeout(id);
    },
    HTMLElement: dom.MiniElement,
    MutationObserver: class MutationObserver {
      observe() {}
      disconnect() {}
    },
    getComputedStyle() {
      return { color: 'rgb(19, 20, 22)' };
    },
    console: { log() {}, warn() {}, error() {}, debug() {} },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  const bootMarker = '\n  start();\n})();';
  assert.ok(appSourceRaw.endsWith(bootMarker) || appSourceRaw.endsWith('\n  start();\r\n})();') || appSourceRaw.includes('\n  start();\n})();'), 'Expected start() footer in app.js');
  const injectedApp = appSourceRaw.replace(
    /\n\s*start\(\);\s*\n\}\)\(\);\s*$/,
    `
  globalThis.__PT_TEST__ = {
    I18N,
    applyLocale: typeof applyLocale === 'function' ? applyLocale : null,
    supportsCoordinatorTasks: typeof supportsCoordinatorTasks === 'function' ? supportsCoordinatorTasks : null,
    supportsCoordinatorTaskArchiveThreads:
      typeof supportsCoordinatorTaskArchiveThreads === 'function' ? supportsCoordinatorTaskArchiveThreads : null,
    getTaskBusyKeysSize: () => (typeof taskBusyKeys !== 'undefined' && taskBusyKeys ? taskBusyKeys.size : 0),
    renderBoard: typeof renderBoard === 'function' ? renderBoard : null,
    refreshBoard: typeof refreshBoard === 'function' ? refreshBoard : null,
    resetScopeOnWorkspaceChange: typeof resetScopeOnWorkspaceChange === 'function' ? resetScopeOnWorkspaceChange : null,
    resetTasksUiState: typeof resetTasksUiState === 'function' ? resetTasksUiState : null,
    validateClientTaskIssueRefInput: typeof validateClientTaskIssueRefInput === 'function' ? validateClientTaskIssueRefInput : null,
    renderTaskIssueRefHtml: typeof renderTaskIssueRefHtml === 'function' ? renderTaskIssueRefHtml : null,
    filterArchivedThreads: typeof filterArchivedThreads === 'function' ? filterArchivedThreads : null,
    setArchivedTaskFilter: typeof setArchivedTaskFilter === 'function' ? setArchivedTaskFilter : null,
    setBoardGroupMode: typeof setBoardGroupMode === 'function' ? setBoardGroupMode : null,
    resolveBoardGroupMode: typeof resolveBoardGroupMode === 'function' ? resolveBoardGroupMode : null,
    switchBoardTab: typeof switchBoardTab === 'function' ? switchBoardTab : null,
    setDrawerOpen: typeof setDrawerOpen === 'function' ? setDrawerOpen : null,
    openCoordTaskCreateModal: typeof openCoordTaskCreateModal === 'function' ? openCoordTaskCreateModal : null,
    openCoordTaskEditModal: typeof openCoordTaskEditModal === 'function' ? openCoordTaskEditModal : null,
    openCoordTaskLinkModal: typeof openCoordTaskLinkModal === 'function' ? openCoordTaskLinkModal : null,
    openCoordThreadAssignTaskModal: typeof openCoordThreadAssignTaskModal === 'function' ? openCoordThreadAssignTaskModal : null,
    openCoordTaskArchiveModal: typeof openCoordTaskArchiveModal === 'function' ? openCoordTaskArchiveModal : null,
    openDispatchDrawerForTask: typeof openDispatchDrawerForTask === 'function' ? openDispatchDrawerForTask : null,
    runQuickTaskAction: typeof runQuickTaskAction === 'function' ? runQuickTaskAction : null,
    loadCoordTaskDetail: typeof loadCoordTaskDetail === 'function' ? loadCoordTaskDetail : null,
    loadAllTasksForArchivedScope: typeof loadAllTasksForArchivedScope === 'function' ? loadAllTasksForArchivedScope : null,
    resetExtraModalBoxes: typeof resetExtraModalBoxes === 'function' ? resetExtraModalBoxes : null,
    closePtModal: typeof closePtModal === 'function' ? closePtModal : null,
    inspectServerInfo: typeof inspectServerInfo === 'function' ? inspectServerInfo : null,
    openArchiveModal: typeof requestArchiveThread === 'function' ? requestArchiveThread : null,
    submitCoordTaskModal: typeof submitCoordTaskModal === 'function' ? submitCoordTaskModal : null,
    popoutThreadToMain: typeof popoutThreadToMain === 'function' ? popoutThreadToMain : null,
    clearTaskDetailCacheKey: (k) => cachedTaskDetailByKey.delete(k),
    addTaskBusyKey: (k) => taskBusyKeys.add(k),
    deleteTaskBusyKey: (k) => taskBusyKeys.delete(k),
    getState: () => ({
      curLocale,
      boardGroupMode,
      archivedTaskFilter,
      archivedTasksSectionExpanded,
      taskMutationToken,
      taskBusyKeys: [...taskBusyKeys],
      collapsedTaskIds: [...collapsedTaskIds],
      expandedArchivedTaskThreadIds: [...expandedArchivedTaskThreadIds],
      activeModalCtx,
      scopeEpoch,
      openThreadId,
      currentTab,
      archivedTasksListLoaded,
      backendVersionMismatch:
        typeof backendVersionMismatch !== 'undefined' ? backendVersionMismatch : null,
      archivedTasksListError,
      cachedTaskDetailKeys: [...cachedTaskDetailByKey.keys()],
      cachedAllTasks,
    }),
  };
  start();
})();
`,
  );

  vm.runInContext(injectedApp, sandbox);
  return {
    sandbox,
    api: sandbox.__PT_TEST__,
    dom,
    doc: docProxy,
    fetchCalls,
    memStore,
    toggledConversations,
    triggerWorkspaceChange(ws) {
      curWorkspace = ws;
      if (workspaceListener) workspaceListener([ws]);
    },
    triggerConversationChange(cid) {
      if (conversationListener) conversationListener(cid);
    },
  };
}

test('Issue #39 Stage 3 static contracts: HTML/CSS/JS namespaces, preserved VM slices, write security & 3-locale I18N hygiene', () => {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const css = fs.readFileSync(THEME_CSS_PATH, 'utf8');
  const app = fs.readFileSync(APP_JS_PATH, 'utf8');
  const main = fs.readFileSync(MAIN_MJS_PATH, 'utf8');
  const hookHandler = fs.readFileSync(HOOK_HANDLER_MJS_PATH, 'utf8');

  for (const [name, content] of [
    ['coordinator-tasks-ui.test.mjs', fs.readFileSync(__filename, 'utf8')],
    ['sidecars/threads/index.html', html],
    ['sidecars/threads/theme.css', css],
    ['sidecars/threads/app.js', app],
  ]) {
    assert.ok(!content.includes('\u00B7'), `${name} must not contain U+00B7 middle dot`);
  }
  assert.ok(!fs.readFileSync(__filename, 'utf8').includes('\r'), 'Test file must use strict LF');
  assert.ok(!fs.readFileSync(__filename, 'utf8').endsWith('\n\n'), 'Test file must end with single trailing LF');

  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  assert.ok(main.includes('const SERVER_API_REVISION = 49;'));
  assert.ok(app.includes('const EXPECTED_SERVER_API_REVISION = 49;'));
  assert.ok(main.includes("'coordinator_task_archive_threads'"));
  assert.ok(app.includes("serverCapabilities.has('coordinator_task_archive_threads')"));
  assert.ok(app.includes('function supportsCoordinatorTaskArchiveThreads()'));
  assert.ok(hookHandler.includes('const DIRECTIVE_VERSION = 28;'));
  assert.ok(!main.includes('execFileSync'));

  assert.ok(css.includes('.pt-modal-foot') && css.includes('flex-wrap: wrap'));

  assert.ok(!/\b(?:alert|confirm|prompt)\s*\(/.test(app), 'Forbidden native dialog call in app.js');

  for (const id of [
    'f-task-field',
    'f-task',
    'lbl-f-task',
    'archived-task-filter-wrap',
    'lbl-archived-task-filter',
    'archived-task-filter',
    'archived-tasks-section',
    'coord-tasks-arch-sec-toggle',
    'lbl-coord-tasks-arch-sec',
    'cnt-coord-tasks-arch-sec',
    'coord-tasks-arch-sec-body',
    'coord-tasks-modal-box',
    'coord-tasks-modal-form',
    'coord-tasks-modal-title-input',
    'coord-tasks-modal-issue-input',
    'coord-tasks-modal-status-wrap',
    'coord-tasks-modal-status',
    'coord-tasks-modal-summary-input',
    'coord-tasks-modal-link-box',
    'coord-tasks-modal-assign-wrap',
    'coord-tasks-modal-assign-select',
    'coord-tasks-modal-link-list',
    'coord-tasks-modal-archive-info',
    'pt-modal-alt',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing id="${id}" in index.html`);
  }

  for (const cssMarker of [
    '.pt-ctask-card',
    '.pt-ctask-view-seg',
    '.pt-ctask-thread-badge',
    '.pt-ctask-arch-sec',
    '.pt-ctask-modal-box',
    ':root[data-theme="light"] .pt-ctask-card',
    '@media (max-width: 360px)',
    '@media (max-width: 320px)',
    '.tasks-card',
    '.o2-overview-top',
  ]) {
    assert.ok(css.includes(cssMarker), `Missing CSS rule/token ${cssMarker} in theme.css`);
  }
  assert.match(css, /\.o2-time\s*\{\s*color:\s*var\(--pt-dim\);/);
  assert.match(
    css,
    /@media \(max-width: 360px\)\s*\{[\s\S]*?\.o2-threads\s*>\s*\.o2-h\s*\{[\s\S]*?flex-wrap:\s*wrap;/,
    '@media (max-width: 360px) must allow .o2-threads > .o2-h flex-wrap',
  );

  assert.ok(app.includes('[elToast, elSettingsToast]'), 'Must preserve [elToast, elSettingsToast]');
  assert.ok(app.includes('tasks-progress-card'), 'Must preserve #tasks-progress-card');
  assert.ok(app.includes('function renderTasksCard('), 'Must preserve renderTasksCard()');

  for (const [start, end] of [
    ['const EXPECTED_SERVER_API_REVISION', 'const params ='],
    ['const I18N = {', 'let curLocale ='],
    ['function resetExtraModalBoxes() {', 'function closePtModal('],
    ['// ---------- Rich Markdown', 'function bindStreamInteractiveElements('],
    ['// ---------- Plugin Version & Update Checker ----------', 'function openPluginUpdateModal('],
    ['if (ctx.mode === \'rebind_coordinator\')', 'if (ctx.mode === \'codex_danger_sandbox\')'],
    ['elModalConfirm.addEventListener(\'click\'', '// Composer auto-grow'],
  ]) {
    const slice = sliceBetween(app, start, end);
    assert.ok(slice.length > 0, `Slice ${start}..${end} empty`);
  }

  assert.ok(app.includes('resetTasksUiState();'), 'refreshBoard / scope reset must invoke resetTasksUiState()');
  const taskTokenIncrements = app.match(/taskMutationToken\s*\+=\s*1/g) || [];
  assert.equal(
    taskTokenIncrements.length,
    1,
    'taskMutationToken += 1 must ONLY occur inside resetTasksUiState()',
  );

  const postTaskCalls = app.match(/postApi\(\s*'\/api\/task_action'/g) || [];
  assert.ok(postTaskCalls.length >= 2, 'Expected POST /api/task_action calls');
  for (const fnName of ['runQuickTaskAction', 'submitCoordTaskModal']) {
    const start = app.indexOf(`async function ${fnName}(`);
    assert.ok(start >= 0, `Missing ${fnName}`);
    const body = app.slice(start, start + 3500);
    assert.ok(body.includes("allowGetFallback: false"), `${fnName} must set allowGetFallback: false`);
    assert.ok(body.includes('timeoutMs: 0'), `${fnName} must set timeoutMs: 0`);
    assert.ok(body.includes('stripUnmatchedHostConv: true'), `${fnName} must strip unmatched host conv`);
    assert.ok(body.includes('res.action'), `${fnName} must validate res.action`);
    assert.ok(body.includes('scopeEpoch'), `${fnName} must guard scopeEpoch`);
  }

  const dispatchSlice = sliceBetween(
    app,
    "document.getElementById('btn-submit-dispatch').addEventListener('click'",
    "for (const memField of [",
  );
  assert.ok(dispatchSlice.includes("postApi(\n        '/api/dispatch',\n        ''") || dispatchSlice.includes("'/api/dispatch'"));
  assert.ok(!dispatchSlice.includes('/api/dispatch_get'), 'Dispatch must forbid /api/dispatch_get fallback');
  assert.ok(dispatchSlice.includes('allowGetFallback: false'), 'Dispatch must set allowGetFallback: false');
  assert.ok(dispatchSlice.includes('timeoutMs: 0'), 'Dispatch must set timeoutMs: 0');
  assert.ok(dispatchSlice.includes('expectServerInfo: true'), 'Dispatch must expectServerInfo');
  assert.ok(dispatchSlice.includes('reqEpoch') && dispatchSlice.includes('scopeEpoch'), 'Dispatch must guard scopeEpoch');
  assert.ok(!app.includes('coordTaskNoThreads'), 'Removed undefined coordTaskNoThreads fallback');

  const sandbox = { Map, Set, Array, Object, String, Number, Boolean, Date };
  vm.createContext(sandbox);
  const i18nSlice = sliceBetween(app, 'const I18N = {', 'let curLocale =');
  vm.runInContext(`${i18nSlice}\nglobalThis.__I18N = I18N;`, sandbox);
  const i18n = sandbox.__I18N;
  const requiredTaskKeys = [
    'fTaskLabel',
    'fTaskUngrouped',
    'coordTasksViewGrouped',
    'coordTasksViewFlat',
    'coordTasksNewBtn',
    'coordTasksNewShortBtn',
    'coordTasksUngroupedTitle',
    'coordTaskStatusActive',
    'coordTaskStatusBlocked',
    'coordTaskStatusCompleted',
    'coordTaskStatusArchived',
    'coordTaskActDispatch',
    'coordTaskActEdit',
    'coordTaskActLink',
    'coordTaskActComplete',
    'coordTaskActReopen',
    'coordTaskActArchive',
    'coordThreadAssignTaskBtn',
    'archivedTaskFilterLabel',
    'archivedTaskFilterAll',
    'archivedTaskFilterUngrouped',
    'archivedTasksSecTitle',
    'coordTaskModalCreateTitle',
    'coordTaskModalEditTitle',
    'coordTaskModalLinkTitle',
    'coordTaskModalArchiveTitle',
    'coordTaskModalArchiveOnlyBtn',
    'coordTaskModalArchiveAndThreadsBtn',
    'coordTaskArchiveWithThreadsNotice',
    'coordTaskArchiveIdleInfo',
    'coordTaskArchiveIdleSkipRunningInfo',
    'coordTaskArchiveRunningOnlyWarn',
    'coordTaskArchivedWithThreadsToast',
    'coordThreadAssignModalTitle',
    'coordTaskErrTitleReq',
    'coordTaskErrIssueInvalid',
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18n[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const k of requiredTaskKeys) {
      assert.ok(k in dict, `Locale ${loc} missing I18N key ${k}`);
    }
    for (const [k, v] of Object.entries(dict)) {
      const sample =
        typeof v === 'function'
          ? String(k === 'traceSummary' ? v(3, ['toolA', 'toolB']) : v(3, 'a', 'b'))
          : String(v);
      assert.ok(!sample.includes('\u00B7'), `I18N.${loc}.${k} contains U+00B7`);
      if (/^(?:fTask|coordTask|coordThread|archivedTask|emptyArchivedForTask)/.test(k)) {
        assert.ok(!sample.includes(' | '), `I18N.${loc}.${k} contains ASCII pipe " | "`);
      }
    }
  }
});

test('Stage 3 VM 1: capability gating (< rev 20 degradation) & live upgrade on rev 20', async () => {
  let statePayload = {
    ok: true,
    locale: 'en',
    scopeKey: 'ws:/repo/app',
    projectId: 'proj-1',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-1' },
    threads: [
      {
        threadId: 'th-1',
        localId: 'thr-001',
        title: 'Build auth',
        bucket: 'working',
        updatedAt: '2026-12-01T00:00:00Z',
        taskId: 'tsk-001',
      },
    ],
    tasks: [
      {
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: 'Task Alpha',
        status: 'active',
        counts: { active: 1, archived: 0, total: 1 },
      },
    ],
    tasksDigest: 'dig-1',
    archivedTasksCount: 1,
    archivedCount: 0,
    decisions: [],
    serverInfo: {
      apiRevision: 19,
      capabilities: ['compact_state', 'batch_archive_worktrees'],
      version: '2.0.1',
    },
  };

  const { api, doc } = bootCoordinatorTasksSandbox({
    initialApiRevision: 19,
    initialCapabilities: ['compact_state', 'batch_archive_worktrees'],
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state')) return { json: statePayload };
      return {
        json: {
          ok: true,
          settings: { coordinator: {}, workers: {} },
          models: [],
          memory: { indexContent: '', topics: [] },
          serverInfo: statePayload.serverInfo,
        },
      };
    },
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(api.supportsCoordinatorTasks(), false, 'rev 19 without capability must return false');

  const cardsEl = doc.getElementById('threads-cards');
  assert.equal(cardsEl.querySelectorAll('.pt-ctask-card').length, 0);
  assert.equal(cardsEl.querySelector('#coord-tasks-btn-new'), null);
  assert.equal(cardsEl.querySelector('#coord-tasks-view-seg'), null);
  assert.equal(cardsEl.querySelector('.pt-ctask-thread-badge'), null);
  assert.ok(cardsEl.querySelector('#o2-overview-top .overview-live-card .running-card'), 'Legacy Swarm overview live card stays intact');
  assert.equal(doc.getElementById('f-task-field').hidden, true);
  assert.equal(doc.getElementById('archived-task-filter-wrap').hidden, true);
  assert.equal(doc.getElementById('archived-tasks-section').hidden, true);

  statePayload = {
    ...statePayload,
    serverInfo: {
      apiRevision: 20,
      capabilities: ['compact_state', 'batch_archive_worktrees', 'coordinator_tasks'],
      version: '2.1.0',
    },
  };
  await api.refreshBoard(true);
  assert.equal(api.supportsCoordinatorTasks(), true);
  assert.equal(cardsEl.querySelectorAll('.pt-ctask-card').length, 1);
  assert.ok(cardsEl.querySelector('#coord-tasks-view-seg'));
  assert.ok(cardsEl.querySelector('.pt-ctask-thread-badge'));
});

test('Stage 3 VM 2: 0-task quiet default, localStorage grouped/flat persistence + throw fallback, & 0-thread task card', async () => {
  const mkSnap = (tasks, threads) => ({
    ok: true,
    locale: 'en',
    scopeKey: 'ws:/repo/app',
    projectId: 'proj-1',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-1' },
    threads,
    tasks,
    tasksDigest: `dig-${tasks.length}`,
    archivedTasksCount: 0,
    archivedCount: 0,
    decisions: [],
    serverInfo: {
      apiRevision: 20,
      capabilities: ['compact_state', 'batch_archive_worktrees', 'coordinator_tasks'],
    },
  });

  let currentSnap = mkSnap([], [
    { threadId: 'th-1', localId: 'thr-001', title: 'Solo thread', bucket: 'idle', updatedAt: '2026-12-01T00:00:00Z' },
  ]);

  const { api, doc, memStore } = bootCoordinatorTasksSandbox({
    onFetch: ({ url }) => (url.startsWith('/api/state') ? { json: currentSnap } : { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } }),
  });

  await new Promise((r) => setTimeout(r, 30));
  const cardsEl = doc.getElementById('threads-cards');
  assert.equal(cardsEl.querySelectorAll('.pt-ctask-card').length, 0);
  assert.equal(cardsEl.querySelector('#coord-tasks-view-seg'), null, '0 tasks omits view toggle');
  assert.ok(cardsEl.querySelector('#coord-tasks-btn-new'), '0 tasks retains compact +Task trigger');
  assert.ok(cardsEl.querySelector('#tasks-progress-card'), '#tasks-progress-card preserved');

  currentSnap = mkSnap(
    [
      {
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: 'Task With Zero Threads',
        status: 'active',
        counts: { active: 0, archived: 0, total: 0 },
      },
    ],
    [],
  );
  await api.refreshBoard(true);
  assert.equal(cardsEl.querySelectorAll('.pt-ctask-card').length, 1, '0 active threads + 1 task still renders task card');
  assert.ok(cardsEl.querySelector('#coord-tasks-view-seg'));

  await cardsEl.querySelector('#coord-tasks-btn-view-flat').click();
  assert.equal(api.getState().boardGroupMode, 'flat');
  assert.equal(memStore.get('apt.boardGroupMode'), 'flat');
  assert.equal(cardsEl.querySelectorAll('.pt-ctask-card').length, 0);
  assert.ok(cardsEl.querySelector('.pt-ctask-empty-threads'), 'Flat mode with 0 threads + 1 task shows flat notice');

  await cardsEl.querySelector('#coord-tasks-btn-view-grouped').click();
  assert.equal(api.getState().boardGroupMode, 'grouped');
  assert.equal(memStore.get('apt.boardGroupMode'), 'grouped');
  assert.equal(cardsEl.querySelectorAll('.pt-ctask-card').length, 1);

  const throwingBoot = bootCoordinatorTasksSandbox({
    storageMode: 'throw',
    onFetch: ({ url }) => (url.startsWith('/api/state') ? { json: currentSnap } : { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } }),
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(throwingBoot.api.resolveBoardGroupMode(currentSnap), 'grouped');
  assert.equal(throwingBoot.api.setBoardGroupMode('flat'), true);
  assert.equal(throwingBoot.api.getState().boardGroupMode, 'flat');
});

test('Stage 3 VM 3: XSS escaping, issueRef rendering, ungrouped bucket, badge locate & issue link click guard', async () => {
  const xssTitle = '<img src=x onerror=alert(1)>';
  const xssSummary = '<script>alert("xss")</script>';
  const snap = {
    ok: true,
    locale: 'en',
    scopeKey: 'ws:/repo/app',
    projectId: 'proj-1',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-1' },
    threads: [
      { threadId: 'th-1', localId: 'thr-001', title: 'Linked thread', bucket: 'working', taskId: 'tsk-001', taskLocalId: 'tsk-001' },
      { threadId: 'th-2', localId: 'thr-002', title: 'Free thread', bucket: 'idle' },
    ],
    tasks: [
      {
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: xssTitle,
        summary: xssSummary,
        status: 'blocked',
        issueRef: 'https://github.com/agy-plugins/APT/issues/39',
        counts: { active: 1, archived: 0, total: 1 },
      },
      {
        taskKey: 'tsk-002',
        localId: 'tsk-002',
        title: 'Unsafe Link Test',
        status: 'active',
        issueRef: 'javascript:alert(1)',
        counts: { active: 0, archived: 0, total: 0 },
      },
      {
        taskKey: 'tsk-003',
        localId: 'tsk-003',
        title: 'Plain Hash Ref',
        status: 'completed',
        issueRef: '#42',
        counts: { active: 0, archived: 0, total: 0 },
      },
      {
        taskKey: 'tsk-004',
        localId: 'tsk-004',
        title: 'Status Whitelist Check',
        status: 'bogus" onclick="alert(1)',
        counts: { active: 0, archived: 0, total: 0 },
      },
    ],
    tasksDigest: 'dig-xss',
    archivedTasksCount: 0,
    archivedCount: 0,
    decisions: [],
    serverInfo: {
      apiRevision: 20,
      capabilities: ['compact_state', 'coordinator_tasks'],
    },
  };

  const { api, doc } = bootCoordinatorTasksSandbox({
    onFetch: ({ url }) => (url.startsWith('/api/state') ? { json: snap } : { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } }),
  });
  await new Promise((r) => setTimeout(r, 30));

  const cardsEl = doc.getElementById('threads-cards');
  assert.ok(!cardsEl.innerHTML.includes('<img src=x'), 'title must be HTML-escaped');
  assert.ok(!cardsEl.innerHTML.includes('<script>alert'), 'summary must be HTML-escaped');
  assert.ok(!cardsEl.innerHTML.includes('javascript:alert(1)'), 'unsafe issueRef scheme must never render');

  const safeLink = cardsEl.querySelector('a.pt-ctask-issue.is-link');
  assert.ok(safeLink);
  assert.equal(safeLink.href, 'https://github.com/agy-plugins/APT/issues/39');
  assert.equal(safeLink.getAttribute('target'), '_blank');
  assert.equal(safeLink.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(safeLink.textContent, 'agy-plugins/APT#39 ↗');

  const bogusCard = cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-004"]');
  assert.ok(bogusCard);
  assert.equal(bogusCard.classList.contains('is-active'), true, 'Unknown statusSlug must normalize to active');
  assert.equal(bogusCard.getAttribute('onclick'), null);

  const card1 = cardsEl.querySelector('.pt-ctask-card[data-task-key="tsk-001"]');
  assert.ok(card1);
  assert.equal(card1.classList.contains('collapsed'), false);
  await safeLink.click();
  assert.equal(card1.classList.contains('collapsed'), false, 'Clicking issue link must not collapse task card');

  const hdr1 = card1.querySelector('.pt-ctask-hdr');
  await hdr1.click();
  assert.equal(card1.classList.contains('collapsed'), true);
  assert.ok(api.getState().collapsedTaskIds.includes('tsk-001'));

  assert.equal(cardsEl.querySelector('#coord-tasks-ungrouped').querySelectorAll('.o2-th').length, 1);

  api.setBoardGroupMode('flat');
  assert.equal(cardsEl.querySelectorAll('.pt-ctask-card').length, 0);
  const badgeBtn = cardsEl.querySelector('.pt-ctask-thread-badge');
  assert.ok(badgeBtn);
  assert.equal(badgeBtn.textContent, 'tsk-001');
  await badgeBtn.click();
  assert.equal(api.getState().boardGroupMode, 'grouped');
  assert.equal(api.getState().collapsedTaskIds.includes('tsk-001'), false, 'Badge locate must expand target task card');

  assert.equal(api.renderTaskIssueRefHtml('owner/repo#99').includes('<span class="pt-ctask-issue"'), true);
  assert.equal(api.renderTaskIssueRefHtml('javascript:alert(9)'), '');
  assert.equal(api.renderTaskIssueRefHtml('http://example.com/issue/1'), '');
  assert.equal(api.validateClientTaskIssueRefInput('http://example.com/issue/1').ok, false);
  assert.equal(api.validateClientTaskIssueRefInput('data:text/html,hi').ok, false);
  assert.equal(api.validateClientTaskIssueRefInput('https://github.com/agy-plugins/APT/issues/39').isHttps, true);
});

test('Stage 3 VM 4: lazy GET /api/tasks detail cache hit, archived filter combo & archived tasks expand/reopen', async () => {
  let stateSnap = {
    ok: true,
    locale: 'en',
    scopeKey: 'ws:/repo/app',
    projectId: 'proj-1',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-1' },
    threads: [
      { threadId: 'th-act', localId: 'thr-001', title: 'Active thread', bucket: 'working', taskId: 'tsk-001', taskLocalId: 'tsk-001' },
    ],
    tasks: [
      {
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: 'Task With Archived',
        status: 'active',
        updatedAt: '2026-12-01T00:00:00Z',
        counts: { active: 1, archived: 1, total: 2 },
      },
    ],
    tasksDigest: 'dig-lazy-1',
    archivedTasksCount: 1,
    archivedCount: 3,
    archivedDigest: 'arch-dig-1',
    decisions: [],
    serverInfo: {
      apiRevision: 20,
      capabilities: ['compact_state_payload', 'coordinator_tasks'],
    },
  };

  let allTasksResp = [
    ...stateSnap.tasks,
    {
      taskKey: 'tsk-arch-1',
      localId: 'tsk-002',
      title: 'Archived Release Task',
      status: 'archived',
      archivedAt: '2026-11-30T10:00:00Z',
      counts: { active: 0, archived: 1, total: 1 },
    },
  ];
  const archivedThreadsPayload = [
    { threadId: 'th-arch-1', localId: 'thr-010', title: 'Arch for tsk-1 keep wt', archived: true, taskId: 'tsk-001', taskLocalId: 'tsk-001', worktreePath: '/wt/1', git: { exists: true } },
    { threadId: 'th-arch-2', localId: 'thr-011', title: 'Arch ungrouped gone wt', archived: true, worktreePath: '/wt/2', git: { exists: false } },
    { threadId: 'th-arch-3', localId: 'thr-012', title: 'Arch for tsk-2', archived: true, taskId: 'tsk-arch-1', taskLocalId: 'tsk-002' },
  ];

  const apiTasksGetCalls = [];
  const taskActionCalls = [];

  const { api, doc } = bootCoordinatorTasksSandbox({
    initialCapabilities: ['coordinator_tasks', 'batch_archive_worktrees', 'compact_state_payload'],
    onFetch: ({ url, method, body }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo/app',
            archivedThreads: archivedThreadsPayload,
            archivedCount: archivedThreadsPayload.length,
            archivedDigest: stateSnap.archivedDigest,
          },
        };
      }
      if (url.startsWith('/api/state')) {
        return { json: stateSnap };
      }
      if (url.startsWith('/api/tasks')) {
        apiTasksGetCalls.push(url);
        if (url.includes('taskId=tsk-001')) {
          return {
            json: {
              ok: true,
              scopeKey: 'ws:/repo/app',
              tasksDigest: stateSnap.tasksDigest,
              task: {
                ...stateSnap.tasks[0],
                threads: [archivedThreadsPayload[0]],
              },
            },
          };
        }
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo/app',
            tasksDigest: stateSnap.tasksDigest,
            tasks: allTasksResp,
          },
        };
      }
      if (url === '/api/task_action') {
        assert.equal(method, 'POST', '/api/task_action must strictly use POST');
        taskActionCalls.push(body);
        if (body.action === 'task_reopen') {
          const reopened = { ...allTasksResp[1], status: 'active' };
          allTasksResp = [stateSnap.tasks[0], reopened];
          stateSnap = {
            ...stateSnap,
            tasks: [stateSnap.tasks[0], reopened],
            tasksDigest: 'dig-lazy-2',
            archivedTasksCount: 0,
          };
          return { json: { ok: true, action: 'task_reopen', task: reopened } };
        }
        return { json: { ok: true, action: body.action } };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(apiTasksGetCalls.length, 0, 'Initial board load must NOT eagerly fetch /api/tasks');

  const cardsEl = doc.getElementById('threads-cards');
  const toggleArchBtn = cardsEl.querySelector('button[data-action="coord-task-arch-toggle"]');
  assert.ok(toggleArchBtn);
  await toggleArchBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(apiTasksGetCalls.length, 1);
  assert.ok(apiTasksGetCalls[0].includes('taskId=tsk-001'));
  assert.ok(apiTasksGetCalls[0].includes('includeArchived=1'));
  assert.ok(cardsEl.querySelector('.pt-ctask-arch-list').innerHTML.includes('Arch for tsk-1 keep wt'));

  await cardsEl.querySelector('button[data-action="coord-task-arch-toggle"]').click();
  await cardsEl.querySelector('button[data-action="coord-task-arch-toggle"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(apiTasksGetCalls.length, 1, 'Re-expanding with matching tasksDigest must hit detail cache');

  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 30));
  const archListEl = doc.getElementById('archived-list');
  assert.equal(archListEl.querySelectorAll('.qrow').length, 3);
  assert.equal(doc.getElementById('archived-task-filter-wrap').hidden, false);
  assert.equal(doc.getElementById('archived-tasks-section').hidden, false);
  assert.equal(apiTasksGetCalls.filter((u) => !u.includes('taskId=')).length, 0, 'Collapsed #archived-tasks-section must not eagerly fetch all archived tasks');

  const taskFilter = doc.getElementById('archived-task-filter');
  taskFilter.value = 'ungrouped';
  await taskFilter.dispatchEvent({ type: 'change', bubbles: true });
  assert.equal(archListEl.querySelectorAll('.qrow').length, 1);
  assert.ok(archListEl.innerHTML.includes('thr-011'));

  await doc.getElementById('btn-arch-filter-wt').click();
  assert.equal(archListEl.querySelectorAll('.qrow').length, 0, 'ungrouped + pending_worktree has 0 rows');
  assert.equal(archListEl.textContent, api.I18N.en.emptyArchivedPendingWt);

  taskFilter.value = 'tsk-001';
  await taskFilter.dispatchEvent({ type: 'change', bubbles: true });
  assert.equal(archListEl.querySelectorAll('.qrow').length, 1, 'tsk-001 + pending_worktree keeps thr-010');

  await doc.getElementById('btn-arch-filter-all').click();
  taskFilter.value = 'all';
  await taskFilter.dispatchEvent({ type: 'change', bubbles: true });

  await doc.getElementById('coord-tasks-arch-sec-toggle').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(apiTasksGetCalls.filter((u) => !u.includes('taskId=')).length, 1, 'Expanding #archived-tasks-section triggers on-demand GET /api/tasks?includeArchived=1');
  const archSecBody = doc.getElementById('coord-tasks-arch-sec-body');
  assert.ok(archSecBody.innerHTML.includes('Archived Release Task'));

  await archSecBody.querySelector('button[data-action="coord-task-reopen"]').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(taskActionCalls.some((b) => b.action === 'task_reopen' && b.taskId === 'tsk-arch-1'), true);
  assert.equal(doc.getElementById('archived-tasks-section').hidden, true);
});

test('Stage 3 VM 5: #f-task preservation & dispatch, #pt-modal create/edit/link/assign/archive, locale refresh, reset & scopeEpoch race', async () => {
  let tasksList = [
    {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Alpha Task',
      status: 'active',
      counts: { active: 1, archived: 0, total: 1 },
    },
    {
      taskKey: 'tsk-002',
      localId: 'tsk-002',
      title: 'Beta Task',
      status: 'blocked',
      counts: { active: 0, archived: 0, total: 0 },
    },
  ];
  let threadsList = [
    { threadId: 'th-1', localId: 'thr-001', title: 'T1', bucket: 'working', taskId: 'tsk-001', taskLocalId: 'tsk-001' },
    { threadId: 'th-2', localId: 'thr-002', title: 'T2', bucket: 'idle' },
  ];
  const postedActions = [];
  const dispatches = [];
  let holdActionResolve = null;

  const { api, doc, triggerWorkspaceChange } = bootCoordinatorTasksSandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo/app',
            projectId: 'proj-1',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: threadsList,
            tasks: tasksList,
            tasksDigest: 'dig-modal',
            archivedTasksCount: 0,
            archivedCount: 0,
            decisions: [],
            serverInfo: { apiRevision: 20, capabilities: ['compact_state', 'coordinator_tasks'] },
          },
        };
      }
      if (url === '/api/dispatch') {
        dispatches.push(body);
        return { json: { ok: true, thread: { threadId: 'th-new-9', localId: 'thr-009', title: body.title, bucket: 'working', taskId: body.taskId || '' } } };
      }
      if (url === '/api/task_action') {
        postedActions.push(body);
        if (holdActionResolve) {
          return new Promise((resolve) => {
            holdActionResolve = () => resolve({ json: { ok: true, action: body.action, task: { taskKey: body.taskId || 'tsk-003', localId: 'tsk-003' } } });
          });
        }
        return { json: { ok: true, action: body.action, task: { taskKey: body.taskId || 'tsk-003', localId: 'tsk-003', title: body.title || 'Alpha Task', counts: { active: 1, archived: 0, total: 1 } } } };
      }
      if (url.startsWith('/api/thread?')) {
        return { json: { ok: true, thread: threadsList[0], messages: [], stamp: 'st-1' } };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await new Promise((r) => setTimeout(r, 30));

  api.setDrawerOpen(true);
  const fTaskSel = doc.getElementById('f-task');
  assert.equal(doc.getElementById('f-task-field').hidden, false);
  fTaskSel.value = 'tsk-001';
  await api.refreshBoard(true);
  assert.equal(fTaskSel.value, 'tsk-001', 'refreshBoard must preserve user #f-task choice while drawer stays open');

  doc.getElementById('f-title').value = 'New Linked Worker';
  doc.getElementById('f-prompt').value = 'Do work';
  await doc.getElementById('btn-submit-dispatch').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].taskId, 'tsk-001');
  assert.equal(fTaskSel.value, '');

  api.openDispatchDrawerForTask('tsk-002');
  assert.equal(fTaskSel.value, 'tsk-002');
  api.setDrawerOpen(false);

  api.openCoordTaskCreateModal({});
  doc.getElementById('coord-tasks-modal-title-input').value = '';
  await doc.getElementById('pt-modal-confirm').click();
  assert.equal(postedActions.length, 0, 'Empty title must block submission client-side');
  assert.equal(doc.getElementById('pt-modal-err').hidden, false);

  doc.getElementById('coord-tasks-modal-title-input').value = 'Created Task';
  doc.getElementById('coord-tasks-modal-issue-input').value = 'javascript:alert(1)';
  await doc.getElementById('pt-modal-confirm').click();
  assert.equal(postedActions.length, 0, 'Invalid issueRef scheme must block submission client-side');

  api.applyLocale('zh-CN');
  assert.equal(doc.getElementById('pt-modal-title').textContent, api.I18N['zh-CN'].coordTaskModalCreateTitle);
  api.applyLocale('en');

  doc.getElementById('coord-tasks-modal-issue-input').value = '#39';
  doc.getElementById('coord-tasks-modal-summary-input').value = 'Ready';
  await doc.getElementById('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(postedActions.at(-1).action, 'task_create');
  assert.equal(postedActions.at(-1).issueRef, '#39');
  assert.equal(doc.getElementById('pt-modal-backdrop').hidden, true);
  assert.equal(doc.getElementById('coord-tasks-modal-box').hidden, true, 'resetExtraModalBoxes hides box on close');

  api.openCoordTaskLinkModal({ task: tasksList[0] });
  const chk1 = doc.getElementById('coord-tasks-modal-link-list').querySelector('input[value="th-1"]');
  const chk2 = doc.getElementById('coord-tasks-modal-link-list').querySelector('input[value="th-2"]');
  assert.equal(chk1.checked, true);
  assert.equal(chk2.checked, false);
  chk1.checked = false;
  chk2.checked = true;
  await doc.getElementById('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(
    postedActions.some(
      (b) =>
        b.action === 'task_link_thread' &&
        b.taskId === 'tsk-001' &&
        Array.isArray(b.threadIds) &&
        b.threadIds.includes('th-2'),
    ),
  );
  assert.ok(
    postedActions.some(
      (b) =>
        b.action === 'task_unlink_thread' &&
        b.taskId === 'tsk-001' &&
        Array.isArray(b.threadIds) &&
        b.threadIds.includes('th-1'),
    ),
  );

  api.openCoordThreadAssignTaskModal({ thread: threadsList[0] });
  doc.getElementById('coord-tasks-modal-assign-select').value = 'tsk-002';
  await doc.getElementById('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(postedActions.at(-1).action, 'task_link_thread');
  assert.equal(postedActions.at(-1).taskId, 'tsk-002');
  assert.equal(postedActions.at(-1).threadId, 'th-1');

  api.openCoordTaskArchiveModal({ task: tasksList[0] });
  assert.equal(doc.getElementById('coord-tasks-modal-archive-info').hidden, false);
  await doc.getElementById('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(postedActions.at(-1).action, 'task_archive');

  api.openArchiveModal({ threadId: 'th-1', title: 'T1', worktreePath: '/wt/1', git: { merged: true } });
  assert.equal(doc.getElementById('coord-tasks-modal-box').hidden, true, 'Non-task modal must keep #coord-tasks-modal-box hidden');
  api.closePtModal(true);

  const tokBefore = api.getState().taskMutationToken;
  await api.runQuickTaskAction({ action: 'task_complete', taskKey: 'tsk-001' });
  await api.runQuickTaskAction({ action: 'task_reopen', taskKey: 'tsk-002' });
  assert.equal(api.getState().taskMutationToken, tokBefore, 'Single quick actions must not increment taskMutationToken');
  assert.equal(api.getState().taskBusyKeys.length, 0, 'taskBusyKeys must drain after completion');

  holdActionResolve = true;
  const inflight = api.runQuickTaskAction({ action: 'task_complete', taskKey: 'tsk-001' });
  triggerWorkspaceChange('/repo/other');
  assert.ok(api.getState().taskMutationToken > tokBefore, 'Workspace reset must increment taskMutationToken');
  assert.equal(api.getState().taskBusyKeys.length, 0);
  if (typeof holdActionResolve === 'function') holdActionResolve();
  await inflight;
  assert.equal(api.getState().taskBusyKeys.length, 0, 'Stale in-flight action must cleanly remain drained');
});

test('Stage 3 VM 6: P1-3 heterogeneous tasksDigest & error backoff + P2-1 popout/detail auto-reload + P2-3 archived task threads retry/count consistency', async () => {
  let stateSnap = {
    ok: true,
    locale: 'en',
    scopeKey: 'ws:/repo/app',
    projectId: 'proj-1',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-1' },
    threads: [
      { threadId: 'th-act', localId: 'thr-001', title: 'Active thread', bucket: 'working', taskId: 'tsk-001', taskLocalId: 'tsk-001' },
    ],
    tasks: [
      {
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: 'Task With Archived',
        status: 'active',
        updatedAt: '2026-12-01T00:00:00Z',
        counts: { active: 1, archived: 1, total: 2 },
      },
    ],
    tasksDigest: 'state-dig-A',
    archivedTasksCount: 1,
    archivedCount: 1,
    archivedDigest: 'arch-dig-1',
    decisions: [],
    serverInfo: {
      apiRevision: 20,
      capabilities: ['compact_state_payload', 'coordinator_tasks'],
    },
  };

  const allTasksList = [
    ...stateSnap.tasks,
    {
      taskKey: 'tsk-arch-1',
      localId: 'tsk-002',
      title: 'Archived Task Two Threads',
      status: 'archived',
      archivedAt: '2026-11-30T10:00:00Z',
      counts: { active: 1, archived: 1, total: 2 },
    },
  ];
  const detailOnlyArchivedThread = {
    threadId: 'th-detail-only',
    localId: 'thr-099',
    title: 'Detail-only Popout Arch Thread',
    archived: true,
    taskId: 'tsk-001',
    conversationId: 'conv-detail-arch-99',
    engine: 'antigravity',
  };
  const archTaskThreads = [
    { threadId: 'th-arch-only', localId: 'thr-012', title: 'Archived Row', archived: true, taskId: 'tsk-arch-1', conversationId: 'conv-arch-12' },
    { threadId: 'th-nonarch', localId: 'thr-013', title: 'Non-archived Row', archived: false, taskId: 'tsk-arch-1' },
  ];

  let allTasksFetchCount = 0;
  let tsk1DetailFetchCount = 0;
  let failAllTasks = false;
  let failArchDetail = true;

  const { api, doc, toggledConversations } = bootCoordinatorTasksSandbox({
    initialCapabilities: ['coordinator_tasks', 'batch_archive_worktrees', 'compact_state_payload'],
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo/app',
            archivedThreads: [],
            archivedCount: 0,
            archivedDigest: stateSnap.archivedDigest,
          },
        };
      }
      if (url.startsWith('/api/state')) {
        return { json: stateSnap };
      }
      if (url.startsWith('/api/tasks')) {
        if (url.includes('taskId=tsk-arch-1')) {
          if (failArchDetail) {
            return { json: { ok: false, error: 'detail temp fail' } };
          }
          return {
            json: {
              ok: true,
              scopeKey: 'ws:/repo/app',
              tasksDigest: 'heterogeneous-detail-dig',
              task: { ...allTasksList[1], threads: archTaskThreads },
            },
          };
        }
        if (url.includes('taskId=tsk-001')) {
          tsk1DetailFetchCount += 1;
          return {
            json: {
              ok: true,
              scopeKey: 'ws:/repo/app',
              tasksDigest: 'heterogeneous-tsk1-dig',
              task: { ...stateSnap.tasks[0], threads: [detailOnlyArchivedThread] },
            },
          };
        }
        allTasksFetchCount += 1;
        if (failAllTasks) {
          return { json: { ok: false, error: 'all tasks failed' } };
        }
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo/app',
            tasksDigest: 'heterogeneous-tasks-endpoint-dig-999',
            tasks: allTasksList,
          },
        };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await new Promise((r) => setTimeout(r, 30));

  // P1-3: Expand archived tasks section and verify heterogeneous data.tasksDigest does NOT loop
  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 20));
  await doc.getElementById('coord-tasks-arch-sec-toggle').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(allTasksFetchCount, 1);

  await api.refreshBoard(true);
  await api.refreshBoard(true);
  assert.equal(allTasksFetchCount, 1, 'Heterogeneous data.tasksDigest must not trigger repeated /api/tasks polls');

  // P2-3: Button count matches archived count (1), error Retry button renders & recovers, and non-archived threads are filtered out
  const archSecBody = doc.getElementById('coord-tasks-arch-sec-body');
  const threadsBtn = archSecBody.querySelector('button[data-action="coord-arch-task-threads"]');
  assert.ok(threadsBtn);
  assert.equal(threadsBtn.textContent, api.I18N.en.coordTaskArchToggleLabel(1));

  await threadsBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  const detailRetryBtn = archSecBody.querySelector('button[data-action="coord-task-arch-retry"]');
  assert.ok(detailRetryBtn, 'Archived task detail failure must show Retry button');

  failArchDetail = false;
  await detailRetryBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(archSecBody.querySelectorAll('.pt-ctask-arch-list .qrow').length, 1);
  assert.ok(archSecBody.querySelector('.pt-ctask-arch-list').innerHTML.includes('Archived Row'));
  assert.ok(!archSecBody.querySelector('.pt-ctask-arch-list').innerHTML.includes('Non-archived Row'));

  // P1-3 Error backoff on changed state digest, then manual Retry
  failAllTasks = true;
  stateSnap = { ...stateSnap, tasksDigest: 'state-dig-B' };
  await api.refreshBoard(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(allTasksFetchCount, 2);
  assert.ok(api.getState().archivedTasksListError);

  await api.refreshBoard(true);
  await api.refreshBoard(true);
  assert.equal(allTasksFetchCount, 2, 'Error state on unchanged source stamp must back off polling');

  failAllTasks = false;
  const listRetryBtn = archSecBody.querySelector('button[data-action="coord-arch-tasks-retry"]');
  assert.ok(listRetryBtn);
  await listRetryBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(allTasksFetchCount, 3);
  assert.equal(api.getState().archivedTasksListError, '');

  // P2-1: Switch back to threads, load task detail, verify popoutThreadToMain & auto-reload on cache clear
  api.switchBoardTab('threads');
  await new Promise((r) => setTimeout(r, 20));
  await doc.getElementById('threads-cards').querySelector('button[data-action="coord-task-arch-toggle"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tsk1DetailFetchCount, 1);

  api.popoutThreadToMain('th-detail-only');
  assert.deepEqual(toggledConversations, ['conv-detail-arch-99'], 'popoutThreadToMain must find threads in task detail caches');

  api.clearTaskDetailCacheKey('tsk-001');
  await api.refreshBoard(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tsk1DetailFetchCount, 2, 'Expanded task archived list must auto-reload when detail cache is invalidated');
  assert.ok(doc.getElementById('threads-cards').querySelector('.pt-ctask-arch-list .qrow'));
});

test('Stage 3 VM 7: P1-1 dispatch write security/epoch + P1-2 completed edit + P1-4 partial link retry & lock + P2-2 modal locale sync', async () => {
  const tasksList = [
    {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Alpha Task',
      status: 'active',
      counts: { active: 1, archived: 1, total: 2 },
    },
    {
      taskKey: 'tsk-done',
      localId: 'tsk-002',
      title: 'Completed Task',
      status: 'completed',
      counts: { active: 0, archived: 0, total: 0 },
    },
  ];
  const threadsList = [
    { threadId: 'th-1', localId: 'thr-001', title: 'Linked One', bucket: 'working', taskId: 'tsk-001', taskLocalId: 'tsk-001' },
    { threadId: 'th-2', localId: 'thr-002', title: 'Free Two', bucket: 'idle' },
  ];
  const archivedList = [
    { threadId: 'th-arch-9', localId: 'thr-009', title: 'Archived Candidate', archived: true },
  ];

  const postedActions = [];
  let dispatchBehavior = 'ok';
  let dispatchHoldResolve = null;
  let linkHoldResolve = null;
  let failUnlinkOnce = false;

  const { api, doc, fetchCalls, triggerWorkspaceChange } = bootCoordinatorTasksSandbox({
    initialCapabilities: ['coordinator_tasks', 'compact_state_payload'],
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return { json: { ok: true, scopeKey: 'ws:/repo/app', archivedThreads: archivedList, archivedCount: 1, archivedDigest: 'ad-1' } };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo/app',
            projectId: 'proj-1',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [...threadsList, ...archivedList],
            tasks: tasksList,
            tasksDigest: 'dig-vm7',
            archivedTasksCount: 0,
            archivedCount: 1,
            decisions: [],
            serverInfo: { apiRevision: 20, capabilities: ['compact_state_payload', 'coordinator_tasks'] },
          },
        };
      }
      if (url === '/api/dispatch') {
        if (dispatchBehavior === 'throw') {
          throw new Error('network error');
        }
        if (dispatchBehavior === 'hold') {
          return new Promise((resolve) => {
            dispatchHoldResolve = () => resolve({ json: { ok: true, thread: { threadId: 'th-stale-99', localId: 'thr-099', title: 'Stale', bucket: 'working' } } });
          });
        }
        return { json: { ok: true, thread: { threadId: 'th-9', title: body.title, bucket: 'working' } } };
      }
      if (url === '/api/task_action') {
        postedActions.push(body);
        if (body.action === 'task_link_thread' && linkHoldResolve === true) {
          return new Promise((resolve) => {
            linkHoldResolve = () => resolve({ json: { ok: true, action: 'task_link_thread', task: tasksList[0] } });
          });
        }
        if (body.action === 'task_unlink_thread' && failUnlinkOnce) {
          failUnlinkOnce = false;
          return { json: { ok: false, action: 'task_unlink_thread', error: 'unlink failed' } };
        }
        return { json: { ok: true, action: body.action, task: { taskKey: body.taskId || 'tsk-001', localId: 'tsk-001', status: body.status || 'active', counts: { active: 1, archived: 0, total: 1 } } } };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await new Promise((r) => setTimeout(r, 30));

  // P1-1: POST /api/dispatch must NOT fall back to /api/dispatch_get on failure, and must drop stale scopeEpoch responses
  api.setDrawerOpen(true);
  doc.getElementById('f-title').value = 'Fail Dispatch';
  doc.getElementById('f-prompt').value = 'Should not GET fallback';
  dispatchBehavior = 'throw';
  await doc.getElementById('btn-submit-dispatch').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCalls.some((c) => c.url.includes('/api/dispatch_get')), false);
  assert.ok(doc.getElementById('dispatch-msg').textContent.includes('network error'));

  dispatchBehavior = 'hold';
  doc.getElementById('f-title').value = 'Old Epoch Draft';
  doc.getElementById('f-prompt').value = 'Old prompt';
  doc.getElementById('dispatch-msg').textContent = '';
  const pendingDispatch = doc.getElementById('btn-submit-dispatch').click();
  await new Promise((r) => setTimeout(r, 15));
  triggerWorkspaceChange('/repo/other');
  doc.getElementById('f-title').value = 'New Workspace Draft';
  doc.getElementById('dispatch-msg').textContent = '';
  if (typeof dispatchHoldResolve === 'function') dispatchHoldResolve();
  await pendingDispatch;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(doc.getElementById('f-title').value, 'New Workspace Draft');
  assert.equal(doc.getElementById('dispatch-msg').textContent, '');
  assert.equal(api.getState().openThreadId, '');
  api.setDrawerOpen(false);
  dispatchBehavior = 'ok';

  // P1-2: create -> edit(completed) must keep status === 'completed' and submit 'completed'
  api.openCoordTaskCreateModal({});
  api.closePtModal(true);
  api.openCoordTaskEditModal({ task: tasksList[1] });
  assert.equal(doc.getElementById('coord-tasks-modal-status').value, 'completed');
  await doc.getElementById('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 20));
  const editPost = postedActions.find((b) => b.action === 'task_update');
  assert.ok(editPost);
  assert.equal(editPost.status, 'completed');

  // P1-4: Partial failure baseline sync in coord_task_link
  postedActions.length = 0;
  failUnlinkOnce = true;
  api.openCoordTaskLinkModal({ task: tasksList[0] });
  const linkListEl = doc.getElementById('coord-tasks-modal-link-list');
  linkListEl.querySelector('input[value="th-1"]').checked = false;
  linkListEl.querySelector('input[value="th-2"]').checked = true;
  await doc.getElementById('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(doc.getElementById('pt-modal-backdrop').hidden, false, 'Modal remains open when step 2 unlink fails');
  assert.equal(doc.getElementById('pt-modal-err').hidden, false);
  assert.ok(api.getState().activeModalCtx.initialLinkedIds.includes('th-2'), 'Step 1 link baseline synced on partial failure');

  // User unchecks th-2 on retry -> unlink must now remove both th-1 and th-2 without re-linking th-2
  linkListEl.querySelector('input[value="th-2"]').checked = false;
  postedActions.length = 0;
  await doc.getElementById('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(postedActions.some((b) => b.action === 'task_link_thread'), false);
  const retryUnlink = postedActions.find((b) => b.action === 'task_unlink_thread');
  assert.ok(retryUnlink);
  assert.equal(retryUnlink.threadIds.includes('th-1'), true);
  assert.equal(retryUnlink.threadIds.includes('th-2'), true);

  // P1-4: Modal closed mid-flight aborts step 2
  postedActions.length = 0;
  linkHoldResolve = true;
  api.openCoordTaskLinkModal({ task: tasksList[0] });
  linkListEl.querySelector('input[value="th-1"]').checked = false;
  linkListEl.querySelector('input[value="th-2"]').checked = true;
  const inflightLinkClick = doc.getElementById('pt-modal-confirm').click();
  await new Promise((r) => setTimeout(r, 15));
  api.closePtModal(true);
  if (typeof linkHoldResolve === 'function') linkHoldResolve();
  await inflightLinkClick;
  assert.equal(postedActions.some((b) => b.action === 'task_unlink_thread'), false, 'Closed modal must abort step 2 unlink');

  // P1-4: Re-entrant taskBusyKeys lock must reject without clearing owner busy key
  postedActions.length = 0;
  api.addTaskBusyKey('tsk-001');
  api.openCoordTaskEditModal({ task: tasksList[0] });
  await api.submitCoordTaskModal(api.getState().activeModalCtx);
  assert.equal(postedActions.length, 0);
  assert.equal(api.getState().taskBusyKeys.includes('tsk-001'), true);
  api.deleteTaskBusyKey('tsk-001');
  api.closePtModal(true);

  // P2-2: Live applyLocale() refreshes link / assign / archive open modal internals while preserving selections
  api.openCoordTaskLinkModal({ task: tasksList[0] });
  linkListEl.querySelector('input[value="th-2"]').checked = true;
  api.applyLocale('zh-CN');
  assert.ok(linkListEl.innerHTML.includes(api.I18N['zh-CN'].coordTaskLinkArchivedTag));
  assert.equal(linkListEl.querySelector('input[value="th-2"]').checked, true);
  api.closePtModal(true);

  api.openCoordThreadAssignTaskModal({ thread: threadsList[1] });
  api.applyLocale('zh-TW');
  assert.equal(
    doc.getElementById('coord-tasks-modal-assign-select').options[0].textContent,
    api.I18N['zh-TW'].coordThreadTaskUnlinkOpt,
  );
  api.closePtModal(true);

  api.openCoordTaskArchiveModal({ task: tasksList[0] });
  api.applyLocale('zh-CN');
  assert.ok(doc.getElementById('pt-modal-wt-info').innerHTML.includes(api.I18N['zh-CN'].coordTaskCountArchived(1)));
  assert.equal(
    doc.getElementById('coord-tasks-modal-archive-info').textContent,
    api.I18N['zh-CN'].coordTaskArchiveActiveWarn(1),
  );
  api.applyLocale('en');
  api.closePtModal(true);
});

test('Stage 3 VM 8: archive task modal dual buttons, running skip, capability gating, busy lock, error restore & scopeEpoch race', async () => {
  const flushAsync = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  const readToastText = (doc) => {
    const btn = doc.querySelector('.toast-msg-btn');
    const toast = doc.getElementById('toast');
    const detail = doc.getElementById('toast-detail-msg');
    return (btn && btn.textContent) || (detail && detail.textContent) || (toast && toast.textContent) || '';
  };

  function setupVm8({ capabilities, apiRevision, threads, tasks }) {
    const postedActions = [];
    let taskActionResponder = null;
    const serverInfo = { apiRevision, capabilities };
    const sb = bootCoordinatorTasksSandbox({
      initialCapabilities: capabilities,
      initialApiRevision: apiRevision,
      onFetch: ({ url, body }) => {
        if (url.startsWith('/api/state')) {
          return {
            json: {
              ok: true,
              workspacePath: '/repo',
              activeWorkspacePath: '/repo',
              coordinatorId: 'coord-1',
              coordinators: [
                { coordinatorId: 'coord-1', title: '[Coordinator] Repo', workspacePath: '/repo', active: true },
              ],
              threads,
              tasks,
              tasksSummary: {
                totalCount: tasks.length,
                activeCount: tasks.filter((t) => t.status !== 'archived').length,
                archivedCount: tasks.filter((t) => t.status === 'archived').length,
                tasksDigest: `vm8-${tasks.map((t) => `${t.taskKey}:${t.status}`).join(',')}`,
              },
              serverInfo,
            },
          };
        }
        if (url.startsWith('/api/tasks')) {
          return {
            json: {
              ok: true,
              tasks,
              summary: {
                totalCount: tasks.length,
                activeCount: tasks.filter((t) => t.status !== 'archived').length,
                archivedCount: tasks.filter((t) => t.status === 'archived').length,
              },
              serverInfo,
            },
          };
        }
        if (url.startsWith('/api/task_action')) {
          postedActions.push(body);
          if (typeof taskActionResponder === 'function') {
            return taskActionResponder(body);
          }
          return {
            json: {
              ok: true,
              action: body.action,
              task: { ...tasks[0], status: 'archived' },
              serverInfo,
            },
          };
        }
        return {
          json: {
            ok: true,
            settings: { coordinator: {}, workers: {} },
            models: [],
            memory: { indexContent: '', topics: [] },
            serverInfo,
          },
        };
      },
    });
    return {
      ...sb,
      postedActions,
      setTaskActionResponder: (fn) => {
        taskActionResponder = fn;
      },
    };
  }

  // 1) Missing capability: #pt-modal-alt stays hidden and archive posts without archiveThreads
  {
    const task = {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Missing Cap Task',
      status: 'active',
      workspacePath: '/repo',
      threadIds: ['th-1'],
      counts: { total: 1, active: 1, archived: 0, running: 0 },
    };
    const sb = setupVm8({
      capabilities: ['coordinator_tasks', 'batch_archive_worktrees', 'compact_state'],
      apiRevision: 20,
      tasks: [task],
      threads: [
        {
          conversationId: 'th-1',
          threadId: 'th-1',
          localId: 'thr-001',
          projectThreadId: 'thr-001',
          title: 'Idle thread',
          workspacePath: '/repo',
          taskId: 'tsk-001',
          archived: false,
          runState: 'RUN_STATE_IDLE',
          bucket: 'idle',
        },
      ],
    });
    await sb.api.refreshBoard(true);
    assert.equal(sb.api.supportsCoordinatorTaskArchiveThreads(), false);
    sb.api.openCoordTaskArchiveModal({ task });
    const altBtn = sb.doc.getElementById('pt-modal-alt');
    const confirmBtn = sb.doc.getElementById('pt-modal-confirm');
    assert.equal(altBtn.hidden, true);
    assert.equal(confirmBtn.textContent, sb.api.I18N.en.coordTaskModalArchiveConfirm);
    confirmBtn.click();
    await flushAsync();
    assert.equal(sb.postedActions.at(-1).action, 'task_archive');
    assert.notEqual(sb.postedActions.at(-1).archiveThreads, true);
  }

  // 2) Capability enabled, 0 idle active threads (running + hasPendingBgTask): #pt-modal-alt hidden + running-only warning
  {
    const task = {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Running Only Task',
      status: 'active',
      workspacePath: '/repo',
      threadIds: ['th-run-1', 'th-bg-2'],
      counts: { total: 2, active: 2, archived: 0, running: 2 },
    };
    const sb = setupVm8({
      capabilities: [
        'coordinator_tasks',
        'batch_archive_worktrees',
        'compact_state',
        'coordinator_task_archive_threads',
      ],
      apiRevision: 24,
      tasks: [task],
      threads: [
        {
          conversationId: 'th-run-1',
          threadId: 'th-run-1',
          localId: 'thr-001',
          projectThreadId: 'thr-001',
          title: 'Running thread',
          workspacePath: '/repo',
          taskId: 'tsk-001',
          archived: false,
          runState: 'RUN_STATE_RUNNING',
          bucket: 'working',
        },
        {
          conversationId: 'th-bg-2',
          threadId: 'th-bg-2',
          localId: 'thr-002',
          projectThreadId: 'thr-002',
          title: 'Pending BG thread',
          workspacePath: '/repo',
          taskId: 'tsk-001',
          archived: false,
          runState: 'RUN_STATE_IDLE',
          bucket: 'idle',
          hasPendingBgTask: true,
        },
      ],
    });
    await sb.api.refreshBoard(true);
    assert.equal(sb.api.supportsCoordinatorTaskArchiveThreads(), true);
    sb.api.openCoordTaskArchiveModal({ task });
    const altBtn = sb.doc.getElementById('pt-modal-alt');
    const confirmBtn = sb.doc.getElementById('pt-modal-confirm');
    assert.equal(altBtn.hidden, true);
    assert.equal(confirmBtn.textContent, sb.api.I18N.en.coordTaskModalArchiveConfirm);
    assert.equal(
      sb.doc.getElementById('coord-tasks-modal-archive-info').textContent,
      sb.api.I18N.en.coordTaskArchiveRunningOnlyWarn(2),
    );
    sb.api.closePtModal(true);
  }

  // 3) Dual buttons, running skip count, 3-locale refresh, resetExtraModalBoxes, #pt-modal-alt vs #pt-modal-confirm submit, busy lock, error recovery & scopeEpoch race
  {
    const task = {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Dual Archive Task',
      status: 'active',
      workspacePath: '/repo',
      threadIds: ['th-1', 'th-2', 'th-3', 'th-4'],
      counts: { total: 4, active: 3, archived: 1, running: 1 },
    };
    const threads = [
      {
        conversationId: 'th-1',
        threadId: 'th-1',
        localId: 'thr-001',
        projectThreadId: 'thr-001',
        title: 'First idle thread',
        workspacePath: '/repo',
        taskId: 'tsk-001',
        archived: false,
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
      },
      {
        conversationId: 'th-2',
        threadId: 'th-2',
        localId: 'thr-002',
        projectThreadId: 'thr-002',
        title: 'Second idle thread',
        workspacePath: '/repo',
        taskId: 'tsk-001',
        archived: false,
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
      },
      {
        conversationId: 'th-3',
        threadId: 'th-3',
        localId: 'thr-003',
        projectThreadId: 'thr-003',
        title: 'Active running thread',
        workspacePath: '/repo',
        taskId: 'tsk-001',
        archived: false,
        runState: 'RUN_STATE_RUNNING',
        bucket: 'working',
      },
      {
        conversationId: 'th-4',
        threadId: 'th-4',
        localId: 'thr-004',
        projectThreadId: 'thr-004',
        title: 'Already archived thread',
        workspacePath: '/repo',
        taskId: 'tsk-001',
        archived: true,
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
      },
    ];
    const sb = setupVm8({
      capabilities: [
        'coordinator_tasks',
        'batch_archive_worktrees',
        'compact_state',
        'coordinator_task_archive_threads',
      ],
      apiRevision: 24,
      tasks: [task],
      threads,
    });
    await sb.api.refreshBoard(true);

    sb.api.openCoordTaskArchiveModal({ task });
    const altBtn = sb.doc.getElementById('pt-modal-alt');
    const confirmBtn = sb.doc.getElementById('pt-modal-confirm');
    const cancelBtn = sb.doc.getElementById('pt-modal-cancel');
    const closeBtn = sb.doc.getElementById('pt-modal-close');
    const modalWarn = sb.doc.getElementById('pt-modal-warn');
    const archiveInfo = sb.doc.getElementById('coord-tasks-modal-archive-info');

    assert.equal(altBtn.hidden, false);
    assert.equal(altBtn.textContent, sb.api.I18N.en.coordTaskModalArchiveOnlyBtn);
    assert.equal(confirmBtn.textContent, sb.api.I18N.en.coordTaskModalArchiveAndThreadsBtn(2));
    assert.equal(modalWarn.textContent, sb.api.I18N.en.coordTaskArchiveWithThreadsNotice);
    assert.equal(archiveInfo.textContent, sb.api.I18N.en.coordTaskArchiveIdleSkipRunningInfo(2, 1));

    // Live 3-locale refresh while open
    for (const locale of ['zh-CN', 'zh-TW', 'en']) {
      sb.api.applyLocale(locale);
      assert.equal(altBtn.textContent, sb.api.I18N[locale].coordTaskModalArchiveOnlyBtn);
      assert.equal(confirmBtn.textContent, sb.api.I18N[locale].coordTaskModalArchiveAndThreadsBtn(2));
      assert.equal(archiveInfo.textContent, sb.api.I18N[locale].coordTaskArchiveIdleSkipRunningInfo(2, 1));
    }

    // Closing resets #pt-modal-alt cleanly
    sb.api.closePtModal(true);
    assert.equal(altBtn.hidden, true);
    assert.equal(altBtn.disabled, false);
    assert.equal(altBtn.textContent, '');

    // Clicking #pt-modal-alt sends Archive Task Only (without archiveThreads: true)
    sb.api.openCoordTaskArchiveModal({ task });
    altBtn.click();
    await flushAsync();
    assert.equal(sb.postedActions.at(-1).action, 'task_archive');
    assert.notEqual(sb.postedActions.at(-1).archiveThreads, true);
    assert.equal(sb.api.getTaskBusyKeysSize(), 0);

    // Clicking #pt-modal-confirm locks all buttons while in-flight, deduplicates clicks, and warns on skipped/failed
    task.status = 'active';
    let resolveDeferred = null;
    let callsDuringInFlight = 0;
    sb.setTaskActionResponder(() => {
      callsDuringInFlight += 1;
      return new Promise((resolve) => {
        resolveDeferred = resolve;
      });
    });
    sb.api.openCoordTaskArchiveModal({ task });
    confirmBtn.click();
    await Promise.resolve();
    assert.equal(cancelBtn.disabled, true);
    assert.equal(altBtn.disabled, true);
    assert.equal(confirmBtn.disabled, true);
    assert.equal(closeBtn.disabled, true);
    confirmBtn.click();
    altBtn.click();
    await Promise.resolve();
    assert.equal(callsDuringInFlight, 1);

    resolveDeferred({
      json: {
        ok: true,
        action: 'task_archive',
        task: { ...task, status: 'archived' },
        archiveThreads: true,
        threadArchiveSummary: {
          archivedThreadIds: ['thr-001', 'thr-002'],
          skippedRunningThreadIds: ['thr-003'],
          failedThreads: [],
          worktreeRemovedCount: 1,
          worktreePreservedCount: 1,
        },
      },
    });
    await flushAsync();
    assert.equal(sb.postedActions.at(-1).action, 'task_archive');
    assert.equal(sb.postedActions.at(-1).archiveThreads, true);
    const toastEl = sb.doc.getElementById('toast');
    assert.equal(toastEl.dataset.tone, 'warn');
    assert.ok(readToastText(sb.doc).length > 0);
    assert.equal(altBtn.hidden, true);
    assert.equal(sb.api.getTaskBusyKeysSize(), 0);

    // Clean summary without skipped/failed uses non-warn tone
    task.status = 'active';
    sb.setTaskActionResponder(async () => ({
      json: {
        ok: true,
        action: 'task_archive',
        task: { ...task, status: 'archived' },
        archiveThreads: true,
        threadArchiveSummary: {
          archivedThreadIds: ['thr-001', 'thr-002'],
          skippedRunningThreadIds: [],
          failedThreads: [],
          worktreeRemovedCount: 1,
          worktreePreservedCount: 0,
        },
      },
    }));
    sb.api.openCoordTaskArchiveModal({ task });
    confirmBtn.click();
    await flushAsync();
    assert.notEqual(toastEl.dataset.tone, 'warn');

    // Failure keeps modal open and restores #pt-modal-alt + confirm + cancel + close
    task.status = 'active';
    sb.setTaskActionResponder(async () => ({
      status: 500,
      json: { ok: false, error: 'Archive boom' },
    }));
    sb.api.openCoordTaskArchiveModal({ task });
    confirmBtn.click();
    await flushAsync();
    assert.equal(sb.doc.getElementById('pt-modal-backdrop').hidden, false);
    assert.equal(altBtn.hidden, false);
    assert.equal(altBtn.disabled, false);
    assert.equal(confirmBtn.disabled, false);
    assert.equal(cancelBtn.disabled, false);
    assert.equal(closeBtn.disabled, false);
    assert.ok(sb.doc.getElementById('pt-modal-err').textContent.includes('Archive boom'));
    assert.equal(sb.doc.getElementById('pt-modal-err').hidden, false);
    assert.equal(sb.api.getTaskBusyKeysSize(), 0);
    sb.api.closePtModal(true);

    // failedThreads-only summary also uses warn tone; resetExtraModalBoxes clears #pt-modal-alt
    task.status = 'active';
    sb.setTaskActionResponder(async () => ({
      json: {
        ok: true,
        action: 'task_archive',
        task: { ...task, status: 'archived' },
        archiveThreads: true,
        threadArchiveSummary: {
          archivedThreadIds: ['thr-001'],
          skippedRunningThreadIds: [],
          failedThreads: [{ threadId: 'thr-002', error: 'disk busy' }],
          worktreeRemovedCount: 0,
          worktreePreservedCount: 1,
        },
      },
    }));
    sb.api.openCoordTaskArchiveModal({ task });
    confirmBtn.click();
    await flushAsync();
    assert.equal(toastEl.dataset.tone, 'warn');
    altBtn.hidden = false;
    altBtn.disabled = true;
    altBtn.textContent = 'stale';
    sb.api.resetExtraModalBoxes();
    assert.equal(altBtn.hidden, true);
    assert.equal(altBtn.disabled, false);
    assert.equal(altBtn.textContent, '');

    // scopeEpoch workspace change while in-flight discards stale completion and drains busy keys
    let resolveRace = null;
    sb.setTaskActionResponder(
      () =>
        new Promise((resolve) => {
          resolveRace = resolve;
        }),
    );
    sb.api.openCoordTaskArchiveModal({ task });
    confirmBtn.click();
    await Promise.resolve();
    sb.triggerWorkspaceChange('/repo/other');
    const toastAfterSwitch = readToastText(sb.doc);
    resolveRace({
      json: {
        ok: true,
        action: 'task_archive',
        task: { ...task, status: 'archived' },
        archiveThreads: true,
        threadArchiveSummary: {
          archivedThreadIds: ['thr-001'],
          skippedRunningThreadIds: [],
          failedThreads: [],
          worktreeRemovedCount: 1,
          worktreePreservedCount: 0,
        },
      },
    });
    await flushAsync();
    assert.equal(sb.api.getTaskBusyKeysSize(), 0);
    assert.equal(altBtn.hidden, true);
    assert.equal(readToastText(sb.doc), toastAfterSwitch);
    assert.equal(sb.doc.getElementById('pt-modal-backdrop').hidden, true);
  }

  // 4) [P2-2] HTTP 404 route mismatch triggers markStaleBackendMismatch on BOTH #pt-modal-confirm and #pt-modal-alt
  for (const buttonId of ['pt-modal-confirm', 'pt-modal-alt']) {
    const task = {
      taskKey: 'tsk-001',
      localId: 'tsk-001',
      title: 'Mismatch Task',
      status: 'active',
      workspacePath: '/repo',
      threadIds: ['th-1'],
      counts: { total: 1, active: 1, archived: 0, running: 0 },
    };
    const sb = setupVm8({
      capabilities: [
        'coordinator_tasks',
        'batch_archive_worktrees',
        'compact_state',
        'coordinator_task_archive_threads',
      ],
      apiRevision: 24,
      tasks: [task],
      threads: [
        {
          conversationId: 'th-1',
          threadId: 'th-1',
          localId: 'thr-001',
          projectThreadId: 'thr-001',
          title: 'Idle thread',
          workspacePath: '/repo',
          taskId: 'tsk-001',
          archived: false,
          runState: 'RUN_STATE_IDLE',
          bucket: 'idle',
        },
      ],
    });
    await sb.api.refreshBoard(true);
    sb.setTaskActionResponder(async () => ({
      status: 404,
      json: { ok: false, error: 'Not Found' },
    }));
    sb.api.openCoordTaskArchiveModal({ task });
    assert.notEqual(sb.api.getState().backendVersionMismatch?.reason, 'sidecar_route_not_found');
    sb.doc.getElementById(buttonId).click();
    await flushAsync();
    const mismatch = sb.api.getState().backendVersionMismatch;
    assert.equal(mismatch && mismatch.kind, 'stale_backend', `${buttonId} must mark stale_backend mismatch`);
    assert.equal(mismatch.reason, 'sidecar_route_not_found');
    assert.equal(sb.doc.getElementById(buttonId).disabled, false);
    assert.equal(sb.api.getTaskBusyKeysSize(), 0);
  }
});
