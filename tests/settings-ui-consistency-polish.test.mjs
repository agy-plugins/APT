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
const THIS_TEST_PATH = join(REPO_ROOT, 'tests', 'settings-ui-consistency-polish.test.mjs');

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

function extractBalancedFn(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `${fnName} must exist in app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Could not find body brace for ${fnName}`);
  let depth = 0;
  let inS = false;
  let inD = false;
  let inT = false;
  let inLc = false;
  let inBc = false;
  let esc = false;
  for (let i = bodyStart; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1] || '';
    if (inLc) {
      if (ch === '\n') inLc = false;
      continue;
    }
    if (inBc) {
      if (ch === '*' && next === '/') {
        inBc = false;
        i += 1;
      }
      continue;
    }
    if (esc) {
      esc = false;
      continue;
    }
    if ((inS || inD || inT) && ch === '\\') {
      esc = true;
      continue;
    }
    if (!inS && !inD && !inT) {
      if (ch === '/' && next === '/') {
        inLc = true;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBc = true;
        i += 1;
        continue;
      }
    }
    if (!inD && !inT && ch === "'") {
      inS = !inS;
      continue;
    }
    if (!inS && !inT && ch === '"') {
      inD = !inD;
      continue;
    }
    if (!inS && !inD && ch === '`') {
      inT = !inT;
      continue;
    }
    if (inS || inD || inT) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${fnName}`);
}

function createSettingsUiHarness({ onFetch = null } = {}) {
  const html = readLf(INDEX_HTML_PATH);
  const appJs = readLf(APP_JS_PATH);

  const storageMap = new Map();
  const localStorageObj = {
    getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
    setItem: (k, v) => storageMap.set(String(k), String(v)),
    removeItem: (k) => storageMap.delete(String(k)),
  };

  const toAttrMap = (attrStr) => {
    const attrs = new Map();
    const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      const k = m[1];
      if (!k) continue;
      attrs.set(k, decodeHtmlAttr(m[2] ?? m[3] ?? m[4] ?? ''));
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
      if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!newNode) return newNode;
      if (!refNode) return this.appendChild(newNode);
      if (newNode.parentNode && typeof newNode.parentNode.removeChild === 'function') {
        newNode.parentNode.removeChild(newNode);
      }
      const idx = this.children.indexOf(refNode);
      newNode.parentNode = this;
      if (idx === -1) this.children.push(newNode);
      else this.children.splice(idx, 0, newNode);
      return newNode;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      if (child && child.parentNode === this) child.parentNode = null;
      return child;
    }
    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
        this.parentNode.removeChild(this);
      }
    }
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => typeof c.contains === 'function' && c.contains(target));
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
      return this.children.map((c) => (c.nodeType === 3 ? c._text : c.textContent)).join('');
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
      this.appendChild(parseFragmentFn(this._rawInnerHtml, this._ownerDoc));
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
    scrollIntoView() {}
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
    createTextNode(text) {
      return new MockText(text, this);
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

  const serverCaps = [
    'compact_state_payload',
    'watchdog_patrol',
    'codex_engine',
    'claude_engine',
    'claude_ssh_transport',
    'claude_ssh_remote_mirror',
    'claude_ssh_mirror_filters',
    'claude_ssh_mirror_content_scan_toggle',
    'claude_ssh_remote_mirror_write',
    'task_dossier_background_refresh',
    'task_dossier_review_approval',
    'dual_install_guard',
    'ui_language_setting',
    'update_status',
    'update_check',
    'update_apply',
    'hot_reload_mcp',
  ];

  const makePayload = () => ({
    ok: true,
    locale: 'zh-CN',
    scopeKey: '/repo/demo',
    settings: {
      defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
      claude: {
        binaryPath: '',
        transport: 'ssh',
        worktreePermissionMode: 'bypassPermissions',
        ssh: {
          mode: 'remote_mirror',
          host: 'work-vm',
          mirrorRoot: '~/.apt-mirrors',
          mirrorWriteMode: 'off',
        },
      },
      projects: {
        '/repo/demo': { claude: { ssh: {} } },
      },
    },
    effective: {
      scopeKey: '/repo/demo',
      scopeLabel: 'demo',
      projectName: 'demo',
      worktreeModel: 'inherit',
      readOnlyModel: 'inherit',
      reviewModel: 'inherit',
      global: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
      project: {},
      claude: {
        binaryPath: '',
        transport: 'ssh',
        worktreePermissionMode: 'bypassPermissions',
        defaultModel: '',
        defaultEffort: '',
        ssh: {
          mode: 'remote_mirror',
          host: 'work-vm',
          mirrorRoot: '~/.apt-mirrors',
          mirrorWriteMode: 'off',
          mirrorContentSecretScanMode: 'strict',
        },
        global: {
          binaryPath: '',
          transport: 'ssh',
          worktreePermissionMode: 'bypassPermissions',
          defaultModel: '',
          defaultEffort: '',
          ssh: {
            mode: 'remote_mirror',
            host: 'work-vm',
            mirrorRoot: '~/.apt-mirrors',
            mirrorWriteMode: 'off',
            mirrorContentSecretScanMode: 'strict',
          },
        },
        project: { ssh: {} },
      },
    },
    serverInfo: { apiRevision: 38, capabilities: serverCaps },
  });

  const fetchLog = [];
  let statePayload = makePayload();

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
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    alert: () => {},
    confirm: () => false,
    prompt: () => null,
    fetch: async (url, init = {}) => {
      const u = String(url);
      let bodyJson = null;
      if (typeof init?.body === 'string' && init.body.trim()) {
        try {
          bodyJson = JSON.parse(init.body);
        } catch {
          bodyJson = null;
        }
      }
      fetchLog.push({ url: u, method: init?.method || 'GET', body: bodyJson });
      let reply = null;
      if (typeof onFetch === 'function') {
        reply = await onFetch(u, init, bodyJson, statePayload);
      }
      if (!reply) {
        if (u.startsWith('/api/settings_save') && bodyJson?.section === 'claude') {
          const sc = bodyJson.scope === 'project' ? 'project' : 'global';
          const cPatch = bodyJson.claude || {};
          const sshPatch = cPatch.ssh || {};
          if (sc === 'global') {
            statePayload.effective.claude.global.transport = cPatch.transport || 'local';
            statePayload.effective.claude.global.worktreePermissionMode =
              cPatch.worktreePermissionMode || 'bypassPermissions';
            statePayload.effective.claude.global.ssh = {
              ...statePayload.effective.claude.global.ssh,
              ...sshPatch,
            };
            statePayload.effective.claude.transport = statePayload.effective.claude.global.transport;
            statePayload.effective.claude.worktreePermissionMode =
              statePayload.effective.claude.global.worktreePermissionMode;
            statePayload.effective.claude.ssh = { ...statePayload.effective.claude.global.ssh };
          } else {
            const pSsh = { ...(statePayload.effective.claude.project.ssh || {}), ...sshPatch };
            for (const [k, v] of Object.entries(pSsh)) {
              if (v === null || v === 'inherit' || v === '') delete pSsh[k];
            }
            statePayload.effective.claude.project = {
              ...(cPatch.transport && cPatch.transport !== 'inherit' ? { transport: cPatch.transport } : {}),
              ...(cPatch.worktreePermissionMode ? { worktreePermissionMode: cPatch.worktreePermissionMode } : {}),
              ssh: pSsh,
            };
            statePayload.effective.claude.transport =
              statePayload.effective.claude.project.transport || statePayload.effective.claude.global.transport;
            statePayload.effective.claude.worktreePermissionMode =
              statePayload.effective.claude.project.worktreePermissionMode ||
              statePayload.effective.claude.global.worktreePermissionMode;
            statePayload.effective.claude.ssh = {
              ...statePayload.effective.claude.global.ssh,
              ...pSsh,
            };
          }
          reply = statePayload;
        } else if (u.startsWith('/api/settings')) {
          reply = statePayload;
        } else if (u.startsWith('/api/models')) {
          reply = { ok: true, models: [], serverInfo: statePayload.serverInfo };
        } else {
          reply = { ok: true, threads: [], decisions: [], tasks: [], serverInfo: statePayload.serverInfo };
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
    getComputedStyle: ctx.getComputedStyle,
    matchMedia: ctx.matchMedia,
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  ctx.globalThis = ctx;

  const instrumented = appJs.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `
    globalThis.__APT_POLISH = {
      get curLocale() { return curLocale; },
      get settingsScope() { return settingsScope; },
      set settingsScope(v) { settingsScope = v; },
      get activeScopeKey() { return activeScopeKey; },
      set activeScopeKey(v) { activeScopeKey = v; },
      get loadedSettingsData() { return loadedSettingsData; },
      set loadedSettingsData(v) { loadedSettingsData = v; },
      get settingsScreenOpen() { return settingsScreenOpen; },
      set settingsScreenOpen(v) { settingsScreenOpen = Boolean(v); },
      get serverCapabilities() { return serverCapabilities; },
      set serverCapabilities(v) { serverCapabilities = v; },
      get claudeDirtyByUser() { return claudeDirtyByUser; },
      set claudeDirtyByUser(v) { claudeDirtyByUser = Boolean(v); },
      get claudeSaving() { return claudeSaving; },
      set claudeSaving(v) { claudeSaving = Boolean(v); },
      get claudeDraftTransport() { return claudeDraftTransport; },
      set claudeDraftTransport(v) { claudeDraftTransport = v; },
      get claudeDraftSshMode() { return claudeDraftSshMode; },
      set claudeDraftSshMode(v) { claudeDraftSshMode = v; },
      get claudeDraftSshMirrorWriteMode() { return claudeDraftSshMirrorWriteMode; },
      set claudeDraftSshMirrorWriteMode(v) { claudeDraftSshMirrorWriteMode = v; },
      get claudeDraftPermMode() { return claudeDraftPermMode; },
      set claudeDraftPermMode(v) { claudeDraftPermMode = v; },
      I18N,
      L,
      applyLocale,
      openSettingsScreen,
      renderSettingsScreen,
      renderClaudeSettingsCard,
      syncClaudeSshMirrorWriteControls,
      syncClaudePermButtons,
      submitClaudeSettingsSave,
      syncSettingsTabIndicators,
      setActiveSettingsTab,
    };
  })();
