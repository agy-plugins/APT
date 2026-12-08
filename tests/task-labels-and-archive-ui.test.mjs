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
const MAIN_MJS_PATH = path.join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');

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
      this.tagName = String(tagName || 'div').toUpperCase();
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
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
      this.dataset = new Proxy(
        {},
        {
          get: (_, prop) => {
            const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            return this.attributes.has(attr) ? this.attributes.get(attr) : undefined;
          },
          set: (_, prop, value) => {
            const attr = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this.setAttribute(attr, String(value ?? ''));
            return true;
          },
        },
      );
      this.classList = {
        add: (...names) => {
          const cur = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          for (const n of names) if (n) cur.add(String(n));
          this.className = [...cur].join(' ');
        },
        remove: (...names) => {
          const drop = new Set(names.map(String));
          const cur = String(this.className || '')
            .split(/\s+/)
            .filter((x) => x && !drop.has(x));
          this.className = cur.join(' ');
        },
        toggle: (name, force) => {
          const cur = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          const has = cur.has(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) cur.add(name);
          else cur.delete(name);
          this.className = [...cur].join(' ');
          return next;
        },
        contains: (name) =>
          String(this.className || '')
            .split(/\s+/)
            .filter(Boolean)
            .includes(name),
      };
    }

    get parentElement() {
      return this.parentNode;
    }

    get options() {
      return this.querySelectorAll('option');
    }

    get id() {
      return this.attributes.get('id') || '';
    }
    set id(v) {
      this.setAttribute('id', v);
    }

    get className() {
      return this.attributes.get('class') || '';
    }
    set className(v) {
      const s = String(v ?? '');
      if (s) this.attributes.set('class', s);
      else this.attributes.delete('class');
    }

    get hidden() {
      return this.attributes.has('hidden');
    }
    set hidden(v) {
      if (v) this.attributes.set('hidden', '');
      else this.attributes.delete('hidden');
    }

    get disabled() {
      return this.attributes.has('disabled');
    }
    set disabled(v) {
      if (v) this.attributes.set('disabled', '');
      else this.attributes.delete('disabled');
    }

    get value() {
      if (this._value !== undefined) return this._value;
      if (this.tagName === 'SELECT') {
        const opts = this.querySelectorAll('option');
        const sel = opts.find((o) => o.hasAttribute('selected')) || opts[0];
        return sel ? sel.value : '';
      }
      return this.attributes.get('value') || '';
    }
    set value(v) {
      this._value = String(v ?? '');
      if (this.tagName === 'SELECT') {
        for (const o of this.querySelectorAll('option')) {
          if (o.value === this._value) o.setAttribute('selected', '');
          else o.removeAttribute('selected');
        }
      } else {
        this.attributes.set('value', this._value);
      }
    }

    get title() {
      return this.attributes.get('title') || '';
    }
    set title(v) {
      this.setAttribute('title', String(v ?? ''));
    }

    get placeholder() {
      return this.attributes.get('placeholder') || '';
    }
    set placeholder(v) {
      this.setAttribute('placeholder', String(v ?? ''));
    }

    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v ?? '');
    }

    get innerHTML() {
      if (this.children.length === 0) return escapeText(this._text);
      return this.children.map((c) => c.outerHTML).join('');
    }
    set innerHTML(html) {
      this._innerHTMLWrites += 1;
      this.children = [];
      this._text = '';
      parseFragmentInto(String(html ?? ''), this);
      indexSubtree(this);
    }

    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrs = [];
      for (const [k, v] of this.attributes.entries()) {
        if (v === '') attrs.push(k);
        else attrs.push(`${k}="${escapeAttr(v)}"`);
      }
      const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';
      if (VOID_TAGS.has(tag)) return `<${tag}${attrStr}>`;
      return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
    }

    insertAdjacentHTML(position, html) {
      if (String(position || '').toLowerCase() !== 'beforeend') {
        throw new Error(`Unsupported insertAdjacentHTML position: ${position}`);
      }
      const tmp = new MiniElement('div');
      parseFragmentInto(String(html ?? ''), tmp);
      for (const ch of tmp.children) {
        this.appendChild(ch);
      }
      indexSubtree(this);
    }

    setAttribute(name, value) {
      const k = String(name).toLowerCase();
      const prevId = this.attributes.get('id');
      this.attributes.set(k, String(value ?? ''));
      if (k === 'id') {
        if (prevId && elementsById.get(prevId) === this) elementsById.delete(prevId);
        if (value) elementsById.set(String(value), this);
      }
      if (k === 'value') this._value = String(value ?? '');
    }

    getAttribute(name) {
      const k = String(name).toLowerCase();
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }

    hasAttribute(name) {
      return this.attributes.has(String(name).toLowerCase());
    }

    removeAttribute(name) {
      const k = String(name).toLowerCase();
      if (k === 'id') {
        const prevId = this.attributes.get('id');
        if (prevId && elementsById.get(prevId) === this) elementsById.delete(prevId);
      }
      this.attributes.delete(k);
    }

    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      indexSubtree(child);
      return child;
    }

    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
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
      this.listeners.set(
        k,
        this.listeners.get(k).filter((f) => f !== fn),
      );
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

