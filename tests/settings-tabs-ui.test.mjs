import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const THIS_TEST_PATH = join(REPO_ROOT, 'tests', 'settings-tabs-ui.test.mjs');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function decodeHtmlAttr(s) {
  return String(s ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function createSettingsTabsDomHarness({
  initialStorage = {},
  throwStorage = false,
  onFetch = null,
} = {}) {
  const html = readLf(INDEX_HTML_PATH);
  const appJs = readLf(APP_JS_PATH);

  const storageMap = new Map(Object.entries(initialStorage || {}));
  const storageWrites = [];
  const localStorageObj = {
    getItem(k) {
      if (throwStorage) throw new Error('localStorage_disabled');
      return storageMap.has(String(k)) ? storageMap.get(String(k)) : null;
    },
    setItem(k, v) {
      if (throwStorage) throw new Error('localStorage_disabled');
      storageWrites.push({ key: String(k), value: String(v) });
      storageMap.set(String(k), String(v));
    },
    removeItem(k) {
      if (throwStorage) throw new Error('localStorage_disabled');
      storageMap.delete(String(k));
    },
  };

  const toAttrMap = (attrStr) => {
    const attrs = new Map();
    const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      const k = m[1];
      if (!k) continue;
      const v = decodeHtmlAttr(m[2] ?? m[3] ?? m[4] ?? '');
      attrs.set(k, v);
    }
    return attrs;
  };

  function matchesSelector(el, sel) {
    const s = String(sel || '').trim();
    if (!s || el.nodeType !== 1) return false;
    for (const part of s.split(',').map((p) => p.trim()).filter(Boolean)) {
      const idM = part.match(/^#([A-Za-z0-9_-]+)$/);
      if (idM && el.id === idM[1]) return true;
      const attrM = part.match(/^([A-Za-z0-9-]+)?\[([A-Za-z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
      if (attrM) {
        if (attrM[1] && el.tagName.toLowerCase() !== attrM[1].toLowerCase()) continue;
        if (!el.hasAttribute(attrM[2])) continue;
        if (attrM[3] !== undefined && el.getAttribute(attrM[2]) !== attrM[3]) continue;
        return true;
      }
      const clsM = part.match(/^\.([A-Za-z0-9_-]+)$/);
      if (clsM && el.classList.contains(clsM[1])) return true;
      const tagM = part.match(/^[A-Za-z0-9-]+$/);
      if (tagM && el.tagName.toLowerCase() === part.toLowerCase()) return true;
    }
    return false;
  }

  let parseFragmentFn;
  class MockNode {
    constructor(nodeType, ownerDoc) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.children = [];
      this._ownerDoc = ownerDoc;
    }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        for (const sub of [...child.children]) this.appendChild(sub);
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
  }

  class MockText extends MockNode {
    constructor(text, ownerDoc) {
      super(3, ownerDoc);
      this._text = String(text || '');
    }
    get textContent() {
      return this._text;
    }
    set textContent(v) {
      this._text = String(v ?? '');
    }
  }

  class MockFragment extends MockNode {
    constructor(ownerDoc) {
      super(11, ownerDoc);
    }
  }

  class MockEl extends MockNode {
    constructor(tagName, ownerDoc, attrStr = '') {
      super(1, ownerDoc);
      this.tagName = String(tagName || 'div').toUpperCase();
      this._attrs = toAttrMap(attrStr);
      this._listeners = [];
      this._style = {};
      this.scrollTop = 0;
      this.scrollIntoViewCalls = [];
      this.scrolledIntoView = 0;
      this.style = {
        setProperty: (k, v) => {
          this._style[k] = v;
        },
        removeProperty: (k) => {
          delete this._style[k];
        },
      };
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
            return this._attrs.has(attrKey) ? this._attrs.get(attrKey) : undefined;
          },
          set: (_t, prop, val) => {
            if (typeof prop !== 'string') return false;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
            this._attrs.set(attrKey, String(val));
            return true;
          },
          deleteProperty: (_t, prop) => {
            if (typeof prop !== 'string') return true;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
            this._attrs.delete(attrKey);
            return true;
          },
        },
      );
      this.classList = {
        add: (...names) => {
          const cur = new Set(String(this._attrs.get('class') || '').split(/\s+/).filter(Boolean));
          for (const n of names) if (n) cur.add(n);
          this._attrs.set('class', [...cur].join(' '));
        },
        remove: (...names) => {
          const cur = new Set(String(this._attrs.get('class') || '').split(/\s+/).filter(Boolean));
          for (const n of names) cur.delete(n);
          this._attrs.set('class', [...cur].join(' '));
        },
        toggle: (name, force) => {
          const has = this.classList.contains(name);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(name);
          else this.classList.remove(name);
          return next;
        },
        contains: (name) => String(this._attrs.get('class') || '').split(/\s+/).includes(name),
      };
    }
    get id() {
      return this._attrs.get('id') || '';
    }
    set id(v) {
      this._attrs.set('id', String(v || ''));
    }
    get className() {
      return this._attrs.get('class') || '';
    }
    set className(v) {
      this._attrs.set('class', String(v || ''));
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
    get checked() {
      return this._attrs.has('checked');
    }
    set checked(v) {
      if (v) this._attrs.set('checked', '');
      else this._attrs.delete('checked');
    }
    get title() {
      return this._attrs.get('title') || '';
    }
    set title(v) {
      this._attrs.set('title', String(v ?? ''));
    }
    get placeholder() {
      return this._attrs.get('placeholder') || '';
    }
    set placeholder(v) {
      this._attrs.set('placeholder', String(v ?? ''));
    }
    get lang() {
      return this._attrs.get('lang') || '';
    }
    set lang(v) {
      this._attrs.set('lang', String(v ?? ''));
    }
    get value() {
      if (this._value !== undefined) return this._value;
      if (this.tagName === 'SELECT') {
        const opts = this.options;
        return opts[0] ? opts[0].value : '';
      }
      return this._attrs.get('value') || '';
    }
    set value(v) {
      this._value = String(v ?? '');
    }
    get options() {
      return this.querySelectorAll('option');
    }
    getAttribute(k) {
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    setAttribute(k, v) {
      this._attrs.set(String(k), String(v ?? ''));
    }
    removeAttribute(k) {
      this._attrs.delete(String(k));
    }
    hasAttribute(k) {
      return this._attrs.has(String(k));
    }
    get textContent() {
      return this.children
        .map((c) => (c.nodeType === 3 ? c._text : c.textContent))
        .join('');
    }
    set textContent(v) {
      this.children = [new MockText(String(v ?? ''), this._ownerDoc)];
      this.children[0].parentNode = this;
    }
    get innerHTML() {
      return this._rawInnerHtml ?? this.textContent;
    }
    set innerHTML(v) {
      this._rawInnerHtml = String(v ?? '');
      this.children = [];
      const frag = parseFragmentFn(this._rawInnerHtml, this._ownerDoc);
      this.appendChild(frag);
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, sel)) return cur;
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
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (ch.nodeType === 1) {
            if (matchesSelector(ch, sel)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn, opts = false) {
      const once = typeof opts === 'object' && Boolean(opts?.once);
      this._listeners.push({ type, fn, once });
    }
    removeEventListener(type, fn) {
      this._listeners = this._listeners.filter((l) => l.type !== type || l.fn !== fn);
    }
    dispatchEvent(eventObj) {
      const ev = typeof eventObj === 'string' ? { type: eventObj, bubbles: true } : { ...eventObj };
      ev.target = ev.target || this;
      let stopped = false;
      ev.stopPropagation = () => {
        stopped = true;
      };
      ev.preventDefault = () => {
        ev.defaultPrevented = true;
      };
      const chain = [];
      let cur = this;
      while (cur && cur.nodeType === 1) {
        chain.push(cur);
        if (stopped || ev.bubbles === false) break;
        cur = cur.parentNode;
      }
      for (const node of chain) {
        if (stopped) break;
        ev.currentTarget = node;
        for (const l of [...node._listeners]) {
          if (l.type === ev.type) {
            if (l.once) node.removeEventListener(l.type, l.fn);
            l.fn(ev);
          }
        }
      }
      return !ev.defaultPrevented;
    }
    click() {
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
    }
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      }
      this.parentNode = null;
    }
    scrollIntoView(opts = null) {
      this.scrolledIntoView += 1;
      this.scrollIntoViewCalls.push(opts);
    }
    getBoundingClientRect() {
      return { top: 0, bottom: 100, left: 0, right: 320, width: 320, height: 100 };
    }
  }

  const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);
  parseFragmentFn = function parseFrag(markup, ownerDoc) {
    const frag = new MockFragment(ownerDoc);
    const stack = [frag];
    const tokenRe = /<(\/?)([A-Za-z0-9-]+)((?:\s+(?:"[^"]*"|'[^']*'|[^>"'/]|\/(?![>]))*)?)\s*(\/?)>/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(markup)) !== null) {
      if (m.index > last) {
        const txt = decodeHtmlAttr(markup.slice(last, m.index));
        if (txt && stack[stack.length - 1]) {
          stack[stack.length - 1].appendChild(new MockText(txt, ownerDoc));
        }
      }
      last = m.index + m[0].length;
      const isClose = Boolean(m[1]);
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
      if (isClose) {
        while (stack.length > 1) {
          const top = stack.pop();
          if (top.tagName && top.tagName.toLowerCase() === tag) break;
        }
        continue;
      }
      const el = new MockEl(tag, ownerDoc, attrStr);
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
    if (last < markup.length) {
      const tail = decodeHtmlAttr(markup.slice(last));
      if (tail && stack[stack.length - 1]) {
        stack[stack.length - 1].appendChild(new MockText(tail, ownerDoc));
      }
    }
    return frag;
  };

  const docObj = {
    visibilityState: 'visible',
    hidden: false,
    activeElement: null,
    _listeners: [],
    documentElement: null,
    head: null,
    body: null,
    createElement(tag) {
      return new MockEl(tag, this);
    },
    getElementById(id) {
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.nodeType === 1) {
            if (c.id === id) return c;
            const nested = walk(c);
            if (nested) return nested;
          }
        }
        return null;
      };
      return walk(this.documentElement);
    },
    querySelectorAll(sel) {
      return this.documentElement.querySelectorAll(sel);
    },
    querySelector(sel) {
      return this.documentElement.querySelector(sel);
    },
    addEventListener(type, fn) {
      this._listeners.push({ type, fn });
    },
    removeEventListener(type, fn) {
      this._listeners = this._listeners.filter((l) => l.type !== type || l.fn !== fn);
    },
  };

  const htmlOpen = html.match(/<html([^>]*)>/i);
  docObj.documentElement = new MockEl('html', docObj, htmlOpen ? htmlOpen[1] : '');
  const headMatch = html.match(/<head([^>]*)>([\s\S]*?)<\/head>/i);
  const headEl = new MockEl('head', docObj, headMatch ? headMatch[1] : '');
  if (headMatch) headEl.appendChild(parseFragmentFn(headMatch[2], docObj));
  docObj.head = headEl;
  docObj.documentElement.appendChild(headEl);

  const bodyMatch = html.match(/<body([^>]*)>([\s\S]*?)<\/body>/i);
  const bodyEl = new MockEl('body', docObj, bodyMatch ? bodyMatch[1] : '');
  if (bodyMatch) bodyEl.appendChild(parseFragmentFn(bodyMatch[2], docObj));
  docObj.body = bodyEl;
  docObj.documentElement.appendChild(bodyEl);

  const nativeDialogs = [];
  const fetchLog = [];

  const defaultSettingsPayload = () => ({
    ok: true,
    locale: 'en',
    scopeKey: '/repo/demo',
    coordinatorModelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    coordinatorModel: 'gemini-4-hydrogen-xhigh',
    settings: {
      defaults: {
        worktreeModel: 'inherit',
        readOnlyModel: 'inherit',
        reviewModel: 'inherit',
      },
      watchdog: { enabled: true, patrolIntervalSec: 45 },
      codex: {
        binaryPath: '',
        worktreeSandboxMode: 'workspace-write',
        defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
        modeModels: {
          worktree: { model: '', reasoningEffort: '' },
          readonly: { model: '', reasoningEffort: '' },
          review: { model: '', reasoningEffort: '' },
        },
      },
      claude: {
        binaryPath: '',
        transport: 'local',
        worktreePermissionMode: 'bypassPermissions',
        defaultModel: '',
        defaultEffort: '',
      },
      dossierAutoRefresh: {
        mode: 'complete_only',
        cooldownMin: 5,
        requireReview: false,
      },
      projects: {},
      labels: {},
    },
    effective: {
      scopeKey: '/repo/demo',
      scopeLabel: 'demo',
      projectName: 'demo',
      hasProjectOverride: false,
      coordinatorModelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
      coordinatorModel: 'gemini-4-hydrogen-xhigh',
      worktreeModel: 'inherit',
      readOnlyModel: 'inherit',
      reviewModel: 'inherit',
      global: {
        worktreeModel: 'inherit',
        readOnlyModel: 'inherit',
        reviewModel: 'inherit',
      },
      project: {},
      watchdog: {
        enabled: true,
        patrolIntervalSec: 45,
        hasProjectOverride: false,
        global: { enabled: true, patrolIntervalSec: 45 },
        project: {},
      },
      codex: {
        binaryPath: '',
        worktreeSandboxMode: 'workspace-write',
        hasProjectOverride: false,
        hasModeOverride: false,
        hasRuntimeOverride: false,
        defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
        modeModels: {
          worktree: { model: '', reasoningEffort: '' },
          readonly: { model: '', reasoningEffort: '' },
          review: { model: '', reasoningEffort: '' },
        },
        global: {
          binaryPath: '',
          worktreeSandboxMode: 'workspace-write',
          defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
          modeModels: {
            worktree: { model: '', reasoningEffort: '' },
            readonly: { model: '', reasoningEffort: '' },
            review: { model: '', reasoningEffort: '' },
          },
        },
        project: {},
      },
      claude: {
        binaryPath: '',
        transport: 'local',
        worktreePermissionMode: 'bypassPermissions',
        defaultModel: '',
        defaultEffort: '',
        hasProjectOverride: false,
        hasModeOverride: false,
        global: {
          binaryPath: '',
          transport: 'local',
          worktreePermissionMode: 'bypassPermissions',
          defaultModel: '',
          defaultEffort: '',
        },
        project: {},
      },
      dossierAutoRefresh: {
        mode: 'complete_only',
        cooldownMin: 5,
        requireReview: false,
        hasProjectOverride: false,
        global: { mode: 'complete_only', cooldownMin: 5, requireReview: false },
        project: {},
      },
    },
    serverInfo: {
      apiRevision: 47,
      capabilities: [
        'compact_state_payload',
        'watchdog_patrol',
        'codex_engine',
        'claude_engine',
        'claude_ssh_transport',
        'claude_ssh_remote_mirror',
        'claude_ssh_mirror_filters',
        'claude_ssh_mirror_content_scan_toggle',
        'task_dossier_background_refresh',
        'task_dossier_review_approval',
        'dual_install_guard',
        'ui_language_setting',
        'update_status',
        'update_check',
        'update_apply',
        'hot_reload_mcp',
      ],
    },
  });

  const ctx = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    WeakMap,
    JSON,
    Promise,
    URLSearchParams,
    Error,
    AbortController: globalThis.AbortController,
    location: { search: '' },
    localStorage: localStorageObj,
    document: docObj,
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn) => ({ fn }),
    clearTimeout: () => {},
    setInterval: () => ({}),
    clearInterval: () => {},
    requestAnimationFrame: (fn) => {
      if (typeof fn === 'function') fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({
      color: 'rgb(19, 20, 22)',
      backgroundColor: 'rgb(19, 20, 22)',
      getPropertyValue: () => '',
    }),
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    alert: (m) => nativeDialogs.push({ type: 'alert', m }),
    confirm: (m) => {
      nativeDialogs.push({ type: 'confirm', m });
      return false;
    },
    prompt: (m) => {
      nativeDialogs.push({ type: 'prompt', m });
      return null;
    },
    fetch: async (url, init = {}) => {
      const u = String(url);
      fetchLog.push({ url: u, init });
      let reply = null;
      if (typeof onFetch === 'function') {
        reply = await onFetch(u, init);
      }
      if (!reply) {
        const srvInfo = defaultSettingsPayload().serverInfo;
        if (u.startsWith('/api/settings_save')) {
          reply = defaultSettingsPayload();
        } else if (u.startsWith('/api/settings')) {
          reply = defaultSettingsPayload();
        } else if (u.startsWith('/api/models')) {
          reply = {
            ok: true,
            models: [
              { id: 'gemini-4-hydrogen-xhigh', modelId: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
              { id: 'claude-opus-4-6-thinking', modelId: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
            ],
            serverInfo: srvInfo,
          };
        } else if (u.startsWith('/api/codex_probe')) {
          reply = { ok: true, installed: true, loginStatus: { loggedIn: true, authMode: 'ChatGPT' }, models: [], serverInfo: srvInfo };
        } else if (u.startsWith('/api/claude_probe')) {
          reply = { ok: true, found: true, installed: true, loginStatus: { loggedIn: true }, models: [], serverInfo: srvInfo };
        } else if (u.startsWith('/api/update_status')) {
          reply = { ok: true, currentVersion: '2.8.0-rc.1', hasUpdate: false, channel: 'stable', isGitInstall: true, serverInfo: srvInfo };
        } else {
          reply = { ok: true, threads: [], decisions: [], tasks: [], serverInfo: srvInfo };
        }
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(reply);
        },
      };
    },
  };
  ctx.window = {
    location: ctx.location,
    localStorage: localStorageObj,
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  ctx.globalThis = ctx;

  const instrumented = appJs.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `
    globalThis.__APT_TEST = {
      get curLocale() { return curLocale; },
      get activeSettingsTab() { return activeSettingsTab; },
      get settingsScreenOpen() { return settingsScreenOpen; },
      set settingsScreenOpen(v) { settingsScreenOpen = Boolean(v); },
      get settingsScope() { return settingsScope; },
      set settingsScope(v) { settingsScope = v; },
      get activeScopeKey() { return activeScopeKey; },
      set activeScopeKey(v) { activeScopeKey = v; },
      get loadedSettingsData() { return loadedSettingsData; },
      set loadedSettingsData(v) { loadedSettingsData = v; },
      get settingsDirtyByUser() { return settingsDirtyByUser; },
      set settingsDirtyByUser(v) { settingsDirtyByUser = Boolean(v); },
      get codexDirtyByUser() { return codexDirtyByUser; },
      set codexDirtyByUser(v) { codexDirtyByUser = Boolean(v); },
      get claudeDirtyByUser() { return claudeDirtyByUser; },
      set claudeDirtyByUser(v) { claudeDirtyByUser = Boolean(v); },
      get wdDirtyByUser() { return wdDirtyByUser; },
      set wdDirtyByUser(v) { wdDirtyByUser = Boolean(v); },
      get dossierAutoDirtyByUser() { return dossierAutoDirtyByUser; },
      set dossierAutoDirtyByUser(v) { dossierAutoDirtyByUser = Boolean(v); },
      get pluginUpdateState() { return pluginUpdateState; },
      set pluginUpdateState(v) { pluginUpdateState = v; },
      get pluginUpdateAppliedVersion() { return pluginUpdateAppliedVersion; },
      set pluginUpdateAppliedVersion(v) { pluginUpdateAppliedVersion = v; },
      get backendVersionMismatch() { return backendVersionMismatch; },
      set backendVersionMismatch(v) { backendVersionMismatch = v; },
      get lastServerInfoSnapshot() { return lastServerInfoSnapshot; },
      set lastServerInfoSnapshot(v) { lastServerInfoSnapshot = v; },
      get serverCapabilities() { return serverCapabilities; },
      set serverCapabilities(v) { serverCapabilities = v; },
      SETTINGS_TAB_STORAGE_KEY,
      SETTINGS_TABS,
      I18N,
      L,
      normalizeSettingsTab,
      readSavedSettingsTab,
      writeSavedSettingsTab,
      setActiveSettingsTab,
      syncSettingsTabIndicators,
      syncSettingsScopeGeneralNote,
      bindSettingsTabsEvents,
      openSettingsScreen,
      closeSettingsScreen,
      renderSettingsScreen,
      applyLocale,
      hasUnsavedPanelDrafts,
      submitSettingsSave,
      submitCodexSettingsSave,
      submitClaudeSettingsSave,
      submitWatchdogSettingsSave,
      submitDossierAutoSettingsSave,
      syncSettingsUpdateDot,
      renderUpdateCard,
      renderBoardDriftNotice,
      renderBoardConflictNotice,
      setDrawerOpen,
    };
  })();
`,
  );

  vm.createContext(ctx);
  vm.runInContext(instrumented, ctx);

  const api = ctx.__APT_TEST;
  api.serverCapabilities = new Set(defaultSettingsPayload().serverInfo.capabilities);
  api.loadedSettingsData = {
    settings: defaultSettingsPayload().settings,
    effective: defaultSettingsPayload().effective,
    scopeKey: '/repo/demo',
    coordinatorModelDisplayName: 'Gemini 4 Hydrogen (XHigh)',
    coordinatorModel: 'gemini-4-hydrogen-xhigh',
  };
  api.activeScopeKey = '/repo/demo';

  return {
    api,
    doc: docObj,
    getEl: (id) => docObj.getElementById(id),
    storageMap,
    storageWrites,
    nativeDialogs,
    fetchLog,
  };
}