`,
  );

  vm.createContext(ctx);
  vm.runInContext(instrumented, ctx);

  const api = ctx.__APT_POLISH;
  api.serverCapabilities = new Set(serverCaps);
  api.activeScopeKey = '/repo/demo';
  api.loadedSettingsData = statePayload;
  api.applyLocale('zh-CN');

  return { api, doc: docObj, getEl: (id) => docObj.getElementById(id), fetchLog };
}

test('Static UI consistency contracts: sticky #settings-tabs mask, scroll-padding-top, #82 segmented capsule, flat ssh sections, pure slider .pt-switch & 4-theme parity', () => {
  const html = readLf(INDEX_HTML_PATH);
  const css = readLf(THEME_CSS_PATH);
  const appJs = readLf(APP_JS_PATH);
  const selfSrc = readFileSync(THIS_TEST_PATH, 'utf8');

  assert.equal(selfSrc.includes('\r'), false, 'New test file must use strict LF');
  for (const [label, src] of [
    ['index.html', html],
    ['theme.css', css],
    ['app.js', appJs],
    ['settings-ui-consistency-polish.test.mjs', selfSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must contain zero U+00B7 middle-dot`);
  }

  new vm.Script(appJs, { filename: 'app.js' });
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(appJs), false);

  const cssStripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssStripped.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssStripped), false);
  assert.equal(/--pt-surface\b(?!-)/.test(cssStripped), false);

  // 1. Sticky zero-gap #settings-tabs mask, zero .settings-body top padding & scroll-padding-top
  assert.match(
    cssStripped,
    /\.settings-body\s*\{[^}]*padding:\s*0\s+var\(--pt-inline\)\s+32px;[^}]*scroll-padding-top:\s*56px;/,
  );
  const responsiveSettingsBodyMatch = cssStripped.match(
    /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.settings-body[^{]*\{([^}]*)\}/,
  );
  assert.ok(responsiveSettingsBodyMatch, 'Missing 760px responsive .settings-body rule');
  assert.equal(/padding-top\s*:/.test(responsiveSettingsBodyMatch[1]), false);
  assert.match(
    cssStripped,
    /#settings-install-guard-card:not\(\[hidden\]\)\s*\{\s*margin-top:\s*10px;\s*\}/,
  );
  assert.match(
    cssStripped,
    /#settings-tabs\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*5;[^}]*isolation:\s*isolate;[^}]*padding:\s*10px 4px 11px;[^}]*border:\s*0;[^}]*border-radius:\s*0;[^}]*background:\s*transparent;/,
  );
  assert.match(
    cssStripped,
    /#settings-tabs::before\s*\{[^}]*position:\s*absolute;[^}]*top:\s*-1px;[^}]*bottom:\s*0;[^}]*left:\s*-100vw;[^}]*right:\s*-100vw;[^}]*background:\s*var\(--pt-bg\);[^}]*border-bottom:\s*1px solid var\(--pt-line\);[^}]*box-shadow:\s*0 6px 10px -6px rgba\(0,\s*0,\s*0,[^}]*z-index:\s*-2;/,
  );
  assert.equal(
    /#settings-install-guard-card:not\(\[hidden\]\)\s*\+\s*#settings-tabs::before/.test(cssStripped),
    false,
    'Legacy + #settings-tabs::before offset hack must stay removed when top: 0 is flush',
  );
  assert.match(
    cssStripped,
    /#settings-tabs::after\s*\{[^}]*inset:\s*6px 0 7px;[^}]*border-radius:\s*var\(--pt-r-md\);[^}]*z-index:\s*-1;/,
  );
  assert.match(
    cssStripped,
    /@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?#settings-tabs\s*\{\s*padding:\s*8px 3px 9px;\s*gap:\s*2px;\s*\}[\s\S]*?#settings-tabs::after\s*\{\s*inset:\s*5px 0 6px;\s*\}/,
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\s*#settings-tabs\s*\{[^}]*background:\s*transparent;[^}]*border:\s*0;/,
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\s*#settings-tabs::before\s*\{[^}]*background:\s*var\(--pt-bg\);[^}]*border-bottom-color:\s*var\(--pt-line\);[^}]*box-shadow:\s*0 6px 10px -6px rgba\(15,\s*23,\s*42,/,
  );
  assert.match(cssStripped, /:root\[data-theme="light"\]\s*#settings-tabs::after\s*\{/);
  assert.match(cssStripped, /:root\[data-status-tint="off"\]\s*#settings-tabs::after\s*\{/);
  assert.match(cssStripped, /:root\[data-theme="light"\]\[data-status-tint="off"\]\s*#settings-tabs::after\s*\{/);

  // 2. #82 segmented capsule, header alignment, .settings-sublabel & flat .claude-ssh-section
  assert.equal(html.includes('claude-ssh-content-scan-hdr'), false, 'Misspelled claude-ssh-content-scan-hdr must be removed');
  assert.match(
    html,
    /id="claude-ssh-mirror-write-field"[\s\S]*?<div class="claude-ssh-filter-head">[\s\S]*?id="lbl-set-claude-ssh-mirror-write"[\s\S]*?id="val-claude-ssh-mirror-write-badge"/,
  );
  for (const id of [
    'set-claude-ssh-mirror-write-seg',
    'btn-claude-ssh-mirror-write-inherit',
    'btn-claude-ssh-mirror-write-off',
    'btn-claude-ssh-mirror-write-review',
    'btn-claude-ssh-mirror-write-auto',
    'set-claude-ssh-mirror-write',
    'opt-claude-ssh-mirror-write-inherit',
    'claude-perm-field',
    'val-claude-perm-override-badge',
    'note-claude-perm-override',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
  }
  assert.match(
    html,
    /<select id="set-claude-ssh-mirror-write"[^>]*class="sr-only"[^>]*hidden[^>]*aria-hidden="true"/,
  );
  assert.match(cssStripped, /\.settings-sublabel,\s*\.field label\.settings-sublabel\s*\{/);
  assert.match(cssStripped, /\.claude-ssh-section\s*\{[^}]*border:\s*0;[^}]*border-top:\s*1px solid var\(--pt-line\);[^}]*background:\s*transparent;/);
  assert.match(cssStripped, /\.claude-ssh-section\s+\.field\s*\{[^}]*margin-bottom:\s*0;/);
  assert.match(cssStripped, /\.claude-ssh-mirror-write-seg\s*\{/);
  assert.match(
    cssStripped,
    /@media\s*\(max-width:\s*440px\)\s*and\s*\(min-width:\s*361px\)\s*\{[\s\S]*?#set-claude-ssh-mirror-write-seg\.is-four-cols\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/,
  );
  assert.equal(
    /(?:claude-ssh-mirror-write-seg|set-claude-ssh-mirror-write-seg)[^}]*:nth-child\(4\)/.test(cssStripped),
    false,
    '#set-claude-ssh-mirror-write-seg must not match :nth-child(4) which misfires when inherit button is [hidden]',
  );

  // 3. Pure slider .pt-switch (36x20 track, 16px thumb, translateX(16px), hidden .pt-switch-label) & WCAG light track/hover contrast
  assert.match(cssStripped, /\.pt-switch\s*\{[^}]*width:\s*36px;[^}]*height:\s*20px;/);
  assert.match(cssStripped, /\.pt-switch-track\s*\{[^}]*width:\s*36px;[^}]*height:\s*20px;/);
  assert.match(
    cssStripped,
    /\.pt-switch-thumb\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;[^}]*0 0 0 1px rgba\(15,\s*23,\s*42,\s*0\.14\)/,
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\s*\.pt-switch:not\(\.is-on\):not\(\[aria-checked="true"\]\)\s+\.pt-switch-track\s*\{[^}]*color-mix\(in srgb,\s*var\(--pt-fg\)\s*38%,\s*transparent\)[^}]*color-mix\(in srgb,\s*var\(--pt-fg\)\s*52%,\s*transparent\)/,
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\s*\.pt-switch:not\(\.is-on\):not\(\[aria-checked="true"\]\)\s+\.pt-switch-thumb\s*\{[^}]*0 0 0 1px rgba\(15,\s*23,\s*42,\s*0\.28\)/,
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\s*\.pt-switch:not\(\.is-on\):not\(\[aria-checked="true"\]\):hover:not\(:disabled\)\s+\.pt-switch-track\s*\{[^}]*color-mix\(in srgb,\s*var\(--pt-fg\)\s*46%,\s*transparent\)/,
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s*\.pt-switch:not\(\.is-on\):not\(\[aria-checked="true"\]\)\s+\.pt-switch-track\s*\{[^}]*color-mix\(in srgb,\s*var\(--pt-fg\)\s*38%,\s*transparent\)[^}]*color-mix\(in srgb,\s*var\(--pt-fg\)\s*52%,\s*transparent\)/,
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s*\.pt-switch:not\(\.is-on\):not\(\[aria-checked="true"\]\)\s+\.pt-switch-thumb\s*\{[^}]*0 0 0 1px rgba\(15,\s*23,\s*42,\s*0\.28\)/,
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s*\.pt-switch:not\(\.is-on\):not\(\[aria-checked="true"\]\):hover:not\(:disabled\)\s+\.pt-switch-track\s*\{[^}]*color-mix\(in srgb,\s*var\(--pt-fg\)\s*46%,\s*transparent\)/,
  );
  assert.equal(
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s*\.pt-switch(?::hover|\s+\.pt-switch-track)/.test(cssStripped),
    false,
    'light + data-status-tint="off" off-state .pt-switch rules must explicitly exclude .is-on and [aria-checked="true"]',
  );
  assert.match(
    cssStripped,
    /:root\[data-theme="light"\]\[data-status-tint="off"\]\s*\.pt-switch\.is-on:hover:not\(:disabled\)\s+\.pt-switch-track/,
  );
  assert.equal(
    /typeof supportsClaudeSshRemoteMirrorWrite\s*(?:===\s*'function'\s*\?\s*supportsClaudeSshRemoteMirrorWrite\(\)\s*:\s*true|!==\s*'function')/.test(
      appJs,
    ),
    false,
    'All supportsClaudeSshRemoteMirrorWrite fallbacks must conservatively resolve false',
  );
  assert.match(
    cssStripped,
    /\.pt-switch\.is-on\s+\.pt-switch-thumb,\s*\.pt-switch\[aria-checked="true"\]\s+\.pt-switch-thumb\s*\{\s*transform:\s*translateX\(16px\);/,
  );
  assert.match(
    cssStripped,
    /\.pt-switch-label,\s*\.pt-switch-text\s*\{[^}]*position:\s*absolute;[^}]*width:\s*1px;[^}]*height:\s*1px;[^}]*overflow:\s*hidden;/,
  );

  // 4. Permission override CSS across 4 themes
  for (const sel of [
    '.claude-perm-seg.is-overridden',
    '.claude-perm-seg.is-overridden .seg-btn.is-effective-forced',
    '.claude-perm-override-note',
    ':root[data-theme="light"] .claude-perm-seg.is-overridden',
    ':root[data-theme="light"] .claude-perm-seg.is-overridden .seg-btn.is-effective-forced',
    ':root[data-status-tint="off"] .claude-perm-seg.is-overridden .seg-btn.is-effective-forced',
    ':root[data-theme="light"][data-status-tint="off"] .claude-perm-seg.is-overridden .seg-btn.is-effective-forced',
  ]) {
    assert.ok(cssStripped.includes(sel), `theme.css missing ${sel}`);
  }
  assert.match(
    cssStripped,
    /\.settings-model-group\s*\+\s*\.settings-model-group\s*\{[^}]*border-top:\s*1px solid var\(--pt-line\);/,
    'theme.css must define border-top divider for adjacent .settings-model-group blocks',
  );
  assert.match(
    html,
    /<div id="claude-ssh-section"[^>]*>[\s\S]*?<\/div>\s*<div id="claude-perm-field" class="field settings-model-group">[\s\S]*?<\/div>\s*<div class="field settings-model-group">\s*<div id="lbl-claude-defaults-grp"/,
    '#claude-perm-field and trailing Claude defaults block must both carry .settings-model-group so hiding #claude-perm-field keeps a single divider',
  );
  assert.match(cssStripped, /\[hidden\][\s\S]*?display:\s*none\s*!important;/);
  const sshSecBlock = cssStripped.match(/\.claude-ssh-section\s*\{[^}]*\}/)?.[0] || '';
  assert.equal(/border-bottom\s*:/.test(sshSecBlock), false, '.claude-ssh-section must not set border-bottom (avoid double divider when #claude-perm-field is hidden)');

  // 5. Trilingual I18N 1:1 parity & clean labels (no raw code suffixes in segmented labels)
  const i18nStart = appJs.indexOf('  const I18N = {');
  const i18nEnd = appJs.slice(i18nStart).match(/\r?\n  \};\r?\n/);
  const i18nObj = vm.runInNewContext(
    `${appJs.slice(i18nStart, i18nStart + i18nEnd.index + i18nEnd[0].length)}\nI18N;`,
  );
  const enKeys = Object.keys(i18nObj.en).sort();
  assert.deepEqual(Object.keys(i18nObj['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nObj['zh-TW']).sort(), enKeys);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    assert.equal(i18nObj[loc].claudeSshMirrorWriteOptReviewPatch.includes('review_patch'), false);
    assert.equal(i18nObj[loc].claudeSshMirrorWriteOptAutoApply.includes('auto_apply'), false);
    for (const k of [
      'claudePermOverrideBadgeReadonly',
      'claudePermOverrideBadgeMirrorReadonly',
      'claudePermOverrideBadgeWritableMirror',
      'claudePermOverrideNoteReadonly',
      'claudePermOverrideNoteWritableMirror',
      'claudeSshMirrorLockNoteWritable',
      'claudeSshMirrorWriteSegFollow',
      'claudeSshMirrorWriteModeNoteReview',
      'claudeSshMirrorWriteModeNoteAuto',
    ]) {
      assert.ok(typeof i18nObj[loc][k] === 'string' && i18nObj[loc][k].length > 0, `Missing ${loc}.${k}`);
    }
  }
});