function bootPhase2Sandbox({
  initialLocale = 'en',
  initialApiRevision = 32,
  initialCapabilities = [
    'compact_state_payload',
    'coordinator_tasks',
    'coordinator_task_labels',
    'coordinator_task_archive_threads',
    'coordinator_task_dossier',
    'task_dossier_background_refresh',
    'task_dossier_todo_edit',
    'task_dossier_todo_advance',
    'task_dossier_todo_reorder',
    'task_dossier_review_approval',
    'batch_archive_worktrees',
    'external_codex_sessions',
    'external_sessions_hub',
    'ui_language_setting',
  ],
  onFetch = null,
} = {}) {
  const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  const { doc } = createMiniDom(html);

  const observerInstances = [];
  class MockIntersectionObserver {
    constructor(cb, opts = {}) {
      this._cb = cb;
      this.options = opts;
      this.targets = new Set();
      this.disconnected = false;
      observerInstances.push(this);
    }
    observe(target) {
      if (target) this.targets.add(target);
    }
    unobserve(target) {
      this.targets.delete(target);
    }
    disconnect() {
      this.disconnected = true;
      this.targets.clear();
    }
    triggerIntersect(isIntersecting = true, target = null) {
      if (this.disconnected) return;
      const list = target ? [target] : [...this.targets];
      if (!list.length) return;
      this._cb(
        list.map((t) => ({ isIntersecting, target: t })),
        this,
      );
    }
  }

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
                version: '2.8.0',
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
          task: { taskKey: 'tsk-001', localId: 'tsk-001', title: 'Task', status: 'active' },
          dossier: { exists: true, content: 'x', contentSha256: 'sha-cur', todos: [] },
          decisions: [],
          settings: { coordinator: {}, workers: {} },
          models: [],
          serverInfo: { apiRevision: initialApiRevision, capabilities: initialCapabilities },
        });
      },
    };
  };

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
    supportsCoordinatorTasks,
    supportsCoordinatorTaskLabels,
    openCoordTaskCreateModal,
    openCoordTaskEditModal,
    submitCoordTaskModal,
    renderTaskLabelsHtml,
    getTaskEffectiveLabels,
    openTaskDossierDrawer,
    applyDossierDataSnapshot,
    renderTaskDossierBgBar,
    renderTaskDossierReviewPanelHtml,
    renderTaskDossierOverviewPane,
    renderTaskDossierInteractiveTodosHtml,
    openDossierBgApplyConfirmModal,
    syncDossierBgApplyModalLocale,
    handleDossierApplyConflict,
    handleDossierTodoConflict,
    handleDossierReviewConflict,
    setArchivedSearchQuery,
    toggleArchivedLabelFilter,
    resetArchivedSearchAndLabels,
    loadAllTasksForArchivedScope,
    setOpenDossierTaskKey: (k) => { openDossierTaskKey = String(k || ''); },
    setDossierData: (d) => { dossierData = d; },
    setBoardScrollTop: (y) => {
      boardScrollTop = Number(y) || 0;
      if (elBoardBody) elBoardBody.scrollTop = boardScrollTop;
    },
    getState: () => ({
      curLocale,
      currentTab,
      archivedSubtab,
      archivedSearchQuery,
      archivedSelectedLabels: [...archivedSelectedLabels],
      archivedTasksVisibleLimit,
      archivedVisibleLimit,
      archivedTasksSectionExpanded,
      archivedTasksObserver,
      archivedThreadsObserver,
      modalTaskDraftLabels: [...modalTaskDraftLabels],
      activeModalCtx,
      dossierTodoConflictNotice,
      dossierTodoConflictSource,
      dossierReviewConflictNotice,
      dossierReviewConflictSource,
      toastText: typeof elToast !== 'undefined' && elToast ? elToast.textContent : '',
      lastBoardScrollTop: elBoardBody ? elBoardBody.scrollTop : 0,
    }),
    setWorkspace: (nextWs) => { curWs = nextWs; },
  };
  if (typeof bindArchivedFilterEvents === 'function') bindArchivedFilterEvents(document);
  if (typeof bindCoordinatorTasksEvents === 'function') bindCoordinatorTasksEvents(document);
  if (typeof bindTaskDossierEvents === 'function') bindTaskDossierEvents(document);
  if (typeof applyLocale === 'function') applyLocale('${initialLocale}');
})();
`,
  );
  assert.notEqual(injected, appSrc, 'Expected start() footer replacement');
  vm.runInContext(injected, sandbox);
  const api = sandbox.__PT_TEST__;
  assert.ok(api, '__PT_TEST__ must initialize');
  return { api, doc, fetchCalls, observerInstances };
}

test('Static hygiene (#76 Phase 2 & #79 conflictSource): rev 32, 42 caps, coordinator_task_labels, 15/20 limits, HTML order, CSS gates, I18N parity, 10 READMEs', () => {
  const mainSrc = fs.readFileSync(MAIN_MJS_PATH, 'utf8');
  const htmlSrc = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
  const appSrc = fs.readFileSync(APP_JS_PATH, 'utf8');
  const cssSrc = fs.readFileSync(THEME_CSS_PATH, 'utf8');
  const selfSrc = fs.readFileSync(new URL(import.meta.url), 'utf8');

  assert.equal(mainSrc.includes('\r\n'), false, 'main.mjs must be strict LF');
  assert.equal(selfSrc.includes('\r\n'), false, 'test file must be strict LF');
  for (const [name, src] of [
    ['main.mjs', mainSrc],
    ['index.html', htmlSrc],
    ['app.js', appSrc],
    ['theme.css', cssSrc],
    ['self', selfSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${name} must contain zero literal U+00B7`);
  }
  assert.equal(/\bexecFileSync\b/.test(mainSrc), false, 'main.mjs must not use execFileSync');

  assert.match(mainSrc, /const SERVER_API_REVISION = 32;/);
  const capsMatch = mainSrc.match(/const SERVER_CAPABILITIES = \[([\s\S]*?)\];/);
  assert.ok(capsMatch, 'Expected SERVER_CAPABILITIES');
  const caps = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(caps.length, 42, `Expected 42 SERVER_CAPABILITIES items, got ${caps.length}`);
  assert.ok(caps.includes("'coordinator_task_labels'"));

  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 32;/);
  assert.match(appSrc, /const ARCHIVED_TASKS_PAGE_SIZE = 15;/);
  assert.match(appSrc, /const ARCHIVED_PAGE_SIZE = 20;/);
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/);

  for (const id of [
    'coord-tasks-modal-labels-wrap',
    'lbl-coord-tasks-modal-labels',
    'coord-tasks-modal-labels-count',
    'coord-tasks-modal-labels-editor',
    'coord-tasks-modal-labels-chips',
    'coord-tasks-modal-labels-input',
    'coord-tasks-modal-labels-hint',
    'coord-tasks-modal-labels-err',
    'archived-search-toolbar',
    'archived-search-input',
    'btn-archived-search-clear',
    'btn-archived-filter-reset',
    'archived-label-filter-bar',
    'archived-search-stats',
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `index.html missing #${id}`);
  }
  const orderIds = [
    'archived-subtabs',
    'archived-search-toolbar',
    'archived-tasks-section',
    'archived-empty',
    'archived-card',
    'external-codex-section',
  ];
  const positions = orderIds.map((id) => htmlSrc.indexOf(`id="${id}"`));
  for (let i = 1; i < positions.length; i += 1) {
    assert.ok(positions[i] > positions[i - 1], `Expected #${orderIds[i]} after #${orderIds[i - 1]}`);
  }

  const strippedCss = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((strippedCss.match(/infinite/g) || []).length, 19, 'CSS must keep exactly 19 infinite rules');
  assert.equal((strippedCss.match(/transition\s*:\s*all\b/g) || []).length, 0, 'Zero transition: all');
  assert.equal((strippedCss.match(/var\(--pt-surface\)/g) || []).length, 0, 'Zero bare --pt-surface');
  for (const sel of [
    '.pt-ctask-label',
    '.pt-ctask-label.is-ver',
    '.pt-ctask-label.is-ref',
    '.pt-ctask-labels-editor',
    '.pt-ctask-label-chip',
    '.pt-arch-search-toolbar',
    '.pt-arch-label-pill',
    '.pt-lazy-sentinel',
    '.pt-dossier-conflict-src-pill',
    ':root[data-theme="light"] .pt-arch-search-toolbar',
    ':root[data-status-tint="off"] .pt-ctask-label',
    ':root[data-theme="light"][data-status-tint="off"] .pt-dossier-conflict-src-pill',
  ]) {
    assert.ok(strippedCss.includes(sel), `theme.css missing ${sel}`);
  }

  const readmes = fs.readdirSync(REPO_ROOT).filter((f) => /^README.*\.md$/.test(f)).sort();
  assert.equal(readmes.length, 10);
  for (const r of readmes) {
    const buf = fs.readFileSync(path.join(REPO_ROOT, r));
    assert.equal(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), false, `${r} has BOM`);
    const txt = buf.toString('utf8');
    assert.equal(txt.includes('\u00B7'), false, `${r} contains U+00B7`);
    assert.ok(txt.includes('rev 32'), `${r} missing rev 32`);
    assert.ok(txt.includes('42'), `${r} missing 42 capabilities`);
    assert.ok(txt.includes('coordinator_task_labels'), `${r} missing coordinator_task_labels`);
    const detLine = txt.split(/\r?\n/).findIndex((l) => l.includes('<details')) + 1;
    assert.ok(detLine > 0 && detLine <= 70, `${r} <details> line=${detLine}`);
  }
});

