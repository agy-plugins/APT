import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const THIS_DIR = dirname(THIS_FILE);
const REPO_ROOT = resolve(THIS_DIR, '..');
const TASKS_MJS_PATH = join(REPO_ROOT, 'lib', 'tasks.mjs');
const STORE_MJS_PATH = join(REPO_ROOT, 'lib', 'store.mjs');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');

const UNICODE_TRIANGLE_RE = /[\u25b2-\u25bc\u25c0\u25c6\u25e2-\u25e5\u25ec\u23f4-\u23f7]/;

function readStrictLf(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  assert.equal(raw.includes('\r\n'), false, `${filePath} must use strict LF line endings`);
  assert.equal(raw.charCodeAt(0) === 0xfeff, false, `${filePath} must not contain BOM`);
  return raw;
}

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function decodeHtmlAttr(raw) {
  return String(raw || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function createTempEnv(t, prefix = 'apt-todos-wb-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  const repoDir = join(tempRoot, 'repo');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(join(appDataDir, 'plugin_data', 'agy-powertools'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { cwd: repoDir, stdio: 'ignore' },
  );

  t.after(() => {
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, repoDir };
}

async function importFreshModules(env) {
  const prev = {
    APT_STATE_DIR: process.env.APT_STATE_DIR,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
  };
  process.env.APT_STATE_DIR = env.stateDir;
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  process.env.ANTIGRAVITY_GEMINI_DIR = env.geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;

  const bust = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const storeMod = await import(`${pathToFileURL(STORE_MJS_PATH).href}?t=${bust}`);
  const tasksMod = await import(pathToFileURL(TASKS_MJS_PATH).href);
  const dbMod = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href);
  tasksMod.resetTodoDocParseCache();

  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return { storeMod, tasksMod, dbMod, restore };
}

function startTrackedMockLs(t) {
  const calls = [];
  let delayMs = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => {
      raw += d;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const rpcName = String(req.url || '').split('/').filter(Boolean).pop() || '';
      calls.push({ url: req.url, rpcName, body });
      const respond = () => {
        if (res.writableEnded) return;
        res.setHeader('Content-Type', 'application/json');
        if (rpcName === 'ListConversations') {
          res.end(JSON.stringify({ conversations: [] }));
          return;
        }
        if (rpcName === 'GetConversation') {
          const cid = String(body.conversationId || body.id || 'conv-mock');
          res.end(
            JSON.stringify({
              conversation: {
                id: cid,
                state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString() },
              },
            }),
          );
          return;
        }
        if (rpcName === 'GetConversationMetadata') {
          res.end(JSON.stringify({ conversationMetadata: { metadata: {} } }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      };
      if (delayMs > 0) {
        const tm = setTimeout(respond, delayMs);
        tm.unref?.();
      } else {
        respond();
      }
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => server.close());
      resolvePromise({
        address: `127.0.0.1:${addr.port}`,
        calls,
        setDelayMs: (ms) => {
          delayMs = Math.max(0, Number(ms) || 0);
        },
        clearCalls: () => {
          calls.length = 0;
        },
      });
    });
  });
}

function writeMockAgentApi(tempRoot, captureLog) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'mock-agentapi.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, 'mock-agentapi.sh');
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  return shFile;
}

async function startSidecarHttpServer(t, env, lsAddress, { extraEnv = {} } = {}) {
  const { tempRoot, geminiDir, appDataDir } = env;
  const sdkStub = join(tempRoot, 'sidecar_sdk_stub.mjs');
  writeFileSync(
    sdkStub,
    `export class SidecarApp {
  constructor() {
    globalThis.__PT_PAGES = [];
    globalThis.__PT_ROUTES = [];
  }
  page(path, handler) {
    globalThis.__PT_PAGES.push({ path, handler });
  }
  api(path, handler, method = 'POST') {
    globalThis.__PT_ROUTES.push({ path, method: String(method).toUpperCase(), handler });
  }
  run() {}
  start() {}
}
export class Response {
  constructor(body = '', init = {}) {
    this.body = body;
    this.init = init;
  }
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
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8').trim();
    if (rawBody) {
      try {
        data = { ...data, ...JSON.parse(rawBody) };
      } catch {
        // Ignore invalid JSON
      }
    }
  }
  const result = await route.handler(data, { method, path: u.pathname });
  if (result && typeof result === 'object' && 'body' in result && result.init) {
    const headers = result.init.headers || {};
    if (result.init.contentType) res.setHeader('Content-Type', result.init.contentType);
    for (const [hk, hv] of Object.entries(headers)) res.setHeader(hk, hv);
    res.statusCode = Number(result.init.status) || 200;
    res.end(String(result.body ?? ''));
    return;
  }
  const status = Number(result?.statusCode) >= 400 ? Number(result.statusCode) : 200;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(result));
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ port: addr.port }) + '\\n');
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
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      APT_LS_ADDRESS: lsAddress,
      PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      PT_DISABLE_AUTO_WATCHDOG: '1',
      ...extraEnv,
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
    let stdoutBuf = '';
    let stderrBuf = '';
    const tm = setTimeout(() => rejectPort(new Error(`Sidecar boot timeout: ${stderrBuf}`)), 8000);
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      for (const line of stdoutBuf.split('\n')) {
        const clean = line.trim();
        if (clean.startsWith('{') && clean.includes('"port"')) {
          clearTimeout(tm);
          resolvePort(JSON.parse(clean).port);
          return;
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(tm);
      rejectPort(new Error(`Sidecar exited early (${code}): ${stderrBuf}\n${stdoutBuf}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async request(path, init = {}) {
      const res = await fetch(`${baseUrl}${path}`, init);
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // ignore non-json
      }
      return { status: res.status, headers: res.headers, text, json };
    },
  };
}

