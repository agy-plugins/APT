import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const STORE_MJS_PATH = join(REPO_ROOT, 'lib', 'store.mjs');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function createTempEnv(t, prefix = 'apt-ui-lang-') {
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

function writeHostLocaleConfig(geminiDir, lang) {
  writeFileSync(
    join(geminiDir, 'config', 'config.json'),
    JSON.stringify({ userSettings: { language: lang } }, null, 2),
    'utf8',
  );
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
  if (typeof mod.resetAppLocaleCache === 'function') mod.resetAppLocaleCache();

  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return { mod, restore };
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

function decodeHtmlAttr(raw) {
  return String(raw || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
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
      if (ch === '\\') escaped = true;
      else if (ch === '$' && next === '{') {
        tmplExprDepths.push(depth);
        depth += 1;
        inTpl = false;
        i += 1;
      } else if (ch === '`') {
        inTpl = false;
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
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTpl = true;
      } else if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for ${fnName}`);
}

function createFullHtmlAppHarness({
  htmlOverride = '',
  initialStorage = {},
  onFetch = null,
  useRealTimers = false,
} = {}) {
  const html = htmlOverride || readLf(HTML_PATH);
  const appJs = readLf(APP_JS_PATH);

  const storageMap = new Map(Object.entries(initialStorage || {}));
  const storageWrites = [];
  const localStorageObj = {
    getItem(k) {
      return storageMap.has(String(k)) ? storageMap.get(String(k)) : null;
    },
    setItem(k, v) {
      storageWrites.push({ key: String(k), value: String(v) });
      storageMap.set(String(k), String(v));
    },
    removeItem(k) {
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
    getBoundingClientRect() {
      return { top: 0, bottom: 100, left: 0, right: 300, width: 300, height: 100 };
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
  const timers = [];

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
    setTimeout: useRealTimers
      ? globalThis.setTimeout.bind(globalThis)
      : (fn, ms) => {
          const h = { fn, ms };
          timers.push(h);
          return h;
        },
    clearTimeout: useRealTimers ? globalThis.clearTimeout.bind(globalThis) : () => {},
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

  const instrumented = appJs.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `
    globalThis.__APT_TEST = {
      get curLocale() { return curLocale; },
      get uiLanguagePref() { return uiLanguagePref; },
      get confirmedUiLanguage() { return confirmedUiLanguage; },
      get detectedHostLocale() { return detectedHostLocale; },
      get uiLanguageSaveSeq() { return uiLanguageSaveSeq; },
      get uiLanguageSaving() { return uiLanguageSaving; },
      get uiLanguageQueueRunning() { return uiLanguageQueueRunning; },
      set uiLanguageSaveWatchdogMs(v) { uiLanguageSaveWatchdogMs = Number(v) || 15_000; },
      set settingsScreenOpen(v) { settingsScreenOpen = Boolean(v); },
      get settingsScreenOpen() { return settingsScreenOpen; },
      set lastSnap(v) { lastSnap = v; },
      set activeModalCtx(v) { activeModalCtx = v; },
      get activeModalCtx() { return activeModalCtx; },
      get slashCatalogState() { return slashCatalogState; },
      set slashMenuOpen(v) { slashMenuOpen = Boolean(v); },
      set openThreadId(v) { openThreadId = String(v || ''); },
      set pluginUpdateState(v) { pluginUpdateState = v; },
      set loadedSettingsData(v) { loadedSettingsData = v; },
      set selectableModels(v) { selectableModels = v; },
      get serverCapabilities() { return serverCapabilities; },
      L,
      applyLocale,
      resolveInitialBootLocale,
      captureUiLanguageHintToken,
      applyServerLocaleHint,
      selectUiLanguage,
      bindUiLanguageSettingsEvents,
      renderUiLanguageSettingsCard,
      inspectServerInfo,
      loadSlashCatalog,
      syncRebindCoordinatorModalLocale,
      flushPendingRebindCandidatesRender,
      renderSettingsScreen,
      populateSettingsModelPair,
      refreshBoard,
      loadSettingsData,
      openRebindCoordinatorModal,
      openMemoryActionModal,
      openBatchArchiveWorktreesModal,
      openCodexDangerSandboxModal,
      openCodexInstallModal,
      openWorktreeModal,
      openPluginUpdateModal,
      selectLocalizedReleaseNotes,
      start,
    };
  })();
`,
  );

  vm.createContext(ctx);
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

test('Issue #78 static hygiene contracts: API rev 38, 48 capabilities, ui_language_setting, trilingual I18N parity, 10 READMEs, CSS & zero-FOUC guards', () => {
  const mainSrc = readLf(MAIN_MJS_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const htmlSrc = readLf(HTML_PATH);
  const cssSrc = readLf(CSS_PATH);
  const storeSrc = readLf(STORE_MJS_PATH);

  // 1. Backend / frontend API alignment
  assert.match(mainSrc, /const SERVER_API_REVISION = 44;/);
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 44;/);
  const capsMatch = mainSrc.match(/const SERVER_CAPABILITIES = \[([\s\S]*?)\];/);
  assert.ok(capsMatch, 'SERVER_CAPABILITIES block must exist');
  const capItems = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(capItems.length, 54, `Expected 54 capabilities, got ${capItems.length}`);
  assert.ok(capItems.includes("'ui_language_setting'"));

  // 2. HTML placement: #settings-ui-language-card before #settings-appearance-card
  const langCardIdx = htmlSrc.indexOf('<div id="settings-ui-language-card"');
  const appCardIdx = htmlSrc.indexOf('<div id="settings-appearance-card"');
  const dossierCardIdx = htmlSrc.indexOf('<div id="settings-dossier-auto-card"');
  assert.ok(dossierCardIdx > 0 && langCardIdx > dossierCardIdx && appCardIdx > langCardIdx);
  for (const id of [
    'settings-ui-language-card',
    'lbl-ui-language-hdr',
    'ui-language-toast',
    'lbl-ui-language-mode',
    'set-ui-language-seg',
    'btn-ui-lang-auto',
    'btn-ui-lang-zh-cn',
    'btn-ui-lang-zh-tw',
    'btn-ui-lang-en',
    'desc-ui-language',
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `index.html missing id="${id}"`);
  }
  assert.match(htmlSrc, /id="btn-ui-lang-auto"[^>]*tabindex="0"/);
  assert.match(htmlSrc, /id="btn-ui-lang-zh-cn"[^>]*tabindex="-1"/);
  assert.match(htmlSrc, /id="btn-ui-lang-zh-tw"[^>]*tabindex="-1"/);
  assert.match(htmlSrc, /id="btn-ui-lang-en"[^>]*tabindex="-1"/);

  // 3. No hardcoded applyLocale('en') in start(); every .locale callback routes via applyServerLocaleHint
  const startFn = extractBalancedFn(appSrc, 'start');
  assert.equal(/applyLocale\(['"]en['"]\)/.test(startFn), false, 'start() must not hardcode applyLocale(\'en\')');
  assert.match(startFn, /resolveInitialBootLocale/);

  const rawApplyLocaleMatches = [...appSrc.matchAll(/applyLocale\(/g)];
  for (const m of rawApplyLocaleMatches) {
    const startIdx = Math.max(0, m.index - 220);
    const contextSlice = appSrc.slice(startIdx, m.index + 80);
    const allowed =
      contextSlice.includes('function applyLocale(') ||
      contextSlice.includes('applyLocale(rawLocale)') ||
      contextSlice.includes('applyServerLocaleHint') ||
      contextSlice.includes('resolveInitialBootLocale') ||
      contextSlice.includes('optimisticLocale') ||
      contextSlice.includes('confirmedLocale') ||
      contextSlice.includes('prevLocale');
    assert.ok(allowed, `Unguarded applyLocale() near offset ${m.index}: ${contextSlice}`);
  }

  // 4. Write API discipline & zero native dialogs in selectUiLanguage
  const selectLangFn = extractBalancedFn(appSrc, 'selectUiLanguage');
  assert.match(selectLangFn, /timeoutMs:\s*0/);
  assert.match(selectLangFn, /allowGetFallback:\s*false/);
  assert.equal(/\b(?:alert|confirm|prompt)\s*\(/.test(selectLangFn), false);

  // 5. Trilingual I18N symmetry & zero U+00B7
  const i18nCtx = { console, String, Number, Math, Array, Object };
  const i18nStart = appSrc.indexOf('const I18N = {');
  const i18nEnd = appSrc.indexOf('\n  let curLocale =', i18nStart);
  assert.ok(i18nStart > 0 && i18nEnd > i18nStart);
  vm.createContext(i18nCtx);
  vm.runInContext(`${appSrc.slice(i18nStart, i18nEnd)}\nthis.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-TW']).sort(), enKeys);
  for (const k of [
    'uiLanguageHdr',
    'uiLanguageModeLabel',
    'uiLanguageOptions',
    'uiLanguageLocaleNames',
    'uiLanguageAutoHint',
    'uiLanguageManualHint',
    'uiLanguageSavedToast',
    'uiLanguageSaveErrToast',
    'uiLanguageSaveTimeoutErr',
    'uiLanguageConfirmMismatchErr',
    'uiLanguageUnsupportedHint',
    'quotePreviewAriaLabel',
    'codexRefreshTip',
    'claudeRefreshTip',
  ]) {
    assert.ok(enKeys.includes(k), `I18N missing key ${k}`);
  }
  assert.equal('uiLanguageSavingToast' in i18nCtx.I18N.en, false, 'Unused uiLanguageSavingToast must be removed');
  assert.equal(
    i18nCtx.I18N['zh-CN'].uiLanguageLocaleNames['zh-TW'],
    '繁体中文',
    'zh-CN localization must use Simplified Chinese label 繁体中文',
  );
  const scanNoDot = (obj) => {
    for (const v of Object.values(obj)) {
      if (typeof v === 'string') assert.equal(v.includes('\u00b7'), false);
      else if (v && typeof v === 'object') scanNoDot(v);
    }
  };
  scanNoDot(i18nCtx.I18N);

  // 6. CSS redlines: 19 infinite rules, 0 transition:all, 0 bare --pt-surface, dark/light/tint-off/mobile rules
  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false);
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false);
  for (const sel of [
    '.seg-group.ui-language-seg',
    '.ui-language-seg .seg-btn',
    ':root[data-theme="light"] #settings-ui-language-card .ui-language-seg',
    ':root[data-status-tint="off"] #settings-ui-language-card .ui-language-seg .seg-btn.active',
    '@media (max-width: 400px)',
  ]) {
    assert.ok(cssNoComments.includes(sel), `theme.css missing ${sel}`);
  }

  // 7. 10 READMEs synced to rev 38, 48 capabilities, ui_language_setting, detailsIdx <= 70, no BOM, no U+00B7
  const readmes = readdirSync(REPO_ROOT).filter((f) => /^README.*\.md$/.test(f)).sort();
  assert.equal(readmes.length, 10);
  for (const name of readmes) {
    const buf = readFileSync(join(REPO_ROOT, name));
    assert.notEqual(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, true, `${name} has BOM`);
    const txt = buf.toString('utf8');
    assert.ok(txt.includes('rev 44'), `${name} missing rev 40`);
    assert.ok(txt.includes('54'), `${name} missing 50 capabilities`);
    assert.ok(txt.includes('ui_language_setting'), `${name} missing ui_language_setting`);
    assert.equal(txt.includes('\u00b7'), false, `${name} contains U+00B7`);
    const detLine = txt.split(/\r?\n/).findIndex((l) => l.includes('<details'));
    assert.ok(detLine >= 0 && detLine <= 70, `${name} details line too low: ${detLine}`);
  }

  // 8. Backend safety: strict LF on modified/created .mjs and zero execFileSync in main.mjs
  for (const p of [STORE_MJS_PATH, MAIN_MJS_PATH, join(REPO_ROOT, 'tests', 'ui-language-setting.test.mjs')]) {
    assert.equal(readFileSync(p, 'utf8').includes('\r\n'), false, `${p} must be strict LF`);
  }
  assert.equal(/\bexecFileSync\b/.test(mainSrc), false);
  assert.equal(storeSrc.includes('detectPromptLanguage'), true);
});

