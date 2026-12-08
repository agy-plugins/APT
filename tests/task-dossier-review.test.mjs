import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  CURRENT_SCHEMA_VERSION,
  closeStoreDb,
  openStoreDb,
  queryTasksByKeys,
  queryThreadById,
} from '../lib/db.mjs';
import { resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  appendDeterministicDossierTimelineEvent,
  dispatchThread,
  DOSSIER_AUTO_REFRESH_DEFAULTS,
  executeTaskDossierAction,
  finalizeTaskDossierRefreshThread,
  getEffectiveDossierAutoRefreshSettings,
  getEffectiveSettings,
  getTaskDossierForScope,
  initCoordinator,
  loadSettings,
  manageTasks,
  maybeScheduleAutoDossierRefresh,
  normalizeKey,
  parseDossierRequireReviewFlag,
  probeTaskDossierRefreshThread,
  resetRepoInfoCache,
  resetStorePerfCaches,
  saveSettings,
  saveSettingsWithFastResponse,
  syncCompletionToCoordinator,
} from '../lib/store.mjs';
import {
  buildCompactTaskSummary,
  computeDossierContentSha256,
  computeTasksDigest,
  createTaskService,
  DOSSIER_BEGIN_MARKER,
  DOSSIER_END_MARKER,
  ensureTaskDossierFileInitialized,
  mergeDossierAutoRefreshPatch,
  normalizeDossierAutoRefreshConfig,
  readTaskDossierPendingDraft,
  resolveEffectiveDossierAutoRefreshConfig,
  resolveTaskDossierDraftDir,
  resolveTaskDossierDraftPath,
  validateDossierAutoRefreshPatchInput,
  writeTaskDossierPendingDraft,
} from '../lib/tasks.mjs';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'app.js');
const HTML_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs');