function createFullTodoWorkbenchHarness({
  htmlOverride = '',
  initialStorage = {},
  onFetch = null,
} = {}) {
  const html = htmlOverride || readLf(HTML_PATH);
  const appJs = readLf(APP_JS_PATH);
  const storageMap = new Map(Object.entries(initialStorage || {}));
  const localStorageObj = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => {
      storageMap.set(k, String(v));
    },
    removeItem: (k) => {
      storageMap.delete(k);
    },
  };

  class MockClassList {
    constructor(el) {
      this._el = el;
    }
    _get() {
      return new Set(
        String(this._el._attrs.get('class') || '')
          .split(/\s+/)
          .filter(Boolean),
      );
    }
    _set(set) {
      this._el._attrs.set('class', [...set].join(' '));
    }
    add(...names) {
      const s = this._get();
      for (const n of names) if (n) s.add(n);
      this._set(s);
    }
    remove(...names) {
      const s = this._get();
      for (const n of names) s.delete(n);
      this._set(s);
    }
    toggle(name, force) {
      const s = this._get();
      const next = force === undefined ? !s.has(name) : Boolean(force);
      if (next) s.add(name);
      else s.delete(name);
      this._set(s);
      return next;
    }
    contains(name) {
      return this._get().has(name);
    }
  }

  function parseAttrString(attrStr) {
    const out = [];
    const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = re.exec(attrStr)) !== null) {
      const rawVal = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
      out.push([m[1], decodeHtmlAttr(rawVal)]);
    }
    return out;
  }

  class MockText {
    constructor(text, ownerDocument) {
      this.nodeType = 3;
      this.textContent = String(text || '');
      this.parentNode = null;
      this.ownerDocument = ownerDocument;
    }
  }

  class MockEl {
    constructor(tagName, ownerDocument, attrStr = '') {
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.children = [];
      this._attrs = new Map();
      this._listeners = new Map();
      this.classList = new MockClassList(this);
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.checked = false;
      this.scrollLeft = 0;
      this.scrollTop = 0;
      this._ownScrollWidth = undefined;
      this._ownClientWidth = undefined;
      this._ownOffsetWidth = undefined;
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            const kebab = String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
            return this._attrs.get(`data-${kebab}`);
          },
          set: (_t, prop, val) => {
            const kebab = String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
            this._attrs.set(`data-${kebab}`, String(val));
            return true;
          },
        },
      );
      this._styleMap = new Map();
      this._capturedPointers = new Set();
      this.style = {
        setProperty: (k, v) => {
          this._styleMap.set(String(k), String(v));
        },
        removeProperty: (k) => {
          this._styleMap.delete(String(k));
        },
        getPropertyValue: (k) => this._styleMap.get(String(k)) || '',
      };
      for (const [k, v] of parseAttrString(attrStr)) {
        const lk = k.toLowerCase();
        this._attrs.set(lk, v);
        if (lk === 'hidden') this.hidden = true;
        if (lk === 'disabled') this.disabled = true;
        if (lk === 'value') this.value = v;
        if (lk === 'checked') this.checked = true;
        if (lk === 'style') this._parseStyleAttr(v);
      }
    }
    _parseStyleAttr(raw) {
      for (const decl of String(raw || '').split(';')) {
        const idx = decl.indexOf(':');
        if (idx > 0) {
          const prop = decl.slice(0, idx).trim();
          const val = decl.slice(idx + 1).trim();
          if (prop) this._styleMap.set(prop, val);
        }
      }
    }
    setPointerCapture(pointerId) {
      this._capturedPointers.add(pointerId);
    }
    releasePointerCapture(pointerId) {
      this._capturedPointers.delete(pointerId);
    }
    hasPointerCapture(pointerId) {
      return this._capturedPointers.has(pointerId);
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
    get scrollWidth() {
      if (this._ownScrollWidth !== undefined) return this._ownScrollWidth;
      if (this.classList.contains('pt-gantt-scroll')) {
        return Number(this.ownerDocument?.__ganttLayoutSpec?.scrollWidth) || 0;
      }
      return 0;
    }
    set scrollWidth(v) {
      this._ownScrollWidth = Number(v);
    }
    get clientWidth() {
      if (this._ownClientWidth !== undefined) return this._ownClientWidth;
      if (this.classList.contains('pt-gantt-scroll')) {
        return Number(this.ownerDocument?.__ganttLayoutSpec?.clientWidth) || 0;
      }
      return 0;
    }
    set clientWidth(v) {
      this._ownClientWidth = Number(v);
    }
    get offsetWidth() {
      if (this._ownOffsetWidth !== undefined) return this._ownOffsetWidth;
      if (this.classList.contains('pt-gantt-left-cell')) {
        return Number(this.ownerDocument?.__ganttLayoutSpec?.leftCellWidth) || 0;
      }
      return 0;
    }
    set offsetWidth(v) {
      this._ownOffsetWidth = Number(v);
    }
    get options() {
      return this.querySelectorAll('option');
    }
    appendChild(child) {
      if (!child) return child;
      if (child._isFrag) {
        for (const c of child.children) this.appendChild(c);
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    setAttribute(k, v) {
      const lk = String(k).toLowerCase();
      this._attrs.set(lk, String(v));
      if (lk === 'hidden') this.hidden = true;
      if (lk === 'disabled') this.disabled = true;
      if (lk === 'value') this.value = String(v);
      if (lk === 'checked') this.checked = true;
      if (lk === 'style') {
        this._styleMap.clear();
        this._parseStyleAttr(v);
      }
    }
    getAttribute(k) {
      const lk = String(k).toLowerCase();
      if (lk === 'hidden') return this.hidden ? '' : null;
      return this._attrs.has(lk) ? this._attrs.get(lk) : null;
    }
    removeAttribute(k) {
      const lk = String(k).toLowerCase();
      this._attrs.delete(lk);
      if (lk === 'hidden') this.hidden = false;
      if (lk === 'disabled') this.disabled = false;
      if (lk === 'checked') this.checked = false;
    }
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      }
      this.parentNode = null;
    }
    removeChild(child) {
      if (child) child.remove();
      return child;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(ev = {}) {
      const evt = {
        type: ev.type || 'click',
        target: ev.target || this,
        key: ev.key,
        isComposing: Boolean(ev.isComposing),
        keyCode: ev.keyCode,
        preventDefault() {},
        stopPropagation() {},
        ...ev,
      };
      let cur = this;
      while (cur && cur.nodeType === 1) {
        evt.currentTarget = cur;
        const handlers = cur._listeners?.get(evt.type) || [];
        for (const fn of handlers) fn(evt);
        if (ev.bubbles === false) break;
        cur = cur.parentNode;
      }
    }
    click() {
      if (this.disabled) return;
      if (this.tagName === 'INPUT' && this.getAttribute('type') === 'checkbox') {
        this.checked = !this.checked;
        this.dispatchEvent({ type: 'change', bubbles: true });
      }
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    blur() {
      if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    }
    getBoundingClientRect() {
      return this._rect || { top: 0, bottom: 20, height: 20, left: 0, right: 200, width: 200 };
    }
    scrollIntoView() {
      this._scrolledIntoView = true;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setSelectionRange() {}
    get innerHTML() {
      return this.children
        .map((c) => {
          if (c.nodeType === 3) return c.textContent;
          const attrs = [...c._attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join('');
          return `<${c.tagName.toLowerCase()}${attrs}>${c.innerHTML}</${c.tagName.toLowerCase()}>`;
        })
        .join('');
    }
    set innerHTML(markup) {
      this._rawInnerHtml = String(markup || '');
      this.children = [];
      const frag = parseFragmentFn(this._rawInnerHtml, this.ownerDocument);
      for (const c of frag.children) this.appendChild(c);
    }
    get textContent() {
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(txt) {
      this.children = [new MockText(txt, this.ownerDocument)];
    }
    get childElementCount() {
      return this.children.filter((c) => c.nodeType === 1).length;
    }
    _matchesSingle(sel) {
      const s = String(sel || '').trim();
      if (!s) return false;
      const parts = s.match(/\[[^\]]*\]|[.#]?[^.#\[]+/g) || [];
      for (const p of parts) {
        if (p.startsWith('#')) {
          if (this.id !== p.slice(1)) return false;
        } else if (p.startsWith('.')) {
          if (!this.classList.contains(p.slice(1))) return false;
        } else if (p.startsWith('[') && p.endsWith(']')) {
          const inner = p.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq < 0) {
            if (!this._attrs.has(inner.toLowerCase())) return false;
          } else {
            const ak = inner.slice(0, eq).trim().toLowerCase();
            const av = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
            if (this._attrs.get(ak) !== av) return false;
          }
        } else if (this.tagName !== p.toUpperCase()) {
          return false;
        }
      }
      return true;
    }
    _matches(sel) {
      return String(sel || '')
        .split(',')
        .some((chain) => {
          const parts = chain.trim().split(/\s+/).filter(Boolean);
          if (!parts.length) return false;
          const tail = parts[parts.length - 1];
          if (tail.includes('>')) {
            const direct = tail.split('>').map((x) => x.trim()).filter(Boolean);
            if (!direct.length || !this._matchesSingle(direct[direct.length - 1])) return false;
            let p = this.parentNode;
            for (let i = direct.length - 2; i >= 0; i -= 1) {
              if (!p || p.nodeType !== 1 || !p._matchesSingle(direct[i])) return false;
              p = p.parentNode;
            }
            return true;
          }
          if (!this._matchesSingle(tail)) return false;
          let cur = this.parentNode;
          for (let i = parts.length - 2; i >= 0; i -= 1) {
            while (cur && cur.nodeType === 1 && !cur._matchesSingle(parts[i])) {
              cur = cur.parentNode;
            }
            if (!cur || cur.nodeType !== 1) return false;
            cur = cur.parentNode;
          }
          return true;
        });
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur._matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      const res = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.nodeType === 1) {
            if (c._matches(sel)) res.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return res;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const VOID_TAGS = new Set(['meta', 'link', 'img', 'input', 'br', 'hr']);
  const parseFragmentFn = (markup, ownerDoc) => {
    const frag = { _isFrag: true, children: [] };
    const stack = [frag];
    const tagRe = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<(\/)?([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*?)(\/)?>/g;
    let last = 0;
    let m;
    while ((m = tagRe.exec(markup)) !== null) {
      if (m.index > last) {
        const txt = decodeHtmlAttr(markup.slice(last, m.index));
        if (txt && stack[stack.length - 1]) {
          stack[stack.length - 1].children.push(new MockText(txt, ownerDoc));
        }
      }
      last = m.index + m[0].length;
      if (!m[2]) {
        if (m[0].startsWith('<script')) {
          const openEnd = m[0].indexOf('>');
          const sEl = new MockEl('script', ownerDoc, m[0].slice(7, openEnd));
          sEl.textContent = m[0].slice(openEnd + 1, m[0].length - 9);
          stack[stack.length - 1].children.push(sEl);
        }
        continue;
      }
      const isClose = Boolean(m[1]);
      const tag = m[2].toLowerCase();
      if (isClose) {
        while (stack.length > 1) {
          const top = stack.pop();
          if (top.tagName && top.tagName.toLowerCase() === tag) break;
        }
        continue;
      }
      const el = new MockEl(tag, ownerDoc, m[3] || '');
      const parent = stack[stack.length - 1];
      if (parent.appendChild) parent.appendChild(el);
      else {
        el.parentNode = parent;
        parent.children.push(el);
      }
      if (!m[4] && !VOID_TAGS.has(tag)) stack.push(el);
    }
    if (last < markup.length) {
      const tail = decodeHtmlAttr(markup.slice(last));
      if (tail && stack[stack.length - 1]) {
        stack[stack.length - 1].children.push(new MockText(tail, ownerDoc));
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
    createElement: (tag) => new MockEl(tag, docObj),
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
    dispatchEvent(ev = {}) {
      const evt = { type: ev.type || '', target: ev.target || this, preventDefault() {}, stopPropagation() {}, ...ev };
      for (const l of [...this._listeners]) {
        if (l.type === evt.type) l.fn(evt);
      }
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
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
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
    IntersectionObserver: class {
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
      const sUrl = String(url);
      fetchLog.push({ url: sUrl, method: init.method || 'GET', body: init.body || '' });
      if (typeof onFetch === 'function') {
        const res = await onFetch(sUrl, init);
        if (res && typeof res === 'object' && 'status' in res) {
          return {
            ok: res.status >= 200 && res.status < 300,
            status: res.status,
            async text() {
              return typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
            },
          };
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify(res || { ok: true });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ ok: true });
        },
      };
    },
  };
  const winListeners = new Map();
  ctx.window = {
    location: ctx.location,
    localStorage: localStorageObj,
    hasFocus: () => true,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = winListeners.get(type);
      if (!list) return;
      winListeners.set(
        type,
        list.filter((item) => item !== fn),
      );
    },
    dispatchEvent: (ev = {}) => {
      const evt = { type: ev.type || '', target: ctx.window, preventDefault() {}, stopPropagation() {}, ...ev };
      const list = winListeners.get(evt.type) || [];
      for (const fn of [...list]) fn(evt);
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);

  const bootScriptEl = docObj.getElementById('pt-client-boot');
  if (bootScriptEl && bootScriptEl.textContent) vm.runInContext(bootScriptEl.textContent, ctx);

  const instrumented = appJs.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `
    globalThis.__APT_TODO_TEST = {
      get currentTab() { return currentTab; },
      get todoViewMode() { return todoViewMode; },
      get todoGanttMode() { return todoGanttMode; },
      get taskTodosData() { return taskTodosData; },
      get taskTodosLoading() { return taskTodosLoading; },
      get taskTodosError() { return taskTodosError; },
      get taskTodosErrorAt() { return taskTodosErrorAt; },
      get taskTodosDeferredSilentRender() { return taskTodosDeferredSilentRender; },
      get scopeEpoch() { return scopeEpoch; },
      get todoSelectedMap() { return todoSelectedMap; },
      get todoSelectedGanttItemKey() { return todoSelectedGanttItemKey; },
      get dossierTodoHideDone() { return dossierTodoHideDone; },
      get dossierTodoEditIndex() { return dossierTodoEditIndex; },
      set dossierTodoEditIndex(v) { dossierTodoEditIndex = v; },
      get dispatchPrefilledFromTodo() { return dispatchPrefilledFromTodo; },
      set serverCapabilities(v) { serverCapabilities = v; },
      get serverCapabilities() { return serverCapabilities; },
      set lastSnap(v) { lastSnap = v; },
      get lastSnap() { return lastSnap; },
      set dossierData(v) { dossierData = v; },
      get dossierData() { return dossierData; },
      set openDossierTaskKey(v) { openDossierTaskKey = v; },
      get openDossierTaskKey() { return openDossierTaskKey; },
      set workspace(v) { workspace = v; },
      set cachedDecisions(v) { cachedDecisions = v; },
      set decisionsPanelCollapsed(v) { decisionsPanelCollapsed = v; },
      refreshBoard,
      renderBoard,
      switchBoardTab,
      loadTaskTodos,
      renderTodosWorkbenchPane,
      setTodoViewMode,
      setTodoGanttMode,
      setDrawerOpen,
      resetScopeOnWorkspaceChange,
      resetScopeOnConversationChange,
      resetTodoWorkbenchState,
      renderTaskDossierOverviewPane,
      bindTaskDossierEvents,
      openMountChecklistDocModal,
      jumpToPendingDecision,
      openDispatchDrawerForTodo,
      applyLocale,
      L,
      inspectServerInfo,
      stripMarkdownForDispatchTitle,
      stripTodoPriorityDisplayTokens,
      resolveTodoPriorityTag,
      renderInlineMd,
      formatTodoSectionBreadcrumb,
      isDefaultDossierTodosHeading,
      computeTodoNavBadgeCount,
      computeGanttItemPosition,
      syncGanttHorizontalScrollFocus,
      get todoGanttAutoScrollPending() { return todoGanttAutoScrollPending; },
      set todoGanttAutoScrollPending(v) { todoGanttAutoScrollPending = Boolean(v); },
      get todoGanttLeftWidth() { return todoGanttLeftWidth; },
      get todoGanttLeftWidthExplicit() { return todoGanttLeftWidthExplicit; },
      get todoSourceFilter() { return todoSourceFilter; },
      set todoSourceFilter(v) { todoSourceFilter = String(v || 'all'); },
      get todoSearchQuery() { return todoSearchQuery; },
      set todoSearchQuery(v) { todoSearchQuery = String(v || ''); },
      get todoImeComposing() { return todoImeComposing; },
      get todoSourceSelectPendingSync() { return todoSourceSelectPendingSync; },
      get todoSourceSelectPointerActive() { return todoSourceSelectPointerActive; },
      get todoGanttColResizeState() { return todoGanttColResizeState; },
      setTodoGanttLeftWidth,
      applyServerLocaleHint,
      flushUiPrefsQueue: () => uiPrefsFlushPromise || Promise.resolve(null),
      get taskTodosLoaded() { return taskTodosLoaded; },
      set taskTodosLoaded(v) { taskTodosLoaded = v; },
      get activeModalCtx() { return activeModalCtx; },
      get todoSlashMenuOpen() { return todoSlashMenuOpen; },
      get todoSlashMenuKbNav() { return todoSlashMenuKbNav; },
      get todoSlashActiveIndex() { return todoSlashActiveIndex; },
      get todoSlashFilteredItems() { return todoSlashFilteredItems; },
      get slashCatalogState() { return slashCatalogState; },
      openTodoAdvanceConfirmModal,
      closePtModal,
    };
  })();
`,
  );
  vm.runInContext(instrumented, ctx);
  return {
    ctx,
    docObj,
    api: ctx.__APT_TODO_TEST,
    storageMap,
    fetchLog,
    nativeDialogs,
    getEl: (id) => docObj.getElementById(id),
  };
}

test('Static hygiene: rev 41, 51 capabilities, 41 drift files, trilingual I18N, 19 infinite CSS rules, strict LF, zero U+00B7 & triangles (#94)', () => {
  const mainSrc = readStrictLf(MAIN_MJS_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const htmlSrc = readLf(HTML_PATH);
  const cssSrc = readLf(CSS_PATH);
  const tasksSrc = readStrictLf(TASKS_MJS_PATH);
  const storeSrc = readStrictLf(STORE_MJS_PATH);

  assert.match(mainSrc, /const SERVER_API_REVISION = 47;/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 47;/);
  const capsMatch = mainSrc.match(/const SERVER_CAPABILITIES = \[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const caps = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(caps.length, 58);
  assert.ok(caps.includes("'task_todos_workbench'"));
  assert.ok(caps.includes("'remote_access_client_diagnostics'"));
  assert.ok(caps.includes("'update_dismiss_and_fallback'"));
  assert.equal(caps[caps.length - 1], "'controlled_sidecar_restart'");

  assert.equal(mainSrc.includes("registerDualApi('/api/task_todos_action'"), false);
  assert.equal(mainSrc.includes("registerDualApi('/api/task_dossier_action'"), false);

  for (const [label, txt] of [
    ['lib/tasks.mjs', tasksSrc],
    ['lib/store.mjs', storeSrc],
    ['sidecars/threads/main.mjs', mainSrc],
    ['sidecars/threads/app.js', appSrc],
    ['sidecars/threads/index.html', htmlSrc],
    ['sidecars/threads/theme.css', cssSrc],
  ]) {
    assert.equal(txt.includes('\u00b7'), false, `${label} contains U+00B7`);
    assert.equal(UNICODE_TRIANGLE_RE.test(txt), false, `${label} contains Unicode triangle`);
  }
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(appSrc), false);

  const strippedCss = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((strippedCss.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(strippedCss), false);
  assert.equal(/--pt-surface\b(?!-)/.test(strippedCss), false);
  assert.equal(cssSrc.includes('\u00b7'), false);

  // R3 visual polish static CSS invariants
  assert.match(cssSrc, /\.pt-gantt-step-lbl\s*\{[\s\S]*?display:\s*block;[\s\S]*?text-align:\s*left;[\s\S]*?text-overflow:\s*ellipsis;/);
  assert.match(cssSrc, /\.pt-gantt-header\s*\{[\s\S]*?position:\s*sticky;\s*top:\s*0;/);
  assert.match(cssSrc, /\.pt-gantt-scroll\s*\{[\s\S]*?overflow:\s*auto;/);
  assert.match(cssSrc, /\.pt-todo-chk\s*\{[\s\S]*?appearance:\s*none;[\s\S]*?border-radius:\s*999px;/);
  assert.match(cssSrc, /\.pt-todo-sel-pill\s*\{[\s\S]*?border-radius:\s*4px;/);
  assert.match(cssSrc, /\.pt-dossier-hdr\s+\.chat-hdr-left\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;/);
  assert.match(cssSrc, /\.pt-dossier-hdr\s+\.hdr-title\s*\{[\s\S]*?display:\s*block;[\s\S]*?min-width:\s*0;[\s\S]*?overflow:\s*hidden;[\s\S]*?text-overflow:\s*ellipsis;[\s\S]*?white-space:\s*nowrap;[\s\S]*?margin-right:\s*6px;/);
  assert.match(cssSrc, /\.pt-dossier-todo-text\.is-done\s+\.pt-todo-prio-pill\s*\{[\s\S]*?text-decoration:\s*none;/);
  assert.match(cssSrc, /\.pt-dossier-roadmap-next\.is-superseded,\s*\.pt-dossier-roadmap-next\[hidden\]\s*\{[\s\S]*?display:\s*none;/);
  assert.match(cssSrc, /:root\[data-status-tint="off"\]\s+\.pt-todo-dec-pill,\s*:root\[data-status-tint="off"\]\s+\.pt-gantt-dec-diamond\s*\{[\s\S]*?--pt-warn/);
  const mq520Slice = cssSrc.slice(cssSrc.indexOf('@media (max-width: 520px)'));
  assert.match(mq520Slice, /\.pt-todos-lane-pills\s*\{[\s\S]*?flex-wrap:\s*nowrap;[\s\S]*?overflow-x:\s*auto;/);
  assert.equal(/\.pt-todo-row-acts\s*\{\s*opacity:\s*1;/.test(mq520Slice.slice(0, mq520Slice.indexOf('@media (max-width: 480px)'))), false);
  assert.match(mq520Slice, /\.pt-dossier-edit-main-btn\s+\.pt-btn-label\s*\{\s*display:\s*none;\s*\}/);
  assert.match(mq520Slice, /\.pt-gantt-step-lbl\s*\{[\s\S]*?-webkit-line-clamp:\s*2;/);
  // R2 + R3 Style 1 & narrow View D fixes
  assert.match(cssSrc, /\.pt-dossier-next-card\s*\{[\s\S]*?border:\s*0;[\s\S]*?box-shadow:\s*none;/);
  assert.match(cssSrc, /\.pt-dossier-todo-acts\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?right:\s*6px;/);
  assert.match(cssSrc, /\.pt-dossier-todo-text\s*\{[\s\S]*?flex:\s*1\s+1\s+0;/);
  assert.match(mq520Slice, /\.pt-dossier-todo-reorder\s*\{[\s\S]*?width:\s*0;/);
  assert.match(mq520Slice, /\.pt-dossier-todo-select-pill\s*\{[\s\S]*?width:\s*0;/);
  assert.match(mq520Slice, /\.pt-dossier-hdr\s*\{[\s\S]*?flex-wrap:\s*nowrap;/);
  assert.match(mq520Slice, /\.pt-dossier-hdr\s+\.hdr-title\s*\{[\s\S]*?min-width:\s*0;/);
  assert.match(
    mq520Slice,
    /\.pt-todos-batch-main\s*\{[\s\S]*?flex-wrap:\s*wrap;[\s\S]*?\}/,
    '@media (max-width: 520px) must wrap .pt-todos-batch-main cleanly',
  );
  assert.match(
    mq520Slice,
    /\.pt-todos-batch-input\s*\{[\s\S]*?flex:\s*1\s+1\s+140px;[\s\S]*?\}/,
  );
  assert.match(cssSrc, /\.pt-ctask-arch-filter-wrap\s*\{[\s\S]*?flex:\s*1\s+1\s+120px;[\s\S]*?min-width:\s*0;/);
  const decDiamondRuleMatch = cssSrc.match(/\.pt-gantt-dec-diamond\s*\{[\s\S]*?\}/);
  assert.ok(decDiamondRuleMatch);
  assert.equal(decDiamondRuleMatch[0].includes('--pt-warn-soft'), false, '.pt-gantt-dec-diamond must use opaque surface mix');
  assert.match(decDiamondRuleMatch[0], /z-index:\s*2;/);

  // tsk-081 Inspector pill left-clipping fix & unified advance modal + slash menu CSS/HTML guards
  assert.match(
    cssSrc,
    /\.pt-todo-src-pill,\s*\.pt-todo-sec-pill\s*\{[\s\S]*?display:\s*block;[\s\S]*?min-width:\s*0;[\s\S]*?text-align:\s*left;[\s\S]*?overflow:\s*hidden;[\s\S]*?text-overflow:\s*ellipsis;[\s\S]*?white-space:\s*nowrap;/,
  );
  assert.match(
    cssSrc,
    /button\.pt-todo-src-pill,\s*button\.pt-todo-src-pill\.is-clickable\s*\{[\s\S]*?display:\s*block;[\s\S]*?min-width:\s*0;[\s\S]*?text-align:\s*left;[\s\S]*?justify-content:\s*flex-start;/,
  );
  assert.match(
    cssSrc,
    /\.pt-dossier-next-sec\s*\{[\s\S]*?display:\s*block;[\s\S]*?min-width:\s*0;[\s\S]*?text-align:\s*left;/,
  );
  assert.match(
    cssSrc,
    /\.pt-todo-dec-pill\s*\{[\s\S]*?justify-content:\s*flex-start;[\s\S]*?text-align:\s*left;[\s\S]*?text-overflow:\s*ellipsis;/,
  );
  assert.match(cssSrc, /\.pt-modal-todo-adv-box\s*\{/);
  assert.match(cssSrc, /\.pt-todo-slash-chips\s*\{/);
  assert.match(cssSrc, /button\.pt-todo-slash-chip\s*\{/);
  assert.match(cssSrc, /\.pt-todo-slash-menu\s*\{[\s\S]*?position:\s*fixed;/);
  assert.match(htmlSrc, /id="pt-modal-todo-adv-box"/);
  assert.match(htmlSrc, /id="pt-modal-todo-adv-summary"/);
  assert.match(htmlSrc, /id="pt-modal-todo-adv-note"/);
  assert.match(htmlSrc, /id="pt-modal-todo-adv-chips"/);
  assert.match(htmlSrc, /id="pt-todo-slash-menu"/);

  const i18nMatch = appSrc.match(/const I18N = \{[\s\S]*?\n  \};/);
  assert.ok(i18nMatch);
  const i18nCtx = {};
  vm.runInNewContext(`${i18nMatch[0]}; this.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-TW']).sort(), enKeys);
  assert.equal(i18nCtx.I18N.en.todoMarkOpenBtn, 'Reopen');
  assert.equal(i18nCtx.I18N['zh-CN'].todoMarkOpenBtn, '标为未完成');
  assert.equal(i18nCtx.I18N['zh-TW'].todoMarkOpenBtn, '標為未完成');
  assert.equal(i18nCtx.I18N.en.todoGanttTimeNowLabel, 'Now');
  assert.equal(i18nCtx.I18N['zh-CN'].todoGanttTimeNowLabel, '此刻');
  assert.equal(i18nCtx.I18N['zh-TW'].todoGanttTimeNowLabel, '此刻');
  assert.equal(i18nCtx.I18N.en.todoGanttTimeNearLabel, 'Near Term');
  assert.equal(i18nCtx.I18N['zh-CN'].todoGanttTimeNearLabel, '近期推进');
  assert.equal(i18nCtx.I18N['zh-TW'].todoGanttTimeNearLabel, '近期推進');
  assert.equal(i18nCtx.I18N.en.todoGanttTimeLaterLabel, 'Follow-up');
  assert.equal(i18nCtx.I18N['zh-CN'].todoGanttTimeLaterLabel, '后续排期');
  assert.equal(i18nCtx.I18N['zh-TW'].todoGanttTimeLaterLabel, '後續排期');
  assert.equal(i18nCtx.I18N.en.todoGanttPhaseCols.length, 6);
  assert.equal(i18nCtx.I18N['zh-CN'].todoGanttPhaseCols.length, 6);
  assert.equal(i18nCtx.I18N['zh-TW'].todoGanttPhaseCols.length, 6);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    assert.ok(i18nCtx.I18N[loc].todoAdvanceModalTitle);
    assert.ok(i18nCtx.I18N[loc].todoAdvanceModalConfirm);
    assert.equal(typeof i18nCtx.I18N[loc].todoAdvanceModalSourceTask, 'function');
    assert.equal(typeof i18nCtx.I18N[loc].todoAdvanceModalSourceDoc, 'function');
    assert.ok(i18nCtx.I18N[loc].todoAdvanceModalNoteLabel);
    assert.ok(i18nCtx.I18N[loc].todoAdvanceModalNotePh);
    assert.ok(i18nCtx.I18N[loc].todoAdvanceModalHint);
    assert.ok(i18nCtx.I18N[loc].todoAdvanceModalSlashGroup);
    assert.ok(i18nCtx.I18N[loc].todoSlashBuiltinDescs?.goal);
    assert.ok(String(i18nCtx.I18N[loc].todoGanttResizeColAria || '').trim().length > 0);
    assert.ok(String(i18nCtx.I18N[loc].todoGanttResizeColTip || '').trim().length > 0);
  }

  // tsk-095 Gantt left-col CSS vars, resizer, persistent toolbar CSS guards
  assert.match(cssSrc, /\.pt-todos-subseg\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(cssSrc, /\.pt-gantt-surface\s*\{[\s\S]*?container-type:\s*inline-size;[\s\S]*?--pt-gantt-left-w-default:\s*240px;[\s\S]*?--pt-gantt-left-w:\s*clamp\(/);
  assert.match(cssSrc, /\.pt-gantt-col-resizer\s*\{/);
  assert.match(cssSrc, /\.pt-gantt-surface\.is-col-resizing\b/);
  assert.match(cssSrc, /\.pt-gantt-track-cell\s*\{[\s\S]*?position:\s*relative;[\s\S]*?z-index:\s*1;[\s\S]*?\}/);
  assert.match(mq520Slice, /\.pt-gantt-surface\s*\{\s*--pt-gantt-left-w-default:\s*168px;\s*\}/);
  assert.equal(/\.pt-gantt-left-cell\s*\{\s*width:\s*168px/.test(mq520Slice), false);
  const mq360Slice = cssSrc.slice(cssSrc.indexOf('@media (max-width: 360px)'));
  assert.match(mq360Slice, /\.pt-gantt-surface\s*\{\s*--pt-gantt-left-w-default:\s*138px;\s*\}/);
  assert.equal(/\.pt-gantt-left-cell\s*\{\s*width:\s*138px/.test(mq360Slice), false);
});

test('Multi-section parser (prep_todo_checklist blueprint) & byte-preserving toggle/add writeback (#94)', async (t) => {
  const env = createTempEnv(t, 'apt-todos-parser-');
  const { tasksMod, restore } = await importFreshModules(env);
  t.after(restore);

  const lines = [
    '# Sample Field Shooting Checklist',
    '',
    '## Section 1: Shoot Preparation',
    '',
    '### Phase 1A: Locations',
    ...Array.from({ length: 19 }, (_, i) => `- [${i < 4 ? 'x' : ' '}] Prep item ${i + 1}${i === 0 ? ' P0 Most Urgent thr-002' : ''}`),
    '',
    '### Phase 1B: Fenced Reference Script',
    '- [x] Capture indoor dialogue sample [thr-005]',
    '  - **Day 1**: Morning light check',
    '  - **Day 2**: Afternoon silhouette framing',
    '  ```text',
    '  - [ ] DECOY CHECKBOX INSIDE CODE FENCE DO NOT SCAN',
    '  - [x] ANOTHER DECOY CHECKBOX',
    '  ```',
    '',
    '## Roadmap & Todos',
    '',
    '### Stage 1: Rough Cut',
    '- [ ] Rough cut v1 P0 [thr-009]',
    '- [ ] Audio sync & dialogue leveling',
    '- [ ] Color LUT draft P1',
    '### Stage 2: Final Export',
    ...Array.from({ length: 9 }, (_, i) => `- [ ] Export deliverable ${i + 1}${i === 8 ? ' Optional' : ''}`),
  ];
  const crlfDoc = lines.join('\r\n') + '\r\n';

  // Default behavior preserves Roadmap/TODO section compatibility
  const defaultScan = tasksMod.scanTaskDossierTodos(crlfDoc);
  assert.equal(defaultScan.todos.length, 12, 'Default single-section mode keeps Section 2 TODO items');

  // Full multi-section scan extracts all 32 real checkboxes while skipping code fences
  const fullScan = tasksMod.scanTaskDossierTodos(crlfDoc, { includeAllSections: true });
  assert.equal(fullScan.todos.length, 32, 'Multi-section scan captures 19 + 1 + 12 = 32 real checkboxes');
  assert.equal(fullScan.todos.some((td) => td.text.includes('DECOY CHECKBOX')), false);
  assert.equal(fullScan.todos[0].sectionGroup, 'Section 1: Shoot Preparation');
  assert.equal(fullScan.todos[0].sectionHeading, 'Phase 1A: Locations');
  assert.equal(fullScan.todos[0].priorityTag, 'P0');
  assert.deepEqual(fullScan.todos[0].linkedThreadIds, ['thr-002']);

  const withNotes = fullScan.todos[19];
  assert.equal(withNotes.sectionHeading, 'Phase 1B: Fenced Reference Script');
  assert.deepEqual(withNotes.noteLines, ['**Day 1**: Morning light check', '**Day 2**: Afternoon silhouette framing']);
  assert.deepEqual(withNotes.linkedThreadIds, ['thr-005']);

  assert.equal(fullScan.todos[20].sectionGroup, 'Roadmap & Todos');
  assert.equal(fullScan.todos[20].sectionHeading, 'Stage 1: Rough Cut');
  assert.deepEqual(fullScan.todos[20].linkedThreadIds, ['thr-009']);

  // Byte-preserving toggle keeps CRLF and code fences intact
  const toggled = tasksMod.applyChecklistDocTodoMutation(crlfDoc, {
    action: 'toggle_doc_todo',
    selector: fullScan.todos[20].selector,
    checked: true,
  });
  assert.equal(toggled.content.includes('\r\n'), true);
  assert.equal(toggled.content.includes('  ```text\r\n  - [ ] DECOY CHECKBOX'), true);
  const afterRescan = tasksMod.scanTaskDossierTodos(toggled.content, { includeAllSections: true });
  assert.equal(afterRescan.todos[20].checked, true);
  assert.equal(afterRescan.todos.length, 32);

  // Byte-preserving add under specific sectionHeading
  const added = tasksMod.applyChecklistDocTodoMutation(toggled.content, {
    action: 'add_doc_todo',
    text: 'Added step in Stage 1',
    sectionHeading: 'Stage 1: Rough Cut',
  });
  const afterAdd = tasksMod.scanTaskDossierTodos(added.content, { includeAllSections: true });
  assert.equal(afterAdd.todos.length, 33);
  const newItem = afterAdd.todos.find((td) => td.text === 'Added step in Stage 1');
  assert.ok(newItem);
  assert.equal(newItem.sectionHeading, 'Stage 1: Rough Cut');
});

test('Checklist doc path security whitelist & LRU mtime cache with zero SQLite snapshot reads/writes (#94)', async (t) => {
  const env = createTempEnv(t, 'apt-todos-sec-');
  const { storeMod, tasksMod, dbMod, restore } = await importFreshModules(env);
  t.after(restore);

  const wsDoc = join(env.repoDir, 'docs', 'prep_checklist.md');
  mkdirSync(join(env.repoDir, 'docs'), { recursive: true });
  writeFileSync(wsDoc, '# Prep Checklist\n- [ ] Workspace item 1\n', 'utf8');

  const brainUuid = '8282ce6d-63ef-4e12-8f09-76ed3742f1d3';
  const brainDir = join(env.appDataDir, 'brain', brainUuid);
  mkdirSync(brainDir, { recursive: true });
  const brainDoc = join(brainDir, 'prep_todo_checklist.md');
  writeFileSync(brainDoc, '# Brain Checklist\n- [ ] Brain item 1\n', 'utf8');

  const outsideDir = join(env.tempRoot, 'outside-secrets');
  mkdirSync(outsideDir, { recursive: true });
  const outsideMd = join(outsideDir, 'secret.md');
  writeFileSync(outsideMd, '# Secret\n- [ ] Leak me\n', 'utf8');
  const txtFile = join(env.repoDir, 'docs', 'notes.txt');
  writeFileSync(txtFile, '- [ ] Not markdown\n', 'utf8');

  // Whitelist allows workspace .md and brain/<uuid>/*.md
  assert.equal(
    tasksMod.resolveSafeChecklistDocPath('docs/prep_checklist.md', { baseDir: env.repoDir, appDataDir: env.appDataDir }).fileName,
    'prep_checklist.md',
  );
  assert.equal(
    tasksMod.resolveSafeChecklistDocPath(brainDoc, { baseDir: env.repoDir, appDataDir: env.appDataDir }).fileName,
    'prep_todo_checklist.md',
  );

  // Reject path traversal, outside files, non-.md, oversized > 512KB, bad brain UUID, and junction symlinks
  assert.throws(() => tasksMod.resolveSafeChecklistDocPath('../outside-secrets/secret.md', { baseDir: env.repoDir, appDataDir: env.appDataDir }));
  assert.throws(() => tasksMod.resolveSafeChecklistDocPath(outsideMd, { baseDir: env.repoDir, appDataDir: env.appDataDir }));
  assert.throws(() => tasksMod.resolveSafeChecklistDocPath(txtFile, { baseDir: env.repoDir, appDataDir: env.appDataDir }));
  const badBrainDoc = join(env.appDataDir, 'brain', 'not-a-uuid', 'a.md');
  mkdirSync(dirname(badBrainDoc), { recursive: true });
  writeFileSync(badBrainDoc, '- [ ] nope\n', 'utf8');
  assert.throws(() => tasksMod.resolveSafeChecklistDocPath(badBrainDoc, { baseDir: env.repoDir, appDataDir: env.appDataDir }));

  // P2-1: Reject .system_generated/, subdirectories, and dotfiles under brain/<uuid>/
  const brainSysDoc = join(brainDir, '.system_generated', 'logs', 'leak.md');
  mkdirSync(dirname(brainSysDoc), { recursive: true });
  writeFileSync(brainSysDoc, '- [ ] hidden log\n', 'utf8');
  assert.throws(
    () => tasksMod.resolveSafeChecklistDocPath(brainSysDoc, { baseDir: env.repoDir, appDataDir: env.appDataDir }),
    (err) => err?.statusCode === 403 && err?.code === 'SYMLINK_ESCAPE',
  );
  const brainSubDoc = join(brainDir, 'nested', 'sub.md');
  mkdirSync(dirname(brainSubDoc), { recursive: true });
  writeFileSync(brainSubDoc, '- [ ] nested\n', 'utf8');
  assert.throws(
    () => tasksMod.resolveSafeChecklistDocPath(brainSubDoc, { baseDir: env.repoDir, appDataDir: env.appDataDir }),
    (err) => err?.statusCode === 403 && err?.code === 'SYMLINK_ESCAPE',
  );
  const brainDotDoc = join(brainDir, '.hidden.md');
  writeFileSync(brainDotDoc, '- [ ] dotfile\n', 'utf8');
  assert.throws(
    () => tasksMod.resolveSafeChecklistDocPath(brainDotDoc, { baseDir: env.repoDir, appDataDir: env.appDataDir }),
    (err) => err?.statusCode === 403 && err?.code === 'SYMLINK_ESCAPE',
  );

  const bigMd = join(env.repoDir, 'docs', 'big.md');
  writeFileSync(bigMd, `- [ ] ${'x'.repeat(520 * 1024)}\n`, 'utf8');
  assert.throws(() => tasksMod.resolveSafeChecklistDocPath(bigMd, { baseDir: env.repoDir, appDataDir: env.appDataDir }));

  const junctionLink = join(env.repoDir, 'docs', 'escape-link');
  symlinkSync(outsideDir, junctionLink, 'junction');
  assert.throws(() =>
    tasksMod.resolveSafeChecklistDocPath('docs/escape-link/secret.md', { baseDir: env.repoDir, appDataDir: env.appDataDir }),
  );

  // Scope setup + linkedDoc + manual brain doc mount + zero SQLite snapshot reads/writes
  await storeMod.initCoordinator({ workspacePath: env.repoDir, coordinatorId: 'coord-wb-1' });
  const taskCreate = await storeMod.executeTaskAction({
    workspacePath: env.repoDir,
    action: 'create',
    title: 'Shooting & Editing',
  });
  const dossierPath = join(env.repoDir, '.agents', 'tasks', `${taskCreate.task.localId}.md`);
  mkdirSync(dirname(dossierPath), { recursive: true });
  writeFileSync(
    dossierPath,
    [
      `# ${taskCreate.task.localId}: Shooting & Editing`,
      '',
      '## Pre-Production',
      '- [x] Book lens rental',
      '',
      '## Roadmap & Todos',
      '- [ ] Next focus step P0',
      '- [ ] Later polish step',
      '',
    ].join('\n'),
    'utf8',
  );
  await storeMod.executeTaskDossierAction({
    workspacePath: env.repoDir,
    action: 'attach_doc',
    taskId: taskCreate.task.taskKey,
    docKind: 'file',
    target: 'docs/prep_checklist.md',
  });
  await storeMod.executeTaskTodosAction({
    workspacePath: env.repoDir,
    action: 'mount_checklist_doc',
    filePath: brainDoc,
  });

  // P2-2: Reject unmounted/unlinked workspace files (e.g. README.md) and ignore client-forged docId
  const readmeRaw = readFileSync(join(env.repoDir, 'README.md'), 'utf8');
  const readmeSha = tasksMod.computeDossierContentSha256(readmeRaw);
  await assert.rejects(
    () =>
      storeMod.executeTaskTodosAction({
        workspacePath: env.repoDir,
        action: 'add_doc_todo',
        filePath: 'README.md',
        text: 'Unauthorized write',
        expectedBaseSha256: readmeSha,
      }),
    (err) => err?.statusCode === 403,
  );
  await assert.rejects(
    () =>
      storeMod.executeTaskTodosAction({
        workspacePath: env.repoDir,
        action: 'toggle_doc_todo',
        docId: 'tdoc-deadbeef00',
        lineIndex: 0,
        checked: true,
        expectedBaseSha256: readmeSha,
      }),
    (err) => err?.statusCode === 404,
  );
  const brainRaw = readFileSync(brainDoc, 'utf8');
  const brainSha = tasksMod.computeDossierContentSha256(brainRaw);
  const forgedToggle = await storeMod.executeTaskTodosAction({
    workspacePath: env.repoDir,
    action: 'toggle_doc_todo',
    docId: 'tdoc-0000000000',
    filePath: brainDoc,
    lineIndex: 1,
    checked: true,
    expectedBaseSha256: brainSha,
  });
  assert.notEqual(forgedToggle.docId, 'tdoc-0000000000', 'Server must ignore client-forged docId');
  assert.equal(forgedToggle.source.docId, forgedToggle.docId);
  // Restore brainDoc back to original unchecked content for downstream count assertions
  await storeMod.executeTaskTodosAction({
    workspacePath: env.repoDir,
    action: 'toggle_doc_todo',
    docId: forgedToggle.docId,
    lineIndex: 1,
    checked: false,
    expectedBaseSha256: forgedToggle.contentSha256,
  });

  // Advance wall-clock beyond 3s racy window so LRU mtime/ctime cache populates & hits deterministically on all OSes (incl. Windows NTFS)
  const fakeNow = Date.now() + 15_000;
  const nowMock = t.mock.method(Date, 'now', () => fakeNow);

  tasksMod.resetTodoDocParseCache();
  dbMod.resetDbPerfStats();
  storeMod.resetStorePerfCaches();

  let res1;
  try {
    res1 = await storeMod.getTaskTodosForScope({ workspacePath: env.repoDir });
    assert.equal(Array.isArray(res1.sources), true);
    assert.equal(res1.sources.length, 3); // 1 task + 1 auto-linked wsDoc + 1 mounted brainDoc
    assert.equal(res1.counts.total, 5);
    assert.equal(res1.counts.done, 1);
    assert.equal(res1.counts.open, 4);

    const statsAfterFirst = tasksMod.getTodoDocParseCacheStats();
    assert.equal(statsAfterFirst.misses >= 3, true);

    await storeMod.getTaskTodosForScope({ workspacePath: env.repoDir });
    const statsAfterSecond = tasksMod.getTodoDocParseCacheStats();
    assert.equal(statsAfterSecond.hits - statsAfterFirst.hits >= 3, true, '2nd read within unchanged mtime hits LRU cache');
  } finally {
    nowMock.mock.restore();
  }

  const perf = storeMod.getStorePerfCounters();
  assert.equal(perf.dbFullSnapshotReads, 0);
  assert.equal(perf.dbFullSnapshotWrites, 0);

  // Cross-workspace scope isolation: unrelated workspace sees 0 mounted docs from repoDir
  const otherRepo = join(env.tempRoot, 'other-repo');
  mkdirSync(otherRepo, { recursive: true });
  execFileSync('git', ['init'], { cwd: otherRepo, stdio: 'ignore' });
  await storeMod.initCoordinator({ workspacePath: otherRepo, coordinatorId: 'coord-other-1' });
  const resOther = await storeMod.getTaskTodosForScope({ workspacePath: otherRepo });
  assert.equal(resOther.sources.length, 0);

  // P2-3: Enforce 40 mounted checklist docs limit with explicit 400 too_many_docs (idempotent re-mount still allowed)
  for (let i = 1; i <= 40; i += 1) {
    const fName = `limit-doc-${String(i).padStart(2, '0')}.md`;
    writeFileSync(join(otherRepo, fName), `# Doc ${i}\n- [ ] Step ${i}\n`, 'utf8');
    const m = await storeMod.executeTaskTodosAction({
      workspacePath: otherRepo,
      action: 'mount_checklist_doc',
      filePath: fName,
    });
    assert.equal(m.ok, true);
  }
  const remountFirst = await storeMod.executeTaskTodosAction({
    workspacePath: otherRepo,
    action: 'mount_checklist_doc',
    filePath: 'limit-doc-01.md',
  });
  assert.equal(remountFirst.alreadyMounted, true);
  writeFileSync(join(otherRepo, 'limit-doc-41.md'), '# Doc 41\n- [ ] Overflow\n', 'utf8');
  await assert.rejects(
    () =>
      storeMod.executeTaskTodosAction({
        workspacePath: otherRepo,
        action: 'mount_checklist_doc',
        filePath: 'limit-doc-41.md',
      }),
    (err) => err?.statusCode === 400 && err?.code === 'too_many_docs',
  );
});

test('HTTP E2E: GET /api/task_todos & POST-only /api/task_todos_action (405/404/409, cross-source advance_multi_todos & unmount) (#94)', async (t) => {
  const env = createTempEnv(t, 'apt-todos-http-');
  const { storeMod, tasksMod, restore } = await importFreshModules(env);
  t.after(restore);

  const ls = await startTrackedMockLs(t);
  await storeMod.initCoordinator({ workspacePath: env.repoDir, coordinatorId: 'coord-http-1' });
  const t1 = await storeMod.executeTaskAction({
    workspacePath: env.repoDir,
    action: 'create',
    title: 'HTTP Workbench Task',
  });
  const dossierPath = join(env.repoDir, '.agents', 'tasks', `${t1.task.localId}.md`);
  mkdirSync(dirname(dossierPath), { recursive: true });
  writeFileSync(
    dossierPath,
    `# ${t1.task.localId}\n\n## Pre-Setup\n- [ ] Pre-section setup check\n\n## Roadmap & Todos\n- [ ] Task open step A\n`,
    'utf8',
  );
  storeMod.addDecision({
    workspacePath: env.repoDir,
    coordinatorId: 'coord-http-1',
    title: 'Approve angle',
    taskId: t1.task.taskKey,
    options: [{ id: 'opt1', label: 'OK' }],
  });

  const extDoc = join(env.repoDir, 'prep_checklist.md');
  writeFileSync(extDoc, '# External Prep\n- [ ] Pack gimbal battery\n', 'utf8');

  const agentLog = join(env.tempRoot, 'agentapi.log');
  const agentExe = writeMockAgentApi(env.tempRoot, agentLog);
  const sidecar = await startSidecarHttpServer(t, env, ls.address, {
    extraEnv: { ANTIGRAVITY_AGENTAPI_EXE: agentExe },
  });
  const qs = `workspacePath=${encodeURIComponent(env.repoDir)}`;

  // 1. Strict POST-only guard on /api/task_todos_action
  const getAct = await sidecar.request(`/api/task_todos_action?${qs}`);
  assert.equal(getAct.status, 405);
  const getAlias = await sidecar.request(`/api/task_todos_action_get?${qs}`);
  assert.equal(getAlias.status, 404);

  // 2. Mount checklist doc via POST
  const mountRes = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspacePath: env.repoDir, action: 'mount_checklist_doc', filePath: 'prep_checklist.md' }),
  });
  assert.equal(mountRes.status, 200);
  assert.equal(mountRes.json.ok, true);
  const mountedDocId = mountRes.json.doc.docId;

  // 2b. Initial-load /api/state reflects live dossier roadmapSummary on disk & todoOpenCount/todoDocOpenCount before visiting /api/task_todos
  const getStateBeforeTodos = await sidecar.request(`/api/state?workspace=${encodeURIComponent(env.repoDir)}`);
  assert.equal(getStateBeforeTodos.status, 200);
  const stateTask0 = (getStateBeforeTodos.json.tasks || []).find((tk) => tk.taskKey === t1.task.taskKey);
  assert.ok(stateTask0 && stateTask0.roadmapSummary);
  assert.equal(stateTask0.roadmapSummary.total, 1, 'State task card progress aligns with View D Roadmap on disk');
  assert.equal(stateTask0.roadmapSummary.done, 0);
  assert.equal(getStateBeforeTodos.json.todoOpenCount, 3, 'todoOpenCount equals combined 2 task + 1 doc open items');
  assert.equal(getStateBeforeTodos.json.todoDocOpenCount, 1, 'todoDocOpenCount reflects mounted checklist before Todos tab visit');

  // 3. GET /api/task_todos returns rev 41 + 51 caps + 2 sources
  const getTodos = await sidecar.request(`/api/task_todos?${qs}`);
  assert.equal(getTodos.status, 200);
  assert.equal(getTodos.json.serverInfo.apiRevision, 47);
  assert.equal(getTodos.json.serverInfo.capabilities.length, 58);
  assert.equal(getTodos.json.sources.length, 2);
  const taskSrc = getTodos.json.sources.find((s) => s.kind === 'task');
  const docSrc = getTodos.json.sources.find((s) => s.kind === 'checklist_doc');
  assert.ok(taskSrc && docSrc);
  const stepATodo = taskSrc.todos.find((td) => td.text === 'Task open step A');
  assert.ok(stepATodo && stepATodo.todoIndex === 1 && stepATodo.inTodosSection === true);

  // P2-2 over HTTP: writing unmounted workspace README.md fails with 403
  const readmeShaHttp = tasksMod.computeDossierContentSha256(readFileSync(join(env.repoDir, 'README.md'), 'utf8'));
  const unauthDoc = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspacePath: env.repoDir,
      action: 'add_doc_todo',
      filePath: 'README.md',
      text: 'Injected',
      expectedBaseSha256: readmeShaHttp,
    }),
  });
  assert.equal(unauthDoc.status, 403);

  // P1-1 over HTTP: toggling Roadmap todo with pre-section checkbox using includeAllSections: true succeeds (no 409)
  const togTaskSec = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspacePath: env.repoDir,
      action: 'toggle_todo',
      taskId: t1.task.taskKey,
      todoIndex: stepATodo.todoIndex,
      lineIndex: stepATodo.lineIndex,
      lineHash: stepATodo.lineHash,
      checked: true,
      expectedBaseSha256: taskSrc.contentSha256,
      includeAllSections: true,
    }),
  });
  assert.equal(togTaskSec.status, 200);
  const dossierAfterToggle = readFileSync(dossierPath, 'utf8');
  assert.equal(dossierAfterToggle.includes('- [ ] Pre-section setup check'), true);
  assert.equal(dossierAfterToggle.includes('- [x] Task open step A'), true);
  // Restore unchecked using refreshed lineHash from togTaskSec.json.dossier.todos[1]
  const stepAAfterTog = togTaskSec.json.dossier.todos.find((td) => td.todoIndex === stepATodo.todoIndex);
  assert.ok(stepAAfterTog);
  const resetTaskSec = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspacePath: env.repoDir,
      action: 'toggle_todo',
      taskId: t1.task.taskKey,
      todoIndex: stepAAfterTog.todoIndex,
      lineIndex: stepAAfterTog.lineIndex,
      lineHash: stepAAfterTog.lineHash,
      checked: false,
      expectedBaseSha256: togTaskSec.json.dossier.contentSha256,
      includeAllSections: true,
    }),
  });
  assert.equal(resetTaskSec.status, 200);
  const getTodosAfterReset = await sidecar.request(`/api/task_todos?${qs}`);
  const taskSrcFresh = getTodosAfterReset.json.sources.find((s) => s.kind === 'task');

  // 4. Stale expectedBaseSha256 rejected with 409 without mutating disk or invoking LS/agentapi
  ls.clearCalls();
  const staleAdvance = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspacePath: env.repoDir,
      action: 'advance_multi_todos',
      items: [{ sourceId: docSrc.sourceId, selector: docSrc.todos[0].selector, expectedBaseSha256: '0'.repeat(64) }],
    }),
  });
  assert.equal(staleAdvance.status, 409);
  assert.equal(ls.calls.length, 0);
  assert.equal(existsSync(agentLog), false);

  // 5. Cross-source advance_multi_todos sends [BOARD_TODO_ADVANCE] containing both task & checklist doc items
  const advOk = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspacePath: env.repoDir,
      action: 'advance_multi_todos',
      note: 'Prioritize tonight',
      items: [
        { sourceId: taskSrcFresh.sourceId, selector: taskSrcFresh.todos[1].selector, expectedBaseSha256: taskSrcFresh.contentSha256 },
        { sourceId: docSrc.sourceId, selector: docSrc.todos[0].selector, expectedBaseSha256: docSrc.contentSha256 },
      ],
    }),
  });
  assert.equal(advOk.status, 200);
  assert.equal(advOk.json.ok, true);
  assert.equal(advOk.json.sentCount, 2);
  const deliveredRaw = readFileSync(agentLog, 'utf8');
  assert.equal(deliveredRaw.includes('BOARD_TODO_ADVANCE'), true);
  assert.equal(deliveredRaw.includes('Task open step A'), true);
  assert.equal(deliveredRaw.includes('Pack gimbal battery'), true);

  // 6. Toggle doc todo -> Add doc todo -> Unmount preserves disk file
  const togRes = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspacePath: env.repoDir,
      action: 'toggle_doc_todo',
      docId: mountedDocId,
      selector: docSrc.todos[0].selector,
      checked: true,
      expectedBaseSha256: docSrc.contentSha256,
    }),
  });
  assert.equal(togRes.status, 200);
  const addRes = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspacePath: env.repoDir,
      action: 'add_doc_todo',
      docId: mountedDocId,
      text: 'Verify SD card free space',
      expectedBaseSha256: togRes.json.contentSha256,
    }),
  });
  assert.equal(addRes.status, 200);
  const unmountRes = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspacePath: env.repoDir,
      action: 'unmount_checklist_doc',
      docId: mountedDocId,
    }),
  });
  assert.equal(unmountRes.status, 200);
  assert.equal(existsSync(extDoc), true, 'Unmounting must never delete file on disk');
  assert.equal(readFileSync(extDoc, 'utf8').includes('- [x] Pack gimbal battery'), true);
  assert.equal(readFileSync(extDoc, 'utf8').includes('- [ ] Verify SD card free space'), true);
});

test('Frontend VM E2E: 4-tab isolation, List/Gantt dual views, View D Focus/Hide, decision jump, dispatch prefill, XSS & graceful legacy hide (#94)', async () => {
  const samplePayload = {
    ok: true,
    scopeKey: 'ws:/repo-todo-wb',
    counts: { total: 4, done: 1, open: 3, next: 1, running: 1, backlog: 1 },
    sources: [
      {
        sourceId: 'tsk-078',
        kind: 'task',
        taskKey: 'tsk-078',
        localId: 'tsk-078',
        title: 'Field Shooting & Todo Workbench',
        status: 'active',
        contentSha256: 'a'.repeat(64),
        doneCount: 1,
        totalCount: 3,
        openCount: 2,
        pendingDecisionIds: ['dec-001'],
        activeThreads: [
          {
            threadId: 'th-run-1',
            localId: 'thr-002',
            runState: 'running',
            createdAt: new Date(Date.now() - 300_000).toISOString(),
            updatedAt: new Date().toISOString(),
            durationMs: 300_000,
          },
        ],
        todos: [
          {
            todoIndex: 0,
            lineIndex: 3,
            selector: 'h0#0',
            lineHash: 'h0',
            checked: true,
            text: 'Done setup step',
            inTodosSection: true,
            sectionGroup: 'Phase 1',
            sectionHeading: 'Prep',
            sectionOrder: 0,
            noteLines: [],
            priorityTag: '',
            linkedThreadIds: [],
            lane: 'done',
          },
          {
            todoIndex: 1,
            lineIndex: 4,
            selector: 'h1#0',
            lineHash: 'h1',
            checked: false,
            text: 'Run focus shoot thr-002 & <img src=x onerror=alert(1)>',
            inTodosSection: false,
            sectionGroup: 'Phase 2',
            sectionHeading: 'Shooting',
            sectionOrder: 1,
            noteLines: ['Day 1: golden hour shot'],
            priorityTag: 'P0',
            linkedThreadIds: ['thr-002'],
            lane: 'running',
          },
          {
            todoIndex: 2,
            lineIndex: 5,
            selector: 'h2#0',
            lineHash: 'h2',
            checked: false,
            text: 'Color grade deliverable',
            inTodosSection: true,
            sectionGroup: 'Phase 2',
            sectionHeading: 'Post',
            sectionOrder: 2,
            noteLines: [],
            priorityTag: 'P1',
            linkedThreadIds: [],
            lane: 'backlog',
          },
        ],
      },
      {
        sourceId: 'tdoc-abc',
        kind: 'checklist_doc',
        mountKind: 'mounted',
        docId: 'tdoc-abc',
        filePath: '/repo-todo-wb/prep_todo_checklist.md',
        title: 'prep_todo_checklist',
        exists: true,
        contentSha256: 'b'.repeat(64),
        doneCount: 0,
        totalCount: 1,
        openCount: 1,
        pendingDecisionIds: [],
        activeThreads: [],
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            selector: 'd0#0',
            lineHash: 'd0',
            checked: false,
            text: 'Charge batteries before departure',
            inTodosSection: true,
            sectionGroup: 'Gear',
            sectionHeading: 'Power',
            sectionOrder: 0,
            noteLines: [],
            priorityTag: '',
            linkedThreadIds: [],
            lane: 'next',
          },
        ],
      },
    ],
  };

  const fullCaps = [
    'coordinator_tasks',
    'coordinator_task_dossier',
    'task_dossier_todo_edit',
    'task_dossier_todo_advance',
    'task_dossier_todo_reorder',
    'ui_prefs_persistence',
    'task_todos_workbench',
  ];
  const posted = [];
  const fetchState = {
    failTodos500: false,
    forceDossierConflict409: false,
    todosGetCount: 0,
    holdNextTodos: false,
    heldTodosResolvers: [],
    holdNextDossierAction: false,
    heldDossierActionResolvers: [],
    stateThreads: [],
    stateCoordinator: null,
    viewDDossier: null,
    viewDTask: null,
  };
  const harness = createFullTodoWorkbenchHarness({
    onFetch: (url, init) => {
      if (url.startsWith('/api/task_todos?')) {
        fetchState.todosGetCount += 1;
        if (fetchState.holdNextTodos) {
          fetchState.holdNextTodos = false;
          return new Promise((resolveFn) => {
            fetchState.heldTodosResolvers.push(() =>
              resolveFn({
                status: 200,
                body: { ...samplePayload, serverInfo: { apiRevision: 47, capabilities: fullCaps } },
              }),
            );
          });
        }
        if (fetchState.failTodos500) {
          return {
            status: 500,
            body: { ok: false, statusCode: 500, error: 'Temporary todo failure' },
          };
        }
        return { ...samplePayload, serverInfo: { apiRevision: 47, capabilities: fullCaps } };
      }
      if (url.startsWith('/api/task_todos_action')) {
        const body = JSON.parse(init.body || '{}');
        posted.push({ url, method: init.method, body });
        return {
          ok: true,
          action: body.action || 'advance_multi_todos',
          sentCount: 2,
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        const body = JSON.parse(init.body || '{}');
        posted.push({ url, method: init.method, body });
        if (fetchState.holdNextDossierAction) {
          fetchState.holdNextDossierAction = false;
          return new Promise((resolveFn) => {
            fetchState.heldDossierActionResolvers.push(() => {
              if (fetchState.forceDossierConflict409 && body.action === 'toggle_todo') {
                resolveFn({
                  status: 409,
                  body: {
                    ok: false,
                    action: 'toggle_todo',
                    statusCode: 409,
                    errorCode: 'dossier_conflict',
                    error: 'Conflict on disk',
                    serverInfo: { apiRevision: 47, capabilities: fullCaps },
                  },
                });
                return;
              }
              resolveFn({
                status: 200,
                body: {
                  ok: true,
                  action: body.action || 'toggle_todo',
                  ...(fetchState.viewDTask ? { task: fetchState.viewDTask } : {}),
                  ...(fetchState.viewDDossier ? { dossier: fetchState.viewDDossier } : {}),
                  serverInfo: { apiRevision: 47, capabilities: fullCaps },
                },
              });
            });
          });
        }
        if (fetchState.forceDossierConflict409 && body.action === 'toggle_todo') {
          return {
            status: 409,
            body: {
              ok: false,
              action: 'toggle_todo',
              statusCode: 409,
              errorCode: 'dossier_conflict',
              error: 'Conflict on disk',
              serverInfo: { apiRevision: 47, capabilities: fullCaps },
            },
          };
        }
        return {
          ok: true,
          action: body.action || 'toggle_todo',
          ...(fetchState.viewDTask ? { task: fetchState.viewDTask } : {}),
          ...(fetchState.viewDDossier ? { dossier: fetchState.viewDDossier } : {}),
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/task_dossier?')) {
        return {
          ok: true,
          ...(fetchState.viewDTask ? { task: fetchState.viewDTask } : {}),
          ...(fetchState.viewDDossier ? { dossier: fetchState.viewDDossier } : {}),
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/settings_save')) {
        const body = JSON.parse(init.body || '{}');
        posted.push({ url, method: init.method, body });
        return {
          ok: true,
          uiPrefs: { todoViewMode: 'gantt', todoGanttMode: 'time' },
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/state?')) {
        return {
          ok: true,
          scopeKey: 'ws:/repo-todo-wb',
          tasks: [
            {
              taskKey: 'tsk-078',
              localId: 'tsk-078',
              title: 'Field Shooting',
              status: 'active',
              roadmapSummary: { total: 3, done: 1, nextTodo: 'Run focus shoot' },
            },
          ],
          ...(fetchState.stateCoordinator ? { coordinator: fetchState.stateCoordinator } : {}),
          threads: Array.isArray(fetchState.stateThreads) ? fetchState.stateThreads : [],
          decisions: [
            {
              id: 'dec-001',
              title: 'Confirm location',
              options: [{ id: 'ok', label: 'Yes', action: 'send_coordinator' }],
            },
          ],
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      return { ok: true };
    },
  });

  // 1. Legacy backend fallback hides #tab-todos & switches away if requested
  harness.api.serverCapabilities = new Set(['coordinator_tasks']);
  harness.api.inspectServerInfo({ serverInfo: { apiRevision: 40, capabilities: ['coordinator_tasks'] } });
  assert.equal(harness.getEl('tab-todos').hidden, true);
  harness.api.switchBoardTab('todos');
  assert.equal(harness.api.currentTab, 'threads');

  // 2. Rev 41 capability reveals #tab-todos, renders badge from snap tasks without extra request, and preserves View D tab isolation
  harness.api.serverCapabilities = new Set([
    'coordinator_tasks',
    'coordinator_task_dossier',
    'task_dossier_todo_edit',
    'task_dossier_todo_advance',
    'ui_prefs_persistence',
    'task_todos_workbench',
  ]);
  harness.api.inspectServerInfo({ serverInfo: { apiRevision: 47, capabilities: [...harness.api.serverCapabilities] } });
  assert.equal(harness.getEl('tab-todos').hidden, false);
  const snapStub = {
    scopeKey: 'ws:/repo-todo-wb',
    tasks: [
      {
        taskKey: 'tsk-078',
        localId: 'tsk-078',
        title: 'Field Shooting',
        status: 'active',
        roadmapSummary: { total: 3, done: 1, nextTodo: 'Run focus shoot' },
      },
    ],
    threads: [],
    decisions: [
      {
        id: 'dec-001',
        title: 'Confirm location',
        options: [{ id: 'ok', label: 'Yes', action: 'send_coordinator' }],
      },
    ],
  };
  harness.api.lastSnap = snapStub;
  harness.api.cachedDecisions = snapStub.decisions;
  harness.api.renderBoard(snapStub);
  assert.equal(harness.getEl('cnt-todos').textContent, '2');

  // P2-4: Updating roadmapSummary in subsequent renderBoard refreshes #cnt-todos via nextHeaderKey
  const snapStub2 = {
    ...snapStub,
    tasks: [{ ...snapStub.tasks[0], roadmapSummary: { total: 4, done: 1, nextTodo: 'Run focus shoot' } }],
  };
  harness.api.renderBoard(snapStub2);
  assert.equal(harness.getEl('cnt-todos').textContent, '3');
  harness.api.renderBoard(snapStub);
  assert.equal(harness.getEl('cnt-todos').textContent, '2');

  // R3 visual polish assertions: first-render badge with todoDocOpenCount, underscore preservation, priority dedup, single dec pill per source, Gantt baseline & time bounds
  harness.api.taskTodosLoaded = false;
  harness.api.renderBoard({
    ...snapStub,
    todoOpenCount: 5,
    todoDocOpenCount: 3,
  });
  assert.equal(harness.getEl('cnt-todos').textContent, '5', 'First-render #cnt-todos sums task + doc open counts without double-counting before Todos tab load');

  const preservedTitle = harness.api.stripMarkdownForDispatchTitle(
    '`WhenCloudsClear_7th\\scripts\\ai_pipeline` in **01_Audio_Master** _italic note_ ~~old~~',
  );
  assert.equal(preservedTitle.includes('WhenCloudsClear_7th\\scripts\\ai_pipeline'), true);
  assert.equal(preservedTitle.includes('01_Audio_Master'), true);
  assert.equal(preservedTitle.includes('italic note'), true);
  assert.equal(preservedTitle.includes('_italic'), false);
  assert.equal(preservedTitle.includes('~'), false);

  assert.equal(harness.api.isDefaultDossierTodosHeading('当前待办与路线图'), true);
  assert.equal(harness.api.isDefaultDossierTodosHeading('Roadmap & Todos'), true);
  assert.equal(
    harness.api.formatTodoSectionBreadcrumb({ sectionGroup: '当前待办与路线图', sectionHeading: '' }, { kind: 'task' }),
    '',
  );
  assert.equal(
    harness.api.formatTodoSectionBreadcrumb({ sectionGroup: 'Section 1', sectionHeading: '1. JinFeng Shoot' }, { kind: 'checklist_doc' }),
    '1. JinFeng Shoot',
  );
  assert.equal(
    harness.api.formatTodoSectionBreadcrumb(
      { sectionGroup: 'Sec', sectionHeading: 'Phase 2 (`D:\\Pic\\01_Audio_Master`)' },
      { kind: 'checklist_doc' },
    ),
    'Phase 2 (D:\\Pic\\01_Audio_Master)',
    'Checklist sub-section breadcrumb strips raw backticks while preserving underscores and backslashes',
  );
  assert.equal(
    harness.api.stripTodoPriorityDisplayTokens('[P0] Confirm pricing in `01_Audio_Master`', 'P0'),
    'Confirm pricing in `01_Audio_Master`',
  );
  assert.equal(
    harness.api.stripTodoPriorityDisplayTokens('全量实拍 （最优先）', '最优先'),
    '全量实拍',
  );
  // R2 P1-2: Structural bold-preserving & backtick/suffix stripping without corrupting surrounding ** pairs
  const boldNestedUrgent = harness.api.stripTodoPriorityDisplayTokens(
    '**【最优先】川西四姑娘山 & 双桥沟（对应 S27-S29 全片高潮）**：',
    '最优先',
  );
  assert.equal(boldNestedUrgent, '**川西四姑娘山 & 双桥沟（对应 S27-S29 全片高潮）**：');
  const boldNestedUrgentHtml = harness.api.renderInlineMd(boldNestedUrgent);
  assert.equal(boldNestedUrgentHtml.includes('**'), false, 'No orphaned ** in bold nested priority strip');
  assert.equal(boldNestedUrgentHtml.includes('<strong>川西四姑娘山'), true);
  assert.equal(boldNestedUrgentHtml.includes('最优先'), false);

  const boldNestedP0 = harness.api.stripTodoPriorityDisplayTokens(
    '**P0 必买｜开通 Suno Pro 1 个月（约 ¥72 / $10）：立刻下载无损 WAV**。',
    'P0',
  );
  assert.equal(boldNestedP0, '**必买｜开通 Suno Pro 1 个月（约 ¥72 / $10）：立刻下载无损 WAV**。');
  const boldNestedP0Html = harness.api.renderInlineMd(boldNestedP0);
  assert.equal(boldNestedP0Html.includes('**'), false, 'No orphaned ** when P0 opens a bold sentence');
  assert.equal(boldNestedP0Html.includes('<strong>必买｜开通'), true);

  assert.equal(harness.api.stripTodoPriorityDisplayTokens('确认用 `P0` 完成实拍', 'P0'), '确认用 完成实拍');
  assert.equal(harness.api.stripTodoPriorityDisplayTokens('机位 A 至 E 五组定机位照片补拍 P0', 'P0'), '机位 A 至 E 五组定机位照片补拍');
  assert.equal(harness.api.stripTodoPriorityDisplayTokens('川西四姑娘山阴天 + 晴天参考图 最优先', '最优先'), '川西四姑娘山阴天 + 晴天参考图');

  // Protect View D #dossier-nav-tabs from switchBoardTab
  const dossierOverviewTab = harness.docObj.querySelector('#dossier-nav-tabs .nav-tab[data-dossier-view="overview"]');
  dossierOverviewTab.classList.add('active');
  harness.api.switchBoardTab('todos');
  assert.equal(harness.api.currentTab, 'todos');
  assert.equal(harness.getEl('todos-pane').hidden, false);
  assert.equal(harness.getEl('threads-pane').hidden, true);
  assert.equal(dossierOverviewTab.classList.contains('active'), true, 'Top nav switch must NOT strip View D .nav-tab active class');

  await harness.api.loadTaskTodos({ force: true });
  const pane = harness.getEl('todos-pane');
  assert.equal(pane.querySelector('img'), null, 'XSS payload must not create <img> DOM element');
  assert.equal(String(harness.getEl('pt-todos-body')._rawInnerHtml || '').includes('&lt;img src=x'), true);
  assert.equal(pane.querySelectorAll('.pt-todo-row').length, 3, 'Done items hidden by default in List view');
  // Decision pill renders once per source (tsk-078 has 2 open rows but only 1 decision pill)
  const decPillsInList = pane.querySelectorAll('.pt-todo-row [data-action="todos-jump-decision"]');
  assert.equal(decPillsInList.length, 1, 'Pending decision badge renders only once per task source in List view');
  // External checklist doc pill prefers sectionHeading ('Power') over group/heading concatenation
  const docRow = pane.querySelector('.pt-todo-row[data-source-id="tdoc-abc"]');
  assert.equal(docRow.querySelector('.pt-todo-sec-pill').textContent, 'Power');

  // P1-2: Unmount button MUST render when mountKind === 'mounted'
  assert.ok(pane.querySelector('[data-action="todos-unmount-doc"][data-source-id="tdoc-abc"]'));
  // P2-5: Task & doc source badges are clickable buttons
  assert.equal(pane.querySelector('.pt-todo-src-pill[data-action="todos-open-dossier"]').tagName, 'BUTTON');
  assert.equal(pane.querySelector('.pt-todo-src-pill[data-action="todos-open-doc"]').tagName, 'BUTTON');

  // P2-5: bodyOnly: true search filtering updates .pt-todos-lane-pill[data-lane] counts in place
  const searchInput = harness.getEl('pt-todos-search');
  searchInput.value = 'Color grade';
  searchInput.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(pane.querySelector('.pt-todos-lane-pill[data-lane="all"] .tabular').textContent, '1');
  assert.equal(pane.querySelector('.pt-todos-lane-pill[data-lane="backlog"] .tabular').textContent, '1');
  assert.equal(pane.querySelector('.pt-todos-lane-pill[data-lane="next"] .tabular').textContent, '0');
  searchInput.value = '';
  searchInput.dispatchEvent({ type: 'input', bubbles: true });

  // Toggle completed shows all 4 rows
  pane.querySelector('[data-action="todos-toggle-done"]').click();
  assert.equal(pane.querySelectorAll('.pt-todo-row').length, 4);
  pane.querySelector('[data-action="todos-toggle-done"]').click();

  // Expand notes -> reveals Day 1 sub-instruction
  pane.querySelector('[data-action="todos-toggle-notes"]').click();
  assert.ok(pane.querySelector('.pt-todo-notes').textContent.includes('Day 1: golden hour shot'));

  // P1-5: Select item then hit 409 dossier_conflict on toggle -> rolls back checked, doneCount, openCount & todoSelectedMap
  const firstSelBtn = pane.querySelector('.pt-todo-row[data-item-key="tsk-078::h1#0"] [data-action="todos-select"]');
  firstSelBtn.click();
  assert.equal(harness.api.todoSelectedMap.has('tsk-078::h1#0'), true);
  fetchState.forceDossierConflict409 = true;
  pane.querySelector('.pt-todo-row[data-item-key="tsk-078::h1#0"] [data-action="todos-toggle"]').click();
  await new Promise((r) => setTimeout(r, 30));
  fetchState.forceDossierConflict409 = false;
  const rolledSrc = harness.api.taskTodosData.sources.find((s) => s.sourceId === 'tsk-078');
  const rolledItem = rolledSrc.todos.find((td) => td.selector === 'h1#0');
  assert.equal(rolledItem.checked, false, '409 rollback restores td.checked');
  assert.equal(rolledSrc.doneCount, 1, '409 rollback restores doneCount');
  assert.equal(rolledSrc.openCount, 2, '409 rollback restores openCount');
  assert.equal(harness.api.todoSelectedMap.has('tsk-078::h1#0'), true, '409 rollback keeps multi-select item');
  pane.querySelector('[data-action="todos-clear-select"]').click();

  // Cross-source multi-select + floating batch advance bar
  const selBtns = pane.querySelectorAll('[data-action="todos-select"]');
  selBtns[0].click();
  selBtns[1].click();
  assert.ok(pane.querySelector('#pt-todos-batch-float'), 'Floating multi-select bar appears');
  pane.querySelector('[data-action="todos-batch-advance"]').click();
  await new Promise((r) => setTimeout(r, 25));
  const batchPost = posted.find((p) => p.url === '/api/task_todos_action' && p.body.action === 'advance_multi_todos');
  assert.ok(batchPost, 'Cross-task batch advance POST issued');
  assert.equal(batchPost.method, 'POST');
  assert.equal(batchPost.body.items.length, 2);

  // P1-1: Clicking task checkbox even when inTodosSection === true ALWAYS passes includeAllSections: true
  const inSectionChk = pane.querySelector('.pt-todo-row[data-item-key="tsk-078::h2#0"] [data-action="todos-toggle"]');
  assert.ok(inSectionChk);
  inSectionChk.click();
  await new Promise((r) => setTimeout(r, 25));
  const toggleTaskPost = posted.findLast((p) => p.url === '/api/task_dossier_action' && p.body.action === 'toggle_todo');
  assert.ok(toggleTaskPost);
  assert.equal(toggleTaskPost.body.todoIndex, 2);
  assert.equal(toggleTaskPost.body.includeAllSections, true);

  // P1-2: Clicking mounted doc Unmount button calls POST /api/task_todos_action unmount_checklist_doc
  pane.querySelector('[data-action="todos-unmount-doc"][data-source-id="tdoc-abc"]').click();
  await new Promise((r) => setTimeout(r, 25));
  const unmountPost = posted.find((p) => p.url === '/api/task_todos_action' && p.body.action === 'unmount_checklist_doc');
  assert.ok(unmountPost);
  assert.equal(unmountPost.body.docId, 'tdoc-abc');

  // Switch to Refined D Gantt view + semantic Phase headers + checklist doc sub-section & step label + time submode + summary bar bounds + Inspector top header layout
  pane.querySelector('[data-action="todos-set-view"][data-view="gantt"]').click();
  assert.equal(harness.api.todoViewMode, 'gantt');
  assert.ok(pane.querySelector('.pt-gantt-surface'));
  assert.ok(pane.querySelector('.pt-gantt-legend'), 'Gantt legend renders');
  assert.equal(pane.querySelector('.pt-gantt-src-tag[data-action="todos-open-dossier"]').tagName, 'BUTTON');
  // Phase mode uses 6 semantic column headers and left:50% baseline matching first next bar
  const phaseCols = [...pane.querySelectorAll('.pt-gantt-header .pt-gantt-grid-cols span')].map((s) => s.textContent);
  assert.equal(phaseCols[0], 'Done');
  assert.equal(phaseCols[3], 'Focus Now');
  assert.equal(pane.querySelector('.pt-gantt-now-badge').getAttribute('style').includes('left:50%'), true);
  assert.equal(pane.querySelector('.pt-gantt-row.is-subsec .pt-gantt-left-cell.is-subsec').textContent, 'Power');
  const docBar = pane.querySelector('.pt-gantt-row[data-item-key="tdoc-abc::d0#0"] .pt-gantt-bar');
  assert.equal(docBar.getAttribute('style').includes('left:50%'), true, 'First focus next bar aligns at exact 50% baseline');
  assert.equal(docBar.querySelector('.pt-gantt-bar-label').textContent, 'Charge batteries before departure', 'Checklist doc bar shows own item text, not section heading');

  // R3/R4 [P1 + P2-1]: Narrow viewport auto-focuses baseline on time switch (consuming autoScroll flag), then preserves manual scroll across silent refresh & step click
  harness.docObj.__ganttLayoutSpec = { scrollWidth: 640, clientWidth: 336, leftCellWidth: 138 };
  pane.querySelector('[data-action="todos-set-gantt-mode"][data-gantt-mode="time"]').click();
  assert.equal(harness.api.todoGanttMode, 'time');
  assert.equal(harness.api.todoGanttAutoScrollPending, false, 'Auto-focus clears pending flag when container overflows');
  const timeCols = [...pane.querySelectorAll('.pt-gantt-header .pt-gantt-grid-cols span')].map((s) => s.textContent);
  assert.equal(timeCols.includes('Now'), false, 'Time mode does not render duplicate Now column tick under badge');
  assert.equal(timeCols.some((c) => c.includes('%')), false, 'Time mode avoids raw +20%..+80% ticks');
  assert.equal(timeCols[4], 'Near Term');
  assert.equal(timeCols[5], 'Follow-up');
  assert.equal(pane.querySelector('.pt-gantt-now-badge').textContent, 'Now');
  assert.equal(pane.querySelector('.pt-gantt-now-badge').getAttribute('style').includes('left:68%'), true);
  const timeDocSummaryStyle = pane.querySelector('.pt-gantt-row[data-source-id="tdoc-abc"] .pt-gantt-summary-bar').getAttribute('style');
  assert.equal(timeDocSummaryStyle.includes('left:68%'), true, 'Time summary bar spans real child step bounds');
  const scrollTargetEl = pane.querySelector('.pt-gantt-scroll');
  assert.equal(scrollTargetEl.scrollLeft > 0, true, 'Narrow viewport Gantt auto-scrolls baseline into visible viewport');
  scrollTargetEl.scrollLeft = 247;
  scrollTargetEl.scrollTop = 44;
  await harness.api.loadTaskTodos({ force: true, silent: true });
  const scrollAfterSilent = pane.querySelector('.pt-gantt-scroll');
  assert.equal(scrollAfterSilent.scrollLeft, 247, 'Silent /api/task_todos refresh preserves Gantt scrollLeft');
  assert.equal(scrollAfterSilent.scrollTop, 44, 'Silent /api/task_todos refresh preserves Gantt scrollTop');
  const openBar = pane.querySelector('.pt-gantt-row[data-item-key="tsk-078::h1#0"] .pt-gantt-bar');
  assert.ok(openBar);
  openBar.click();
  const scrollAfterInsp = pane.querySelector('.pt-gantt-scroll');
  assert.equal(scrollAfterInsp.scrollLeft, 247, 'Gantt step Inspector click preserves scrollLeft');
  assert.equal(scrollAfterInsp.scrollTop, 44, 'Gantt step Inspector click preserves scrollTop');
  delete harness.docObj.__ganttLayoutSpec;
  assert.ok(pane.querySelector('.pt-gantt-inspector .pt-gantt-insp-hdr'), 'Inspector wraps header top + actions cleanly');
  assert.equal(Boolean(pane.querySelector('.pt-gantt-inspector').classList.contains('is-empty')), false);
  // P1-3: Click Inspector button (<button data-action="todos-toggle">) -> fires toggle_todo checked: true
  const postedLenBeforeInsp = posted.length;
  pane.querySelector('.pt-gantt-inspector [data-action="todos-toggle"]').click();
  await new Promise((r) => setTimeout(r, 25));
  const inspOpenToggle = posted.slice(postedLenBeforeInsp).find((p) => p.body?.action === 'toggle_todo');
  assert.ok(inspOpenToggle);
  assert.equal(inspOpenToggle.body.checked, true);

  // P1-3: Completed item Inspector shows todoMarkOpenBtn ('Reopen') instead of Show Completed & toggles checked: false
  pane.querySelector('[data-action="todos-toggle-done"]').click();
  const doneBar = pane.querySelector('.pt-gantt-row[data-item-key="tsk-078::h0#0"] .pt-gantt-bar');
  assert.ok(doneBar);
  doneBar.click();
  const reopenBtn = pane.querySelector('.pt-gantt-inspector [data-action="todos-toggle"]');
  assert.equal(reopenBtn.textContent.trim(), 'Reopen');
  const postedLenBeforeReopen = posted.length;
  reopenBtn.click();
  await new Promise((r) => setTimeout(r, 25));
  const inspReopenToggle = posted.slice(postedLenBeforeReopen).find((p) => p.body?.action === 'toggle_todo');
  assert.ok(inspReopenToggle);
  assert.equal(inspReopenToggle.body.checked, false);
  pane.querySelector('[data-action="todos-toggle-done"]').click();

  // P2-5 + decision jump: collapse decisions panel + empty cachedDecisions (fallback to lastSnap.decisions) -> click expands & adds .dec-highlight
  harness.api.decisionsPanelCollapsed = true;
  harness.getEl('decisions-panel').classList.add('collapsed');
  harness.api.lastSnap = snapStub;
  harness.api.cachedDecisions = [];
  const decBtn = pane.querySelector('[data-action="todos-jump-decision"]');
  assert.ok(decBtn);
  decBtn.click();
  assert.equal(harness.api.currentTab, 'threads');
  assert.equal(harness.getEl('decisions-panel').classList.contains('collapsed'), false);
  const jumpedDecCard = harness.getEl('decisions-panel').querySelector('.decision-card[data-decision-id="dec-001"]');
  assert.ok(jumpedDecCard);
  assert.equal(jumpedDecCard.classList.contains('dec-highlight'), true);

  // P1-7: Prefilled dispatch drawer clears cleanly on tab switch/close and workspace switch + non-task clears f-task
  harness.api.openDispatchDrawerForTodo({
    taskKey: 'tsk-078',
    taskLocalId: 'tsk-078',
    taskTitle: 'Field Shooting',
    todoText: 'Run focus shoot `v2`',
    sectionHeading: 'Phase 2 / Shooting',
  });
  assert.ok(harness.getEl('dispatch-drawer').classList.contains('open'));
  assert.ok(harness.getEl('f-title').value.includes('[tsk-078] Run focus shoot v2'));
  assert.ok(harness.getEl('f-prompt').value.includes('Phase 2 / Shooting'));
  assert.equal(harness.api.dispatchPrefilledFromTodo, true);
  harness.api.switchBoardTab('library');
  assert.equal(harness.getEl('dispatch-drawer').classList.contains('open'), false);
  assert.equal(harness.getEl('f-title').value, '');
  assert.equal(harness.getEl('f-prompt').value, '');
  assert.equal(harness.getEl('f-task').value, '');
  assert.equal(harness.api.dispatchPrefilledFromTodo, false);

  const elTaskPre = harness.getEl('f-task');
  if (!elTaskPre.querySelector('option[value="tsk-078"]')) {
    const optEl = harness.docObj.createElement('option');
    optEl.setAttribute('value', 'tsk-078');
    optEl.value = 'tsk-078';
    optEl.textContent = 'tsk-078';
    elTaskPre.appendChild(optEl);
  }
  elTaskPre.value = 'tsk-078';
  assert.equal(elTaskPre.value, 'tsk-078');
  harness.api.openDispatchDrawerForTodo({
    taskKey: '',
    taskLocalId: 'prep.md',
    taskTitle: 'External Checklist',
    todoText: 'Pack tripod',
    sourcePath: '/repo-todo-wb/prep_todo_checklist.md',
  });
  assert.equal(harness.getEl('f-task').value, '');
  harness.api.workspace = '/repo-todo-wb';
  harness.api.resetScopeOnWorkspaceChange('/repo-other-wb');
  assert.equal(harness.getEl('f-title').value, '');
  assert.equal(harness.getEl('f-prompt').value, '');
  assert.equal(harness.api.dispatchPrefilledFromTodo, false);

  // P1-4: Same-board conversation switch (workspace='', belongsToCurrentBoard===true, scopeEpoch++) preserves loading until settle, then unlocks in finally
  harness.api.workspace = '';
  fetchState.stateCoordinator = { conversationId: 'conv-main' };
  fetchState.stateThreads = [{ threadId: 'th-1', conversationId: 'conv-other-same-board' }];
  harness.api.lastSnap = {
    ...snapStub,
    scopeKey: 'conv:conv-main',
    coordinator: fetchState.stateCoordinator,
    threads: fetchState.stateThreads,
  };
  harness.api.switchBoardTab('todos');
  await new Promise((r) => setTimeout(r, 15));
  harness.api.lastSnap = {
    ...snapStub,
    scopeKey: 'conv:conv-main',
    coordinator: fetchState.stateCoordinator,
    threads: fetchState.stateThreads,
  };
  fetchState.holdNextTodos = true;
  const inflightLoad = harness.api.loadTaskTodos({ force: true });
  assert.equal(harness.api.taskTodosLoading, true);
  await new Promise((r) => setTimeout(r, 15));
  const epochBeforeSameBoard = harness.api.scopeEpoch;
  harness.api.resetScopeOnConversationChange('conv-other-same-board');
  assert.equal(harness.api.scopeEpoch, epochBeforeSameBoard + 1);
  assert.equal(harness.api.taskTodosLoading, true, 'same-board switch does not reset taskTodosLoading prematurely');
  while (fetchState.heldTodosResolvers.length > 0) {
    fetchState.heldTodosResolvers.shift()();
  }
  await inflightLoad;
  assert.equal(harness.api.taskTodosLoading, false, 'finally unlocks taskTodosLoading even after epoch increment');
  fetchState.stateCoordinator = null;
  fetchState.stateThreads = [];

  harness.api.switchBoardTab('threads');
  harness.api.workspace = '/repo-backoff-prev';
  harness.api.resetScopeOnWorkspaceChange('/repo-todo-wb');
  await harness.api.refreshBoard(true);
  fetchState.failTodos500 = true;
  harness.api.switchBoardTab('todos');
  await harness.api.loadTaskTodos({ force: true });
  assert.ok(harness.api.taskTodosError);
  const getsAfterErr = fetchState.todosGetCount;
  await harness.api.refreshBoard(false);
  assert.equal(fetchState.todosGetCount, getsAfterErr, 'refreshBoard respects 10s failure backoff');
  fetchState.failTodos500 = false;
  pane.querySelector('[data-action="todos-retry"]').click();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(fetchState.todosGetCount > getsAfterErr, true, 'Manual Retry bypasses failure backoff');

  // P1-6: View D Roadmap Upgrade + Hide Completed + #66 reorder/drag/edit cleanup
  fetchState.viewDTask = snapStub.tasks[0];
  fetchState.viewDDossier = {
    exists: true,
    contentSha256: 'c'.repeat(64),
    content: '## Roadmap & Todos\n- [x] Done 0\n- [ ] **【最优先】川西备机（`P0` 必带）** 最优先 thr-002\n- [x] Done 2\n- [ ] Open 3\n',
    todos: [
      { todoIndex: 0, lineIndex: 1, lineHash: 'a0', checked: true, text: 'Done 0' },
      { todoIndex: 1, lineIndex: 2, lineHash: 'a1', checked: false, text: '**【最优先】川西备机（`P0` 必带）** 最优先 thr-002', priorityTag: 'P0', linkedThreadIds: ['thr-002'] },
      { todoIndex: 2, lineIndex: 3, lineHash: 'a2', checked: true, text: 'Done 2' },
      { todoIndex: 3, lineIndex: 4, lineHash: 'a3', checked: false, text: 'Open 3' },
    ],
    roadmapSummary: { total: 4, done: 2, nextTodo: '**【最优先】川西备机（`P0` 必带）** 最优先 thr-002' },
  };
  harness.api.openDossierTaskKey = 'tsk-078';
  harness.api.dossierData = {
    task: fetchState.viewDTask,
    dossier: fetchState.viewDDossier,
  };
  harness.api.lastSnap = {
    ...snapStub,
    threads: [
      {
        threadId: 'th-real-uuid-461',
        localId: 'thr-461',
        taskId: 'tsk-078',
        runState: 'RUN_STATE_RUNNING',
      },
    ],
    decisions: [
      {
        id: 'dec-249',
        threadId: 'th-real-uuid-461',
        title: 'Confirm location props',
        options: [{ id: 'ok', label: 'Yes', action: 'send_coordinator' }],
      },
    ],
  };
  harness.api.cachedDecisions = harness.api.lastSnap.decisions;
  harness.api.bindTaskDossierEvents(harness.docObj);
  harness.api.applyLocale('zh-CN');
  assert.equal(harness.getEl('lbl-dossier-edit-main').textContent, '在主窗编辑');
  harness.api.applyLocale('en');
  harness.api.renderTaskDossierOverviewPane();
  const ovPane = harness.getEl('dossier-pane-overview');
  assert.ok(ovPane.querySelector('.pt-dossier-next-card'), 'View D renders Focused Next Step card');
  assert.ok(ovPane.querySelector('.pt-dossier-next-card .pt-todo-prio-pill.is-p0'), 'Focus card priority pill carries .is-p0 class');
  const nextTextPlain = ovPane.querySelector('.pt-dossier-next-text').textContent;
  assert.ok(nextTextPlain.includes('川西备机'));
  assert.equal(nextTextPlain.includes('**'), false, 'No orphaned ** in View D focus card display');
  assert.equal(nextTextPlain.includes('P0'), false, 'Priority pill deduplicated in View D focus card display without mutating raw text');
  assert.equal(nextTextPlain.includes('最优先'), false);
  const viewDRow1TextEl = ovPane.querySelector('.pt-dossier-todo-item[data-todo-index="1"] .pt-dossier-todo-text');
  assert.ok(viewDRow1TextEl.querySelector('.pt-todo-prio-pill.is-p0'), 'View D interactive todo row renders .pt-todo-prio-pill.is-p0');
  assert.ok(viewDRow1TextEl.querySelector('strong'), 'View D todo row keeps intact <strong> bold span');
  assert.equal(viewDRow1TextEl.textContent.includes('**'), false, 'View D todo row has no orphaned **');
  assert.equal(viewDRow1TextEl.textContent.includes('最优先'), false, 'View D todo row strips duplicate suffix 最优先');
  assert.equal(fetchState.viewDDossier.todos[1].text, '**【最优先】川西备机（`P0` 必带）** 最优先 thr-002');
  const rmNextSup = ovPane.querySelector('.pt-dossier-roadmap-next');
  assert.ok(rmNextSup && rmNextSup.classList.contains('is-superseded') && rmNextSup.hidden, 'Legacy next line hidden when Focus card shown');
  assert.ok(ovPane.querySelector('.pt-dossier-next-card .pt-dossier-next-thr[data-thread-id="thr-002"]'), 'Focus card shows todo linked thread pill');
  assert.ok(ovPane.querySelector('.pt-dossier-next-card .pt-dossier-next-thr[data-thread-id="thr-461"]'), 'Focus card shows RUN_STATE_RUNNING thread pill');
  const focusDecBtn = ovPane.querySelector('.pt-dossier-next-card [data-action="todos-jump-decision"][data-decision-id="dec-249"]');
  assert.ok(focusDecBtn, 'Focus card shows decision mapped via threadId (no explicit dec.taskId required)');
  focusDecBtn.click();
  assert.equal(harness.api.openDossierTaskKey, '', 'Jumping to decision from View D closes dossier view');
  assert.equal(harness.api.currentTab, 'threads');
  harness.api.openDossierTaskKey = 'tsk-078';
  harness.api.dossierData = {
    task: fetchState.viewDTask,
    dossier: fetchState.viewDDossier,
  };
  harness.api.renderTaskDossierOverviewPane();
  assert.equal(ovPane.querySelectorAll('.pt-dossier-todo-item').length, 4);
  // Selecting a View D todo adds .has-selection to .pt-dossier-todo-list
  ovPane.querySelector('.pt-dossier-todo-item[data-todo-index="1"] [data-action="dossier-todo-select"]').click();
  assert.equal(ovPane.querySelector('.pt-dossier-todo-list').classList.contains('has-selection'), true);
  ovPane.querySelector('[data-action="dossier-todo-clear-select"]').click();

  // Editing hidden completed item cancels cleanly when enabling Hide Completed
  harness.api.dossierTodoEditIndex = 0;
  ovPane.querySelector('[data-action="dossier-todo-toggle-hide-done"]').click();
  assert.equal(harness.api.dossierTodoEditIndex, -1, 'Enabling Hide Completed cancels editing on hidden done item');
  const visibleRows = ovPane.querySelectorAll('.pt-dossier-todo-item');
  assert.equal(visibleRows.length, 2, 'Hide Completed filters out done0 and done2');
  assert.equal(visibleRows[0].querySelector('[data-action="dossier-todo-move-up"]').disabled, true, 'First visible row cannot move up into hidden item');
  assert.equal(visibleRows[0].querySelector('[data-action="dossier-todo-move-down"]').disabled, false);

  // Move-down on Open 1 jumps across hidden Done 2 directly to Open 3 (toTodoIndex === 3)
  const lenBeforeReorder = posted.length;
  visibleRows[0].querySelector('[data-action="dossier-todo-move-down"]').click();
  await new Promise((r) => setTimeout(r, 25));
  const moveDownPost = posted.slice(lenBeforeReorder).find((p) => p.body?.action === 'reorder_todo');
  assert.ok(moveDownPost);
  assert.equal(moveDownPost.body.fromTodoIndex, 1);
  assert.equal(moveDownPost.body.toTodoIndex, 3);

  // Pointer drag on visible rows maps DOM via data-todo-index (never itemEls[arrayIdx])
  const visDom = ovPane.querySelectorAll('.pt-dossier-todo-item');
  visDom[0]._rect = { top: 100, bottom: 130, height: 30, left: 0, right: 200, width: 200 };
  visDom[1]._rect = { top: 140, bottom: 170, height: 30, left: 0, right: 200, width: 200 };
  const dragHandle0 = visDom[0].querySelector('[data-action="dossier-todo-drag"]');
  const lenBeforeDrag = posted.length;
  dragHandle0.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 7, clientX: 10, clientY: 115, bubbles: true });
  harness.docObj.dispatchEvent({ type: 'pointermove', pointerId: 7, clientX: 10, clientY: 165 });
  harness.docObj.dispatchEvent({ type: 'pointerup', pointerId: 7, clientX: 10, clientY: 165 });
  await new Promise((r) => setTimeout(r, 25));
  const dragPost = posted.slice(lenBeforeDrag).find((p) => p.body?.action === 'reorder_todo');
  assert.ok(dragPost, 'Pointer drag with Hide Completed dispatches reorder_todo');
  assert.equal(dragPost.body.fromTodoIndex, 1);
  assert.equal(dragPost.body.toTodoIndex, 3);

  // When all todos are done, Focus Next card disappears automatically
  harness.api.dossierData.dossier.todos.forEach((td) => {
    td.checked = true;
  });
  harness.api.dossierData.dossier.roadmapSummary = { total: 4, done: 4, nextTodo: '' };
  harness.api.renderTaskDossierOverviewPane();
  assert.equal(ovPane.querySelector('.pt-dossier-next-card'), null);

  // Mount checklist modal uses #pt-modal without native dialogs
  harness.api.openMountChecklistDocModal();
  assert.equal(harness.getEl('pt-modal-mount-doc-box').hidden, false);
  harness.getEl('pt-modal-close').click();
  assert.equal(harness.nativeDialogs.length, 0);

  // R2 [P2-2]: focusout deferred silent render does not swallow first button click inside #todos-pane, and flushes after 180ms when blurred outside
  samplePayload.sources[0].todos[1].checked = false;
  samplePayload.sources[0].doneCount = 1;
  samplePayload.sources[0].openCount = 2;
  harness.api.workspace = '/repo-todo-wb';
  harness.api.resetScopeOnWorkspaceChange('/repo-todo-focusout');
  harness.api.switchBoardTab('todos');
  harness.api.setTodoViewMode('list', { persist: false });
  await harness.api.loadTaskTodos({ force: true });
  pane.querySelector('.pt-todo-row[data-item-key="tsk-078::h1#0"] [data-action="todos-select"]').click();
  const noteInput = harness.getEl('pt-todos-batch-note');
  assert.ok(noteInput);
  noteInput.focus();
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(harness.api.taskTodosDeferredSilentRender, true, 'silent refresh defers while batch note input has focus');
  const advBtnBeforeBlur = pane.querySelector('[data-action="todos-batch-advance"]');
  assert.ok(advBtnBeforeBlur);
  noteInput.blur();
  noteInput.dispatchEvent({ type: 'focusout', relatedTarget: advBtnBeforeBlur, bubbles: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    pane.querySelector('[data-action="todos-batch-advance"]'),
    advBtnBeforeBlur,
    'focusout must not replace action button in a microtask before click fires',
  );
  const postedLenBeforeBlurClick = posted.length;
  advBtnBeforeBlur.click();
  await new Promise((r) => setTimeout(r, 25));
  const batchAfterFocusout = posted
    .slice(postedLenBeforeBlurClick)
    .find((p) => p.url === '/api/task_todos_action' && p.body?.action === 'advance_multi_todos');
  assert.ok(batchAfterFocusout, 'First click on [data-action="todos-batch-advance"] fires after focusout');

  // Blurred outside pane with no click: deferred silent render flushes after ~180ms
  pane.querySelector('.pt-todo-row[data-item-key="tsk-078::h1#0"] [data-action="todos-select"]').click();
  const noteInput2 = harness.getEl('pt-todos-batch-note');
  assert.ok(noteInput2);
  noteInput2.focus();
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(harness.api.taskTodosDeferredSilentRender, true);
  noteInput2.blur();
  noteInput2.dispatchEvent({ type: 'focusout', relatedTarget: null, bubbles: true });
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(harness.api.taskTodosDeferredSilentRender, false, 'Deferred silent render flushes cleanly after delay');

  // R2 [P1-1]: Cross-project switch during failing toggle must not restore Project A selection into Project B todoSelectedMap
  harness.api.workspace = '/repo-proj-a';
  harness.api.resetScopeOnWorkspaceChange('/repo-proj-a2');
  harness.api.switchBoardTab('todos');
  await harness.api.loadTaskTodos({ force: true });
  pane.querySelector('.pt-todo-row[data-item-key="tsk-078::h1#0"] [data-action="todos-select"]').click();
  assert.equal(harness.api.todoSelectedMap.has('tsk-078::h1#0'), true);
  fetchState.holdNextDossierAction = true;
  fetchState.forceDossierConflict409 = true;
  const inflightToggleBtn = pane.querySelector('.pt-todo-row[data-item-key="tsk-078::h1#0"] [data-action="todos-toggle"]');
  inflightToggleBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(harness.api.todoSelectedMap.has('tsk-078::h1#0'), false);
  // Switch from Project A to Project B while Project A toggle is still in flight
  harness.api.resetScopeOnWorkspaceChange('/repo-proj-b');
  harness.api.todoSelectedMap.set('proj-b::h0#0', { sourceId: 'proj-b', text: 'Project B task' });
  while (fetchState.heldDossierActionResolvers.length > 0) {
    fetchState.heldDossierActionResolvers.shift()();
  }
  await new Promise((r) => setTimeout(r, 30));
  fetchState.forceDossierConflict409 = false;
  assert.equal(
    harness.api.todoSelectedMap.has('tsk-078::h1#0'),
    false,
    'Project A failed toggle rollback must not pollute Project B todoSelectedMap',
  );
  assert.equal(
    harness.api.todoSelectedMap.has('proj-b::h0#0'),
    true,
    'Project B selection remains intact',
  );

  // R3/R4 [P1]: Persisted todoViewMode === 'gantt' on fresh boot waits for horizontal overflow before consuming autoScroll, then focuses baseline
  const persistedGanttHarness = createFullTodoWorkbenchHarness({
    initialStorage: { 'apt.todoViewMode': 'gantt' },
    onFetch: async (url) => {
      if (url.startsWith('/api/state')) {
        return {
          ...snapStub,
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/task_todos?')) {
        return { ...samplePayload, serverInfo: { apiRevision: 47, capabilities: fullCaps } };
      }
      return { ok: true, serverInfo: { apiRevision: 47, capabilities: fullCaps } };
    },
  });
  await persistedGanttHarness.api.startPromise;
  persistedGanttHarness.api.workspace = '/repo-todo-wb';
  persistedGanttHarness.api.inspectServerInfo({ serverInfo: { apiRevision: 47, capabilities: fullCaps } });
  persistedGanttHarness.api.renderBoard(snapStub);
  persistedGanttHarness.docObj.__ganttLayoutSpec = { scrollWidth: 0, clientWidth: 0, leftCellWidth: 138 };
  persistedGanttHarness.api.switchBoardTab('todos');
  assert.equal(persistedGanttHarness.api.currentTab, 'todos');
  await persistedGanttHarness.api.loadTaskTodos({ force: true });
  assert.equal(persistedGanttHarness.api.todoViewMode, 'gantt');
  assert.equal(
    persistedGanttHarness.api.todoGanttAutoScrollPending,
    true,
    'Auto-scroll flag stays pending when container is unexpanded / scrollWidth <= clientWidth',
  );
  persistedGanttHarness.docObj.__ganttLayoutSpec = { scrollWidth: 640, clientWidth: 336, leftCellWidth: 138 };
  persistedGanttHarness.api.renderTodosWorkbenchPane({ bodyOnly: false });
  assert.equal(
    persistedGanttHarness.api.todoGanttAutoScrollPending,
    false,
    'Auto-scroll flag clears only after genuine horizontal overflow focus',
  );
  assert.equal(
    persistedGanttHarness.getEl('todos-pane').querySelector('.pt-gantt-scroll').scrollLeft > 0,
    true,
    'Persisted gantt boot auto-focuses baseline once container overflows horizontally',
  );
});

test('Backend R3 parity: live -> degraded -> live digest/progress match, /api/tasks list/detail match, computeTasksDigest ignores rm.updatedAt, and degraded /api/state keeps todoOpenCount (#94)', async (t) => {
  const env = createTempEnv(t, 'apt-todos-r3-parity-');
  const { storeMod, tasksMod, dbMod, restore } = await importFreshModules(env);
  t.after(restore);

  const ls = await startTrackedMockLs(t);
  await storeMod.initCoordinator({ workspacePath: env.repoDir, coordinatorId: 'coord-r3-1' });
  const created = await storeMod.executeTaskAction({
    workspacePath: env.repoDir,
    action: 'create',
    title: 'R3 Live Degraded Parity Task',
  });
  const nowIso = new Date().toISOString();
  const db = dbMod.openStoreDb(env.stateDir);
  dbMod.upsertThreadInDb(db, {
    threadId: 'pt-r3-thr-001',
    localId: 'thr-001',
    projectSeq: 1,
    workspaceKey: created.task.workspaceKey,
    workspacePath: env.repoDir,
    repoRoot: env.repoDir,
    conversationId: 'conv-r3-worker-001',
    coordinatorId: 'coord-r3-1',
    engine: 'antigravity',
    title: 'R3 active worker thread',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const dossierPath = join(env.repoDir, '.agents', 'tasks', `${created.task.localId}.md`);
  mkdirSync(dirname(dossierPath), { recursive: true });
  writeFileSync(
    dossierPath,
    `# ${created.task.localId}\n\n## Roadmap & Todos\n- [x] Done A\n- [x] Done B\n- [ ] Open C\n- [ ] Open D\n`,
    'utf8',
  );
  const extDoc = join(env.repoDir, 'r3_checklist.md');
  writeFileSync(extDoc, '# R3 Checklist\n- [ ] Doc Open 1\n- [ ] Doc Open 2\n', 'utf8');

  // 1. computeTasksDigest ignores rm.updatedAt differences
  const baseSum = {
    taskKey: created.task.taskKey,
    localId: created.task.localId,
    title: created.task.title,
    status: 'active',
    roadmapSummary: { done: 2, total: 4, nextTodo: 'Open C', updatedAt: '2026-12-01T00:00:00.000Z' },
  };
  const altTimeSum = {
    ...baseSum,
    roadmapSummary: { done: 2, total: 4, nextTodo: 'Open C', updatedAt: '2026-12-12T12:34:56.000Z' },
  };
  assert.equal(
    tasksMod.computeTasksDigest([baseSum], 0),
    tasksMod.computeTasksDigest([altTimeSum], 0),
    'computeTasksDigest must not flip on rm.updatedAt changes alone',
  );

  // 2. Live -> Degraded -> Live parity + /api/tasks list & single detail parity
  const sidecar = await startSidecarHttpServer(t, env, ls.address, {
    extraEnv: { APT_STATE_SYNC_BUDGET_MS: '40' },
  });
  const mountHttp = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspacePath: env.repoDir, action: 'mount_checklist_doc', filePath: 'r3_checklist.md' }),
  });
  assert.equal(mountHttp.status, 200);
  const liveState1 = await sidecar.request(`/api/state?workspace=${encodeURIComponent(env.repoDir)}`);
  assert.equal(liveState1.status, 200);
  assert.equal(liveState1.json.degraded, undefined);
  assert.equal(liveState1.json.tasks[0].roadmapSummary.done, 2);
  assert.equal(liveState1.json.tasks[0].roadmapSummary.total, 4);
  assert.equal(liveState1.json.todoOpenCount, 4);
  assert.equal(liveState1.json.todoDocOpenCount, 2);

  const listAll = await sidecar.request(`/api/tasks?workspacePath=${encodeURIComponent(env.repoDir)}`);
  assert.equal(listAll.status, 200);
  assert.equal(listAll.json.tasks[0].roadmapSummary.done, 2);
  assert.equal(listAll.json.tasks[0].roadmapSummary.total, 4);
  assert.equal(listAll.json.tasksDigest, liveState1.json.tasksDigest);

  const detailOne = await sidecar.request(
    `/api/tasks?workspacePath=${encodeURIComponent(env.repoDir)}&taskId=${encodeURIComponent(created.task.taskKey)}`,
  );
  assert.equal(detailOne.status, 200);
  assert.equal(detailOne.json.task.roadmapSummary.done, 2);
  assert.equal(detailOne.json.task.roadmapSummary.total, 4);
  assert.equal(detailOne.json.tasksDigest, liveState1.json.tasksDigest);

  // Also test same-process syncThreads -> buildCachedStateSnapshot -> syncThreads digest equality
  const liveProc1 = await storeMod.syncThreads({ workspacePath: env.repoDir });
  const degradedProc = storeMod.buildCachedStateSnapshot({ workspacePath: env.repoDir, compact: true });
  const liveProc2 = await storeMod.syncThreads({ workspacePath: env.repoDir });
  assert.equal(liveProc1.tasks[0].roadmapSummary.done, 2);
  assert.equal(degradedProc.tasks[0].roadmapSummary.done, 2, 'buildCachedStateSnapshot reads liveTaskRoadmapCache without disk I/O');
  assert.equal(degradedProc.tasksDigest, liveProc1.tasksDigest);
  assert.equal(liveProc2.tasksDigest, liveProc1.tasksDigest);

  // 3. Force HTTP /api/state degraded fallback via slow LS timeout -> retains cached todoOpenCount & todoDocOpenCount
  ls.setDelayMs(250);
  const degradedHttp = await sidecar.request(`/api/state?workspace=${encodeURIComponent(env.repoDir)}`);
  ls.setDelayMs(0);
  assert.equal(degradedHttp.status, 200);
  assert.equal(degradedHttp.json.degraded, true);
  assert.equal(degradedHttp.json.todoOpenCount, 4, 'Degraded /api/state retains cached todoOpenCount');
  assert.equal(degradedHttp.json.todoDocOpenCount, 2, 'Degraded /api/state retains cached todoDocOpenCount');

  const liveState2 = await sidecar.request(`/api/state?workspace=${encodeURIComponent(env.repoDir)}`);
  assert.equal(liveState2.status, 200);
  assert.equal(liveState2.json.tasksDigest, liveState1.json.tasksDigest);

  // Resetting perf caches clears liveTaskRoadmapCache cleanly before DB has synced summary
  storeMod.resetStorePerfCaches();
  const coldAfterReset = storeMod.buildCachedStateSnapshot({ workspacePath: env.repoDir, compact: true });
  assert.equal(coldAfterReset.tasks[0].roadmapSummary, null, 'resetStorePerfCaches clears liveTaskRoadmapCache');

  // Re-warm cache from disk, then verify R4 [P2-2]: Deleting dossier on disk syncs liveTaskRoadmapCache fallback cleanly (null fallback + non-null SQLite fallback)
  await storeMod.syncThreads({ workspacePath: env.repoDir });
  unlinkSync(dossierPath);
  tasksMod.invalidateTodoDocParseCache(dossierPath);
  const liveAfterDeleteNull = await storeMod.syncThreads({ workspacePath: env.repoDir });
  const degradedAfterDeleteNull = storeMod.buildCachedStateSnapshot({ workspacePath: env.repoDir, compact: true });
  assert.equal(liveAfterDeleteNull.tasks[0].roadmapSummary, null);
  assert.equal(degradedAfterDeleteNull.tasks[0].roadmapSummary, null);
  assert.equal(degradedAfterDeleteNull.tasksDigest, liveAfterDeleteNull.tasksDigest);

  // Non-null SQLite roadmapSummary fallback: DB holds 1/2, disk edited to 2/2 then deleted -> live & degraded both match 1/2
  const dbReseed = await storeMod.executeTaskDossierAction({
    workspacePath: env.repoDir,
    taskId: created.task.taskKey,
    action: 'add_todo',
    text: 'Fallback step 1 thr-001',
  });
  assert.equal(dbReseed.ok, true);
  await storeMod.executeTaskDossierAction({
    workspacePath: env.repoDir,
    taskId: created.task.taskKey,
    action: 'add_todo',
    text: 'Fallback step 2',
    expectedBaseSha256: dbReseed.dossier.contentSha256,
  });
  const seededBeforeToggle = await storeMod.executeTaskDossierAction({
    workspacePath: env.repoDir,
    taskId: created.task.taskKey,
    action: 'toggle_todo',
    todoIndex: 0,
    checked: true,
  });
  assert.equal(seededBeforeToggle.task.roadmapSummary.done, 1);
  assert.equal(seededBeforeToggle.task.roadmapSummary.total, 2);
  writeFileSync(
    dossierPath,
    `# ${created.task.localId}\n\n## Roadmap & Todos\n- [x] Fallback step 1 thr-001\n- [x] Fallback step 2\n`,
    'utf8',
  );
  tasksMod.invalidateTodoDocParseCache(dossierPath);
  const liveDiskEdit = await storeMod.syncThreads({ workspacePath: env.repoDir });
  assert.equal(liveDiskEdit.tasks[0].roadmapSummary.done, 2);
  unlinkSync(dossierPath);
  tasksMod.invalidateTodoDocParseCache(dossierPath);
  const liveAfterDeleteSeeded = await storeMod.syncThreads({ workspacePath: env.repoDir });
  const degradedAfterDeleteSeeded = storeMod.buildCachedStateSnapshot({ workspacePath: env.repoDir, compact: true });
  assert.equal(liveAfterDeleteSeeded.tasks[0].roadmapSummary.done, 1);
  assert.equal(degradedAfterDeleteSeeded.tasks[0].roadmapSummary.done, 1, 'Fallback sync updates liveTaskRoadmapCache instead of leaving stale 2/2');
  assert.equal(degradedAfterDeleteSeeded.tasksDigest, liveAfterDeleteSeeded.tasksDigest);
});

test('Backend slash-command forwarding in advance_todos & advance_multi_todos across 5 note variants (tsk-081)', async (t) => {
  const env = createTempEnv(t, 'apt-todo-slash-back-');
  const dbMod = await import('../lib/db.mjs');
  const { storeMod, tasksMod, restore } = await importFreshModules(env);
  t.after(restore);

  await storeMod.initCoordinator({ workspacePath: env.repoDir, coordinatorId: 'coord-slash-1' });
  const created = await storeMod.executeTaskAction({
    workspacePath: env.repoDir,
    action: 'create',
    title: 'Slash Command Task',
  });
  const dossierPath = join(env.repoDir, '.agents', 'tasks', `${created.task.localId}.md`);
  mkdirSync(dirname(dossierPath), { recursive: true });
  writeFileSync(
    dossierPath,
    `# ${created.task.localId}\n\n## Roadmap & Todos\n- [ ] Step one for slash test\n- [ ] Step two for slash test\n`,
    'utf8',
  );
  const extDocPath = join(env.repoDir, 'slash_doc.md');
  writeFileSync(extDocPath, '# Slash Doc\n- [ ] External checklist step\n', 'utf8');
  await storeMod.executeTaskTodosAction({
    workspacePath: env.repoDir,
    action: 'mount_checklist_doc',
    filePath: 'slash_doc.md',
  });
  const todosSnap = await storeMod.getTaskTodosForScope({ workspacePath: env.repoDir });
  const taskSrc = todosSnap.sources.find((s) => s.kind === 'task');
  const docSrc = todosSnap.sources.find((s) => s.kind === 'checklist_doc');
  assert.ok(taskSrc && docSrc);

  const scopeCtx = await storeMod.resolveProjectScope({ workspacePath: env.repoDir });
  const db = dbMod.openStoreDb(env.stateDir);
  const sentCalls = [];
  let currentLoc = 'zh-CN';
  const svc = tasksMod.createTaskService({
    loadRegistry: () => ({ coordinators: {}, threads: {}, tasks: {} }),
    mutateRegistry: () => {},
    resolveProjectScope: async (input) => storeMod.resolveProjectScope(input),
    resolveScopedThreadTarget: storeMod.resolveScopedThreadTarget,
    assertNotRetiredCoordinator: storeMod.assertNotRetiredCoordinator,
    decorateThreadRecord: (th) => th,
    toCompactThreadRecord: (th) => th,
    getThreadDisplayId: storeMod.getThreadDisplayId,
    hasPendingCleanupWorktree: storeMod.hasPendingCleanupWorktree,
    parseAndValidateRawScopeInputs: storeMod.parseAndValidateRawScopeInputs,
    finalizeAuthorizedCoordinatorScope: storeMod.finalizeAuthorizedCoordinatorScope,
    assertValidConversationIdFormat: storeMod.assertValidConversationIdFormat,
    lookupCoordinatorForScope: (_reg, args) =>
      dbMod.queryCoordinatorByScope(db, args?.scopeKey || scopeCtx.scopeKey),
    inferScopeKeyFromRegistry: () => '',
    archiveThread: async () => {},
    inspectThreadRunningState: async () => ({}),
    invokeAgentApiSend: async (payload) => {
      sentCalls.push(payload);
      return { ok: true };
    },
    resolveAppLocale: () => currentLoc,
    useSqliteDirect: true,
  });

  const dossierItem = taskSrc.todos[0];
  const docItem = docSrc.todos[0];

  const runBoth = async (note, locale = 'zh-CN') => {
    currentLoc = locale;
    await svc.executeTaskDossierAction({
      workspacePath: env.repoDir,
      coordinatorId: 'coord-slash-1',
      action: 'advance_todos',
      taskId: created.task.taskKey,
      todoItems: [{ todoIndex: dossierItem.todoIndex, lineHash: dossierItem.lineHash }],
      expectedBaseSha256: taskSrc.contentSha256,
      note,
    });
    const dossierMsg = sentCalls.at(-1).message;

    await svc.executeTaskTodosAction({
      workspacePath: env.repoDir,
      coordinatorId: 'coord-slash-1',
      action: 'advance_multi_todos',
      items: [
        { sourceId: taskSrc.sourceId, selector: dossierItem.selector, expectedBaseSha256: taskSrc.contentSha256 },
        { sourceId: docSrc.sourceId, selector: docItem.selector, expectedBaseSha256: docSrc.contentSha256 },
      ],
      note,
    });
    const multiMsg = sentCalls.at(-1).message;
    return { dossierMsg, multiMsg };
  };

  // 1. Pure /goal: prepends /goal on line 1, zero empty supplemental-note header
  const pureGoal = await runBoth('/goal', 'zh-CN');
  for (const msg of [pureGoal.dossierMsg, pureGoal.multiMsg]) {
    assert.equal(msg.startsWith('/goal\n\n[BOARD_TODO_ADVANCE]'), true);
    assert.equal(msg.includes('补充指令'), false);
    assert.equal(msg.includes('补充要求'), false);
  }

  // 2. /plan with supplemental explanation + multi-line newline variant (also verify 'en')
  const planWithNote = await runBoth('/plan 优先复核单测并补充用例', 'zh-CN');
  for (const msg of [planWithNote.dossierMsg, planWithNote.multiMsg]) {
    assert.equal(msg.startsWith('/plan\n\n[BOARD_TODO_ADVANCE]'), true);
    assert.equal(msg.includes('  > 优先复核单测并补充用例'), true);
    assert.equal(msg.includes('  > /plan'), false);
  }
  const boostMultiline = await runBoth('/boost\nKeep diff minimal', 'en');
  for (const msg of [boostMultiline.dossierMsg, boostMultiline.multiMsg]) {
    assert.equal(msg.startsWith('/boost\n\n[BOARD_TODO_ADVANCE]'), true);
    assert.equal(msg.includes('User Note**'), true);
    assert.equal(msg.includes('  > Keep diff minimal'), true);
    assert.equal(msg.includes('  > /boost'), false);
  }

  // 3. Normal plain text note: 100% backwards-compatible [BOARD_TODO_ADVANCE] opening
  const plain = await runBoth('只修样式左裁，勿改后端', 'zh-CN');
  for (const msg of [plain.dossierMsg, plain.multiMsg]) {
    assert.equal(msg.startsWith('[BOARD_TODO_ADVANCE]'), true);
    assert.equal(msg.includes('  > 只修样式左裁，勿改后端'), true);
  }

  // 4. Empty / whitespace note: clean [BOARD_TODO_ADVANCE] without note block
  const emptyRes = await runBoth('   \n  ', 'en');
  for (const msg of [emptyRes.dossierMsg, emptyRes.multiMsg]) {
    assert.equal(msg.startsWith('[BOARD_TODO_ADVANCE]'), true);
    assert.equal(msg.includes('User Note**'), false);
  }

  // 5. Invalid path / non-slash command prefixes: /a/b/c, /README.md, /-flag must NOT promote to line 1
  for (const nonCmd of ['/a/b/c 请查收路径', '/README.md 核对文档', '/-flag 仅参数']) {
    const res = await runBoth(nonCmd, 'zh-CN');
    for (const msg of [res.dossierMsg, res.multiMsg]) {
      assert.equal(msg.startsWith('[BOARD_TODO_ADVANCE]'), true, `${nonCmd} must NOT be promoted`);
      assert.equal(msg.includes(`  > ${nonCmd}`), true);
    }
  }

  // Length limit 1200 remains enforced
  await assert.rejects(
    () =>
      svc.executeTaskTodosAction({
        workspacePath: env.repoDir,
        coordinatorId: 'coord-slash-1',
        action: 'advance_multi_todos',
        items: [{ sourceId: docSrc.sourceId, selector: docItem.selector, expectedBaseSha256: docSrc.contentSha256 }],
        note: `/${'a'.repeat(1205)}`,
      }),
    (err) => err?.statusCode === 400 && err?.code === 'invalid_request',
  );
});

test('Frontend unified advance confirmation modal & slash autocomplete across List, Gantt Inspector & batch float (tsk-081)', async () => {
  const fullCaps = [
    'coordinator_tasks',
    'coordinator_task_dossier',
    'task_dossier_todo_edit',
    'task_dossier_todo_advance',
    'ui_prefs_persistence',
    'task_todos_workbench',
    'slash_commands',
  ];
  const todosPayload = {
    ok: true,
    scopeKey: 'ws:/repo-adv-modal',
    sources: [
      {
        sourceId: 'tsk-001',
        kind: 'task',
        taskKey: 'tsk-001',
        localId: 'tsk-001',
        title: 'Long Storyboard Title That Previously Clipped Left Side',
        status: 'active',
        contentSha256: 'e'.repeat(64),
        doneCount: 0,
        totalCount: 1,
        openCount: 1,
        pendingDecisionIds: [],
        activeThreads: [],
        todos: [
          {
            todoIndex: 0,
            lineIndex: 3,
            selector: 'h0#0',
            lineHash: 'hash0',
            checked: false,
            text: '**【P0】** Verify inspector badge left alignment',
            inTodosSection: true,
            sectionHeading: 'Inspector Section With Very Long Title',
            sectionOrder: 0,
            noteLines: [],
            priorityTag: 'P0',
            linkedThreadIds: [],
            lane: 'next',
          },
        ],
      },
      {
        sourceId: 'tdoc-xyz',
        kind: 'checklist_doc',
        mountKind: 'mounted',
        docId: 'tdoc-xyz',
        filePath: '/repo-adv-modal/release_prep.md',
        title: 'release_prep',
        exists: true,
        contentSha256: 'f'.repeat(64),
        doneCount: 0,
        totalCount: 1,
        openCount: 1,
        pendingDecisionIds: [],
        activeThreads: [],
        todos: [
          {
            todoIndex: 0,
            lineIndex: 2,
            selector: 'd0#0',
            lineHash: 'dhash0',
            checked: false,
            text: 'Verify Windows archive artifact',
            inTodosSection: true,
            sectionHeading: 'Packaging',
            sectionOrder: 0,
            noteLines: [],
            priorityTag: '',
            linkedThreadIds: [],
            lane: 'next',
          },
        ],
      },
    ],
  };

  let nextTodoActionResponse = null;
  let slashCommandsRequests = 0;
  const postedActions = [];

  const harness = createFullTodoWorkbenchHarness({
    onFetch: (url, init) => {
      if (url.startsWith('/api/commands')) {
        slashCommandsRequests += 1;
        return {
          status: 200,
          body: {
            ok: true,
            commands: [],
            hostCommands: [
              { name: 'goal', command: '/goal', description: 'Run autonomous goal' },
              { name: 'plan', command: '/plan', description: 'Draft step-by-step plan' },
              { name: 'boost', command: '/boost', description: 'Deep planning and verification' },
            ],
            skills: [
              {
                name: 'workvm-claude-review',
                kind: 'skill',
                source: 'user',
                description: 'Cross-review code inside Work-VM',
              },
            ],
            serverInfo: { apiRevision: 47, capabilities: fullCaps },
          },
        };
      }
      if (url.startsWith('/api/task_todos?')) {
        return { ...todosPayload, serverInfo: { apiRevision: 47, capabilities: fullCaps } };
      }
      if (url.startsWith('/api/task_todos_action')) {
        const body = JSON.parse(init.body || '{}');
        postedActions.push({ url, body });
        if (nextTodoActionResponse) {
          const r = nextTodoActionResponse;
          nextTodoActionResponse = null;
          return r;
        }
        return {
          status: 200,
          body: { ok: true, action: body.action, sentCount: body.items?.length || 1, serverInfo: { apiRevision: 47, capabilities: fullCaps } },
        };
      }
      if (url.startsWith('/api/state?')) {
        return {
          ok: true,
          scopeKey: 'ws:/repo-adv-modal',
          tasks: [],
          threads: [],
          decisions: [],
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      return { ok: true, serverInfo: { apiRevision: 47, capabilities: fullCaps } };
    },
  });

  harness.api.serverCapabilities = new Set(fullCaps);
  harness.api.inspectServerInfo({ serverInfo: { apiRevision: 47, capabilities: fullCaps } });
  harness.api.workspace = '/repo-adv-modal';
  harness.api.switchBoardTab('todos');
  harness.api.setTodoViewMode('list', { persist: false });
  await harness.api.loadTaskTodos({ force: true });

  const pane = harness.getEl('todos-pane');
  const externalBtn = pane.querySelector('[data-action="todos-mount-doc"]');
  const advBox = harness.getEl('pt-modal-todo-adv-box');
  const noteInput = harness.getEl('pt-modal-todo-adv-note');
  const slashMenu = harness.getEl('pt-todo-slash-menu');
  const modalConfirm = harness.getEl('pt-modal-confirm');

  // 1. Clicking List row Advance opens confirmation modal instead of sending directly
  const listAdvBtn = pane.querySelector('.pt-todo-row[data-item-key="tsk-001::h0#0"] [data-action="todos-advance-one"]');
  assert.ok(listAdvBtn);
  listAdvBtn.click();
  assert.equal(postedActions.length, 0, 'Clicking List Advance must NOT POST immediately');
  assert.equal(harness.getEl('pt-modal-backdrop').hidden, false);
  assert.equal(advBox.hidden, false);
  assert.equal(harness.getEl('pt-modal-merge-box').hidden, true);
  assert.equal(harness.getEl('pt-modal-remove-row').hidden, true);
  assert.equal(harness.docObj.activeElement, noteInput, 'Modal auto-focuses optional note/slash input');
  assert.equal(harness.getEl('pt-modal-todo-adv-summary').textContent, 'Verify inspector badge left alignment');
  assert.ok(harness.getEl('pt-modal-thread').textContent.includes('[tsk-001]'));
  assert.equal(harness.getEl('pt-modal-todo-adv-chips').querySelectorAll('.pt-todo-slash-chip').length, 4);

  // Silent /api/commands fetch kicked off automatically on modal open (while fallback works immediately)
  assert.equal(slashCommandsRequests >= 1, true);
  await new Promise((r) => setTimeout(r, 10));

  // Pressing Enter with empty note sends advance_multi_todos with no note & closes modal
  noteInput.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(postedActions.length, 1);
  assert.equal(postedActions[0].body.action, 'advance_multi_todos');
  assert.equal(postedActions[0].body.note, undefined);
  assert.equal(postedActions[0].body.items[0].sourceId, 'tsk-001');
  assert.equal(harness.getEl('pt-modal-backdrop').hidden, true);

  // 2. Gantt view + Inspector Advance button also opens unified modal, locale updates live
  pane.querySelector('[data-action="todos-set-view"][data-view="gantt"]').click();
  const docBar = pane.querySelector('.pt-gantt-row[data-item-key="tdoc-xyz::d0#0"] .pt-gantt-bar');
  assert.ok(docBar);
  docBar.click();
  const inspAdvBtn = pane.querySelector('.pt-gantt-inspector [data-action="todos-advance-one"]');
  assert.ok(inspAdvBtn);
  inspAdvBtn.click();
  assert.equal(postedActions.length, 1, 'Gantt Inspector Advance opens modal before POST');
  assert.equal(advBox.hidden, false);
  assert.ok(harness.getEl('pt-modal-thread').textContent.includes('Checklist: release_prep'));

  // applyLocale live update
  harness.api.applyLocale('zh-CN');
  assert.equal(harness.getEl('pt-modal-title').textContent, '推进待办给总控');
  assert.equal(modalConfirm.textContent, '发送给总控');
  assert.ok(harness.getEl('pt-modal-thread').textContent.includes('外部清单：release_prep'));
  harness.api.applyLocale('en');

  // Typing '/' opens slash autocomplete menu; Escape closes slash menu WITHOUT closing modal
  noteInput.value = '/';
  noteInput.selectionStart = 1;
  noteInput.selectionEnd = 1;
  noteInput.dispatchEvent({ type: 'input', bubbles: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(harness.api.todoSlashMenuOpen, true);
  assert.equal(harness.api.todoSlashMenuKbNav, true);
  assert.equal(slashMenu.classList.contains('is-kb-nav'), true);
  assert.equal(slashMenu.hidden, false);

  // P1 hover fix: mousemove (coords) & mouseover clear kb-nav without ReferenceError and track data-slash-idx
  const menuOpts = slashMenu.querySelectorAll('.pt-todo-slash-opt');
  assert.equal(menuOpts.length >= 3, true);
  menuOpts[1].dispatchEvent({ type: 'mousemove', bubbles: true });
  assert.equal(harness.api.todoSlashMenuKbNav, true, 'Coord-less mousemove keeps kb-nav safely');
  menuOpts[1].dispatchEvent({ type: 'mousemove', clientX: 40, clientY: 60, bubbles: true });
  menuOpts[1].dispatchEvent({ type: 'mousemove', clientX: 52, clientY: 74, bubbles: true });
  assert.equal(harness.api.todoSlashMenuKbNav, false, 'Pointer move exits kb-nav mode');
  assert.equal(slashMenu.classList.contains('is-kb-nav'), false);
  assert.equal(harness.api.todoSlashActiveIndex, 1);
  assert.equal(slashMenu.querySelectorAll('.pt-todo-slash-opt')[1].classList.contains('active'), true);

  slashMenu.querySelectorAll('.pt-todo-slash-opt')[2].dispatchEvent({ type: 'mouseover', bubbles: true });
  assert.equal(harness.api.todoSlashActiveIndex, 2);
  assert.equal(slashMenu.querySelectorAll('.pt-todo-slash-opt')[2].classList.contains('active'), true);

  harness.docObj.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(harness.api.todoSlashMenuOpen, false, 'First Escape closes slash menu only');
  assert.equal(slashMenu.hidden, true);
  assert.equal(harness.getEl('pt-modal-backdrop').hidden, false, 'Modal stays open after slash menu Esc');

  // Typing '/wo' finds skill workvm-claude-review; Enter inside slash menu inserts command WITHOUT submitting modal
  noteInput.value = '/wo';
  noteInput.selectionStart = 3;
  noteInput.selectionEnd = 3;
  noteInput.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(harness.api.todoSlashFilteredItems[0]?.name, 'workvm-claude-review');
  noteInput.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true });
  assert.equal(noteInput.value, '/workvm-claude-review ');
  assert.equal(harness.api.todoSlashMenuOpen, false);
  assert.equal(postedActions.length, 1, 'Enter picking slash suggestion must NOT submit modal yet');

  // File path like '/a/b/c' must NOT trigger slash menu
  noteInput.value = '/a/b/c';
  noteInput.selectionStart = 6;
  noteInput.selectionEnd = 6;
  noteInput.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(harness.api.todoSlashMenuOpen, false);

  // Clicking quick chip /goal replaces or prepends cleanly while preserving remaining note
  noteInput.value = '/plan check win archive';
  noteInput.selectionStart = 23;
  noteInput.selectionEnd = 23;
  harness.getEl('pt-modal-todo-adv-chips').querySelector('[data-slash-cmd="goal"]').click();
  assert.equal(noteInput.value, '/goal check win archive');

  // Submit -> 409 recently_requested keeps modal open + unlocks inputs; next submit 200 sends '/goal check win archive'
  nextTodoActionResponse = {
    status: 409,
    body: {
      ok: false,
      action: 'advance_multi_todos',
      statusCode: 409,
      errorCode: 'recently_requested',
      error: 'Just requested',
      serverInfo: { apiRevision: 47, capabilities: fullCaps },
    },
  };
  modalConfirm.click();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(harness.getEl('pt-modal-backdrop').hidden, false, '409 recently_requested keeps modal open');
  assert.equal(harness.getEl('pt-modal-err').hidden, false);
  assert.equal(noteInput.disabled, false);

  // Successful retry sends exact slash command note
  modalConfirm.click();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(postedActions.at(-1).body.note, '/goal check win archive');
  assert.equal(postedActions.at(-1).body.items[0].sourceId, 'tdoc-xyz');
  assert.equal(harness.getEl('pt-modal-backdrop').hidden, true);

  // 409 dossier_conflict closes modal & refreshes task_todos
  pane.querySelector('.pt-gantt-inspector [data-action="todos-advance-one"]').click();
  assert.equal(harness.getEl('pt-modal-backdrop').hidden, false);
  nextTodoActionResponse = {
    status: 409,
    body: {
      ok: false,
      action: 'advance_multi_todos',
      statusCode: 409,
      errorCode: 'dossier_conflict',
      error: 'Digest changed',
      serverInfo: { apiRevision: 47, capabilities: fullCaps },
    },
  };
  modalConfirm.click();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(harness.getEl('pt-modal-backdrop').hidden, true, '409 dossier_conflict closes modal cleanly');

  // 3. Batch float pill #pt-todos-batch-note supports quick chips, '/' autocomplete + Tab without stealing list focus
  pane.querySelector('[data-action="todos-set-view"][data-view="list"]').click();
  pane.querySelector('.pt-todo-row[data-item-key="tsk-001::h0#0"] [data-action="todos-select"]').click();
  externalBtn.focus();
  const batchFloat = harness.getEl('pt-todos-batch-float');
  assert.ok(batchFloat);
  const batchNote = harness.getEl('pt-todos-batch-note');
  batchFloat.querySelector('[data-action="todo-slash-chip"][data-slash-cmd="boost"]').click();
  assert.equal(batchNote.value, '/boost ');
  assert.equal(harness.docObj.activeElement, batchNote);
  batchNote.value = '/pl';
  batchNote.selectionStart = 3;
  batchNote.selectionEnd = 3;
  batchNote.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(harness.api.todoSlashMenuOpen, true);
  assert.equal(harness.api.todoSlashFilteredItems[0]?.name, 'plan');
  batchNote.dispatchEvent({ type: 'keydown', key: 'Tab', bubbles: true });
  assert.equal(batchNote.value, '/plan ');
  assert.equal(harness.api.todoSlashMenuOpen, false);
  batchFloat.querySelector('[data-action="todos-batch-advance"]').click();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(postedActions.at(-1).body.note, '/plan');
  // External focus remains unhijacked when closed
  harness.api.closePtModal(true);
  externalBtn.focus();
  assert.equal(harness.docObj.activeElement, externalBtn);
});

test('tsk-095: source filter stability under polling, deferred sync/self-healing, locale switch & IME search protection', async () => {
  const fullCaps = ['coordinator_tasks', 'task_dossier', 'task_todos_workbench', 'ui_prefs_persistence'];
  const baseTasks = [
    { taskKey: 'tsk-010', localId: 'tsk-010', title: 'Alpha rollout verification with very long summary title for tooltip', status: 'in_progress', todosDone: 0, todosTotal: 1, updatedAt: '2026-04-06T08:00:00Z' },
    { taskKey: 'tsk-011', localId: 'tsk-011', title: 'Beta cleanup task', status: 'open', todosDone: 0, todosTotal: 1, updatedAt: '2026-04-06T08:01:00Z' },
  ];
  const makeSources = ({ includeExtra = false, includeTsk011 = true } = {}) => {
    const out = [
      {
        kind: 'task',
        sourceId: 'task:tsk-010',
        taskKey: 'tsk-010',
        localId: 'tsk-010',
        title: 'Alpha rollout verification with very long summary title for tooltip',
        status: 'in_progress',
        doneCount: 0,
        totalCount: 1,
        contentSha256: 'sha-10',
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            lineHash: 'h10#0',
            selector: 'h10#0',
            checked: false,
            text: 'Check Alpha pipeline status',
            laneHint: 'running',
            sectionHeading: 'Todos',
            noteLines: [],
          },
        ],
      },
    ];
    if (includeTsk011) {
      out.push({
        kind: 'task',
        sourceId: 'task:tsk-011',
        taskKey: 'tsk-011',
        localId: 'tsk-011',
        title: 'Beta cleanup task',
        status: 'open',
        doneCount: 0,
        totalCount: 1,
        contentSha256: 'sha-11',
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            lineHash: 'h11#0',
            selector: 'h11#0',
            checked: false,
            text: 'Remove Beta temporary files',
            laneHint: 'next',
            sectionHeading: 'Todos',
            noteLines: [],
          },
        ],
      });
    }
    if (includeExtra) {
      out.push({
        kind: 'task',
        sourceId: 'task:tsk-099',
        taskKey: 'tsk-099',
        localId: 'tsk-099',
        title: 'Gamma newly added task',
        status: 'open',
        doneCount: 0,
        totalCount: 1,
        contentSha256: 'sha-99',
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            lineHash: 'h99#0',
            selector: 'h99#0',
            checked: false,
            text: 'Run Gamma validation',
            laneHint: 'next',
            sectionHeading: 'Todos',
            noteLines: [],
          },
        ],
      });
    }
    out.push({
      kind: 'checklist_doc',
      sourceId: 'doc-1',
      docId: 'doc-1',
      mountKind: 'mounted',
      title: 'Release Checklist',
      filePath: 'docs/release-checklist.md',
      doneCount: 0,
      totalCount: 1,
      contentSha256: 'sha-doc1',
      todos: [
        {
          todoIndex: 0,
          lineIndex: 2,
          lineHash: 'hd1#0',
          selector: 'hd1#0',
          checked: false,
          text: 'Power calibration check',
          sectionHeading: 'Power',
          noteLines: [],
        },
      ],
    });
    return out;
  };

  let todoScenario = { includeExtra: false, includeTsk011: true, todoDigest: 'dig-1' };
  const harness = createFullTodoWorkbenchHarness({
    onFetch: async (url) => {
      if (url.startsWith('/api/state')) {
        return {
          ok: true,
          locale: 'en',
          scopeKey: 'ws:/repo-src-lock',
          revision: 1,
          coordinator: { conversationId: 'conv-coord', status: 'idle' },
          tasks: baseTasks,
          tasksDigest: todoScenario.todoDigest,
          threads: [],
          decisions: [],
          uiPrefs: { todoViewMode: 'list', todoGanttMode: 'phase', todoGanttLeftWidth: 240 },
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/task_todos?')) {
        const srcs = makeSources(todoScenario);
        return {
          ok: true,
          scopeKey: 'ws:/repo-src-lock',
          tasksDigest: todoScenario.todoDigest,
          counts: { total: srcs.length, open: srcs.length, done: 0 },
          sources: srcs,
          mountedDocs: [],
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      return { ok: true, locale: 'en', serverInfo: { apiRevision: 47, capabilities: fullCaps } };
    },
  });
  harness.api.serverCapabilities = new Set(fullCaps);
  harness.api.inspectServerInfo({ serverInfo: { apiRevision: 47, capabilities: fullCaps } });
  harness.api.workspace = '/repo-src-lock';
  harness.api.switchBoardTab('todos');
  await harness.api.loadTaskTodos({ force: true });

  const pane = harness.getEl('todos-pane');
  const selectEl = pane.querySelector('#pt-todos-source-filter');
  const searchEl = pane.querySelector('#pt-todos-search');
  assert.ok(selectEl);
  assert.ok(searchEl);

  // Select task:tsk-011 via change
  selectEl.value = 'task:tsk-011';
  selectEl.dispatchEvent({ type: 'change', bubbles: true });
  assert.equal(harness.api.todoSourceFilter, 'task:tsk-011');
  assert.equal(pane.querySelectorAll('.pt-todo-row').length, 1);

  // 1. Same-locale poll & silent refresh while focused/open must NOT destroy <select> or steal focus
  const optTsk011Ref = selectEl.querySelector('option[value="task:tsk-011"]');
  selectEl.focus();
  selectEl.dispatchEvent({ type: 'pointerdown', button: 0, bubbles: true });
  assert.equal(harness.api.todoSourceSelectPointerActive, true);
  harness.api.applyServerLocaleHint({ locale: 'en' });
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(pane.querySelector('#pt-todos-source-filter'), selectEl, 'Persistent toolbar keeps exact <select> node');
  assert.equal(pane.querySelector('#pt-todos-search'), searchEl);
  assert.equal(selectEl.querySelector('option[value="task:tsk-011"]'), optTsk011Ref, 'Unchanged signature keeps exact <option> node');
  assert.equal(harness.docObj.activeElement, selectEl, 'Focus preserved on <select>');
  assert.equal(selectEl.value, 'task:tsk-011');
  assert.equal(harness.api.taskTodosDeferredSilentRender, true);

  // 2. While focused/open, backend adds tsk-099; options defer until Escape/blur settles
  todoScenario = { includeExtra: true, includeTsk011: true, todoDigest: 'dig-2' };
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(selectEl.querySelector('option[value="task:tsk-099"]'), null, 'Open dropdown is NOT rewritten mid-interaction');

  harness.docObj.activeElement = null;
  selectEl.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true });
  assert.equal(harness.api.todoSourceSelectPointerActive, false);
  assert.ok(selectEl.querySelector('option[value="task:tsk-099"]'), 'Escape flushes deferred sync cleanly');
  assert.equal(selectEl.value, 'task:tsk-011');

  // 3. When selected source is removed in backend while dropdown is open, defer then self-heal to 'all' on blur
  selectEl.focus();
  selectEl.dispatchEvent({ type: 'pointerdown', button: 0, bubbles: true });
  todoScenario = { includeExtra: true, includeTsk011: false, todoDigest: 'dig-3' };
  await harness.api.loadTaskTodos({ force: true, silent: true });
  harness.api.renderTodosWorkbenchPane({ bodyOnly: false });
  assert.equal(harness.api.todoSourceSelectPendingSync, true);
  assert.equal(harness.api.todoSourceFilter, 'task:tsk-011', 'Selected filter waits until interaction settles');

  harness.docObj.activeElement = null;
  selectEl.dispatchEvent({ type: 'blur', bubbles: false });
  assert.equal(harness.api.todoSourceSelectPendingSync, false);
  assert.equal(harness.api.todoSourceSelectPointerActive, false);
  assert.equal(harness.api.todoSourceFilter, 'all', 'Removed source auto-heals back to all');
  assert.equal(selectEl.value, 'all');
  assert.equal(pane.querySelectorAll('.pt-todo-row').length, 3, 'Body immediately shows all remaining sources');

  // 4. Real locale switch updates toolbar labels in-place AND preserves todoSourceFilter & todoSearchQuery
  selectEl.value = 'doc-1';
  selectEl.dispatchEvent({ type: 'change', bubbles: true });
  searchEl.value = 'Power';
  searchEl.dispatchEvent({ type: 'input', bubbles: true });
  harness.api.applyLocale('zh-CN');
  assert.equal(pane.querySelector('#pt-todos-source-filter'), selectEl, 'Locale change keeps persistent <select> node');
  assert.equal(harness.api.todoSourceFilter, 'doc-1');
  assert.equal(selectEl.value, 'doc-1');
  assert.equal(harness.api.todoSearchQuery, 'Power');
  assert.equal(searchEl.value, 'Power');
  assert.equal(selectEl.querySelector('option[value="all"]').textContent, '全部来源');
  assert.equal(searchEl.getAttribute('placeholder'), harness.api.L().todoSearchPh);
  harness.api.applyLocale('en');
  assert.equal(harness.api.todoSourceFilter, 'doc-1');
  assert.equal(searchEl.value, 'Power');

  // Clear source & search for IME test
  selectEl.value = 'all';
  selectEl.dispatchEvent({ type: 'change', bubbles: true });
  searchEl.value = '';
  searchEl.dispatchEvent({ type: 'input', bubbles: true });

  // 5. #pt-todos-search focus + Chinese IME compositionstart is never overwritten by same-locale poll
  searchEl.focus();
  searchEl.dispatchEvent({ type: 'compositionstart', bubbles: true });
  searchEl.value = 'cesh';
  searchEl.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(harness.api.todoImeComposing, true);
  harness.api.applyServerLocaleHint({ locale: 'en' });
  await harness.api.loadTaskTodos({ force: true, silent: true });
  harness.api.renderTodosWorkbenchPane({ bodyOnly: false });
  assert.equal(pane.querySelector('#pt-todos-search'), searchEl);
  assert.equal(harness.docObj.activeElement, searchEl);
  assert.equal(searchEl.value, 'cesh', 'IME composition text preserved across poll and render');
  searchEl.value = 'Power';
  searchEl.dispatchEvent({ type: 'compositionend', bubbles: true });
  assert.equal(harness.api.todoImeComposing, false);
  assert.equal(harness.api.todoSearchQuery, 'Power');
  assert.equal(pane.querySelectorAll('.pt-todo-row').length, 1);
});

