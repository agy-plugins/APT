import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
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
const STORE_MJS_PATH = join(REPO_ROOT, 'lib', 'store.mjs');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const DRIFT_MJS_PATH = join(REPO_ROOT, 'lib', 'version-drift.mjs');

const UNICODE_TRIANGLE_RE = /[\u25b2-\u25b9\u25bc-\u25c3\u25e2-\u25e5\u25ec\u23f4-\u23f7]/;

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

function createTempEnv(t, prefix = 'apt-uiprefs-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(join(appDataDir, 'plugin_data', 'agy-powertools'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  t.after(() => {
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

async function importFreshStoreWithEnv(env) {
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
  const mod = await import(`${pathToFileURL(STORE_MJS_PATH).href}?test=${bust}`);
  if (typeof mod.resetUiPrefsCache === 'function') mod.resetUiPrefsCache();
  if (typeof mod.resetAppLocaleCache === 'function') mod.resetAppLocaleCache();

  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return { mod, restore };
}

function startTrackedMockLs(t) {
  const calls = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const p = String(req.url || '').split('?')[0];
      calls.push(p);
      res.setHeader('Content-Type', 'application/json');
      if (p.endsWith('/GetWorkspaceUris')) {
        res.end(JSON.stringify({ workspaceUris: [] }));
        return;
      }
      if (p.endsWith('/GetCascadeModelConfigData')) {
        res.end(
          JSON.stringify({
            clientModelConfigs: [
              { label: 'Gemini 3 Pro (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M26' } },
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
      resolveStart({
        address: `127.0.0.1:${addr.port}`,
        calls,
        clearCalls: () => {
          calls.length = 0;
        },
      });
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
        // ignore bad json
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
    const timer = setTimeout(() => {
      rejectPort(new Error(`Sidecar boot timeout. stdout=${outBuf} stderr=${errBuf}`));
    }, 10_000);
    child.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      const nl = outBuf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(outBuf.slice(0, nl).trim());
          resolvePort(parsed.port);
        } catch (err) {
          rejectPort(err);
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      errBuf += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`Sidecar exited early (${code}): ${errBuf}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async request(path, init = undefined) {
      const res = await fetch(`${baseUrl}${path}`, init);
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, headers: res.headers, text, json };
    },
  };
}

function extractBalancedFn(source, fnName) {
  const sig = `function ${fnName}(`;
  const asyncSig = `async function ${fnName}(`;
  let idx = source.indexOf(sig);
  if (idx < 0) idx = source.indexOf(asyncSig);
  assert.ok(idx >= 0, `Missing function ${fnName}`);
  const parenOpen = source.indexOf('(', idx);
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
  const braceOpen = source.indexOf('{', parenClose);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];
  for (let i = braceOpen; i < source.length; i += 1) {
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
      if (ch === '\\') {
        escaped = true;
      } else if (ch === '`') {
        inTpl = false;
      } else if (ch === '$' && next === '{') {
        tmplExprDepths.push(depth);
        depth += 1;
        inTpl = false;
        i += 1;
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
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length > 0 && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTpl = true;
        continue;
      }
      if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced function ${fnName}`);
}

function createFullHtmlAppHarness({
  htmlOverride = '',
  initialStorage = {},
  throwStorage = false,
  onFetch = null,
  runInlineBootScript = false,
} = {}) {
  const html = htmlOverride || readLf(HTML_PATH);
  const appJs = readLf(APP_JS_PATH);

  const storageMap = new Map(Object.entries(initialStorage || {}));
  const storageWrites = [];
  const localStorageObj = {
    getItem(k) {
      if (throwStorage) throw new Error('storage blocked');
      return storageMap.has(k) ? storageMap.get(k) : null;
    },
    setItem(k, v) {
      if (throwStorage) throw new Error('storage blocked');
      const s = String(v);
      storageMap.set(k, s);
      storageWrites.push({ key: k, value: s });
    },
    removeItem(k) {
      if (throwStorage) throw new Error('storage blocked');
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
    get lang() {
      return this._attrs.get('lang') || '';
    }
    set lang(v) {
      this._attrs.set('lang', String(v || ''));
    }
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      }
      this.parentNode = null;
    }
    getAttribute(k) {
      const lk = String(k || '').toLowerCase();
      return this._attrs.has(lk) ? this._attrs.get(lk) : null;
    }
    setAttribute(k, v) {
      const lk = String(k || '').toLowerCase();
      this._attrs.set(lk, String(v));
      if (lk === 'hidden') this.hidden = true;
      if (lk === 'disabled') this.disabled = v !== 'false';
      if (lk === 'value') this.value = String(v);
    }
    removeAttribute(k) {
      const lk = String(k || '').toLowerCase();
      this._attrs.delete(lk);
      if (lk === 'hidden') this.hidden = false;
      if (lk === 'disabled') this.disabled = false;
    }
    hasAttribute(k) {
      return this._attrs.has(String(k || '').toLowerCase());
    }
    appendChild(child) {
      if (!child) return child;
      if (child._isFrag) {
        for (const c of [...child.children]) this.appendChild(c);
        return child;
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      const eventObj = {
        ...ev,
        target: ev?.target || this,
        currentTarget: this,
        defaultPrevented: false,
        _stopped: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this._stopped = true;
        },
      };
      let node = this;
      while (node && !eventObj._stopped) {
        const list = node._listeners?.get(eventObj.type) || [];
        for (const fn of list) {
          eventObj.currentTarget = node;
          fn(eventObj);
        }
        node = ev?.bubbles ? node.parentNode : null;
      }
      return !eventObj.defaultPrevented;
    }
    click() {
      this.dispatchEvent({ type: 'click', bubbles: true, target: this });
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    scrollIntoView() {}
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    set innerHTML(markup) {
      this.children = [];
      const frag = parseFragmentFn(String(markup || ''), this.ownerDocument);
      for (const c of frag.children) this.appendChild(c);
    }
    get innerHTML() {
      return '';
    }
    set textContent(v) {
      this._textVal = String(v ?? '');
      this.children = this._textVal ? [new MockText(this._textVal, this.ownerDocument)] : [];
    }
    get textContent() {
      const parts = [];
      const walk = (n) => {
        if (n.nodeType === 3) {
          parts.push(n.textContent);
          return;
        }
        for (const c of n.children || []) walk(c);
      };
      walk(this);
      return parts.join('');
    }
    _matchesSimple(part) {
      let p = part.trim();
      if (!p) return false;
      const attrMatches = [];
      p = p.replace(/\[([^\]=]+)(?:="([^"]*)"|='([^']*)'|=([^\]]+))?\]/g, (_m, k, v1, v2, v3) => {
        const val = v1 !== undefined ? v1 : v2 !== undefined ? v2 : v3;
        attrMatches.push([k.trim().toLowerCase(), val]);
        return '';
      });
      const clsMatches = [];
      p = p.replace(/\.([a-zA-Z0-9_-]+)/g, (_m, c) => {
        clsMatches.push(c);
        return '';
      });
      let idMatch = '';
      p = p.replace(/#([a-zA-Z0-9_-]+)/g, (_m, idv) => {
        idMatch = idv;
        return '';
      });
      const tagMatch = p.trim().toUpperCase();
      if (tagMatch && this.tagName !== tagMatch) return false;
      if (idMatch && this.id !== idMatch) return false;
      for (const c of clsMatches) if (!this.classList.contains(c)) return false;
      for (const [ak, av] of attrMatches) {
        if (!this.hasAttribute(ak)) return false;
        if (av !== undefined && String(this.getAttribute(ak)) !== av) return false;
      }
      return true;
    }
    _matches(selector) {
      const segs = String(selector || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return segs.some((seg) => {
        const parts = seg.split(/\s+/).filter(Boolean);
        if (!parts.length) return false;
        if (!this._matchesSimple(parts[parts.length - 1])) return false;
        let cur = this.parentNode;
        for (let i = parts.length - 2; i >= 0; i -= 1) {
          while (cur && !cur._matchesSimple?.(parts[i])) cur = cur.parentNode;
          if (!cur) return false;
          cur = cur.parentNode;
        }
        return true;
      });
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur._matches && cur._matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const res = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.nodeType === 1) {
            if (c._matches(selector)) res.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return res;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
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
          stack[stack.length - 1].appendChild
            ? stack[stack.length - 1].appendChild(new MockText(txt, ownerDoc))
            : stack[stack.length - 1].children.push(new MockText(txt, ownerDoc));
        }
      }
      last = m.index + m[0].length;
      if (!m[2]) {
        if (m[0].startsWith('<script')) {
          const openEnd = m[0].indexOf('>');
          const openTag = m[0].slice(7, openEnd);
          const inner = m[0].slice(openEnd + 1, m[0].length - 9);
          const sEl = new MockEl('script', ownerDoc, openTag);
          sEl.textContent = inner;
          const parent = stack[stack.length - 1];
          parent.appendChild ? parent.appendChild(sEl) : parent.children.push(sEl);
        }
        continue;
      }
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
      const parent = stack[stack.length - 1];
      parent.appendChild ? parent.appendChild(el) : parent.children.push(el);
      if (!selfClose) stack.push(el);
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
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
    alert: (m) => {
      nativeDialogs.push({ type: 'alert', m });
    },
    confirm: (m) => {
      nativeDialogs.push({ type: 'confirm', m });
      return false;
    },
    prompt: (m) => {
      nativeDialogs.push({ type: 'prompt', m });
      return null;
    },
    fetch: async (url, init = {}) => {
      fetchLog.push({ url: String(url), init });
      if (typeof onFetch === 'function') {
        const res = await onFetch(String(url), init);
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

  if (runInlineBootScript) {
    const bootScriptEl = docObj.getElementById('pt-client-boot');
    assert.ok(bootScriptEl && bootScriptEl.textContent, 'Expected #pt-client-boot inline script');
    vm.runInContext(bootScriptEl.textContent, ctx);
  }

  const instrumented = appJs.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `
    globalThis.__APT_TEST = {
      get goalCompanionSkin() { return goalCompanionSkin; },
      get motionPreference() { return motionPreference; },
      get layoutWidthMode() { return layoutWidthMode; },
      get statusTintMode() { return statusTintMode; },
      get boardGroupMode() { return boardGroupMode; },
      get threadsSectionCollapsed() { return threadsSectionCollapsed; },
      get tasksCardCollapsed() { return tasksCardCollapsed; },
      get archivedThreadsCollapsed() { return archivedThreadsCollapsed; },
      get activeSettingsTab() { return activeSettingsTab; },
      get todoViewMode() { return todoViewMode; },
      get todoGanttMode() { return todoGanttMode; },
      get todoGanttLeftWidth() { return todoGanttLeftWidth; },
      get serverSupportsTodoGanttLeftWidthPref() { return serverSupportsTodoGanttLeftWidthPref; },
      get detailArchivedSortOrder() { return detailArchivedSortOrder; },
      get archivedSortOrder() { return archivedSortOrder; },
      get settingsDirtyByUser() { return settingsDirtyByUser; },
      get settingsScreenOpen() { return settingsScreenOpen; },
      get lastToastMsg() {
        const el = document.getElementById('board-toast') || document.getElementById('toast');
        return el ? el.textContent : '';
      },
      get uiPrefsSaveSeq() { return uiPrefsSaveSeq; },
      get uiPrefsQueueRunning() { return uiPrefsQueueRunning; },
      get uiPrefsServerPersisted() { return uiPrefsServerPersisted; },
      set uiPrefsSaveTimeoutMs(v) { uiPrefsSaveTimeoutMs = Number(v) || 8000; },
      get confirmedUiPrefs() { return { ...confirmedUiPrefs }; },
      get pendingUiPrefsPatch() { return { ...pendingUiPrefsPatch }; },
      get inFlightUiPrefsKeys() { return [...inFlightUiPrefsKeys]; },
      get transientUiPrefsOverrides() { return [...transientUiPrefsOverrides]; },
      set serverCapabilities(v) { serverCapabilities = v; },
      get serverCapabilities() { return serverCapabilities; },
      set lastSnap(v) { lastSnap = v; },
      set currentTab(v) { currentTab = v; },
      set loadedSettingsData(v) { loadedSettingsData = v; },
      setGoalCompanionSkin,
      cycleGoalCompanionSkin,
      setMotionPreference,
      setLayoutWidthMode,
      setStatusTintMode,
      setBoardGroupMode,
      setArchivedThreadsCollapsed,
      setActiveSettingsTab,
      setDetailArchivedSortOrder,
      setArchivedSortOrder,
      setTodoGanttLeftWidth,
      resetGoalCompanionAppearanceDefaults,
      queueUiPrefsPersist,
      flushUiPrefsQueue: () => uiPrefsFlushPromise || Promise.resolve(null),
      triggerLegacyUiPrefsMigrationIfReady,
      expandWorkingThreadsSectionForJump,
      captureUiPrefsHintToken,
      applyServerUiPrefsHint,
      hydrateInitialUiPrefsFromBoot,
      openSettingsScreen,
      closeSettingsScreen,
      focusOrPreviewDecisionThread,
      bindOverviewEvents,
      bindArchivedFilterEvents,
      bindAppearanceSettingsEvents,
      bindSettingsTabsEvents,
      refreshBoard,
      loadSettingsData,
      inspectServerInfo,
      applyLocale,
      L,
      renderBoard,
      start,
    };
  })();
`,
  );

  vm.runInContext(instrumented, ctx);

  return {
    ctx,
    docObj,
    api: ctx.__APT_TEST,
    storageMap,
    storageWrites,
    fetchLog,
    nativeDialogs,
    getEl: (id) => docObj.getElementById(id),
  };
}

test('tsk-076 static hygiene: rev 40, 50 capabilities (ui_prefs_persistence), 41 drift files, trilingual I18N, 10 READMEs & zero forbidden chars', () => {
  const selfSrc = readStrictLf(THIS_FILE);
  assert.equal(selfSrc.includes('\u00b7'), false, 'Test file must not contain U+00B7');
  assert.equal(UNICODE_TRIANGLE_RE.test(selfSrc), false, 'Test file must not contain Unicode triangles');

  for (const p of [STORE_MJS_PATH, MAIN_MJS_PATH, DRIFT_MJS_PATH]) {
    readStrictLf(p);
    execFileSync(process.execPath, ['--check', p]);
  }
  execFileSync(process.execPath, ['--check', APP_JS_PATH]);

  const mainSrc = readStrictLf(MAIN_MJS_PATH);
  const storeSrc = readStrictLf(STORE_MJS_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const htmlSrc = readLf(HTML_PATH);
  const cssSrc = readLf(CSS_PATH);
  new vm.Script(appSrc, { filename: 'sidecars/threads/app.js' });

  for (const [label, txt] of [
    ['lib/store.mjs', storeSrc],
    ['sidecars/threads/main.mjs', mainSrc],
    ['sidecars/threads/app.js', appSrc],
    ['sidecars/threads/index.html', htmlSrc],
    ['sidecars/threads/theme.css', cssSrc],
  ]) {
    assert.equal(txt.includes('\u00b7'), false, `${label} must contain zero U+00B7`);
    assert.equal(UNICODE_TRIANGLE_RE.test(txt), false, `${label} must contain zero Unicode triangles`);
  }
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(appSrc), false);

  assert.match(mainSrc, /const SERVER_API_REVISION = 50;/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 50;/);
  const capsMatch = mainSrc.match(/const SERVER_CAPABILITIES = \[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const capItems = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(capItems.length, 61);
  assert.ok(capItems.includes("'ui_prefs_persistence'"));
  assert.ok(capItems.includes("'task_todos_workbench'"));
  assert.ok(capItems.includes("'remote_access_client_diagnostics'"));
  assert.ok(capItems.includes("'update_dismiss_and_fallback'"));
  assert.equal(capItems[capItems.length - 1], "'prompt_mounts_model_filter'");

  const i18nMatch = appSrc.match(/const I18N = \{[\s\S]*?\n  \};/);
  assert.ok(i18nMatch);
  const i18nCtx = {};
  vm.runInNewContext(`${i18nMatch[0]}; this.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-TW']).sort(), enKeys);
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    assert.ok(String(i18nCtx.I18N[loc].uiPrefsSaveErrToast || '').trim().length > 0);
  }

  const strippedCss = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((strippedCss.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(strippedCss), false);
  assert.equal(/--pt-surface\b(?!-)/.test(strippedCss), false);

  const readmes = readdirSync(REPO_ROOT).filter((f) => /^README(?:\.[a-zA-Z-]+)?\.md$/.test(f)).sort();
  assert.equal(readmes.length, 10);
  for (const name of readmes) {
    const buf = readFileSync(join(REPO_ROOT, name));
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${name} BOM`);
    const txt = buf.toString('utf8').replace(/\r\n/g, '\n');
    assert.equal(txt.includes('\r'), false, `${name} stray CR`);
    assert.equal(txt.includes('\u00b7'), false, `${name} U+00B7`);
    assert.ok(txt.includes('rev 45'), `${name} missing rev 41`);
    assert.ok(txt.includes('55'), `${name} missing 55 capabilities`);
    assert.ok(txt.includes('ui_prefs_persistence'), `${name} missing ui_prefs_persistence`);
    assert.ok(txt.includes('task_todos_workbench'), `${name} missing task_todos_workbench`);
    assert.equal(txt.includes('rev 39'), false, `${name} stale rev 39`);
  }
});

test('tsk-076 backend store: 9-key validation, default omission on disk, mtime cache, reset isolation & zero full-snapshot SQL', async (t) => {
  const env = createTempEnv(t, 'apt-store-uiprefs-');
  const { mod, restore } = await importFreshStoreWithEnv(env);
  t.after(restore);

  const dbMod = await import(`${pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href}?t=${Date.now()}`);
  const settingsPath = join(env.stateDir, 'settings.json');

  // 1. Default values: untouched non-uiPrefs save keeps settings.json free of uiPrefs (uiPrefsPersisted=false),
  //    while explicit default save writes compact uiPrefs: {} so uiPrefsPersisted=true survives restarts
  const eff0 = await mod.getEffectiveSettings({});
  assert.equal(eff0.uiPrefsPersisted, false);
  assert.deepEqual(eff0.uiPrefsPersistedKeys, []);
  assert.deepEqual(eff0.uiPrefs, {
    companionSkin: 'orb',
    motionPreference: 'normal',
    layoutWidthMode: 'wide',
    statusTintMode: 'off',
    boardGroupMode: 'grouped',
    threadsSectionCollapsed: false,
    tasksCollapsed: true,
    archivedThreadsCollapsed: false,
    settingsActiveTab: 'models',
    todoViewMode: 'list',
    todoGanttMode: 'phase',
    todoGanttLeftWidth: 240,
    detailArchivedSortOrder: 'desc',
    archivedSortOrder: 'desc',
  });

  await mod.saveSettingsWithFastResponse({
    scope: 'global',
    worktreeModel: 'MODEL_PLACEHOLDER_M26',
  });
  const diskLegacy = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal('uiPrefs' in diskLegacy, false, 'Untouched model save must omit uiPrefs block');
  assert.equal(mod.resolveUiPrefsMetaState().uiPrefsPersisted, false);

  const fastDefaultRes = mod.saveUiPrefsFast({
    scope: 'global',
    uiPrefs: { companionSkin: 'orb', tasksCollapsed: true },
  });
  assert.equal(fastDefaultRes.ok, true);
  assert.equal(fastDefaultRes.uiPrefsPersisted, true);
  assert.deepEqual(fastDefaultRes.uiPrefs, eff0.uiPrefs);
  const diskAfterDefaults = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(diskAfterDefaults.version, 1);
  assert.deepEqual(diskAfterDefaults.uiPrefs, {}, 'Explicit default save writes {} persisted marker');

  // Subsequent non-uiPrefs save preserves uiPrefs: {} marker
  await mod.saveSettingsWithFastResponse({
    scope: 'global',
    readOnlyModel: 'MODEL_PLACEHOLDER_M26',
  });
  assert.equal(mod.resolveUiPrefsMetaState().uiPrefsPersisted, true);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')).uiPrefs, {});

  // 2. Persist all 13 custom values safely
  const customAll9 = {
    companionSkin: 'pixel',
    motionPreference: 'soft',
    layoutWidthMode: 'fill',
    statusTintMode: 'on',
    boardGroupMode: 'flat',
    threadsSectionCollapsed: true,
    tasksCollapsed: false,
    archivedThreadsCollapsed: true,
    settingsActiveTab: 'general',
    todoViewMode: 'gantt',
    todoGanttMode: 'time',
    todoGanttLeftWidth: 320,
    detailArchivedSortOrder: 'asc',
    archivedSortOrder: 'asc',
  };
  const saveAllRes = mod.saveUiPrefsFast({ scope: 'global', uiPrefs: customAll9 });
  assert.equal(saveAllRes.ok, true);
  assert.deepEqual(saveAllRes.uiPrefs, customAll9);
  const diskSaved = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(diskSaved.version, 1);
  assert.deepEqual(diskSaved.uiPrefs, customAll9);

  // 3. Fail-closed 400 validation never corrupts saved settings
  const invalidPayloads = [
    null,
    [],
    'pixel',
    { unknownKey: true },
    { companionSkin: 'alien' },
    { motionPreference: 'fast' },
    { layoutWidthMode: 'ultra' },
    { statusTintMode: 'auto' },
    { boardGroupMode: 'kanban' },
    { threadsSectionCollapsed: '1' },
    { tasksCollapsed: 0 },
    { archivedThreadsCollapsed: 'false' },
    { settingsActiveTab: 'debug' },
    { todoViewMode: 'kanban' },
    { todoGanttMode: 'quarter' },
    { todoGanttLeftWidth: '240' },
    { todoGanttLeftWidth: true },
    { todoGanttLeftWidth: null },
    { todoGanttLeftWidth: Number.NaN },
    { todoGanttLeftWidth: Number.POSITIVE_INFINITY },
    { todoGanttLeftWidth: 240.5 },
    { todoGanttLeftWidth: 155 },
    { todoGanttLeftWidth: 561 },
    { detailArchivedSortOrder: 'chronological' },
    { archivedSortOrder: 'newest' },
  ];
  for (const badPatch of invalidPayloads) {
    const fastBad = mod.saveUiPrefsFast({ scope: 'global', uiPrefs: badPatch });
    assert.equal(fastBad.ok, false);
    assert.equal(fastBad.statusCode, 400);
    assert.equal(fastBad.errorCode, 'invalid_request');
    const settingsBad = await mod.saveSettingsWithFastResponse({
      scope: 'global',
      uiPrefs: badPatch,
    });
    assert.equal(settingsBad.ok, false);
    assert.equal(settingsBad.statusCode, 400);
    assert.equal(settingsBad.errorCode, 'invalid_request');
  }
  const projBad = await mod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: REPO_ROOT,
    uiPrefs: { companionSkin: 'bot' },
  });
  assert.equal(projBad.ok, false);
  assert.equal(projBad.statusCode, 400);
  assert.equal(projBad.errorCode, 'invalid_request');
  // Existing saved 9 custom values intact
  assert.deepEqual(mod.resolveUiPrefsState(), customAll9);

  // 4. mtime cache hot-path + external update invalidation
  const externalTime = Date.now() + 2000;
  const patchedExternal = {
    ...diskSaved,
    uiPrefs: { ...customAll9, companionSkin: 'geo' },
  };
  writeFileSync(settingsPath, JSON.stringify(patchedExternal, null, 2), 'utf8');
  utimesSync(settingsPath, externalTime / 1000, externalTime / 1000);
  assert.equal(mod.resolveUiPrefsState().companionSkin, 'geo');
  // Restore back to customAll9
  mod.saveUiPrefsFast({ scope: 'global', uiPrefs: { companionSkin: 'pixel' } });

  // 5. Reset section isolation: 'models' keeps uiPrefs, 'appearance' resets uiPrefs while keeping models
  await mod.saveSettingsWithFastResponse({
    scope: 'global',
    worktreeModel: 'MODEL_PLACEHOLDER_M26',
  });
  await mod.saveSettingsWithFastResponse({
    scope: 'global',
    section: 'models',
    reset: true,
  });
  assert.deepEqual(mod.resolveUiPrefsState(), customAll9, 'Resetting models must preserve uiPrefs');

  await mod.saveSettingsWithFastResponse({
    scope: 'global',
    worktreeModel: 'MODEL_PLACEHOLDER_M26',
  });
  await mod.saveSettingsWithFastResponse({
    scope: 'global',
    section: 'appearance',
    reset: true,
  });
  assert.deepEqual(mod.resolveUiPrefsState(), eff0.uiPrefs, 'Resetting appearance must reset uiPrefs');
  assert.equal((await mod.getEffectiveSettings({})).worktreeModel, 'MODEL_PLACEHOLDER_M26');

  // 6. Zero full-snapshot SQL reads/writes during buildCachedStateSnapshot + resolveUiPrefsState
  dbMod.resetDbPerfStats();
  mod.resetStorePerfCaches();
  mod.buildCachedStateSnapshot({ compact: true });
  const fastStatePrefs = mod.resolveUiPrefsState();
  const perf = mod.getStorePerfCounters();
  assert.equal(perf.dbFullSnapshotReads, 0);
  assert.equal(perf.dbFullSnapshotWrites, 0);
  assert.deepEqual(fastStatePrefs, eff0.uiPrefs);

  // 7. P2-1 non-strict disk tolerance: unknown future key/skin preserves valid sibling keys on model save
  const futureDisk = {
    version: 1,
    defaults: { worktreeModel: 'MODEL_PLACEHOLDER_M26' },
    uiPrefs: {
      companionSkin: 'future_skin_v9',
      layoutWidthMode: 'fill',
      boardGroupMode: 'flat',
      futureExperimentalFlag: true,
    },
    projects: {},
  };
  writeFileSync(settingsPath, JSON.stringify(futureDisk, null, 2), 'utf8');
  utimesSync(settingsPath, (Date.now() + 4000) / 1000, (Date.now() + 4000) / 1000);
  mod.resetUiPrefsCache();
  await mod.saveSettingsWithFastResponse({
    scope: 'global',
    reviewModel: 'MODEL_PLACEHOLDER_M26',
  });
  const afterTolerantRead = mod.resolveUiPrefsMetaState();
  assert.equal(afterTolerantRead.uiPrefsPersisted, true);
  assert.equal(afterTolerantRead.uiPrefs.companionSkin, 'orb');
  assert.equal(afterTolerantRead.uiPrefs.layoutWidthMode, 'fill');
  assert.equal(afterTolerantRead.uiPrefs.boardGroupMode, 'flat');

  // 8. P2-2 project-scope reset/appearance rejection must NOT clear project model overrides or global uiPrefs
  await mod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: REPO_ROOT,
    worktreeModel: 'MODEL_PLACEHOLDER_M26',
    readOnlyModel: 'MODEL_PLACEHOLDER_M26',
    reviewModel: 'MODEL_PLACEHOLDER_M26',
  });
  const projAppearanceReset = await mod.saveSettingsWithFastResponse({
    scope: 'project',
    workspacePath: REPO_ROOT,
    section: 'appearance',
    reset: true,
  });
  assert.equal(projAppearanceReset.ok, false);
  assert.equal(projAppearanceReset.statusCode, 400);
  assert.equal(projAppearanceReset.errorCode, 'invalid_request');
  assert.throws(
    () =>
      mod.saveSettings({
        scope: 'project',
        workspaceKey: REPO_ROOT,
        section: 'appearance',
        reset: true,
      }),
    (err) => err && err.statusCode === 400 && err.code === 'invalid_request',
  );
  const projEffAfter = await mod.getEffectiveSettings({ workspacePath: REPO_ROOT });
  assert.equal(projEffAfter.project.worktreeModel, 'MODEL_PLACEHOLDER_M26');
  assert.equal(projEffAfter.project.readOnlyModel, 'MODEL_PLACEHOLDER_M26');
  assert.equal(projEffAfter.project.reviewModel, 'MODEL_PLACEHOLDER_M26');
  assert.equal(mod.resolveUiPrefsState().layoutWidthMode, 'fill');
});

test('tsk-076 Sidecar HTTP E2E: GET 405 guard, fast-path POST skipping LS/probes, SSR <html data-*> + pt-client-boot XSS safety & port restart hydration', async (t) => {
  const env = createTempEnv(t, 'apt-http-uiprefs-');
  const ls = await startTrackedMockLs(t);
  const sidecar = await startSidecarHttpServer(t, env, ls.address);

  // 1. GET /api/settings_save and /api/settings_save_get with uiPrefs rejected with 405
  const getSave1 = await sidecar.request(
    `/api/settings_save?uiPrefs=${encodeURIComponent(JSON.stringify({ companionSkin: 'pixel' }))}`,
  );
  assert.equal(getSave1.status, 405);

  const getSave2 = await sidecar.request(
    `/api/settings_save_get?scope=global&uiPrefs=${encodeURIComponent(JSON.stringify({ companionSkin: 'pixel' }))}`,
  );
  assert.equal(getSave2.status, 405);
  assert.equal(getSave2.json.errorCode, 'method_not_allowed');

  // 2. Reject invalid uiPrefs / project scope over HTTP POST with 400
  const badHttp = await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'project', workspacePath: REPO_ROOT, uiPrefs: { companionSkin: 'bot' } }),
  });
  assert.equal(badHttp.status, 400);
  assert.equal(badHttp.json.errorCode, 'invalid_request');

  // 3. Fast-path POST /api/settings_save saves all 9 prefs cleanly with ZERO LS RPC calls!
  ls.clearCalls();
  const customAll9 = {
    companionSkin: 'bot',
    motionPreference: 'off',
    layoutWidthMode: 'fixed',
    statusTintMode: 'on',
    boardGroupMode: 'flat',
    threadsSectionCollapsed: true,
    tasksCollapsed: false,
    archivedThreadsCollapsed: true,
    settingsActiveTab: 'automation',
    todoViewMode: 'gantt',
    todoGanttMode: 'time',
    todoGanttLeftWidth: 336,
    detailArchivedSortOrder: 'asc',
    archivedSortOrder: 'asc',
  };
  const saveRes = await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', uiPrefs: customAll9 }),
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.json.ok, true);
  assert.deepEqual(saveRes.json.uiPrefs, customAll9);
  assert.equal(saveRes.json.serverInfo.apiRevision, 50);
  assert.equal(saveRes.json.serverInfo.capabilities.length, 61);
  assert.equal(ls.calls.length, 0, 'Pure uiPrefs fast-path must make ZERO LS RPC calls');

  // 4. GET / SSR injects <html data-status-tint data-layout-width data-motion> & pt-client-boot meta
  const pageRes = await sidecar.request('/');
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get('x-pt-api-revision'), '50');
  assert.match(pageRes.text, /<html\b[^>]*data-status-tint="on"/);
  assert.match(pageRes.text, /<html\b[^>]*data-layout-width="fixed"/);
  assert.match(pageRes.text, /<html\b[^>]*data-motion="off"/);
  const metaMatch = pageRes.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(metaMatch);
  const bootMeta = JSON.parse(decodeHtmlAttr(metaMatch[1]));
  assert.deepEqual(bootMeta.uiPrefs, customAll9);
  assert.ok(bootMeta.capabilities.includes('ui_prefs_persistence'));

  // 5. Simulate Sidecar port restart with empty localStorage (zero-FOUC inline script + app.js hydration)
  const restartedApp = createFullHtmlAppHarness({
    htmlOverride: pageRes.text,
    initialStorage: {},
    runInlineBootScript: true,
  });
  assert.equal(restartedApp.docObj.documentElement.getAttribute('data-status-tint'), 'on');
  assert.equal(restartedApp.docObj.documentElement.getAttribute('data-layout-width'), 'fixed');
  assert.equal(restartedApp.docObj.documentElement.getAttribute('data-motion'), 'off');
  assert.equal(restartedApp.api.goalCompanionSkin, 'bot');
  assert.equal(restartedApp.api.motionPreference, 'off');
  assert.equal(restartedApp.api.layoutWidthMode, 'fixed');
  assert.equal(restartedApp.api.statusTintMode, 'on');
  assert.equal(restartedApp.api.boardGroupMode, 'flat');
  assert.equal(restartedApp.api.threadsSectionCollapsed, true);
  assert.equal(restartedApp.api.tasksCardCollapsed, false);
  assert.equal(restartedApp.api.archivedThreadsCollapsed, true);
  assert.equal(restartedApp.api.activeSettingsTab, 'automation');
  assert.equal(restartedApp.api.todoGanttLeftWidth, 336);
  assert.equal(restartedApp.api.detailArchivedSortOrder, 'asc');
  assert.equal(restartedApp.api.archivedSortOrder, 'asc');
  assert.equal(restartedApp.storageMap.get('apt.companionSkin'), 'bot');
  assert.equal(restartedApp.storageMap.get('apt.settingsActiveTab'), 'automation');
  assert.equal(restartedApp.storageMap.get('apt.todoGanttLeftWidth'), '336');
  assert.equal(restartedApp.storageMap.get('apt.detailArchivedSortOrder'), 'asc');
  assert.equal(restartedApp.storageMap.get('apt.archivedSortOrder'), 'asc');

  // 6. GET /api/state & GET /api/settings both mirror uiPrefs accurately
  const stateRes = await sidecar.request('/api/state?compact=1');
  assert.equal(stateRes.status, 200);
  assert.deepEqual(stateRes.json.uiPrefs, customAll9);
  const settingsRes = await sidecar.request('/api/settings');
  assert.equal(settingsRes.status, 200);
  assert.deepEqual(settingsRes.json.settings.uiPrefs, customAll9);
});

test('tsk-076 frontend VM: coalesced queue, uiPrefsSaveSeq race guard, selective error rollback, temp vs active separation & legacy fallback', async () => {
  const baseHtml = readLf(HTML_PATH);
  const bootPayload = {
    startedVersion: '3.1.0-rc.2',
    apiRevision: 50,
    locale: 'en',
    uiLanguage: 'auto',
    detectedLocale: 'en',
    uiPrefs: {
      companionSkin: 'pixel',
      motionPreference: 'normal',
      layoutWidthMode: 'wide',
      statusTintMode: 'off',
      boardGroupMode: 'grouped',
      threadsSectionCollapsed: true,
      tasksCollapsed: true,
      archivedThreadsCollapsed: true,
      settingsActiveTab: 'general',
    },
    capabilities: ['coordinator_tasks', 'ui_language_setting', 'ui_prefs_persistence'],
  };
  const ssrHtml = baseHtml.replace(
    '</head>',
    `  <meta name="pt-client-boot" content="${JSON.stringify(bootPayload).replace(/"/g, '&quot;')}">\n</head>`,
  );

  // A. Coalescing synchronous appearance reset + race guard + partial key rollback + temp/active isolation
  const saveRequests = [];
  let resolveDeferredSave = null;
  let nextSaveStatus = 200;
  let resolveSlowState = null;

  const app = createFullHtmlAppHarness({
    htmlOverride: ssrHtml,
    initialStorage: {},
    runInlineBootScript: true,
    onFetch: (url, init) => {
      if (url.startsWith('/api/state')) {
        return new Promise((resolve) => {
          resolveSlowState = () =>
            resolve({
              ok: true,
              locale: 'en',
              threads: [],
              uiPrefs: bootPayload.uiPrefs,
              serverInfo: {
                startedVersion: '3.1.0-rc.2',
                apiRevision: 50,
                capabilities: bootPayload.capabilities,
              },
            });
        });
      }
      if (url.startsWith('/api/settings_save')) {
        const body = JSON.parse(init.body || '{}');
        saveRequests.push({ method: init.method, body });
        if (nextSaveStatus >= 400) {
          return {
            status: nextSaveStatus,
            body: { ok: false, error: 'Disk full' },
          };
        }
        if (resolveDeferredSave === 'DEFER') {
          return new Promise((resolve) => {
            resolveDeferredSave = (replyUiPrefs) =>
              resolve({
                ok: true,
                uiPrefs: replyUiPrefs || { ...bootPayload.uiPrefs, ...(body.uiPrefs || {}) },
                serverInfo: {
                  startedVersion: '3.1.0-rc.2',
                  apiRevision: 50,
                  capabilities: bootPayload.capabilities,
                },
              });
          });
        }
        return {
          ok: true,
          uiPrefs: { ...bootPayload.uiPrefs, ...(body.uiPrefs || {}) },
          serverInfo: {
            startedVersion: '3.1.0-rc.2',
            apiRevision: 50,
            capabilities: bootPayload.capabilities,
          },
        };
      }
      return { ok: true, locale: 'en' };
    },
  });

  // Boot state reflects pt-client-boot
  assert.equal(app.api.goalCompanionSkin, 'pixel');
  assert.equal(app.api.threadsSectionCollapsed, true);
  assert.equal(app.api.archivedThreadsCollapsed, true);
  assert.equal(app.api.activeSettingsTab, 'general');

  // 1. Slow /api/state poll started BEFORE user clicks skin='geo'; completes AFTER save completes -> uiPrefsSaveSeq blocks stale 'pixel'
  const pollP = app.api.refreshBoard(true);
  await new Promise((r) => setTimeout(r, 10));
  app.api.setGoalCompanionSkin('geo');
  await app.api.flushUiPrefsQueue();
  assert.equal(saveRequests.length, 1);
  assert.deepEqual(saveRequests[0], { method: 'POST', body: { scope: 'global', uiPrefs: { companionSkin: 'geo' } } });
  assert.equal(app.api.settingsDirtyByUser, false, 'uiPrefs persist must not mark settingsDirtyByUser');
  resolveSlowState();
  await pollP;
  assert.equal(app.api.goalCompanionSkin, 'geo', 'Stale /api/state must never overwrite newly saved companionSkin');

  // 2. Coalesced queue merges synchronous multi-setter calls into 1 POST
  app.api.setGoalCompanionSkin('bot');
  app.api.setMotionPreference('soft');
  app.api.setStatusTintMode('on');
  app.api.setLayoutWidthMode('fill', { silent: true });
  await app.api.flushUiPrefsQueue();
  assert.equal(saveRequests.length, 2, '4 synchronous setters must coalesce into 1 single POST');
  assert.deepEqual(saveRequests[1].body, {
    scope: 'global',
    uiPrefs: {
      companionSkin: 'bot',
      motionPreference: 'soft',
      layoutWidthMode: 'fill',
      statusTintMode: 'on',
    },
  });

  // 3. Failed save rolls back ONLY failed key(s), preserving earlier confirmed keys & showing toast (0 native dialogs)
  nextSaveStatus = 500;
  app.api.setLayoutWidthMode('fixed', { silent: true });
  await app.api.flushUiPrefsQueue();
  assert.equal(app.api.layoutWidthMode, 'fill', 'Failed key must roll back to confirmed value fill');
  assert.equal(app.api.goalCompanionSkin, 'bot', 'Unrelated confirmed companionSkin must remain bot');
  assert.equal(app.storageMap.get('apt.layoutWidthMode'), 'fill');
  assert.equal(app.nativeDialogs.length, 0);
  nextSaveStatus = 200;

  // 4. Temporary actions must NOT persist and must resist poll snap-back; manual actions MUST persist
  const savesBeforeTemp = saveRequests.length;
  app.api.setArchivedThreadsCollapsed(false, { persist: false });
  assert.equal(app.api.archivedThreadsCollapsed, false);
  assert.equal(app.storageMap.get('pt_archived_threads_collapsed'), '1', 'Temp expand keeps localStorage 1');

  app.api.openSettingsScreen({ tab: 'engines' });
  assert.equal(app.api.activeSettingsTab, 'engines');
  assert.equal(app.storageMap.get('apt.settingsActiveTab'), 'general', 'Deep-link keeps persisted tab general');

  // Server sync arrives while deep-link / temp expand is open: transient override resists snapping back!
  app.api.applyServerUiPrefsHint({
    uiPrefs: { ...app.api.confirmedUiPrefs, archivedThreadsCollapsed: true, settingsActiveTab: 'general' },
  });
  assert.equal(app.api.archivedThreadsCollapsed, false);
  assert.equal(app.api.activeSettingsTab, 'engines');

  // Closing Settings and reopening without requestedTab restores persisted 'general' tab
  app.api.closeSettingsScreen();
  app.api.openSettingsScreen();
  assert.equal(app.api.activeSettingsTab, 'general');
  await app.api.flushUiPrefsQueue();
  assert.equal(saveRequests.length, savesBeforeTemp, 'Temporary expands & deep-links must fire 0 settings_save requests');

  // Active clicks persist all remaining board/tab/collapse prefs (including toggle-threads-section & toggle-tasks DOM clicks)
  const boardContainer = app.docObj.createElement('div');
  const secEl = app.docObj.createElement('section');
  secEl.id = 'o2-threads-section';
  secEl.classList.add('collapsed');
  const secToggleBtn = app.docObj.createElement('button');
  secToggleBtn.id = 'btn-threads-toggle';
  secToggleBtn.setAttribute('data-action', 'toggle-threads-section');
  secEl.appendChild(secToggleBtn);
  const liveCard = app.docObj.createElement('div');
  liveCard.classList.add('overview-live-card', 'is-tasks-collapsed');
  const tasksToggleBtn = app.docObj.createElement('button');
  tasksToggleBtn.setAttribute('data-action', 'toggle-tasks');
  const tasksCard = app.docObj.createElement('div');
  tasksCard.id = 'tasks-progress-card';
  tasksCard.classList.add('collapsed');
  liveCard.appendChild(tasksToggleBtn);
  liveCard.appendChild(tasksCard);
  boardContainer.appendChild(secEl);
  boardContainer.appendChild(liveCard);
  app.docObj.body.appendChild(boardContainer);
  app.api.bindOverviewEvents(boardContainer);

  app.api.setBoardGroupMode('flat');
  app.api.setArchivedThreadsCollapsed(false, { persist: true });
  app.api.setActiveSettingsTab('automation', { persist: true });
  secToggleBtn.click();
  tasksToggleBtn.click();
  await app.api.flushUiPrefsQueue();
  assert.equal(saveRequests.length, savesBeforeTemp + 1);
  assert.deepEqual(saveRequests.at(-1).body.uiPrefs, {
    boardGroupMode: 'flat',
    threadsSectionCollapsed: false,
    tasksCollapsed: false,
    archivedThreadsCollapsed: false,
    settingsActiveTab: 'automation',
  });

  // Sort order uiPrefs persist via settings_save, resist poll snap-back when transient, and roll back on HTTP error
  app.api.setDetailArchivedSortOrder('asc');
  app.api.setArchivedSortOrder('asc');
  await app.api.flushUiPrefsQueue();
  assert.deepEqual(saveRequests.at(-1).body.uiPrefs, {
    detailArchivedSortOrder: 'asc',
    archivedSortOrder: 'asc',
  });
  assert.equal(app.storageMap.get('apt.detailArchivedSortOrder'), 'asc');
  assert.equal(app.storageMap.get('apt.archivedSortOrder'), 'asc');

  const savesBeforeTempSort = saveRequests.length;
  app.api.setArchivedSortOrder('desc', { persist: false });
  app.api.applyServerUiPrefsHint({
    uiPrefs: { ...app.api.confirmedUiPrefs, archivedSortOrder: 'asc' },
  });
  assert.equal(app.api.archivedSortOrder, 'desc', 'Transient sort override resists poll snap-back');
  assert.equal(app.storageMap.get('apt.archivedSortOrder'), 'asc');
  assert.equal(saveRequests.length, savesBeforeTempSort);

  app.api.setArchivedSortOrder('asc', { persist: true });
  await app.api.flushUiPrefsQueue();
  nextSaveStatus = 500;
  app.api.setDetailArchivedSortOrder('desc');
  await app.api.flushUiPrefsQueue();
  assert.equal(app.api.detailArchivedSortOrder, 'asc', 'Failed sort persist rolls back to confirmed asc');
  assert.equal(app.storageMap.get('apt.detailArchivedSortOrder'), 'asc');
  nextSaveStatus = 200;

  // Serial coalesced in-flight queue: clicking while save is in flight coalesces rapid clicks into Batch 2 (max 1 in-flight)
  resolveDeferredSave = 'DEFER';
  app.api.setGoalCompanionSkin('fluid');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof resolveDeferredSave, 'function', 'Batch 1 must be in flight');
  app.api.setGoalCompanionSkin('pulse');
  app.api.setGoalCompanionSkin('pixel');
  assert.equal(saveRequests.at(-1).body.uiPrefs.companionSkin, 'fluid');
  const finishBatch1 = resolveDeferredSave;
  resolveDeferredSave = null;
  finishBatch1({ ...app.api.confirmedUiPrefs, companionSkin: 'fluid' });
  await app.api.flushUiPrefsQueue();
  assert.equal(saveRequests.at(-1).body.uiPrefs.companionSkin, 'pixel');
  assert.equal(app.api.goalCompanionSkin, 'pixel');

  // B. Legacy backend without 'ui_prefs_persistence' degrades gracefully to pure localStorage (0 POST requests)
  const legacyApp = createFullHtmlAppHarness({
    initialStorage: { 'apt.companionSkin': 'pulse', 'apt.layoutWidthMode': 'fixed' },
    onFetch: () => ({ ok: true }),
  });
  legacyApp.api.serverCapabilities = new Set(['coordinator_tasks']);
  legacyApp.api.setGoalCompanionSkin('fluid');
  legacyApp.api.setLayoutWidthMode('wide', { silent: true });
  await legacyApp.api.flushUiPrefsQueue();
  assert.equal(legacyApp.fetchLog.filter((f) => f.url.includes('/api/settings_save')).length, 0);
  assert.equal(legacyApp.api.goalCompanionSkin, 'fluid');
  assert.equal(legacyApp.storageMap.get('apt.companionSkin'), 'fluid');
  assert.equal(legacyApp.storageMap.get('apt.layoutWidthMode'), 'wide');

  // C. Real extractBalancedFn slice guard: focusOrPreviewDecisionThread executes standalone without undefined helper crash
  const appRaw = readLf(APP_JS_PATH);
  const locateFnSrc = [
    'findThreadByFocusRef',
    'collectDecisionThreadPools',
    'findThreadCardNodeByRef',
    'expandThreadDomHierarchy',
    'applyThreadLocateHighlight',
    'focusOrPreviewDecisionThread',
  ]
    .map((n) => extractBalancedFn(appRaw, n))
    .join('\n');
  const sliceStore = new Map([['apt.threadsSectionCollapsed', '1']]);
  const dummyCard = {
    dataset: { thCard: 'th-1' },
    getAttribute: (k) => (k === 'data-th-card' ? 'th-1' : null),
    closest: () => null,
    querySelector: () => null,
    classList: { add() {}, remove() {} },
    scrollIntoView() {},
  };
  const locateSandbox = vm.createContext({
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
    setTimeout,
    clearTimeout,
    lastSnap: {
      scopeKey: '/repo',
      threads: [{ threadId: 'th-1', localId: 'thr-001', bucket: 'working' }],
      tasks: [],
    },
    cachedThreads: [{ threadId: 'th-1', localId: 'thr-001', bucket: 'working' }],
    currentTab: 'threads',
    threadsSectionCollapsed: true,
    archivedThreadsCollapsed: false,
    writeThreadsSectionCollapsedPref: (v) => sliceStore.set('apt.threadsSectionCollapsed', v ? '1' : '0'),
    threadOpenState: new Map(),
    document: {
      querySelector: () => null,
      querySelectorAll: (sel) => (String(sel).includes('o2-th') ? [dummyCard] : []),
      getElementById: () => null,
    },
    renderBoard: () => {},
    switchBoardTab: () => {},
  });
  vm.runInContext(`${locateFnSrc}\nthis.runLocate = focusOrPreviewDecisionThread;`, locateSandbox);
  assert.equal(locateSandbox.runLocate('th-1'), true);
  assert.equal(locateSandbox.threadsSectionCollapsed, false);
  assert.equal(sliceStore.get('apt.threadsSectionCollapsed'), '1');
});