function createTempEnv(t, prefix = 'pt-dossier-review-') {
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
  writeFileSync(join(repoDir, 'README.md'), '# Review Test Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function writeMockAgentApi(tempRoot, sentLogPath) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(sentLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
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

function spawnProcAsync(command, args, { cwd = WORKTREE_ROOT, env = process.env, input = '' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({
        status,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    if (input) child.stdin.write(input, 'utf8');
    child.stdin.end();
  });
}

async function callMcpBatch(env, requests) {
  const input = `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`;
  const res = await spawnProcAsync(process.execPath, ['mcp/server.mjs'], {
    cwd: WORKTREE_ROOT,
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
    }),
    input,
  });
  assert.equal(res.status, 0, `MCP server exited with ${res.status}: ${res.stderr}`);
  return res.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function startMockLs(t) {
  let seq = 0;
  const conversations = {};
  const createCalls = [];
  const cancelCalls = [];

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
        const cid = `conv-rev-${++seq}`;
        createCalls.push({ cid, body });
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
        cancelCalls.push(cid);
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
        createCalls,
        cancelCalls,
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

async function startSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, lsAddress, extraEnv = {} } = {},
) {
  const sdkStub = join(tempRoot, 'sdk-http-stub.mjs');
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
  page(path, handler) {
    this.pages.push({ path, handler });
  }
  api(path, handler, method) {
    this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() });
  }
  run() {}
  start() {}
}
`,
    'utf8',
  );

  const loader = join(tempRoot, 'sdk-http-loader.mjs');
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

  const driver = join(tempRoot, 'sidecar-http-driver.mjs');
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
  const samePathRoutes = routes.filter((r) => r.path === u.pathname);
  if (samePathRoutes.length === 0) {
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
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) {
      try {
        data = { ...data, ...JSON.parse(raw) };
      } catch {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, statusCode: 400, error: 'Invalid JSON' }));
        return;
      }
    }
  }
  const out = await route.handler(data);
  res.statusCode = Number(out?.statusCode) || (out?.ok === false ? 400 : 200);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out));
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write('READY ' + addr.port + '\\n');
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
        ANTIGRAVITY_CSRF_TOKEN: 'test-review-csrf',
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

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async request(pathAndQuery, { method = 'GET', body = undefined } = {}) {
      const headers = {};
      let rawBody;
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        rawBody = typeof body === 'string' ? body : JSON.stringify(body);
      }
      const res = await fetch(`${baseUrl}${pathAndQuery}`, { method, headers, body: rawBody });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, text, json };
    },
  };
}

function createReviewTestDom({ initialLocale = 'en', initialHtml = '' } = {}) {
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
        if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) {
          return target[Number(prop)];
        }
        return undefined;
      },
      set() {
        return false;
      },
    });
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
    rest = rest.replace(
      /\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g,
      (_, k, v1, v2, v3) => {
        attrMatches.push([k.trim(), v1 ?? v2 ?? v3]);
        return '';
      },
    );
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

  class MiniFragment {
    constructor() {
      this.nodeType = 11;
      this._children = [];
      this._childrenView = makeHtmlCollectionView(this._children);
    }
    get children() {
      return this._childrenView;
    }
    appendChild(node) {
      if (!node) return node;
      if (node.nodeType === 11) {
        for (const ch of [...node._children]) this.appendChild(ch);
        node._children.length = 0;
        return node;
      }
      node.parentNode = this;
      this._children.push(node);
      return node;
    }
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
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            if (typeof prop !== 'string') return undefined;
            return this._attrs.get(`data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`);
          },
          set: (_t, prop, val) => {
            if (typeof prop !== 'string') return true;
            this._attrs.set(`data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`, String(val));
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
      this.scrollIntoViewCalls = [];
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 320, height: 32, bottom: 32, right: 320 };
    }
    get children() {
      return this._childrenView;
    }
    get childNodes() {
      return this._childrenView;
    }
    get id() {
      return this._id;
    }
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
    get firstElementChild() {
      return this._children[0] || null;
    }
    get nextElementSibling() {
      if (!this.parentNode || !this.parentNode._children) return null;
      const idx = this.parentNode._children.indexOf(this);
      return idx >= 0 ? this.parentNode._children[idx + 1] || null : null;
    }
    get className() {
      if (this.namespaceURI === SVG_NS) return { baseVal: this._className, animVal: this._className };
      return this._className;
    }
    set className(v) {
      if (this.namespaceURI === SVG_NS) throw new TypeError('SVG className readonly');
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
    get selectedIndex() {
      return this._selectedIndex;
    }
    set selectedIndex(idx) {
      this._selectedIndex = Number(idx) || 0;
      if (this.options[this._selectedIndex]) {
        this._value = this.options[this._selectedIndex].value;
      }
    }
    get options() {
      return this.querySelectorAll('option');
    }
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
      if (this._children.length === 0) return this._lastRawHtml || this._textContent;
      return this._children.map((c) => c.outerHTML).join('');
    }
    set innerHTML(html) {
      const raw = String(html ?? '');
      this._lastRawHtml = raw;
      this._textContent = '';
      this._children.length = 0;
      const nodes = parseFragment(raw, this._ownerDoc);
      for (const n of nodes) this.appendChild(n);
    }
    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrParts = [];
      if (this._id) attrParts.push(`id="${this._id}"`);
      if (this._className) attrParts.push(`class="${this._className}"`);
      if (this.open) attrParts.push('open');
      if (this.hidden) attrParts.push('hidden');
      if (this.disabled) attrParts.push('disabled');
      if (this.checked) attrParts.push('checked');
      for (const [k, v] of this._attrs.entries()) {
        if (['id', 'class', 'open', 'hidden', 'disabled', 'checked'].includes(k)) continue;
        attrParts.push(`${k}="${v}"`);
      }
      const openTag = attrParts.length ? `<${tag} ${attrParts.join(' ')}>` : `<${tag}>`;
      if (VOID_TAGS.has(tag)) return openTag;
      const escapedText = this._textContent
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const inner =
        this._children.length > 0
          ? this._children.map((c) => c.outerHTML).join('')
          : escapedText;
      return `${openTag}${inner}</${tag}>`;
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v ?? '');
      this._attrs.set(key, val);
      if (key === 'id') this.id = val;
      else if (key === 'class') {
        this._className = val;
        this.classList._syncFromString(val);
      } else if (key === 'hidden') this.hidden = true;
      else if (key === 'open') this.open = true;
      else if (key === 'value') this._value = val;
      else if (key === 'title') this.title = val;
      else if (key === 'disabled') this.disabled = true;
      else if (key === 'checked') this.checked = true;
    }
    removeAttribute(k) {
      const key = String(k);
      this._attrs.delete(key);
      if (key === 'class') {
        this._className = '';
        this.classList._syncFromString('');
      } else if (key === 'hidden') this.hidden = false;
      else if (key === 'open') this.open = false;
      else if (key === 'disabled') this.disabled = false;
      else if (key === 'checked') this.checked = false;
    }
    getAttribute(k) {
      return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
    }
    hasAttribute(k) {
      return this._attrs.has(String(k));
    }
    _removeChild(node) {
      const idx = this._children.indexOf(node);
      if (idx >= 0) {
        this._children.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }
    removeChild(node) {
      return this._removeChild(node);
    }
    appendChild(node) {
      if (!node) return node;
      if (node.nodeType === 11) {
        for (const ch of [...node._children]) this.appendChild(ch);
        node._children.length = 0;
        return node;
      }
      if (node.parentNode && typeof node.parentNode._removeChild === 'function') {
        node.parentNode._removeChild(node);
      }
      node.parentNode = this;
      this._children.push(node);
      return node;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this._children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode && typeof newNode.parentNode._removeChild === 'function') {
        newNode.parentNode._removeChild(newNode);
      }
      newNode.parentNode = this;
      this._children.splice(idx, 0, newNode);
      return newNode;
    }
    replaceChildren(...nodes) {
      for (const ch of this._children) ch.parentNode = null;
      this._children.length = 0;
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentNode && typeof this.parentNode._removeChild === 'function') {
        this.parentNode._removeChild(this);
      }
    }
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSimpleSelector(cur, selector)) return cur;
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
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    addEventListener(type, fn, capture = false) {
      const cap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
      this._listeners.push({ type, fn, capture: cap });
    }
    removeEventListener(type, fn, capture = false) {
      const cap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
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
    focus() {
      if (this._ownerDoc) this._ownerDoc.activeElement = this;
    }
    blur() {
      if (this._ownerDoc && this._ownerDoc.activeElement === this) {
        this._ownerDoc.activeElement = null;
      }
    }
    setSelectionRange() {}
    scrollIntoView(opts) {
      this.scrollIntoViewCalls.push(opts || null);
    }
  }

  parseFragment = function parseFragmentImpl(html, ownerDoc) {
    const root = new MiniFragment();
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
        const ak = am[1];
        const av = am[2] !== undefined ? decodeEntities(am[2]) : '';
        el.setAttribute(ak, av);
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
    createDocumentFragment: () => new MiniFragment(),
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

async function bootReviewUiSandbox({ onFetch, workspaceUris = ['/repo-rev'], initialLocale = 'en' } = {}) {
  const htmlSrc = readFileSync(HTML_PATH, 'utf8').replace(/\r\n/g, '\n');
  const appSrc = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');
  const { doc, docEl } = createReviewTestDom({ initialLocale, initialHtml: htmlSrc });

  const activeIntervals = new Map();
  let nextIntervalId = 1;
  const winListeners = new Map();
  const fetchCalls = [];
  const nativeDialogs = [];
  let workspaceListener = null;

  const instrumentedAppSrc = appSrc.replace(
    /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
    `\n  globalThis.__PT_TEST_REVIEW = {\n` +
      `    startPromise: start(),\n` +
      `    I18N,\n` +
      `    EXPECTED_SERVER_API_REVISION,\n` +
      `    supportsTaskDossierReviewApproval: typeof supportsTaskDossierReviewApproval === 'function' ? supportsTaskDossierReviewApproval : null,\n` +
      `    openSettingsScreen: typeof openSettingsScreen === 'function' ? openSettingsScreen : null,\n` +
      `    renderDossierAutoRefreshSettingsCard: typeof renderDossierAutoRefreshSettingsCard === 'function' ? renderDossierAutoRefreshSettingsCard : null,\n` +
      `    openTaskDossierDrawer: typeof openTaskDossierDrawer === 'function' ? openTaskDossierDrawer : null,\n` +
      `    closeTaskDossierDrawer: typeof closeTaskDossierDrawer === 'function' ? closeTaskDossierDrawer : null,\n` +
      `    renderTaskDossierOverviewPane: typeof renderTaskDossierOverviewPane === 'function' ? renderTaskDossierOverviewPane : null,\n` +
      `    computeDossierLineDiff: typeof computeDossierLineDiff === 'function' ? computeDossierLineDiff : null,\n` +
      `    groupDossierDiffHunks: typeof groupDossierDiffHunks === 'function' ? groupDossierDiffHunks : null,\n` +
      `    refreshBoard,\n` +
      `    applyLocale,\n` +
      `    getState: () => ({\n` +
      `      openDossierTaskKey: typeof openDossierTaskKey !== 'undefined' ? openDossierTaskKey : '',\n` +
      `      dossierActiveView: typeof dossierActiveView !== 'undefined' ? dossierActiveView : '',\n` +
      `      dossierData: typeof dossierData !== 'undefined' ? dossierData : null,\n` +
      `      dossierActionBusy: typeof dossierActionBusy !== 'undefined' ? dossierActionBusy : false,\n` +
      `      dossierReviewBusyAction: typeof dossierReviewBusyAction !== 'undefined' ? dossierReviewBusyAction : '',\n` +
      `      dossierReviewConflictNotice: typeof dossierReviewConflictNotice !== 'undefined' ? dossierReviewConflictNotice : '',\n` +
      `      dossierReviewStaleConfirmKey: typeof dossierReviewStaleConfirmKey !== 'undefined' ? dossierReviewStaleConfirmKey : '',\n` +
      `      settingsScope: typeof settingsScope !== 'undefined' ? settingsScope : '',\n` +
      `      dossierAutoDraftRequireReview: typeof dossierAutoDraftRequireReview !== 'undefined' ? dossierAutoDraftRequireReview : undefined,\n` +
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
    if (res instanceof Error) throw res;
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
    innerWidth: 460,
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
      conversationId: 'conv-coord-rev',
      getWorkspaceUris: async () => workspaceUris,
      onWorkspaceChange: (fn) => { workspaceListener = fn; },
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
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    },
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
    Error,
    TypeError,
    Promise,
    RegExp,
    Uint32Array,
    encodeURIComponent,
    decodeURIComponent,
    setInterval: (fn, ms) => {
      const id = nextIntervalId++;
      activeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => activeIntervals.delete(id),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    alert: windowObj.alert,
    confirm: windowObj.confirm,
    prompt: windowObj.prompt,
    console,
    globalThis: null,
  };
  sandbox.globalThis = sandbox;
  sandbox.window.window = sandbox.window;

  vm.runInNewContext(instrumentedAppSrc, sandbox);
  const api = sandbox.__PT_TEST_REVIEW;
  await api.startPromise;

  return {
    api,
    doc,
    docEl,
    fetchCalls,
    nativeDialogs,
    triggerWorkspaceChange: async (nextWs) => {
      if (workspaceListener) {
        workspaceListener([nextWs]);
        await flushMicrotasks(8);
      }
    },
    cleanup: () => {
      activeIntervals.clear();
    },
  };
}

test('Static contracts: rev 31, 41 capabilities (task_dossier_review_approval), SQLite v2 preserved, CSS & 3-locale hygiene', () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 2, 'SQLite schema must remain v2 without bumping');

  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appSrc = readFileSync(APP_JS_PATH, 'utf8');
  const htmlSrc = readFileSync(HTML_PATH, 'utf8');
  const cssSrc = readFileSync(CSS_PATH, 'utf8');
  const tasksSrc = readFileSync(join(WORKTREE_ROOT, 'lib', 'tasks.mjs'), 'utf8');
  const storeSrc = readFileSync(join(WORKTREE_ROOT, 'lib', 'store.mjs'), 'utf8');
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');

  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*31\s*;/);
  assert.match(appSrc, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*31\s*;/);

  const capsMatch = mainSrc.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[\s*([\s\S]*?)\];/);
  assert.ok(capsMatch);
  const caps = [...capsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(caps.length, 41, `Expected 41 SERVER_CAPABILITIES items, got ${caps.length}`);
  assert.ok(caps.includes('task_dossier_review_approval'));

  for (const id of [
    'btn-dossier-auto-review-switch',
    'val-dossier-auto-review',
    'dossier-auto-review-seg',
    'btn-dossier-review-inherit',
    'btn-dossier-review-false',
    'btn-dossier-review-true',
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `Missing #${id} in index.html`);
  }

  for (const cls of [
    '.dossier-auto-review-field',
    'button.pt-ctask-cnt.is-review',
    '.pt-dossier-bg-src-pill.is-coordinator',
    '.pt-dossier-review-card',
    '.pt-dossier-review-alert.is-stale.is-armed',
    '.pt-dossier-review-actions .is-stale-confirm',
    '.pt-dossier-diff-line.is-add',
    '.pt-dossier-diff-line.is-del',
    ':root[data-theme="light"] .pt-dossier-review-card',
    ':root[data-theme="light"] .pt-dossier-bg-src-pill.is-coordinator',
    ':root[data-status-tint="off"] .pt-dossier-review-card',
    ':root[data-theme="light"][data-status-tint="off"] .pt-dossier-review-card',
  ]) {
    assert.ok(cssSrc.includes(cls), `Missing CSS selector ${cls}`);
  }
  assert.equal((cssSrc.match(/transition:\s*all\b/g) || []).length, 0, 'Zero transition: all allowed');
  assert.equal((cssSrc.match(/var\(--pt-surface\)/g) || []).length, 0, 'Zero bare var(--pt-surface) allowed');

  // P3-3 & I18N hygiene: no duplicate dossierAutoDraftRequireReview resets, 3-locale coordinator pill & stale confirm keys present
  const dupRequireReviewReset = appSrc.match(
    /dossierAutoDraftRequireReview = '';\s*[\r\n]+\s*if \(typeof dossierAutoDraftRequireReview/g,
  );
  assert.equal(dupRequireReviewReset, null, 'Must not contain consecutive duplicate dossierAutoDraftRequireReview reset lines');
  for (const key of [
    'dossierBgSrcCoordPill:',
    'dossierReviewApplyStaleConfirmBtn:',
    'dossierReviewCancelConfirmBtn:',
    'dossierReviewStaleConfirmHint:',
  ]) {
    assert.equal((appSrc.match(new RegExp(key, 'g')) || []).length, 3, `${key} must be defined in all 3 locales`);
  }
  assert.equal(/\bwindow\.confirm\s*\(/.test(appSrc), false, 'Native window.confirm is strictly forbidden');

  assert.match(appSrc, /timeoutMs:\s*0/);
  assert.match(appSrc, /allowGetFallback:\s*false/);
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/);

  for (const [name, content] of [
    ['lib/tasks.mjs', tasksSrc],
    ['lib/store.mjs', storeSrc],
    ['sidecars/threads/main.mjs', mainSrc],
    ['tests/task-dossier-review.test.mjs', selfSrc],
  ]) {
    assert.equal(content.includes('\r'), false, `${name} must use strict LF line endings`);
    assert.equal(content.includes('\u00B7'), false, `${name} must not contain U+00B7 middle dot`);
  }
  assert.equal(appSrc.includes('\u00B7'), false);
  assert.equal(cssSrc.includes('\u00B7'), false);
});

test('Settings 3-state requireReview persistence, project override/inherit clearing, sibling isolation, and /api/settings_save validation', async (t) => {
  const env = createTempEnv(t, 'pt-rev-settings-');
  const ls = await startMockLs(t);
  const repoA = join(env.tempRoot, 'repo-rev-a');
  const repoB = join(env.tempRoot, 'repo-rev-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const wkA = normalizeKey(repoA);
  const wkB = normalizeKey(repoB);

  assert.equal(DOSSIER_AUTO_REFRESH_DEFAULTS.requireReview, false);
  assert.equal(parseDossierRequireReviewFlag('true'), true);
  assert.equal(parseDossierRequireReviewFlag('0'), false);
  assert.equal(parseDossierRequireReviewFlag(null), null);
  assert.equal(parseDossierRequireReviewFlag('invalid'), null);

  assert.equal(validateDossierAutoRefreshPatchInput({ requireReview: 'bogus' }).ok, false);
  assert.equal(validateDossierAutoRefreshPatchInput('not-an-object').ok, false);
  assert.equal(
    validateDossierAutoRefreshPatchInput({ requireReview: null }, { isProjectOverride: false }).ok,
    false,
  );
  assert.equal(
    validateDossierAutoRefreshPatchInput({ requireReview: 'inherit' }, { isProjectOverride: true }).ok,
    true,
  );

  // Global defaults to requireReview: false
  assert.equal(loadSettings().dossierAutoRefresh.requireReview, false);
  assert.equal(getEffectiveDossierAutoRefreshSettings(wkA).requireReview, false);

  // Save global requireReview: true
  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { requireReview: true, mode: 'complete_only' },
  });
  assert.deepEqual(loadSettings().dossierAutoRefresh, {
    mode: 'complete_only',
    cooldownMs: 300_000,
    requireReview: true,
  });
  assert.equal(getEffectiveDossierAutoRefreshSettings(wkA).requireReview, true);
  assert.equal(getEffectiveDossierAutoRefreshSettings(wkB).requireReview, true);

  // Project A overrides requireReview: false (explicit auto overwrite over global true)
  saveSettings({
    scope: 'project',
    workspaceKey: wkA,
    worktreeModel: 'flash',
    dossierAutoRefresh: { requireReview: false },
  });
  assert.deepEqual(loadSettings().projects[wkA].dossierAutoRefresh, { requireReview: false });
  assert.equal(getEffectiveDossierAutoRefreshSettings(wkA).requireReview, false);
  assert.equal(getEffectiveDossierAutoRefreshSettings(wkA).mode, 'complete_only');
  assert.equal(getEffectiveDossierAutoRefreshSettings(wkB).requireReview, true);

  // Clearing project requireReview via null restores global inheritance while keeping sibling settings
  saveSettings({
    scope: 'project',
    workspaceKey: wkA,
    dossierAutoRefresh: { requireReview: null },
  });
  assert.equal(loadSettings().projects[wkA].dossierAutoRefresh, undefined);
  assert.equal(loadSettings().projects[wkA].worktreeModel, 'flash');
  assert.equal(getEffectiveDossierAutoRefreshSettings(wkA).requireReview, true);

  // Merge & normalization helpers handle legacy/omitted flags properly
  assert.equal(normalizeDossierAutoRefreshConfig({ mode: 'off' }).requireReview, false);
  assert.deepEqual(
    mergeDossierAutoRefreshPatch({ requireReview: true }, { requireReview: 'inherit' }, { isProjectOverride: true }),
    {},
  );
  assert.equal(
    resolveEffectiveDossierAutoRefreshConfig({ requireReview: true }, { requireReview: false }).requireReview,
    false,
  );

  // Sidecar HTTP /api/settings_save validation & roundtrip
  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  const badGlobal = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'global',
      section: 'dossier_auto_refresh',
      dossierAutoRefresh: { requireReview: 'maybe' },
    },
  });
  assert.equal(badGlobal.status, 400);
  assert.equal(badGlobal.json.errorCode, 'invalid_request');

  const badGlobalNull = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'global',
      section: 'dossier_auto_refresh',
      dossierAutoRefresh: { requireReview: null },
    },
  });
  assert.equal(badGlobalNull.status, 400);

  const okProjTrue = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'project',
      workspacePath: repoB,
      workspaceKey: wkB,
      section: 'dossier_auto_refresh',
      dossierAutoRefresh: { mode: 'milestone', requireReview: true },
    },
  });
  assert.equal(okProjTrue.status, 200);
  assert.equal(okProjTrue.json.effective.dossierAutoRefresh.requireReview, true);
  assert.equal(okProjTrue.json.effective.hasDossierAutoRefreshProjectOverride, true);

  const okProjClear = await sidecar.request('/api/settings_save', {
    method: 'POST',
    body: {
      scope: 'project',
      workspacePath: repoB,
      workspaceKey: wkB,
      section: 'dossier_auto_refresh',
      dossierAutoRefresh: { requireReview: 'inherit' },
    },
  });
  assert.equal(okProjClear.status, 200);
  assert.equal(loadSettings().projects[wkB].dossierAutoRefresh.mode, 'milestone');
  assert.equal('requireReview' in loadSettings().projects[wkB].dossierAutoRefresh, false);
});

