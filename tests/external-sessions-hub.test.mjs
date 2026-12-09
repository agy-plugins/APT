import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { closeStoreDb, openStoreDb, writeRegistrySnapshotToDb } from '../lib/db.mjs';
import { normalizeKey } from '../lib/store.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs');
const INDEX_HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const THEME_CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');

const README_FILES = [
  'README.md',
  'README.zh-CN.md',
  'README.zh-TW.md',
  'README.ja.md',
  'README.ko.md',
  'README.pt.md',
  'README.es.md',
  'README.fr.md',
  'README.it.md',
  'README.ru.md',
];

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.notEqual(s, -1, `Missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.notEqual(e, -1, `Missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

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
  for (let i = bodyStart; i < source.length; i++) {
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

function initGitRepo(dir, branch = 'main') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Hub Test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function writeCodexRollout(sessionsDir, { sessionId, cwd, branch = 'main', title, timestamp = '2026-12-07T10:00:00Z' }) {
  mkdirSync(sessionsDir, { recursive: true });
  const filePath = join(sessionsDir, `rollout-2026-12-07T10-00-00-${sessionId}.jsonl`);
  const rows = [
    { timestamp, type: 'session_meta', payload: { id: sessionId, cwd, git: { branch } } },
    {
      timestamp,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: title }] },
    },
    {
      timestamp,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: `Codex answer for ${title}` }],
      },
    },
    {
      timestamp,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 200000,
          total_token_usage: { input_tokens: 420, cached_input_tokens: 100, output_tokens: 80 },
          last_token_usage: { input_tokens: 420, cached_input_tokens: 100, output_tokens: 80 },
        },
      },
    },
  ];
  writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return filePath;
}

function writeClaudeTranscript(projectsDir, slug, filename, records) {
  const dir = join(projectsDir, slug);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return filePath;
}