test('tsk-076 P1-1 upgrade migration: legacy settings.json without uiPrefs preserves localStorage and migrates non-defaults once', async (t) => {
  const env = createTempEnv(t, 'apt-uiprefs-migrate-');
  const settingsPath = join(env.stateDir, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({ version: 1, defaults: { worktreeModel: 'MODEL_PLACEHOLDER_M26' }, projects: {} }, null, 2),
    'utf8',
  );
  const ls = await startTrackedMockLs(t);
  const sidecar = await startSidecarHttpServer(t, env, ls.address);

  // 1. Server exposes uiPrefsPersisted=false when settings.json lacks uiPrefs
  const pageRes = await sidecar.request('/');
  assert.equal(pageRes.status, 200);
  const metaMatch = pageRes.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(metaMatch);
  const bootMeta = JSON.parse(decodeHtmlAttr(metaMatch[1]));
  assert.equal(bootMeta.uiPrefsPersisted, false);
  assert.deepEqual(bootMeta.uiPrefsPersistedKeys, []);

  const stInit = await sidecar.request('/api/state?compact=1');
  assert.equal(stInit.status, 200);
  assert.equal(stInit.json.uiPrefsPersisted, false);

  // 2. Old user with localStorage custom prefs: frame 0 preserves fill/pixel/flat, stale poll does NOT overwrite,
  //    and one-shot migration POSTs non-default keys to settings.json
  const proxyLog = [];
  const legacyUpgradeApp = createFullHtmlAppHarness({
    htmlOverride: pageRes.text,
    initialStorage: {
      'apt.companionSkin': 'pixel',
      'apt.layoutWidthMode': 'fill',
      'apt.boardGroupMode': 'flat',
    },
    runInlineBootScript: true,
    onFetch: async (url, init) => {
      proxyLog.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
      if (url.startsWith('/api/settings_save')) {
        const res = await sidecar.request(url, init);
        return { status: res.status, body: res.json };
      }
      if (url.startsWith('/api/state')) {
        const res = await sidecar.request(url, init);
        return { status: res.status, body: res.json };
      }
      return { ok: true, locale: 'en' };
    },
  });

  // Zero-FOUC inline script + boot hydration preserved existing localStorage without resetting to defaults
  assert.equal(legacyUpgradeApp.docObj.documentElement.getAttribute('data-layout-width'), 'fill');
  assert.equal(legacyUpgradeApp.api.goalCompanionSkin, 'pixel');
  assert.equal(legacyUpgradeApp.api.layoutWidthMode, 'fill');
  assert.equal(legacyUpgradeApp.api.boardGroupMode, 'flat');
  assert.equal(legacyUpgradeApp.storageMap.get('apt.companionSkin'), 'pixel');
  assert.equal(legacyUpgradeApp.storageMap.get('apt.layoutWidthMode'), 'fill');
  assert.equal(legacyUpgradeApp.storageMap.get('apt.boardGroupMode'), 'flat');
  assert.equal(legacyUpgradeApp.api.uiPrefsServerPersisted, false);

  // Polling /api/state before migration finishes still does NOT overwrite pixel/fill/flat with defaults
  legacyUpgradeApp.api.applyServerUiPrefsHint({
    uiPrefs: { companionSkin: 'orb', layoutWidthMode: 'wide', boardGroupMode: 'grouped' },
    uiPrefsPersisted: false,
  });
  await legacyUpgradeApp.api.flushUiPrefsQueue();
  assert.equal(legacyUpgradeApp.api.goalCompanionSkin, 'pixel');
  assert.equal(legacyUpgradeApp.api.layoutWidthMode, 'fill');
  assert.equal(legacyUpgradeApp.api.boardGroupMode, 'flat');

  const migrationPosts = proxyLog.filter((r) => r.url.startsWith('/api/settings_save'));
  assert.equal(migrationPosts.length, 1, 'Migration must fire strictly once');
  assert.deepEqual(migrationPosts[0].body, {
    scope: 'global',
    uiPrefs: {
      companionSkin: 'pixel',
      layoutWidthMode: 'fill',
      boardGroupMode: 'flat',
    },
  });

  // Repeated trigger / poll stays idempotent and confirms uiPrefsPersisted=true on disk & server
  legacyUpgradeApp.api.triggerLegacyUiPrefsMigrationIfReady();
  await legacyUpgradeApp.api.flushUiPrefsQueue();
  assert.equal(proxyLog.filter((r) => r.url.startsWith('/api/settings_save')).length, 1);

  const stAfter = await sidecar.request('/api/state?compact=1');
  assert.equal(stAfter.json.uiPrefsPersisted, true);
  assert.equal(stAfter.json.uiPrefs.companionSkin, 'pixel');
  assert.equal(stAfter.json.uiPrefs.layoutWidthMode, 'fill');
  assert.equal(stAfter.json.uiPrefs.boardGroupMode, 'flat');

  // 3. Once user explicitly resets appearance to defaults, uiPrefsPersisted remains true (stale localStorage cannot resurrect)
  const resetRes = await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', section: 'appearance', reset: true }),
  });
  assert.equal(resetRes.status, 200);
  const pageAfterReset = await sidecar.request('/');
  const restartedReset = createFullHtmlAppHarness({
    htmlOverride: pageAfterReset.text,
    initialStorage: { 'apt.companionSkin': 'pixel', 'apt.layoutWidthMode': 'fill' },
    runInlineBootScript: true,
  });
  assert.equal(restartedReset.api.goalCompanionSkin, 'orb');
  assert.equal(restartedReset.api.layoutWidthMode, 'wide');
  assert.equal(restartedReset.docObj.documentElement.getAttribute('data-layout-width'), 'wide');

  // 4. Fresh user with empty/default localStorage + uiPrefsPersisted=false fires 0 unnecessary POSTs
  const emptyDiskEnv = createTempEnv(t, 'apt-uiprefs-empty-');
  const emptySidecar = await startSidecarHttpServer(t, emptyDiskEnv, ls.address);
  const emptyPage = await emptySidecar.request('/');
  const freshPosts = [];
  const freshApp = createFullHtmlAppHarness({
    htmlOverride: emptyPage.text,
    initialStorage: {},
    runInlineBootScript: true,
    onFetch: (url, init) => {
      freshPosts.push(url);
      return { ok: true, locale: 'en' };
    },
  });
  freshApp.api.triggerLegacyUiPrefsMigrationIfReady();
  await freshApp.api.flushUiPrefsQueue();
  assert.equal(freshPosts.filter((u) => u.startsWith('/api/settings_save')).length, 0);
});