test('Backend interception: auto & manual refreshes stage drafts when requireReview=true, skip empty diffs, keep Layer 1 & zero Decisions, cover archive recovery & direct-apply when false', async (t) => {
  const env = createTempEnv(t, 'pt-rev-backend-');
  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'tok-rev-be';
  const sentLog = join(env.tempRoot, 'agentapi.log');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, sentLog);

  const repoDir = join(env.tempRoot, 'repo-be');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  const coordId = 'conv-coord-be';
  ls.conversations[coordId] = { id: coordId, state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId });

  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'milestone', cooldownMs: 60_000, requireReview: true },
  });

  const db = openStoreDb(env.stateDir);
  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Manual Review Gate',
    goal: 'Stage drafts for human diff approval',
  });
  const taskKey = created.task.taskKey;
  const localId = created.task.localId;
  ensureTaskDossierFileInitialized({
    db,
    task: created.task,
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
  });
  const dossierPath = join(repoDir, '.agents', 'tasks', `${localId}.md`);
  const originalMd = readFileSync(dossierPath, 'utf8');
  const originalSha = computeDossierContentSha256(originalMd);

  // Worker completes -> Layer 1 auto-appends timeline AND Layer 2 auto-refresh spawns
  const worker = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Implement diff feature',
    taskPrompt: 'Build manual review flow cleanly.',
    createWorktree: true,
    taskId: localId,
  });
  writeTranscriptLogs(env.appDataDir, worker.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T01:00:00Z', content: 'start' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:01:00Z',
      content: 'Implemented the diff viewer and storage helpers in backend.',
      tool_calls: [],
    },
  ]);

  await syncCompletionToCoordinator({ threadId: worker.threadId, force: false });

  // Verify Layer 1 deterministic timeline updated immediately despite requireReview=true
  const mdAfterLayer1 = readFileSync(dossierPath, 'utf8');
  const shaAfterLayer1 = computeDossierContentSha256(mdAfterLayer1);
  assert.notEqual(shaAfterLayer1, originalSha);
  assert.match(mdAfterLayer1, /thr-001/);

  const taskDuringAuto = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.equal(taskDuringAuto.lastDossierRefresh.status, 'running');
  assert.equal(taskDuringAuto.lastDossierRefresh.triggerSource, 'auto');
  const sideTid1 = taskDuringAuto.lastDossierRefresh.threadId;
  const sideCid1 = taskDuringAuto.lastDossierRefresh.conversationId;

  // Candidate Markdown with >50KB payload to prove extra_json NEVER embeds full draft content
  const hugeSection = Array.from({ length: 800 }, (_, i) => `- Entry ${i}: verified review gate item`).join('\n');
  const candMdAuto = `# [${localId}] Manual Review Gate\n\n## 背景与目标\n\nAI updated goal.\n\n## 当前待办与路线图\n\n- [ ] Approve candidate diff\n\n## Details\n\n${hugeSection}\n`;
  writeTranscriptLogs(env.appDataDir, sideCid1, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T01:02:00Z', content: 'prompt' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:02:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candMdAuto}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[sideCid1].state.runState = 'RUN_STATE_IDLE';

  // Finalize intercepted auto refresh -> stages disk draft, sets pending_review, does NOT touch .agents/tasks/<localId>.md!
  const finAuto = await finalizeTaskDossierRefreshThread({ threadId: sideTid1 });
  assert.equal(finAuto.backgroundRefresh.status, 'pending_review');
  assert.equal(readFileSync(dossierPath, 'utf8'), mdAfterLayer1, 'Dossier file MUST NOT be overwritten while requireReview=true');
  assert.deepEqual(readdirSync(join(repoDir, '.agents', 'tasks')), [`${localId}.md`], 'Zero draft files allowed inside .agents/tasks/');

  const taskPending = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.equal(taskPending.lastDossierRefresh.status, 'pending_review');
  assert.equal(taskPending.lastDossierRefresh.triggerSource, 'auto');
  assert.equal(taskPending.lastDossierRefresh.baseSha256, shaAfterLayer1);
  const candAutoSha = taskPending.lastDossierRefresh.candidateSha256;
  const draftInfo1 = resolveTaskDossierDraftPath({
    stateDir: env.stateDir,
    scopeKey,
    task: taskPending,
    candidateSha256: candAutoSha,
  });
  const draftPath1 = draftInfo1.absPath;
  assert.equal(existsSync(draftPath1), true);

  // Verify SQLite extra_json never bloated with candidate markdown & Pending Decisions stays 0
  const rawExtra = db.prepare('SELECT extra_json FROM tasks WHERE task_key = ?').get(taskKey).extra_json;
  assert.ok(rawExtra.length < 4096, `tasks.extra_json must stay tiny metadata, got ${rawExtra.length} bytes`);
  assert.equal(rawExtra.includes('Entry 799'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM decisions').get().c, 0);

  // Compact summary & tasksDigest reflect pending_review
  const compactPending = buildCompactTaskSummary(taskPending, { threads: {}, tasks: { [taskKey]: taskPending } });
  assert.equal(compactPending.dossierPendingReview.status, 'pending_review');
  assert.equal(compactPending.dossierPendingReview.candidateSha256, candAutoSha);
  const d1 = computeTasksDigest([compactPending], 0);
  assert.notEqual(d1, computeTasksDigest([{ ...compactPending, dossierPendingReview: null }], 0));

  // Layer 1 timeline MUST still append cleanly while pending_review exists
  const l1DuringPending = appendDeterministicDossierTimelineEvent({
    db,
    task: taskPending,
    taskKey,
    thread: { threadId: worker.threadId, localId: 'thr-901', title: 'Milestone verify' },
    eventKind: 'thread_completed',
    eventKey: 'extra-milestone-key',
    summaryText: 'Extra Layer 1 event while pending review exists',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
  });
  assert.equal(l1DuringPending.appended, true);
  assert.match(readFileSync(dossierPath, 'utf8'), /thr-901|Extra Layer 1 event/);

  // Auto-scheduler skips when pending_review already exists!
  const callsBeforeSkip = ls.createCalls.length;
  const skipAuto = await maybeScheduleAutoDossierRefresh({
    taskKey,
    scopeKey,
    reason: 'thread_completed',
  });
  assert.equal(skipAuto.scheduled, false);
  assert.equal(skipAuto.reason, 'pending_review_exists');
  assert.equal(ls.createCalls.length, callsBeforeSkip);

  // View D manual refresh CAN re-run while pending_review exists, intercepts when requireReview=true, and cleans old draft!
  const manRes = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  assert.equal(manRes.ok, true);
  const sideTid2 = manRes.backgroundRefresh.threadId;
  const sideCid2 = manRes.backgroundRefresh.conversationId;
  const candMdManual = `# [${localId}] Manual Review Gate\n\n## 背景与目标\n\nManual rerun draft.\n`;
  writeTranscriptLogs(env.appDataDir, sideCid2, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T01:05:00Z', content: 'manual' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:05:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candMdManual}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[sideCid2].state.runState = 'RUN_STATE_IDLE';

  // Use probeTaskDossierRefreshThread(threadId) (string signature) to confirm probe path ALSO respects requireReview=true
  const probeRes = await probeTaskDossierRefreshThread(sideTid2);
  assert.equal(probeRes.finalized, true);
  assert.equal(probeRes.result.backgroundRefresh.status, 'pending_review');
  assert.equal(existsSync(draftPath1), false, 'Old draft file must be cleaned when manual rerun stages a new draft');
  const candManualSha = computeDossierContentSha256(candMdManual);
  const draftPath2 = resolveTaskDossierDraftPath({
    stateDir: env.stateDir,
    scopeKey,
    task: taskPending,
    candidateSha256: candManualSha,
  }).absPath;
  assert.equal(existsSync(draftPath2), true);

  // Archive recovery path inside getTaskDossierForScope (syncTaskLastDossierRefreshFromArchivedThread) MUST intercept when requireReview=true
  // First trigger a manual refresh that returns byte-identical content and mark its side thread archived in DB before getTaskDossier
  const manIdent = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  const dossierBeforeRec = readFileSync(dossierPath, 'utf8');
  writeTranscriptLogs(env.appDataDir, manIdent.backgroundRefresh.conversationId, [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:06:00Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${dossierBeforeRec}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  db.prepare('UPDATE threads SET archived = 1 WHERE thread_id = ?').run(
    manIdent.backgroundRefresh.threadId,
  );
  const identDossierRes = await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId });
  assert.equal(
    identDossierRes.backgroundRefresh.status,
    'ok',
    'Identical candidate bytes must settle as ok without pending_review',
  );
  assert.equal(identDossierRes.pendingReview, null);
  assert.equal(existsSync(draftPath2), false, 'Old pending draft cleaned when identical result settles ok');

  // P3-2: Historical 'applied' thread MUST NOT be downgraded back into 'pending_review' even after requireReview=true!
  // Check both syncTaskLastDossierRefreshFromArchivedThread (via getTaskDossierForScope) AND probeTaskDossierRefreshThread directly
  const manAppliedHist = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  const candHist = `# [${localId}] Manual Review Gate\n\n## 背景与目标\n\nHistorical applied content.\n`;
  writeTranscriptLogs(env.appDataDir, manAppliedHist.backgroundRefresh.conversationId, [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:06:30Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candHist}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  const histRow = db
    .prepare('SELECT extra_json FROM threads WHERE thread_id = ?')
    .get(manAppliedHist.backgroundRefresh.threadId);
  const histExtra = JSON.parse(histRow.extra_json || '{}');
  histExtra.dossierRefreshStatus = 'applied';
  histExtra.dossierCandidateSha256 = computeDossierContentSha256(candHist);
  histExtra.dossierBaseSha256 = computeDossierContentSha256(dossierBeforeRec);
  db.prepare('UPDATE threads SET archived = 1, extra_json = ? WHERE thread_id = ?').run(
    JSON.stringify(histExtra),
    manAppliedHist.backgroundRefresh.threadId,
  );
  ls.conversations[manAppliedHist.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const histDossierRes = await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId });
  assert.equal(histDossierRes.pendingReview, null, 'Historical applied result must NOT be downgraded to pending_review');
  assert.equal(histDossierRes.backgroundRefresh.status, 'applied');

  const manAppliedProbeHist = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  const histRow2 = db
    .prepare('SELECT extra_json FROM threads WHERE thread_id = ?')
    .get(manAppliedProbeHist.backgroundRefresh.threadId);
  const histExtra2 = JSON.parse(histRow2.extra_json || '{}');
  histExtra2.dossierRefreshStatus = 'applied';
  histExtra2.dossierCandidateSha256 = computeDossierContentSha256(candHist);
  histExtra2.dossierBaseSha256 = computeDossierContentSha256(dossierBeforeRec);
  db.prepare('UPDATE threads SET archived = 1, extra_json = ? WHERE thread_id = ?').run(
    JSON.stringify(histExtra2),
    manAppliedProbeHist.backgroundRefresh.threadId,
  );
  writeTranscriptLogs(env.appDataDir, manAppliedProbeHist.backgroundRefresh.conversationId, [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:06:40Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candHist}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  const histProbeRes = await probeTaskDossierRefreshThread(manAppliedProbeHist.backgroundRefresh.threadId);
  assert.equal(histProbeRes.alreadyArchived, true);
  assert.equal(histProbeRes.healed, true);
  const taskAfterProbeHist = queryTasksByKeys(db, [taskKey])[taskKey];
  assert.equal(taskAfterProbeHist.lastDossierRefresh.status, 'applied');
  assert.equal(readFileSync(dossierPath, 'utf8'), dossierBeforeRec);

  // Archive recovery path for interrupted 'running' side-thread -> intercepts into pending_review and stages disk draft
  const manRec = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  const candRec = `# [${localId}] Manual Review Gate\n\n## 背景与目标\n\nRecovered draft.\n`;
  writeTranscriptLogs(env.appDataDir, manRec.backgroundRefresh.conversationId, [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:07:00Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candRec}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  db.prepare('UPDATE threads SET archived = 1 WHERE thread_id = ?').run(
    manRec.backgroundRefresh.threadId,
  );
  const recDossierRes = await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId });
  assert.equal(recDossierRes.pendingReview.status, 'pending_review');
  assert.equal(
    readFileSync(dossierPath, 'utf8'),
    dossierBeforeRec,
    'Archive recovery MUST NOT overwrite dossier when requireReview=true',
  );

  // P2-2: candidateSha256 === baseSha256 short-circuits to 'ok' (cleans old draft) even if Layer 1 updated disk meantime!
  // 1) finalizeTaskDossierRefreshThread
  const manNoopFin = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  const baselineBeforeLayer1 = readFileSync(dossierPath, 'utf8');
  appendDeterministicDossierTimelineEvent({
    db,
    task: queryTasksByKeys(db, [taskKey])[taskKey],
    taskKey,
    thread: { threadId: worker.threadId, localId: 'thr-902', title: 'Layer 1 append during run' },
    eventKind: 'thread_completed',
    eventKey: 'p2-2-fin-key',
    summaryText: 'Layer 1 appended while model returned baseline unchanged',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
  });
  const afterL1Fin = readFileSync(dossierPath, 'utf8');
  assert.notEqual(computeDossierContentSha256(afterL1Fin), computeDossierContentSha256(baselineBeforeLayer1));
  writeTranscriptLogs(env.appDataDir, manNoopFin.backgroundRefresh.conversationId, [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:07:20Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${baselineBeforeLayer1}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[manNoopFin.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finNoop = await finalizeTaskDossierRefreshThread({ threadId: manNoopFin.backgroundRefresh.threadId });
  assert.equal(finNoop.backgroundRefresh.status, 'ok');
  assert.equal(finNoop.pendingReview ?? null, null);
  assert.equal((await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId })).pendingReview, null);
  assert.equal(readFileSync(dossierPath, 'utf8'), afterL1Fin, 'Must preserve Layer 1 append and avoid overwriting');

  // 2) probeTaskDossierRefreshThread with candidateSha256 === baseSha256 while disk advanced
  const manNoopProbe = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  appendDeterministicDossierTimelineEvent({
    db,
    task: queryTasksByKeys(db, [taskKey])[taskKey],
    taskKey,
    thread: { threadId: worker.threadId, localId: 'thr-903', title: 'Layer 1 append during probe' },
    eventKind: 'thread_completed',
    eventKey: 'p2-2-probe-key',
    summaryText: 'Second Layer 1 append during unchanged refresh',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
  });
  const afterL1Probe = readFileSync(dossierPath, 'utf8');
  writeTranscriptLogs(env.appDataDir, manNoopProbe.backgroundRefresh.conversationId, [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:07:30Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${afterL1Fin}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[manNoopProbe.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const probeNoop = await probeTaskDossierRefreshThread(manNoopProbe.backgroundRefresh.threadId);
  assert.equal(probeNoop.result.backgroundRefresh.status, 'ok');
  assert.equal(probeNoop.result.pendingReview ?? null, null);
  assert.equal((await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId })).pendingReview, null);
  assert.equal(readFileSync(dossierPath, 'utf8'), afterL1Probe);

  // 3) syncTaskLastDossierRefreshFromArchivedThread with candidateSha256 === baseSha256 while disk advanced
  const manNoopArch = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  appendDeterministicDossierTimelineEvent({
    db,
    task: queryTasksByKeys(db, [taskKey])[taskKey],
    taskKey,
    thread: { threadId: worker.threadId, localId: 'thr-904', title: 'Layer 1 append during archive sync' },
    eventKind: 'thread_completed',
    eventKey: 'p2-2-arch-key',
    summaryText: 'Third Layer 1 append during archived unchanged refresh',
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
  });
  const afterL1Arch = readFileSync(dossierPath, 'utf8');
  writeTranscriptLogs(env.appDataDir, manNoopArch.backgroundRefresh.conversationId, [
    {
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:07:40Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${afterL1Probe}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  db.prepare('UPDATE threads SET archived = 1 WHERE thread_id = ?').run(
    manNoopArch.backgroundRefresh.threadId,
  );
  const archNoopRes = await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId });
  assert.equal(archNoopRes.backgroundRefresh.status, 'ok');
  assert.equal(archNoopRes.pendingReview, null);
  assert.equal(readFileSync(dossierPath, 'utf8'), afterL1Arch);

  // Symlink escape guard inside draft dir
  if (process.platform !== 'win32') {
    const evilTarget = join(env.tempRoot, 'outside.md');
    writeFileSync(evilTarget, 'secret', 'utf8');
    const badSha = 'f'.repeat(64);
    const linkInfo = resolveTaskDossierDraftPath({
      stateDir: env.stateDir,
      scopeKey,
      task: taskPending,
      candidateSha256: badSha,
    });
    symlinkSync(evilTarget, linkInfo.absPath);
    const symRead = readTaskDossierPendingDraft({
      stateDir: env.stateDir,
      scopeKey,
      task: taskPending,
      expectedCandidateSha256: badSha,
    });
    assert.equal(symRead.valid, false);
    rmSync(linkInfo.absPath, { force: true });
  }
  assert.throws(
    () =>
      writeTaskDossierPendingDraft({
        stateDir: env.stateDir,
        scopeKey,
        task: { localId: '../escape' },
        candidateSha256: computeDossierContentSha256('x'),
        content: 'x',
      }),
    /safe localId|invalid/i,
  );

  // Project override requireReview: false restores direct auto-overwrite despite global requireReview: true
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    dossierAutoRefresh: { requireReview: false },
  });
  const manDirect = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: localId,
  });
  const candDirect = `# [${localId}] Manual Review Gate\n\n## 背景与目标\n\nDirect overwrite when requireReview=false.\n`;
  writeTranscriptLogs(env.appDataDir, manDirect.backgroundRefresh.conversationId, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T01:08:00Z', content: 'direct' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T01:08:10Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candDirect}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[manDirect.backgroundRefresh.conversationId].state.runState = 'RUN_STATE_IDLE';
  const finDirect = await finalizeTaskDossierRefreshThread({ threadId: manDirect.backgroundRefresh.threadId });
  assert.equal(finDirect.backgroundRefresh.status, 'applied');
  assert.equal(readFileSync(dossierPath, 'utf8'), candDirect);
  assert.ok(createTaskService);
  assert.ok(resolveTaskDossierDraftDir);
});

test('P2-1 MCP manage_tasks(action="update_dossier", section="full"): stages pending_review (coordinator) when requireReview=true, skips identical bytes, keeps partial sections & default direct write', async (t) => {
  const env = createTempEnv(t, 'pt-rev-mcp-full-');
  const repoDir = join(env.tempRoot, 'repo-mcp-full');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-mcp-rev';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordId });

  const created = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Coordinator Full Gate',
    goal: 'Route coordinator full overwrite through review when enabled',
  });
  const localId = created.task.localId;
  const db = openStoreDb(env.stateDir);
  ensureTaskDossierFileInitialized({
    db,
    task: created.task,
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
  });
  const dossierPath = join(repoDir, '.agents', 'tasks', `${localId}.md`);
  const initialDiskMd = readFileSync(dossierPath, 'utf8');

  // Enable requireReview=true globally
  saveSettings({ scope: 'global', dossierAutoRefresh: { requireReview: true } });

  // 1. Real MCP stdio JSON-RPC call: update_dossier(section="full") stages draft & notifies coordinator
  const coordFullMd = `# [${localId}] Coordinator Full Gate\n\n## 背景与目标\n\nStaged via MCP update_dossier(full).\n`;
  const [rpcStagedRes] = await callMcpBatch(env, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update_dossier',
          workspacePath: repoDir,
          coordinatorId: coordId,
          taskId: localId,
          section: 'full',
          content: coordFullMd,
          reason: 'Coordinator reorganization',
        },
      },
    },
  ]);
  const stagedText = rpcStagedRes?.result?.content?.[0]?.text || '';
  assert.match(stagedText, /pending_review|View D|人工审阅/);
  assert.equal(readFileSync(dossierPath, 'utf8'), initialDiskMd, 'requireReview=true MUST NOT overwrite disk via section=full');

  const dosAfterCoord = await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId });
  assert.equal(dosAfterCoord.pendingReview.status, 'pending_review');
  assert.equal(dosAfterCoord.pendingReview.triggerSource, 'coordinator');
  assert.equal(dosAfterCoord.pendingReview.candidateContent, coordFullMd);
  const coordDraftPath = resolveTaskDossierDraftPath({
    stateDir: env.stateDir,
    scopeKey,
    task: { localId },
    candidateSha256: computeDossierContentSha256(coordFullMd),
  }).absPath;
  assert.equal(existsSync(coordDraftPath), true);

  // 2. Empty diff (identical bytes to current disk) via section=full short-circuits with noChange=true
  // WITHOUT clearing existing pending_review metadata or disk draft!
  const [rpcIdentRes] = await callMcpBatch(env, [
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update_dossier',
          workspacePath: repoDir,
          coordinatorId: coordId,
          taskId: localId,
          section: 'full',
          content: initialDiskMd,
        },
      },
    },
  ]);
  const identText = rpcIdentRes?.result?.content?.[0]?.text || '';
  assert.match(identText, /No dossier changes needed|跳过空审阅|内容一致|status:\s*ok/);
  const dosAfterIdent = await getTaskDossierForScope({ workspacePath: repoDir, taskId: localId });
  assert.equal(dosAfterIdent.pendingReview?.status, 'pending_review', 'noChange MUST preserve active pending_review');
  assert.equal(
    dosAfterIdent.pendingReview?.candidateSha256,
    computeDossierContentSha256(coordFullMd),
  );
  assert.equal(existsSync(coordDraftPath), true, 'noChange MUST NOT delete existing pending draft on disk');

  // 2b. Running background refresh guard: section=full while running MUST reject with 409 / dossier_refresh_running
  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'tok-mcp-run-guard';
  const taskRunCreated = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Running Guard Task',
    goal: 'Block coordinator overwrite while refresh is running',
  });
  const runLocalId = taskRunCreated.task.localId;
  ensureTaskDossierFileInitialized({
    db,
    task: taskRunCreated.task,
    baseDir: repoDir,
    repoRoot: repoDir,
    scopeKey,
    stateDir: env.stateDir,
  });
  const runBgRes = await executeTaskDossierAction({
    action: 'refresh_background',
    workspacePath: repoDir,
    taskId: runLocalId,
  });
  assert.equal(runBgRes.backgroundRefresh.status, 'running');
  const runningTid = runBgRes.backgroundRefresh.threadId;
  const runDossierPath = join(repoDir, '.agents', 'tasks', `${runLocalId}.md`);
  const runDiskBefore = readFileSync(runDossierPath, 'utf8');

  const [rpcRunReject] = await callMcpBatch(env, [
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'manage_tasks',
        arguments: {
          action: 'update_dossier',
          workspacePath: repoDir,
          coordinatorId: coordId,
          taskId: runLocalId,
          section: 'full',
          content: `# [${runLocalId}] Competing rewrite\n\n## 背景与目标\n\nShould be blocked.\n`,
        },
      },
    },
  ]);
  assert.equal(rpcRunReject?.result?.isError, true);
  assert.match(
    rpcRunReject?.result?.content?.[0]?.text || '',
    /当前任务正在执行后台 AI 档案刷新，请等待完成后再提交总控覆盖/,
  );
  await assert.rejects(
    () =>
      manageTasks({
        action: 'update_dossier',
        workspacePath: repoDir,
        coordinatorId: coordId,
        taskId: runLocalId,
        section: 'full',
        content: `# [${runLocalId}] Competing rewrite 2\n`,
      }),
    (err) => err?.code === 'dossier_refresh_running' && err?.statusCode === 409,
  );
  const runDossierAfter = await getTaskDossierForScope({ workspacePath: repoDir, taskId: runLocalId });
  assert.equal(runDossierAfter.backgroundRefresh?.status, 'running');
  assert.equal(runDossierAfter.backgroundRefresh?.threadId, runningTid);
  assert.equal(runDossierAfter.pendingReview, null);
  assert.equal(readFileSync(runDossierPath, 'utf8'), runDiskBefore);

  // 2c. Uninitialized dossier + mode='append' + requireReview=true stages template skeleton + appended body
  const taskAppendCreated = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordId,
    title: 'Append Template Task',
    goal: 'Ensure append initializes standard template when missing',
  });
  const appendLocalId = taskAppendCreated.task.localId;
  const appendDossierPath = join(repoDir, '.agents', 'tasks', `${appendLocalId}.md`);
  assert.equal(existsSync(appendDossierPath), false);
  const appendStaged = await manageTasks({
    action: 'update_dossier',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: appendLocalId,
    section: 'full',
    mode: 'append',
    content: '## 补充附录\n\n- Append note on uninitialized dossier.',
  });
  assert.equal(appendStaged.status, 'pending_review');
  assert.equal(appendStaged.stagedForReview, true);
  assert.equal(existsSync(appendDossierPath), false, 'Staged append MUST NOT initialize target file on disk yet');
  const appendCand = appendStaged.pendingReview?.candidateContent || '';
  assert.ok(appendCand.includes(`[${appendLocalId}]`), 'Template heading missing from staged append draft');
  assert.match(appendCand, /##\s+(?:背景与目标|Background & Goals)/);
  assert.match(appendCand, /Append note on uninitialized dossier\./);

  // 3. Partial section edit (section="solution") STILL writes directly despite requireReview=true
  const solRes = await manageTasks({
    action: 'update_dossier',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
    section: 'solution',
    content: '- Direct partial section update bypasses full-rewrite review gate.',
    reason: 'Partial architecture note',
  });
  assert.equal(solRes.ok, true);
  assert.match(readFileSync(dossierPath, 'utf8'), /Direct partial section update/);

  // 4. requireReview=false (default): update_dossier(section="full") writes directly to disk immediately
  saveSettings({ scope: 'project', workspaceKey: scopeKey, dossierAutoRefresh: { requireReview: false } });
  const directFullMd = `# [${localId}] Coordinator Full Gate\n\n## 背景与目标\n\nDirect overwrite when requireReview=false.\n`;
  const directRes = await manageTasks({
    action: 'update_dossier',
    workspacePath: repoDir,
    coordinatorId: coordId,
    taskId: localId,
    section: 'full',
    content: directFullMd,
  });
  assert.equal(directRes.ok, true);
  assert.notEqual(directRes.status, 'pending_review');
  assert.equal(readFileSync(dossierPath, 'utf8'), directFullMd);
});