test('Phase 2 (#76): Task labels rendering, issueRef dedup, Chip form validation/IME/submit, edit clear & live refresh', async () => {
  const capturedActions = [];
  let stateSnap = {
    ok: true,
    locale: 'en',
    scopeKey: 'ws:/repo',
    projectId: 'proj-1',
    hasGitRepo: true,
    coordinator: { conversationId: 'conv-coord-1' },
    threads: [
      { threadId: 'th-1', localId: 'thr-001', title: 'UI Work', bucket: 'working', taskId: 'tsk-001' },
    ],
    tasks: [
      {
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: 'Build Multi-Labels',
        status: 'active',
        issueRef: '#76',
        labels: ['#76', 'v2.8.0', 'UI'],
        summary: 'Task summary',
        counts: { active: 1, archived: 0, total: 1 },
        updatedAt: '2026-12-08T01:00:00Z',
      },
    ],
    tasksDigest: 'dig-1',
    archivedTasksCount: 0,
    archivedCount: 0,
    archivedDigest: 'arch-0',
    decisions: [],
    serverInfo: {
      apiRevision: 31,
      capabilities: ['compact_state_payload', 'coordinator_tasks'],
    },
  };

  const { api, doc } = bootPhase2Sandbox({
    onFetch: ({ url, body }) => {
      if (url.startsWith('/api/state')) return { json: stateSnap };
      if (url === '/api/task_action') {
        capturedActions.push(body);
        if (body.action === 'task_create') {
          const created = {
            taskKey: 'tsk-002',
            localId: 'tsk-002',
            title: body.title,
            status: 'active',
            issueRef: body.issueRef,
            labels: body.labels || [],
            summary: body.summary,
            counts: { active: 0, archived: 0, total: 0 },
            updatedAt: '2026-12-08T02:00:00Z',
          };
          stateSnap = { ...stateSnap, tasks: [...stateSnap.tasks, created], tasksDigest: 'dig-2' };
          return { json: { ok: true, action: 'task_create', task: created } };
        }
        if (body.action === 'task_update') {
          stateSnap = {
            ...stateSnap,
            tasks: stateSnap.tasks.map((t) =>
              t.taskKey === body.taskId
                ? { ...t, title: body.title, issueRef: body.issueRef, labels: body.labels, summary: body.summary, updatedAt: '2026-12-08T03:00:00Z' }
                : t,
            ),
            tasksDigest: 'dig-3',
          };
          return {
            json: {
              ok: true,
              action: 'task_update',
              task: stateSnap.tasks.find((t) => t.taskKey === body.taskId),
            },
          };
        }
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await api.refreshBoard(true);
  assert.equal(api.supportsCoordinatorTaskLabels(), false, 'rev 31 without capability disables task labels');
  api.openCoordTaskCreateModal();
  assert.equal(doc.getElementById('coord-tasks-modal-labels-wrap').hidden, true, 'rev 31 hides labels chip editor');
  doc.getElementById('pt-modal-close')?.click?.();

  // Upgrade to rev 32 + coordinator_task_labels
  stateSnap = {
    ...stateSnap,
    serverInfo: {
      apiRevision: 32,
      capabilities: ['compact_state_payload', 'coordinator_tasks', 'coordinator_task_labels'],
    },
  };
  await api.refreshBoard(true);
  assert.equal(api.supportsCoordinatorTaskLabels(), true);

  const cardsEl = doc.getElementById('threads-cards');
  const labelPills = cardsEl.querySelectorAll('.pt-ctask-label');
  // #76 is deduplicated against issueRef '#76', leaving ['v2.8.0', 'UI']
  assert.equal(labelPills.length, 2);
  assert.equal(labelPills[0].textContent, 'v2.8.0');
  assert.equal(labelPills[0].classList.contains('is-ver'), true);
  assert.equal(labelPills[1].textContent, 'UI');

  // Create modal: test Chip validation (IME guard, middle-dot rejection, duplicate case-insensitive, comma split, max 12)
  api.openCoordTaskCreateModal();
  const titleEl = doc.getElementById('coord-tasks-modal-title-input');
  const issueEl = doc.getElementById('coord-tasks-modal-issue-input');
  const lblInput = doc.getElementById('coord-tasks-modal-labels-input');
  const lblErr = doc.getElementById('coord-tasks-modal-labels-err');
  const lblChips = doc.getElementById('coord-tasks-modal-labels-chips');

  assert.equal(issueEl.hidden, false, 'issueRef field must remain present');
  assert.equal(doc.getElementById('coord-tasks-modal-labels-wrap').hidden, false);

  // IME composing Enter must NOT add chip
  lblInput.value = 'Beta';
  await lblInput.dispatchEvent({ type: 'compositionstart' });
  await lblInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(lblChips.querySelectorAll('.pt-ctask-label-chip').length, 0);
  await lblInput.dispatchEvent({ type: 'compositionend' });

  // Middle dot triggers inline validation error
  lblInput.value = 'Bad\u00B7Tag';
  await lblInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(lblErr.hidden, false);
  assert.ok(lblErr.textContent.length > 0);
  assert.equal(lblChips.querySelectorAll('.pt-ctask-label-chip').length, 0);

  // Too long > 32 triggers error
  lblInput.value = 'x'.repeat(33);
  await lblInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(lblErr.hidden, false);
  assert.equal(lblChips.querySelectorAll('.pt-ctask-label-chip').length, 0);

  // Comma separated tokens commit prefix before comma and leave trailing draft; Enter commits final token
  lblInput.value = 'Alpha, alpha, JIRA-99, v2.8.1';
  await lblInput.dispatchEvent({ type: 'input' });
  assert.equal(lblChips.querySelectorAll('.pt-ctask-label-chip').length, 2);
  assert.equal(lblInput.value, ' v2.8.1');
  await lblInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.equal(lblChips.querySelectorAll('.pt-ctask-label-chip').length, 3);
  assert.equal(lblInput.value, '');

  // Cap at 12
  for (let i = 4; i <= 13; i += 1) {
    lblInput.value = `tag-${i}`;
    await lblInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  }
  assert.equal(api.getState().modalTaskDraftLabels.length, 12);
  assert.equal(lblErr.hidden, false, '13th tag must display cap error');

  // Remove one via Backspace & one via x click
  lblInput.value = '';
  await lblInput.dispatchEvent({ type: 'keydown', key: 'Backspace' });
  assert.equal(api.getState().modalTaskDraftLabels.length, 11);
  await lblChips.querySelector('.pt-ctask-label-chip-del').click();
  assert.equal(api.getState().modalTaskDraftLabels.length, 10);

  // Pending text left in input also submits automatically
  titleEl.value = 'New Labeled Task';
  issueEl.value = 'https://github.com/org/repo/issues/76';
  lblInput.value = 'final-tag';
  await api.submitCoordTaskModal(api.getState().activeModalCtx);
  const createCall = capturedActions.find((b) => b.action === 'task_create');
  assert.ok(createCall);
  assert.equal(createCall.labels.length, 11);
  assert.equal(createCall.labels[createCall.labels.length - 1], 'final-tag');

  // Edit tsk-001: pre-populates labels, clear all -> sends labels: [] and updates card DOM via nextCardsKey
  api.openCoordTaskEditModal({ task: stateSnap.tasks[0] });
  assert.deepEqual([...api.getState().modalTaskDraftLabels], ['#76', 'v2.8.0', 'UI']);
  while (doc.getElementById('coord-tasks-modal-labels-chips').querySelector('.pt-ctask-label-chip-del')) {
    await doc.getElementById('coord-tasks-modal-labels-chips').querySelector('.pt-ctask-label-chip-del').click();
  }
  assert.deepEqual([...api.getState().modalTaskDraftLabels], []);
  await api.submitCoordTaskModal(api.getState().activeModalCtx);
  const updateCall = capturedActions.find((b) => b.action === 'task_update');
  assert.deepEqual(updateCall.labels, []);
  const firstCard = doc.getElementById('threads-cards').querySelector('.pt-ctask-card[data-task-key="tsk-001"]');
  assert.equal(firstCard.querySelectorAll('.pt-ctask-label').length, 0);

  // Locale toggle while modal open translates label hint/heading
  api.openCoordTaskCreateModal();
  api.applyLocale('zh-CN');
  assert.equal(doc.getElementById('lbl-coord-tasks-modal-labels').textContent, api.I18N['zh-CN'].coordTaskFieldLabels);
  api.applyLocale('zh-TW');
  assert.equal(doc.getElementById('lbl-coord-tasks-modal-labels').textContent, api.I18N['zh-TW'].coordTaskFieldLabels);
});

test('Phase 2 (#76): Archived search, AND multi-label cross-list filtering, 15/20 lazy loading, poll/IME preservation & workspace reset', async () => {
  const archivedTasks = [];
  const archivedThreads = [];
  for (let i = 1; i <= 18; i += 1) {
    const lid = `tsk-${String(i).padStart(3, '0')}`;
    const labels = i === 18
      ? ['v2.8.0', 'Frontend', 'Bugfix']
      : i % 3 === 0
        ? ['v2.8.0', 'Backend']
        : ['Frontend'];
    archivedTasks.push({
      taskKey: lid,
      localId: lid,
      title: i === 18 ? 'Tail Needle Alpha Task' : `Archived Task Item ${i}`,
      status: 'archived',
      issueRef: i === 2 ? 'LegacyTagOnly' : i === 3 ? 'https://github.com/org/repo/issues/99' : '',
      labels,
      summary: i === 17 ? 'Includes keyword deepmatch' : `Summary ${i}`,
      archivedAt: `2026-12-01T00:${String(i).padStart(2, '0')}:00Z`,
      counts: { active: 0, archived: 1, total: 1 },
    });
  }
  for (let j = 1; j <= 25; j += 1) {
    const tid = `thr-${String(j).padStart(3, '0')}`;
    archivedThreads.push({
      threadId: tid,
      localId: tid,
      title: j === 24 ? 'Worker Needle Thread' : `Archived Thread Row ${j}`,
      archived: true,
      bucket: 'archived',
      taskId: j === 25 ? 'tsk-018' : j <= 18 ? `tsk-${String(j).padStart(3, '0')}` : '',
      taskLocalId: j === 25 ? 'tsk-018' : j <= 18 ? `tsk-${String(j).padStart(3, '0')}` : '',
      updatedAt: `2026-12-01T01:${String(j).padStart(2, '0')}:00Z`,
    });
  }

  let curDigest = 'arch-digest-1';
  let curTasksDigest = 'arch-tasks-dig-1';
  const { api, doc, observerInstances } = bootPhase2Sandbox({
    onFetch: ({ url }) => {
      if (url.startsWith('/api/state') && url.includes('archivedOnly=1')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo',
            archivedThreads,
            archivedCount: archivedThreads.length,
            archivedDigest: curDigest,
          },
        };
      }
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: 'ws:/repo',
            scopeKind: 'workspace',
            workspacePath: '/repo',
            projectId: 'proj-1',
            hasGitRepo: true,
            coordinator: { conversationId: 'conv-coord-1' },
            threads: [],
            tasks: [],
            tasksDigest: 'act-dig-1',
            archivedTasksCount: archivedTasks.length,
            archivedTasksDigest: curTasksDigest,
            archivedCount: archivedThreads.length,
            archivedDigest: curDigest,
            decisions: [],
          },
        };
      }
      if (url.startsWith('/api/tasks') && url.includes('includeArchived=1')) {
        return {
          json: {
            ok: true,
            scopeKey: 'ws:/repo',
            tasksDigest: curTasksDigest,
            archivedTasksDigest: curTasksDigest,
            tasks: archivedTasks,
          },
        };
      }
      return { json: { ok: true, settings: { coordinator: {}, workers: {} }, models: [], memory: { indexContent: '', topics: [] } } };
    },
  });

  await api.refreshBoard(true);
  api.switchBoardTab('archived');
  await new Promise((r) => setTimeout(r, 30));

  // Threads initial window = 20
  const archList = doc.getElementById('archived-list');
  assert.equal(archList.querySelectorAll('.qrow').length, 20, 'Initial archived threads batch must be 20');
  const threadSentinel = archList.querySelector('.pt-lazy-sentinel[data-lazy-target="archived_threads"]');
  assert.ok(threadSentinel, 'Threads lazy sentinel rendered');
  const threadWritesBeforeLazy = archList._innerHTMLWrites;

  // Trigger IntersectionObserver for threads -> loads remaining 5 without rebuilding innerHTML
  const threadObs = observerInstances.filter((o) => o.targets.has(threadSentinel)).pop();
  assert.ok(threadObs, 'Threads observer attached');
  threadObs.triggerIntersect(true, threadSentinel);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(archList.querySelectorAll('.qrow').length, 25);
  assert.equal(archList._innerHTMLWrites, threadWritesBeforeLazy, 'Lazy append must not rewrite #archived-list.innerHTML');
  assert.equal(archList.querySelector('#archived-load-more-wrap'), null);
  assert.equal(api.getState().archivedThreadsObserver, null);

  // Expand Archived Tasks section -> loads 18 tasks, initially renders 15
  await doc.getElementById('coord-tasks-arch-sec-toggle').click();
  await new Promise((r) => setTimeout(r, 30));
  const secBody = doc.getElementById('coord-tasks-arch-sec-body');
  assert.equal(secBody.querySelectorAll('.pt-ctask-arch-task-item').length, 15, 'Initial archived tasks batch must be 15');
  const taskSentinel = secBody.querySelector('.pt-lazy-sentinel[data-lazy-target="archived_tasks"]');
  assert.ok(taskSentinel);
  const taskObs = observerInstances.filter((o) => o.targets.has(taskSentinel)).pop();
  assert.ok(taskObs);
  taskObs.triggerIntersect(true, taskSentinel);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(secBody.querySelectorAll('.pt-ctask-arch-task-item').length, 18);
  assert.equal(secBody.querySelector('#archived-tasks-load-more-wrap'), null);

  // Label pool must include LegacyTagOnly (legacy non-URL issueRef) and NOT include https URL
  const barText = doc.getElementById('archived-label-filter-bar').textContent;
  assert.ok(barText.includes('LegacyTagOnly'));
  assert.equal(barText.includes('https://'), false);

  // Multi-label AND filtering: selecting 'v2.8.0' then 'Frontend' -> only tsk-018 and its linked thr-018 + thr-025 match!
  await api.toggleArchivedLabelFilter('v2.8.0');
  assert.equal(secBody.querySelectorAll('.pt-ctask-arch-task-item').length, 6); // tsk-003,006,009,012,015,018
  await api.toggleArchivedLabelFilter('Frontend');
  assert.equal(secBody.querySelectorAll('.pt-ctask-arch-task-item').length, 1);
  assert.ok(secBody.innerHTML.includes('tsk-018'));
  assert.equal(archList.querySelectorAll('.qrow').length, 2, 'Linked threads thr-018 and thr-025 match AND filter');

  // Clear filters button restores full lists
  await doc.getElementById('btn-archived-filter-reset').click();
  assert.equal(secBody.querySelectorAll('.pt-ctask-arch-task-item').length, 15);
  assert.equal(archList.querySelectorAll('.qrow').length, 20);

  // Full keyword search before slicing finds item #18 & #24 even though window=15/20, and IME composition is guarded
  const searchIn = doc.getElementById('archived-search-input');
  searchIn.focus();
  searchIn.value = 'needle';
  await searchIn.dispatchEvent({ type: 'compositionstart' });
  await searchIn.dispatchEvent({ type: 'input' });
  assert.equal(api.getState().archivedSearchQuery, '', 'IME composition must defer filtering');
  await searchIn.dispatchEvent({ type: 'compositionend' });
  await searchIn.dispatchEvent({ type: 'keydown', key: 'Enter' });

  assert.equal(secBody.querySelectorAll('.pt-ctask-arch-task-item').length, 1, 'tsk-018 matched by needle beyond page 15');
  assert.ok(secBody.innerHTML.includes('tsk-018'));
  assert.equal(archList.querySelectorAll('.qrow').length, 3, 'thr-018, thr-024 (title), thr-025 (parent tsk-018) matched beyond page 20');

  // Poll stability: focus, search input value, selected labels, and scrollTop survive polling
  await api.toggleArchivedLabelFilter('Bugfix');
  api.setBoardScrollTop(420);
  await api.refreshBoard(true);
  assert.equal(doc.getElementById('archived-search-input').value, 'needle');
  assert.deepEqual([...api.getState().archivedSelectedLabels], ['Bugfix']);
  assert.equal(api.getState().lastBoardScrollTop, 420);

  // Subtab round-trip hides toolbar during external_codex and preserves filters on return
  api.setArchivedSubtab('external_codex');
  assert.equal(doc.getElementById('archived-search-toolbar').hidden, true);
  api.setArchivedSubtab('threads');
  assert.equal(doc.getElementById('archived-search-toolbar').hidden, false);
  assert.equal(api.getState().archivedSearchQuery, 'needle');

  // Workspace scope change resets query, labels, and limits
  api.resetScopeOnWorkspaceChange('/repo-next');
  assert.equal(api.getState().archivedSearchQuery, '');
  assert.deepEqual([...api.getState().archivedSelectedLabels], []);
  assert.equal(api.getState().archivedTasksVisibleLimit, 15);
  assert.equal(api.getState().archivedVisibleLimit, 20);
});