test('VM behavior: #82 segmented capsule bidirectional sync, reset mirrorWriteMode, dynamic lock note & permission override state across 3 locales', async () => {
  const env = createSettingsUiHarness();
  env.api.openSettingsScreen({ tab: 'engines' });
  env.api.renderClaudeSettingsCard(true);

  const btnInherit = env.getEl('btn-claude-ssh-mirror-write-inherit');
  const btnOff = env.getEl('btn-claude-ssh-mirror-write-off');
  const btnReview = env.getEl('btn-claude-ssh-mirror-write-review');
  const btnAuto = env.getEl('btn-claude-ssh-mirror-write-auto');
  const hiddenSel = env.getEl('set-claude-ssh-mirror-write');
  const lockNote = env.getEl('claude-ssh-mirror-lock-note');
  const warnNote = env.getEl('warn-set-claude-ssh-mirror-write');
  const permField = env.getEl('claude-perm-field');
  const permSeg = env.getEl('set-claude-perm-seg');
  const permBadge = env.getEl('val-claude-perm-override-badge');
  const permNote = env.getEl('note-claude-perm-override');
  const btnPmAccept = env.getEl('btn-claude-pm-accept');

  // 1. Initial Global remote_mirror + mirrorWriteMode='off'
  assert.equal(btnInherit.hidden, true);
  assert.equal(env.getEl('set-claude-ssh-mirror-write-seg').classList.contains('is-four-cols'), false);
  assert.equal(btnOff.classList.contains('active'), true);
  assert.equal(btnOff.getAttribute('aria-pressed'), 'true');
  assert.equal(hiddenSel.value, 'off');
  assert.equal(warnNote.hidden, true);
  assert.match(lockNote.textContent, /禁止新建 Worktree/);
  assert.equal(lockNote.classList.contains('is-writable'), false);

  // Locked SSH mode (mirror_readonly): hide #claude-perm-field entirely (no gray/dashed buttons or override badge) while preserving claudeDraftPermMode
  assert.equal(env.api.claudeDraftPermMode, 'bypassPermissions');
  assert.equal(permField.hidden, true);
  assert.equal(permSeg.classList.contains('is-overridden'), false);
  assert.equal(btnPmAccept.classList.contains('is-effective-forced'), false);
  assert.equal(permBadge.hidden, true);
  assert.equal(permNote.hidden, true);

  // 2. Click Review Patch segmented button -> bidirectional sync, dirty dot, dynamic writable lock note, #claude-perm-field remains hidden & draft preserved
  btnReview.click();
  assert.equal(env.api.claudeDraftSshMirrorWriteMode, 'review_patch');
  assert.equal(hiddenSel.value, 'review_patch');
  assert.equal(btnReview.classList.contains('active'), true);
  assert.equal(btnReview.getAttribute('aria-pressed'), 'true');
  assert.equal(btnOff.classList.contains('active'), false);
  assert.equal(btnOff.getAttribute('aria-pressed'), 'false');
  assert.equal(env.api.claudeDirtyByUser, true);
  assert.equal(env.getEl('dot-tab-settings-engines').hidden, false);
  assert.equal(env.getEl('dot-tab-settings-engines').classList.contains('is-dirty'), true);
  assert.equal(warnNote.hidden, false);
  assert.match(warnNote.textContent, /审阅补丁/);
  assert.equal(lockNote.classList.contains('is-writable'), true);
  assert.equal(lockNote.textContent.includes('仅限只读'), false);
  assert.equal(lockNote.textContent.includes('禁止新建 Worktree'), false);
  assert.match(lockNote.textContent, /解锁新建隔离 Worktree 代码编辑/);
  assert.equal(permField.hidden, true);
  assert.equal(permSeg.classList.contains('is-overridden'), false);
  assert.equal(btnPmAccept.classList.contains('is-effective-forced'), false);
  assert.equal(permBadge.hidden, true);
  assert.equal(permNote.hidden, true);
  assert.equal(env.api.claudeDraftPermMode, 'bypassPermissions', 'Must never mutate stored user perm draft');

  // 3. Click Auto Apply segmented button -> mode note switches to auto_apply, #claude-perm-field stays hidden
  btnAuto.click();
  assert.equal(env.api.claudeDraftSshMirrorWriteMode, 'auto_apply');
  assert.equal(hiddenSel.value, 'auto_apply');
  assert.equal(btnAuto.classList.contains('active'), true);
  assert.equal(btnAuto.getAttribute('aria-pressed'), 'true');
  assert.equal(warnNote.hidden, false);
  assert.match(warnNote.textContent, /自动回流/);
  assert.equal(lockNote.textContent.includes('禁止新建 Worktree'), false);
  assert.equal(permField.hidden, true);

  // 4. Hidden select change syncs back to segmented buttons (backward compatibility)
  hiddenSel.value = 'off';
  hiddenSel.dispatchEvent({ type: 'change', bubbles: true });
  assert.equal(env.api.claudeDraftSshMirrorWriteMode, 'off');
  assert.equal(btnOff.classList.contains('active'), true);
  assert.equal(btnOff.getAttribute('aria-pressed'), 'true');
  assert.equal(warnNote.hidden, true);
  assert.equal(permField.hidden, true);

  // 5. Save auto_apply in Global then Reset -> submitClaudeSettingsSave(true) MUST reset mirrorWriteMode to 'off' and preserve worktreePermissionMode
  btnAuto.click();
  await env.api.submitClaudeSettingsSave(false);
  assert.equal(env.api.claudeDirtyByUser, false);
  assert.equal(env.api.loadedSettingsData.effective.claude.global.ssh.mirrorWriteMode, 'auto_apply');
  assert.equal(env.api.loadedSettingsData.effective.claude.global.worktreePermissionMode, 'bypassPermissions');
  assert.equal(permField.hidden, true);

  await env.api.submitClaudeSettingsSave(true);
  const lastResetBody = env.fetchLog.filter((x) => x.url === '/api/settings_save').at(-1)?.body;
  assert.equal(lastResetBody?.claude?.ssh?.mirrorWriteMode, 'off');
  assert.equal(env.api.claudeDraftSshMirrorWriteMode, 'off');
  assert.equal(btnOff.classList.contains('active'), true);
  assert.equal(hiddenSel.value, 'off');
  assert.equal(warnNote.hidden, true);
  assert.match(lockNote.textContent, /禁止新建 Worktree/);
  // Global reset switches transport back to 'local', so #claude-perm-field becomes visible again
  assert.equal(permField.hidden, false);

  // 6. Project scope shows 4 buttons including concise Follow Global & saves null on reset
  env.getEl('btn-scope-project').click();
  assert.equal(env.api.settingsScope, 'project');
  // Global is now 'local', so Project inherit keeps #claude-perm-field visible until Project switches to ssh + mirror
  assert.equal(permField.hidden, false);
  env.getEl('btn-claude-tr-ssh').click();
  env.getEl('btn-claude-ssh-mode-mirror').click();
  env.getEl('set-claude-ssh-host').value = 'work-vm';
  assert.equal(permField.hidden, true);
  assert.equal(btnInherit.hidden, false);
  assert.equal(env.getEl('set-claude-ssh-mirror-write-seg').classList.contains('is-four-cols'), true);
  assert.equal(btnInherit.textContent, '跟随全局');
  assert.equal(btnInherit.classList.contains('active'), true);
  assert.equal(btnInherit.getAttribute('aria-pressed'), 'true');

  btnReview.click();
  assert.equal(permField.hidden, true);
  await env.api.submitClaudeSettingsSave(false);
  assert.equal(env.api.loadedSettingsData.effective.claude.project.ssh.mirrorWriteMode, 'review_patch');

  await env.api.submitClaudeSettingsSave(true);
  const projResetBody = env.fetchLog.filter((x) => x.url === '/api/settings_save').at(-1)?.body;
  assert.equal(projResetBody?.claude?.ssh?.mirrorWriteMode, null);
  assert.equal(env.api.claudeDraftSshMirrorWriteMode, 'inherit');
  assert.equal(btnInherit.classList.contains('active'), true);
  assert.equal(permField.hidden, false);

  // First save Global back to ssh + remote_mirror so we can test Project inherit hiding & Project local/remote_workspace overrides
  env.getEl('btn-scope-global').click();
  env.getEl('btn-claude-tr-ssh').click();
  env.getEl('btn-claude-ssh-mode-mirror').click();
  await env.api.submitClaudeSettingsSave(false);
  env.getEl('btn-scope-project').click();
  assert.equal(permField.hidden, true);

  // Explicit project overrides to Local CLI or SSH Remote Workspace show #claude-perm-field & allow interactive selection
  env.getEl('btn-claude-tr-local').click();
  assert.equal(permField.hidden, false);
  assert.equal(env.getEl('btn-claude-pm-follow').hidden, false);
  env.getEl('btn-claude-pm-bypass').click();
  assert.equal(env.api.claudeDraftPermMode, 'bypassPermissions');
  assert.equal(env.getEl('btn-claude-pm-bypass').classList.contains('active'), true);

  env.getEl('btn-claude-tr-ssh').click();
  env.getEl('btn-claude-ssh-mode-remote').click();
  assert.equal(permField.hidden, false);
  env.getEl('btn-claude-pm-auto').click();
  assert.equal(env.api.claudeDraftPermMode, 'auto');
  // Switching back to inherit (Global ssh + remote_mirror) hides #claude-perm-field while preserving project draft
  env.getEl('btn-claude-tr-inherit').click();
  env.getEl('btn-claude-ssh-mode-inherit').click();
  assert.equal(permField.hidden, true);
  assert.equal(env.api.claudeDraftPermMode, 'auto');

  // 7. Switching to Local CLI or SSH Remote Workspace in Global restores #claude-perm-field & bypassPermissions highlight
  env.getEl('btn-scope-global').click();
  assert.equal(env.getEl('set-claude-ssh-mirror-write-seg').classList.contains('is-four-cols'), false);
  env.getEl('btn-claude-tr-local').click();
  assert.equal(permField.hidden, false);
  assert.equal(permSeg.classList.contains('is-overridden'), false);
  assert.equal(btnPmAccept.classList.contains('is-effective-forced'), false);
  assert.equal(permBadge.hidden, true);
  assert.equal(permNote.hidden, true);
  assert.equal(env.getEl('btn-claude-pm-bypass').classList.contains('active'), true);
  env.getEl('btn-claude-pm-auto').click();
  assert.equal(env.api.claudeDraftPermMode, 'auto');

  env.getEl('btn-claude-tr-ssh').click();
  env.getEl('btn-claude-ssh-mode-remote').click();
  assert.equal(permField.hidden, false);
  assert.equal(env.getEl('btn-claude-pm-auto').classList.contains('active'), true);
  env.getEl('btn-claude-pm-bypass').click();
  assert.equal(env.api.claudeDraftPermMode, 'bypassPermissions');

  // Switching to stdin_review hides #claude-perm-field while preserving bypassPermissions
  env.getEl('btn-claude-ssh-mode-stdin').click();
  assert.equal(permField.hidden, true);
  assert.equal(env.api.claudeDraftPermMode, 'bypassPermissions');

  // Unsaved round-trip: remote_mirror -> local -> remote_mirror preserves chosen mode ('auto') without saving
  env.getEl('btn-claude-tr-local').click();
  assert.equal(permField.hidden, false);
  env.getEl('btn-claude-pm-auto').click();
  env.getEl('btn-claude-tr-ssh').click();
  env.getEl('btn-claude-ssh-mode-mirror').click();
  assert.equal(permField.hidden, true);
  assert.equal(env.api.claudeDraftPermMode, 'auto');
  env.getEl('btn-claude-tr-local').click();
  assert.equal(permField.hidden, false);
  assert.equal(env.getEl('btn-claude-pm-auto').classList.contains('active'), true);
  env.getEl('btn-claude-pm-bypass').click();

  // 8. Legacy Sidecar (no claude_ssh_remote_mirror_write capability) keeps readonly guard & hides #claude-perm-field under mirror
  env.getEl('btn-claude-tr-ssh').click();
  env.getEl('btn-claude-ssh-mode-mirror').click();
  btnAuto.click();
  env.api.serverCapabilities.delete('claude_ssh_remote_mirror_write');
  env.api.renderClaudeSettingsCard(false);
  assert.match(lockNote.textContent, /禁止新建 Worktree/);
  assert.equal(warnNote.hidden, true);
  assert.equal(permField.hidden, true);

  // Restore capability & test trilingual locale switching on writable mirror + labels
  env.api.serverCapabilities.add('claude_ssh_remote_mirror_write');
  btnReview.click();
  env.api.applyLocale('zh-TW');
  assert.equal(btnReview.textContent, '審閱補丁');
  assert.equal(permField.hidden, true);
  assert.equal(lockNote.textContent.includes('禁止新建 Worktree'), false);
  env.api.applyLocale('en');
  assert.equal(btnReview.textContent, 'Review Patch');
  assert.equal(permField.hidden, true);
  assert.equal(lockNote.textContent.includes('forbids Worktree writes'), false);

  // 9. Project inherit + Global auto_apply -> #claude-perm-field hidden + is-writable/is-auto + is-four-cols; Global stdin_review -> Project inherit hidden
  env.api.applyLocale('zh-CN');
  btnAuto.click();
  await env.api.submitClaudeSettingsSave(false);
  env.getEl('btn-scope-project').click();
  env.getEl('btn-claude-tr-inherit').click();
  env.getEl('btn-claude-ssh-mode-inherit').click();
  btnInherit.click();
  assert.equal(env.getEl('set-claude-ssh-mirror-write-seg').classList.contains('is-four-cols'), true);
  assert.equal(permField.hidden, true);
  assert.equal(lockNote.classList.contains('is-writable'), true);
  assert.equal(lockNote.classList.contains('is-auto'), true);
  assert.equal(env.getEl('claude-ssh-mirror-write-field').classList.contains('is-writable'), true);
  assert.equal(env.getEl('claude-ssh-mirror-write-field').classList.contains('is-auto'), true);
  assert.match(warnNote.textContent, /自动回流/);

  env.getEl('btn-scope-global').click();
  env.getEl('btn-claude-ssh-mode-stdin').click();
  await env.api.submitClaudeSettingsSave(false);
  env.getEl('btn-scope-project').click();
  assert.equal(permField.hidden, true);

  // 10. claudeSaving = true disables transport/ssh-mode/perm/mirror-write buttons & blocks clicks (verify visible perm buttons in remote_workspace)
  env.getEl('btn-scope-global').click();
  env.getEl('btn-claude-ssh-mode-remote').click();
  assert.equal(permField.hidden, false);
  env.api.claudeDirtyByUser = false;
  const savedSnap = {
    tr: env.api.claudeDraftTransport,
    sshMode: env.api.claudeDraftSshMode,
    perm: env.api.claudeDraftPermMode,
    write: env.api.claudeDraftSshMirrorWriteMode,
  };
  env.api.claudeSaving = true;
  env.api.renderClaudeSettingsCard(false);
  const btnTrLocal = env.getEl('btn-claude-tr-local');
  const btnSshStdin = env.getEl('btn-claude-ssh-mode-stdin');
  const btnPmAuto = env.getEl('btn-claude-pm-auto');
  assert.equal(btnTrLocal.disabled, true);
  assert.equal(btnSshStdin.disabled, true);
  assert.equal(btnPmAuto.disabled, true);
  assert.equal(btnOff.disabled, true);
  btnTrLocal.click();
  btnSshStdin.click();
  btnPmAuto.click();
  btnOff.click();
  assert.equal(env.api.claudeDirtyByUser, false);
  assert.equal(env.api.claudeDraftTransport, savedSnap.tr);
  assert.equal(env.api.claudeDraftSshMode, savedSnap.sshMode);
  assert.equal(env.api.claudeDraftPermMode, savedSnap.perm);
  assert.equal(env.api.claudeDraftSshMirrorWriteMode, savedSnap.write);
  env.api.claudeSaving = false;
  env.api.renderClaudeSettingsCard(false);
  assert.equal(btnTrLocal.disabled, false);
  assert.equal(btnSshStdin.disabled, false);
  assert.equal(btnPmAuto.disabled, false);
  assert.equal(btnOff.disabled, false);
  assert.equal(permField.hidden, false);
});