test('Backend settings.json uiLanguage validation, fail-closed 400, resolveAppLocale precedence & prompt-language isolation', async (t) => {
  const env = createTempEnv(t, 'apt-store-uilang-');
  writeHostLocaleConfig(env.geminiDir, 'zh-CN');
  const { mod, restore } = await importFreshStoreWithEnv(env);
  t.after(restore);

  // Default state: 'auto' follows host config 'zh-CN'
  assert.equal(mod.loadSettings().uiLanguage, 'auto');
  assert.equal(mod.resolveAppLocale(), 'zh-CN');
  assert.equal(mod.resolveDetectedHostLocale(), 'zh-CN');

  // Explicit override immediately invalidates localeCache without altering detectedLocale
  const savedTw = mod.saveSettings({ scope: 'global', uiLanguage: 'zh-TW' });
  assert.equal(savedTw.uiLanguage, 'zh-TW');
  assert.equal(mod.resolveAppLocale(), 'zh-TW');
  assert.equal(mod.resolveDetectedHostLocale(), 'zh-CN');

  // Strict prompt language decoupling: detectPromptLanguage remains purely input-driven
  assert.equal(mod.detectPromptLanguage('Please inspect the sidecar build pipeline'), 'en');
  assert.equal(mod.detectPromptLanguage('请检查侧边栏构建流程'), 'zh');

  // Omitting uiLanguage in unrelated global/project patches or non-ui_language resets MUST preserve uiLanguage
  mod.saveSettings({ scope: 'global', worktreeModel: 'pro' });
  assert.equal(mod.loadSettings().uiLanguage, 'zh-TW');
  mod.saveSettings({ scope: 'global', reset: true, section: 'models' });
  assert.equal(mod.loadSettings().uiLanguage, 'zh-TW');

  // Fail-closed 400 validation on invalid non-strings, unknown enum strings, or project scope overrides
  for (const badVal of [123, null, {}, [], '', '  ', 'ja', 'fr', 'zh', 'zh_CN', 'en-US']) {
    assert.throws(
      () => mod.saveSettings({ scope: 'global', uiLanguage: badVal }),
      (err) => err?.statusCode === 400 && /uiLanguage/i.test(err.message),
      `Expected 400 error for uiLanguage=${JSON.stringify(badVal)}`,
    );
    assert.throws(
      () =>
        mod.saveSettings({
          version: 1,
          defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
          projects: {},
          uiLanguage: badVal,
        }),
      (err) => err?.statusCode === 400 && /uiLanguage/i.test(err.message),
    );
    const fastBad = await mod.saveSettingsWithFastResponse({ scope: 'global', uiLanguage: badVal });
    assert.equal(fastBad.ok, false);
    assert.equal(fastBad.statusCode, 400);
    assert.equal(fastBad.errorCode, 'invalid_request');
  }
  assert.throws(
    () => mod.saveSettings({ scope: 'project', workspaceKey: 'repo-k', uiLanguage: 'en' }),
    (err) => err?.statusCode === 400,
  );
  assert.throws(
    () =>
      mod.saveSettings({
        version: 1,
        defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
        projects: { 'C:/repo-a': { uiLanguage: 'zh-CN' } },
      }),
    (err) => err?.statusCode === 400 && /uiLanguage/i.test(err.message),
    'Full-replace doc must also reject projects[*].uiLanguage via normalizeSettingsDoc strict mode',
  );
  // Persisted value stayed intact after all invalid rejections
  assert.equal(mod.loadSettings().uiLanguage, 'zh-TW');

  // Full replace omitting uiLanguage preserves existing 'zh-TW'
  mod.saveSettings({
    version: 1,
    defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
    projects: {},
  });
  assert.equal(mod.loadSettings().uiLanguage, 'zh-TW');

  // Case-normalized save + reset section 'ui_language' back to 'auto'
  const savedEn = mod.saveSettings({ uiLanguage: 'EN' });
  assert.equal(savedEn.uiLanguage, 'en');
  assert.equal(mod.resolveAppLocale(), 'en');
  mod.saveSettings({ scope: 'global', reset: true, section: 'ui_language' });
  assert.equal(mod.loadSettings().uiLanguage, 'auto');
  assert.equal(mod.resolveAppLocale(), 'zh-CN');
});