async function startFakeLsServer(t, workspacePaths = []) {
  const conversations = {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      res.setHeader('Content-Type', 'application/json');
      if (p.endsWith('/GetWorkspaceUris') || p.endsWith('/GetWorkspaceFolders')) {
        res.end(JSON.stringify({ workspaceUris: workspacePaths.map((w) => pathToFileURL(w).href) }));
        return;
      }
      if (p.endsWith('/GetConversation')) {
        const cid = body.conversationId || body.id || '';
        const conv = conversations[cid];
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (p.endsWith('/ReadProject')) {
        res.end(JSON.stringify({ project: { id: body.projectId || 'proj-hub', name: 'Hub Repo' } }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolveFn, rejectFn) => {
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', resolveFn);
  });
  t.after(() => {
    try {
      server.closeAllConnections?.();
      server.close();
    } catch {
      // Ignore cleanup errors
    }
  });
  const addr = server.address();
  return {
    address: `127.0.0.1:${addr.port}`,
    setConversation(id, conv) {
      conversations[id] = conv;
    },
  };
}

async function startHubSidecarHttpServer(t, { tempRoot, geminiDir, appDataDir, lsAddress, extraEnv = {}, sshLogPath }) {
  const sdkStub = join(tempRoot, 'hub-sdk-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) {
    this.body = body;
    this.init = init;
  }
}
export class SidecarApp {
  constructor() {
    this.pages = [];
    this.routes = [];
    globalThis.__PT_PAGES = this.pages;
    globalThis.__PT_ROUTES = this.routes;
  }
  page(path, handler) { this.pages.push({ path, handler }); }
  api(path, handler, method) { this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
  run() {}
  start() {}
}
`,
    'utf8',
  );

  const cpLogPath = join(tempRoot, 'all-cp-invocations.jsonl');
  const mockCpWrapperPath = join(tempRoot, 'hub-mock-ssh-cp.mjs');
  writeFileSync(
    mockCpWrapperPath,
    `import * as realCp from 'pt-real-cp';
import { appendFileSync } from 'node:fs';
export * from 'pt-real-cp';
const CP_LOG = ${JSON.stringify(cpLogPath)};
const SSH_LOG = ${JSON.stringify(sshLogPath)};
function isSshCommand(file, args) {
  const f = String(file || '').trim();
  const base = f.split(/[/\\\\]/).pop() || '';
  if (/^ssh(?:\\.exe)?$/i.test(base)) return true;
  if (Array.isArray(args) && args.some((a) => /(?:^|[/\\\\])ssh(?:\\.exe)?$/i.test(String(a || '')))) return true;
  return false;
}
function recordInvocation(fnName, file, args) {
  const cmdArgs = Array.isArray(args) ? args.map((x) => String(x)) : [];
  try {
    appendFileSync(CP_LOG, JSON.stringify({ fn: fnName, file: String(file || ''), args: cmdArgs }) + '\\n', 'utf8');
  } catch {
    // Ignore logging error
  }
  if (isSshCommand(file, args)) {
    try {
      appendFileSync(SSH_LOG, fnName + ' ' + String(file || '') + ' ' + cmdArgs.join(' ') + '\\n', 'utf8');
    } catch {
      // Ignore logging error
    }
  }
}
export function execFile(file, args, options, callback) {
  const actualArgs = Array.isArray(args) ? args : [];
  recordInvocation('execFile', file, actualArgs);
  return realCp.execFile(file, args, options, callback);
}
export function execFileSync(file, args, options) {
  const actualArgs = Array.isArray(args) ? args : [];
  recordInvocation('execFileSync', file, actualArgs);
  return realCp.execFileSync(file, args, options);
}
export function spawn(file, args, options) {
  const actualArgs = Array.isArray(args) ? args : [];
  recordInvocation('spawn', file, actualArgs);
  return realCp.spawn(file, args, options);
}
export function spawnSync(file, args, options) {
  const actualArgs = Array.isArray(args) ? args : [];
  recordInvocation('spawnSync', file, actualArgs);
  return realCp.spawnSync(file, args, options);
}
export function exec(command, options, callback) {
  recordInvocation('exec', command, []);
  return realCp.exec(command, options, callback);
}
export function execSync(command, options) {
  recordInvocation('execSync', command, []);
  return realCp.execSync(command, options);
}
export default {
  ...realCp,
  execFile,
  execFileSync,
  spawn,
  spawnSync,
  exec,
  execSync,
};
`,
    'utf8',
  );

  const loader = join(tempRoot, 'hub-loader.mjs');
  writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
const MOCK_CP_URL = ${JSON.stringify(pathToFileURL(mockCpWrapperPath).href)};
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  }
  if (specifier === 'pt-real-cp') {
    return { url: 'node:child_process', shortCircuit: true };
  }
  if (specifier === 'node:child_process' && String(ctx?.parentURL || '') !== MOCK_CP_URL) {
    return { url: MOCK_CP_URL, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );

  const driver = join(tempRoot, 'hub-http-driver.mjs');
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
      if (out?.init?.contentType) res.setHeader('Content-Type', out.init.contentType);
      for (const [hk, hv] of Object.entries(out?.init?.headers || {})) res.setHeader(hk, hv);
      res.statusCode = Number(out?.init?.status) || 200;
      res.end(String(out?.body ?? ''));
      return;
    }
  }
  const samePath = routes.filter((r) => r.path === u.pathname);
  if (samePath.length === 0) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 404, error: 'Not Found' }));
    return;
  }
  const route = samePath.find((r) => r.method === method);
  if (!route) {
    res.statusCode = 405;
    res.setHeader('Allow', [...new Set(samePath.map((r) => r.method))].join(', '));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 405, error: 'Method Not Allowed' }));
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) {
      data = { ...data, ...JSON.parse(raw) };
    }
  }
  const out = await route.handler(data);
  if (out && typeof out === 'object' && ('body' in out) && ('init' in out)) {
    const init = out.init || {};
    res.statusCode = Number(init.status) || 200;
    if (init.contentType) res.setHeader('Content-Type', init.contentType);
    for (const [hk, hv] of Object.entries(init.headers || {})) res.setHeader(hk, hv);
    res.end(Buffer.isBuffer(out.body) ? out.body : String(out.body ?? ''));
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out));
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write('READY ' + server.address().port + '\\n');
});
const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.stdin.resume();
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );

  const child = spawn(process.execPath, [driver], {
    cwd: WORKTREE_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-hub-csrf',
        PROJECT_THREADS_PLUGIN_ROOT: WORKTREE_ROOT,
        ...extraEnv,
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.stdin.end();
      child.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  const port = await new Promise((resolveFn, rejectFn) => {
    let outBuf = '';
    let errBuf = '';
    const timer = setTimeout(() => {
      rejectFn(new Error(`Hub sidecar startup timeout: stdout=${outBuf} stderr=${errBuf}`));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      outBuf += c;
      const m = outBuf.match(/READY\s+(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveFn(Number(m[1]));
      }
    });
    child.stderr.on('data', (c) => {
      errBuf += c;
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    async request(path, { method = 'GET', body } = {}) {
      const opts = { method, headers: {} };
      if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      const res = await fetch(`${baseUrl}${path}`, opts);
      const buf = Buffer.from(await res.arrayBuffer());
      const ct = String(res.headers.get('content-type') || '');
      let json = null;
      if (ct.includes('json')) {
        json = JSON.parse(buf.toString('utf8'));
      }
      return { status: res.status, headers: res.headers, text: buf.toString('utf8'), json };
    },
  };
}

function createMiniDom({ initialLocale = 'en' } = {}) {
  const elements = new Map();
  let parseFrag;

  class MockClassList {
    constructor(owner) {
      this.owner = owner;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _syncToOwner() {
      this.owner._className = [...this._set].join(' ');
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
      this._syncToOwner();
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._syncToOwner();
    }
    toggle(name, force) {
      const has = this._set.has(name);
      const next = force !== undefined ? Boolean(force) : !has;
      if (next) this._set.add(name);
      else this._set.delete(name);
      this._syncToOwner();
      return next;
    }
    contains(name) {
      return this._set.has(name);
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

  function matchesSel(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    const t = sel.trim();
    if (!t) return false;
    let rest = t;
    const attrs = [];
    rest = rest.replace(/\[([^\]=]+)(?:="([^"]*)")?\]/g, (_, k, v) => {
      attrs.push([k.trim(), v]);
      return '';
    });
    const ids = [];
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, id) => {
      ids.push(id);
      return '';
    });
    const classes = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      classes.push(cls);
      return '';
    });
    const tag = rest.trim().toUpperCase();
    if (tag && el.tagName !== tag) return false;
    for (const id of ids) if (el.id !== id) return false;
    for (const c of classes) if (!el.classList.contains(c)) return false;
    for (const [k, v] of attrs) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const actual = el.dataset?.[camel];
        if (actual === undefined) return false;
        if (v !== undefined && String(actual) !== v) return false;
      } else {
        const actual = el.attributes?.[k];
        if (actual === undefined) return false;
        if (v !== undefined && String(actual) !== v) return false;
      }
    }
    return true;
  }

  class MockEl {
    constructor(tag = 'div', id = '') {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.id = id;
      this._className = '';
      this.classList = new MockClassList(this);
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this.parentNode = null;
      this.hidden = false;
      this.disabled = false;
      this.style = {};
      this._listeners = new Map();
      this._innerHTML = '';
      this._textContent = '';
      this.title = '';
      if (id) elements.set(id, this);
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || '');
      this.classList._syncFromString(this._className);
    }
    setAttribute(k, v) {
      const s = String(v);
      this.attributes[k] = s;
      if (k === 'id') {
        this.id = s;
        elements.set(s, this);
      } else if (k === 'class') {
        this.className = s;
      } else if (k === 'disabled') {
        this.disabled = true;
      } else if (k === 'hidden') {
        this.hidden = true;
      } else if (k === 'title') {
        this.title = s;
      } else if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = s;
      }
    }
    getAttribute(k) {
      if (k === 'title') return this.title;
      return k in this.attributes ? this.attributes[k] : null;
    }
    focus() {}
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
      this.parentNode = null;
    }
    set innerHTML(val) {
      this._innerHTML = String(val ?? '');
      this._textContent = this._innerHTML.replace(/<[^>]+>/g, '');
      this.children = [];
      for (const ch of parseFrag(this._innerHTML)) this.appendChild(ch);
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set textContent(val) {
      this._textContent = String(val ?? '');
      this._innerHTML = this._textContent;
      this.children = [];
    }
    get textContent() {
      if (!this.children.length) return this._textContent;
      return this.children.map((c) => c.textContent).join('');
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children) {
          if (matchesSel(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSel(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(evt) {
      const eventObj = evt && typeof evt === 'object' ? evt : { type: String(evt) };
      if (!eventObj.target) eventObj.target = this;
      eventObj.stopPropagation = eventObj.stopPropagation || (() => { eventObj._stopped = true; });
      eventObj.preventDefault = eventObj.preventDefault || (() => { eventObj._prevented = true; });
      let cur = this;
      while (cur && !eventObj._stopped) {
        for (const fn of cur._listeners.get(eventObj.type) || []) {
          fn(eventObj);
        }
        cur = cur.parentNode;
      }
    }
  }

  parseFrag = (html) => {
    const stack = [new MockEl('root')];
    const tokenRe = /<(\/?)([A-Za-z0-9-]+)([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(String(html || '')))) {
      if (m[4]) {
        const last = stack[stack.length - 1];
        const prev = last._textContent || '';
        last._textContent = prev + decodeEntities(m[4]);
        continue;
      }
      const closing = m[1] === '/';
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || '';
      if (closing) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const el = new MockEl(tag);
      const attrRe = /([A-Za-z0-9:_-]+)(?:="([^"]*)"|='([^']*)')?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs))) {
        const k = am[1];
        if (!k || k === '/') continue;
        const v = am[2] !== undefined ? decodeEntities(am[2]) : am[3] !== undefined ? decodeEntities(am[3]) : '';
        el.setAttribute(k, v);
      }
      stack[stack.length - 1].appendChild(el);
      if (!/\/\s*$/.test(rawAttrs) && !['input', 'br', 'hr', 'img'].includes(tag)) {
        stack.push(el);
      }
    }
    return stack[0].children;
  };

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, new MockEl('div', id));
    return elements.get(id);
  };

  for (const id of [
    'board-screen',
    'thread-screen',
    'settings-screen',
    'board-body',
    'archived-subtabs',
    'btn-archived-subtab-threads',
    'lbl-archived-subtab-threads',
    'cnt-archived-subtab-threads',
    'btn-archived-subtab-ext',
    'lbl-archived-subtab-ext',
    'cnt-archived-subtab-ext',
    'external-codex-section',
    'chat-stream',
    'chat-tid',
    'chat-title-text',
    'chat-engine-badge',
    'chat-ssh-badge',
    'chat-status-dot',
    'chat-sandbox-badge',
    'other-running-badge',
    'btn-sync-coord',
    'btn-chat-coord',
    'btn-archive-cur',
    'btn-merge-wt-cur',
    'btn-clean-wt-cur',
    'btn-popout-cur',
    'btn-copy-codex-resume',
    'btn-ext-archive-cur',
    'btn-ext-detail-refresh',
    'ext-session-meta-bar',
    'ext-readonly-footer',
    'composer-wrap',
    'chat-input',
    'send-btn',
    'live-bar',
    'pt-modal-backdrop',
    'pt-modal-title',
    'pt-modal-close',
    'pt-modal-cancel',
    'pt-modal-confirm',
    'pt-modal-thread',
    'pt-modal-wt-info',
    'pt-modal-batch-list',
    'pt-modal-warn',
    'pt-modal-err',
    'pt-modal-remove-row',
    'pt-modal-branch-row',
    'pt-modal-force-row',
  ]) {
    getEl(id);
  }
  getEl('pt-modal-backdrop').hidden = true;
  getEl('thread-screen').hidden = true;

  return {
    document: {
      documentElement: { lang: initialLocale, dataset: {} },
      getElementById: (id) => getEl(id),
      createElement: (tag) => new MockEl(tag),
      body: getEl('__body'),
    },
    getEl,
  };
}

function createExternalSessionsHubVm({ locale = 'en', capabilities = [], scopeKey = 'ws-hub' } = {}) {
  const appSrc = readLf(APP_JS_PATH);
  const i18nSrc = sliceBetween(appSrc, 'const I18N = {', 'let curLocale =');
  const dom = createMiniDom({ initialLocale: locale });

  const fetchCalls = [];
  const postCalls = [];
  const copiedItems = [];
  const toasts = [];
  let fetchHandler = async () => ({
    data: { ok: true, action: 'external_sessions', sessions: [], archivedSessions: [], activeCount: 0, archivedCount: 0, engineCounts: { codex: 0, claude: 0 }, claudeTransport: 'local', serverInfo: { apiRevision: 30, capabilities } },
  });
  let postHandler = async () => ({ ok: true });

  const fnNames = [
    'supportsExternalCodexSessions',
    'supportsExternalCodexArchive',
    'supportsExternalSessionsHub',
    'supportsThreadContextDetail',
    'renderExternalCodexBatchModalListHtml',
    'collectSafeExternalCodexEntries',
    'mergeUniqueExternalSessions',
    'syncExternalCodexViewAfterMutation',
    'syncExternalCodexArchiveModalLocale',
    'openExternalCodexArchiveModal',
    'applyExternalCodexArchiveLocalState',
    'applyExternalCodexUnarchiveLocalState',
    'submitExternalCodexArchiveModal',
    'unarchiveExternalCodexSessionsRequest',
    'resetExternalCodexState',
    'renderExternalCodexCard',
    'renderExternalCodexSection',
    'loadExternalCodexSessions',
    'abortOpenExternalCodexRequest',
    'applyExternalReadOnlyUiState',
    'renderExternalCodexHeader',
    'openExternalCodexSessionDrawer',
    'refreshOpenExternalCodexSession',
    'canShowExternalCodexSubtab',
    'syncArchivedSubtabs',
    'setArchivedSubtab',
    'getActiveContextSourceTarget',
    'extractThreadContextMetrics',
    'buildThreadContextFallbackDetail',
    'buildThreadContextTriggerHtml',
    'fetchThreadContextDetail',
  ];
  const fnCode = fnNames.map((n) => extractBalancedFn(appSrc, n)).join('\n\n');
  const copyResumeWiring = sliceBetween(
    appSrc,
    "const btnCopyCodexResume = document.getElementById('btn-copy-codex-resume');",
    "document.getElementById('btn-archive-cur').addEventListener",
  );
  const extArchWiring = sliceBetween(
    appSrc,
    "if (typeof elBtnExtArchiveCur !== 'undefined' && elBtnExtArchiveCur)",
    'elModalForceWt.addEventListener',
  );

  const ctx = {
    Math,
    JSON,
    Set,
    Map,
    Array,
    Promise,
    String,
    Number,
    Boolean,
    Object,
    Error,
    RegExp,
    URLSearchParams,
    Date,
    AbortController,
    requestAnimationFrame: (fn) => fn(),
    document: dom.document,
    ICONS: { copy: 'C', branch: 'B', chevronRight: '>' },
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    relTime: () => '2m ago',
    formatModelDisplay: (s) => String(s || ''),
    buildScopePayload: (extra = {}) => ({ workspace: '/tmp/hub', scopeKey, ...extra }),
    syncHostConversationScope: async () => {},
    applyLocale: () => {},
    inspectServerInfo: () => {},
    clearToast: () => {},
    syncThreadContextPopoverOnUpdate: () => {},
    resetThreadContextPopoverState: () => {},
    flashToast: (msg, tone) => toasts.push({ msg, tone }),
    copyText: (text, toastMsg) => copiedItems.push({ text, toastMsg }),
    closePtModal: () => {
      ctx.setState({ activeModalCtx: null });
      dom.getEl('pt-modal-backdrop').hidden = true;
    },
    syncModalConfirmButton: () => {},
    resetExtraModalBoxes: () => {
      dom.getEl('pt-modal-batch-list').hidden = true;
    },
    renderSkeletonLoader: () => '<div class="skel"></div>',
    renderThreadItems: (items) => {
      ctx.setRenderedItems(items);
    },
    renderThreadLoadError: (msg) => {
      dom.getEl('chat-stream').innerHTML = `<div class="err">${msg}</div>`;
    },
    abortOpenThreadRequest: () => {},
    abortCtxPopoverRequest: () => {},
    closeModelMenu: () => {},
    renderArchivedList: () => {},
    renderArchivedTab: () => {},
    fetchJsonWithTimeout: async (url, init, opts) => {
      fetchCalls.push({ url, init, opts });
      return await fetchHandler(url, init, opts);
    },
    postApi: async (postUrl, getUrl, payload, opts) => {
      postCalls.push({ postUrl, getUrl, payload, opts });
      return await postHandler(postUrl, getUrl, payload, opts);
    },
  };

  vm.createContext(ctx);
  vm.runInContext(
    `
    const SAFE_CODEX_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
    const EXTERNAL_CODEX_PAGE_SIZE = 40;
    const MAX_EXTERNAL_CODEX_BATCH_ARCHIVE = 500;
    const EXTERNAL_CODEX_REFRESH_DEBOUNCE_MS = 800;
    const THREAD_HISTORY_PAGE_SIZE = 40;
    const API_READ_TIMEOUT_MS = 10000;
    ${i18nSrc}
    let curLocale = ${JSON.stringify(locale)};
    function L() { return I18N[curLocale] || I18N.en; }
    let serverCapabilities = new Set(${JSON.stringify(capabilities)});
    let scopeEpoch = 1;
    let lastSnap = { scopeKey: ${JSON.stringify(scopeKey)}, scopeKind: 'workspace', workspacePath: '/tmp/hub', hasGitRepo: true, coordinatorBound: true, archivedCount: 0, threads: [] };
    let currentTab = 'archived';
    let archivedSubtab = 'threads';
    let cachedThreads = [];
    let cachedArchivedThreads = [];
    let cachedArchivedScopeKey = '';
    let openThreadId = '';
    let openThreadObj = null;
    let openThreadEpochRetryCount = 0;
    let openExternalCodexSessionId = '';
    let openExternalSessionEngine = 'codex';
    let openExternalCodexSessionObj = null;
    let openExternalCodexStamp = '';
    let openExternalCodexReqSeq = 0;
    let openExternalCodexAbortController = null;
    let externalCodexSessions = [];
    let externalCodexArchivedSessions = [];
    let externalCodexLoaded = false;
    let externalCodexArchivedLoaded = false;
    let externalCodexLoading = false;
    let externalCodexArchivedLoading = false;
    let externalCodexError = '';
    let externalCodexArchivedError = '';
    let externalCodexScopeKey = '';
    let externalCodexActiveCount = 0;
    let externalCodexArchivedCount = 0;
    let externalCodexExpanded = true;
    let externalCodexView = 'active';
    let externalSessionEngineFilter = 'all';
    let externalSessionClaudeTransport = 'local';
    let externalCodexReqSeq = 0;
    let externalCodexAbortController = null;
    let externalCodexVisibleLimit = 40;
    let externalCodexArchivedVisibleLimit = 40;
    let externalCodexArchiveMutationInFlight = false;
    let externalCodexMutationToken = 0;
    const externalCodexBusySessionIds = new Set();
    let lastExternalCodexRenderKey = '';
    let lastExternalCodexListKey = '';
    let activeModalCtx = null;
    let settingsScreenOpen = false;
    let boardScrollTop = 0;
    let lastThreadStamp = '';
    let lastRenderedItems = null;
    let briefExpanded = false;
    const openTraceIds = new Set();
    const closedLiveTraceIds = new Set();
    const openSubDetailIds = new Set();
    const ctxPopoverCache = new Map();
    let ctxPopoverReqSeq = 0;
    let ctxPopoverOpen = false;
    let ctxPopoverTargetKey = '';
    let ctxPopoverAbortController = null;

    const elBoardScreen = document.getElementById('board-screen');
    const elThreadScreen = document.getElementById('thread-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elBoardBody = document.getElementById('board-body');
    const elChatStream = document.getElementById('chat-stream');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('send-btn');
    const elComposerWrap = document.getElementById('composer-wrap');
    const elLiveBar = document.getElementById('live-bar');
    const elBtnExtArchiveCur = document.getElementById('btn-ext-archive-cur');
    const elBtnExtDetailRefresh = document.getElementById('btn-ext-detail-refresh');
    const elExtSessionMetaBar = document.getElementById('ext-session-meta-bar');
    const elExtReadonlyFooter = document.getElementById('ext-readonly-footer');
    const elModalBackdrop = document.getElementById('pt-modal-backdrop');
    const elModalTitle = document.getElementById('pt-modal-title');
    const elModalClose = document.getElementById('pt-modal-close');
    const elModalCancel = document.getElementById('pt-modal-cancel');
    const elModalConfirm = document.getElementById('pt-modal-confirm');
    const elModalThread = document.getElementById('pt-modal-thread');
    const elModalWtInfo = document.getElementById('pt-modal-wt-info');
    const elModalBatchList = document.getElementById('pt-modal-batch-list');
    const elModalWarn = document.getElementById('pt-modal-warn');
    const elModalErr = document.getElementById('pt-modal-err');
    const elModalRemoveRow = document.getElementById('pt-modal-remove-row');
    const elModalBranchRow = document.getElementById('pt-modal-branch-row');
    const elModalForceRow = document.getElementById('pt-modal-force-row');

    ${fnCode}
    ${copyResumeWiring}
    ${extArchWiring}

    this.api = {
      I18N,
      supportsExternalSessionsHub,
      supportsExternalCodexSessions,
      supportsExternalCodexArchive,
      renderExternalCodexCard,
      renderExternalCodexSection,
      loadExternalCodexSessions,
      openExternalCodexArchiveModal,
      submitExternalCodexArchiveModal,
      unarchiveExternalCodexSessionsRequest,
      openExternalCodexSessionDrawer,
      refreshOpenExternalCodexSession,
      syncArchivedSubtabs,
      setArchivedSubtab,
      getActiveContextSourceTarget,
      fetchThreadContextDetail,
      resetExternalCodexState,
      setLocale: (loc) => { curLocale = loc; },
      setCapabilities: (nextCaps) => { serverCapabilities = new Set(nextCaps); },
      getState: () => ({
        curLocale,
        archivedSubtab,
        externalCodexExpanded,
        externalCodexView,
        externalSessionEngineFilter,
        externalSessionClaudeTransport,
        externalCodexSessions,
        externalCodexArchivedSessions,
        externalCodexActiveCount,
        externalCodexArchivedCount,
        externalCodexBusySessionIds: [...externalCodexBusySessionIds],
        openExternalCodexSessionId,
        openExternalSessionEngine,
        openExternalCodexSessionObj,
        activeModalCtx,
        lastExternalCodexRenderKey,
      }),
      setStateVars: (patch = {}) => {
        if ('externalCodexExpanded' in patch) externalCodexExpanded = patch.externalCodexExpanded;
        if ('externalCodexView' in patch) externalCodexView = patch.externalCodexView;
        if ('externalSessionEngineFilter' in patch) externalSessionEngineFilter = patch.externalSessionEngineFilter;
        if ('externalSessionClaudeTransport' in patch) externalSessionClaudeTransport = patch.externalSessionClaudeTransport;
        if ('externalCodexSessions' in patch) externalCodexSessions = patch.externalCodexSessions;
        if ('externalCodexArchivedSessions' in patch) externalCodexArchivedSessions = patch.externalCodexArchivedSessions;
        if ('externalCodexLoaded' in patch) externalCodexLoaded = patch.externalCodexLoaded;
        if ('externalCodexArchivedLoaded' in patch) externalCodexArchivedLoaded = patch.externalCodexArchivedLoaded;
        if ('externalCodexActiveCount' in patch) externalCodexActiveCount = patch.externalCodexActiveCount;
        if ('externalCodexArchivedCount' in patch) externalCodexArchivedCount = patch.externalCodexArchivedCount;
        if ('lastSnap' in patch) lastSnap = patch.lastSnap;
        if ('activeModalCtx' in patch) activeModalCtx = patch.activeModalCtx;
        if ('openExternalCodexSessionObj' in patch) openExternalCodexSessionObj = patch.openExternalCodexSessionObj;
        if ('lastExternalCodexRenderKey' in patch) lastExternalCodexRenderKey = patch.lastExternalCodexRenderKey;
      },
    };
    `,
    ctx,
  );
  ctx.setState = ctx.api.setStateVars;
  ctx.setRenderedItems = (items) => {
    dom.getEl('chat-stream')._items = items;
  };

  return {
    api: ctx.api,
    dom,
    getEl: dom.getEl,
    fetchCalls,
    postCalls,
    copiedItems,
    toasts,
    setFetchHandler: (fn) => {
      fetchHandler = fn;
    },
    setPostHandler: (fn) => {
      postHandler = fn;
    },
  };
}

test('Issue #73 Phase 2 static & hygiene contracts: rev 38, 48 capabilities, external_sessions_hub, POST-only archive/unarchive, 3-locale I18N, CSS & 10 READMEs', () => {
  const selfRaw = readFileSync(new URL(import.meta.url), 'utf8');
  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appSrc = readLf(APP_JS_PATH);
  const cssSrc = readLf(THEME_CSS_PATH);
  const htmlSrc = readLf(INDEX_HTML_PATH);
  const claudeExtSrc = readFileSync(join(WORKTREE_ROOT, 'lib/engines/claude-external-sessions.mjs'), 'utf8');
  const extArchSrc = readFileSync(join(WORKTREE_ROOT, 'lib/engines/codex-external-archives.mjs'), 'utf8');

  // Strict LF & zero U+00B7 across backend, test, and UI
  for (const [label, src] of [
    ['tests/external-sessions-hub.test.mjs', selfRaw],
    ['sidecars/threads/main.mjs', mainSrc],
    ['lib/engines/claude-external-sessions.mjs', claudeExtSrc],
    ['lib/engines/codex-external-archives.mjs', extArchSrc],
  ]) {
    assert.equal(src.includes('\r'), false, `${label} must use strict LF`);
    assert.equal(src.includes('\u00B7'), false, `${label} must contain zero U+00B7`);
  }
  assert.equal(appSrc.includes('\u00B7'), false, 'app.js must contain zero U+00B7');
  assert.equal(cssSrc.includes('\u00B7'), false, 'theme.css must contain zero U+00B7');
  assert.equal(htmlSrc.includes('\u00B7'), false, 'index.html must contain zero U+00B7');

  // Sidecar rev 38, 48 capabilities, external_sessions_hub, 0 execFileSync, 3 probe calls, strict POST-only
  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*38\s*;/);
  const capsMatch = mainSrc.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch, 'SERVER_CAPABILITIES must exist');
  const caps = [...capsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(caps.length, 48, `Expected 48 SERVER_CAPABILITIES items, got ${caps.length}`);
  assert.equal(caps.includes('external_sessions_hub'), true);
  assert.equal(/\bexecFileSync\b/.test(mainSrc), false, 'sidecars/threads/main.mjs must never use execFileSync');

  const probeMatches = [...mainSrc.matchAll(/probeClaudeEnvironment\s*\(([\s\S]*?)\)/g)];
  assert.equal(probeMatches.length, 3, 'Expected exact 3 probeClaudeEnvironment sites in main.mjs');
  for (const m of probeMatches) {
    assert.match(m[1], /skipSystemPathLookup:\s*true/);
  }

  assert.doesNotMatch(mainSrc, /registerDualApi\(\s*['"]\/api\/external_session_archive['"]/);
  assert.doesNotMatch(mainSrc, /registerDualApi\(\s*['"]\/api\/external_session_unarchive['"]/);
  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/external_session_archive['"]\s*,\s*handleExternalSessionArchive\s*,\s*['"]POST['"]\s*\)/);
  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/external_session_unarchive['"]\s*,\s*handleExternalSessionUnarchive\s*,\s*['"]POST['"]\s*\)/);

  // Frontend contracts: rev 30, capability helper, zero native dialogs, write-API discipline
  assert.match(appSrc, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*38\s*;/);
  assert.match(appSrc, /function\s+supportsExternalSessionsHub\s*\(/);
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);

  // 3-locale I18N symmetry for all Issue #73 keys
  const i18nSrc = sliceBetween(appSrc, 'const I18N = {', 'let curLocale =');
  const i18nCtx = { String, Number, Math };
  vm.runInNewContext(`${i18nSrc}; this.I18N = I18N;`, i18nCtx);
  const strKeys = [
    'archivedSubtabExtSessions',
    'archivedSubtabExtSessionsTip',
    'extSessionsSecTitle',
    'extSessionsToggleTip',
    'extSessionsRefreshTip',
    'extSessionsLoading',
    'extSessionsEmpty',
    'extSessionsArchivedEmpty',
    'extSessionsArchivedLoading',
    'extSessionsLoadErr',
    'extSessionEngineFilterLabel',
    'extSessionEngineAll',
    'extSessionCodexBadge',
    'extSessionClaudeBadge',
    'extSessionSshLocalNotice',
    'extSessionClaudeFooterNotice',
    'extSessionLocalArchiveBadgeTip',
    'extSessionArchiveBtnTip',
    'extSessionBatchArchiveTip',
    'extSessionUnarchiveBtnTip',
    'extSessionBatchUnarchiveTip',
    'extSessionArchiveModalTitleSingle',
    'extSessionArchiveModalTitleBatch',
    'extSessionArchiveModalNotice',
    'extSessionArchiveSuccessSingleToast',
    'extSessionUnarchiveSuccessSingleToast',
    'extSessionArchiveErrToast',
    'extSessionUnarchiveErrToast',
  ];
  const fnKeys = [
    ['extSessionsFilteredEmpty', ['claude']],
    ['extSessionsArchivedFilteredEmpty', ['codex']],
    ['extSessionMetaReadOnlyNotice', ['claude']],
    ['extSessionMetaLocalArchiveNotice', ['claude']],
    ['extSessionBatchArchiveCappedTip', [500, 620]],
    ['extSessionBatchUnarchiveCappedTip', [500, 620]],
    ['extSessionArchiveModalHeadlineBatch', [500, 620]],
    ['extSessionArchiveModalOverflow', [12]],
    ['extSessionArchiveSuccessBatchToast', [5, 2]],
    ['extSessionUnarchiveSuccessBatchToast', [5, 0]],
  ];
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const dict = i18nCtx.I18N[loc];
    assert.ok(dict, `Missing locale ${loc}`);
    for (const k of strKeys) {
      assert.equal(typeof dict[k], 'string', `${loc}.${k} must be a string`);
      assert.ok(dict[k].length > 0, `${loc}.${k} must be non-empty`);
      assert.equal(dict[k].includes('\u00B7'), false, `${loc}.${k} must not contain U+00B7`);
    }
    for (const [k, args] of fnKeys) {
      assert.equal(typeof dict[k], 'function', `${loc}.${k} must be a function`);
      const res = String(dict[k](...args));
      assert.ok(res.length > 0, `${loc}.${k}() must return non-empty text`);
      assert.equal(res.includes('\u00B7'), false, `${loc}.${k}() must not contain U+00B7`);
    }
  }

  // zh-TW Issue #73 terminology consistency: use 封存 / 恢復 consistently (never mix 歸檔 or 復原)
  const zhTw = i18nCtx.I18N['zh-TW'];
  for (const key of Object.keys(zhTw)) {
    if (!key.startsWith('extSession')) continue;
    const sample = typeof zhTw[key] === 'function' ? String(zhTw[key](5, 2)) : String(zhTw[key]);
    assert.equal(sample.includes('歸檔'), false, `zh-TW.${key} must use 封存 consistently (found 歸檔)`);
    assert.equal(sample.includes('復原'), false, `zh-TW.${key} must use 恢復 consistently (found 復原)`);
  }

  // CSS discipline: 19 infinite blocks, 0 transition: all, 0 bare var(--pt-surface), theme & <=400px coverage
  const strippedCss = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  const infMatches = strippedCss.match(/animation\s*:[^;}]*\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `Expected exact 19 infinite animations in theme.css, got ${infMatches.length}`);
  assert.equal(/transition:\s*all\b/.test(cssSrc), false, 'theme.css must not use transition: all');
  assert.equal(/var\(--pt-surface\)/.test(cssSrc), false, 'theme.css must not use bare var(--pt-surface)');
  for (const needle of [
    '.ext-engine-filter-seg',
    '.ext-ssh-local-notice',
    ':root[data-theme="light"] .ext-ssh-local-notice',
    ':root[data-status-tint="off"] .ext-ssh-local-notice',
    '@media (max-width: 400px)',
  ]) {
    assert.equal(cssSrc.includes(needle), true, `Missing CSS rule ${needle} in theme.css`);
  }

  // 10 localized READMEs synchronized to rev 38, 48 capabilities, external_sessions_hub, 39 drift files, #73
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 40);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-external-sessions.mjs'), true);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-ssh-mirror.mjs'), true);
  for (const name of README_FILES) {
    const raw = readFileSync(join(WORKTREE_ROOT, name));
    assert.equal(raw.subarray(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF])), false, `${name} must not have BOM`);
    const txt = raw.toString('utf8');
    assert.equal(txt.includes('\u00B7'), false, `${name} must not contain U+00B7`);
    assert.equal(txt.includes('rev 38'), true, `${name} missing rev 38`);
    assert.equal(txt.includes('rev 29'), false, `${name} still mentions rev 29`);
    assert.equal(txt.includes('48'), true, `${name} missing 48 capabilities`);
    assert.equal(txt.includes('external_sessions_hub'), true, `${name} missing external_sessions_hub`);
    assert.equal(txt.includes('39'), true, `${name} missing 39 drift files`);
    assert.equal(/\b37\b/.test(txt.replace(/\brev\s+37\b/gi, '')), false, `${name} still mentions 37 drift files`);
    assert.equal(txt.includes('lib/engines/claude-external-sessions.mjs') || txt.includes('claude-external-sessions.mjs'), true, `${name} missing claude-external-sessions.mjs`);
    assert.equal(txt.includes('#73'), true, `${name} missing #73`);
    const lines = txt.split(/\r?\n/);
    const detailsIdx = lines.findIndex((l) => l.includes('<details>')) + 1;
    assert.ok(detailsIdx > 0 && detailsIdx <= 70, `${name} <details> index must be <= 70, got ${detailsIdx}`);
    if (name === 'README.md') {
      const vidLine = lines.findIndex((l) => l.includes('cb8a6e1f-eb79-4ec9-bb1b-42531a631f74')) + 1;
      assert.equal(vidLine, 28, 'README.md video URL must remain on line 28');
    }
  }
});

test('Issue #73 Phase 2 Sidecar HTTP E2E: /api/external_sessions*, POST-only archive/unarchive, UUID collision, /api/thread_context_detail, /api/external_codex_* compat & 0 SSH dial', async (t) => {
  const tempRoot = makeTestTempDir('pt-ext-hub-http-');
  t.after(() => removeTestTempDir(tempRoot));

  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const codexHome = join(tempRoot, 'codex-home');
  const claudeConfigDir = join(tempRoot, 'claude-config');
  const sshLogPath = join(tempRoot, 'ssh-invocations.log');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(codexHome, 'sessions', '2026', '12', '07'), { recursive: true });
  mkdirSync(join(claudeConfigDir, 'projects'), { recursive: true });

  const repoA = join(tempRoot, 'repo-alpha');
  const repoB = join(tempRoot, 'repo-beta');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  const sharedUuid = '11111111-1111-4111-8111-111111111111';
  const extClaudeSid = '22222222-2222-4222-8222-222222222222';
  const managedCodexSid = '33333333-3333-4333-8333-333333333333';
  const managedClaudeSid = '44444444-4444-4444-8444-444444444444';
  const otherRepoClaudeSid = '55555555-5555-4555-8555-555555555555';

  // Codex external (sharedUuid) + managed Codex + other repo Codex
  const codexSessDir = join(codexHome, 'sessions', '2026', '12', '07');
  writeCodexRollout(codexSessDir, { sessionId: sharedUuid, cwd: repoA, branch: 'feat/codex', title: 'Codex Shared UUID Task' });
  writeCodexRollout(codexSessDir, { sessionId: managedCodexSid, cwd: repoA, branch: 'dev', title: 'Managed Codex Run' });
  writeCodexRollout(codexSessDir, { sessionId: '66666666-6666-4666-8666-666666666666', cwd: repoB, title: 'Repo B Codex Task' });

  // Claude external (same sharedUuid + extClaudeSid) + managed Claude + subagent + cross-project
  const claudeProjects = join(claudeConfigDir, 'projects');
  writeClaudeTranscript(claudeProjects, '-repo-alpha', `${sharedUuid}.jsonl`, [
    { type: 'user', isSidechain: false, cwd: repoA, gitBranch: 'feat/claude', timestamp: '2026-12-07T11:00:00Z', message: { role: 'user', content: 'Claude Shared UUID Prompt' } },
    { type: 'assistant', isSidechain: false, cwd: repoA, timestamp: '2026-12-07T11:01:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Claude shared reply' }], usage: { input_tokens: 180, cache_read_input_tokens: 60, output_tokens: 45 } } },
  ]);
  writeClaudeTranscript(claudeProjects, '-repo-alpha', `${extClaudeSid}.jsonl`, [
    { type: 'user', isSidechain: false, cwd: repoA, gitBranch: 'main', timestamp: '2026-12-07T12:00:00Z', message: { role: 'user', content: 'Claude Second External Task' } },
    { type: 'assistant', isSidechain: false, cwd: repoA, timestamp: '2026-12-07T12:02:00Z', message: { role: 'assistant', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'Second Claude reply' }], usage: { input_tokens: 900, cache_creation_input_tokens: 200, cache_read_input_tokens: 300, output_tokens: 120 } } },
  ]);
  writeClaudeTranscript(claudeProjects, '-repo-alpha', `${managedClaudeSid}.jsonl`, [
    { type: 'user', isSidechain: false, cwd: repoA, timestamp: '2026-12-07T08:00:00Z', message: { role: 'user', content: 'Managed Claude Session' } },
  ]);
  writeClaudeTranscript(claudeProjects, '-repo-alpha', 'agent-sub99999999.jsonl', [
    { type: 'user', isSidechain: true, cwd: repoA, timestamp: '2026-12-07T12:01:00Z', message: { role: 'user', content: 'Subagent trace' } },
  ]);
  writeClaudeTranscript(claudeProjects, '-repo-beta', `${otherRepoClaudeSid}.jsonl`, [
    { type: 'user', isSidechain: false, cwd: repoB, timestamp: '2026-12-07T09:00:00Z', message: { role: 'user', content: 'Repo B External Claude' } },
  ]);

  const db = openStoreDb(stateDir);
  try {
    writeRegistrySnapshotToDb(
      db,
      {
        coordinators: {
          [keyA]: {
            coordinatorId: 'coord-hub-a',
            conversationId: 'coord-hub-a',
            key: keyA,
            workspacePath: repoA,
            repoRoot: repoA,
            scopeKey: keyA,
          },
          [keyB]: {
            coordinatorId: 'coord-hub-b',
            conversationId: 'coord-hub-b',
            key: keyB,
            workspacePath: repoB,
            repoRoot: repoB,
            scopeKey: keyB,
          },
        },
        retiredCoordinators: {
          'coord-retired-a': { workspacePath: repoA, key: keyA, retiredAt: '2026-12-01T00:00:00Z' },
        },
        threads: {
          'pt-hub-thr-001': {
            threadId: 'pt-hub-thr-001',
            conversationId: `codex:${managedCodexSid}`,
            workspaceKey: keyA,
            repoRoot: repoA,
            engine: 'codex',
            codex: { sessionId: managedCodexSid },
          },
          'pt-hub-thr-002': {
            threadId: 'pt-hub-thr-002',
            conversationId: `claude:${managedClaudeSid}`,
            workspaceKey: keyA,
            repoRoot: repoA,
            engine: 'claude',
            claude: { sessionId: managedClaudeSid },
          },
        },
      },
      { countPerf: false },
    );
  } finally {
    closeStoreDb(stateDir);
  }

  const fakeLs = await startFakeLsServer(t, [repoA, repoB]);
  const client = await startHubSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    lsAddress: fakeLs.address,
    extraEnv: {
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
    },
    sshLogPath,
  });

  // Boot meta & header check
  const pageRes = await client.request('/');
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get('x-pt-api-revision'), '38');

  // Enable claude.transport = 'ssh' via settings_save and verify zero implicit SSH dial
  const saveSsh = await client.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'global',
      workspace: repoA,
      coordinatorId: 'coord-hub-a',
      claude: {
        transport: 'ssh',
        ssh: { host: 'work-vm', mode: 'stdin_review', remoteWorkDir: '~/work' },
      },
    },
  });
  assert.equal(saveSsh.status, 200);
  assert.equal(saveSsh.json.ok, true);
  assert.equal(saveSsh.json.serverInfo.apiRevision, 38);

  // 1. Unified GET /api/external_sessions (engine=all)
  const listAll = await client.request(
    `/api/external_sessions?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&engine=all&refresh=1`,
  );
  assert.equal(listAll.status, 200);
  assert.equal(listAll.json.ok, true);
  assert.equal(listAll.json.action, 'external_sessions');
  assert.equal(listAll.json.claudeTransport, 'ssh');
  assert.equal(listAll.json.serverInfo.apiRevision, 38);
  assert.equal(listAll.json.serverInfo.capabilities.length, 48);
  assert.equal(listAll.json.serverInfo.capabilities.includes('external_sessions_hub'), true);
  assert.equal(listAll.json.activeCount, 3);
  assert.equal(listAll.json.archivedCount, 0);
  assert.deepEqual(listAll.json.engineCounts, { codex: 1, claude: 2 });
  assert.equal(
    existsSync(sshLogPath) ? readFileSync(sshLogPath, 'utf8').trim() : '',
    '',
    'Zero implicit SSH dials allowed during /api/external_sessions scan',
  );
  const cpLogPath = join(tempRoot, 'all-cp-invocations.jsonl');
  const cpEntries = existsSync(cpLogPath)
    ? readFileSync(cpLogPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  assert.ok(cpEntries.length > 0, 'Universal node:child_process interceptor must capture non-SSH git commands');
  assert.deepEqual(
    cpEntries.filter((e) => /(?:^|[/\\])ssh(?:\.exe)?$/i.test(String(e.file || ''))),
    [],
    'Zero ssh subprocess launches allowed across ALL modules during settings_save & /api/external_sessions scan',
  );
  const returnedPairs = listAll.json.sessions.map((s) => `${s.engine}:${s.sessionId}`);
  assert.equal(returnedPairs.includes(`codex:${sharedUuid}`), true);
  assert.equal(returnedPairs.includes(`claude:${sharedUuid}`), true);
  assert.equal(returnedPairs.includes(`claude:${extClaudeSid}`), true);
  assert.equal(returnedPairs.some((p) => p.includes(managedCodexSid) || p.includes(managedClaudeSid) || p.includes('agent-')), false);

  // Engine filter query param
  const listClaudeOnly = await client.request(
    `/api/external_sessions?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&engine=claude`,
  );
  assert.equal(listClaudeOnly.json.sessions.length, 2);
  assert.equal(listClaudeOnly.json.sessions.every((s) => s.engine === 'claude'), true);

  // 2. Detail isolation on SAME UUID across codex vs claude + managed/cross-project 403
  const detCodex = await client.request(
    `/api/external_session_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&engine=codex&sessionId=${sharedUuid}`,
  );
  const detClaude = await client.request(
    `/api/external_session_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&engine=claude&sessionId=${sharedUuid}`,
  );
  assert.equal(detCodex.json.ok, true);
  assert.equal(detClaude.json.ok, true);
  assert.match(detCodex.json.session.title, /Codex Shared UUID Task/);
  assert.match(detClaude.json.session.title, /Claude Shared UUID Prompt/);
  assert.notEqual(detCodex.json.stamp, detClaude.json.stamp);

  const detClaudeStampHit = await client.request(
    `/api/external_session_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&engine=claude&sessionId=${sharedUuid}&stamp=${encodeURIComponent(detClaude.json.stamp)}`,
  );
  assert.equal(detClaudeStampHit.json.ok, true);
  assert.equal(detClaudeStampHit.json.unchanged, true);

  const detManaged = await client.request(
    `/api/external_session_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&engine=claude&sessionId=${managedClaudeSid}`,
  );
  assert.equal(detManaged.json.ok, false);
  assert.equal(detManaged.json.statusCode, 403);
  assert.equal(detManaged.json.errorCode, 'managed_thread_session');

  const detCross = await client.request(
    `/api/external_session_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&engine=claude&sessionId=${otherRepoClaudeSid}`,
  );
  assert.equal(detCross.json.ok, false);
  assert.equal(detCross.json.statusCode, 403);
  assert.equal(detCross.json.errorCode, 'forbidden_cross_project');

  const detRetired = await client.request(
    `/api/external_session_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-retired-a&engine=claude&sessionId=${extClaudeSid}`,
  );
  assert.equal(detRetired.json.ok, false);
  assert.equal(detRetired.json.statusCode, 403);

  // 3. POST-only /api/external_session_archive & /api/external_session_unarchive (GET -> 405, _get -> 404)
  assert.equal((await client.request('/api/external_session_archive')).status, 405);
  assert.equal((await client.request('/api/external_session_archive_get')).status, 404);
  assert.equal((await client.request('/api/external_session_unarchive')).status, 405);
  assert.equal((await client.request('/api/external_session_unarchive_get')).status, 404);

  // Archive ONLY claude:sharedUuid -> codex:sharedUuid MUST remain active!
  const archClaude = await client.request('/api/external_session_archive', {
    method: 'POST',
    body: {
      workspace: repoA,
      coordinatorId: 'coord-hub-a',
      items: [{ engine: 'claude', sessionId: sharedUuid }],
    },
  });
  assert.equal(archClaude.status, 200);
  assert.equal(archClaude.json.ok, true);
  assert.equal(archClaude.json.action, 'external_session_archive');
  assert.equal(archClaude.json.archivedCount, 1);
  assert.deepEqual(archClaude.json.engineCounts, { codex: 0, claude: 1 });

  const afterClaudeArch = await client.request(
    `/api/external_sessions?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&includeArchived=1`,
  );
  assert.equal(afterClaudeArch.json.activeCount, 2);
  assert.equal(afterClaudeArch.json.archivedCount, 1);
  assert.deepEqual(afterClaudeArch.json.archivedSessions.map((s) => `${s.engine}:${s.sessionId}`), [`claude:${sharedUuid}`]);
  assert.equal(afterClaudeArch.json.sessions.some((s) => s.engine === 'codex' && s.sessionId === sharedUuid), true);

  // 4. 100% Legacy /api/external_codex_* compatibility: NEVER leaks Claude sessions or archives!
  const legacyList = await client.request(
    `/api/external_codex_sessions?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&includeArchived=1`,
  );
  assert.equal(legacyList.status, 200);
  assert.equal(legacyList.json.ok, true);
  assert.equal(legacyList.json.activeCount, 1);
  assert.equal(legacyList.json.archivedCount, 0);
  assert.deepEqual(legacyList.json.archivedSessions, []);
  assert.equal('claudeTransport' in legacyList.json, false, 'Legacy endpoint must preserve exact response shape');

  // Archive Codex sharedUuid via legacy endpoint
  const legacyArch = await client.request('/api/external_codex_archive', {
    method: 'POST',
    body: { workspace: repoA, coordinatorId: 'coord-hub-a', sessionId: sharedUuid },
  });
  assert.equal(legacyArch.status, 200);
  assert.equal(legacyArch.json.action, 'external_codex_archive');

  // Mixed batch unarchive via unified endpoint
  const batchUnarch = await client.request('/api/external_session_unarchive', {
    method: 'POST',
    body: {
      workspace: repoA,
      coordinatorId: 'coord-hub-a',
      items: [
        { engine: 'claude', sessionId: sharedUuid },
        { engine: 'codex', sessionId: sharedUuid },
      ],
    },
  });
  assert.equal(batchUnarch.status, 200);
  assert.equal(batchUnarch.json.ok, true);
  assert.equal(batchUnarch.json.action, 'external_session_unarchive');
  assert.equal(batchUnarch.json.unarchivedItems.length, 2);
  assert.equal(batchUnarch.json.archivedCount, 0);
  assert.deepEqual(batchUnarch.json.engineCounts, { codex: 0, claude: 0 });

  // 5. /api/thread_context_detail supports externalEngine=claude & legacy externalCodexSessionId
  const ctxClaude = await client.request(
    `/api/thread_context_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&externalSessionId=${extClaudeSid}&externalEngine=claude`,
  );
  assert.equal(ctxClaude.status, 200);
  assert.equal(ctxClaude.json.ok, true);
  assert.equal(ctxClaude.json.engine, 'external_claude');
  assert.equal(ctxClaude.json.totals.totalTokens > 0, true);
  assert.equal(ctxClaude.json.totals.cacheWriteTokens, 200);

  const ctxLegacyCodex = await client.request(
    `/api/thread_context_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&externalCodexSessionId=${sharedUuid}`,
  );
  assert.equal(ctxLegacyCodex.status, 200);
  assert.equal(ctxLegacyCodex.json.ok, true);
  assert.equal(ctxLegacyCodex.json.engine, 'external_codex');

  const ctxCrossProj = await client.request(
    `/api/thread_context_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=coord-hub-a&externalSessionId=${otherRepoClaudeSid}&externalEngine=claude`,
  );
  assert.equal(ctxCrossProj.json.ok, false);
  assert.equal(ctxCrossProj.json.statusCode, 403);
});