test('Sliced VM safety: syncClaudePermButtons & syncClaudeSshMirrorWriteControls degrade safely without optional helpers', () => {
  const appJs = readLf(APP_JS_PATH);
  const permFnCode = extractBalancedFn(appJs, 'syncClaudePermButtons');
  const mirrorWriteFnCode = extractBalancedFn(appJs, 'syncClaudeSshMirrorWriteControls');
  const els = new Map();
  const mk = (id) => {
    const cls = new Set();
    const el = {
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      className: '',
      value: '',
      title: '',
      dataset: {},
      classList: {
        toggle: (n, f) => (f === undefined ? (cls.has(n) ? cls.delete(n) : cls.add(n)) : f ? cls.add(n) : cls.delete(n)),
        remove: (...names) => names.forEach((n) => cls.delete(n)),
        contains: (n) => cls.has(n),
      },
      setAttribute: () => {},
    };
    els.set(id, el);
    return el;
  };
  for (const id of [
    'claude-perm-field',
    'set-claude-perm-seg',
    'val-claude-perm-override-badge',
    'note-claude-perm-override',
    'btn-claude-pm-follow',
    'btn-claude-pm-bypass',
    'btn-claude-pm-accept',
    'btn-claude-pm-auto',
    'claude-ssh-mirror-write-field',
    'set-claude-ssh-mirror-write-seg',
    'btn-claude-ssh-mirror-write-inherit',
    'btn-claude-ssh-mirror-write-off',
    'btn-claude-ssh-mirror-write-review',
    'btn-claude-ssh-mirror-write-auto',
    'set-claude-ssh-mirror-write',
    'opt-claude-ssh-mirror-write-inherit',
    'val-claude-ssh-mirror-write-badge',
    'warn-set-claude-ssh-mirror-write',
    'claude-ssh-mirror-lock-note',
  ]) {
    mk(id);
  }
  const minimalSandbox = {
    document: { getElementById: (id) => els.get(id) || null },
    settingsScope: 'global',
    loadedSettingsData: { effective: { claude: { global: { worktreePermissionMode: 'bypassPermissions' } } } },
  };
  vm.runInNewContext(
    `${permFnCode}\n${mirrorWriteFnCode}\nthis.syncClaudePermButtons = syncClaudePermButtons;\nthis.syncClaudeSshMirrorWriteControls = syncClaudeSshMirrorWriteControls;`,
    minimalSandbox,
  );
  // Both run safely even without L, claudeDraftPermMode, getClaudeSettingsScopeInfo, or supportsClaudeSshRemoteMirrorWrite
  minimalSandbox.syncClaudePermButtons();
  assert.equal(els.get('claude-perm-field').hidden, false);
  assert.equal(els.get('set-claude-perm-seg').classList.contains('is-overridden'), false);
  assert.equal(els.get('btn-claude-pm-bypass').classList.contains('active'), true);
  assert.equal(els.get('val-claude-perm-override-badge').hidden, true);
  minimalSandbox.syncClaudeSshMirrorWriteControls();
  assert.equal(els.get('claude-ssh-mirror-lock-note').classList.contains('is-writable'), false);
});