test('tsk-076 P2-3 & P2-4 regressions: jump-threads non-persistence, timeout unlock + selective rollback & project appearance reset HTTP 400', async (t) => {
  // 1. P2-3: expandWorkingThreadsSectionForJump must NOT overwrite apt.threadsSectionCollapsed in localStorage
  const app = createFullHtmlAppHarness({
    initialStorage: { 'apt.threadsSectionCollapsed': '1' },
    onFetch: () => ({ ok: true }),
  });
  assert.equal(app.api.threadsSectionCollapsed, true);
  app.api.expandWorkingThreadsSectionForJump();
  assert.equal(app.api.threadsSectionCollapsed, false);
  assert.equal(app.storageMap.get('apt.threadsSectionCollapsed'), '1');

  // 2. P2-4: Hanging settings_save times out after uiPrefsSaveTimeoutMs, rolls back timed-out key & unlocks queue for next edit
  const baseHtml = readLf(HTML_PATH);
  const caps = ['coordinator_tasks', 'ui_prefs_persistence'];
  const hydratedHtml = baseHtml.replace(
    '</head>',
    `  <meta name="pt-client-boot" content="${JSON.stringify({
      startedVersion: '3.1.0-rc.2',
      apiRevision: 50,
      uiPrefsPersisted: true,
      uiPrefs: { companionSkin: 'pixel', layoutWidthMode: 'fill' },
      capabilities: caps,
    }).replace(/"/g, '&quot;')}">\n</head>`,
  );
  let hangNextSave = true;
  const reqLog = [];
  const timeoutApp = createFullHtmlAppHarness({
    htmlOverride: hydratedHtml,
    initialStorage: {},
    runInlineBootScript: true,
    onFetch: (url, init) => {
      if (url.startsWith('/api/settings_save')) {
        const body = JSON.parse(init?.body || '{}');
        reqLog.push(body);
        if (hangNextSave) {
          hangNextSave = false;
          return new Promise(() => {}); // Simulate hung socket
        }
        return {
          ok: true,
          uiPrefs: { ...timeoutApp.api.confirmedUiPrefs, ...(body.uiPrefs || {}) },
          uiPrefsPersisted: true,
          serverInfo: { startedVersion: '3.1.0-rc.2', apiRevision: 50, capabilities: caps },
        };
      }
      return { ok: true };
    },
  });
  timeoutApp.api.uiPrefsSaveTimeoutMs = 40;
  timeoutApp.api.setLayoutWidthMode('fixed', { silent: true });
  assert.equal(timeoutApp.api.layoutWidthMode, 'fixed');
  await timeoutApp.api.flushUiPrefsQueue();
  assert.equal(timeoutApp.api.layoutWidthMode, 'fill', 'Timed-out change must roll back to confirmed value');
  assert.equal(timeoutApp.api.goalCompanionSkin, 'pixel', 'Previously confirmed sibling pref preserved');
  assert.equal(timeoutApp.api.uiPrefsQueueRunning, false, 'Queue lock must unlock after timeout');
  assert.equal(timeoutApp.nativeDialogs.length, 0);

  // Queue remains healthy for next edit
  timeoutApp.api.setGoalCompanionSkin('pulse');
  await timeoutApp.api.flushUiPrefsQueue();
  assert.equal(timeoutApp.api.goalCompanionSkin, 'pulse');
  assert.equal(reqLog.length, 2);

  // 3. P2-2 HTTP E2E check: POST /api/settings_save { scope: 'project', section: 'appearance', reset: true } -> HTTP 400
  const env = createTempEnv(t, 'apt-http-uiprefs-p22-');
  const ls = await startTrackedMockLs(t);
  const sidecar = await startSidecarHttpServer(t, env, ls.address);
  await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: 'project',
      workspacePath: REPO_ROOT,
      worktreeModel: 'MODEL_PLACEHOLDER_M26',
    }),
  });
  const badProjReset = await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: 'project',
      workspacePath: REPO_ROOT,
      section: 'appearance',
      reset: true,
    }),
  });
  assert.equal(badProjReset.status, 400);
  assert.equal(badProjReset.json.errorCode, 'invalid_request');
  const checkProj = await sidecar.request(`/api/settings?workspace=${encodeURIComponent(REPO_ROOT)}`);
  assert.equal(checkProj.json.effective.worktreeModel, 'MODEL_PLACEHOLDER_M26');
});