test('Phase 2 (#79): Trilingual conflictSource labels across BgBar, BgApplyModal, Review stale/conflict, Todo conflict & Toast', async () => {
  const { api, doc } = bootPhase2Sandbox();
  await api.refreshBoard(true);
  const baseTask = {
    taskKey: 'tsk-001',
    localId: 'tsk-001',
    title: 'Dossier Task',
    status: 'active',
  };

  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    api.applyLocale(loc);
    const t = api.I18N[loc];
    for (const src of ['external_manual', 'todo_edit', 'coordinator_update', 'timeline_sync']) {
      // 1. renderTaskDossierBgBar conflict
      api.setOpenDossierTaskKey('tsk-001');
      api.setDossierData({
        task: baseTask,
        dossier: { exists: true, content: '- [ ] One\n', contentSha256: 'sha-cur', todos: [] },
        backgroundRefresh: {
          status: 'conflict',
          triggerSource: 'auto',
          conflictSource: src,
          threadId: 'th-bg-1',
          localId: 'thr-010',
          currentSha256: 'sha-cur',
        },
        pendingReview: null,
      });
      api.renderTaskDossierBgBar();
      const bgBar = doc.getElementById('dossier-bg-refresh-bar');
      assert.equal(bgBar.getAttribute('data-conflict-source'), src);
      assert.ok(bgBar.querySelector(`.pt-dossier-conflict-src-pill.is-${src}`));
      assert.ok(bgBar.textContent.includes(t.dossierConflictSourceLabels[src]));
      assert.ok(bgBar.textContent.includes(t.dossierBgAutoConflictBySource[src]));

      // 2. openDossierBgApplyConfirmModal & syncDossierBgApplyModalLocale
      api.openDossierBgApplyConfirmModal({
        taskKey: 'tsk-001',
        threadId: 'th-bg-1',
        expectedCurrentSha256: 'sha-cur',
        localId: 'thr-010',
        conflictSource: src,
      });
      assert.equal(doc.getElementById('pt-modal-warn').textContent, t.dossierBgApplyModalWarnBySource[src]);
      assert.ok(doc.getElementById('pt-modal-wt-info').innerHTML.includes(`is-${src}`));

      // 3. handleDossierApplyConflict toast
      await api.handleDossierApplyConflict(
        { taskKey: 'tsk-001' },
        { ok: false, conflictSource: src, dossier: { exists: true, content: 'x', contentSha256: 'sha-cur', todos: [] } },
        'fallback',
      );
      assert.ok(api.getState().toastText.includes(t.dossierBgConflictAgainBySource[src]));

      // 4. Review panel staleBase & conflict notice
      const revHtml = api.renderTaskDossierReviewPanelHtml(
        { exists: true, content: 'a\n', contentSha256: 'sha-2' },
        {
          status: 'pending_review',
          triggerSource: 'auto',
          staleBase: true,
          conflictSource: src,
          candidateSha256: 'cand-1',
          currentSha256: 'sha-2',
          candidateContent: 'b\n',
        },
      );
      assert.ok(revHtml.includes(t.dossierReviewStaleBySource[src]));
      assert.ok(revHtml.includes(`pt-dossier-conflict-src-pill is-${src}`));

      await api.handleDossierReviewConflict('tsk-001', { ok: false, conflictSource: src });
      assert.equal(api.getState().dossierReviewConflictSource, src);
      assert.equal(api.getState().dossierReviewConflictNotice, t.dossierReviewConflictBySource[src]);

      // 5. Todo conflict notice
      await api.handleDossierTodoConflict('tsk-001', { ok: false, conflictSource: src });
      assert.equal(api.getState().dossierTodoConflictSource, src);
      assert.equal(api.getState().dossierTodoConflictNotice, t.dossierTodoConflictBySource[src]);
    }
  }

  // Fallback check when conflictSource is absent -> no pill, uses legacy defaults
  api.applyLocale('en');
  api.setDossierData({
    task: baseTask,
    dossier: { exists: true, content: 'x', contentSha256: 's1', todos: [] },
    backgroundRefresh: { status: 'conflict', triggerSource: 'manual', threadId: 'th-2', localId: 'thr-011' },
    pendingReview: null,
  });
  api.renderTaskDossierBgBar();
  const barPlain = doc.getElementById('dossier-bg-refresh-bar');
  assert.equal(barPlain.getAttribute('data-conflict-source'), null);
  assert.equal(barPlain.querySelector('.pt-dossier-conflict-src-pill'), null);
});
