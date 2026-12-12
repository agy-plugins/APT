import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  closeStoreDb,
  getDbPerfStats,
  openStoreDb,
  queryTasksByKeys,
  queryThreadById,
  resetDbPerfStats,
  updateTaskLastDossierRefreshInDb,
  updateThreadFieldsOptimistic,
} from '../lib/db.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  executeTaskDossierAction,
  getTaskDossierForScope,
  initCoordinator,
  manageTasks,
  probeTaskDossierRefreshThread,
  resetRepoInfoCache,
  resetStorePerfCaches,
} from '../lib/store.mjs';
import {
  computeDossierContentSha256,
  DOSSIER_BEGIN_MARKER,
  DOSSIER_END_MARKER,
  readTaskDossierPendingDraft,
  resolveAndApplyBackgroundDossierCandidate,
  resolveTaskDossierDraftDir,
  resolveTaskDossierDraftPath,
} from '../lib/tasks.mjs';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs');

const UNICODE_TRIANGLE_RE = /[\u25B2-\u25BC\u25C0\u25C6\u25B6-\u25C1\u25E2-\u25E5]/;

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function extractBalancedFn(src, fnName) {
  const needles = [`async function ${fnName}(`, `function ${fnName}(`];
  let start = -1;
  for (const needle of needles) {
    start = src.indexOf(needle);
    if (start >= 0) break;
  }
  assert.ok(start >= 0, `Missing function ${fnName}`);
  const paramsEnd = src.indexOf(')', start);
  assert.ok(paramsEnd >= 0, `Missing params close for ${fnName}`);
  const braceStart = src.indexOf('{', paramsEnd);
  assert.ok(braceStart >= 0, `Missing brace for ${fnName}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTmpl = false;
  const tmplExprDepths = [];
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1] || '';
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
    if (inSingle || inDouble) {
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      continue;
    }
    if (inTmpl) {
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '$' && next === '{') {
        inTmpl = false;
        tmplExprDepths.push(depth);
        depth += 1;
        i += 1;
        continue;
      }
      if (ch === '`') inTmpl = false;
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
      inTmpl = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTmpl = true;
      } else if (depth === 0) {
        return src.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced function ${fnName}`);
}

function createTempEnv(t, prefix = 'pt-conflict-diff-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'APT_PLUGIN_ROOT',
    'PROJECT_THREADS_PLUGIN_ROOT',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.APT_PLUGIN_ROOT;
  delete process.env.PROJECT_THREADS_PLUGIN_ROOT;
  resetModelConfigCache();
  resetRepoInfoCache();
  resetStorePerfCaches();

  t.after(() => {
    closeStoreDb(stateDir);
    resetModelConfigCache();
    resetRepoInfoCache();
    resetStorePerfCaches();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Conflict Diff Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function writeMockAgentApi(tempRoot, logPath) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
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
  chmodSync(shFile, 0o755);
  return shFile;
}

function startMockLs(t) {
  let seq = 0;
  const conversations = {
    'conv-coord-cd': {
      id: 'conv-coord-cd',
      state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T01:00:00Z' },
      annotations: {},
    },
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const urlPath = String(req.url || '/');
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      res.setHeader('Content-Type', 'application/json');
      if (urlPath.endsWith('/CreateConversation') || urlPath.endsWith('/StartCascade')) {
        const cid = `conv-cd-side-${++seq}`;
        conversations[cid] = {
          id: cid,
          state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString() },
          annotations: {},
        };
        res.end(JSON.stringify({ cascadeId: cid, conversation: conversations[cid] }));
        return;
      }
      if (urlPath.endsWith('/GetConversation')) {
        const cid = String(body.conversationId || body.cascadeId || '');
        const conv = conversations[cid];
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (urlPath.endsWith('/CancelCascadeInvocation')) {
        const cid = String(body.cascadeId || body.conversationId || '');
        if (conversations[cid]) conversations[cid].state.runState = 'RUN_STATE_IDLE';
        res.end(JSON.stringify({ canceled: true }));
        return;
      }
      if (
        urlPath.endsWith('/UpdateConversation') ||
        urlPath.endsWith('/GetSelectableModels') ||
        urlPath.endsWith('/GetModelConfig')
      ) {
        res.end(JSON.stringify({ models: [], defaultModel: null, ok: true }));
        return;
      }
      if (urlPath.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.end(JSON.stringify({ generatorMetadata: [] }));
        return;
      }
      if (urlPath.endsWith('/GetCascadeModelConfigData')) {
        res.end(JSON.stringify({ clientModelConfigs: [] }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  server.listen(0, '127.0.0.1');
  t.after(() => {
    try {
      server.closeAllConnections?.();
      server.close();
    } catch {
      // ignore
    }
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.on('error', rejectPromise);
    server.once('listening', () => {
      const addr = server.address();
      resolvePromise({
        address: `127.0.0.1:${addr.port}`,
        conversations,
      });
    });
  });
}

function writeTranscriptLogs(appDataDir, conversationId, logs) {
  const dir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const lines = logs.map((x) => `${JSON.stringify(x)}\n`).join('');
  writeFileSync(join(dir, 'transcript.jsonl'), lines, 'utf8');
}

async function startSidecarHttpServer(t, { tempRoot, geminiDir, appDataDir, lsAddress } = {}) {
  const sdkStub = join(tempRoot, 'sdk-cd-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response { constructor(body, init = {}) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.pages = []; this.routes = []; globalThis.__PT_ROUTES = this.routes; }
  page(path, handler) { this.pages.push({ path, handler }); }
  api(path, handler, method) { this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  const loader = join(tempRoot, 'sdk-cd-loader.mjs');
  writeFileSync(
    loader,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );
  const driver = join(tempRoot, 'sidecar-cd-driver.mjs');
  writeFileSync(
    driver,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(MAIN_MJS_PATH)}).href);

const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const route = routes.find((r) => r.path === u.pathname && r.method === method);
  if (!route) {
    res.statusCode = routes.some((r) => r.path === u.pathname) ? 405 : 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: res.statusCode }));
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }
  const out = await route.handler(data);
  res.statusCode = Number(out?.statusCode) || (out?.ok === false ? 400 : 200);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out));
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write('READY ' + server.address().port + '\\n');
});
const shutdown = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 200).unref(); };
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
        ANTIGRAVITY_CSRF_TOKEN: 'test-cd-csrf',
        PROJECT_THREADS_PLUGIN_ROOT: WORKTREE_ROOT,
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.stdin.end();
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  });

  const port = await new Promise((resolvePromise, rejectPromise) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => rejectPromise(new Error(`Sidecar timeout: ${err}`)), 8000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = out.match(/READY (\d+)/);
      if (m) {
        clearTimeout(timer);
        resolvePromise(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectPromise(new Error(`Sidecar exited early (${code}): ${err}`));
    });
  });

  return {
    async request(path, { method = 'GET', body = null } = {}) {
      const resp = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: resp.status, json: await resp.json() };
    },
  };
}

function createConflictDiffDom({ initialLocale = 'en', initialHtml = '' } = {}) {
  const elementsById = new Map();
  let parseFragment = null;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g']);
  const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);

  function decodeEntities(s) {
    return String(s || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }

  class MiniClassList {
    constructor(owner) {
      this._el = owner;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').trim().split(/\s+/).filter(Boolean));
    }
    _syncToEl() {
      const next = [...this._set].join(' ');
      this._el._className = next;
      if (next || this._el._attrs.has('class')) {
        this._el._attrs.set('class', next);
      }
    }
    add(...tokens) {
      for (const t of tokens) if (t) this._set.add(t);
      this._syncToEl();
    }
    remove(...tokens) {
      for (const t of tokens) this._set.delete(t);
      this._syncToEl();
    }
    contains(t) {
      return this._set.has(t);
    }
    toggle(t, force) {
      const want = force === undefined ? !this._set.has(t) : Boolean(force);
      if (want) this._set.add(t);
      else this._set.delete(t);
      this._syncToEl();
      return want;
    }
  }

  function makeHtmlCollectionView(arr) {
    return new Proxy(arr, {
      get(target, prop) {
        if (prop === 'length') return target.length;
        if (prop === 'item') return (i) => target[Number(i)] || null;
        if (prop === Symbol.iterator) {
          return function* () {
            for (let i = 0; i < target.length; i += 1) yield target[i];
          };
        }
        if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) return target[Number(prop)];
        return undefined;
      },
      set() {
        return false;
      },
    });
  }

  function makeNamedNodeMapView(attrsMap) {
    const getList = () => [...attrsMap.entries()].map(([name, value]) => ({ name, value }));
    return {
      get length() {
        return attrsMap.size;
      },
      item: (i) => getList()[Number(i)] || null,
      [Symbol.iterator]: function* () {
        for (const entry of getList()) yield entry;
      },
    };
  }

  function matchesSimpleSelector(el, rawSel) {
    if (!el || el.nodeType !== 1 || !rawSel) return false;
    const trimmed = String(rawSel).trim();
    if (!trimmed) return false;
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((part) => matchesSimpleSelector(el, part));
    }
    if (trimmed.includes('>')) {
      const parts = trimmed.split('>').map((x) => x.trim()).filter(Boolean);
      let cur = el;
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (!cur || !matchesSimpleSelector(cur, parts[i])) return false;
        cur = cur.parentNode;
      }
      return true;
    }
    const parts = trimmed.match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) || [trimmed];
    if (parts.length > 1) {
      if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
      let cur = el.parentNode;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        while (cur && !matchesSimpleSelector(cur, parts[i])) cur = cur.parentNode;
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    }
    let rest = trimmed;
    const attrMatches = [];
    rest = rest.replace(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, k, v1, v2, v3) => {
      attrMatches.push([k.trim(), v1 ?? v2 ?? v3]);
      return '';
    });
    const idMatches = [];
    rest = rest.replace(/#([A-Za-z0-9_-]+)/g, (_, idVal) => {
      idMatches.push(idVal);
      return '';
    });
    const clsMatches = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      clsMatches.push(cls);
      return '';
    });
    const tag = rest.trim().toUpperCase();
    if (tag && el.tagName !== tag) return false;
    for (const idVal of idMatches) if (el.id !== idVal) return false;
    for (const cls of clsMatches) if (!el.classList.contains(cls)) return false;
    for (const [k, v] of attrMatches) {
      if (!el.hasAttribute(k)) return false;
      if (v !== undefined && el.getAttribute(k) !== v) return false;
    }
    return true;
  }

  class MiniElement {
    constructor(tagName = 'DIV', ownerDoc = null, namespaceURI = '') {
      this.nodeType = 1;
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.nodeName = this.tagName;
      const lowerTag = String(tagName || 'div').toLowerCase();
      this.namespaceURI = namespaceURI || (SVG_TAGS.has(lowerTag) ? SVG_NS : HTML_NS);
      this._ownerDoc = ownerDoc;
      this._id = '';
      this._className = '';
      this.classList = new MiniClassList(this);
      this._attrs = new Map();
      this._attrsView = makeNamedNodeMapView(this._attrs);
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            return this._attrs.get(attrKey);
          },
          set: (_t, prop, val) => {
            if (typeof prop !== 'string') return true;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this._attrs.set(attrKey, String(val));
            return true;
          },
          deleteProperty: (_t, prop) => {
            if (typeof prop !== 'string') return true;
            const attrKey = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
            this._attrs.delete(attrKey);
            return true;
          },
        },
      );
      this._children = [];
      this._childrenView = makeHtmlCollectionView(this._children);
      this.parentNode = null;
      this._textContent = '';
      this._value = '';
      this._selectedIndex = 0;
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.open = false;
      this.style = {};
      this.title = '';
      this.scrollTop = 0;
      this.scrollHeight = 400;
      this.clientHeight = 200;
      this.offsetWidth = 100;
      this._listeners = [];
      this._lastRawHtml = '';
    }
    get children() { return this._childrenView; }
    get childNodes() { return this._childrenView; }
    get attributes() { return this._attrsView; }
    get id() { return this._id; }
    set id(v) {
      const next = String(v || '');
      if (this._id && this._id !== next && elementsById.get(this._id) === this) {
        elementsById.delete(this._id);
      }
      this._id = next;
      if (next) {
        this._attrs.set('id', next);
        elementsById.set(next, this);
      } else {
        this._attrs.delete('id');
      }
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get className() { return this._className; }
    set className(v) {
      this._className = String(v || '');
      this.classList._syncFromString(this._className);
      if (this._className) this._attrs.set('class', this._className);
      else this._attrs.delete('class');
    }
    get value() {
      if (this.tagName === 'SELECT' && !this._value && this.options.length > 0) {
        return this.options[this._selectedIndex]?.value ?? this.options[0].value ?? '';
      }
      return this._value;
    }
    set value(v) {
      this._value = String(v ?? '');
      if (this.tagName === 'SELECT') {
        const idx = this.options.findIndex((o) => o.value === this._value);
        if (idx >= 0) this._selectedIndex = idx;
      }
    }
    get options() { return this.querySelectorAll('option'); }
    get textContent() {
      if (this._children.length === 0) return this._textContent;
      const parts = [];
      if (this._textContent) parts.push(this._textContent);
      for (const ch of this._children) {
        const sub = ch.textContent;
        if (sub) parts.push(sub);
      }
      return parts.join('');
    }
    set textContent(v) {
      this._children.length = 0;
      this._textContent = String(v ?? '');
      this._lastRawHtml = '';
    }
    get innerHTML() {
      if (this._children.length === 0) {
        return (
          this._lastRawHtml ||
          String(this._textContent || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
        );
      }
      return this._lastRawHtml || this._children.map((c) => c.outerHTML).join('');
    }
    set innerHTML(v) {
      const html = String(v ?? '');
      this._lastRawHtml = html;
      this._children.length = 0;
      this._textContent = '';
      if (!html) return;
      if (typeof parseFragment === 'function') {
        const nodes = [...parseFragment(html, this._ownerDoc)];
        for (const n of nodes) this.appendChild(n);
      }
    }
    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrParts = [];
      for (const [k, val] of this._attrs.entries()) {
        attrParts.push(val === '' ? k : `${k}="${String(val).replace(/"/g, '&quot;')}"`);
      }
      const openTag = attrParts.length ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
      if (VOID_TAGS.has(tag)) return openTag;
      return `${openTag}${this.innerHTML}</${tag}>`;
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v ?? '');
      if (key === 'id') {
        this.id = val;
        return;
      }
      if (key === 'class') {
        this._className = val;
        this.classList._syncFromString(val);
      }
      if (key === 'hidden') this.hidden = true;
      if (key === 'disabled') this.disabled = true;
      if (key === 'value') this._value = val;
      this._attrs.set(key, val);
    }
    removeAttribute(k) {
      const key = String(k);
      if (key === 'id') {
        this.id = '';
        return;
      }
      if (key === 'class') {
        this._className = '';
        this.classList._syncFromString('');
      }
      if (key === 'hidden') this.hidden = false;
      if (key === 'disabled') this.disabled = false;
      this._attrs.delete(key);
    }
    getAttribute(k) {
      const key = String(k);
      return this._attrs.has(key) ? this._attrs.get(key) : null;
    }
    hasAttribute(k) { return this._attrs.has(String(k)); }
    appendChild(node) {
      if (!node) return node;
      if (node.parentNode && typeof node.parentNode._removeChild === 'function') {
        node.parentNode._removeChild(node);
      }
      node.parentNode = this;
      this._children.push(node);
      return node;
    }
    _removeChild(node) {
      const idx = this._children.indexOf(node);
      if (idx >= 0) {
        this._children.splice(idx, 1);
        node.parentNode = null;
      }
    }
    remove() {
      if (this.parentNode && typeof this.parentNode._removeChild === 'function') {
        this.parentNode._removeChild(this);
      }
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setSelectionRange() {}
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const ch of node._children || []) {
          if (matchesSimpleSelector(ch, selector)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    addEventListener(type, fn, capture = false) {
      this._listeners.push({ type, fn, capture: Boolean(capture) });
    }
    removeEventListener(type, fn, capture = false) {
      const cap = Boolean(capture);
      this._listeners = this._listeners.filter(
        (item) => !(item.type === type && item.fn === fn && Boolean(item.capture) === cap),
      );
    }
    dispatchEvent(evOrType) {
      const ev = typeof evOrType === 'string' ? { type: evOrType } : { ...evOrType };
      const type = ev.type;
      ev.target = ev.target || this;
      let stopped = false;
      ev.stopPropagation = () => { stopped = true; };
      ev.preventDefault = () => {};
      const chain = [];
      let cur = this;
      while (cur && cur.nodeType === 1) {
        chain.unshift(cur);
        cur = cur.parentNode;
      }
      for (const node of chain) {
        if (stopped) break;
        ev.currentTarget = node;
        for (const item of node._listeners) {
          if (item.type === type && item.capture) item.fn(ev);
          if (stopped) break;
        }
      }
      const bubbles = type === 'toggle' ? false : ev.bubbles !== false;
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        if (stopped) break;
        if (!bubbles && i < chain.length - 1) break;
        const node = chain[i];
        ev.currentTarget = node;
        for (const item of node._listeners) {
          if (item.type === type && !item.capture) item.fn(ev);
          if (stopped) break;
        }
      }
      if (!stopped && bubbles && this._ownerDoc && Array.isArray(this._ownerDoc._docListeners)) {
        for (const item of this._ownerDoc._docListeners) {
          if (item.type === type) item.fn(ev);
          if (stopped) break;
        }
      }
    }
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', bubbles: true });
    }
    focus() { if (this._ownerDoc) this._ownerDoc.activeElement = this; }
    blur() {
      if (this._ownerDoc && this._ownerDoc.activeElement === this) {
        this._ownerDoc.activeElement = null;
      }
    }
    scrollIntoView() {}
  }

  parseFragment = function parseFragmentImpl(html, ownerDoc) {
    const root = new MiniElement('DIV', ownerDoc, HTML_NS);
    const stack = [root];
    const tokenRe = /<(\/?)([A-Za-z0-9-]+)((?:\s+[^>]*?)?)\s*(\/?)>/g;
    let lastIdx = 0;
    let m;
    while ((m = tokenRe.exec(html))) {
      const textBefore = html.slice(lastIdx, m.index);
      if (textBefore) {
        const parent = stack[stack.length - 1];
        if (parent && parent.nodeType === 1 && parent._children.length === 0) {
          parent._textContent += decodeEntities(textBefore);
        }
      }
      lastIdx = m.index + m[0].length;
      const isClose = m[1] === '/';
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || '';
      const selfClose = m[4] === '/' || VOID_TAGS.has(tag);
      if (isClose) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tagName === tag.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const parentNs = stack[stack.length - 1]?.namespaceURI || HTML_NS;
      const elNs = tag === 'svg' ? SVG_NS : SVG_TAGS.has(tag) ? SVG_NS : parentNs === SVG_NS ? SVG_NS : HTML_NS;
      const el = new MiniElement(tag, ownerDoc, elNs);
      const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs))) {
        el.setAttribute(am[1], am[2] !== undefined ? decodeEntities(am[2]) : '');
      }
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
    const tailText = html.slice(lastIdx);
    if (tailText) {
      const parent = stack[stack.length - 1];
      if (parent && parent.nodeType === 1 && parent._children.length === 0) {
        parent._textContent += decodeEntities(tailText);
      }
    }
    return root._children;
  };

  const bodyEl = new MiniElement('BODY', null, HTML_NS);
  const docEl = new MiniElement('HTML', null, HTML_NS);
  docEl.lang = initialLocale;

  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: docEl,
    body: bodyEl,
    _docListeners: [],
    createElement: (tag) => new MiniElement(tag, doc, HTML_NS),
    createElementNS: (ns, tag) => new MiniElement(tag, doc, ns || HTML_NS),
    createDocumentFragment: () => {
      const frag = new MiniElement('FRAGMENT', doc, HTML_NS);
      frag.nodeType = 11;
      return frag;
    },
    getElementById: (id) => (id ? bodyEl.querySelector(`#${id}`) || null : null),
    querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
    querySelector: (sel) => bodyEl.querySelector(sel),
    addEventListener: (type, fn, cap = false) => doc._docListeners.push({ type, fn, capture: Boolean(cap) }),
    removeEventListener: (type, fn, cap = false) => {
      const capFlag = Boolean(cap);
      doc._docListeners = doc._docListeners.filter(
        (item) => !(item.type === type && item.fn === fn && Boolean(item.capture) === capFlag),
      );
    },
    dispatchEvent: (evOrType) => {
      const ev = typeof evOrType === 'string' ? { type: evOrType } : { ...evOrType };
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      for (const item of doc._docListeners) {
        if (item.type === ev.type) item.fn(ev);
      }
    },
  };
  bodyEl._ownerDoc = doc;
  docEl._ownerDoc = doc;

  if (initialHtml) {
    const bodyMatch = initialHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
      bodyEl.innerHTML = bodyMatch[1];
      const registerIds = (node) => {
        for (const ch of node._children || []) {
          if (ch.id) elementsById.set(ch.id, ch);
          registerIds(ch);
        }
      };
      registerIds(bodyEl);
    }
  }
  return { doc, docEl };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function bootConflictDiffUiSandbox({ onFetch, workspaceUris = ['/repo-cd'], initialLocale = 'en' } = {}) {
  const htmlSrc = readLf(HTML_PATH);
  const appSrc = readLf(APP_JS_PATH);
  const { doc } = createConflictDiffDom({ initialLocale, initialHtml: htmlSrc });

  const activeIntervals = new Map();
  let nextIntervalId = 1;
  const winListeners = new Map();
  const fetchCalls = [];
  const nativeDialogs = [];

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_TEST_CONFLICT_DIFF = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    openTaskDossierDrawer,\n` +
      `    closeTaskDossierDrawer,\n` +
      `    loadTaskDossier,\n` +
      `    renderTaskDossierBgBar,\n` +
      `    computeDossierLineDiff,\n` +
      `    computeDossierLineDiffCore,\n` +
      `    buildDossierDiffModel,\n` +
      `    applyLocale,\n` +
      `    resetScopeOnWorkspaceChange,\n` +
      `    getState: () => ({\n` +
      `      openDossierTaskKey,\n` +
      `      dossierBgDiffExpanded,\n` +
      `      dossierBgDiffViewMode,\n` +
      `      dossierBgDiffTaskKey,\n` +
      `      dossierBgDiffCandidateSha,\n` +
      `      dossierBgDiffExpandedSet: [...dossierBgDiffExpandedSet],\n` +
      `      dossierData,\n` +
      `      activeModalCtx,\n` +
      `      dossierToastText: dossierToastState.text,\n` +
      `    }),\n` +
      `  };\n})();\n`,
  );

  const storageMap = new Map();
  const localStorageObj = {
    getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
    setItem: (k, v) => storageMap.set(String(k), String(v)),
    removeItem: (k) => storageMap.delete(String(k)),
  };

  const fetchImpl = async (rawUrl, init = {}) => {
    const url = String(rawUrl || '');
    const method = String(init?.method || 'GET').toUpperCase();
    let body = null;
    if (typeof init?.body === 'string' && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    fetchCalls.push({ url, method, body });
    const res = await onFetch({ url, method, body, init });
    const payload = res?.json ?? res ?? { ok: true };
    const status = res?.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  };

  const windowObj = {
    location: { search: '' },
    innerWidth: 480,
    innerHeight: 760,
    localStorage: localStorageObj,
    alert: (m) => nativeDialogs.push({ type: 'alert', m }),
    confirm: (m) => { nativeDialogs.push({ type: 'confirm', m }); return true; },
    prompt: (m) => { nativeDialogs.push({ type: 'prompt', m }); return ''; },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    sidecar: {
      conversationId: 'conv-coord-cd',
      getWorkspaceUris: async () => workspaceUris,
      onWorkspaceChange: () => {},
      fetch: fetchImpl,
      ui: { toggleAuxPane: () => {} },
    },
  };

  const sandbox = {
    window: windowObj,
    document: doc,
    location: windowObj.location,
    localStorage: localStorageObj,
    navigator: { clipboard: { writeText: async () => {} } },
    getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', backgroundColor: 'rgb(19, 20, 22)' }),
    fetch: fetchImpl,
    AbortController,
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    Date,
    URL,
    URLSearchParams,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Int32Array,
    Error,
    Promise,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    setInterval: (fn, ms) => {
      const id = nextIntervalId++;
      activeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => {
      activeIntervals.delete(id);
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const api = sandbox.__PT_TEST_CONFLICT_DIFF;
  await api.startPromise;
  await flushMicrotasks(8);

  return {
    api,
    doc,
    fetchCalls,
    nativeDialogs,
    cleanup() {
      for (const id of [...activeIntervals.keys()]) activeIntervals.delete(id);
    },
  };
}

test('Static hygiene: trilingual I18N symmetry, theme.css 19 infinite / 0 transition:all / 0 bare --pt-surface, zero U+00B7 & triangles', () => {
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(selfSrc.includes('\r'), false, 'Test file must use pure LF');
  assert.equal(selfSrc.includes('\u00b7'), false, 'Test file must contain zero U+00B7');
  assert.equal(UNICODE_TRIANGLE_RE.test(selfSrc), false, 'Test file must contain zero Unicode triangles');

  const appSrc = readLf(APP_JS_PATH);
  const cssRaw = readLf(CSS_PATH);
  const cssNoComments = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
  const tasksSrc = readLf(join(WORKTREE_ROOT, 'lib', 'tasks.mjs'));

  new vm.Script(appSrc);
  assert.equal(appSrc.includes('\u00b7'), false, 'app.js must contain zero U+00B7');
  assert.equal(UNICODE_TRIANGLE_RE.test(appSrc), false, 'app.js must contain zero Unicode triangles');
  assert.equal(cssRaw.includes('\u00b7'), false, 'theme.css must contain zero U+00B7');
  assert.equal(UNICODE_TRIANGLE_RE.test(cssRaw), false, 'theme.css must contain zero Unicode triangles');
  assert.equal(tasksSrc.includes('\u00b7'), false, 'lib/tasks.mjs must contain zero U+00B7');

  const infMatches = cssNoComments.match(/\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `Expected strictly 19 non-comment infinite rules, got ${infMatches.length}`);
  assert.equal(/transition\s*:\s*[^;]*\ball\b/i.test(cssNoComments), false, 'theme.css must have zero transition: all');
  assert.equal(/--pt-surface\b(?!-)/.test(cssNoComments), false, 'theme.css must have zero bare --pt-surface');
  assert.match(cssNoComments, /button\.row-act\.pt-dossier-bg-diff-toggle:active\s*\{\s*transform:\s*none;\s*\}/);

  for (const themePrefix of [
    '.pt-dossier-bg-diff-panel',
    ':root[data-theme="light"] .pt-dossier-bg-diff-panel',
    ':root[data-status-tint="off"] .pt-dossier-bg-diff-note',
    ':root[data-theme="light"][data-status-tint="off"] .pt-dossier-bg-diff-note',
  ]) {
    assert.ok(cssNoComments.includes(themePrefix), `Missing 4-state CSS rule: ${themePrefix}`);
  }

  // Trilingual I18N symmetry check without hardcoding total key count
  const i18nStart = appSrc.indexOf('  const I18N = {');
  const i18nEnd = appSrc.indexOf('\n  let curLocale =', i18nStart);
  assert.ok(i18nStart >= 0 && i18nEnd > i18nStart);
  const i18nCtx = {};
  vm.runInNewContext(`${appSrc.slice(i18nStart, i18nEnd)}\nthis.I18N = I18N;`, i18nCtx);
  const enKeys = Object.keys(i18nCtx.I18N.en).sort();
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nCtx.I18N['zh-TW']).sort(), enKeys);
  for (const k of [
    'dossierBgDiffShowBtn',
    'dossierBgDiffHideBtn',
    'dossierBgDiffTabDiff',
    'dossierBgDiffTabPreview',
    'dossierBgDiffCompareLabel',
    'dossierBgDiffManualCompareLabel',
    'dossierBgDiffStatsAria',
    'dossierBgDiffSameBadge',
    'dossierBgDiffNoDiffText',
    'dossierBgDiffLinearNote',
    'dossierBgDiffPanelAria',
  ]) {
    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      const val = i18nCtx.I18N[loc][k];
      assert.ok(val, `Missing I18N.${loc}.${k}`);
      const rendered = typeof val === 'function' ? val(3, 1) : val;
      assert.equal(String(rendered).includes('\u00b7'), false);
    }
  }
});

test('Backend & Sidecar HTTP: conflict draft staging, zero extra_json bloat, read fallback (thr-473), checksum guard, lifecycle cleanup, expectedCandidateSha256 409 & zero full-snapshot I/O', async (t) => {
  const { tempRoot, geminiDir, appDataDir, stateDir } = createTempEnv(t, 'pt-cd-backend-');
  const repoDir = join(tempRoot, 'repo-cd-be');
  initGitRepo(repoDir);

  const ls = await startMockLs(t);
  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-cd-csrf';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  const coordConvId = 'conv-coord-cd';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConvId, title: '主控' });
  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    title: '冲突 Diff 后端验证任务',
  });
  const taskId = created.task.localId;
  const taskKey = created.task.taskKey;
  const scopeKey = created.scopeKey;

  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });

  const db = openStoreDb();
  const dossierPath = join(repoDir, '.agents', 'tasks', `${taskId}.md`);
  const sidecar = await startSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    lsAddress: ls.address,
  });

  // 1. Conflict via blocked/broken hash chain -> stages draft file on disk, zero full markdown in tasks.extra_json
  const run1 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      taskId,
      engine: 'antigravity',
    },
  });
  assert.equal(run1.json.ok, true);
  const sideConv1 = run1.json.backgroundRefresh.conversationId;
  const sideTid1 = run1.json.backgroundRefresh.threadId;

  const manualDiskV1 = `# [${taskId}] 磁盘手工版本 V1\n\n## 背景与目标\n磁盘手工改动内容。\n\n## 当前待办与路线图\n- [ ] 手工保留项\n`;
  writeFileSync(dossierPath, manualDiskV1, 'utf8');
  const manualShaV1 = computeDossierContentSha256(manualDiskV1);

  const longTailMarker = 'LONG_BODY_TAIL_MARKER_DO_NOT_STORE_IN_SQLITE';
  const candidateMd1 = `# [${taskId}] 后台整理候选 V1\n\n## 背景与目标\n自动汇总候选内容（完整长文本）。\n\n## 解决方案\n${'高质量异步汇总详细分析段落。'.repeat(40)}\n${longTailMarker}\n\n## 当前待办与路线图\n- [x] 自动完成项\n- [ ] 待确认项\n`;
  const candidateSha1 = computeDossierContentSha256(candidateMd1);

  writeTranscriptLogs(appDataDir, sideConv1, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-10T01:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-10T01:00:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candidateMd1}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[sideConv1].state.runState = 'RUN_STATE_IDLE';

  const conflictGet1 = await sidecar.request(
    `/api/task_dossier?taskId=${encodeURIComponent(taskId)}&workspacePath=${encodeURIComponent(repoDir)}`,
  );
  assert.equal(conflictGet1.json.ok, true);
  assert.equal(conflictGet1.json.backgroundRefresh.status, 'conflict');
  assert.equal(conflictGet1.json.backgroundRefresh.hasCandidate, true);
  assert.equal(conflictGet1.json.backgroundRefresh.candidateSha256, candidateSha1);
  assert.equal(conflictGet1.json.backgroundRefresh.candidateContent, candidateMd1);
  assert.equal(conflictGet1.json.backgroundRefresh.currentSha256, manualShaV1);

  // Verify draft file exists on disk AND tasks.extra_json does NOT store full candidate markdown
  const curTaskRow = queryTasksByKeys(db, [taskKey])[taskKey];
  const draftInfo1 = resolveTaskDossierDraftPath({
    stateDir,
    scopeKey,
    task: curTaskRow,
    candidateSha256: candidateSha1,
  });
  assert.equal(existsSync(draftInfo1.absPath), true, 'Conflict branch must stage draft markdown file');
  const readDraft1 = readTaskDossierPendingDraft({
    stateDir,
    scopeKey,
    task: curTaskRow,
    expectedCandidateSha256: candidateSha1,
  });
  assert.equal(readDraft1.valid, true);
  assert.equal(readDraft1.content, candidateMd1);
  const rawExtraRow = db.prepare('SELECT extra_json FROM tasks WHERE task_key = ?').get(taskKey);
  assert.ok(rawExtraRow?.extra_json);
  assert.equal(rawExtraRow.extra_json.includes(longTailMarker), false);
  assert.equal('candidateContent' in (curTaskRow.lastDossierRefresh || {}), false);

  // 2. Historical conflict read-only fallback (thr-473): delete draft file, GET returns candidateContent via sideThread without recreating draft & zero full-snapshot I/O
  rmSync(draftInfo1.absPath, { force: true });
  assert.equal(existsSync(draftInfo1.absPath), false);

  resetDbPerfStats();
  const perf0 = getDbPerfStats();
  const legacyGet = await getTaskDossierForScope({
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
  });
  const perf1 = getDbPerfStats();
  assert.equal(perf1.dbFullSnapshotReads - perf0.dbFullSnapshotReads, 0);
  assert.equal(perf1.dbFullSnapshotWrites - perf0.dbFullSnapshotWrites, 0);
  assert.equal(legacyGet.backgroundRefresh.status, 'conflict');
  assert.equal(legacyGet.backgroundRefresh.candidateContent, candidateMd1);
  assert.equal(existsSync(draftInfo1.absPath), false, 'Read fallback must not mutate disk');

  // Also test HTTP GET fallback when draft is absent
  const legacyHttpGet = await sidecar.request(
    `/api/task_dossier?taskId=${encodeURIComponent(taskId)}&workspacePath=${encodeURIComponent(repoDir)}`,
  );
  assert.equal(legacyHttpGet.json.backgroundRefresh.candidateContent, candidateMd1);

  // 3. Tampered draft file (sha256 mismatch) -> candidateContent omitted fail-closed (no transcript bypass)
  mkdirSync(draftInfo1.scopeDirAbs, { recursive: true });
  writeFileSync(draftInfo1.absPath, '# Tampered Draft\n', 'utf8');
  const tamperedGet = await sidecar.request(
    `/api/task_dossier?taskId=${encodeURIComponent(taskId)}&workspacePath=${encodeURIComponent(repoDir)}`,
  );
  assert.equal(tamperedGet.json.backgroundRefresh.status, 'conflict');
  assert.equal('candidateContent' in tamperedGet.json.backgroundRefresh, false);
  rmSync(draftInfo1.absPath, { force: true });

  // 4. Over 256KB candidate omitted gracefully without crash
  const hugeBody = `${'# Big\n'}${'x'.repeat(260 * 1024)}\n`;
  const hugeSha = computeDossierContentSha256(hugeBody);
  writeTranscriptLogs(appDataDir, sideConv1, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-10T01:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-10T01:00:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${hugeBody}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  updateTaskLastDossierRefreshInDb(db, taskKey, (cur) => ({ ...cur, candidateSha256: hugeSha }));
  const hugeGet = await sidecar.request(
    `/api/task_dossier?taskId=${encodeURIComponent(taskId)}&workspacePath=${encodeURIComponent(repoDir)}`,
  );
  assert.equal('candidateContent' in hugeGet.json.backgroundRefresh, false);

  // Restore valid transcript + SHA, stage via draft again, and verify expectedCandidateSha256 409 + draft-first apply + cleanup
  writeTranscriptLogs(appDataDir, sideConv1, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-10T01:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-10T01:00:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candidateMd1}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  updateTaskLastDossierRefreshInDb(db, taskKey, (cur) => ({ ...cur, candidateSha256: candidateSha1 }));
  updateThreadFieldsOptimistic(db, sideTid1, { dossierCandidateSha256: candidateSha1 });

  // Stale expectedCandidateSha256 -> HTTP 409 dossier_conflict with dossier/task/backgroundRefresh
  const staleCandRes = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_background_refresh',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      taskId,
      threadId: sideTid1,
      forceOverwrite: true,
      expectedCurrentSha256: manualShaV1,
      expectedCandidateSha256: '0'.repeat(64),
    },
  });
  assert.equal(staleCandRes.status, 409);
  assert.equal(staleCandRes.json.errorCode, 'dossier_conflict');
  assert.equal(staleCandRes.json.conflictReason, 'candidate_mismatch');
  assert.ok(staleCandRes.json.dossier);
  assert.ok(staleCandRes.json.task);
  assert.equal(staleCandRes.json.backgroundRefresh.candidateContent, candidateMd1);

  // Write valid draft and remove transcript to prove apply_background_refresh prefers draft before transcript!
  const conflictApplyRes = resolveAndApplyBackgroundDossierCandidate({
    db,
    task: queryTasksByKeys(db, [taskKey])[taskKey],
    baseDir: repoDir,
    scopeKey,
    stateDir,
    candidateContent: candidateMd1,
    expectedBaseSha256: 'a'.repeat(64),
    requireReview: false,
    threadId: sideTid1,
  });
  assert.equal(conflictApplyRes.status, 'conflict');
  assert.equal(existsSync(draftInfo1.absPath), true);
  rmSync(join(appDataDir, 'brain', sideConv1), { recursive: true, force: true });

  resetDbPerfStats();
  const perfApply0 = getDbPerfStats();
  const applyOk = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_background_refresh',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      taskId,
      threadId: sideTid1,
      forceOverwrite: true,
      expectedCurrentSha256: manualShaV1,
      expectedCandidateSha256: candidateSha1,
    },
  });
  const perfApply1 = getDbPerfStats();
  assert.equal(perfApply1.dbFullSnapshotReads - perfApply0.dbFullSnapshotReads, 0);
  assert.equal(perfApply1.dbFullSnapshotWrites - perfApply0.dbFullSnapshotWrites, 0);
  assert.equal(applyOk.status, 200);
  assert.equal(applyOk.json.ok, true);
  assert.equal(applyOk.json.backgroundRefresh.status, 'applied');
  assert.equal(readFileSync(dossierPath, 'utf8'), candidateMd1);
  assert.equal(existsSync(draftInfo1.absPath), false, 'apply_background_refresh must clean up conflict draft');

  // 5. timeline_sync unclosed code fence conflict branch + dismiss cleanup
  const baseBeforeFence = readFileSync(dossierPath, 'utf8');
  const baseShaBeforeFence = computeDossierContentSha256(baseBeforeFence);
  const taskBeforeFence = queryTasksByKeys(db, [taskKey])[taskKey];
  const baseSeqBeforeFence = Array.isArray(taskBeforeFence?.dossierWriteLedger)
    ? taskBeforeFence.dossierWriteLedger.reduce((acc, item) => Math.max(acc, Number(item.seq) || 0), 0)
    : 0;
  // Simulate Layer 1 write during running
  await manageTasks({
    action: 'attach_doc',
    workspacePath: repoDir,
    coordinatorId: coordConvId,
    taskId,
    docKind: 'doc',
    target: 'README.md',
  });
  const badFenceCand = `# [${taskId}] 围栏冲突候选\n\n## 背景与目标\n正文内容。\n\n\`\`\`markdown\nunclosed fence sample\n`;
  const badFenceSha = computeDossierContentSha256(badFenceCand);
  const fenceRes = resolveAndApplyBackgroundDossierCandidate({
    db,
    task: queryTasksByKeys(db, [taskKey])[taskKey],
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir,
    candidateContent: badFenceCand,
    expectedBaseSha256: baseShaBeforeFence,
    baseLedgerSeq: baseSeqBeforeFence,
    requireReview: false,
    threadId: sideTid1,
  });
  assert.equal(fenceRes.status, 'conflict');
  assert.equal(fenceRes.conflict, true);
  assert.equal(fenceRes.conflictSource, 'timeline_sync');
  updateTaskLastDossierRefreshInDb(db, taskKey, {
    status: 'conflict',
    threadId: sideTid1,
    localId: 'thr-fence',
    triggerSource: 'auto',
    baseSha256: baseShaBeforeFence,
    currentSha256: fenceRes.currentSha256,
    conflictSource: fenceRes.conflictSource,
    hasCandidate: true,
    candidateBytes: fenceRes.candidateBytes,
    candidatePreview: fenceRes.candidatePreview,
    candidateSha256: fenceRes.candidateSha256,
    dismissedAt: '',
  });

  const fenceGet = await sidecar.request(
    `/api/task_dossier?taskId=${encodeURIComponent(taskId)}&workspacePath=${encodeURIComponent(repoDir)}`,
  );
  assert.equal(fenceGet.json.backgroundRefresh.status, 'conflict');
  assert.equal(fenceGet.json.backgroundRefresh.conflictSource, 'timeline_sync');
  assert.equal(fenceGet.json.backgroundRefresh.candidateContent, badFenceCand);
  const draftInfo2 = resolveTaskDossierDraftPath({
    stateDir,
    scopeKey,
    task: curTaskRow,
    candidateSha256: badFenceSha,
  });
  assert.equal(existsSync(draftInfo2.absPath), true, 'timeline_sync conflict must stage draft file');

  // Dismiss cleans up conflict draft file
  const dismissRes = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'dismiss_background_refresh',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      taskId,
    },
  });
  assert.equal(dismissRes.json.ok, true);
  assert.equal(dismissRes.json.backgroundRefresh, null);
  assert.equal(existsSync(draftInfo2.absPath), false, 'dismiss_background_refresh must clean up conflict draft');

  // 6. Starting a new refresh_background overwriting an existing conflict cleans up old conflict draft
  const draftDirInfo = resolveTaskDossierDraftDir({ stateDir, scopeKey, task: curTaskRow });
  const run3 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      taskId,
      engine: 'antigravity',
    },
  });
  const sideConv3 = run3.json.backgroundRefresh.conversationId;
  writeFileSync(dossierPath, `${manualDiskV1}<!-- manual -->\n`, 'utf8');
  const cand3 = `# [${taskId}] 覆盖前旧冲突\n\n## 背景与目标\n待清理旧冲突。\n`;
  const candSha3 = computeDossierContentSha256(cand3);
  writeTranscriptLogs(appDataDir, sideConv3, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-10T03:00:00Z', content: 'p' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-10T03:00:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${cand3}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[sideConv3].state.runState = 'RUN_STATE_IDLE';
  await sidecar.request(
    `/api/task_dossier?taskId=${encodeURIComponent(taskId)}&workspacePath=${encodeURIComponent(repoDir)}`,
  );
  const draftInfo3 = resolveTaskDossierDraftPath({
    stateDir,
    scopeKey,
    task: curTaskRow,
    candidateSha256: candSha3,
  });
  assert.equal(existsSync(draftInfo3.absPath), true);

  const run4 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoDir,
      coordinatorId: coordConvId,
      taskId,
      engine: 'antigravity',
    },
  });
  assert.equal(run4.json.backgroundRefresh.status, 'running');
  assert.equal(existsSync(draftInfo3.absPath), false, 'New refresh must clean up superseded conflict draft');
  assert.deepEqual(
    readdirSync(draftDirInfo.scopeDirAbs).filter((f) => f.startsWith(`${taskId}.`)),
    [],
  );

  // 7. Non-fatal draft staging degradation: unsafe draft root file does NOT block conflict return
  const badDraftRes = resolveAndApplyBackgroundDossierCandidate({
    db,
    task: { ...curTaskRow, localId: '../invalid-id' },
    baseDir: repoDir,
    scopeKey,
    stateDir,
    candidateContent: '# Safe Conflict Fallback\n',
    expectedBaseSha256: 'b'.repeat(64),
    requireReview: false,
  });
  assert.equal(badDraftRes.status, 'conflict');
  assert.equal(badDraftRes.conflict, true);

  // Suppress unused warning on probeTaskDossierRefreshThread import by verifying non-existent probe
  const missProbe = await probeTaskDossierRefreshThread('pt-nonexistent');
  assert.equal(missProbe.exists, false);
});