test('Issue #83 static DOM, 4-tab container mapping/order, sticky tabs & CSS dark/light/tint-off symmetry', () => {
  const html = readLf(INDEX_HTML_PATH);
  const css = readLf(THEME_CSS_PATH);
  const appJs = readLf(APP_JS_PATH);

  // 1. HTML structure inside .settings-body
  const settingsStart = html.indexOf('<div class="settings-body">');
  const viewDStart = html.indexOf('<!-- ==================== VIEW D:', settingsStart);
  assert.ok(settingsStart > 0 && viewDStart > settingsStart);
  const settingsBodyHtml = html.slice(settingsStart, viewDStart);

  const installGuardIdx = settingsBodyHtml.indexOf('id="settings-install-guard-card"');
  const tabsIdx = settingsBodyHtml.indexOf('id="settings-tabs"');
  const scopeCardIdx = settingsBodyHtml.indexOf('class="pt-card settings-scope-card"');
  const panelModelsIdx = settingsBodyHtml.indexOf('id="settings-panel-models"');
  const panelEnginesIdx = settingsBodyHtml.indexOf('id="settings-panel-engines"');
  const panelAutomationIdx = settingsBodyHtml.indexOf('id="settings-panel-automation"');
  const panelGeneralIdx = settingsBodyHtml.indexOf('id="settings-panel-general"');

  assert.ok(
    installGuardIdx > 0 &&
      tabsIdx > installGuardIdx &&
      scopeCardIdx > tabsIdx &&
      panelModelsIdx > scopeCardIdx &&
      panelEnginesIdx > panelModelsIdx &&
      panelAutomationIdx > panelEnginesIdx &&
      panelGeneralIdx > panelAutomationIdx,
    'Pinned top cards (#settings-install-guard-card, #settings-tabs, .settings-scope-card) must sit outside and before the 4 tab panels in strict order',
  );

  for (const reqScopeId of [
    'lbl-settings-scope-kicker',
    'settings-scope-pill',
    'lbl-settings-scope-desc',
    'settings-scope-general-note',
  ]) {
    assert.ok(settingsBodyHtml.includes(`id="${reqScopeId}"`), `Missing scope element #${reqScopeId}`);
  }

  // Verify 4 tab buttons and their role/aria/dot contracts
  assert.match(settingsBodyHtml, /<div id="settings-tabs"[^>]*role="tablist"/);
  for (const [key, isDef] of [
    ['models', true],
    ['engines', false],
    ['automation', false],
    ['general', false],
  ]) {
    const btnRe = new RegExp(
      `<button[^>]*role="tab"[^>]*id="tab-settings-${key}"[^>]*data-settings-tab="${key}"[^>]*aria-selected="${isDef ? 'true' : 'false'}"[^>]*aria-controls="settings-panel-${key}"[^>]*tabindex="${isDef ? '0' : '-1'}"`,
    );
    assert.match(settingsBodyHtml, btnRe, `Tab button #tab-settings-${key} missing required ARIA/tabindex attrs`);
    assert.ok(settingsBodyHtml.includes(`id="lbl-tab-settings-${key}"`));
    assert.match(
      settingsBodyHtml,
      new RegExp(`<span id="dot-tab-settings-${key}" class="settings-tab-dot"[^>]*hidden`),
    );
  }

  // Verify panel slices and exact card membership + relative order
  const panelModelsHtml = settingsBodyHtml.slice(panelModelsIdx, panelEnginesIdx);
  const panelEnginesHtml = settingsBodyHtml.slice(panelEnginesIdx, panelAutomationIdx);
  const panelAutomationHtml = settingsBodyHtml.slice(panelAutomationIdx, panelGeneralIdx);
  const panelGeneralHtml = settingsBodyHtml.slice(panelGeneralIdx);

  assert.match(panelModelsHtml, /^id="settings-panel-models"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-settings-models"/);
  assert.equal(/\bhidden\b/.test(panelModelsHtml.slice(0, panelModelsHtml.indexOf('>'))), false);
  assert.ok(panelModelsHtml.includes('class="pt-card settings-card"'));

  assert.match(panelEnginesHtml, /^id="settings-panel-engines"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-settings-engines"[^>]*hidden/);
  assert.ok(panelEnginesHtml.includes('id="settings-claude-card"'));
  assert.ok(panelEnginesHtml.includes('id="settings-codex-card"'));

  assert.match(panelAutomationHtml, /^id="settings-panel-automation"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-settings-automation"[^>]*hidden/);
  assert.ok(panelAutomationHtml.includes('id="settings-watchdog-card"'));
  assert.ok(panelAutomationHtml.includes('id="settings-dossier-auto-card"'));

  assert.match(panelGeneralHtml, /^id="settings-panel-general"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-settings-general"[^>]*hidden/);
  assert.ok(panelGeneralHtml.includes('id="settings-ui-language-card"'));
  assert.ok(panelGeneralHtml.includes('id="settings-appearance-card"'));
  assert.ok(panelGeneralHtml.includes('id="settings-update-card"'));

  // Preserve historical source order invariant: codex < dossier-auto < ui-language < appearance < update
  const codexIdx = settingsBodyHtml.indexOf('id="settings-codex-card"');
  const dossierIdx = settingsBodyHtml.indexOf('id="settings-dossier-auto-card"');
  const uiLangIdx = settingsBodyHtml.indexOf('id="settings-ui-language-card"');
  const appIdx = settingsBodyHtml.indexOf('id="settings-appearance-card"');
  const updIdx = settingsBodyHtml.indexOf('id="settings-update-card"');
  assert.ok(
    codexIdx > 0 && dossierIdx > codexIdx && uiLangIdx > dossierIdx && appIdx > uiLangIdx && updIdx > appIdx,
    'HTML card order must remain codex < dossier-auto < ui-language < appearance < update',
  );

  // 3. CSS invariants: 19 infinite, 0 transition: all, 0 bare --pt-surface, 4-theme symmetry
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false);
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false);
  for (const sel of [
    '.settings-body {',
    '.settings-body > * {',
    '.settings-body::after {',
    '.settings-tabs {',
    '.settings-tab-btn {',
    '.settings-tab-btn.active {',
    '.settings-tab-dot.is-dirty {',
    '.settings-tab-dot.is-update {',
    '.settings-tab-dot.is-warn {',
    '.settings-tab-panel[hidden] {',
    '.settings-scope-general-note {',
    ':root[data-theme="light"] .settings-tabs {',
    ':root[data-theme="light"] .settings-tab-btn.active {',
    ':root[data-status-tint="off"] .settings-tab-btn.active {',
    ':root[data-theme="light"][data-status-tint="off"] .settings-tab-btn.active {',
    ':root[data-status-tint="off"] .settings-tab-dot.is-dirty {',
    ':root[data-theme="light"][data-status-tint="off"] .settings-tab-dot.is-dirty {',
    ':root[data-status-tint="off"] .settings-scope-general-note {',
    ':root[data-theme="light"][data-status-tint="off"] .settings-scope-general-note {',
    '.settings-tab-btn:focus-visible {',
  ]) {
    assert.ok(cssNoComments.includes(sel), `theme.css missing ${sel}`);
  }
  assert.match(
    cssNoComments,
    /\.settings-tabs\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*2;/,
  );
  assert.match(cssNoComments, /@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?\.settings-tabs\s*\{[\s\S]*?\.settings-tab-btn\s*\{/);
  assert.match(
    cssNoComments,
    /\.settings-body\s*\{[^}]*padding:\s*0\s+var\(--pt-inline\)\s+32px;/,
  );
  assert.match(
    cssNoComments,
    /#settings-tabs\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/,
  );

  // 4. app.js slice anchors & syntax & zero native dialogs / U+00B7 & strict LF on this test
  new vm.Script(appJs, { filename: 'app.js' });
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(appJs), false);
  const tintSliceStart = appJs.indexOf('  const STATUS_TINT_MODE_STORAGE_KEY =');
  const tintSliceEnd = appJs.indexOf('\n  function applyMotionPreference(', tintSliceStart);
  assert.ok(tintSliceStart > 0 && tintSliceEnd > tintSliceStart);
  assert.equal(appJs.slice(tintSliceStart, tintSliceEnd).includes('SETTINGS_TAB'), false);
  assert.ok(appJs.indexOf('\n  function renderBoardToast(', appJs.indexOf('function applyLocale(')) > 0);
  assert.equal(readFileSync(THIS_TEST_PATH, 'utf8').includes('\r\n'), false, 'Test file must be strict LF');
});

test('Issue #83 VM behavior: persisted/default tab recovery, throwing localStorage fallback, click & keyboard navigation (ArrowLeft/ArrowRight/Home/End), and 100% draft preservation across tab switches', () => {
  // A. Invalid / throwing localStorage falls back safely to 'models' and keeps in-memory switching working
  {
    const envThrow = createSettingsTabsDomHarness({ throwStorage: true });
    assert.equal(envThrow.api.normalizeSettingsTab('ENGINES'), 'engines');
    assert.equal(envThrow.api.normalizeSettingsTab('  general '), 'general');
    assert.equal(envThrow.api.normalizeSettingsTab('unknown'), 'models');
    assert.equal(envThrow.api.normalizeSettingsTab(null), 'models');
    assert.equal(envThrow.api.readSavedSettingsTab(), 'models');

    envThrow.api.openSettingsScreen();
    assert.equal(envThrow.api.activeSettingsTab, 'models');
    assert.equal(envThrow.getEl('settings-panel-models').hidden, false);
    assert.equal(envThrow.getEl('settings-panel-engines').hidden, true);

    envThrow.getEl('tab-settings-engines').click();
    assert.equal(envThrow.api.activeSettingsTab, 'engines');
    assert.equal(envThrow.getEl('settings-panel-engines').hidden, false);
    assert.equal(envThrow.getEl('settings-panel-models').hidden, true);

    // Close and reopen without localStorage: retains active in-memory tab
    envThrow.api.closeSettingsScreen();
    envThrow.api.openSettingsScreen();
    assert.equal(envThrow.api.activeSettingsTab, 'engines');
    assert.equal(envThrow.getEl('settings-panel-engines').hidden, false);
  }

  // A2. Invalid / corrupt persisted localStorage value (e.g. 'foo') falls back safely to 'models', and bindSettingsTabsEvents() is idempotent
  {
    const envInvalid = createSettingsTabsDomHarness({
      initialStorage: { 'apt.settingsActiveTab': 'foo' },
    });
    assert.equal(envInvalid.api.readSavedSettingsTab(), 'models');
    assert.equal(envInvalid.api.activeSettingsTab, 'models');
    assert.equal(envInvalid.api.bindSettingsTabsEvents(), false);
  }

  // B. Persisted localStorage recovery + click/keyboard navigation + draft DOM preservation
  const env = createSettingsTabsDomHarness({
    initialStorage: { 'apt.settingsActiveTab': 'automation' },
  });
  assert.equal(env.api.activeSettingsTab, 'automation');

  env.api.openSettingsScreen();
  assert.equal(env.api.activeSettingsTab, 'automation');
  assert.equal(env.getEl('tab-settings-automation').classList.contains('active'), true);
  assert.equal(env.getEl('tab-settings-automation').getAttribute('aria-selected'), 'true');
  assert.equal(env.getEl('tab-settings-automation').getAttribute('tabindex'), '0');
  assert.equal(env.getEl('tab-settings-models').getAttribute('aria-selected'), 'false');
  assert.equal(env.getEl('tab-settings-models').getAttribute('tabindex'), '-1');
  assert.equal(env.getEl('settings-panel-automation').hidden, false);
  assert.equal(env.getEl('settings-panel-models').hidden, true);

  // Keyboard navigation: End -> general, ArrowRight wraps -> models, ArrowLeft wraps -> general, Home -> models
  env.getEl('tab-settings-automation').focus();
  env.getEl('tab-settings-automation').dispatchEvent({ type: 'keydown', key: 'End', bubbles: true });
  assert.equal(env.api.activeSettingsTab, 'general');
  assert.equal(env.doc.activeElement, env.getEl('tab-settings-general'));
  assert.equal(env.storageMap.get('apt.settingsActiveTab'), 'general');

  env.getEl('tab-settings-general').dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true });
  assert.equal(env.api.activeSettingsTab, 'models');
  assert.equal(env.doc.activeElement, env.getEl('tab-settings-models'));

  env.getEl('tab-settings-models').dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true });
  assert.equal(env.api.activeSettingsTab, 'general');
  assert.equal(env.doc.activeElement, env.getEl('tab-settings-general'));

  // Modifier keys must NOT switch tabs
  env.getEl('tab-settings-general').dispatchEvent({
    type: 'keydown',
    key: 'ArrowLeft',
    ctrlKey: true,
    bubbles: true,
  });
  assert.equal(env.api.activeSettingsTab, 'general');

  env.getEl('tab-settings-general').dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true });
  assert.equal(env.api.activeSettingsTab, 'models');
  assert.equal(env.doc.activeElement, env.getEl('tab-settings-models'));

  // Capture DOM node identities & edit unsaved drafts across Models, Engines, and Automation tabs
  const wtSelect = env.getEl('set-worktree-model');
  const codexBinInput = env.getEl('set-codex-binary');
  const claudeBinInput = env.getEl('set-claude-binary');
  const wdIntervalInput = env.getEl('set-wd-interval');
  const dossierCooldownInput = env.getEl('set-dossier-auto-cooldown');

  wtSelect.value = 'claude-opus-4-6-thinking';
  wtSelect.dispatchEvent({ type: 'change', bubbles: true });

  env.getEl('tab-settings-engines').click();
  codexBinInput.value = '/custom/bin/codex';
  codexBinInput.dispatchEvent({ type: 'input', bubbles: true });
  claudeBinInput.value = '/custom/bin/claude';
  claudeBinInput.dispatchEvent({ type: 'input', bubbles: true });

  env.getEl('tab-settings-automation').click();
  wdIntervalInput.value = '90';
  wdIntervalInput.dispatchEvent({ type: 'input', bubbles: true });
  dossierCooldownInput.value = '17';
  dossierCooldownInput.dispatchEvent({ type: 'input', bubbles: true });

  // Switch to General tab and back through all tabs: ZERO DOM recreation and 100% draft preservation
  env.getEl('tab-settings-general').click();
  assert.equal(env.getEl('settings-panel-general').hidden, false);

  env.getEl('tab-settings-models').click();
  assert.equal(env.getEl('set-worktree-model'), wtSelect);
  assert.equal(wtSelect.value, 'claude-opus-4-6-thinking');
  assert.equal(env.api.settingsDirtyByUser, true);

  env.getEl('tab-settings-engines').click();
  assert.equal(env.getEl('set-codex-binary'), codexBinInput);
  assert.equal(env.getEl('set-claude-binary'), claudeBinInput);
  assert.equal(codexBinInput.value, '/custom/bin/codex');
  assert.equal(claudeBinInput.value, '/custom/bin/claude');
  assert.equal(env.api.codexDirtyByUser, true);
  assert.equal(env.api.claudeDirtyByUser, true);

  env.getEl('tab-settings-automation').click();
  assert.equal(env.getEl('set-wd-interval'), wdIntervalInput);
  assert.equal(env.getEl('set-dossier-auto-cooldown'), dossierCooldownInput);
  assert.equal(wdIntervalInput.value, '90');
  assert.equal(dossierCooldownInput.value, '17');
  assert.equal(env.api.wdDirtyByUser, true);
  assert.equal(env.api.dossierAutoDirtyByUser, true);

  // Close Settings discards unsaved dirty flags & hides dirty dots; reopening via gear icon restores last visited tab ('automation')
  assert.equal(env.api.hasUnsavedPanelDrafts(), true);
  env.api.closeSettingsScreen();
  assert.equal(env.api.settingsScreenOpen, false);
  assert.equal(env.api.settingsDirtyByUser, false);
  assert.equal(env.api.codexDirtyByUser, false);
  assert.equal(env.api.claudeDirtyByUser, false);
  assert.equal(env.api.wdDirtyByUser, false);
  assert.equal(env.api.dossierAutoDirtyByUser, false);
  assert.equal(env.api.hasUnsavedPanelDrafts(), false);
  assert.equal(env.getEl('dot-tab-settings-models').hidden, true);
  assert.equal(env.getEl('dot-tab-settings-engines').hidden, true);
  assert.equal(env.getEl('dot-tab-settings-automation').hidden, true);
  env.api.openSettingsScreen();
  assert.equal(env.api.activeSettingsTab, 'automation');
  assert.equal(env.getEl('settings-panel-automation').hidden, false);
  assert.equal(env.nativeDialogs.length, 0);
});