test('Sidecar HTTP E2E: / pt-client-boot hydration, <html lang> dynamic injection, /api/settings & /api/settings_save validation', async (t) => {
  const env = createTempEnv(t, 'apt-http-uilang-');
  writeHostLocaleConfig(env.geminiDir, 'zh-TW');
  writeFileSync(
    join(env.stateDir, 'settings.json'),
    JSON.stringify({ version: 1, uiLanguage: 'zh-CN', projects: {} }, null, 2),
    'utf8',
  );
  const lsAddr = await startMockLs(t);
  const sidecar = await startSidecarHttpServer(t, env, lsAddr);

  // 1. Initial GET / reflects uiLanguage: zh-CN overriding detectedLocale: zh-TW
  const page1 = await sidecar.request('/');
  assert.equal(page1.status, 200);
  assert.equal(page1.headers.get('x-pt-api-revision'), '44');
  assert.match(page1.text, /<html\b[^>]*\blang="zh-CN"/);
  const meta1 = page1.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  assert.ok(meta1);
  const boot1 = JSON.parse(decodeHtmlAttr(meta1[1]));
  assert.equal(boot1.apiRevision, 44);
  assert.equal(boot1.locale, 'zh-CN');
  assert.equal(boot1.uiLanguage, 'zh-CN');
  assert.equal(boot1.detectedLocale, 'zh-TW');

  // 2. GET /api/settings returns uiLanguage, locale, detectedLocale
  const s1 = await sidecar.request('/api/settings');
  assert.equal(s1.status, 200);
  assert.equal(s1.json.ok, true);
  assert.equal(s1.json.uiLanguage, 'zh-CN');
  assert.equal(s1.json.locale, 'zh-CN');
  assert.equal(s1.json.detectedLocale, 'zh-TW');
  assert.equal(s1.json.serverInfo.apiRevision, 44);
  assert.equal(s1.json.serverInfo.capabilities.length, 54);

  // 3. POST /api/settings_save rejects unknown/non-string uiLanguage with HTTP 400
  const badRes = await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', uiLanguage: 'de' }),
  });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.json.ok, false);
  assert.equal(badRes.json.errorCode, 'invalid_request');

  // 4. POST /api/settings_save saves 'en' and GET / immediately hydrates 'en'
  const saveEn = await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', uiLanguage: 'en' }),
  });
  assert.equal(saveEn.status, 200);
  assert.equal(saveEn.json.ok, true);
  assert.equal(saveEn.json.uiLanguage, 'en');
  assert.equal(saveEn.json.locale, 'en');
  assert.equal(saveEn.json.detectedLocale, 'zh-TW');

  const page2 = await sidecar.request('/');
  assert.match(page2.text, /<html\b[^>]*\blang="en"/);
  const meta2 = page2.text.match(/<meta\s+name="pt-client-boot"\s+content="([^"]+)">/i);
  const boot2 = JSON.parse(decodeHtmlAttr(meta2[1]));
  assert.equal(boot2.locale, 'en');
  assert.equal(boot2.uiLanguage, 'en');
  assert.equal(boot2.detectedLocale, 'zh-TW');

  // 5. Unrelated POST /api/settings_save omitting uiLanguage keeps 'en'
  const saveOther = await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', worktreeModel: 'pro' }),
  });
  assert.equal(saveOther.status, 200);
  assert.equal(saveOther.json.uiLanguage, 'en');
  assert.equal(saveOther.json.locale, 'en');

  // 6. GET /api/state returns locale, uiLanguage, detectedLocale and tracks live updates
  const st1 = await sidecar.request('/api/state');
  assert.equal(st1.status, 200);
  assert.ok(Array.isArray(st1.json.threads));
  assert.equal(st1.json.uiLanguage, 'en');
  assert.equal(st1.json.locale, 'en');
  assert.equal(st1.json.detectedLocale, 'zh-TW');

  const saveZhCn = await sidecar.request('/api/settings_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'global', uiLanguage: 'zh-CN' }),
  });
  assert.equal(saveZhCn.status, 200);
  const st2 = await sidecar.request('/api/state');
  assert.equal(st2.status, 200);
  assert.equal(st2.json.uiLanguage, 'zh-CN');
  assert.equal(st2.json.locale, 'zh-CN');
  assert.equal(st2.json.detectedLocale, 'zh-TW');
});

