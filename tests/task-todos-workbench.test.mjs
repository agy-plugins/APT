import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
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
      res.setHeader('Content-Type', 'application/json');
      if (rpcName === 'ListConversations') {
        res.end(JSON.stringify({ conversations: [] }));
        return;
      }
      if (rpcName === 'GetConversationMetadata') {
        res.end(JSON.stringify({ conversationMetadata: { metadata: {} } }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => server.close());
      resolvePromise({
        address: `127.0.0.1:${addr.port}`,
        calls,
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
      this.scrollTop = 0;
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
      this.style = { setProperty() {}, removeProperty() {} };
      for (const [k, v] of parseAttrString(attrStr)) {
        const lk = k.toLowerCase();
        this._attrs.set(lk, v);
        if (lk === 'hidden') this.hidden = true;
        if (lk === 'disabled') this.disabled = true;
        if (lk === 'value') this.value = v;
        if (lk === 'checked') this.checked = true;
      }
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
      const parts = s.split(/(?=[.#\[])/);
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
  ctx.window = {
    location: ctx.location,
    localStorage: localStorageObj,
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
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
      get todoSelectedMap() { return todoSelectedMap; },
      get todoSelectedGanttItemKey() { return todoSelectedGanttItemKey; },
      get dossierTodoHideDone() { return dossierTodoHideDone; },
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
      refreshBoard,
      renderBoard,
      switchBoardTab,
      loadTaskTodos,
      renderTodosWorkbenchPane,
      setTodoViewMode,
      setTodoGanttMode,
      renderTaskDossierOverviewPane,
      bindTaskDossierEvents,
      openMountChecklistDocModal,
      jumpToPendingDecision,
      openDispatchDrawerForTodo,
      applyLocale,
      L,
      inspectServerInfo,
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

  assert.match(mainSrc, /const SERVER_API_REVISION = 41;/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 41;/);
  const capsMatch = mainSrc.match(/const SERVER_CAPABILITIES = \[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const caps = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(caps.length, 51);
  assert.equal(caps[caps.length - 1], "'task_todos_workbench'");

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

  const i18nMatch = appSrc.match(/const I18N = \{[\s\S]*?\n  \};/);
  assert.ok(i18nMatch);
  const i18nCtx = {};
  vm.runInNewContext(`${i18nMatch[0]}; this.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-TW']).sort(), enKeys);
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
});

test('HTTP E2E: GET /api/task_todos & POST-only /api/task_todos_action (405/404/409, cross-source advance_multi_todos & unmount) (#94)', async (t) => {
  const env = createTempEnv(t, 'apt-todos-http-');
  const { storeMod, restore } = await importFreshModules(env);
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
    `# ${t1.task.localId}\n\n## Roadmap & Todos\n- [ ] Task open step A\n`,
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

  // 3. GET /api/task_todos returns rev 41 + 51 caps + 2 sources
  const getTodos = await sidecar.request(`/api/task_todos?${qs}`);
  assert.equal(getTodos.status, 200);
  assert.equal(getTodos.json.serverInfo.apiRevision, 41);
  assert.equal(getTodos.json.serverInfo.capabilities.length, 51);
  assert.equal(getTodos.json.sources.length, 2);
  const taskSrc = getTodos.json.sources.find((s) => s.kind === 'task');
  const docSrc = getTodos.json.sources.find((s) => s.kind === 'checklist_doc');
  assert.ok(taskSrc && docSrc);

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
        { sourceId: taskSrc.sourceId, selector: taskSrc.todos[0].selector, expectedBaseSha256: taskSrc.contentSha256 },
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
        mountKind: 'manual',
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
  const harness = createFullTodoWorkbenchHarness({
    onFetch: (url, init) => {
      if (url.startsWith('/api/task_todos?')) {
        return { ...samplePayload, serverInfo: { apiRevision: 41, capabilities: fullCaps } };
      }
      if (url.startsWith('/api/task_todos_action')) {
        posted.push({ url, method: init.method, body: JSON.parse(init.body || '{}') });
        return {
          ok: true,
          sentCount: 2,
          serverInfo: { apiRevision: 41, capabilities: fullCaps },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        posted.push({ url, method: init.method, body: JSON.parse(init.body || '{}') });
        return { ok: true, serverInfo: { apiRevision: 41, capabilities: fullCaps } };
      }
      if (url.startsWith('/api/settings_save')) {
        posted.push({ url, method: init.method, body: JSON.parse(init.body || '{}') });
        return {
          ok: true,
          uiPrefs: { todoViewMode: 'gantt', todoGanttMode: 'time' },
          serverInfo: { apiRevision: 41, capabilities: fullCaps },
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
  harness.api.inspectServerInfo({ serverInfo: { apiRevision: 41, capabilities: [...harness.api.serverCapabilities] } });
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
  assert.equal(String(pane._rawInnerHtml || '').includes('&lt;img src=x'), true);
  assert.equal(pane.querySelectorAll('.pt-todo-row').length, 3, 'Done items hidden by default in List view');

  // Toggle completed shows all 4 rows
  pane.querySelector('[data-action="todos-toggle-done"]').click();
  assert.equal(pane.querySelectorAll('.pt-todo-row').length, 4);
  pane.querySelector('[data-action="todos-toggle-done"]').click();

  // Expand notes -> reveals Day 1 sub-instruction
  pane.querySelector('[data-action="todos-toggle-notes"]').click();
  assert.ok(pane.querySelector('.pt-todo-notes').textContent.includes('Day 1: golden hour shot'));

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

  // Clicking cross-section task checkbox passes includeAllSections: true
  const taskChk = pane.querySelector('.pt-todo-row[data-source-id="tsk-078"] [data-action="todos-toggle"]');
  taskChk.click();
  await new Promise((r) => setTimeout(r, 25));
  const toggleTaskPost = posted.find((p) => p.url === '/api/task_dossier_action' && p.body.action === 'toggle_todo');
  assert.ok(toggleTaskPost);
  assert.equal(toggleTaskPost.body.includeAllSections, true);

  // Switch to Refined D Gantt view + time submode + click bar -> populates Inspector
  pane.querySelector('[data-action="todos-set-view"][data-view="gantt"]').click();
  assert.equal(harness.api.todoViewMode, 'gantt');
  assert.ok(pane.querySelector('.pt-gantt-surface'));
  pane.querySelector('[data-action="todos-set-gantt-mode"][data-gantt-mode="time"]').click();
  assert.equal(harness.api.todoGanttMode, 'time');
  const firstBar = pane.querySelector('.pt-gantt-bar');
  assert.ok(firstBar);
  firstBar.click();
  assert.equal(Boolean(pane.querySelector('.pt-gantt-inspector').classList.contains('is-empty')), false);

  // Decision diamond / pill jump switches to Threads & expands decision card cleanly
  const decBtn = pane.querySelector('[data-action="todos-jump-decision"]');
  assert.ok(decBtn);
  decBtn.click();
  assert.equal(harness.api.currentTab, 'threads');
  assert.equal(harness.getEl('decisions-panel').classList.contains('collapsed'), false);

  // Prefilled dispatch drawer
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

  // View D Roadmap Upgrade: Next Step focus card + Hide Completed toggle + auto-hide when all done
  harness.api.openDossierTaskKey = 'tsk-078';
  harness.api.dossierData = {
    task: snapStub.tasks[0],
    dossier: {
      exists: true,
      contentSha256: 'c'.repeat(64),
      content: '## Roadmap & Todos\n- [x] Done A\n- [ ] Focus B\n',
      todos: [
        { todoIndex: 0, lineIndex: 1, lineHash: 'a0', checked: true, text: 'Done A' },
        { todoIndex: 1, lineIndex: 2, lineHash: 'a1', checked: false, text: 'Focus B' },
      ],
      roadmapSummary: { total: 2, done: 1, nextTodo: 'Focus B' },
    },
  };
  harness.api.bindTaskDossierEvents(harness.docObj);
  harness.api.renderTaskDossierOverviewPane();
  const ovPane = harness.getEl('dossier-pane-overview');
  assert.ok(ovPane.querySelector('.pt-dossier-next-card'), 'View D renders Focused Next Step card');
  assert.ok(ovPane.querySelector('.pt-dossier-next-text').textContent.includes('Focus B'));
  assert.equal(ovPane.querySelectorAll('.pt-dossier-todo-item').length, 2);
  ovPane.querySelector('[data-action="dossier-todo-toggle-hide-done"]').click();
  assert.equal(ovPane.querySelectorAll('.pt-dossier-todo-item').length, 1, 'Hide Completed filters out done items');

  // When all todos are done, Focus Next card disappears automatically
  harness.api.dossierData.dossier.todos[1].checked = true;
  harness.api.dossierData.dossier.roadmapSummary = { total: 2, done: 2, nextTodo: '' };
  harness.api.renderTaskDossierOverviewPane();
  assert.equal(ovPane.querySelector('.pt-dossier-next-card'), null);

  // Mount checklist modal uses #pt-modal without native dialogs
  harness.api.openMountChecklistDocModal();
  assert.equal(harness.getEl('pt-modal-mount-doc-box').hidden, false);
  assert.equal(harness.nativeDialogs.length, 0);
});