test('Issue #83 deep-link entry points (5 triggers, persist:false preservation) and MouseEvent safety on #btn-settings', () => {
  const env = createSettingsTabsDomHarness({
    initialStorage: { 'apt.settingsActiveTab': 'automation' },
  });

  // 1. #btn-settings clicked with a MouseEvent payload (even carrying bogus tab: 'general') must NOT treat MouseEvent as opts and opens persisted 'automation' tab
  const btnSettings = env.getEl('btn-settings');
  btnSettings.dispatchEvent({
    type: 'click',
    target: btnSettings,
    tab: 'general',
    clientX: 300,
    clientY: 16,
    bubbles: true,
  });
  assert.equal(env.api.settingsScreenOpen, true);
  assert.equal(env.api.activeSettingsTab, 'automation');
  assert.equal(env.getEl('settings-panel-automation').hidden, false);
  assert.equal(env.storageMap.get('apt.settingsActiveTab'), 'automation');

  // 2. #btn-f-claude-settings closes drawer, switches to 'engines' without overwriting saved tab, scrolls #settings-claude-card
  env.api.closeSettingsScreen();
  env.api.setDrawerOpen(true);
  assert.equal(env.getEl('dispatch-drawer').classList.contains('open'), true);
  env.getEl('btn-f-claude-settings').click();
  assert.equal(env.getEl('dispatch-drawer').classList.contains('open'), false);
  assert.equal(env.api.settingsScreenOpen, true);
  assert.equal(env.api.activeSettingsTab, 'engines');
  assert.equal(env.getEl('settings-panel-engines').hidden, false);
  assert.equal(env.getEl('settings-claude-card').scrolledIntoView, 1);
  assert.equal(env.storageMap.get('apt.settingsActiveTab'), 'automation');

  // 3. #btn-f-codex-settings closes drawer, switches to 'engines' without overwriting saved tab, scrolls #settings-codex-card
  env.api.closeSettingsScreen();
  env.api.setDrawerOpen(true);
  env.getEl('btn-f-codex-settings').click();
  assert.equal(env.getEl('dispatch-drawer').classList.contains('open'), false);
  assert.equal(env.api.settingsScreenOpen, true);
  assert.equal(env.api.activeSettingsTab, 'engines');
  assert.equal(env.getEl('settings-panel-engines').hidden, false);
  assert.equal(env.getEl('settings-codex-card').scrolledIntoView, 1);
  assert.equal(env.storageMap.get('apt.settingsActiveTab'), 'automation');

  // 4. #btn-board-conflict-settings opens Settings and scrolls pinned #settings-install-guard-card into view
  env.api.closeSettingsScreen();
  env.api.lastServerInfoSnapshot = {
    installGuard: {
      status: 'dual_install',
      hasConflict: true,
      severity: 'critical',
      installs: [
        { dirName: 'apt', dirPath: '/plugins/apt', isCurrent: true, enabled: true },
        { dirName: 'legacy', dirPath: '/plugins/legacy', isCurrent: false, enabled: true, removeCommand: "rm -rf -- '/plugins/legacy'" },
      ],
      conflicts: [{ dirPath: '/plugins/legacy', enabled: true }],
    },
  };
  env.api.renderBoardConflictNotice();
  env.getEl('btn-board-conflict-settings').click();
  assert.equal(env.api.settingsScreenOpen, true);
  assert.equal(env.getEl('settings-install-guard-card').hidden, false);
  assert.equal(env.getEl('settings-install-guard-card').scrolledIntoView, 1);

  // 5. #btn-board-drift-details switches to 'general' without overwriting saved 'models' tab and scrolls #settings-update-card strictly once
  env.api.closeSettingsScreen();
  env.api.setActiveSettingsTab('models', { persist: true });
  env.api.backendVersionMismatch = {
    kind: 'stale_frontend',
    startedVersion: '2.8.0-rc.1',
    diskVersion: '2.8.0-rc.2',
  };
  env.api.renderBoardDriftNotice();
  env.getEl('btn-board-drift-details').click();
  assert.equal(env.api.settingsScreenOpen, true);
  assert.equal(env.api.activeSettingsTab, 'general');
  assert.equal(env.getEl('settings-panel-general').hidden, false);
  assert.equal(env.getEl('settings-update-card').scrolledIntoView, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(env.getEl('settings-update-card').scrollIntoViewCalls[0])),
    {
      block: 'end',
      behavior: 'smooth',
    },
  );
  assert.equal(env.storageMap.get('apt.settingsActiveTab'), 'models');
  env.api.closeSettingsScreen();
  btnSettings.click();
  assert.equal(env.api.activeSettingsTab, 'models');
});