test('Frontend zero-FOUC boot (pt-client-boot + localStorage fallback), appearance reset isolation, race guard, rollback & full applyLocale live refresh', async () => {
  const baseHtml = readLf(HTML_PATH);
  const hydratedHtml = baseHtml.replace(
    '</head>',
    `  <meta name="pt-client-boot" content="${JSON.stringify({
      startedVersion: '2.7.0-rc.1',
      apiRevision: 38,
      locale: 'zh-TW',
      uiLanguage: 'auto',
      detectedLocale: 'zh-TW',
    }).replace(/"/g, '&quot;')}">\n</head>`,
  );

  // A. Zero-FOUC pt-client-boot hydration
  const bootApp = createFullHtmlAppHarness({ htmlOverride: hydratedHtml });
  assert.equal(bootApp.api.resolveInitialBootLocale(), 'zh-TW');
  assert.equal(bootApp.api.uiLanguagePref, 'auto');
  assert.equal(bootApp.api.detectedHostLocale, 'zh-TW');
  // Calling start() (without letting polling loop forever) initializes in zh-TW without flashing 'en'
  bootApp.api.applyLocale(bootApp.api.resolveInitialBootLocale());
  assert.equal(bootApp.api.curLocale, 'zh-TW');
  assert.equal(bootApp.docObj.documentElement.lang, 'zh-TW');
  assert.equal(bootApp.storageMap.get('apt.uiLocaleCache'), 'zh-TW');

  // B. Fallback to localStorage cache when pt-client-boot meta is absent
  const lsOnlyApp = createFullHtmlAppHarness({
    initialStorage: { 'apt.uiLocaleCache': 'zh-CN' },
  });
  assert.equal(lsOnlyApp.api.resolveInitialBootLocale(), 'zh-CN');

  // C. Race guard, optimistic switch, rollback & appearance reset isolation
  let resolveSlowState;
  let resolveSaveReq;
  let nextSaveFail = false;
  const raceApp = createFullHtmlAppHarness({
    htmlOverride: hydratedHtml,
    onFetch: (url, init) => {
      if (url.startsWith('/api/state')) {
        return new Promise((resolve) => {
          resolveSlowState = () => resolve({ ok: true, locale: 'zh-TW', threads: [] });
        });
      }
      if (url.startsWith('/api/settings_save')) {
        if (nextSaveFail) {
          return {
            status: 500,
            body: { ok: false, error: 'Simulated write failure', locale: 'en' },
          };
        }
        return new Promise((resolve) => {
          const payload = JSON.parse(init.body || '{}');
          resolveSaveReq = () =>
            resolve({
              ok: true,
              uiLanguage: payload.uiLanguage,
              locale: payload.uiLanguage === 'auto' ? 'zh-TW' : payload.uiLanguage,
              detectedLocale: 'zh-TW',
              settings: { version: 1, uiLanguage: payload.uiLanguage, projects: {} },
            });
        });
      }
      return { ok: true, locale: 'zh-TW' };
    },
  });
  raceApp.api.applyLocale(raceApp.api.resolveInitialBootLocale());
  raceApp.api.settingsScreenOpen = true;

  // Kick off slow /api/state poll BEFORE user switches UI language
  const pollPromise = raceApp.api.refreshBoard(true);
  await new Promise((r) => setTimeout(r, 10));

  // User clicks English while /api/state is still in flight
  const clickSavePromise = raceApp.api.selectUiLanguage('en');
  assert.equal(raceApp.api.curLocale, 'en', 'Must switch optimistically to en immediately');
  assert.equal(raceApp.api.uiLanguagePref, 'en');
  assert.equal(raceApp.api.uiLanguageSaving, true);

  // Old /api/state finishes with stale locale 'zh-TW' -> MUST BE IGNORED
  resolveSlowState();
  await pollPromise;
  assert.equal(raceApp.api.curLocale, 'en', 'Stale in-flight /api/state must not revert optimistic locale');

  // Resolve save request -> confirm final state & write-API discipline
  const saveFetch = raceApp.fetchLog.find((f) => f.url === '/api/settings_save');
  assert.ok(saveFetch);
  assert.equal(saveFetch.init.method, 'POST');
  resolveSaveReq();
  await clickSavePromise;
  assert.equal(raceApp.api.uiLanguageSaving, false);
  assert.equal(raceApp.api.curLocale, 'en');
  assert.equal(raceApp.getEl('btn-ui-lang-en').classList.contains('active'), true);

  // Reset Appearance defaults MUST NOT reset UI language!
  raceApp.getEl('btn-appearance-reset').click();
  assert.equal(raceApp.api.uiLanguagePref, 'en');
  assert.equal(raceApp.api.curLocale, 'en');

  // Rollback + non-blocking Toast on save failure
  nextSaveFail = true;
  const failOk = await raceApp.api.selectUiLanguage('zh-CN');
  assert.equal(failOk, false);
  assert.equal(raceApp.api.curLocale, 'en', 'Must roll back to previous locale on failure');
  assert.equal(raceApp.api.uiLanguagePref, 'en', 'Must roll back uiLanguagePref on failure');
  assert.ok(raceApp.getEl('ui-language-toast').textContent.includes('Failed'));
  assert.equal(raceApp.nativeDialogs.length, 0, 'Zero native alert/confirm/prompt dialogs');

  // Mid-save token captured while saving must also be ignored by applyServerLocaleHint after save/rollback
  nextSaveFail = false;
  const saveAutoPromise = raceApp.api.selectUiLanguage('auto');
  const midSaveToken = raceApp.api.captureUiLanguageHintToken();
  assert.equal(midSaveToken.saving, true);
  assert.equal(raceApp.api.curLocale, 'zh-TW', 'Switching back to auto resolves to detectedHostLocale zh-TW');
  assert.equal(raceApp.api.applyServerLocaleHint({ locale: 'en', uiLanguage: 'en' }, midSaveToken), false);
  resolveSaveReq();
  await saveAutoPromise;
  assert.equal(raceApp.api.applyServerLocaleHint({ locale: 'en', uiLanguage: 'en' }, midSaveToken), false);
  assert.equal(raceApp.api.curLocale, 'zh-TW');
  assert.equal(raceApp.getEl('btn-ui-lang-auto').classList.contains('active'), true);

  // D. Live applyLocale refresh of closed drawer, relative timestamps, slash catalog, model selects, release notes & modals
  const liveApp = createFullHtmlAppHarness({ htmlOverride: hydratedHtml });
  liveApp.api.applyLocale('en');
  liveApp.api.settingsScreenOpen = true;
  liveApp.api.selectableModels = [
    { label: 'Gemini Pro', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M26' }, isDefault: true },
  ];
  liveApp.api.loadedSettingsData = {
    settings: {
      defaults: { worktreeModel: 'inherit', readOnlyModel: 'inherit', reviewModel: 'inherit' },
      defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
      projects: {},
      labels: {},
    },
    effective: {
      defaultEngines: { worktree: 'antigravity', readonly: 'antigravity', review: 'antigravity' },
      worktreeModel: 'inherit',
      readOnlyModel: 'inherit',
      reviewModel: 'inherit',
    },
  };
  liveApp.api.renderSettingsScreen(true);

  // Focused model select must STILL refresh option labels when locale changes
  const wtModelSel = liveApp.getEl('set-worktree-model');
  wtModelSel.focus();
  assert.ok(wtModelSel.options.length > 0);
  const enFollowOpt = wtModelSel.options[0].textContent;

  // Relative timestamp node inside threads-cards
  const cardsEl = liveApp.getEl('threads-cards');
  const fiveMinAgoIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  cardsEl.innerHTML = `<span id="rel-ts-probe" data-rel-ts="${fiveMinAgoIso}" data-rel-fmt="ago">5m ago</span>`;

  // Prime slashCatalogState & closed dispatch drawer
  liveApp.api.slashCatalogState.loadedAt = Date.now();
  assert.equal(liveApp.getEl('dispatch-drawer').classList.contains('open'), false);
  for (const cap of ['topic_memory', 'codex_engine', 'batch_archive_worktrees', 'ui_language_setting']) {
    liveApp.api.serverCapabilities.add(cap);
  }

  // Open worktree modal with lastSnap=null first so #threads-cards stays intact for refreshRelativeTimeElements
  liveApp.api.lastSnap = null;
  liveApp.api.openWorktreeModal({
    mode: 'archive',
    thread: { threadId: 'pt-1', displayId: 'thr-001', title: 'Feat', worktreePath: '/wt/1', git: { dirtyCount: 0, aheadCount: 0, merged: true } },
  });
  liveApp.api.applyLocale('zh-CN');
  assert.equal(liveApp.getEl('btn-mode-worktree').textContent, liveApp.api.L().fModeWorktree);
  assert.equal(liveApp.getEl('pt-modal-title').textContent, liveApp.api.L().modalArchiveTitle);
  assert.equal(liveApp.api.slashCatalogState.loadedAt, 0, 'Slash catalog cache must invalidate on locale switch');
  assert.notEqual(wtModelSel.options[0].textContent, enFollowOpt, 'Focused settings model options must re-render on locale change');
  assert.match(liveApp.getEl('rel-ts-probe').textContent, /分钟前/);
  assert.equal(liveApp.getEl('toast-detail-close').getAttribute('aria-label'), liveApp.api.L().closeTip);
  assert.equal(liveApp.getEl('pt-composer-quote-preview').getAttribute('aria-label'), liveApp.api.L().quotePreviewAriaLabel);

  // Other modal modes sync live when switching zh-CN -> zh-TW -> en
  liveApp.api.lastSnap = { projectName: 'Demo', scopeKey: 'C:/repo', coordinator: { conversationId: 'c-1', title: '[Coordinator] Demo' }, threads: [] };
  liveApp.api.openRebindCoordinatorModal({ conversationId: 'c-1', title: '[Coordinator] Demo' });
  liveApp.api.applyLocale('zh-TW');
  assert.equal(liveApp.getEl('pt-modal-title').textContent, liveApp.api.L().rebindModalTitle);

  liveApp.api.openMemoryActionModal({ mode: 'delete_topic', topic: { id: 'testing', title: 'Testing' } });
  liveApp.api.applyLocale('en');
  assert.equal(liveApp.getEl('pt-modal-title').textContent, liveApp.api.L().memModalDelTitle);

  liveApp.api.openCodexDangerSandboxModal();
  liveApp.api.applyLocale('zh-CN');
  assert.equal(liveApp.getEl('pt-modal-title').textContent, liveApp.api.L().codexDangerModalTitle);

  liveApp.api.openCodexInstallModal();
  liveApp.api.applyLocale('zh-TW');
  assert.equal(liveApp.getEl('pt-modal-title').textContent, liveApp.api.L().codexInstallModalTitle);

  liveApp.api.lastSnap = {
    projectName: 'Demo',
    coordinator: { conversationId: 'c-1' },
    threads: [{ threadId: 'pt-1', displayId: 'thr-001', title: 'Clean', archived: false, runState: 'RUN_STATE_IDLE', bucket: 'idle', worktreePath: '/wt/1', git: { exists: true, dirtyCount: 0, aheadCount: 0, merged: true } }],
  };
  liveApp.api.openBatchArchiveWorktreesModal();
  liveApp.api.applyLocale('zh-CN');
  assert.equal(liveApp.getEl('pt-modal-title').textContent, liveApp.api.L().batchArchiveModalTitle);

  // Bilingual release notes switch cleanly
  const rnState = {
    releaseNotesSource: 'github_release',
    releaseNotesByLang: { en: 'English notes', zh: '中文说明' },
  };
  assert.equal(liveApp.api.selectLocalizedReleaseNotes(rnState, 'zh-CN').text, '中文说明');
  assert.equal(liveApp.api.selectLocalizedReleaseNotes(rnState, 'zh-TW').text, '中文说明');
  assert.equal(liveApp.api.selectLocalizedReleaseNotes(rnState, 'en').text, 'English notes');
});

test('thr-628 P1/P2/P3 hardening: serialized saves, rollback matrix, rev 30 compat, dual-window resync, capability guard, modal renderedLocale & keyboard/slash/storage guards', async () => {
  const baseHtml = readLf(HTML_PATH);
  const makeBootHtml = ({ locale = 'zh-TW', uiLanguage = 'auto', detectedLocale = 'zh-TW' } = {}) =>
    baseHtml.replace(
      '</head>',
      `  <meta name="pt-client-boot" content="${JSON.stringify({
        startedVersion: '2.7.0-rc.1',
        apiRevision: 38,
        locale,
        uiLanguage,
        detectedLocale,
      }).replace(/"/g, '&quot;')}">\n</head>`,
    );

  // 1 & 2. Rapid 2 clicks both fail -> initial baseline; first succeeds & second fails -> first confirmed baseline
  {
    let serverPref = 'auto';
    let inFlight = 0;
    let maxInFlight = 0;
    const savePlan = [];
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'zh-TW', uiLanguage: 'auto', detectedLocale: 'zh-TW' }),
      onFetch: async (url, init) => {
        if (url.startsWith('/api/settings_save')) {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const payload = JSON.parse(init.body || '{}');
          const handler = savePlan.shift();
          try {
            return await handler(payload);
          } finally {
            inFlight -= 1;
          }
        }
        if (url.startsWith('/api/settings')) {
          return {
            ok: true,
            uiLanguage: serverPref,
            locale: serverPref === 'auto' ? 'zh-TW' : serverPref,
            detectedLocale: 'zh-TW',
            settings: { version: 1, uiLanguage: serverPref, projects: {} },
          };
        }
        return { ok: true };
      },
    });
    app.api.applyLocale(app.api.resolveInitialBootLocale());
    app.api.settingsScreenOpen = true;

    let releaseFirst;
    savePlan.push(
      () =>
        new Promise((resolve) => {
          releaseFirst = () =>
            resolve({ status: 500, body: { ok: false, error: 'Err 1' } });
        }),
      async () => ({ status: 500, body: { ok: false, error: 'Err 2' } }),
    );
    const p1 = app.api.selectUiLanguage('en');
    const p2 = app.api.selectUiLanguage('zh-CN');
    assert.equal(app.api.curLocale, 'zh-CN');
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, false);
    assert.equal(r2, false);
    assert.equal(maxInFlight, 1);
    assert.equal(app.api.uiLanguageSaving, false);
    assert.equal(app.api.uiLanguagePref, 'auto', 'Two failing rapid clicks must revert to initial auto');
    assert.equal(app.api.curLocale, 'zh-TW');
    assert.equal(app.api.confirmedUiLanguage.pref, 'auto');

    // First succeeds ('en'), second fails ('zh-CN') -> must revert to 'en' (first confirmed), NOT initial 'auto'
    let releaseFirstOk;
    savePlan.push(
      (payload) =>
        new Promise((resolve) => {
          releaseFirstOk = () => {
            serverPref = payload.uiLanguage;
            resolve({
              ok: true,
              uiLanguage: serverPref,
              locale: 'en',
              detectedLocale: 'zh-TW',
            });
          };
        }),
      async () => ({ status: 500, body: { ok: false, error: 'Err after ok' } }),
    );
    const s1 = app.api.selectUiLanguage('en');
    const s2 = app.api.selectUiLanguage('zh-CN');
    releaseFirstOk();
    const [sr1, sr2] = await Promise.all([s1, s2]);
    assert.equal(sr1, true);
    assert.equal(sr2, false);
    assert.equal(maxInFlight, 1);
    assert.equal(app.api.confirmedUiLanguage.pref, 'en');
    assert.equal(app.api.uiLanguagePref, 'en', 'Second failing click must revert to first confirmed en');
    assert.equal(app.api.curLocale, 'en');
    assert.equal(app.getEl('btn-ui-lang-en').classList.contains('active'), true);
    assert.ok(app.fetchLog.some((f) => f.url.startsWith('/api/settings?')));
  }

  // 3. Double-clicking unconfirmed same language fails -> reverts cleanly to confirmed baseline (never falsely short-circuits)
  {
    let releaseReq1;
    let callCount = 0;
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'zh-TW', uiLanguage: 'auto', detectedLocale: 'zh-TW' }),
      onFetch: async (url) => {
        if (url.startsWith('/api/settings_save')) {
          callCount += 1;
          if (callCount === 1) {
            return new Promise((resolve) => {
              releaseReq1 = () => resolve({ status: 500, body: { ok: false, error: 'Fail 1' } });
            });
          }
          return { status: 500, body: { ok: false, error: 'Fail 2' } };
        }
        return {
          ok: true,
          uiLanguage: 'auto',
          locale: 'zh-TW',
          detectedLocale: 'zh-TW',
          settings: { version: 1, uiLanguage: 'auto', projects: {} },
        };
      },
    });
    app.api.applyLocale(app.api.resolveInitialBootLocale());
    const c1 = app.api.selectUiLanguage('en');
    const c2 = app.api.selectUiLanguage('en');
    releaseReq1();
    const [rc1, rc2] = await Promise.all([c1, c2]);
    assert.equal(rc1, false);
    assert.equal(rc2, false);
    assert.equal(app.api.uiLanguagePref, 'auto');
    assert.equal(app.api.curLocale, 'zh-TW');
    assert.equal(app.api.confirmedUiLanguage.pref, 'auto');
  }

  // 4. Rapid 3 clicks A -> B -> C serialize strictly (max 1 in-flight, B coalesced, A then C)
  {
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseA;
    const sentTargets = [];
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'zh-TW', uiLanguage: 'auto', detectedLocale: 'zh-TW' }),
      onFetch: async (url, init) => {
        if (!url.startsWith('/api/settings_save')) return { ok: true };
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const payload = JSON.parse(init.body || '{}');
        sentTargets.push(payload.uiLanguage);
        if (sentTargets.length === 1) {
          return new Promise((resolve) => {
            releaseA = () => {
              inFlight -= 1;
              resolve({
                ok: true,
                uiLanguage: payload.uiLanguage,
                locale: payload.uiLanguage,
                detectedLocale: 'zh-TW',
              });
            };
          });
        }
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return {
          ok: true,
          uiLanguage: payload.uiLanguage,
          locale: payload.uiLanguage,
          detectedLocale: 'zh-TW',
        };
      },
    });
    app.api.applyLocale(app.api.resolveInitialBootLocale());
    const pA = app.api.selectUiLanguage('zh-CN');
    const pB = app.api.selectUiLanguage('en');
    const pC = app.api.selectUiLanguage('zh-TW');
    assert.equal(app.api.curLocale, 'zh-TW', 'Optimistic locale tracks latest click C');
    assert.equal(sentTargets.length, 1);
    releaseA();
    const results = await Promise.all([pA, pB, pC]);
    assert.deepEqual(results, [true, true, true]);
    assert.equal(maxInFlight, 1, 'At most one in-flight settings_save request at any time');
    assert.deepEqual(sentTargets, ['zh-CN', 'zh-TW'], 'Intermediate click B coalesced cleanly');
    assert.equal(app.api.uiLanguagePref, 'zh-TW');
    assert.equal(app.api.confirmedUiLanguage.pref, 'zh-TW');
    assert.equal(app.api.curLocale, 'zh-TW');
  }

  // 5. Rev 30 backend response omitting uiLanguage -> fail strictly & revert (no duplicate error text)
  {
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'zh-TW', uiLanguage: 'auto', detectedLocale: 'zh-TW' }),
      onFetch: async (url) => {
        if (url.startsWith('/api/settings_save')) {
          return { ok: true, locale: 'en' };
        }
        return { ok: true, locale: 'zh-TW' };
      },
    });
    app.api.applyLocale(app.api.resolveInitialBootLocale());
    app.api.settingsScreenOpen = true;
    const ok = await app.api.selectUiLanguage('en');
    assert.equal(ok, false, 'Missing res.uiLanguage must fail strictly instead of spoofing');
    assert.equal(app.api.uiLanguagePref, 'auto');
    assert.equal(app.api.curLocale, 'zh-TW');
    assert.equal(app.api.confirmedUiLanguage.pref, 'auto');

    // Empty error on ok:false must NOT duplicate base error text ("A: A")
    const dupCheckApp = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'en', uiLanguage: 'en', detectedLocale: 'en' }),
      onFetch: async () => ({ ok: false }),
    });
    dupCheckApp.api.applyLocale(dupCheckApp.api.resolveInitialBootLocale());
    await dupCheckApp.api.selectUiLanguage('zh-CN');
    const toastTxt = dupCheckApp.getEl('ui-language-toast').textContent;
    const baseTxt = dupCheckApp.api.L().uiLanguageSaveErrToast;
    assert.equal(toastTxt, baseTxt, 'Error toast without detail must not repeat base text');
  }

  // 6. Dual-window poll sync + click originally highlighted option + rev 30 capability disable + keyboard + slash + localStorage no-op + render error safety
  {
    let serverPref = 'zh-CN';
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'zh-CN', uiLanguage: 'zh-CN', detectedLocale: 'zh-TW' }),
      onFetch: async (url, init) => {
        if (url.startsWith('/api/state')) {
          return {
            ok: true,
            uiLanguage: serverPref,
            locale: serverPref === 'auto' ? 'zh-TW' : serverPref,
            detectedLocale: 'zh-TW',
            threads: [],
            serverInfo: {
              apiRevision: 38,
              capabilities: ['compact_state_payload', 'ui_language_setting'],
            },
          };
        }
        if (url.startsWith('/api/settings_save')) {
          const payload = JSON.parse(init.body || '{}');
          serverPref = payload.uiLanguage;
          return {
            ok: true,
            uiLanguage: serverPref,
            locale: serverPref === 'auto' ? 'zh-TW' : serverPref,
            detectedLocale: 'zh-TW',
            serverInfo: {
              apiRevision: 38,
              capabilities: ['compact_state_payload', 'ui_language_setting'],
            },
          };
        }
        return { ok: true };
      },
    });
    app.api.applyLocale(app.api.resolveInitialBootLocale());
    app.api.settingsScreenOpen = true;
    app.api.bindUiLanguageSettingsEvents();

    // Window A switches server to 'en'; Window B polls /api/state
    serverPref = 'en';
    await app.api.refreshBoard(true);
    assert.equal(app.api.uiLanguagePref, 'en');
    assert.equal(app.api.confirmedUiLanguage.pref, 'en');
    assert.equal(app.api.curLocale, 'en');
    assert.equal(app.getEl('btn-ui-lang-en').classList.contains('active'), true);

    // Same-locale pref shift via /api/state (detectedLocale='zh-TW'): server flips 'zh-TW' <-> 'auto'
    assert.equal(await app.api.selectUiLanguage('zh-TW'), true);
    serverPref = 'auto';
    await app.api.refreshBoard(true);
    assert.equal(app.api.curLocale, 'zh-TW');
    assert.equal(app.api.uiLanguagePref, 'auto');
    assert.equal(app.getEl('btn-ui-lang-auto').classList.contains('active'), true);
    assert.equal(await app.api.selectUiLanguage('zh-TW'), true);
    assert.equal(app.api.confirmedUiLanguage.pref, 'zh-TW');

    // Click originally highlighted 'zh-CN' in Window B -> must send save cleanly (no false short-circuit)
    const backOk = await app.api.selectUiLanguage('zh-CN');
    assert.equal(backOk, true);
    assert.equal(app.api.curLocale, 'zh-CN');
    assert.equal(app.api.confirmedUiLanguage.pref, 'zh-CN');

    // Old Sidecar capabilities missing 'ui_language_setting' -> controls disabled & reload hint shown
    app.api.inspectServerInfo({
      serverInfo: { apiRevision: 30, capabilities: ['compact_state_payload'] },
    });
    assert.equal(app.getEl('btn-ui-lang-en').disabled, true);
    assert.equal(app.getEl('btn-ui-lang-auto').disabled, true);
    assert.equal(app.getEl('desc-ui-language').textContent, app.api.L().uiLanguageUnsupportedHint);
    const saveCountBefore = app.fetchLog.filter((f) => f.url === '/api/settings_save').length;
    assert.equal(await app.api.selectUiLanguage('en'), false);
    assert.equal(app.fetchLog.filter((f) => f.url === '/api/settings_save').length, saveCountBefore);

    // Restore capability -> keyboard ArrowRight/End/Home navigation updates roving tabindex & switches
    app.api.inspectServerInfo({
      serverInfo: { apiRevision: 38, capabilities: ['compact_state_payload', 'ui_language_setting'] },
    });
    assert.equal(app.getEl('btn-ui-lang-zh-cn').disabled, false);
    assert.equal(app.getEl('btn-ui-lang-zh-cn').getAttribute('tabindex'), '0');
    assert.equal(app.getEl('btn-ui-lang-zh-tw').getAttribute('tabindex'), '-1');
    app.getEl('btn-ui-lang-zh-cn').focus();
    app.getEl('btn-ui-lang-zh-cn').dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(app.getEl('btn-ui-lang-zh-tw').getAttribute('tabindex'), '0');
    assert.equal(app.getEl('btn-ui-lang-zh-cn').getAttribute('tabindex'), '-1');
    assert.equal(app.api.curLocale, 'zh-TW');

    // localStorage no-op skip: same-locale applyLocale does not repeat setItem writes
    const writesBefore = app.storageWrites.length;
    app.api.applyLocale('zh-TW');
    app.api.applyLocale('zh-TW');
    assert.equal(app.storageWrites.length, writesBefore, 'localStorage must not write unchanged locale');
  }

  // 7. Rebind modal keeps candidatesLoading on same-locale poll + renders localized loading on cross-locale switch; slashCatalogState discards mismatched locale; render error does not lock uiLanguageSaving
  {
    let resolveCand;
    let resolveCmds;
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'en', uiLanguage: 'en', detectedLocale: 'en' }),
      onFetch: async (url) => {
        if (url.startsWith('/api/coordinator_candidates')) {
          return new Promise((resolve) => {
            resolveCand = () => resolve({ ok: true, candidates: [] });
          });
        }
        if (url.startsWith('/api/commands')) {
          return new Promise((resolve) => {
            resolveCmds = () =>
              resolve({
                ok: true,
                locale: 'en',
                skills: [{ kind: 'skill', name: 'old-en', command: '/old-en', description: 'English desc' }],
                hostCommands: [],
              });
          });
        }
        if (url.startsWith('/api/settings_save')) {
          return { ok: true, uiLanguage: 'zh-CN', locale: 'zh-CN', detectedLocale: 'en' };
        }
        return { ok: true };
      },
    });
    app.api.applyLocale('en');
    app.api.inspectServerInfo({
      serverInfo: {
        apiRevision: 38,
        capabilities: ['compact_state_payload', 'ui_language_setting', 'slash_commands'],
      },
    });
    app.api.lastSnap = {
      projectName: 'Demo',
      scopeKey: 'C:/repo',
      coordinator: { conversationId: 'c-1', title: '[Coordinator] Demo' },
      threads: [],
    };

    app.api.openRebindCoordinatorModal({ conversationId: 'c-1', title: '[Coordinator] Demo' });
    assert.equal(app.api.activeModalCtx.renderedLocale, 'en');
    assert.equal(app.api.activeModalCtx.candidatesLoading, true);
    assert.equal(app.getEl('pt-rebind-empty-candidates').textContent, app.api.L().rebindCandidatesLoading);

    // Same-locale poll must NOT rebuild modal or wipe loading label
    app.getEl('pt-modal-wt-info').innerHTML = '<span class="probe">keep-me</span>';
    app.api.applyLocale('en');
    assert.equal(app.getEl('pt-modal-wt-info').innerHTML, '<span class="probe">keep-me</span>');
    assert.equal(app.getEl('pt-rebind-empty-candidates').textContent, app.api.L().rebindCandidatesLoading);

    // Cross-locale switch while STILL loading candidates must keep loading text in new locale
    app.api.applyLocale('zh-CN');
    assert.equal(app.api.activeModalCtx.renderedLocale, 'zh-CN');
    assert.equal(app.getEl('pt-rebind-empty-candidates').textContent, app.api.L().rebindCandidatesLoading);
    resolveCand();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(app.api.activeModalCtx.candidatesLoading, false);

    // Slash catalog mismatch discard: start fetch under 'en', switch to 'zh-TW', resolve stale 'en' -> discarded
    app.api.applyLocale('en');
    const cmdProm = app.api.loadSlashCatalog(true);
    app.api.applyLocale('zh-TW');
    resolveCmds();
    await cmdProm;
    assert.equal(app.api.slashCatalogState.skills.length, 0, 'Mismatched locale slash skills must be discarded');
    assert.equal(app.api.slashCatalogState.loadedAt, 0);

    // Optimistic render exception inside selectUiLanguage must NOT wedge uiLanguageSaving
    const brokenModalCtx = app.api.activeModalCtx;
    brokenModalCtx.mode = 'archive';
    brokenModalCtx.thread = { threadId: 'pt-x', git: {} };
    brokenModalCtx.renderedLocale = 'stale';
    brokenModalCtx.busy = false;
    // Inject getter failure via element textContent sabotage on pt-modal-title during optimistic switch
    const titleEl = app.getEl('pt-modal-title');
    Object.defineProperty(titleEl, 'textContent', {
      configurable: true,
      get: () => '',
      set: () => {
        throw new Error('Injected modal render boom');
      },
    });
    const okAfterBoom = await app.api.selectUiLanguage('zh-CN');
    assert.equal(okAfterBoom, true);
    assert.equal(app.api.uiLanguageSaving, false, 'uiLanguageSaving must always unlock in finally');
    assert.equal(app.api.confirmedUiLanguage.pref, 'zh-CN');
  }
});