test('tsk-095 todoGanttLeftWidth: boundary validation, disk default omission & key-level self-probing downgrade guard', async (t) => {
  // 1. Backend boundary acceptance [156, 560] and default 240 omission on disk
  const env = createTempEnv(t, 'apt-uiprefs-gantt-w-');
  const { mod, restore } = await importFreshStoreWithEnv(env);
  t.after(restore);
  const settingsPath = join(env.stateDir, 'settings.json');

  const minRes = mod.saveUiPrefsFast({ scope: 'global', uiPrefs: { todoGanttLeftWidth: 156 } });
  assert.equal(minRes.ok, true);
  assert.equal(minRes.uiPrefs.todoGanttLeftWidth, 156);

  const maxRes = mod.saveUiPrefsFast({ scope: 'global', uiPrefs: { todoGanttLeftWidth: 560 } });
  assert.equal(maxRes.ok, true);
  assert.equal(maxRes.uiPrefs.todoGanttLeftWidth, 560);

  const defRes = mod.saveUiPrefsFast({ scope: 'global', uiPrefs: { todoGanttLeftWidth: 240 } });
  assert.equal(defRes.ok, true);
  assert.equal(defRes.uiPrefs.todoGanttLeftWidth, 240);
  const diskObj = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal('todoGanttLeftWidth' in (diskObj.uiPrefs || {}), false, 'Default 240 must omit key on disk');

  // 2. Legacy 13-key backend (lacks todoGanttLeftWidth key in uiPrefs) must NEVER receive settings_save for todoGanttLeftWidth
  const baseHtml = readLf(HTML_PATH);
  const caps = ['coordinator_tasks', 'ui_prefs_persistence'];
  const legacyUiPrefs13 = {
    companionSkin: 'orb',
    motionPreference: 'normal',
    layoutWidthMode: 'wide',
    statusTintMode: 'off',
    boardGroupMode: 'grouped',
    threadsSectionCollapsed: false,
    tasksCollapsed: true,
    archivedThreadsCollapsed: false,
    settingsActiveTab: 'models',
    todoViewMode: 'gantt',
    todoGanttMode: 'phase',
    detailArchivedSortOrder: 'desc',
    archivedSortOrder: 'desc',
  };
  const legacyHtml = baseHtml.replace(
    '</head>',
    `  <meta name="pt-client-boot" content="${JSON.stringify({
      startedVersion: '3.1.0-rc.2',
      apiRevision: 50,
      uiPrefsPersisted: false,
      uiPrefs: legacyUiPrefs13,
      capabilities: caps,
    }).replace(/"/g, '&quot;')}">\n</head>`,
  );
  const postedPatches = [];
  let backendUpgraded = false;
  const legacyApp = createFullHtmlAppHarness({
    htmlOverride: legacyHtml,
    initialStorage: { 'apt.todoGanttLeftWidth': '310' },
    runInlineBootScript: true,
    onFetch: (url, init) => {
      if (url.startsWith('/api/settings_save')) {
        const body = JSON.parse(init?.body || '{}');
        postedPatches.push(body);
        if (!backendUpgraded && body.uiPrefs && 'todoGanttLeftWidth' in body.uiPrefs) {
          return { status: 400, json: { ok: false, errorCode: 'invalid_request' } };
        }
        return {
          ok: true,
          uiPrefs: {
            ...legacyUiPrefs13,
            ...(backendUpgraded ? { todoGanttLeftWidth: 240 } : {}),
            ...(body.uiPrefs || {}),
          },
          uiPrefsPersisted: true,
          serverInfo: { startedVersion: '3.1.0-rc.2', apiRevision: 50, capabilities: caps },
        };
      }
      return { ok: true };
    },
  });
  assert.equal(legacyApp.api.serverSupportsTodoGanttLeftWidthPref, false);
  assert.equal(legacyApp.api.todoGanttLeftWidth, 310);

  legacyApp.api.triggerLegacyUiPrefsMigrationIfReady();
  await legacyApp.api.flushUiPrefsQueue();
  legacyApp.api.setTodoGanttLeftWidth(332);
  await legacyApp.api.flushUiPrefsQueue();
  assert.equal(postedPatches.length, 0, 'Must skip backend POST when todoGanttLeftWidth is unsupported');
  assert.equal(legacyApp.storageMap.get('apt.todoGanttLeftWidth'), '332');
  assert.equal(legacyApp.api.todoGanttLeftWidth, 332);

  // 3. Once backend response includes todoGanttLeftWidth key, self-probing unlocks backend persistence
  backendUpgraded = true;
  legacyApp.api.applyServerUiPrefsHint({
    uiPrefs: {
      ...legacyUiPrefs13,
      todoGanttLeftWidth: 240,
    },
  });
  assert.equal(legacyApp.api.serverSupportsTodoGanttLeftWidthPref, true);
  legacyApp.api.setTodoGanttLeftWidth(368);
  await legacyApp.api.flushUiPrefsQueue();
  assert.equal(postedPatches.length, 1);
  assert.deepEqual(postedPatches[0].uiPrefs, { todoGanttLeftWidth: 368 });
  assert.equal(legacyApp.storageMap.get('apt.todoGanttLeftWidth'), '368');
});