test('Issue #83 tab dirty/update/drift indicators, 5-card hasUnsavedPanelDrafts, general project-scope note & trilingual applyLocale sync', async () => {
  const env = createSettingsTabsDomHarness();
  env.api.openSettingsScreen();
  const getDot = (key) => env.getEl(`dot-tab-settings-${key}`);
  const getTabBtn = (key) => env.getEl(`tab-settings-${key}`);

  // Initially all dots hidden and hasUnsavedPanelDrafts() === false
  for (const key of ['models', 'engines', 'automation', 'general']) {
    assert.equal(getDot(key).hidden, true, `Initial dot for ${key} must be hidden`);
  }
  assert.equal(env.api.hasUnsavedPanelDrafts(), false);

  // 1. Models card dirty -> dot-tab-settings-models .is-dirty & hasUnsavedPanelDrafts() === true -> save clears
  const wtSel = env.getEl('set-worktree-model');
  wtSel.value = 'claude-opus-4-6-thinking';
  wtSel.dispatchEvent({ type: 'change', bubbles: true });
  assert.equal(getDot('models').hidden, false);
  assert.equal(getDot('models').classList.contains('is-dirty'), true);
  assert.equal(getDot('engines').hidden, true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), true);
  assert.match(getTabBtn('models').getAttribute('aria-label'), /Unsaved changes/);
  await env.api.submitSettingsSave(false);
  assert.equal(getDot('models').hidden, true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), false);

  // 2. Codex input dirty -> dot-tab-settings-engines .is-dirty & hasUnsavedPanelDrafts() === true -> save clears
  env.getEl('set-codex-binary').value = '/tmp/codex';
  env.getEl('set-codex-binary').dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(getDot('engines').hidden, false);
  assert.equal(getDot('engines').classList.contains('is-dirty'), true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), true);
  await env.api.submitCodexSettingsSave(false);
  assert.equal(getDot('engines').hidden, true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), false);

  // 3. Claude input dirty -> dot-tab-settings-engines .is-dirty & hasUnsavedPanelDrafts() === true -> save clears
  env.getEl('set-claude-binary').value = '/tmp/claude';
  env.getEl('set-claude-binary').dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(getDot('engines').hidden, false);
  assert.equal(getDot('engines').classList.contains('is-dirty'), true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), true);
  await env.api.submitClaudeSettingsSave(false);
  assert.equal(getDot('engines').hidden, true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), false);

  // 4. Watchdog input dirty -> dot-tab-settings-automation .is-dirty & hasUnsavedPanelDrafts() === true -> save clears
  env.getEl('set-wd-interval').value = '60';
  env.getEl('set-wd-interval').dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(getDot('automation').hidden, false);
  assert.equal(getDot('automation').classList.contains('is-dirty'), true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), true);
  await env.api.submitWatchdogSettingsSave(false);
  assert.equal(getDot('automation').hidden, true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), false);

  // 5. Dossier Auto cooldown dirty -> dot-tab-settings-automation .is-dirty & hasUnsavedPanelDrafts() === true -> save clears
  env.getEl('set-dossier-auto-cooldown').value = '12';
  env.getEl('set-dossier-auto-cooldown').dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(getDot('automation').hidden, false);
  assert.equal(getDot('automation').classList.contains('is-dirty'), true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), true);
  await env.api.submitDossierAutoSettingsSave(false);
  assert.equal(getDot('automation').hidden, true);
  assert.equal(env.api.hasUnsavedPanelDrafts(), false);

  // 6. General Tab & topbar gear update/drift dots (unified is-warn > is-update priority, pure stale_frontend vs MCP drift distinction, equality short-circuit)
  const gearDot = env.getEl('settings-update-dot');
  env.api.pluginUpdateState = { hasUpdate: true, targetVersion: '2.9.0', channel: 'stable', isGitInstall: true };
  env.api.syncSettingsUpdateDot();
  assert.equal(getDot('general').hidden, false);
  assert.equal(getDot('general').classList.contains('is-update'), true);
  assert.equal(getDot('general').classList.contains('is-warn'), false);
  assert.equal(getDot('general').classList.contains('is-dirty'), false);
  assert.equal(gearDot.hidden, false);
  assert.equal(gearDot.classList.contains('is-warn'), false);
  assert.match(getTabBtn('general').getAttribute('aria-label'), /2\.9\.0/);

  // Pure stale_frontend (no MCP drift) while hasUpdate is also true -> BOTH dots show .is-warn (reload wins over update), and aria-label says Reload required (not MCP)
  env.api.backendVersionMismatch = {
    kind: 'stale_frontend',
    driftSource: 'frontend',
    startedVersion: '2.8.0-rc.1',
    diskVersion: '2.8.0-rc.2',
  };
  env.api.syncSettingsUpdateDot();
  assert.equal(getDot('general').hidden, false);
  assert.equal(getDot('general').classList.contains('is-warn'), true);
  assert.equal(getDot('general').classList.contains('is-update'), false);
  assert.equal(gearDot.hidden, false);
  assert.equal(gearDot.classList.contains('is-warn'), true);
  assert.match(getTabBtn('general').getAttribute('aria-label'), /Reload required/);
  assert.doesNotMatch(getTabBtn('general').getAttribute('aria-label'), /MCP/i);

  // MCP drift -> BOTH dots show .is-warn and aria-label reflects MCP drift
  env.api.backendVersionMismatch = {
    kind: 'stale_frontend',
    driftSource: 'mcp',
    mcpDrift: { drifted: true, staleCount: 1 },
  };
  env.api.syncSettingsUpdateDot();
  assert.equal(getDot('general').hidden, false);
  assert.equal(getDot('general').classList.contains('is-warn'), true);
  assert.equal(getDot('general').classList.contains('is-update'), false);
  assert.equal(gearDot.classList.contains('is-warn'), true);
  assert.match(getTabBtn('general').getAttribute('aria-label'), /MCP/i);

  // DOM equality short-circuit: repeated syncSettingsTabIndicators() with unchanged state skips redundant setAttribute writes
  {
    const generalBtn = getTabBtn('general');
    const modelsBtn = getTabBtn('models');
    const origGeneralSetAttr = generalBtn.setAttribute.bind(generalBtn);
    const origModelsSetAttr = modelsBtn.setAttribute.bind(modelsBtn);
    let setAttrCalls = 0;
    generalBtn.setAttribute = (...args) => {
      setAttrCalls += 1;
      return origGeneralSetAttr(...args);
    };
    modelsBtn.setAttribute = (...args) => {
      setAttrCalls += 1;
      return origModelsSetAttr(...args);
    };
    env.api.syncSettingsTabIndicators();
    assert.equal(setAttrCalls, 0);
    generalBtn.setAttribute = origGeneralSetAttr;
    modelsBtn.setAttribute = origModelsSetAttr;
  }

  env.api.pluginUpdateState = { hasUpdate: false, channel: 'stable', isGitInstall: true };
  env.api.backendVersionMismatch = null;
  env.api.pluginUpdateAppliedVersion = '2.9.0';
  env.api.syncSettingsUpdateDot();
  assert.equal(getDot('general').classList.contains('is-warn'), true);
  assert.equal(gearDot.classList.contains('is-warn'), true);

  env.api.pluginUpdateAppliedVersion = '';
  env.api.syncSettingsUpdateDot();
  assert.equal(getDot('general').hidden, true);
  assert.equal(gearDot.hidden, true);

  // 7. Project scope light note on General tab (hidden on Models/Engines/Automation & Global scope)
  env.getEl('btn-scope-project').click();
  assert.equal(env.api.settingsScope, 'project');
  env.getEl('tab-settings-models').click();
  assert.equal(env.getEl('settings-scope-general-note').hidden, true);
  env.getEl('tab-settings-engines').click();
  assert.equal(env.getEl('settings-scope-general-note').hidden, true);
  env.getEl('tab-settings-automation').click();
  assert.equal(env.getEl('settings-scope-general-note').hidden, true);

  env.getEl('tab-settings-general').click();
  assert.equal(env.getEl('settings-scope-general-note').hidden, false);
  assert.ok(env.getEl('settings-scope-general-note').textContent.length > 0);
  // Original scope card nodes preserved intact
  assert.ok(env.getEl('lbl-settings-scope-kicker').textContent.length > 0);
  assert.equal(env.getEl('settings-scope-pill').hidden, false);
  assert.ok(env.getEl('lbl-settings-scope-desc').textContent.length > 0);

  env.getEl('btn-scope-global').click();
  assert.equal(env.getEl('settings-scope-general-note').hidden, true);

  // 8. Trilingual I18N 1:1 symmetry & live applyLocale() updates tab labels, dot a11y, and project-scope note
  const enKeys = Object.keys(env.api.I18N.en).sort();
  assert.deepEqual(Object.keys(env.api.I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(env.api.I18N['zh-TW']).sort(), enKeys);
  const checkNoDot = (v) => {
    if (typeof v === 'string') assert.equal(v.includes('\u00b7'), false);
    else if (v && typeof v === 'object') Object.values(v).forEach(checkNoDot);
  };
  checkNoDot(env.api.I18N);

  env.getEl('btn-scope-project').click();
  env.getEl('set-worktree-model').value = 'claude-opus-4-6-thinking';
  env.getEl('set-worktree-model').dispatchEvent({ type: 'change', bubbles: true });
  env.api.backendVersionMismatch = { kind: 'stale_frontend', driftSource: 'mcp', mcpDrift: { drifted: true } };
  env.getEl('tab-settings-general').click();

  env.api.applyLocale('zh-CN');
  assert.equal(env.getEl('lbl-tab-settings-models').textContent, '模型');
  assert.equal(env.getEl('lbl-tab-settings-engines').textContent, '外部引擎');
  assert.equal(env.getEl('lbl-tab-settings-automation').textContent, '自动化');
  assert.equal(env.getEl('lbl-tab-settings-general').textContent, '通用');
  assert.equal(env.getEl('settings-tabs').getAttribute('aria-label'), '设置分类');
  assert.match(getTabBtn('models').getAttribute('aria-label'), /未保存改动/);
  assert.match(getTabBtn('general').getAttribute('aria-label'), /漂移/);
  assert.equal(env.getEl('settings-scope-general-note').textContent, '外观、语言与插件更新配置始终全局生效。');

  env.api.applyLocale('zh-TW');
  assert.equal(env.getEl('lbl-tab-settings-automation').textContent, '自動化');
  assert.equal(env.getEl('settings-tabs').getAttribute('aria-label'), '設定分類');
  assert.match(getTabBtn('models').getAttribute('aria-label'), /未儲存變更/);
  assert.match(getTabBtn('general').getAttribute('aria-label'), /漂移/);
  assert.equal(env.getEl('settings-scope-general-note').textContent, '外觀、語言與外掛更新設定始終全域生效。');

  env.api.applyLocale('en');
  assert.equal(env.getEl('lbl-tab-settings-automation').textContent, 'Automation');
  assert.equal(env.getEl('settings-tabs').getAttribute('aria-label'), 'Settings categories');
  assert.match(getTabBtn('models').getAttribute('aria-label'), /Unsaved changes/);
  assert.equal(
    env.getEl('settings-scope-general-note').textContent,
    'Appearance, language, and plugin update settings always apply globally.',
  );
  // Closing Settings discards open dirty state so hasUnsavedPanelDrafts() immediately drops to false
  assert.equal(env.api.hasUnsavedPanelDrafts(), true);
  env.api.closeSettingsScreen();
  assert.equal(env.api.hasUnsavedPanelDrafts(), false);
  assert.equal(getDot('models').hidden, true);
  assert.equal(env.nativeDialogs.length, 0);
});