test('Issue #73 Phase 2 Frontend VM E2E: legacy fallback vs unified Hub, engine filter pills (0 rescan), UUID collision, SSH notice, View B Claude drawer & XSS guard', async () => {
  const sharedUuid = 'aaaa1111-1111-4111-8111-111111111111';
  const claudeOnlyId = 'bbbb2222-2222-4222-8222-222222222222';

  // Part A: Legacy backend WITHOUT external_sessions_hub capability preserves External Codex UI & /api/external_codex_* paths
  const legacyVm = createExternalSessionsHubVm({
    locale: 'zh-CN',
    capabilities: ['external_codex_sessions', 'external_codex_archive'],
  });
  legacyVm.api.syncArchivedSubtabs({ scopeKey: 'ws-hub', scopeKind: 'workspace', workspacePath: '/tmp/hub', hasGitRepo: true, coordinatorBound: true, archivedCount: 0, threads: [] }, 0);
  assert.equal(legacyVm.getEl('lbl-archived-subtab-ext').textContent, '外部 Codex');
  await legacyVm.api.loadExternalCodexSessions({ forceRefresh: false });
  assert.equal(legacyVm.fetchCalls.length, 1);
  assert.match(legacyVm.fetchCalls[0].url, /^\/api\/external_codex_sessions\?/);

  // Part B: Unified Hub WITH external_sessions_hub capability across en / zh-CN / zh-TW
  const vmHub = createExternalSessionsHubVm({
    locale: 'en',
    capabilities: ['external_codex_sessions', 'external_codex_archive', 'external_sessions_hub', 'thread_context_detail'],
  });

  const activeList = [
    { engine: 'codex', sessionId: sharedUuid, title: 'Codex Shared', matchedVia: 'repo', updatedAt: '2026-12-07T10:00:00Z', cwd: '/tmp/hub', branch: 'main' },
    { engine: 'claude', sessionId: sharedUuid, title: 'Claude <img src=x onerror=alert(1)>', matchedVia: 'worktree', updatedAt: '2026-12-07T11:00:00Z', cwd: '/tmp/hub', branch: 'feat/<script>' },
    { engine: 'claude', sessionId: claudeOnlyId, title: 'Claude Second', matchedVia: 'repo', updatedAt: '2026-12-07T12:00:00Z', cwd: '/tmp/hub', branch: 'dev' },
  ];
  const archivedList = [
    { engine: 'codex', sessionId: 'cccc3333-3333-4333-8333-333333333333', title: 'Archived Codex', matchedVia: 'repo', archived: true, archivedAt: '2026-12-06T09:00:00Z' },
  ];

  vmHub.setFetchHandler(async (url) => {
    if (url.startsWith('/api/external_sessions?')) {
      return {
        data: {
          ok: true,
          action: 'external_sessions',
          scopeKey: 'ws-hub',
          sessions: activeList,
          archivedSessions: url.includes('includeArchived=1') ? archivedList : undefined,
          activeCount: activeList.length,
          archivedCount: archivedList.length,
          engineCounts: { codex: 1, claude: 2 },
          claudeTransport: 'ssh',
          serverInfo: { apiRevision: 30, capabilities: ['external_codex_sessions', 'external_codex_archive', 'external_sessions_hub', 'thread_context_detail'] },
        },
      };
    }
    if (url.startsWith('/api/external_session_detail?')) {
      return {
        data: {
          ok: true,
          session: { engine: 'claude', sessionId: claudeOnlyId, title: 'Claude Second', matchedVia: 'repo', cwd: '/tmp/hub', branch: 'dev', archived: false },
          items: [{ role: 'assistant', text: 'Rendered Claude message', kind: 'answer' }],
          stamp: 'st-claude-1',
        },
      };
    }
    if (url.startsWith('/api/thread_context_detail?')) {
      return {
        data: {
          ok: true,
          totalTokens: 1200,
          maxTokens: 200000,
          groups: [],
        },
      };
    }
    throw new Error(`Unexpected GET URL: ${url}`);
  });

  vmHub.api.setArchivedSubtab('external_codex', { forceLoad: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(vmHub.fetchCalls.length, 1);
  assert.match(vmHub.fetchCalls[0].url, /^\/api\/external_sessions\?/);
  assert.match(vmHub.fetchCalls[0].url, /engine=all/);

  // Trilingual subtab label check
  vmHub.api.syncArchivedSubtabs(null, 0);
  assert.equal(vmHub.getEl('lbl-archived-subtab-ext').textContent, 'External Sessions');
  assert.equal(vmHub.getEl('cnt-archived-subtab-ext').textContent, '3');
  vmHub.api.setLocale('zh-CN');
  vmHub.api.syncArchivedSubtabs(null, 0);
  assert.equal(vmHub.getEl('lbl-archived-subtab-ext').textContent, '外部会话');
  vmHub.api.setLocale('zh-TW');
  vmHub.api.syncArchivedSubtabs(null, 0);
  assert.equal(vmHub.getEl('lbl-archived-subtab-ext').textContent, '外部工作階段');
  vmHub.api.setLocale('en');
  vmHub.api.renderExternalCodexSection();

  const sec = vmHub.getEl('external-codex-section');
  assert.equal(sec.querySelector('#ext-ssh-local-notice')?.textContent?.includes('SSH'), true, 'SSH local notice must render when claudeTransport=ssh');
  assert.equal(sec.innerHTML.includes('<img src=x'), false, 'XSS payload must be HTML-escaped');
  assert.equal(sec.innerHTML.includes('<script>'), false, 'XSS branch payload must be HTML-escaped');
  assert.equal(sec.querySelectorAll('.ext-codex-card').length, 3);
  assert.ok(sec.querySelector(`.ext-codex-card[data-ext-key="codex:${sharedUuid}"]`), 'Codex card must carry composite data-ext-key');
  assert.ok(sec.querySelector(`.ext-codex-card[data-ext-key="claude:${sharedUuid}"]`), 'Claude card with same UUID must coexist cleanly');

  // Filter pill switching (Claude -> Codex -> All) uses client-side cache with ZERO repeat network scans
  const fetchBeforeFilter = vmHub.fetchCalls.length;
  sec.querySelector('#btn-ext-engine-claude').dispatchEvent({ type: 'click', target: sec.querySelector('#btn-ext-engine-claude') });
  assert.equal(vmHub.api.getState().externalSessionEngineFilter, 'claude');
  assert.equal(sec.querySelectorAll('.ext-codex-card').length, 2);
  assert.equal(vmHub.fetchCalls.length, fetchBeforeFilter, 'Switching filter pill must perform 0 backend rescans');

  sec.querySelector('#btn-ext-engine-codex').dispatchEvent({ type: 'click', target: sec.querySelector('#btn-ext-engine-codex') });
  assert.equal(sec.querySelectorAll('.ext-codex-card').length, 1);
  sec.querySelector('#btn-ext-engine-all').dispatchEvent({ type: 'click', target: sec.querySelector('#btn-ext-engine-all') });
  assert.equal(sec.querySelectorAll('.ext-codex-card').length, 3);

  // Archive ONLY claude:sharedUuid -> leaves codex:sharedUuid enabled and active
  vmHub.setPostHandler(async (url, _getUrl, payload, opts) => {
    assert.equal(url, '/api/external_session_archive');
    assert.equal(opts.timeoutMs, 0);
    assert.equal(opts.allowGetFallback, false);
    assert.deepEqual(JSON.parse(JSON.stringify(payload.items)), [{ engine: 'claude', sessionId: sharedUuid }]);
    archivedList.unshift({ ...activeList[1], archived: true, archivedAt: '2026-12-07T12:30:00Z' });
    activeList.splice(1, 1);
    return {
      ok: true,
      action: 'external_session_archive',
      archivedItems: [{ engine: 'claude', sessionId: sharedUuid }],
      newlyArchivedItems: [{ engine: 'claude', sessionId: sharedUuid }],
      archivedAt: '2026-12-07T12:30:00Z',
    };
  });

  const openedModal = vmHub.api.openExternalCodexArchiveModal({ sessions: [activeList[1]], isBatch: false });
  assert.equal(openedModal, true);
  assert.equal(vmHub.getEl('pt-modal-wt-info').innerHTML.includes('o2-engine-badge is-claude'), true);
  await vmHub.api.submitExternalCodexArchiveModal(vmHub.api.getState().activeModalCtx);
  assert.equal(vmHub.postCalls.length, 1);
  assert.equal(vmHub.api.getState().externalCodexActiveCount, 2);
  assert.equal(
    vmHub.api.getState().externalCodexSessions.some((s) => s.engine === 'codex' && s.sessionId === sharedUuid),
    true,
    'Archiving claude:<uuid> must NOT remove codex:<uuid>',
  );

  // View B Read-Only External Claude Drawer: detail route, claude --resume copy, context detail & archive btn
  await vmHub.api.openExternalCodexSessionDrawer(claudeOnlyId, 'claude');
  assert.equal(
    vmHub.fetchCalls.some((c) => c.url.includes('/api/external_session_detail?') && c.url.includes('engine=claude')),
    true,
  );
  assert.equal(vmHub.getEl('chat-engine-badge').className, 'o2-engine-badge is-claude');
  assert.equal(vmHub.getEl('chat-engine-badge').textContent, 'External Claude');
  assert.equal(vmHub.getEl('ext-readonly-footer').innerHTML.includes('claude --resume'), true);

  vmHub.getEl('btn-copy-codex-resume').dispatchEvent({ type: 'click' });
  assert.equal(vmHub.copiedItems.at(-1)?.text, `claude --resume ${claudeOnlyId}`);

  const ctxTarget = vmHub.api.getActiveContextSourceTarget();
  assert.equal(ctxTarget.targetKey, `ext:claude:${claudeOnlyId}`);
  await vmHub.api.fetchThreadContextDetail(ctxTarget, '', 1);
  assert.equal(
    vmHub.fetchCalls.some((c) => c.url.includes('/api/thread_context_detail?') && c.url.includes(`externalSessionId=${claudeOnlyId}`) && c.url.includes('externalEngine=claude')),
    true,
  );

  vmHub.getEl('btn-ext-archive-cur').dispatchEvent({ type: 'click' });
  assert.equal(vmHub.api.getState().activeModalCtx?.items?.[0]?.engine, 'claude');
  assert.equal(vmHub.api.getState().activeModalCtx?.items?.[0]?.sessionId, claudeOnlyId);

  // Switch back to board and toggle Archived view -> lazy includeArchived=1 & archived filter pill counts
  vmHub.getEl('pt-modal-backdrop').hidden = true;
  vmHub.api.setStateVars({ activeModalCtx: null });
  sec.querySelector('#btn-ext-codex-view-archived').dispatchEvent({ type: 'click', target: sec.querySelector('#btn-ext-codex-view-archived') });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(vmHub.fetchCalls.some((c) => c.url.includes('includeArchived=1')), true);
  assert.equal(vmHub.api.getState().externalCodexView, 'archived');
  assert.equal(sec.querySelectorAll('.ext-codex-card').length, 2, 'Archived view should show preseeded Codex + newly archived Claude');
});