test('thr-636 P2-A/P2-B & P3-1..P3-5 regressions: post-finally reconcile convergence, queue hang watchdog recovery, string confirmedUiLanguage.locale, slash reqSeq ordering, busy rebind candidates flush & shortcut key guard', async () => {
  const baseHtml = readLf(HTML_PATH);
  const makeBootHtml = ({ locale = 'zh-TW', uiLanguage = 'auto', detectedLocale = 'zh-TW' } = {}) =>
    baseHtml.replace(
      '</head>',
      `  <meta name="pt-client-boot" content="${JSON.stringify({
        startedVersion: '2.7.0-rc.1',
        apiRevision: 38,
        locale,
        uiLanguage,
        detectedLocale,
      }).replace(/"/g, '&quot;')}">\n</head>`,
    );

  // 1. P2-A + P3-1: Server commits 'en' despite 500/disconnect; no /api/state poll fires; post-finally reconcile converges UI to 'en' & confirmedUiLanguage.locale is strictly a string
  {
    let serverCommittedPref = 'auto';
    let resolveReconcile;
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'zh-TW', uiLanguage: 'auto', detectedLocale: 'zh-TW' }),
      onFetch: async (url, init) => {
        if (url.startsWith('/api/settings_save')) {
          const payload = JSON.parse(init.body || '{}');
          serverCommittedPref = payload.uiLanguage;
          return { status: 500, body: { ok: false, error: 'Connection dropped after commit' } };
        }
        if (url.startsWith('/api/settings?')) {
          return new Promise((resolve) => {
            resolveReconcile = () =>
              resolve({
                ok: true,
                uiLanguage: serverCommittedPref,
                locale: serverCommittedPref === 'auto' ? 'zh-TW' : serverCommittedPref,
                detectedLocale: 'zh-TW',
                settings: { version: 1, uiLanguage: serverCommittedPref, projects: {} },
              });
          });
        }
        throw new Error(`Unexpected poll URL ${url}`);
      },
    });
    app.api.applyLocale(app.api.resolveInitialBootLocale());
    app.api.settingsScreenOpen = true;

    // P3-1: applyServerLocaleHint must keep confirmedUiLanguage.locale as a locale string, never I18N dictionary object
    app.api.applyServerLocaleHint({
      uiLanguage: 'zh-CN',
      locale: 'zh-CN',
      detectedLocale: 'zh-TW',
    });
    assert.equal(typeof app.api.confirmedUiLanguage.locale, 'string');
    assert.equal(app.api.confirmedUiLanguage.locale, 'zh-CN');

    // Revert baseline back to 'auto' -> 'zh-TW' cleanly
    app.api.applyServerLocaleHint({
      uiLanguage: 'auto',
      locale: 'zh-TW',
      detectedLocale: 'zh-TW',
    });
    assert.equal(app.api.confirmedUiLanguage.locale, 'zh-TW');

    const saveOk = await app.api.selectUiLanguage('en');
    assert.equal(saveOk, false);
    assert.equal(app.api.uiLanguageSaving, false, 'Queue flags must be unlocked before reconcile settles');
    assert.equal(app.api.uiLanguageQueueRunning, false);
    // Initial rollback moved UI back to 'zh-TW' before reconcile finishes
    assert.equal(app.api.curLocale, 'zh-TW');
    assert.ok(typeof resolveReconcile === 'function', 'Post-failure /api/settings reconcile must have started');

    // Reconcile finishes -> since token was captured AFTER finally unlocked saving=false, UI converges to server-committed 'en'!
    resolveReconcile();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(app.api.curLocale, 'en', 'Reconcile after finally must converge UI to committed en');
    assert.equal(app.api.uiLanguagePref, 'en');
    assert.equal(app.api.confirmedUiLanguage.pref, 'en');
    assert.equal(app.api.confirmedUiLanguage.locale, 'en');
    assert.equal(app.getEl('btn-ui-lang-en').classList.contains('active'), true);
  }

  // 2. P2-B + P3-2: First request hangs forever; queue watchdog unlocks queue, reverts UI, reconciles, and next click succeeds
  {
    let reqNum = 0;
    let releaseHungSave = null;
    const app = createFullHtmlAppHarness({
      useRealTimers: true,
      htmlOverride: makeBootHtml({ locale: 'zh-TW', uiLanguage: 'auto', detectedLocale: 'zh-TW' }),
      onFetch: async (url, init) => {
        if (url.startsWith('/api/settings_save')) {
          reqNum += 1;
          const payload = JSON.parse(init.body || '{}');
          if (reqNum === 1) {
            return new Promise((resolve) => {
              releaseHungSave = resolve;
            });
          }
          return {
            ok: true,
            uiLanguage: payload.uiLanguage,
            locale: payload.uiLanguage === 'auto' ? 'zh-TW' : payload.uiLanguage,
            detectedLocale: 'zh-TW',
          };
        }
        if (url.startsWith('/api/settings?')) {
          return {
            ok: true,
            uiLanguage: 'auto',
            locale: 'zh-TW',
            detectedLocale: 'zh-TW',
            settings: { version: 1, uiLanguage: 'auto', projects: {} },
          };
        }
        return { ok: true };
      },
    });
    app.api.applyLocale(app.api.resolveInitialBootLocale());
    app.api.settingsScreenOpen = true;
    app.api.uiLanguageSaveWatchdogMs = 35;

    const hungOk = await app.api.selectUiLanguage('zh-CN');
    assert.equal(hungOk, false, 'Watchdog must fail hung request cleanly');
    assert.equal(app.api.uiLanguageSaving, false, 'Watchdog timeout must unlock uiLanguageSaving');
    assert.equal(app.api.uiLanguageQueueRunning, false, 'Watchdog timeout must unlock uiLanguageQueueRunning');
    assert.equal(app.api.curLocale, 'zh-TW', 'Hung request timeout must revert UI to confirmed zh-TW');
    assert.equal(app.api.uiLanguagePref, 'auto');

    // Immediate subsequent click works normally on unlocked queue
    const nextOk = await app.api.selectUiLanguage('en');
    assert.equal(nextOk, true, 'Queue must accept next click immediately after watchdog recovery');
    assert.equal(app.api.curLocale, 'en');
    assert.equal(app.api.confirmedUiLanguage.pref, 'en');

    // Late resolution of the timed-out first request must never corrupt confirmed 'en' or leave pending promise
    releaseHungSave?.({ status: 500, body: { ok: false } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(app.api.curLocale, 'en');
    assert.equal(app.api.confirmedUiLanguage.pref, 'en');
  }

  // 3. P3-3: Concurrent loadSlashCatalog out-of-order resolution preserves newer locale catalog & never reuses stale-locale promise
  {
    const resolvers = [];
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'en', uiLanguage: 'en', detectedLocale: 'en' }),
      onFetch: async (url) => {
        if (url.startsWith('/api/commands')) {
          return new Promise((resolve) => {
            resolvers.push(resolve);
          });
        }
        return { ok: true };
      },
    });
    app.api.applyLocale('en');
    app.api.inspectServerInfo({
      serverInfo: {
        apiRevision: 38,
        capabilities: ['compact_state_payload', 'ui_language_setting', 'slash_commands'],
      },
    });

    const pEn = app.api.loadSlashCatalog(false);
    assert.equal(resolvers.length, 1);

    // Switch locale mid-flight to zh-TW: !forceRefresh call must NOT reuse stale 'en' promise
    app.api.applyLocale('zh-TW');
    const pTw = app.api.loadSlashCatalog(false);
    assert.equal(resolvers.length, 2, 'Locale change must start new request instead of reusing stale-locale promise');

    // Request #2 ('zh-TW') completes FIRST
    resolvers[1]({
      ok: true,
      locale: 'zh-TW',
      skills: [{ kind: 'skill', name: 'tw-skill', command: '/tw-skill', description: '繁體技能' }],
      hostCommands: [],
    });
    await pTw;
    assert.equal(app.api.slashCatalogState.locale, 'zh-TW');
    assert.equal(app.api.slashCatalogState.skills[0].name, 'tw-skill');

    // Stale Request #1 ('en') resolves LATE -> must NOT overwrite or clear Request #2's zh-TW catalog!
    resolvers[0]({
      ok: true,
      locale: 'en',
      skills: [{ kind: 'skill', name: 'en-skill', command: '/en-skill', description: 'English skill' }],
      hostCommands: [],
    });
    const staleRes = await pEn;
    assert.equal(staleRes, null);
    assert.equal(app.api.slashCatalogState.locale, 'zh-TW');
    assert.equal(app.api.slashCatalogState.skills.length, 1);
    assert.equal(app.api.slashCatalogState.skills[0].name, 'tw-skill');
  }

  // 4. P3-4 & P3-5: Rebind candidates arriving while busy defer DOM flush until busy clears; modifier shortcuts don't switch language
  {
    let resolveCand;
    const app = createFullHtmlAppHarness({
      htmlOverride: makeBootHtml({ locale: 'en', uiLanguage: 'en', detectedLocale: 'en' }),
      onFetch: async (url) => {
        if (url.startsWith('/api/coordinator_candidates')) {
          return new Promise((resolve) => {
            resolveCand = () =>
              resolve({
                ok: true,
                activeThreadCount: 3,
                candidates: [{ id: 'c-2', title: 'New Coord' }],
              });
          });
        }
        return { ok: true, uiLanguage: 'zh-CN', locale: 'zh-CN', detectedLocale: 'en' };
      },
    });
    app.api.applyLocale('en');
    app.api.bindUiLanguageSettingsEvents();
    app.api.inspectServerInfo({
      serverInfo: { apiRevision: 38, capabilities: ['compact_state_payload', 'ui_language_setting'] },
    });

    // P3-5: Alt/Ctrl/Meta + Arrow keys MUST be ignored
    app.api.settingsScreenOpen = true;
    app.api.renderUiLanguageSettingsCard();
    app.getEl('btn-ui-lang-en').focus();
    for (const mod of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
      app.getEl('btn-ui-lang-en').dispatchEvent({
        type: 'keydown',
        key: 'ArrowLeft',
        bubbles: true,
        ...mod,
      });
    }
    assert.equal(app.api.curLocale, 'en', 'Modifier Arrow shortcuts must not change UI language');
    assert.equal(app.fetchLog.filter((f) => f.url === '/api/settings_save').length, 0);

    // P3-4: Candidate response arriving while activeModalCtx.busy === true clears candidatesLoading but defers candidates populate & DOM rebuild until busy=false
    app.api.lastSnap = {
      projectName: 'Demo',
      scopeKey: 'C:/repo',
      coordinator: { conversationId: 'c-1', title: '[Coordinator] Demo' },
      threads: [],
    };
    app.api.openRebindCoordinatorModal({ conversationId: 'c-1', title: '[Coordinator] Demo' });
    app.api.activeModalCtx.busy = true;
    resolveCand();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(app.api.activeModalCtx.candidatesLoading, false);
    assert.equal(app.api.activeModalCtx.candidates.length, 0, 'Must skip candidate populate while modalRef.busy is true');
    assert.equal(app.api.activeModalCtx.pendingCandidatesRender, true);
    assert.equal(app.getEl('pt-rebind-select-wrap').hidden, true, 'DOM select must wait while modal is busy');

    app.api.activeModalCtx.busy = false;
    assert.equal(app.api.flushPendingRebindCandidatesRender(app.api.activeModalCtx), true);
    assert.equal(app.api.activeModalCtx.candidates.length, 1);
    assert.equal(app.getEl('pt-rebind-select-wrap').hidden, false, 'Deferred candidates must render once busy clears');
  }
});