test('tsk-095: Gantt left column pointer drag, clamping, single persist on pointerup, mode sync, dblclick auto-fit & keyboard', async () => {
  const fullCaps = ['coordinator_tasks', 'task_dossier', 'task_todos_workbench', 'ui_prefs_persistence'];
  let serverTodoTitle = 'Very long architecture milestone title requiring horizontal space in gantt column';
  const uiPrefsSaveLog = [];
  const samplePayload = {
    ok: true,
    scopeKey: 'ws:/repo-gantt-col',
    tasksDigest: 'gd-1',
    counts: { total: 2, open: 2, done: 0 },
    sources: [
      {
        kind: 'task',
        sourceId: 'task:tsk-095',
        taskKey: 'tsk-095',
        localId: 'tsk-095',
        title: serverTodoTitle,
        status: 'in_progress',
        doneCount: 0,
        totalCount: 2,
        createdAt: '2026-04-06T08:00:00Z',
        updatedAt: '2026-04-06T09:00:00Z',
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            lineHash: 'g1#0',
            selector: 'g1#0',
            checked: false,
            text: 'Verify left column drag handler and full tooltip title across long texts',
            laneHint: 'running',
            sectionHeading: 'Todos',
            noteLines: [],
          },
        ],
      },
      {
        kind: 'checklist_doc',
        sourceId: 'gdoc-1',
        docId: 'gdoc-1',
        mountKind: 'mounted',
        title: 'Stage Checklist',
        filePath: 'docs/stage.md',
        doneCount: 0,
        totalCount: 1,
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            lineHash: 'gd#0',
            selector: 'gd#0',
            checked: false,
            text: 'Confirm subsection resizer edge handle',
            sectionHeading: 'Sub-phase Setup',
            noteLines: [],
          },
        ],
      },
    ],
    mountedDocs: [],
  };

  let curUiPrefs = { todoViewMode: 'gantt', todoGanttMode: 'phase', todoGanttLeftWidth: 240 };
  const harness = createFullTodoWorkbenchHarness({
    onFetch: async (url, init) => {
      if (url.startsWith('/api/state')) {
        return {
          ok: true,
          locale: 'en',
          scopeKey: 'ws:/repo-gantt-col',
          revision: 1,
          coordinator: { conversationId: 'conv-coord', status: 'idle' },
          tasks: [],
          threads: [],
          decisions: [],
          uiPrefs: curUiPrefs,
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/task_todos?')) {
        samplePayload.sources[0].title = serverTodoTitle;
        return { ...samplePayload, serverInfo: { apiRevision: 47, capabilities: fullCaps } };
      }
      if (url.startsWith('/api/settings_save')) {
        const body = JSON.parse(init?.body || '{}');
        uiPrefsSaveLog.push(body);
        curUiPrefs = { ...curUiPrefs, ...(body.uiPrefs || {}) };
        return {
          ok: true,
          uiPrefs: curUiPrefs,
          uiPrefsPersisted: true,
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      return { ok: true, serverInfo: { apiRevision: 47, capabilities: fullCaps } };
    },
  });
  harness.api.serverCapabilities = new Set(fullCaps);
  harness.api.inspectServerInfo({ serverInfo: { apiRevision: 47, capabilities: fullCaps } });
  harness.api.workspace = '/repo-gantt-col';
  await harness.api.refreshBoard(true);
  harness.api.switchBoardTab('todos');
  await harness.api.loadTaskTodos({ force: true });
  harness.api.setTodoViewMode('gantt', { persist: false });

  const pane = harness.getEl('todos-pane');
  const getSurface = () => pane.querySelector('.pt-gantt-surface');
  const getHdrHandle = () => pane.querySelector('.pt-gantt-col-resizer.is-hdr-handle');

  assert.equal(harness.api.todoGanttLeftWidth, 240);
  assert.ok(getHdrHandle());
  assert.equal(getHdrHandle().getAttribute('role'), 'separator');
  assert.equal(getHdrHandle().getAttribute('aria-orientation'), 'vertical');
  assert.equal(getHdrHandle().getAttribute('tabindex'), '0');
  assert.equal(getHdrHandle().getAttribute('aria-valuemin'), '156');
  assert.equal(getHdrHandle().getAttribute('aria-valuemax'), '560');
  assert.equal(getHdrHandle().getAttribute('aria-valuenow'), '240');

  const rowEdges = pane.querySelectorAll('.pt-gantt-col-resizer.is-row-edge');
  assert.equal(rowEdges.length >= 4, true, 'Row edges present across source, subsec & step rows');
  for (const edge of rowEdges) {
    assert.equal(edge.getAttribute('aria-hidden'), 'true');
  }
  const srcTitleEl = pane.querySelector('.pt-gantt-src-title');
  assert.ok(srcTitleEl.getAttribute('title').includes('tsk-095'));
  assert.ok(srcTitleEl.getAttribute('title').includes('Very long architecture milestone'));

  // 1. Drag from a row-edge splitter with clamping [156, maxW], zero POST during move, 1 POST on pointerup
  harness.docObj.__ganttLayoutSpec = { scrollWidth: 960, clientWidth: 600, leftCellWidth: 240 }; // maxW = 408
  const surfaceBeforeDrag = getSurface();
  const dragHandle = rowEdges[0];
  dragHandle.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 240, pointerId: 11, bubbles: true });
  assert.equal(surfaceBeforeDrag.classList.contains('is-col-resizing'), true);
  assert.equal(dragHandle.hasPointerCapture(11), true);

  harness.ctx.window.dispatchEvent({ type: 'pointermove', clientX: 340, pointerId: 11 });
  assert.equal(surfaceBeforeDrag.style.getPropertyValue('--pt-gantt-left-w-user'), '340px');
  assert.equal(getHdrHandle().getAttribute('aria-valuenow'), '340');
  assert.equal(uiPrefsSaveLog.length, 0, 'Zero settings_save POST during active drag');

  // Exceed maxW (408) and drop below minW (156)
  harness.ctx.window.dispatchEvent({ type: 'pointermove', clientX: 850, pointerId: 11 });
  assert.equal(surfaceBeforeDrag.style.getPropertyValue('--pt-gantt-left-w-user'), '408px');
  harness.ctx.window.dispatchEvent({ type: 'pointermove', clientX: -50, pointerId: 11 });
  assert.equal(surfaceBeforeDrag.style.getPropertyValue('--pt-gantt-left-w-user'), '156px');

  // Move to 320px; silent poll arrives mid-drag and MUST defer without rebuilding DOM
  harness.ctx.window.dispatchEvent({ type: 'pointermove', clientX: 320, pointerId: 11 });
  serverTodoTitle = 'Updated long milestone title after deferred refresh';
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(harness.api.taskTodosDeferredSilentRender, true);
  assert.equal(getSurface(), surfaceBeforeDrag, 'DOM must not rebuild during active drag');

  // Pointerup commits once and flushes deferred silent render
  harness.ctx.window.dispatchEvent({ type: 'pointerup', clientX: 320, pointerId: 11 });
  assert.equal(harness.api.todoGanttColResizeState, null);
  assert.equal(dragHandle.hasPointerCapture(11), false);
  await harness.api.flushUiPrefsQueue();
  assert.equal(uiPrefsSaveLog.length, 1);
  assert.deepEqual(uiPrefsSaveLog[0].uiPrefs, { todoGanttLeftWidth: 320 });
  assert.equal(harness.storageMap.get('apt.todoGanttLeftWidth'), '320');
  assert.equal(harness.api.todoGanttLeftWidth, 320);
  assert.equal(harness.api.taskTodosDeferredSilentRender, false, 'Pointerup flushes deferred silent render');
  assert.ok(pane.querySelector('.pt-gantt-src-title').getAttribute('title').includes('Updated long milestone title'));
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '320px');

  // 2. Switching phase <-> time gantt modes preserves custom left width
  pane.querySelector('[data-action="todos-set-gantt-mode"][data-gantt-mode="time"]').click();
  assert.equal(getSurface().getAttribute('data-gantt-mode'), 'time');
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '320px');
  pane.querySelector('[data-action="todos-set-gantt-mode"][data-gantt-mode="phase"]').click();
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '320px');

  // 3. dblclick resets non-default 320px -> 240px; dblclick at default 240px auto-expands up to maxW
  harness.docObj.__ganttLayoutSpec = { scrollWidth: 960, clientWidth: 650, leftCellWidth: 320 };
  getHdrHandle().dispatchEvent({ type: 'dblclick', bubbles: true });
  await harness.api.flushUiPrefsQueue();
  assert.equal(harness.api.todoGanttLeftWidth, 240);
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '');
  assert.equal(getHdrHandle().getAttribute('aria-valuenow'), '240');

  harness.docObj.__ganttLayoutSpec = { scrollWidth: 960, clientWidth: 650, leftCellWidth: 240 }; // maxW = 442
  getHdrHandle().dispatchEvent({ type: 'dblclick', bubbles: true });
  await harness.api.flushUiPrefsQueue();
  assert.equal(harness.api.todoGanttLeftWidth > 240 && harness.api.todoGanttLeftWidth <= 442, true);
  const autoExpandedW = harness.api.todoGanttLeftWidth;
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), `${autoExpandedW}px`);

  // Second dblclick returns to default 240px
  harness.docObj.__ganttLayoutSpec = { scrollWidth: 960, clientWidth: 650, leftCellWidth: autoExpandedW };
  getHdrHandle().dispatchEvent({ type: 'dblclick', bubbles: true });
  await harness.api.flushUiPrefsQueue();
  assert.equal(harness.api.todoGanttLeftWidth, 240);
  harness.docObj.__ganttLayoutSpec = { scrollWidth: 960, clientWidth: 650, leftCellWidth: 240 };

  // 4. Keyboard ArrowRight (+16), Shift+ArrowRight (+40), ArrowLeft (-16), Home (240)
  const kbHandle = getHdrHandle();
  kbHandle.focus();
  kbHandle.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidth, 256);
  harness.docObj.__ganttLayoutSpec.leftCellWidth = 256;
  kbHandle.dispatchEvent({ type: 'keydown', key: 'ArrowRight', shiftKey: true, bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidth, 296);
  harness.docObj.__ganttLayoutSpec.leftCellWidth = 296;
  kbHandle.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidth, 280);
  harness.docObj.__ganttLayoutSpec.leftCellWidth = 280;
  kbHandle.dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidth, 240);
  harness.docObj.__ganttLayoutSpec.leftCellWidth = 240;
  await harness.api.flushUiPrefsQueue();

  // 5. lostpointercapture & tab-switch safely cancel mid-drag and restore committed width
  harness.docObj.__ganttLayoutSpec = { scrollWidth: 960, clientWidth: 650, leftCellWidth: 240 };
  const lostSurface = getSurface();
  const lostHandle = getHdrHandle();
  lostHandle.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 240, pointerId: 19, bubbles: true });
  harness.ctx.window.dispatchEvent({ type: 'pointermove', clientX: 330, pointerId: 19 });
  assert.equal(lostSurface.style.getPropertyValue('--pt-gantt-left-w-user'), '330px');
  lostHandle.dispatchEvent({ type: 'lostpointercapture', pointerId: 19, bubbles: false });
  assert.equal(harness.api.todoGanttColResizeState, null);
  assert.equal(lostSurface.classList.contains('is-col-resizing'), false);
  assert.equal(lostSurface.style.getPropertyValue('--pt-gantt-left-w-user'), '', 'Restored committed 240px');
  assert.equal(harness.api.todoGanttLeftWidth, 240);

  lostHandle.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 240, pointerId: 23, bubbles: true });
  harness.ctx.window.dispatchEvent({ type: 'pointermove', clientX: 350, pointerId: 23 });
  assert.equal(lostHandle.hasPointerCapture(23), true);
  harness.api.switchBoardTab('threads');
  assert.equal(harness.api.todoGanttColResizeState, null);
  assert.equal(lostHandle.hasPointerCapture(23), false);
  assert.equal(lostSurface.classList.contains('is-col-resizing'), false);
  assert.equal(lostSurface.style.getPropertyValue('--pt-gantt-left-w-user'), '');
});