test('Sidecar HTTP E2E: /api/state dossierPendingReview, /api/task_dossier pendingReview, dual-hash 409 conflicts, tamper fail-closed, apply & discard & 403 isolation', async (t) => {
  const env = createTempEnv(t, 'pt-rev-http-');
  const ls = await startMockLs(t);
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'tok-rev-http';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(env.tempRoot, join(env.tempRoot, 'agentapi.log'));

  const repoA = join(env.tempRoot, 'repo-http-a');
  const repoB = join(env.tempRoot, 'repo-http-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const scopeA = normalizeKey(repoA);

  ls.conversations['conv-ca'] = { id: 'conv-ca', state: { runState: 'RUN_STATE_IDLE' } };
  ls.conversations['conv-cb'] = { id: 'conv-cb', state: { runState: 'RUN_STATE_IDLE' } };
  await initCoordinator({ workspacePath: repoA, conversationId: 'conv-ca' });
  await initCoordinator({ workspacePath: repoB, conversationId: 'conv-cb' });

  saveSettings({
    scope: 'global',
    dossierAutoRefresh: { mode: 'milestone', cooldownMs: 60_000, requireReview: true },
  });

  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoA,
    coordinatorId: 'conv-ca',
    title: 'HTTP Review Task',
    goal: 'Test apply & discard HTTP flows',
  });
  const localId = taskRes.task.localId;
  const dbHttp = openStoreDb(env.stateDir);
  ensureTaskDossierFileInitialized({
    db: dbHttp,
    task: taskRes.task,
    baseDir: repoA,
    repoRoot: repoA,
    scopeKey: scopeA,
    stateDir: env.stateDir,
  });
  const dossierPath = join(repoA, '.agents', 'tasks', `${localId}.md`);
  const baseMd = readFileSync(dossierPath, 'utf8');
  const baseSha = computeDossierContentSha256(baseMd);

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  // 1. Trigger manual background refresh via HTTP -> finalize into pending_review
  const trig = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'refresh_background',
      workspacePath: repoA,
      coordinatorId: 'conv-ca',
      taskId: localId,
    },
  });
  assert.equal(trig.status, 200);
  const bgCid = trig.json.backgroundRefresh.conversationId;
  const bgTid = trig.json.backgroundRefresh.threadId;

  const candMd1 = `# [${localId}] HTTP Review Task\n\n## 背景与目标\n\nUpdated via manual AI.\n\n## 当前待办与路线图\n\n- [ ] Verify apply\n`;
  writeTranscriptLogs(env.appDataDir, bgCid, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T02:00:00Z', content: 'run' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T02:00:05Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candMd1}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[bgCid].state.runState = 'RUN_STATE_IDLE';
  await finalizeTaskDossierRefreshThread({ threadId: bgTid });

  // GET /api/state exposes dossierPendingReview without embedding candidateContent
  const stRes = await sidecar.request(`/api/state?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-ca`);
  assert.equal(stRes.status, 200);
  assert.equal(stRes.json.serverInfo.apiRevision, 31);
  assert.equal(stRes.json.serverInfo.capabilities.includes('task_dossier_review_approval'), true);
  assert.equal(stRes.json.tasks[0].dossierPendingReview.status, 'pending_review');
  assert.equal('candidateContent' in stRes.json.tasks[0].dossierPendingReview, false);

  // GET /api/task_dossier returns full pendingReview
  const dos1 = await sidecar.request(
    `/api/task_dossier?workspacePath=${encodeURIComponent(repoA)}&taskId=${encodeURIComponent(localId)}`,
  );
  assert.equal(dos1.status, 200);
  assert.equal(dos1.json.pendingReview.status, 'pending_review');
  assert.equal(dos1.json.pendingReview.candidateContent, candMd1);
  assert.equal(dos1.json.pendingReview.staleBase, false);
  assert.equal(dos1.json.pendingReview.draftMissing, false);
  const candSha1 = dos1.json.pendingReview.candidateSha256;

  // Cross-project 403 & POST-only 405 checks
  const getReject = await sidecar.request('/api/task_dossier_action');
  assert.equal(getReject.status, 405);
  const foreignRes = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'discard_pending_review',
      workspacePath: repoB,
      taskId: taskRes.task.taskKey,
    },
  });
  assert.equal(foreignRes.status, 403);

  // Concurrent local modification -> staleBase + dual-hash 409 conflict
  const addTodo = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'add_todo',
      workspacePath: repoA,
      taskId: localId,
      text: 'Human added todo during review',
      expectedContentSha256: baseSha,
    },
  });
  assert.equal(addTodo.status, 200);
  const newerSha = addTodo.json.dossier.contentSha256;

  const dosStale = await sidecar.request(
    `/api/task_dossier?workspacePath=${encodeURIComponent(repoA)}&taskId=${encodeURIComponent(localId)}`,
  );
  assert.equal(dosStale.json.pendingReview.staleBase, true);

  const errCurSha = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoA,
      taskId: localId,
      expectedCurrentSha256: baseSha,
      expectedCandidateSha256: candSha1,
    },
  });
  assert.equal(errCurSha.status, 409);
  assert.equal(errCurSha.json.errorCode, 'dossier_conflict');
  assert.equal(errCurSha.json.conflictReason, 'disk_mismatch');
  assert.equal(errCurSha.json.pendingReview.currentSha256, newerSha);

  const errCandSha = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoA,
      taskId: localId,
      expectedCurrentSha256: newerSha,
      expectedCandidateSha256: '0'.repeat(64),
    },
  });
  assert.equal(errCandSha.status, 409);
  assert.equal(errCandSha.json.conflictReason, 'candidate_mismatch');

  // Corrupt draft on disk -> checksum fail-closed!
  const draftFile1 = resolveTaskDossierDraftPath({
    stateDir: env.stateDir,
    scopeKey: scopeA,
    task: { localId },
    candidateSha256: candSha1,
  }).absPath;
  writeFileSync(draftFile1, '# Tampered bytes\n', 'utf8');
  const dosTampered = await sidecar.request(
    `/api/task_dossier?workspacePath=${encodeURIComponent(repoA)}&taskId=${encodeURIComponent(localId)}`,
  );
  assert.equal(dosTampered.json.pendingReview.draftMissing, true);
  assert.equal(dosTampered.json.pendingReview.checksumMismatch, true);
  const errTamper = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoA,
      taskId: localId,
      expectedCurrentSha256: newerSha,
      expectedCandidateSha256: candSha1,
    },
  });
  assert.equal(errTamper.status, 409);
  assert.equal(errTamper.json.ok, false);
  assert.equal(errTamper.json.errorCode, 'draft_checksum_mismatch');
  assert.notEqual(readFileSync(dossierPath, 'utf8'), '# Tampered bytes\n');

  // Restore valid draft bytes & confirm overwrite succeeds atomically
  writeFileSync(draftFile1, candMd1, 'utf8');
  const okApply = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoA,
      taskId: localId,
      expectedCurrentSha256: newerSha,
      expectedCandidateSha256: candSha1,
    },
  });
  assert.equal(okApply.status, 200);
  assert.equal(readFileSync(dossierPath, 'utf8'), candMd1);
  assert.equal(existsSync(draftFile1), false, 'Draft file must be deleted after apply_pending_review');
  assert.equal(okApply.json.pendingReview, null);
  assert.equal(okApply.json.backgroundRefresh.status, 'ok');
  assert.equal(okApply.json.dossier.contentSha256, candSha1);

  // Trigger another draft -> delete disk draft -> confirm apply fails closed, discard succeeds
  const trig2 = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: { action: 'refresh_background', workspacePath: repoA, coordinatorId: 'conv-ca', taskId: localId },
  });
  const bgCid2 = trig2.json.backgroundRefresh.conversationId;
  const bgTid2 = trig2.json.backgroundRefresh.threadId;
  const candMd2 = `# [${localId}] HTTP Review Task\n\n## 背景与目标\n\nDraft to discard.\n`;
  writeTranscriptLogs(env.appDataDir, bgCid2, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-03T02:10:00Z', content: 'run2' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T02:10:05Z',
      content: `${DOSSIER_BEGIN_MARKER}\n${candMd2}${DOSSIER_END_MARKER}`,
      tool_calls: [],
    },
  ]);
  ls.conversations[bgCid2].state.runState = 'RUN_STATE_IDLE';
  await finalizeTaskDossierRefreshThread({ threadId: bgTid2 });

  const candSha2 = computeDossierContentSha256(candMd2);
  const draftFile2 = resolveTaskDossierDraftPath({
    stateDir: env.stateDir,
    scopeKey: scopeA,
    task: { localId },
    candidateSha256: candSha2,
  }).absPath;
  rmSync(draftFile2, { force: true });

  const errMissing = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'apply_pending_review',
      workspacePath: repoA,
      taskId: localId,
      expectedCurrentSha256: computeDossierContentSha256(candMd1),
      expectedCandidateSha256: candSha2,
    },
  });
  assert.equal(errMissing.status, 404);
  assert.equal(errMissing.json.errorCode, 'draft_missing');

  // P3-1: discard_pending_review fails closed when expectedCandidateSha256 is missing (400) or mismatched (409)
  const errDiscardMissingSha = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'discard_pending_review',
      workspacePath: repoA,
      taskId: localId,
    },
  });
  assert.equal(errDiscardMissingSha.status, 400);
  assert.equal(errDiscardMissingSha.json.errorCode, 'invalid_request');

  const errDiscardMismatchSha = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'discard_pending_review',
      workspacePath: repoA,
      taskId: localId,
      expectedCandidateSha256: 'e'.repeat(64),
    },
  });
  assert.equal(errDiscardMismatchSha.status, 409);
  assert.equal(errDiscardMismatchSha.json.errorCode, 'dossier_conflict');

  const okDiscard = await sidecar.request('/api/task_dossier_action', {
    method: 'POST',
    body: {
      action: 'discard_pending_review',
      workspacePath: repoA,
      taskId: localId,
      expectedCandidateSha256: candSha2,
    },
  });
  assert.equal(okDiscard.status, 200);
  assert.equal(okDiscard.json.pendingReview, null);
  assert.equal(readFileSync(dossierPath, 'utf8'), candMd1);
});