test('Frontend VM & real slice: conflict Diff toggle, +N/-M stats, Diff/Preview tabs, XSS escape, linear degradation, no-diff hint, legacy fallback, task/scope reset, and expectedCandidateSha256', async (t) => {
  // 1. Standalone slice compatibility (verifying renderTaskDossierBgBar works even when diff helpers/globals are omitted)
  const appSrc = readLf(APP_JS_PATH);
  const { doc: sliceDoc } = createConflictDiffDom({
    initialHtml: '<body><div id="dossier-bg-refresh-bar" hidden></div></body>',
  });
  const sliceSrc = [
    extractBalancedFn(appSrc, 'renderDossierTriggerSourcePillHtml'),
    extractBalancedFn(appSrc, 'renderTaskDossierBgBar'),
  ].join('\n');
  const sliceCtx = {
    document: sliceDoc,
    String,
    Number,
    Boolean,
    Array,
    Object,
    JSON,
    Math,
    Set,
  };
  vm.runInNewContext(
    `
    let curLocale = 'en';
    const L = () => ({
      dossierBgSrcAutoPill: 'Auto',
      dossierBgSrcCoordPill: 'Coordinator',
      dossierBgSrcManualPill: 'Manual',
      dossierBgConflictText: () => 'Conflict detected',
      dossierBgAutoConflictText: () => 'Auto conflict detected',
      dossierBgViewOutputBtn: 'View Output',
      dossierBgApplyBtn: 'Apply Overwrite',
      dossierBgDismissBtn: 'Dismiss',
      dossierActionFailed: 'Failed',
    });
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let openDossierTaskKey = 'tsk-001';
    let lastDossierBgBarSig = '';
    let dossierActionBusy = false;
    const getActiveDossierBgRefresh = () => ({
      status: 'conflict',
      threadId: 'th-1',
      localId: 'thr-011',
      candidatePreview: 'Fallback preview',
      candidateContent: '# Full content',
      hasCandidate: true,
    });
    ${sliceSrc}
    this.renderTaskDossierBgBar = renderTaskDossierBgBar;
    `,
    sliceCtx,
  );
  sliceCtx.renderTaskDossierBgBar();
  const sliceBar = sliceDoc.getElementById('dossier-bg-refresh-bar');
  assert.equal(sliceBar.hidden, false);
  assert.ok(sliceBar.textContent.includes('Fallback preview'));

  // 2. Full sandbox UI integration
  let curRepo = '/repo-cd';
  let curDossierA = [
    '# [tsk-001] Alpha',
    '',
    '## 背景与目标',
    '保留前缀行 1',
    '保留前缀行 2',
    '保留前缀行 3',
    '保留前缀行 4',
    '保留前缀行 5',
    '保留前缀行 6',
    '旧版磁盘行 <img src=x onerror=alert(1)>',
    '公共尾部行',
    '',
  ].join('\n');
  let curShaA = 'sha-disk-a1';
  const candMdA = [
    '# [tsk-001] Alpha',
    '',
    '## 背景与目标',
    '保留前缀行 1',
    '保留前缀行 2',
    '保留前缀行 3',
    '保留前缀行 4',
    '保留前缀行 5',
    '保留前缀行 6',
    '候选新增行 <script>alert(1)</script>',
    '第二新增行',
    '公共尾部行',
    '',
  ].join('\n');
  const candShaA = 'a'.repeat(64);
  let bgRefreshA = {
    status: 'conflict',
    triggerSource: 'auto',
    autoReason: 'thread_completed',
    conflictSource: 'external_manual',
    threadId: 'pt-cd-1',
    localId: 'thr-473',
    currentSha256: curShaA,
    candidateSha256: candShaA,
    hasCandidate: true,
    candidatePreview: 'Truncated preview snippet...',
    candidateContent: candMdA,
  };
  let bgRefreshB = {
    status: 'conflict',
    triggerSource: 'manual',
    conflictSource: 'external_manual',
    threadId: 'pt-cd-2',
    localId: 'thr-474',
    currentSha256: 'sha-disk-b1',
    candidateSha256: 'b'.repeat(64),
    hasCandidate: true,
    candidatePreview: 'Same content preview',
    candidateContent: '# [tsk-002] Beta\nSame content\n',
  };
  const postedActions = [];

  const env = await bootConflictDiffUiSandbox({
    workspaceUris: ['/repo-cd'],
    onFetch: async ({ url, body }) => {
      const serverInfo = {
        apiRevision: 41,
        capabilities: [
          'compact_state_payload',
          'coordinator_tasks',
          'coordinator_task_dossier',
          'task_dossier_background_refresh',
        ],
      };
      if (url.startsWith('/api/state')) {
        return {
          json: {
            ok: true,
            locale: 'en',
            scopeKey: curRepo,
            projectId: 'proj-cd',
            workspacePath: curRepo,
            coordinator: { conversationId: 'conv-coord-cd', title: '[Coordinator]' },
            tasks: [
              { taskKey: 'tsk-001', localId: 'tsk-001', title: 'Alpha', status: 'active' },
              { taskKey: 'tsk-002', localId: 'tsk-002', title: 'Beta', status: 'active' },
            ],
            threads: [],
            decisions: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postedActions.push(body);
        if (body.action === 'apply_background_refresh') {
          curDossierA = candMdA;
          curShaA = candShaA;
          bgRefreshA = { ...bgRefreshA, status: 'applied', currentSha256: candShaA };
        }
        return {
          json: {
            ok: true,
            action: body.action,
            task: { taskKey: body.taskId, localId: body.taskId, title: 'Alpha', status: 'active' },
            dossier: { exists: true, content: curDossierA, contentSha256: curShaA, todos: [] },
            backgroundRefresh: body.taskId === 'tsk-001' ? bgRefreshA : bgRefreshB,
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        const qs = new URLSearchParams(url.split('?')[1] || '');
        const tid = qs.get('taskId');
        if (tid === 'tsk-002') {
          return {
            json: {
              ok: true,
              task: { taskKey: 'tsk-002', localId: 'tsk-002', title: 'Beta', status: 'active' },
              dossier: {
                exists: true,
                content: '# [tsk-002] Beta\nSame content\n',
                contentSha256: 'sha-disk-b1',
                todos: [],
              },
              backgroundRefresh: bgRefreshB,
              timeline: [],
              docs: [],
              serverInfo,
            },
          };
        }
        return {
          json: {
            ok: true,
            task: { taskKey: 'tsk-001', localId: 'tsk-001', title: 'Alpha', status: 'active' },
            dossier: { exists: true, content: curDossierA, contentSha256: curShaA, todos: [] },
            backgroundRefresh: bgRefreshA,
            timeline: [],
            docs: [],
            serverInfo,
          },
        };
      }
      return { json: { ok: true, serverInfo } };
    },
  });
  t.after(() => env.cleanup());

  const { api, doc } = env;
  await api.openTaskDossierDrawer('tsk-001');
  await flushMicrotasks(6);

  const barEl = doc.getElementById('dossier-bg-refresh-bar');
  assert.equal(barEl.hidden, false);
  // Default collapsed: shows +2 / -1 stats, View Diff button (aria-expanded=false), preview snippet, and preserves 3 action buttons
  assert.equal(barEl.querySelector('.pt-dossier-diff-stat.is-add').textContent, '+2');
  assert.equal(barEl.querySelector('.pt-dossier-diff-stat.is-del').textContent, '-1');
  const toggleBtn = doc.getElementById('btn-dossier-bg-diff-toggle');
  assert.ok(toggleBtn);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(toggleBtn.getAttribute('aria-controls'), 'dossier-bg-diff-panel');
  assert.ok(barEl.querySelector('.pt-dossier-bg-preview'));
  assert.ok(barEl.querySelector('[data-action="dossier-bg-preview"]'));
  assert.ok(barEl.querySelector('[data-action="dossier-bg-apply"]'));
  assert.ok(barEl.querySelector('[data-action="dossier-bg-dismiss"]'));
  assert.equal(doc.getElementById('dossier-bg-diff-panel'), null);

  // Expand Diff panel: hides truncated preview, reveals #dossier-bg-diff-panel with transient reveal animation, accurate diff & fold, and XSS escape
  toggleBtn.click();
  await flushMicrotasks(4);
  assert.equal(doc.getElementById('btn-dossier-bg-diff-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(barEl.querySelector('.pt-dossier-bg-preview'), null, 'Truncated preview must hide when Diff panel is open');
  const panelEl = doc.getElementById('dossier-bg-diff-panel');
  assert.ok(panelEl);
  assert.equal(panelEl.classList.contains('pt-reveal-in'), true, 'Expanding Diff must invoke triggerCollapsibleReveal()');
  assert.equal(panelEl.querySelectorAll('.pt-dossier-diff-line.is-add').length, 2);
  assert.equal(panelEl.querySelectorAll('.pt-dossier-diff-line.is-del').length, 1);
  assert.equal(panelEl.querySelectorAll('script').length, 0, 'XSS script tag must not execute or parse');
  assert.equal(panelEl.querySelectorAll('img').length, 0, 'XSS img tag must not parse');
  assert.ok(panelEl.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(panelEl.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
  const foldBtn = panelEl.querySelector('.pt-dossier-diff-fold-btn');
  assert.ok(foldBtn);
  foldBtn.click();
  await flushMicrotasks(2);
  assert.ok(doc.getElementById('dossier-bg-diff-panel').querySelector('.pt-dossier-diff-fold-lines'));

  // Switch to Candidate Preview tab -> full text rendered & XSS escaped; switch back to Diff
  const previewTab = doc.querySelector('.pt-dossier-bg-diff-tab[data-diff-mode="preview"]');
  previewTab.click();
  await flushMicrotasks(2);
  assert.equal(api.getState().dossierBgDiffViewMode, 'preview');
  const preEl = doc.querySelector('.pt-dossier-bg-diff-preview-pre');
  assert.ok(preEl);
  assert.equal(preEl.querySelectorAll('script').length, 0);
  assert.ok(preEl.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  doc.querySelector('.pt-dossier-bg-diff-tab[data-diff-mode="diff"]').click();
  await flushMicrotasks(2);
  assert.equal(api.getState().dossierBgDiffViewMode, 'diff');

  // Switch task -> resets diff expanded state & view mode; tsk-002 has identical content -> shows "No diff" pill & empty diff hint
  await api.openTaskDossierDrawer('tsk-002');
  await flushMicrotasks(6);
  assert.equal(api.getState().dossierBgDiffExpanded, false);
  assert.equal(api.getState().dossierBgDiffViewMode, 'diff');
  assert.ok(barEl.querySelector('.pt-dossier-diff-stat.is-neutral'));
  doc.getElementById('btn-dossier-bg-diff-toggle').click();
  await flushMicrotasks(2);
  assert.ok(doc.querySelector('#dossier-bg-diff-panel .pt-dossier-bg-diff-empty'));

  // Switch workspace scope -> resets diff expanded state cleanly
  api.resetScopeOnWorkspaceChange('/repo-other');
  assert.equal(api.getState().dossierBgDiffExpanded, false);
  assert.equal(api.getState().dossierBgDiffViewMode, 'diff');

  // Re-open tsk-001 with huge content (>250k cells) -> shows linear degradation notice
  curRepo = '/repo-cd';
  api.resetScopeOnWorkspaceChange('/repo-cd');
  const bigDisk = Array.from({ length: 520 }, (_, i) => `old-${i}`).join('\n') + '\n';
  const bigCand = Array.from({ length: 520 }, (_, i) => `new-${i}`).join('\n') + '\n';
  curDossierA = bigDisk;
  bgRefreshA = { ...bgRefreshA, status: 'conflict', candidateContent: bigCand, candidateSha256: 'c'.repeat(64) };
  await api.openTaskDossierDrawer('tsk-001');
  await flushMicrotasks(6);
  doc.getElementById('btn-dossier-bg-diff-toggle').click();
  await flushMicrotasks(2);
  assert.ok(doc.querySelector('#dossier-bg-diff-panel .pt-dossier-bg-diff-note'));

  // Switch to zh-CN / zh-TW locale cleanly
  api.applyLocale('zh-CN');
  assert.equal(doc.getElementById('btn-dossier-bg-diff-toggle').textContent, '收起 Diff');
  api.applyLocale('zh-TW');
  assert.equal(doc.getElementById('btn-dossier-bg-diff-toggle').textContent, '收起 Diff');
  api.applyLocale('en');

  // Legacy backend without candidateContent -> falls back to truncated preview, zero View Diff button
  bgRefreshA = {
    status: 'conflict',
    triggerSource: 'manual',
    threadId: 'pt-cd-legacy',
    localId: 'thr-470',
    currentSha256: curShaA,
    candidateSha256: candShaA,
    hasCandidate: true,
    candidatePreview: 'Legacy truncated preview line',
  };
  await api.loadTaskDossier('tsk-001');
  await flushMicrotasks(4);
  assert.equal(doc.getElementById('btn-dossier-bg-diff-toggle'), null);
  assert.ok(barEl.querySelector('.pt-dossier-bg-preview').textContent.includes('Legacy truncated preview line'));

  // Apply Overwrite via #pt-modal passes BOTH expectedCurrentSha256 and expectedCandidateSha256
  barEl.querySelector('[data-action="dossier-bg-apply"]').click();
  assert.equal(env.nativeDialogs.length, 0);
  doc.getElementById('pt-modal-confirm').click();
  await flushMicrotasks(6);
  const lastApply = postedActions.at(-1);
  assert.equal(lastApply.action, 'apply_background_refresh');
  assert.equal(lastApply.expectedCurrentSha256, 'sha-disk-a1');
  assert.equal(lastApply.expectedCandidateSha256, candShaA);
});