test('tsk-095 R1 regressions: sticky pointer guard, window.blur/hasFocus unlock, focused search sync, scope reset & narrow 240px persistence', async () => {
  const fullCaps = ['coordinator_tasks', 'task_dossier', 'task_todos_workbench', 'ui_prefs_persistence'];
  let extraBetaSource = false;
  let sourcesVersion = 1;
  const makeSources = () => {
    const out = [
      {
        kind: 'task',
        sourceId: 'task:tsk-010',
        taskKey: 'tsk-010',
        localId: 'tsk-010',
        title: 'Alpha base task',
        status: 'in_progress',
        doneCount: 0,
        totalCount: 1,
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            lineHash: 'a0#0',
            selector: 'a0#0',
            checked: false,
            text: 'Alpha step',
            laneHint: 'running',
            sectionHeading: 'Todos',
            noteLines: [],
          },
        ],
      },
      {
        kind: 'task',
        sourceId: 'task:tsk-011',
        taskKey: 'tsk-011',
        localId: 'tsk-011',
        title: 'Beta initial task',
        status: 'open',
        doneCount: 0,
        totalCount: 1,
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            lineHash: 'b0#0',
            selector: 'b0#0',
            checked: false,
            text: 'Beta initial step',
            laneHint: 'backlog',
            sectionHeading: 'Todos',
            noteLines: [],
          },
        ],
      },
    ];
    if (extraBetaSource) {
      out.push({
        kind: 'task',
        sourceId: 'task:tsk-777',
        taskKey: 'tsk-777',
        localId: 'tsk-777',
        title: 'Beta added background task with long heading for narrow auto-fit',
        status: 'open',
        doneCount: 0,
        totalCount: 1,
        todos: [
          {
            todoIndex: 0,
            lineIndex: 1,
            lineHash: 'b7#0',
            selector: 'b7#0',
            checked: false,
            text: 'Beta background backlog verification',
            laneHint: 'backlog',
            sectionHeading: 'Todos',
            noteLines: [],
          },
        ],
      });
    }
    return out;
  };

  let curUiPrefs = { todoViewMode: 'list', todoGanttMode: 'phase', todoGanttLeftWidth: 240 };
  const harness = createFullTodoWorkbenchHarness({
    onFetch: async (url, init) => {
      if (url.startsWith('/api/state')) {
        return {
          ok: true,
          locale: 'en',
          scopeKey: 'ws:/repo-r1',
          revision: 1,
          coordinator: { conversationId: 'conv-coord', status: 'idle' },
          tasks: [],
          tasksDigest: `d-${sourcesVersion}`,
          threads: [],
          decisions: [],
          uiPrefs: curUiPrefs,
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/task_todos?')) {
        const srcs = makeSources();
        return {
          ok: true,
          scopeKey: 'ws:/repo-r1',
          tasksDigest: `d-${sourcesVersion}`,
          counts: { total: srcs.length, open: srcs.length, done: 0 },
          sources: srcs,
          mountedDocs: [],
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/settings_save')) {
        const body = JSON.parse(init?.body || '{}');
        curUiPrefs = { ...curUiPrefs, ...(body.uiPrefs || {}) };
        return {
          ok: true,
          uiPrefs: curUiPrefs,
          uiPrefsPersisted: true,
          serverInfo: { apiRevision: 47, capabilities: fullCaps },
        };
      }
      return { ok: true, locale: 'en', serverInfo: { apiRevision: 47, capabilities: fullCaps } };
    },
  });

  harness.api.serverCapabilities = new Set(fullCaps);
  harness.api.inspectServerInfo({ serverInfo: { apiRevision: 47, capabilities: fullCaps } });
  harness.api.workspace = '/repo-r1';
  await harness.api.refreshBoard(true);
  harness.api.switchBoardTab('todos');
  await harness.api.loadTaskTodos({ force: true });

  const pane = harness.getEl('todos-pane');
  const selectEl = pane.querySelector('#pt-todos-source-filter');
  const searchEl = pane.querySelector('#pt-todos-search');

  // [P1-1a] pointerdown without focus + pointercancel resets pointer flag immediately
  harness.docObj.activeElement = null;
  selectEl.dispatchEvent({ type: 'pointerdown', button: 0, bubbles: true });
  assert.equal(harness.api.todoSourceSelectPointerActive, true);
  harness.ctx.window.dispatchEvent({ type: 'pointercancel' });
  assert.equal(harness.api.todoSourceSelectPointerActive, false);

  // [P1-1b] pointerdown without focus + pointerup off-element resets via microtask
  selectEl.dispatchEvent({ type: 'pointerdown', button: 0, bubbles: true });
  assert.equal(harness.api.todoSourceSelectPointerActive, true);
  harness.ctx.window.dispatchEvent({ type: 'pointerup' });
  await Promise.resolve();
  assert.equal(harness.api.todoSourceSelectPointerActive, false);

  // [P1-1c] window.blur & document.hasFocus()===false unlock focused <select> so silent refresh never freezes
  selectEl.focus();
  selectEl.dispatchEvent({ type: 'pointerdown', button: 0, bubbles: true });
  extraBetaSource = true;
  sourcesVersion = 2;
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(harness.api.taskTodosDeferredSilentRender, true);
  assert.equal(selectEl.querySelector('option[value="task:tsk-777"]'), null);

  // Simulate user switching focus away to main editor (webview window blurred while selectEl stayed activeElement)
  harness.ctx.window.dispatchEvent({ type: 'blur' });
  assert.equal(harness.api.todoSourceSelectPointerActive, false);
  assert.ok(selectEl.querySelector('option[value="task:tsk-777"]'), 'window.blur settles deferred options');

  extraBetaSource = false;
  sourcesVersion = 3;
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(harness.api.taskTodosDeferredSilentRender, false, 'Blurred webview no longer freezes silent updates');
  assert.equal(selectEl.querySelector('option[value="task:tsk-777"]'), null);
  harness.ctx.window.dispatchEvent({ type: 'focus' });

  // Verify document.hasFocus() === false independently prevents silent freeze even without window.blur
  selectEl.focus();
  harness.docObj.hasFocus = () => false;
  extraBetaSource = true;
  sourcesVersion = 4;
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(harness.api.taskTodosDeferredSilentRender, false);
  assert.ok(selectEl.querySelector('option[value="task:tsk-777"]'));
  delete harness.docObj.hasFocus;

  // [P2-1] Focused #pt-todos-search during silent refresh syncs #pt-todos-source-filter + lane counts without stealing focus or clearing input
  extraBetaSource = false;
  sourcesVersion = 5;
  await harness.api.loadTaskTodos({ force: true });
  searchEl.focus();
  searchEl.value = 'Beta';
  searchEl.dispatchEvent({ type: 'input', bubbles: true });
  assert.equal(pane.querySelector('.pt-todos-lane-pill[data-lane="next"] .tabular').textContent, '1');

  extraBetaSource = true;
  sourcesVersion = 6;
  await harness.api.loadTaskTodos({ force: true, silent: true });
  assert.equal(harness.docObj.activeElement, searchEl, 'Search focus preserved');
  assert.equal(searchEl.value, 'Beta', 'Search value preserved');
  assert.ok(selectEl.querySelector('option[value="task:tsk-777"]'), 'Source dropdown synced during search focus');
  assert.equal(pane.querySelector('.pt-todos-lane-pill[data-lane="next"] .tabular').textContent, '2', 'Lane pill count updated');
  assert.equal(pane.querySelectorAll('.pt-todo-row').length, 2);

  // [P2-2] resetTodoWorkbenchState clears #pt-todos-search DOM value even while focused
  assert.equal(harness.docObj.activeElement, searchEl);
  harness.api.resetTodoWorkbenchState();
  assert.equal(harness.api.todoSearchQuery, '');
  assert.equal(harness.api.todoImeComposing, false);
  assert.equal(searchEl.value, '');

  // [P2-5] Narrow viewport (<=520px, offsetWidth=168): explicit 240px persists without snapback; ArrowRight steps from 168->184; Home & dblclick toggle cleanly
  harness.ctx.window.innerWidth = 480;
  harness.docObj.__ganttLayoutSpec = { scrollWidth: 800, clientWidth: 460, leftCellWidth: 168 };
  await harness.api.loadTaskTodos({ force: true });
  harness.api.setTodoViewMode('gantt', { persist: false });
  const getSurface = () => pane.querySelector('.pt-gantt-surface');
  const getHandle = () => pane.querySelector('.pt-gantt-col-resizer.is-hdr-handle');

  assert.equal(harness.api.todoGanttLeftWidthExplicit, false);
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '');

  // Keyboard ArrowRight steps from rendered 168px -> 184px (not 256px)
  getHandle().focus();
  getHandle().dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidth, 184);
  assert.equal(harness.api.todoGanttLeftWidthExplicit, true);
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '184px');

  // Home restores responsive default and clears --pt-gantt-left-w-user
  getHandle().dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidth, 240);
  assert.equal(harness.api.todoGanttLeftWidthExplicit, false);
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '');

  // Dragging from 168px to exactly 240px retains inline --pt-gantt-left-w-user: 240px (no narrow snapback!)
  getHandle().dispatchEvent({ type: 'pointerdown', button: 0, clientX: 168, pointerId: 31, bubbles: true });
  harness.ctx.window.dispatchEvent({ type: 'pointermove', clientX: 240, pointerId: 31 });
  harness.ctx.window.dispatchEvent({ type: 'pointerup', clientX: 240, pointerId: 31 });
  await harness.api.flushUiPrefsQueue();
  assert.equal(harness.api.todoGanttLeftWidth, 240);
  assert.equal(harness.api.todoGanttLeftWidthExplicit, true);
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '240px');
  pane.querySelector('[data-action="todos-set-gantt-mode"][data-gantt-mode="time"]').click();
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '240px');

  // dblclick away from 168 resets to responsive default; dblclick at 168 expands; second dblclick resets
  harness.docObj.__ganttLayoutSpec = { scrollWidth: 800, clientWidth: 460, leftCellWidth: 240 };
  getHandle().dispatchEvent({ type: 'dblclick', bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidthExplicit, false);
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '');

  harness.docObj.__ganttLayoutSpec = { scrollWidth: 800, clientWidth: 460, leftCellWidth: 168 };
  getHandle().dispatchEvent({ type: 'dblclick', bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidthExplicit, true);
  assert.equal(harness.api.todoGanttLeftWidth > 168, true);
  harness.docObj.__ganttLayoutSpec = {
    scrollWidth: 800,
    clientWidth: 460,
    leftCellWidth: harness.api.todoGanttLeftWidth,
  };
  getHandle().dispatchEvent({ type: 'dblclick', bubbles: true });
  assert.equal(harness.api.todoGanttLeftWidthExplicit, false);
  assert.equal(getSurface().style.getPropertyValue('--pt-gantt-left-w-user'), '');
});