test('Frontend UI integration: 3-state Settings toggle, View A clickable badge -> View D focus, line-level Diff XSS/folding, and Confirm/409/Discard flows', async (t) => {
  const serverInfo = {
    startedVersion: '2.5.1',
    diskVersion: '2.5.1',
    apiRevision: 28,
    capabilities: [
      'settings',
      'settings_save_fast',
      'compact_state_payload',
      'coordinator_tasks',
      'coordinator_task_dossier',
      'task_dossier_background_refresh',
      'task_dossier_todo_edit',
      'task_dossier_todo_advance',
      'task_dossier_todo_reorder',
      'task_dossier_review_approval',
    ],
  };

  let curMd = [
    '# [tsk-070] Review UI Task',
    '',
    '## Background & Goals',
    'ctx line 1',
    'ctx line 2',
    'ctx line 3',
    'ctx line 4',
    'ctx line 5',
    'ctx line 6',
    'ctx line 7',
    'old line removed',
    'ctx tail',
  ].join('\n');
  let curSha = 'sha-cur-001';
  let candSha = 'sha-cand-001';
  let candMd = [
    '# [tsk-070] Review UI Task',
    '',
    '## Background & Goals',
    'ctx line 1',
    'ctx line 2',
    'ctx line 3',
    'ctx line 4',
    'ctx line 5',
    'ctx line 6',
    'ctx line 7',
    'new line <script>alert(1)</script>',
    'ctx tail',
  ].join('\n');

  let activePendingReview = {
    status: 'pending_review',
    triggerSource: 'auto',
    autoReason: 'thread_completed',
    localId: 'tsk-070',
    threadId: 'pt-side-1',
    model: 'gemini-2.5-pro',
    summary: 'AI refined goal section.',
    generatedAt: '2026-12-03T03:00:00.000Z',
    baseSha256: curSha,
    currentSha256: curSha,
    candidateSha256: candSha,
    staleBase: false,
    draftMissing: false,
    candidateContent: candMd,
  };

  let settingsState = {
    dossierAutoRefresh: { mode: 'milestone', cooldownMs: 300_000, requireReview: false },
    projects: {},
  };

  let nextConflictOnce = false;
  const postPayloads = [];

  const sb = await bootReviewUiSandbox({
    workspaceUris: ['/repo-rev'],
    onFetch: async ({ url, method, body }) => {
      if (url.startsWith('/api/settings_save')) {
        postPayloads.push({ url, method, body });
        if (body.scope === 'global') {
          settingsState.dossierAutoRefresh = {
            ...settingsState.dossierAutoRefresh,
            ...body.dossierAutoRefresh,
          };
        } else if (body.scope === 'project') {
          const wk = body.workspaceKey || body.workspacePath || '/repo-rev';
          const cur = { ...(settingsState.projects[wk]?.dossierAutoRefresh || {}) };
          if (
            body.dossierAutoRefresh.requireReview === null ||
            body.dossierAutoRefresh.requireReview === '' ||
            body.dossierAutoRefresh.requireReview === 'inherit'
          ) {
            delete cur.requireReview;
          } else if (typeof body.dossierAutoRefresh.requireReview === 'boolean') {
            cur.requireReview = body.dossierAutoRefresh.requireReview;
          }
          settingsState.projects[wk] = { dossierAutoRefresh: cur };
        }
        return {
          status: 200,
          json: {
            ok: true,
            serverInfo,
            scopeKey: '/repo-rev',
            settings: settingsState,
            effective: {
              scopeKey: '/repo-rev',
              projectName: 'repo-rev',
              dossierAutoRefresh: {
                ...settingsState.dossierAutoRefresh,
                ...(settingsState.projects['/repo-rev']?.dossierAutoRefresh || {}),
              },
              hasDossierAutoRefreshProjectOverride: Boolean(
                settingsState.projects['/repo-rev']?.dossierAutoRefresh &&
                  Object.keys(settingsState.projects['/repo-rev'].dossierAutoRefresh).length > 0,
              ),
            },
          },
        };
      }
      if (url.startsWith('/api/settings')) {
        return {
          status: 200,
          json: {
            ok: true,
            serverInfo,
            scopeKey: '/repo-rev',
            settings: settingsState,
            effective: {
              scopeKey: '/repo-rev',
              projectName: 'repo-rev',
              dossierAutoRefresh: {
                ...settingsState.dossierAutoRefresh,
                ...(settingsState.projects['/repo-rev']?.dossierAutoRefresh || {}),
              },
              hasDossierAutoRefreshProjectOverride: Boolean(
                settingsState.projects['/repo-rev']?.dossierAutoRefresh &&
                  Object.keys(settingsState.projects['/repo-rev'].dossierAutoRefresh).length > 0,
              ),
            },
          },
        };
      }
      if (url.startsWith('/api/task_dossier_action')) {
        postPayloads.push({ url, method, body });
        if (body.action === 'apply_pending_review' && nextConflictOnce) {
          nextConflictOnce = false;
          curSha = 'sha-cur-002';
          activePendingReview = {
            ...activePendingReview,
            currentSha256: curSha,
            staleBase: true,
          };
          return {
            status: 409,
            json: {
              ok: false,
              statusCode: 409,
              errorCode: 'dossier_conflict',
              conflictReason: 'current_sha_mismatch',
              pendingReview: activePendingReview,
              dossier: {
                exists: true,
                content: curMd,
                markdown: curMd,
                contentSha256: curSha,
                todos: [],
                pendingReview: activePendingReview,
              },
              serverInfo,
            },
          };
        }
        if (body.action === 'apply_pending_review') {
          curMd = candMd;
          curSha = candSha;
          activePendingReview = null;
        } else if (body.action === 'discard_pending_review') {
          activePendingReview = null;
        }
        return {
          status: 200,
          json: {
            ok: true,
            action: body.action,
            pendingReview: activePendingReview,
            dossier: {
              exists: true,
              content: curMd,
              markdown: curMd,
              contentSha256: curSha,
              todos: [],
              pendingReview: activePendingReview,
              backgroundRefresh: activePendingReview ? null : { status: 'ok' },
            },
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/task_dossier')) {
        if (url.includes('taskId=tsk-071')) {
          return {
            status: 200,
            json: {
              ok: true,
              task: { taskKey: 'tsk-071', localId: 'tsk-071', title: 'Other Task', status: 'active' },
              dossier: {
                exists: true,
                content: '# [tsk-071] Other Task\n',
                markdown: '# [tsk-071] Other Task\n',
                contentSha256: 'sha-other-001',
                todos: [],
                pendingReview: null,
                backgroundRefresh: null,
              },
              pendingReview: null,
              timeline: [],
              linkedThreads: [],
              docs: [],
              serverInfo,
            },
          };
        }
        return {
          status: 200,
          json: {
            ok: true,
            task: { taskKey: 'tsk-070', localId: 'tsk-070', title: 'Review UI Task', status: 'active' },
            dossier: {
              exists: true,
              content: curMd,
              markdown: curMd,
              contentSha256: curSha,
              todos: [],
              pendingReview: activePendingReview,
              backgroundRefresh: activePendingReview ? null : { status: 'ok' },
            },
            pendingReview: activePendingReview,
            timeline: [],
            linkedThreads: [],
            docs: [],
            serverInfo,
          },
        };
      }
      if (url.startsWith('/api/state')) {
        return {
          status: 200,
          json: {
            ok: true,
            serverInfo,
            workspacePath: '/repo-rev',
            coordinator: { key: '/repo-rev', conversationId: 'conv-coord-rev' },
            tasksDigest: activePendingReview ? 'dig-pend' : 'dig-clean',
            tasks: [
              {
                taskKey: 'tsk-070',
                localId: 'tsk-070',
                title: 'Review UI Task',
                status: 'active',
                summary: 'Manual review task',
                threadIds: [],
                counts: { total: 0, running: 0, waiting: 0, completed: 0, archived: 0 },
                dossierPendingReview: activePendingReview
                  ? { status: 'pending_review', candidateSha256: activePendingReview.candidateSha256 }
                  : null,
              },
              {
                taskKey: 'tsk-071',
                localId: 'tsk-071',
                title: 'Other Task',
                status: 'active',
                summary: 'Secondary task',
                threadIds: [],
                counts: { total: 0, running: 0, waiting: 0, completed: 0, archived: 0 },
                dossierPendingReview: null,
              },
            ],
            threads: [],
            decisions: [],
          },
        };
      }
      return { status: 200, json: { ok: true, serverInfo } };
    },
  });
  t.after(() => sb.cleanup());

  assert.equal(sb.api.supportsTaskDossierReviewApproval(), true);

  // 1. Settings card global toggle & 3-state project selector across locales
  await sb.api.openSettingsScreen();
  await flushMicrotasks(6);
  const sw = sb.doc.getElementById('btn-dossier-auto-review-switch');
  const seg = sb.doc.getElementById('dossier-auto-review-seg');
  assert.equal(sw.getAttribute('aria-checked'), 'false');
  assert.equal(seg.hidden, true);

  sw.click();
  assert.equal(sw.getAttribute('aria-checked'), 'true');
  sb.doc.getElementById('btn-dossier-auto-save').click();
  await flushMicrotasks(6);
  const gSave = postPayloads.find((p) => p.url.startsWith('/api/settings_save') && p.body.scope === 'global');
  assert.equal(gSave.body.dossierAutoRefresh.requireReview, true);

  // Switch to project scope -> 3-state seg visible, click Auto Overwrite (false), save, then Follow Global (null)
  sb.doc.getElementById('btn-scope-project').click();
  await flushMicrotasks(6);
  assert.equal(seg.hidden, false);
  sb.doc.getElementById('btn-dossier-review-false').click();
  sb.doc.getElementById('btn-dossier-auto-save').click();
  await flushMicrotasks(6);
  const pSaveFalse = postPayloads.filter((p) => p.url.startsWith('/api/settings_save')).at(-1);
  assert.equal(pSaveFalse.body.dossierAutoRefresh.requireReview, false);

  sb.doc.getElementById('btn-dossier-review-inherit').click();
  sb.doc.getElementById('btn-dossier-auto-save').click();
  await flushMicrotasks(6);
  const pSaveNull = postPayloads.filter((p) => p.url.startsWith('/api/settings_save')).at(-1);
  assert.equal(pSaveNull.body.dossierAutoRefresh.requireReview, '');

  // Return to Board, test View A badge click -> opens View D focused on #dossier-review-panel
  sb.doc.getElementById('btn-settings-back').click();
  await flushMicrotasks(6);
  const revBadge = sb.doc.querySelector('button[data-action="coord-task-dossier-review"]');
  assert.ok(revBadge, 'View A card must render clickable Pending Review badge');
  revBadge.click();
  await flushMicrotasks(8);

  assert.equal(sb.api.getState().openDossierTaskKey, 'tsk-070');
  const bgBar = sb.doc.getElementById('dossier-bg-refresh-bar');
  assert.equal(bgBar.hidden, true, 'Redundant bg bar must stay hidden while pending_review panel is shown');
  const reviewPanel = sb.doc.getElementById('dossier-review-panel');
  assert.ok(reviewPanel);
  assert.ok(reviewPanel.scrollIntoViewCalls.length >= 1, 'Badge click must scroll View D review panel into focus');

  // Verify line-level Diff XSS escaping + fold toggle
  const diffBox = reviewPanel.querySelector('.pt-dossier-diff-box');
  assert.equal(diffBox.querySelectorAll('script').length, 0, 'XSS script tag must never be parsed as HTML element');
  assert.ok(diffBox.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(diffBox.innerHTML.includes('<script>alert(1)'), false);
  const addLines = diffBox.querySelectorAll('.pt-dossier-diff-line.is-add');
  const delLines = diffBox.querySelectorAll('.pt-dossier-diff-line.is-del');
  assert.equal(addLines.length, 1);
  assert.equal(delLines.length, 1);

  const foldBtn = reviewPanel.querySelector('.pt-dossier-diff-fold-btn');
  assert.ok(foldBtn, 'Long unchanged block (>5 lines) should render collapsible fold button');
  assert.equal(foldBtn.getAttribute('aria-expanded'), 'false');
  foldBtn.click();
  await flushMicrotasks(4);
  const expandedFoldBtn = sb.doc.querySelector('#dossier-review-panel .pt-dossier-diff-fold-btn');
  assert.equal(expandedFoldBtn.getAttribute('aria-expanded'), 'true');
  assert.ok(sb.doc.querySelector('#dossier-review-panel .pt-dossier-diff-fold-lines'));

  // Simulate 409 conflict on Confirm Overwrite -> inline alert, auto-refreshed SHA (staleBase=true), zero native dialogs!
  nextConflictOnce = true;
  sb.doc.getElementById('btn-dossier-review-apply').click();
  await flushMicrotasks(8);
  assert.equal(sb.nativeDialogs.length, 0);
  const conflictEl = sb.doc.querySelector('#dossier-review-panel .pt-dossier-review-alert.is-conflict');
  assert.ok(conflictEl, '409 must render inline conflict banner in #dossier-review-panel');
  assert.ok(sb.doc.querySelector('#dossier-review-panel .pt-dossier-review-alert.is-stale'), 'staleBase alert must appear');

  // P2-3: With staleBase=true, 1st click enters inline two-step confirmation without POST; Cancel / dossier change / task switch auto-reset!
  const applyBtnBeforeArm = sb.doc.getElementById('btn-dossier-review-apply');
  assert.equal(applyBtnBeforeArm.getAttribute('data-stale-armed'), '0');
  assert.equal(Boolean(sb.doc.getElementById('btn-dossier-review-cancel-confirm')), false);
  const applyPostsBefore1stClick = postPayloads.filter(
    (p) => p.url.startsWith('/api/task_dossier_action') && p.body.action === 'apply_pending_review',
  ).length;

  applyBtnBeforeArm.click();
  await flushMicrotasks(4);
  assert.equal(sb.nativeDialogs.length, 0);
  const applyPostsAfter1stClick = postPayloads.filter(
    (p) => p.url.startsWith('/api/task_dossier_action') && p.body.action === 'apply_pending_review',
  ).length;
  assert.equal(
    applyPostsAfter1stClick,
    applyPostsBefore1stClick,
    'First click on staleBase=true MUST arm inline confirmation instead of firing apply POST',
  );
  const applyBtnArmed = sb.doc.getElementById('btn-dossier-review-apply');
  const cancelConfirmBtn = sb.doc.getElementById('btn-dossier-review-cancel-confirm');
  assert.equal(applyBtnArmed.getAttribute('data-stale-armed'), '1');
  assert.ok(applyBtnArmed.className.includes('is-stale-confirm'));
  assert.match(applyBtnArmed.textContent, /Click Again to Confirm Overwrite/);
  assert.ok(cancelConfirmBtn, 'Inline Cancel confirmation button must render when armed');
  sb.api.applyLocale('zh-CN');
  assert.match(sb.doc.getElementById('btn-dossier-review-apply').textContent, /再次点击确认覆盖最新改动/);
  assert.match(sb.doc.getElementById('btn-dossier-review-cancel-confirm').textContent, /取消/);
  sb.api.applyLocale('zh-TW');
  assert.match(sb.doc.getElementById('btn-dossier-review-apply').textContent, /再次點擊確認覆寫最新異動/);
  sb.api.applyLocale('en');

  // Cancel button disarms without sending POST
  sb.doc.getElementById('btn-dossier-review-cancel-confirm').click();
  await flushMicrotasks(4);
  assert.equal(sb.doc.getElementById('btn-dossier-review-apply').getAttribute('data-stale-armed'), '0');
  assert.equal(Boolean(sb.doc.getElementById('btn-dossier-review-cancel-confirm')), false);

  // Re-arm, then advance currentSha256 (dossier changed) -> reload auto-resets armed state
  sb.doc.getElementById('btn-dossier-review-apply').click();
  await flushMicrotasks(4);
  assert.equal(sb.doc.getElementById('btn-dossier-review-apply').getAttribute('data-stale-armed'), '1');
  curSha = 'sha-cur-003';
  activePendingReview = { ...activePendingReview, currentSha256: curSha, staleBase: true };
  await sb.api.openTaskDossierDrawer('tsk-070', { view: 'overview' });
  await flushMicrotasks(6);
  assert.equal(sb.doc.getElementById('btn-dossier-review-apply').getAttribute('data-stale-armed'), '0');
  assert.equal(Boolean(sb.doc.getElementById('btn-dossier-review-cancel-confirm')), false);

  // Re-arm, switch to tsk-071 and back -> task switch auto-resets armed state
  sb.doc.getElementById('btn-dossier-review-apply').click();
  await flushMicrotasks(4);
  assert.equal(sb.doc.getElementById('btn-dossier-review-apply').getAttribute('data-stale-armed'), '1');
  await sb.api.openTaskDossierDrawer('tsk-071', { view: 'overview' });
  await flushMicrotasks(6);
  assert.equal(sb.api.getState().dossierReviewStaleConfirmKey, '');
  await sb.api.openTaskDossierDrawer('tsk-070', { view: 'overview' });
  await flushMicrotasks(6);
  assert.equal(sb.doc.getElementById('btn-dossier-review-apply').getAttribute('data-stale-armed'), '0');

  // Re-arm (1st click) -> 2nd click actually submits apply_pending_review with latest expectedCurrentSha256 & closes panel!
  sb.doc.getElementById('btn-dossier-review-apply').click();
  await flushMicrotasks(4);
  assert.equal(sb.doc.getElementById('btn-dossier-review-apply').getAttribute('data-stale-armed'), '1');
  sb.doc.getElementById('btn-dossier-review-apply').click();
  await flushMicrotasks(8);
  assert.equal(Boolean(sb.doc.getElementById('dossier-review-panel')), false);
  const applyPost = postPayloads.filter((p) => p.url.startsWith('/api/task_dossier_action')).at(-1);
  assert.equal(applyPost.method, 'POST');
  assert.equal(applyPost.body.action, 'apply_pending_review');
  assert.equal(applyPost.body.expectedCurrentSha256, 'sha-cur-003');
  assert.equal(applyPost.body.expectedCandidateSha256, candSha);

  // P2-1 View D badge 3-locale verification for triggerSource='coordinator' & discard auto-resets armed confirm
  activePendingReview = {
    status: 'pending_review',
    triggerSource: 'coordinator',
    localId: 'tsk-070',
    candidateSha256: 'sha-coord-001',
    currentSha256: curSha,
    baseSha256: 'sha-old-coord-000',
    staleBase: true,
    draftMissing: false,
    candidateContent: candMd,
  };
  await sb.api.openTaskDossierDrawer('tsk-070', { view: 'overview' });
  await flushMicrotasks(6);
  sb.api.applyLocale('en');
  assert.equal(sb.doc.querySelector('#dossier-review-panel .pt-dossier-bg-src-pill.is-coordinator').textContent, 'Coordinator');
  sb.api.applyLocale('zh-CN');
  assert.equal(sb.doc.querySelector('#dossier-review-panel .pt-dossier-bg-src-pill.is-coordinator').textContent, '总控');
  sb.api.applyLocale('zh-TW');
  assert.equal(sb.doc.querySelector('#dossier-review-panel .pt-dossier-bg-src-pill.is-coordinator').textContent, '總控');
  sb.api.applyLocale('en');
  // Arm stale confirm then click Discard Draft -> auto-disarms & discards
  sb.doc.getElementById('btn-dossier-review-apply').click();
  await flushMicrotasks(4);
  assert.equal(sb.doc.getElementById('btn-dossier-review-apply').getAttribute('data-stale-armed'), '1');
  sb.doc.getElementById('btn-dossier-review-discard').click();
  await flushMicrotasks(8);
  assert.equal(sb.api.getState().dossierReviewStaleConfirmKey, '');
  assert.equal(Boolean(sb.doc.getElementById('dossier-review-panel')), false);

  // P3-5 Frontend Diff degradation path when m * n > 250_000
  const largeOld = [
    '# Shared Prefix',
    ...Array.from({ length: 520 }, (_, i) => `old line ${i}`),
    '# Shared Suffix',
  ].join('\n');
  const largeNew = [
    '# Shared Prefix',
    ...Array.from({ length: 520 }, (_, i) => `new line ${i}`),
    '# Shared Suffix',
  ].join('\n');
  const largeDiff = sb.api.computeDossierLineDiff(largeOld, largeNew);
  assert.equal(Array.isArray(largeDiff), true);
  assert.equal(largeDiff.length, 1042);
  assert.equal(largeDiff.filter((l) => l.type === 'del').length, 520);
  assert.equal(largeDiff.filter((l) => l.type === 'add').length, 520);
  assert.equal(largeDiff[0].type, 'equal');
  assert.equal(largeDiff[0].text, '# Shared Prefix');
  assert.equal(largeDiff[1].type, 'del');
  assert.equal(largeDiff[521].type, 'add');
  assert.equal(largeDiff.at(-1).type, 'equal');
  assert.equal(largeDiff.at(-1).text, '# Shared Suffix');

  // Test draftMissing + Discard flow & 3-locale switching
  activePendingReview = {
    status: 'pending_review',
    triggerSource: 'manual',
    localId: 'tsk-070',
    candidateSha256: 'sha-miss-001',
    currentSha256: curSha,
    baseSha256: curSha,
    staleBase: false,
    draftMissing: true,
    candidateContent: '',
  };
  await sb.api.openTaskDossierDrawer('tsk-070', { view: 'overview' });
  await flushMicrotasks(8);
  assert.ok(sb.doc.querySelector('#dossier-review-panel .pt-dossier-review-alert.is-missing'));
  assert.equal(sb.doc.getElementById('btn-dossier-review-apply').disabled, true);
  assert.equal(sb.doc.getElementById('btn-dossier-review-discard').disabled, false);

  // Switch locale en -> zh-CN -> zh-TW cleanly
  sb.api.applyLocale('zh-CN');
  assert.match(sb.doc.getElementById('btn-dossier-review-discard').textContent, /舍弃/);
  sb.api.applyLocale('zh-TW');
  assert.match(sb.doc.getElementById('btn-dossier-review-discard').textContent, /捨棄/);

  sb.doc.getElementById('btn-dossier-review-discard').click();
  await flushMicrotasks(8);
  assert.equal(Boolean(sb.doc.getElementById('dossier-review-panel')), false);
  const discPost = postPayloads.filter((p) => p.url.startsWith('/api/task_dossier_action')).at(-1);
  assert.equal(discPost.body.action, 'discard_pending_review');
  assert.equal(discPost.body.expectedCandidateSha256, 'sha-miss-001');
  assert.equal(sb.nativeDialogs.length, 0);
});
