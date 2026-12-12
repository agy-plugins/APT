import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { resetDbPerfStats } from '../lib/db.mjs';
import {
  getProjectMetadata,
  listConversations,
  resetLsEndpointCache,
  resetProjectMetadataCache,
} from '../lib/ls-client.mjs';
import {
  getConversationMetaCached,
  normalizeKey,
  probeCoordinatorLiveState,
  resetCoordinatorLiveCache,
  resetStorePerfCaches,
  saveRegistry,
  syncThreads,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = resolve(THIS_DIR, '..');
const MAIN_MJS_PATH = join(WORKTREE_ROOT, 'sidecars/threads/main.mjs');
const APP_JS_PATH = join(WORKTREE_ROOT, 'sidecars/threads/app.js');
const THEME_CSS_PATH = join(WORKTREE_ROOT, 'sidecars/threads/theme.css');
const PLUGIN_JSON_PATH = join(WORKTREE_ROOT, 'plugin.json');

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function createIsolatedEnv(t, prefix = 'pt-issue93-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const brainDir = join(appDataDir, 'brain');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  t.after(() => {
    resetStorePerfCaches();
    resetTranscriptCaches();
    resetProjectMetadataCache();
    resetLsEndpointCache();
    removeTestTempDir(tempRoot);
  });
  return { tempRoot, geminiDir, appDataDir, stateDir, brainDir };
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined || v === null) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    resetProjectMetadataCache();
    resetStorePerfCaches();
    resetTranscriptCaches();
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function extractBalancedFn(source, fnName) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(`);
  const m = re.exec(source);
  assert.ok(m, `Missing function ${fnName}`);
  const start = m.index;
  let i = source.indexOf('(', start);
  let parenDepth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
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
    if (inSingle || inDouble || inTemplate) {
      if (ch === '\\') escaped = true;
      else if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === '`') inTemplate = false;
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
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTemplate = true;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) break;
    }
  }
  i = source.indexOf('{', i);
  let braceDepth = 0;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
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
    if (inSingle || inDouble || inTemplate) {
      if (ch === '\\') escaped = true;
      else if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === '`') inTemplate = false;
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
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTemplate = true;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced function ${fnName}`);
}

async function startControllableLsServer(t) {
  const counts = {
    getConversation: 0,
    listConversations: 0,
    readProject: 0,
    closedPrematurely: 0,
  };
  const getConvIds = [];
  const readProjIds = [];
  const listPayloads = [];
  let convHandler = async () => ({ conversation: { id: 'conv-default', metadata: {}, state: { runState: 'RUN_STATE_IDLE' } } });
  let listHandler = async () => ({ conversations: [] });
  let readProjHandler = async () => ({ project: null });

  const server = http.createServer((req, res) => {
    let raw = '';
    let abortedBeforeEnd = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        abortedBeforeEnd = true;
        counts.closedPrematurely += 1;
      }
    });
    req.on('end', async () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      try {
        if (p.endsWith('/GetConversation')) {
          counts.getConversation += 1;
          getConvIds.push(body.conversationId || '');
          const out = await convHandler(body, req, res);
          if (out === '__HANG__' || abortedBeforeEnd || res.writableEnded || res.destroyed) return;
          res.writeHead(out?.status || 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out?.body ?? out));
          return;
        }
        if (p.endsWith('/ListConversations')) {
          counts.listConversations += 1;
          listPayloads.push(body);
          const out = await listHandler(body, req, res);
          if (out === '__HANG__' || abortedBeforeEnd || res.writableEnded || res.destroyed) return;
          res.writeHead(out?.status || 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out?.body ?? out));
          return;
        }
        if (p.endsWith('/ReadProject')) {
          counts.readProject += 1;
          readProjIds.push(body.id || '');
          const out = await readProjHandler(body, req, res);
          if (out === '__HANG__' || abortedBeforeEnd || res.writableEnded || res.destroyed) return;
          res.writeHead(out?.status || 200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(out?.body ?? out));
          return;
        }
        if (p.endsWith('/GetModelConfig') || p.endsWith('/GetAllCascadeTrajectories')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({}));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found' }));
      } catch (err) {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message || 'mock error' }));
        }
      }
    });
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())));
  const port = server.address().port;
  return {
    address: `127.0.0.1:${port}`,
    csrfToken: 'test-csrf-93',
    counts,
    getConvIds,
    readProjIds,
    listPayloads,
    setConvHandler(fn) {
      convHandler = fn;
    },
    setListHandler(fn) {
      listHandler = fn;
    },
    setReadProjHandler(fn) {
      readProjHandler = fn;
    },
    resetCounts() {
      counts.getConversation = 0;
      counts.listConversations = 0;
      counts.readProject = 0;
      counts.closedPrematurely = 0;
      getConvIds.length = 0;
      readProjIds.length = 0;
      listPayloads.length = 0;
    },
  };
}

async function startFaithfulSidecarServer(
  t,
  { tempRoot, geminiDir, appDataDir, lsAddress, syncBudgetMs = 4500, uiToken = 'tok-p01-check' },
) {
  const sdkStub = join(tempRoot, 'faithful-sidecar-sdk.mjs');
  writeFileSync(
    sdkStub,
    `import http from 'node:http';

export class Response {
  constructor(body, { contentType = 'text/plain', status = 200, headers = {} } = {}) {
    this.body = body;
    this.contentType = contentType;
    this.status = status;
    this.headers = headers;
  }
}

export class SidecarApp {
  #token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  #port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  #apis = new Map();
  #pages = new Map();

  page(path, handler) {
    this.#pages.set(path, handler);
  }

  api(path, handler, method = 'POST') {
    if (!this.#apis.has(path)) this.#apis.set(path, new Map());
    this.#apis.get(path).set(String(method || 'GET').toUpperCase(), handler);
  }

  run() {
    // Faithful trap mirroring sidecar_sdk built-in sync route BEFORE post-run override
    this.api('/_sidecar/get-conversation-metadata', () => {
      throw new Error('BUILTIN_BLOCKING_METADATA_HANDLER_NOT_OVERRIDDEN');
    }, 'POST');

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method !== 'GET' && this.#token) {
        const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token');
        if (provided !== this.#token) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
      }
      const methodMap = this.#apis.get(url.pathname);
      if (methodMap && methodMap.has(req.method)) {
        const handler = methodMap.get(req.method);
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', async () => {
          try {
            const data = {};
            for (const [k, v] of url.searchParams.entries()) {
              if (k.toLowerCase() !== 'token') data[k] = v;
            }
            if (raw) Object.assign(data, JSON.parse(raw));
            const out = await handler(data);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err?.message || 'handler_error' }));
          }
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    globalThis.__PT_FAITHFUL_SERVER = server;
    queueMicrotask(() => {
      server.listen(this.#port, '127.0.0.1', () => {
        const addr = server.address();
        process.stdout.write('READY ' + addr.port + '\\n');
      });
    });
    return Promise.resolve(server);
  }
}
`,
    'utf8',
  );

  const loader = join(tempRoot, 'faithful-loader.mjs');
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

  const driver = join(tempRoot, 'faithful-driver.mjs');
  writeFileSync(
    driver,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(MAIN_MJS_PATH)}).href);
const shutdown = () => {
  try { globalThis.__PT_FAITHFUL_SERVER?.close(() => process.exit(0)); } catch {}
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
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-93',
        ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
        ANTIGRAVITY_SIDECAR_UI_TOKEN: uiToken,
        APT_STATE_SYNC_BUDGET_MS: String(syncBudgetMs),
      },
      { forbidDefaultHostStateDir: true },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const port = await new Promise((resolveReady, rejectReady) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      rejectReady(new Error(`Sidecar failed to start: stdout=${stdout} stderr=${stderr}`));
    }, 10_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const m = stdout.match(/READY (\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveReady(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Sidecar exited early (${code}): stderr=${stderr}`));
    });
  });

  t.after(
    () =>
      new Promise((resolveExit) => {
        if (child.exitCode !== null) {
          resolveExit();
          return;
        }
        child.once('exit', () => resolveExit());
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGTERM');
          resolveExit();
        }, 500).unref();
      }),
  );

  return {
    port,
    uiToken,
    async request(path, { method = 'GET', body, token = uiToken } = {}) {
      const headers = {};
      if (token) headers['x-sidecar-token'] = token;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      return { status: res.status, json };
    },
  };
}

function createMiniDom() {
  const listeners = new Map();
  class MiniElement {
    constructor(tagName, id = '', className = '') {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.id = id;
      this.className = className;
      this.dataset = {};
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.title = '';
      this.innerText = '';
      this._textContent = '';
      this._innerHTML = '';
      this._attrs = new Map();
      if (id) this._attrs.set('id', id);
      if (className) this._attrs.set('class', className);
      this._listeners = new Map();
      this.children = [];
      this.parentNode = null;
      this.classList = {
        _set: new Set(String(className || '').split(/\s+/).filter(Boolean)),
        add: (...cls) => {
          for (const c of cls) if (c) this.classList._set.add(c);
          this.className = [...this.classList._set].join(' ');
        },
        remove: (...cls) => {
          for (const c of cls) this.classList._set.delete(c);
          this.className = [...this.classList._set].join(' ');
        },
        toggle: (c, force) => {
          if (force === undefined) {
            if (this.classList._set.has(c)) this.classList._set.delete(c);
            else this.classList._set.add(c);
          } else if (force) this.classList._set.add(c);
          else this.classList._set.delete(c);
          this.className = [...this.classList._set].join(' ');
          return this.classList._set.has(c);
        },
        contains: (c) => this.classList._set.has(c),
      };
    }
    set innerHTML(val) {
      this._innerHTML = String(val || '');
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set textContent(val) {
      this._textContent = String(val ?? '');
      this._innerHTML = this._textContent;
    }
    get textContent() {
      return this._textContent;
    }
    setAttribute(k, v) {
      const str = String(v);
      this._attrs.set(k, str);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = str;
      }
      if (k === 'id') this.id = str;
      if (k === 'class') this.className = str;
    }
    getAttribute(k) {
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        if (camel in this.dataset) return this.dataset[camel];
      }
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    removeAttribute(k) {
      this._attrs.delete(k);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete this.dataset[camel];
      }
    }
    appendChild(child) {
      if (child) {
        child.parentNode = this;
        this.children.push(child);
      }
      return child;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
        this.parentNode = null;
      }
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      const event = { type: evt?.type || '', target: this, preventDefault() {}, stopPropagation() {}, ...evt };
      for (const fn of [...(this._listeners.get(event.type) || [])]) fn(event);
    }
    querySelector(sel) {
      if (sel.startsWith('#')) return doc.getElementById(sel.slice(1));
      if (sel.startsWith('.') && this._innerHTML.includes(sel.slice(1))) return new MiniElement('div');
      return null;
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    focus() {}
    blur() {}
    click() {
      this.dispatchEvent({ type: 'click' });
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 100, height: 24, bottom: 24, right: 100 };
    }
  }

  const byId = new Map();
  const ensureEl = (id, tag = 'div') => {
    if (!byId.has(id)) {
      byId.set(id, new MiniElement(tag, id));
    }
    return byId.get(id);
  };
  for (const id of [
    'board-screen', 'thread-screen', 'settings-screen', 'panel-title',
    'goal-card', 'goal-kicker-text', 'goal-title', 'goal-sub', 'goal-companion',
    'btn-bind', 'btn-sort', 'lbl-sort', 'lbl-tab-threads', 'lbl-tab-archived',
    'lbl-tab-library', 'tab-threads', 'tab-archived', 'tab-library',
    'threads-pane', 'archived-pane', 'library-pane', 'threads-cards',
    'o2-overview-top', 'o2-threads-list', 'decisions-panel', 'decisions-list',
    'btn-new', 'new-drawer', 'btn-close-drawer', 'lbl-drawer-title', 'f-title',
    'lbl-f-title', 'lbl-f-task', 'f-task', 'f-model', 'f-branch', 'f-mode',
    'lbl-archived-task-filter', 'archived-task-filter', 'archived-search-toolbar',
    'archived-search-input', 'btn-archived-search-clear', 'btn-archived-filter-reset',
    'btn-archived-label-menu', 'archived-label-popover', 'archived-label-menu-input',
    'archived-label-menu-list', 'archived-label-filter-bar', 'archived-search-stats',
    'archived-tasks-section', 'chat-input', 'btn-send', 'chat-stream',
    'lbl-back', 'btn-sync-coord', 'btn-archive-cur', 'btn-popout-cur',
    'toast-detail-close', 'thread-toast-detail-close', 'pt-modal-close',
    'btn-codex-refresh', 'btn-claude-refresh', 'pt-composer-quote-preview',
    'pt-ctx-popover', 'ext-session-meta-bar', 'composer-wrap', 'ext-readonly-footer',
    'btn-ext-archive-cur', 'btn-ext-detail-refresh', 'archived-task-filter-wrap',
    'coord-tasks-modal-box', 'coord-tasks-modal-form', 'coord-tasks-modal-title-input',
    'coord-tasks-modal-issue-input', 'coord-tasks-modal-issue-hint',
    'coord-tasks-modal-labels-wrap', 'coord-tasks-modal-labels-count',
    'coord-tasks-modal-labels-editor', 'coord-tasks-modal-labels-chips',
    'coord-tasks-modal-labels-input', 'coord-tasks-modal-labels-hint',
    'coord-tasks-modal-labels-err', 'coord-tasks-modal-status-wrap',
    'coord-tasks-modal-status', 'coord-tasks-modal-summary-input',
    'coord-tasks-modal-link-box', 'coord-tasks-modal-link-hint',
    'coord-tasks-modal-assign-wrap', 'coord-tasks-modal-assign-select',
    'coord-tasks-modal-link-list', 'coord-tasks-modal-archive-info',
    'lbl-lib-mem', 'btn-watchdog-patrol', 'lbl-wd-patrol',
    'btn-card-coord', 'btn-rebind-coord', 'btn-settings', 'btn-board-scroll-top',
  ]) {
    ensureEl(id);
  }
  const boardBodyEl = ensureEl('board-body');
  boardBodyEl.scrollTop = 0;

  const doc = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: new MiniElement('html'),
    body: new MiniElement('body'),
    activeElement: null,
    getElementById: (id) => ensureEl(id),
    querySelector: (sel) => {
      if (sel === '.board-body') return boardBodyEl;
      if (sel === '.composer-wrap') return ensureEl('composer-wrap');
      if (sel.startsWith('#')) return ensureEl(sel.slice(1));
      return null;
    },
    querySelectorAll: () => [],
    createElement: (tag) => new MiniElement(tag),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    dispatchEvent: (evt) => {
      const event = { type: evt?.type || '', ...evt };
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
    },
  };
  return { doc, ensureEl };
}

test('[P0-1] Async /_sidecar/get-conversation-metadata override eliminates execFileSync, coalesces concurrent calls, caches hits & timeouts cleanly', async (t) => {
  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/);

  const env = createIsolatedEnv(t, 'pt-p01-');
  const ls = await startControllableLsServer(t);
  let hangResolvers = [];
  ls.setConvHandler(async (body) => {
    if (body.conversationId === 'conv-p01-fast') {
      await new Promise((r) => setTimeout(r, 90));
      return {
        conversation: {
          id: 'conv-p01-fast',
          metadata: { projectId: 'proj-p01-fast' },
        },
      };
    }
    if (body.conversationId === 'conv-p01-hang') {
      return new Promise((r) => hangResolvers.push(() => r({ conversation: {} })));
    }
    if (body.conversationId === 'conv-p01-missing-empty') {
      return {};
    }
    return { conversation: { id: body.conversationId, metadata: {} } };
  });
  t.after(() => {
    for (const r of hangResolvers) r();
    hangResolvers = [];
  });

  const sidecar = await startFaithfulSidecarServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
  });

  // Token protection preserved by SidecarApp
  const unauth = await sidecar.request('/_sidecar/get-conversation-metadata', {
    method: 'POST',
    body: { conversationId: 'conv-p01-fast' },
    token: 'wrong-token',
  });
  assert.equal(unauth.status, 401);

  // 1) 6 concurrent metadata calls coalesce to 1 LS GetConversation RPC
  const batch = await Promise.all(
    Array.from({ length: 6 }, () =>
      sidecar.request('/_sidecar/get-conversation-metadata', {
        method: 'POST',
        body: { conversationId: 'conv-p01-fast' },
      }),
    ),
  );
  for (const r of batch) {
    assert.equal(r.status, 200);
    assert.equal(r.json?.response?.conversationMetadata?.metadata?.projectId, 'proj-p01-fast');
  }
  assert.equal(ls.counts.getConversation, 1, '6 concurrent /_sidecar/get-conversation-metadata must coalesce to 1 RPC');

  // 2) Positive 15s cache hit avoids extra RPC, and missing conversation emits metadata_unavailable (P2-1)
  const cachedHit = await sidecar.request('/_sidecar/get-conversation-metadata', {
    method: 'POST',
    body: { conversationId: 'conv-p01-fast' },
  });
  assert.equal(cachedHit.json?.response?.conversationMetadata?.metadata?.projectId, 'proj-p01-fast');
  assert.equal(cachedHit.json?.error, undefined, 'Valid cached metadata must not set error field');
  assert.equal(ls.counts.getConversation, 1, 'Positive cache must avoid duplicate GetConversation RPC');

  const emptyConvRes = await sidecar.request('/_sidecar/get-conversation-metadata', {
    method: 'POST',
    body: { conversationId: 'conv-p01-missing-empty' },
  });
  assert.equal(emptyConvRes.status, 200);
  assert.deepEqual(emptyConvRes.json, {
    error: 'metadata_unavailable',
    response: { conversationMetadata: { metadata: {} } },
  });
  assert.equal(ls.counts.getConversation, 2);

  // 3) Hanging conversation metadata times out non-blockingly while sibling HTTP route responds rapidly,
  //    then subsequent call hits negative cache immediately without new LS RPC
  const hangReqPromise = sidecar.request('/_sidecar/get-conversation-metadata', {
    method: 'POST',
    body: { conversationId: 'conv-p01-hang' },
  });
  await new Promise((r) => setTimeout(r, 100));
  const tModelStart = Date.now();
  const siblingModels = await sidecar.request('/api/models');
  const siblingElapsed = Date.now() - tModelStart;
  assert.equal(siblingModels.status, 200);
  assert.ok(siblingElapsed < 400, `Event loop must stay non-blocking during metadata timeout (took ${siblingElapsed}ms)`);

  const hangRes = await hangReqPromise;
  assert.equal(hangRes.status, 200);
  assert.deepEqual(hangRes.json, {
    error: 'metadata_unavailable',
    response: { conversationMetadata: { metadata: {} } },
  });
  const countAfterHang = ls.counts.getConversation;

  const tNegStart = Date.now();
  const negHit = await sidecar.request('/_sidecar/get-conversation-metadata', {
    method: 'POST',
    body: { conversationId: 'conv-p01-hang' },
  });
  const negElapsed = Date.now() - tNegStart;
  assert.equal(negHit.status, 200);
  assert.deepEqual(negHit.json, {
    error: 'metadata_unavailable',
    response: { conversationMetadata: { metadata: {} } },
  });
  assert.ok(negElapsed < 200, `Negative cache hit must respond rapidly (took ${negElapsed}ms)`);
  assert.equal(ls.counts.getConversation, countAfterHang, 'Negative cache must suppress duplicate hung LS RPC');
});

test('[P0-2] ListConversations supports timeout socket destruction, 8000ms default timeout, 6-project global coalescing, exponential backoff (20s->40s->60s) with force bypass, and recovery reset', async (t) => {
  const env = createIsolatedEnv(t, 'pt-p02-');
  const ls = await startControllableLsServer(t);

  // 1) Explicit timeout destroys hung HTTP socket cleanly
  let socketClosedOnServer = false;
  const hungServer = http.createServer((req, res) => {
    req.on('close', () => {
      if (!res.writableEnded) socketClosedOnServer = true;
    });
  });
  await new Promise((r) => hungServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => hungServer.close(() => r())));

  const tAbort0 = Date.now();
  await assert.rejects(
    () =>
      listConversations(
        { includeArchived: false },
        {
          timeoutMs: 120,
          endpoint: { address: `127.0.0.1:${hungServer.address().port}`, csrfToken: 't' },
        },
      ),
    (err) => err?.code === 'ETIMEDOUT' || /timed out/i.test(String(err?.message || '')),
  );
  const abortElapsed = Date.now() - tAbort0;
  assert.ok(abortElapsed < 600, `listConversations explicit timeout must abort promptly (${abortElapsed}ms)`);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(socketClosedOnServer, true, 'Timed-out ListConversations must destroy underlying socket');

  const lsClientSrc = readFileSync(join(WORKTREE_ROOT, 'lib/ls-client.mjs'), 'utf8');
  assert.match(lsClientSrc, /const LIST_CONVERSATIONS_DEFAULT_TIMEOUT_MS = 8000;/);

  // Also test caller AbortSignal safely tears down hung request & cleans listener
  socketClosedOnServer = false;
  const abortCtrl = new AbortController();
  const abortTimer = setTimeout(() => abortCtrl.abort(), 80);
  t.after(() => clearTimeout(abortTimer));
  await assert.rejects(
    () =>
      listConversations(
        { includeArchived: false },
        {
          signal: abortCtrl.signal,
          endpoint: { address: `127.0.0.1:${hungServer.address().port}`, csrfToken: 't' },
        },
      ),
    (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
  );
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(socketClosedOnServer, true, 'Caller AbortSignal must destroy hung ListConversations socket');

  // 2) Seed 6 repos with eligible archived AGY threads + 1 repo (repo0) with 0 archived threads
  const repo0 = join(env.tempRoot, 'repo-0');
  initGitRepo(repo0);
  const repos = Array.from({ length: 6 }, (_, i) => {
    const dir = join(env.tempRoot, `repo-${i + 1}`);
    initGitRepo(dir);
    return dir;
  });

  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
    },
    async () => {
      const oldArchivedIso = new Date(Date.now() - 60_000).toISOString();
      const threads = {};
      const coordinators = {};
      coordinators[normalizeKey(repo0)] = {
        conversationId: 'conv-coord-0',
        workspacePath: repo0,
        repoRoot: repo0,
        projectId: 'proj-0',
      };
      repos.forEach((dir, idx) => {
        const n = idx + 1;
        const sk = normalizeKey(dir);
        coordinators[sk] = {
          conversationId: `conv-coord-${n}`,
          workspacePath: dir,
          repoRoot: dir,
          projectId: `proj-${n}`,
        };
        threads[`pt-arch-${n}`] = {
          threadId: `pt-arch-${n}`,
          localId: `thr-00${n}`,
          projectSeq: 1,
          workspaceKey: sk,
          workspacePath: dir,
          repoRoot: dir,
          conversationId: `conv-arch-${n}`,
          coordinatorId: `conv-coord-${n}`,
          engine: 'antigravity',
          title: `Archived ${n}`,
          archived: true,
          archivedAt: oldArchivedIso,
          lastSyncedStepIndex: 2,
          archivedMaxStepIndex: 2,
          updatedAt: oldArchivedIso,
          createdAt: oldArchivedIso,
        };
      });
      saveRegistry({ coordinators, threads, tasks: {}, decisions: {} });

      // repo0 with 0 archived AGY threads skips ListConversations in 0 RPCs
      ls.resetCounts();
      await syncThreads({ workspacePath: repo0 });
      assert.equal(ls.counts.listConversations, 0, '0 archived AGY threads must skip ListConversations');

      // 6 concurrent projects coalesce into 1 global ListConversations RPC
      ls.setListHandler(async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { conversations: [] };
      });
      await Promise.all(repos.map((dir) => syncThreads({ workspacePath: dir })));
      assert.equal(ls.counts.listConversations, 1, '6 concurrent scopes must coalesce into 1 global ListConversations RPC');

      // Exponential backoff (20s -> 40s -> 60s cap) + force bypass + recovery reset via deterministic Date.now
      resetStorePerfCaches();
      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;
      try {
        ls.resetCounts();
        ls.setListHandler(async () => ({ status: 500, body: { error: 'busy' } }));

        // Failure #1 -> 20s backoff
        await syncThreads({ workspacePath: repos[0] });
        assert.equal(ls.counts.listConversations, 1);

        // Within 20s window on different scope -> skipped (0 RPC)
        fakeNow += 19_000;
        await syncThreads({ workspacePath: repos[1] });
        assert.equal(ls.counts.listConversations, 1, 'Global backoff must block retries before 20s across all scopes');

        // At 20s -> retries & fails (#2 -> 40s backoff)
        fakeNow += 1_500;
        await syncThreads({ workspacePath: repos[2] });
        assert.equal(ls.counts.listConversations, 2);

        fakeNow += 39_000;
        await syncThreads({ workspacePath: repos[3] });
        assert.equal(ls.counts.listConversations, 2, 'Global backoff must enforce 40s on failure #2');

        // At 40s -> fails (#3 -> 60s cap)
        fakeNow += 1_500;
        await syncThreads({ workspacePath: repos[4] });
        assert.equal(ls.counts.listConversations, 3);

        fakeNow += 59_000;
        await syncThreads({ workspacePath: repos[5] });
        assert.equal(ls.counts.listConversations, 3, 'Global backoff must enforce 60s cap on failure #3');

        // forceArchivedReconcile: true (force: true) MUST bypass backoff window & reset backoff on success (P2-3)
        ls.setListHandler(async () => ({ conversations: [] }));
        await syncThreads({ workspacePath: repos[0], forceArchivedReconcile: true });
        assert.equal(ls.counts.listConversations, 4, 'forceArchivedReconcile must bypass active global backoff');

        // Advance 26s (> 25s positive cache & > 12s scope throttle) -> normal poll executes cleanly with backoff cleared
        fakeNow += 26_000;
        await syncThreads({ workspacePath: repos[2] });
        assert.equal(ls.counts.listConversations, 5, 'Successful forced probe must reset global backoff immediately');
      } finally {
        Date.now = realNow;
      }
    },
  );
});

test('[P1-1 rev] Reconcile reviving archived thread directly into RUNNING/WAITING must surface immediately in syncThreads snapshot without disappearing', async (t) => {
  const env = createIsolatedEnv(t, 'pt-revive-run-');
  const ls = await startControllableLsServer(t);
  const repoRun = join(env.tempRoot, 'repo-revive-run');
  initGitRepo(repoRun);

  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
    },
    async () => {
      const oldArchivedIso = new Date(Date.now() - 60_000).toISOString();
      const nowIso = new Date().toISOString();
      const sk = normalizeKey(repoRun);
      saveRegistry({
        coordinators: {
          [sk]: {
            conversationId: 'conv-coord-revrun',
            workspacePath: repoRun,
            repoRoot: repoRun,
            projectId: 'proj-revrun',
          },
        },
        threads: {
          'pt-revrun-1': {
            threadId: 'pt-revrun-1',
            localId: 'thr-001',
            projectSeq: 1,
            workspaceKey: sk,
            workspacePath: repoRun,
            repoRoot: repoRun,
            conversationId: 'conv-revrun-1',
            coordinatorId: 'conv-coord-revrun',
            engine: 'antigravity',
            title: 'Revived Running Worker',
            archived: true,
            archivedAt: oldArchivedIso,
            lastSyncedStepIndex: 2,
            archivedMaxStepIndex: 2,
            updatedAt: oldArchivedIso,
            createdAt: oldArchivedIso,
          },
        },
        tasks: {},
        decisions: {},
      });

      ls.setConvHandler(async (body) => ({
        conversation: { id: body.conversationId, metadata: { projectId: 'proj-revrun' }, state: { runState: 'RUN_STATE_IDLE' } },
      }));
      ls.setListHandler(async () => ({
        conversations: [
          {
            id: 'conv-revrun-1',
            annotations: { tags: ['project-thread'], archived: false },
            state: { runState: 'RUN_STATE_RUNNING', updateTime: nowIso },
          },
        ],
      }));

      resetDbPerfStats();
      const snap = await syncThreads({ workspacePath: repoRun });
      const activeIds = (snap.threads || []).filter((x) => !x.archived).map((x) => x.threadId);
      assert.equal(activeIds.includes('pt-revrun-1'), true, 'Revived RUNNING thread must appear immediately in active threads snapshot');
    },
  );
});

test('[P0-3 / P2-4] getConversationMetaCached coalesces by timeout tier, shields 1200ms timeout from 10s negative cache, and prevents 0-active-thread sync_timeout', async (t) => {
  const env = createIsolatedEnv(t, 'pt-p03-');
  const ls = await startControllableLsServer(t);
  let hangMetaResolvers = [];
  ls.setConvHandler(async (body) => {
    if (body.conversationId === 'conv-meta-slow-1' || body.conversationId === 'conv-meta-default-timeout' || body.conversationId === 'conv-host-home' || body.conversationId === 'conv-coord-home' || body.conversationId === 'conv-worker-busy') {
      return new Promise((r) => hangMetaResolvers.push(() => r({ conversation: {} })));
    }
    if (body.conversationId === 'conv-p24-tier') {
      await new Promise((r) => setTimeout(r, 250));
      return { conversation: { id: 'conv-p24-tier', metadata: { projectId: 'proj-p24-ok' } } };
    }
    return { conversation: { id: body.conversationId, metadata: {} } };
  });
  t.after(() => {
    for (const r of hangMetaResolvers) r();
    hangMetaResolvers = [];
  });

  // 1) Unit contracts:
  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
    },
    async () => {
      // 1a) Short timeout (< CONV_META_TIMEOUT_MS=3000) coalesces concurrent short calls AND does NOT poison 10s negative cache
      ls.resetCounts();
      const shortBatch = await Promise.all(
        Array.from({ length: 6 }, () => getConversationMetaCached('conv-meta-slow-1', { timeoutMs: 120 })),
      );
      for (const item of shortBatch) assert.equal(item.projectId, '');
      assert.equal(ls.counts.getConversation, 1, '6 concurrent 120ms calls must coalesce to 1 RPC');

      await getConversationMetaCached('conv-meta-slow-1', { timeoutMs: 120 });
      assert.equal(ls.counts.getConversation, 2, 'Short <3000ms timeout must NOT write 10s negative cache');

      // 1b) Longer timeout (3000ms) MUST NOT coalesce onto in-flight shorter 120ms flight, and resolves cleanly
      ls.resetCounts();
      const shortP = getConversationMetaCached('conv-p24-tier', { timeoutMs: 120 });
      await new Promise((r) => setTimeout(r, 20));
      const longP = getConversationMetaCached('conv-p24-tier', { timeoutMs: 3000 });
      const [shortRes, longRes] = await Promise.all([shortP, longP]);
      assert.equal(shortRes.projectId, '', '120ms caller times out cleanly without stalling');
      assert.equal(longRes.projectId, 'proj-p24-ok', '3000ms caller must bypass shorter 120ms flight and succeed');

      // 1c) Standard >= 3000ms timeout coalesces AND writes 10s negative cache
      ls.resetCounts();
      const stdBatch = await Promise.all(
        Array.from({ length: 4 }, () => getConversationMetaCached('conv-meta-default-timeout')),
      );
      for (const item of stdBatch) assert.equal(item.projectId, '');
      assert.equal(ls.counts.getConversation, 1, 'Concurrent 3000ms calls coalesce to 1 RPC');

      const tNeg0 = Date.now();
      const negSecond = await getConversationMetaCached('conv-meta-default-timeout');
      assert.equal(negSecond.projectId, '');
      assert.ok(Date.now() - tNeg0 < 30, '10s negative cache must serve subsequent >=3000ms timeout calls immediately');
      assert.equal(ls.counts.getConversation, 1, '10s negative cache must suppress repeat GetConversation');
    },
  );

  // 2) Full Sidecar /api/state E2E: Home (0 active threads, bound coordinator, hung GetConversation) stays non-degraded under budget
  const homeRepo = join(env.tempRoot, 'home-repo');
  const busyRepo = join(env.tempRoot, 'busy-repo');
  initGitRepo(homeRepo);
  initGitRepo(busyRepo);
  const projDir = join(env.geminiDir, 'config', 'projects');
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, 'proj-home-0.json'), JSON.stringify({ id: 'proj-home-0', name: 'Home' }), 'utf8');

  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
    },
    async () => {
      const nowIso = new Date().toISOString();
      saveRegistry({
        coordinators: {
          [normalizeKey(homeRepo)]: {
            conversationId: 'conv-coord-home',
            workspacePath: homeRepo,
            repoRoot: homeRepo,
            projectId: 'proj-home-0',
            projectName: 'Home',
          },
          [normalizeKey(busyRepo)]: {
            conversationId: 'conv-coord-busy',
            workspacePath: busyRepo,
            repoRoot: busyRepo,
            projectId: 'proj-busy-1',
            projectName: 'Busy',
          },
        },
        threads: {
          'pt-busy-1': {
            threadId: 'pt-busy-1',
            localId: 'thr-001',
            projectSeq: 1,
            workspaceKey: normalizeKey(busyRepo),
            workspacePath: busyRepo,
            repoRoot: busyRepo,
            conversationId: 'conv-worker-busy',
            coordinatorId: 'conv-coord-busy',
            engine: 'antigravity',
            title: 'Hung worker',
            status: 'RUNNING',
            bucket: 'working',
            archived: false,
            updatedAt: nowIso,
            createdAt: nowIso,
          },
        },
        tasks: {},
        decisions: {},
      });
    },
  );

  const sidecar = await startFaithfulSidecarServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    syncBudgetMs: 5200,
  });

  // Trigger degraded sync_timeout on busyRepo (which has an active hung worker thread)
  const busyRes = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(busyRepo)}&coordinatorId=conv-coord-busy`,
  );
  assert.equal(busyRes.status, 200);
  assert.equal(busyRes.json.degraded, true);
  assert.equal(busyRes.json.degradedReason, 'sync_timeout');

  // Home (0 active threads, bound coordinator) must NOT degrade despite hung host+coord GetConversation & busy sibling
  ls.resetCounts();
  const homeCold = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(homeRepo)}&conversationId=conv-host-home&coordinatorId=conv-coord-home`,
  );
  assert.equal(homeCold.status, 200);
  assert.equal(Boolean(homeCold.json.degraded), false, '0-active-thread bound Home project must NOT falsely degrade to sync_timeout');
  assert.equal(homeCold.json.coordinator?.conversationId, 'conv-coord-home');

  const tWarm0 = Date.now();
  const homeWarm = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(homeRepo)}&conversationId=conv-host-home&coordinatorId=conv-coord-home`,
  );
  assert.equal(homeWarm.status, 200);
  assert.equal(Boolean(homeWarm.json.degraded), false);
  assert.ok(Date.now() - tWarm0 < 1600, 'Home bound scope must complete promptly within non-critical fast timeout & live backoff');
});

test('[P1-1] probeCoordinatorLiveState tiered TTL + exponential backoff & getProjectMetadata disk-first / single-flight / backoff', async (t) => {
  const env = createIsolatedEnv(t, 'pt-p11-');
  const ls = await startControllableLsServer(t);

  // 1) probeCoordinatorLiveState tiered TTL + exponential backoff (5s -> 15s -> 30s -> 60s) + success reset
  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
    },
    async () => {
      resetCoordinatorLiveCache();
      let idleCount = 0;
      const idleGetConv = async (id) => {
        idleCount += 1;
        return {
          conversation: {
            id,
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T10:00:00.000Z' },
          },
        };
      };
      const baseNow = 1_790_000_000_000;
      await Promise.all([
        probeCoordinatorLiveState('coord-idle-1', { nowMs: baseNow, getConversation: idleGetConv }),
        probeCoordinatorLiveState('coord-idle-1', { nowMs: baseNow, getConversation: idleGetConv }),
      ]);
      assert.equal(idleCount, 1, 'Concurrent live probe calls must single-flight');
      await probeCoordinatorLiveState('coord-idle-1', { nowMs: baseNow + 2999, getConversation: idleGetConv });
      assert.equal(idleCount, 1, 'IDLE coordinator state must reuse 3000ms tiered TTL cache');
      await probeCoordinatorLiveState('coord-idle-1', { nowMs: baseNow + 3000, getConversation: idleGetConv });
      assert.equal(idleCount, 2, 'IDLE coordinator cache must refresh at >= 3000ms');

      // Failure exponential backoff: 5s -> 15s -> 30s -> 60s
      let failCalls = 0;
      const failGetConv = async () => {
        failCalls += 1;
        throw new Error('HTTP 503 unavailable');
      };
      let res = await probeCoordinatorLiveState('coord-fail-1', { nowMs: baseNow, getConversation: failGetConv });
      assert.equal(res, null);
      assert.equal(failCalls, 1);

      await probeCoordinatorLiveState('coord-fail-1', { nowMs: baseNow + 4999, getConversation: failGetConv });
      assert.equal(failCalls, 1, 'Must stay in 5s backoff before +5000ms');
      await probeCoordinatorLiveState('coord-fail-1', { nowMs: baseNow + 5000, getConversation: failGetConv });
      assert.equal(failCalls, 2);

      await probeCoordinatorLiveState('coord-fail-1', { nowMs: baseNow + 5000 + 14_999, getConversation: failGetConv });
      assert.equal(failCalls, 2, 'Must escalate to 15s backoff');
      await probeCoordinatorLiveState('coord-fail-1', { nowMs: baseNow + 20_000, getConversation: failGetConv });
      assert.equal(failCalls, 3);

      await probeCoordinatorLiveState('coord-fail-1', { nowMs: baseNow + 20_000 + 29_999, getConversation: failGetConv });
      assert.equal(failCalls, 3, 'Must escalate to 30s backoff');
      await probeCoordinatorLiveState('coord-fail-1', { nowMs: baseNow + 50_000, getConversation: failGetConv });
      assert.equal(failCalls, 4);

      await probeCoordinatorLiveState('coord-fail-1', { nowMs: baseNow + 50_000 + 59_999, getConversation: failGetConv });
      assert.equal(failCalls, 4, 'Must cap at 60s backoff');

      // Recover at >= 60s and confirm backoff resets
      const okState = await probeCoordinatorLiveState('coord-fail-1', {
        nowMs: baseNow + 110_000,
        getConversation: async (id) => ({
          conversation: { id, state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-10T10:02:00.000Z' } },
        }),
      });
      assert.equal(okState.isRunning, true);
      await probeCoordinatorLiveState('coord-fail-1', {
        nowMs: baseNow + 110_000 + 1200,
        getConversation: failGetConv,
      });
      assert.equal(failCalls, 5, 'Successful probe must reset backoff');
    },
  );

  // 2) getProjectMetadata disk-first + single-flight + exponential failure cache
  const projDir = join(env.geminiDir, 'config', 'projects');
  mkdirSync(projDir, { recursive: true });
  writeFileSync(join(projDir, 'proj-disk-first.json'), JSON.stringify({ id: 'proj-disk-first', name: 'Disk Priority' }), 'utf8');

  await withEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
    },
    async () => {
      ls.resetCounts();
      const diskMeta = await getProjectMetadata('proj-disk-first');
      assert.equal(diskMeta.ok, true);
      assert.equal(diskMeta.source, 'disk');
      assert.equal(diskMeta.name, 'Disk Priority');
      assert.equal(ls.counts.readProject, 0, 'Disk-first getProjectMetadata must skip ReadProject');

      // Missing disk file: 6 concurrent callers coalesce to 1 ReadProject RPC
      ls.setReadProjHandler(async (body) => {
        await new Promise((r) => setTimeout(r, 60));
        return { project: { id: body.id, name: 'Remote LS Name' } };
      });
      const conc = await Promise.all(
        Array.from({ length: 6 }, () => getProjectMetadata('proj-missing-disk')),
      );
      for (const m of conc) assert.equal(m.name, 'Remote LS Name');
      assert.equal(ls.counts.readProject, 1, 'Concurrent getProjectMetadata misses must coalesce to 1 ReadProject');

      // Failing ReadProject escalates negative TTL 15s -> 30s -> 60s
      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;
      try {
        ls.resetCounts();
        ls.setReadProjHandler(async () => ({ status: 500, body: { error: 'read_err' } }));
        await getProjectMetadata('proj-fail-1');
        assert.equal(ls.counts.readProject, 1);
        fakeNow += 14_000;
        await getProjectMetadata('proj-fail-1');
        assert.equal(ls.counts.readProject, 1, 'Must reuse 15s fail cache');
        fakeNow += 1_500;
        await getProjectMetadata('proj-fail-1');
        assert.equal(ls.counts.readProject, 2);
        fakeNow += 29_000;
        await getProjectMetadata('proj-fail-1');
        assert.equal(ls.counts.readProject, 2, 'Must escalate to 30s fail cache');
      } finally {
        Date.now = realNow;
      }
    },
  );
});

test('[P1-2 / P2] Frontend VM booting state prevents false unbound flash, blocks pre-boot focus races, staggers aux requests, preserves scope epochs, dedups metadata/updates, and keeps CSS/I18N/rev41 contracts', async (t) => {
  const appSrc = readFileSync(APP_JS_PATH, 'utf8');
  const cssSrc = readFileSync(THEME_CSS_PATH, 'utf8');
  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  const pluginJson = JSON.parse(readFileSync(PLUGIN_JSON_PATH, 'utf8'));

  new vm.Script(appSrc, { filename: 'app.js' });
  assert.match(pluginJson.version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/);
  const revMatch = mainSrc.match(/const\s+SERVER_API_REVISION\s*=\s*(\d+)\s*;/);
  assert.equal(Number(revMatch?.[1]), 41);
  const capsMatch = mainSrc.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[([\s\S]*?)\];/);
  const capsList = new Function(`return [${capsMatch[1]}];`)();
  assert.equal(capsList.length, 51);
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 41);

  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/infinite/g) || []).length, 19);
  assert.equal((cssNoComments.match(/transition\s*:\s*all\b/gi) || []).length, 0);
  assert.equal((cssNoComments.match(/var\(--pt-surface\)/g) || []).length, 0);
  assert.equal(cssSrc.includes('\u00B7'), false);
  assert.equal(appSrc.includes('\u00B7'), false);

  const i18nMatch = appSrc.match(/const\s+I18N\s*=\s*(\{[\s\S]*?\n  \});/);
  const i18n = new Function(`return ${i18nMatch[1]}`)();
  const walkLeafKeys = (obj, prefix = '') => {
    let keys = [];
    for (const k of Object.keys(obj).sort()) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (obj[k] && typeof obj[k] === 'object' && !Array.isArray(obj[k])) {
        keys = keys.concat(walkLeafKeys(obj[k], next));
      } else {
        keys.push(next);
      }
    }
    return keys;
  };
  const enLeaf = walkLeafKeys(i18n.en);
  assert.deepEqual(walkLeafKeys(i18n['zh-CN']), enLeaf);
  assert.deepEqual(walkLeafKeys(i18n['zh-TW']), enLeaf);

  // Helper to boot full app.js VM sandbox with deferred workspace/state & host metadata control + strict timer cleanup (P2-9)
  async function bootAppWithDeferredGates({
    stateSnapAfterLoad = null,
    fetchHandler = null,
    getWorkspaceUris = null,
    getConversationMetadata = null,
    hostConvId = 'conv-host-1',
    hostMetaTimeoutMs = null,
  } = {}) {
    const { doc } = createMiniDom();
    const winListeners = new Map();
    let resolveWsUris = null;
    let resolveStateFetch = null;
    const requestedUrls = [];
    const fetchOrder = [];
    const trackedTimers = new Set();

    const cleanupTimers = () => {
      for (const tid of trackedTimers) clearTimeout(tid);
      trackedTimers.clear();
    };
    t.after(cleanupTimers);

    let modifiedSrc = appSrc;
    if (Number.isFinite(Number(hostMetaTimeoutMs)) && Number(hostMetaTimeoutMs) > 0) {
      modifiedSrc = modifiedSrc.replace(
        /const HOST_META_TIMEOUT_MS = \d+;/,
        `const HOST_META_TIMEOUT_MS = ${Number(hostMetaTimeoutMs)};`,
      );
    }
    const instrumented = modifiedSrc.replace(
      /\n\s*start\(\);\s*\n\s*\}\)\(\);\s*$/,
      `\n  globalThis.__PT_93_HOOKS = {\n` +
        `    startPromise: start(),\n` +
        `    applyLocale,\n` +
        `    renderGoalCompanion,\n` +
        `    renderBoard,\n` +
        `    syncHostConversationScope,\n` +
        `    resetScopeOnWorkspaceChange,\n` +
        `    resetScopeOnConversationChange,\n` +
        `    loadPluginUpdateStatus,\n` +
        `    refreshBoard,\n` +
        `    getBootFlags: () => ({ boardBooting, hasCompletedFirstBoardLoad, boardInitErrorActive, scopeEpoch, hostProjectId, lastHostConvId, hostConvMetaInFlightSize: hostConvMetaInFlight.size, pluginUpdateStatusInFlightActive: Boolean(pluginUpdateStatusInFlight), pluginUpdateVersion: pluginUpdateState?.currentVersion || '' }),\n` +
        `  };\n})();\n`,
    );

    const sandbox = {
      document: doc,
      location: { search: '' },
      navigator: { clipboard: { writeText: async () => {} }, language: 'zh-CN' },
      window: {
        innerWidth: 420,
        innerHeight: 720,
        location: { search: '' },
        addEventListener: (type, fn) => {
          if (!winListeners.has(type)) winListeners.set(type, new Set());
          winListeners.get(type).add(fn);
        },
        removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
        dispatchEvent: (evt) => {
          for (const fn of [...(winListeners.get(evt?.type || '') || [])]) fn(evt);
        },
        getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', display: 'block' }),
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        sidecar: {
          conversationId: hostConvId,
          getWorkspaceUris: getWorkspaceUris || (() => new Promise((r) => { resolveWsUris = r; })),
          onWorkspaceChange: () => {},
          onConversationChange: () => {},
          agent: {
            getConversationMetadata: getConversationMetadata || (() => new Promise(() => {})),
          },
        },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      },
      fetch: async (rawUrl, init) => {
        const u = String(rawUrl || '');
        requestedUrls.push(u);
        const makeRes = (obj, status = 200) => ({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify(obj),
          json: async () => obj,
        });
        if (fetchHandler) {
          return fetchHandler(u, { init, makeRes, fetchOrder });
        }
        if (u.startsWith('/api/state')) {
          fetchOrder.push('state_start');
          return new Promise((r) => {
            resolveStateFetch = () => {
              fetchOrder.push('state_done');
              r(makeRes(stateSnapAfterLoad));
            };
          });
        }
        if (u.startsWith('/api/models')) {
          fetchOrder.push('models');
          return makeRes({ ok: true, models: [] });
        }
        if (u.startsWith('/api/update_status')) {
          fetchOrder.push('update_status');
          return makeRes({ ok: true, currentVersion: '3.1.0-rc.1', hasUpdate: false });
        }
        return makeRes({ ok: true });
      },
      getComputedStyle: () => ({ color: 'rgb(19, 20, 22)', display: 'block' }),
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
      Uint32Array,
      AbortController,
      URLSearchParams,
      Date,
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
      Promise,
      RegExp,
      encodeURIComponent,
      decodeURIComponent,
      setTimeout: (fn, ms, ...args) => {
        const handle = setTimeout((...cbArgs) => {
          trackedTimers.delete(handle);
          fn(...cbArgs);
        }, ms, ...args);
        trackedTimers.add(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        trackedTimers.delete(handle);
        clearTimeout(handle);
      },
      setInterval: () => 1,
      clearInterval: () => {},
      requestAnimationFrame: (fn) => fn(),
      console,
    };
    sandbox.globalThis = sandbox;
    sandbox.window.window = sandbox.window;

    vm.runInNewContext(instrumented, sandbox);
    return {
      doc,
      sandbox,
      requestedUrls,
      fetchOrder,
      cleanupTimers,
      resolveWorkspaceUris: (uris) => resolveWsUris?.(uris),
      releaseStateFetch: () => resolveStateFetch?.(),
    };
  }

  // Scenario A: Bound coordinator project - booting -> active mood (ZERO false unbound flash!)
  const boundVm = await bootAppWithDeferredGates({
    stateSnapAfterLoad: {
      ok: true,
      scopeKey: '/repo-bound',
      projectName: 'Bound Proj',
      currentBranch: 'dev',
      coordinator: { conversationId: 'conv-coord-1', title: '[Coordinator] Bound' },
      threads: [],
      decisions: [],
      tasks: [],
      locale: 'zh-CN',
      serverInfo: { apiRevision: 39, capabilities: capsList },
    },
  });

  // Immediately after boot (before workspaceUris & /api/state resolve): MUST show booting, NEVER unbound
  assert.equal(boundVm.doc.getElementById('goal-card').getAttribute('data-mood'), 'booting');
  assert.equal(boundVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
  assert.equal(
    boundVm.doc.getElementById('goal-title').textContent,
    i18n.en.bootingProjTitle,
  );
  boundVm.sandbox.__PT_93_HOOKS.applyLocale('zh-CN');
  assert.equal(boundVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
  assert.equal(
    boundVm.doc.getElementById('goal-title').textContent,
    i18n['zh-CN'].bootingProjTitle,
  );
  assert.equal(boundVm.requestedUrls.length, 0, 'No requests before workspace URIs resolve');

  // Pre-boot window.focus & visibilitychange must NOT race an empty-workspace /api/state!
  boundVm.sandbox.window.dispatchEvent({ type: 'focus' });
  boundVm.doc.dispatchEvent({ type: 'visibilitychange' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    boundVm.requestedUrls.some((u) => u.startsWith('/api/state')),
    false,
    'Pre-boot focus/visibilitychange must NOT dispatch empty-workspace /api/state',
  );

  // Resolve workspaceUris -> /api/state fires immediately WITHOUT waiting 2s on hung getConversationMetadata!
  boundVm.resolveWorkspaceUris(['/repo-bound']);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    boundVm.requestedUrls.some((u) => u.startsWith('/api/state') && u.includes(encodeURIComponent('/repo-bound'))),
    true,
    '/api/state with resolved workspace must launch immediately even when host metadata hangs',
  );
  assert.deepEqual(
    boundVm.fetchOrder,
    ['state_start'],
    'While first /api/state is in flight, /api/models and /api/update_status must be deferred',
  );
  assert.equal(boundVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');

  // Complete /api/state -> transitions straight to 'idle', then staggers models -> update_status
  boundVm.releaseStateFetch();
  await boundVm.sandbox.__PT_93_HOOKS.startPromise;
  boundVm.cleanupTimers();
  assert.equal(boundVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'idle');
  assert.equal(boundVm.doc.getElementById('goal-card').getAttribute('data-mood'), 'idle');
  assert.deepEqual(
    boundVm.fetchOrder,
    ['state_start', 'state_done', 'models', 'update_status'],
    'Cold-start requests must prioritize /api/state and stagger models -> update_status afterward',
  );

  // Scenario A2 (R2 P1-1): Workspace project whose getConversationMetadata returns non-empty projectId 5ms BEFORE getWorkspaceUris resolves must NOT trigger premature empty-workspace /api/state or flash unbound
  let resolveEarlyStateFetch = null;
  const boundEarlyMetaVm = await bootAppWithDeferredGates({
    getConversationMetadata: async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { response: { conversationMetadata: { metadata: { projectId: 'proj-early-fast-5ms' } } } };
    },
    fetchHandler: async (u, { makeRes, fetchOrder }) => {
      if (u.startsWith('/api/state')) {
        fetchOrder.push('state_start');
        return new Promise((r) => {
          resolveEarlyStateFetch = () => {
            fetchOrder.push('state_done');
            r(makeRes({
              ok: true,
              scopeKey: '/repo-bound-fast',
              projectName: 'Bound Fast Meta',
              currentBranch: 'dev',
              coordinator: { conversationId: 'conv-coord-fast', title: '[Coordinator] Bound Fast' },
              threads: [],
              decisions: [],
              tasks: [],
              serverInfo: { apiRevision: 39, capabilities: capsList },
            }));
          };
        });
      }
      return makeRes({ ok: true, models: [], currentVersion: '3.1.0-rc.1', hasUpdate: false });
    },
  });
  try {
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(
      boundEarlyMetaVm.requestedUrls.filter((u) => u.startsWith('/api/state')).length,
      0,
      'Early 5ms metadata resolution before getWorkspaceUris settles must NOT dispatch premature empty-workspace /api/state',
    );
    assert.equal(boundEarlyMetaVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
    assert.equal(boundEarlyMetaVm.doc.getElementById('goal-card').getAttribute('data-mood'), 'booting');

    boundEarlyMetaVm.resolveWorkspaceUris(['/repo-bound-fast']);
    await new Promise((r) => setTimeout(r, 20));
    const earlyStateCalls = boundEarlyMetaVm.requestedUrls.filter((u) => u.startsWith('/api/state'));
    assert.equal(earlyStateCalls.length, 1);
    assert.ok(earlyStateCalls[0].includes(encodeURIComponent('/repo-bound-fast')));
    resolveEarlyStateFetch?.();
    await boundEarlyMetaVm.sandbox.__PT_93_HOOKS.startPromise;
    assert.equal(boundEarlyMetaVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'idle');
  } finally {
    boundEarlyMetaVm.cleanupTimers();
  }

  // Scenario B: Unbound project transitions cleanly from booting -> unbound only AFTER /api/state confirms null coordinator
  const unboundVm = await bootAppWithDeferredGates({
    stateSnapAfterLoad: {
      ok: true,
      scopeKey: '/repo-unbound',
      projectName: 'Unbound Proj',
      currentBranch: 'dev',
      coordinator: null,
      threads: [],
      decisions: [],
      tasks: [],
      locale: 'en',
      serverInfo: { apiRevision: 39, capabilities: capsList },
    },
  });
  assert.equal(unboundVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
  unboundVm.resolveWorkspaceUris(['/repo-unbound']);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(unboundVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
  unboundVm.releaseStateFetch();
  await unboundVm.sandbox.__PT_93_HOOKS.startPromise;
  unboundVm.cleanupTimers();
  assert.equal(unboundVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'unbound');

  // Scenario C: Standalone VM extractBalancedFn compatibility without top-level boardBooting variables
  const { doc: sliceDoc } = createMiniDom();
  const sliceSb = {
    document: sliceDoc,
    curLocale: 'zh-CN',
    I18N: i18n,
    L: () => i18n['zh-CN'],
    esc: (s) => String(s || ''),
    elGoalCard: sliceDoc.getElementById('goal-card'),
    elChatInput: sliceDoc.getElementById('chat-input'),
    lastSnap: null,
    sortMode: 'priority',
    settingsScreenOpen: false,
    openThreadId: '',
    isLiveOk: true,
    memoryActiveView: 'index',
    memorySnapshot: null,
    elBtnMemNewTopic: null,
    elBtnMemBackIndex: null,
    elBtnMemDelTopic: null,
    elMemTopicId: null,
    elMemTopicTitle: null,
    elMemTopicKeywords: null,
    elMemTopicSummary: null,
    elMemDirtyPill: null,
    GOAL_COMPANION_SEG_COUNT: 16,
    GOAL_COMPANION_ORB_RING_SEGS: 16,
    getGoalCompanionSkin: () => 'orb',
    getNextGoalCompanionSkin: () => 'pixel',
    setLiveStatus: () => {},
    syncSettingsUpdateDot: () => {},
    supportsTopicMemory: () => true,
    isGoalCompanionMotionReduced: () => false,
    syncGoalCompanionDisabled: () => {},
    clearGoalCompanionPokeTimers: () => {},
    clearGoalCompanionTransitionTimers: () => {},
    clearGoalCompanionTransientDom: () => {},
    bindGoalCompanionEvents: () => {},
    getGoalCompanionStateSegCount: () => 16,
    updateCoordinatorControls: () => {},
    syncSendButtonState: () => {},
    syncDispatchModeUi: () => {},
    syncDispatchClaudePermissionUi: () => {},
  };
  const fnPieces = [
    extractBalancedFn(appSrc, 'syncGoalCardMood'),
    extractBalancedFn(appSrc, 'isGoalCompanionThreadWorking'),
    extractBalancedFn(appSrc, 'isGoalCompanionThreadMergeable'),
    extractBalancedFn(appSrc, 'isGoalCompanionThreadErrorOrStalled'),
    extractBalancedFn(appSrc, 'resolveGoalCompanionThreadLabel'),
    extractBalancedFn(appSrc, 'resolveGoalCompanionWorkingActivity'),
    extractBalancedFn(appSrc, 'resolveGoalCompanionCoordLiveActivity'),
    extractBalancedFn(appSrc, 'buildGoalCompanionCoordLiveSig'),
    extractBalancedFn(appSrc, 'resolveGoalCompanionProgressJumpTarget'),
    extractBalancedFn(appSrc, 'resolveGoalCompanionProgressTip'),
    extractBalancedFn(appSrc, 'buildGoalCompanionContextPills'),
    extractBalancedFn(appSrc, 'buildGoalCompanionRatioProgress'),
    extractBalancedFn(appSrc, 'computeGoalCompanionProgress'),
    extractBalancedFn(appSrc, 'computeGoalCompanionState'),
    extractBalancedFn(appSrc, 'renderGoalCompanionCuteFaceSvg'),
    extractBalancedFn(appSrc, 'getGoalCompanionOrbSymbolMarkup'),
    extractBalancedFn(appSrc, 'renderGoalCompanionOrbSvg'),
    extractBalancedFn(appSrc, 'renderGoalCompanionSvg'),
    extractBalancedFn(appSrc, 'renderGoalCompanionPillsInnerHtml'),
    extractBalancedFn(appSrc, 'renderGoalCompanionTracksHtml'),
    extractBalancedFn(appSrc, 'renderGoalCompanionHtml'),
    extractBalancedFn(appSrc, 'renderGoalCompanion'),
    extractBalancedFn(appSrc, 'applyLocale'),
  ];
  vm.runInNewContext(
    `${fnPieces.join('\n')}\nthis.sliceApi = { computeGoalCompanionState, renderGoalCompanion, applyLocale };`,
    sliceSb,
  );
  // No ReferenceError when boardBooting / hasCompletedFirstBoardLoad omitted
  const sDefault = sliceSb.sliceApi.computeGoalCompanionState(null);
  assert.equal(sDefault.mood, 'unbound');
  assert.equal(sliceSb.sliceApi.applyLocale('zh-CN'), false);
  const sExplicitBoot = sliceSb.sliceApi.computeGoalCompanionState(null, { booting: true });
  assert.equal(sExplicitBoot.mood, 'booting');
  assert.equal(sExplicitBoot.headline, i18n['zh-CN'].gcBootingTitle);

  // Scenario D (P1-2): Old scope refreshBoard error / reject MUST NOT clobber new scope's booting state or show stale init error card
  let rejectOldState = null;
  let oldStateCalls = 0;
  const raceVm = await bootAppWithDeferredGates({
    fetchHandler: async (u, { makeRes }) => {
      if (u.startsWith('/api/state')) {
        oldStateCalls += 1;
        if (oldStateCalls === 1) {
          return new Promise((_, reject) => {
            rejectOldState = reject;
          });
        }
        return makeRes({ ok: true, scopeKey: '/repo-new', coordinator: null, threads: [], decisions: [], tasks: [], serverInfo: { apiRevision: 39, capabilities: capsList } });
      }
      return makeRes({ ok: true, models: [], currentVersion: '3.1.0-rc.1', hasUpdate: false });
    },
  });
  try {
    raceVm.resolveWorkspaceUris(['/repo-old']);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(oldStateCalls, 1);
    assert.equal(raceVm.sandbox.__PT_93_HOOKS.resetScopeOnWorkspaceChange('/repo-new'), true);
    assert.equal(raceVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
    rejectOldState(new Error('network_failed_old_scope'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(raceVm.sandbox.__PT_93_HOOKS.getBootFlags().boardBooting, true, 'Stale scope rejection must preserve new scope boardBooting');
    assert.equal(raceVm.sandbox.__PT_93_HOOKS.getBootFlags().boardInitErrorActive, false, 'Stale scope rejection must NOT show init error card on new scope');
    assert.equal(raceVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
    await raceVm.sandbox.__PT_93_HOOKS.startPromise;
  } finally {
    raceVm.cleanupTimers();
  }

  // Scenario E (P1-3): No-workspace scope ("Sou") > 400ms metadata reuses in-flight single-flight AND late metadata arrival triggers compensating refresh
  let souMetaCalls = 0;
  let souStateUrls = [];
  const souInFlightVm = await bootAppWithDeferredGates({
    hostConvId: 'conv-sou-1',
    getWorkspaceUris: async () => [],
    getConversationMetadata: async () => {
      souMetaCalls += 1;
      await new Promise((r) => setTimeout(r, 460));
      return { response: { conversationMetadata: { metadata: { projectId: 'proj-sou-460ms' } } } };
    },
    fetchHandler: async (u, { makeRes }) => {
      if (u.startsWith('/api/state')) {
        souStateUrls.push(u);
        return makeRes({
          ok: true,
          scopeKey: 'conv:conv-sou-1',
          projectId: 'proj-sou-460ms',
          coordinator: { conversationId: 'conv-sou-coord', title: '[Coordinator] Sou' },
          threads: [],
          decisions: [],
          tasks: [],
          serverInfo: { apiRevision: 39, capabilities: capsList },
        });
      }
      return makeRes({ ok: true, models: [], currentVersion: '3.1.0-rc.1', hasUpdate: false });
    },
  });
  try {
    await souInFlightVm.sandbox.__PT_93_HOOKS.startPromise;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(souMetaCalls, 1, 'refreshBoard(true) after 400ms must reuse in-flight single-flight instead of duplicating RPC');
    assert.equal(souStateUrls.length, 1, 'Normal >400ms single-flight resolution must send /api/state only once (no duplicate late compensation)');
    assert.ok(souStateUrls[0]?.includes('projectId=proj-sou-460ms'), 'First /api/state on no-workspace project must receive single-flight projectId');
  } finally {
    souInFlightVm.cleanupTimers();
  }

  // Scenario E2 (R2 P1-1): No-workspace fast (<400ms) metadata resolution must also emit /api/state strictly ONCE
  let souFastStateUrls = [];
  const souFastVm = await bootAppWithDeferredGates({
    hostConvId: 'conv-sou-fast',
    getWorkspaceUris: async () => [],
    getConversationMetadata: async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { response: { conversationMetadata: { metadata: { projectId: 'proj-sou-fast-5ms' } } } };
    },
    fetchHandler: async (u, { makeRes }) => {
      if (u.startsWith('/api/state')) {
        souFastStateUrls.push(u);
        return makeRes({
          ok: true,
          scopeKey: 'proj:proj-sou-fast-5ms',
          projectId: 'proj-sou-fast-5ms',
          coordinator: { conversationId: 'conv-sou-fast-coord', title: '[Coordinator] Sou Fast' },
          threads: [],
          decisions: [],
          tasks: [],
          serverInfo: { apiRevision: 39, capabilities: capsList },
        });
      }
      return makeRes({ ok: true, models: [], currentVersion: '3.1.0-rc.1', hasUpdate: false });
    },
  });
  try {
    await souFastVm.sandbox.__PT_93_HOOKS.startPromise;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(souFastStateUrls.length, 1, 'Fast <400ms metadata resolution on no-workspace scope must emit /api/state strictly once');
    assert.ok(souFastStateUrls[0]?.includes('projectId=proj-sou-fast-5ms'));
  } finally {
    souFastVm.cleanupTimers();
  }

  // Late metadata resolution beyond HOST_META_TIMEOUT_MS triggers compensating refreshBoard(true)
  let lateMetaCount = 0;
  let lateStateUrls = [];
  const souLateVm = await bootAppWithDeferredGates({
    hostConvId: 'conv-sou-late',
    hostMetaTimeoutMs: 60,
    getWorkspaceUris: async () => [],
    getConversationMetadata: async () => {
      lateMetaCount += 1;
      await new Promise((r) => setTimeout(r, 150));
      return { response: { conversationMetadata: { metadata: { projectId: 'proj-sou-late-pid' } } } };
    },
    fetchHandler: async (u, { makeRes }) => {
      if (u.startsWith('/api/state')) {
        lateStateUrls.push(u);
        const hasPid = u.includes('projectId=proj-sou-late-pid');
        return makeRes({
          ok: true,
          scopeKey: hasPid ? 'proj:proj-sou-late-pid' : 'conv:conv-sou-late',
          projectId: hasPid ? 'proj-sou-late-pid' : '',
          coordinator: hasPid ? { conversationId: 'conv-sou-late-coord', title: '[Coordinator] Sou' } : null,
          threads: [],
          decisions: [],
          tasks: [],
          serverInfo: { apiRevision: 39, capabilities: capsList },
        });
      }
      return makeRes({ ok: true, models: [], currentVersion: '3.1.0-rc.1', hasUpdate: false });
    },
  });
  try {
    await souLateVm.sandbox.__PT_93_HOOKS.startPromise;
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(lateMetaCount, 1);
    assert.equal(lateStateUrls[0].includes('projectId=proj-sou-late-pid'), false, 'Initial timed-out /api/state fires without projectId');
    assert.ok(lateStateUrls.some((u) => u.includes('projectId=proj-sou-late-pid')), 'Late metadata arrival on no-workspace scope must trigger compensating refreshBoard(true) with projectId');
    assert.equal(souLateVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'idle');
  } finally {
    souLateVm.cleanupTimers();
  }

  // Scenario F (P2-6 & P2-7): Error recovery card cleared + synchronous booting redraw on workspace & conversation switch; loadPluginUpdateStatus single-flight
  let updateStatusFetches = 0;
  let resolveUpdateStatus = null;
  const resetVm = await bootAppWithDeferredGates({
    hostConvId: 'conv-fail-1',
    getWorkspaceUris: async () => [],
    getConversationMetadata: async () => ({ response: { conversationMetadata: { metadata: {} } } }),
    fetchHandler: async (u, { makeRes }) => {
      if (u.startsWith('/api/state')) {
        return makeRes({ ok: false, error: 'backend_boot_fail' });
      }
      if (u.startsWith('/api/update_status')) {
        updateStatusFetches += 1;
        return new Promise((r) => {
          resolveUpdateStatus = () => r(makeRes({ ok: true, currentVersion: '3.1.0-rc.1', hasUpdate: false }));
        });
      }
      return makeRes({ ok: true, models: [] });
    },
  });
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(resetVm.sandbox.__PT_93_HOOKS.getBootFlags().boardInitErrorActive, true);
    assert.equal(resetVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'unbound');

    // Concurrent loadPluginUpdateStatus calls dedup to 1 fetch (P2-7)
    const pUpd1 = resetVm.sandbox.__PT_93_HOOKS.loadPluginUpdateStatus({ bg: true });
    const pUpd2 = resetVm.sandbox.__PT_93_HOOKS.loadPluginUpdateStatus({ bg: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(updateStatusFetches, 1, 'Concurrent loadPluginUpdateStatus calls must share in-flight request');
    resolveUpdateStatus?.();
    await Promise.all([pUpd1, pUpd2, resetVm.sandbox.__PT_93_HOOKS.startPromise]);

    // resetScopeOnConversationChange clears error card & synchronously renders booting
    resetVm.sandbox.__PT_93_HOOKS.resetScopeOnConversationChange('conv-next-2');
    assert.equal(resetVm.sandbox.__PT_93_HOOKS.getBootFlags().boardInitErrorActive, false);
    assert.equal(resetVm.sandbox.__PT_93_HOOKS.getBootFlags().boardBooting, true);
    assert.equal(resetVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
    assert.equal(resetVm.doc.getElementById('goal-title').textContent, i18n.en.bootingProjTitle);

    // Trigger init failure again, then switch workspace -> synchronous booting redraw & cleared error card
    await resetVm.sandbox.__PT_93_HOOKS.refreshBoard(true);
    assert.equal(resetVm.sandbox.__PT_93_HOOKS.getBootFlags().boardInitErrorActive, true);
    resetVm.sandbox.__PT_93_HOOKS.resetScopeOnWorkspaceChange('/repo-switch-clean');
    assert.equal(resetVm.sandbox.__PT_93_HOOKS.getBootFlags().boardInitErrorActive, false);
    assert.equal(resetVm.doc.getElementById('goal-companion').getAttribute('data-mood'), 'booting');
  } finally {
    resetVm.cleanupTimers();
  }

  // Scenario G (R2 P2-1 / P2-2 / P2-3): loadPluginUpdateStatus reject unlock, sync throw in-flight leak guard, and conv-A -> conv-B -> conv-A recovery
  let updRejectMode = true;
  let updCalls = 0;
  let switchStateUrls = [];
  let switchMetadataThrowsOnce = true;
  let releaseConvBMeta = null;
  let deferConvBMeta = false;
  const resilienceVm = await bootAppWithDeferredGates({
    hostConvId: 'conv-A',
    getWorkspaceUris: async () => [],
    getConversationMetadata: async (cid) => {
      if (cid === 'conv-B' && deferConvBMeta) {
        await new Promise((r) => {
          releaseConvBMeta = r;
        });
      }
      return {
        response: {
          conversationMetadata: {
            metadata: { projectId: cid === 'conv-A' ? 'proj-A' : 'proj-B' },
          },
        },
      };
    },
    fetchHandler: async (u, { makeRes }) => {
      if (u.startsWith('/api/state')) {
        switchStateUrls.push(u);
        const urlPid = new URLSearchParams(u.split('?')[1] || '').get('projectId') || '';
        return makeRes({
          ok: true,
          scopeKey: urlPid ? `proj:${urlPid}` : 'unscoped',
          projectId: urlPid,
          coordinator: urlPid ? { conversationId: `coord-${urlPid}`, title: `[Coordinator] ${urlPid}` } : null,
          threads: [],
          decisions: [],
          tasks: [],
          serverInfo: { apiRevision: 39, capabilities: capsList },
        });
      }
      if (u.startsWith('/api/update_status')) {
        updCalls += 1;
        if (updRejectMode) {
          return Promise.reject(new Error('update_status_net_fail'));
        }
        return makeRes({ ok: true, currentVersion: '3.1.0-rc.1', hasUpdate: false });
      }
      return makeRes({ ok: true, models: [] });
    },
  });
  try {
    await resilienceVm.sandbox.__PT_93_HOOKS.startPromise;
    // Initial start() rejected once in /api/update_status; lock MUST be released so second call succeeds
    assert.equal(updCalls, 1);
    assert.equal(resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().pluginUpdateStatusInFlightActive, false);
    updRejectMode = false;
    await resilienceVm.sandbox.__PT_93_HOOKS.loadPluginUpdateStatus({ bg: true });
    assert.equal(updCalls, 2, 'loadPluginUpdateStatus must release lock in finally after rejection and allow retry');
    assert.equal(resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().pluginUpdateVersion, '3.1.0-rc.1');
    assert.equal(resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().hostProjectId, 'proj-A');

    // conv-A -> conv-B -> conv-A rapid switch increments scopeEpoch symmetrically, voids delayed conv-B refreshBoard, and restores hostProjectId = 'proj-A' (R3 P1-1 & P2-1)
    const epochBefore = resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().scopeEpoch;
    deferConvBMeta = true;
    resilienceVm.sandbox.window.sidecar.conversationId = 'conv-B';
    resilienceVm.sandbox.__PT_93_HOOKS.resetScopeOnConversationChange('conv-B');
    assert.equal(
      resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().scopeEpoch,
      epochBefore + 1,
      'Switching conv-A -> conv-B must increment scopeEpoch by 1',
    );
    const convBRefreshPromise = resilienceVm.sandbox.__PT_93_HOOKS.refreshBoard(true);
    await new Promise((r) => setTimeout(r, 10));
    const stateCountBeforeSwitchBack = switchStateUrls.length;

    resilienceVm.sandbox.window.sidecar.conversationId = 'conv-A';
    resilienceVm.sandbox.__PT_93_HOOKS.resetScopeOnConversationChange('conv-A');
    assert.equal(
      resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().scopeEpoch,
      epochBefore + 2,
      'Rapid switch back conv-B -> conv-A must increment scopeEpoch to epochBefore + 2',
    );
    assert.equal(resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().lastHostConvId, '');

    releaseConvBMeta?.();
    deferConvBMeta = false;
    await convBRefreshPromise;
    assert.equal(
      switchStateUrls.length,
      stateCountBeforeSwitchBack,
      'Delayed conv-B refreshBoard must abort cleanly under new scopeEpoch without firing /api/state',
    );

    await resilienceVm.sandbox.__PT_93_HOOKS.refreshBoard(true);
    assert.equal(switchStateUrls.length, stateCountBeforeSwitchBack + 1);
    assert.equal(resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().hostProjectId, 'proj-A', 'conv-A -> conv-B -> conv-A switch back must recover hostProjectId');
    assert.ok(switchStateUrls.at(-1)?.includes('projectId=proj-A'));
    assert.equal(
      switchStateUrls.some((u) => u.includes('projectId=proj-B')),
      false,
      'Voided conv-B request must never emit projectId=proj-B to /api/state',
    );

    // Synchronous throw inside getConversationMetadata must NOT leak entry in hostConvMetaInFlight (P2-1)
    const origGetMeta = resilienceVm.sandbox.window.sidecar.agent.getConversationMetadata;
    resilienceVm.sandbox.window.sidecar.agent.getConversationMetadata = (cid) => {
      if (switchMetadataThrowsOnce) {
        switchMetadataThrowsOnce = false;
        throw new Error('sync_bridge_throw');
      }
      return origGetMeta(cid);
    };
    resilienceVm.sandbox.window.sidecar.conversationId = 'conv-sync-throw';
    resilienceVm.sandbox.__PT_93_HOOKS.resetScopeOnConversationChange('conv-sync-throw');
    await resilienceVm.sandbox.__PT_93_HOOKS.syncHostConversationScope();
    assert.equal(
      resilienceVm.sandbox.__PT_93_HOOKS.getBootFlags().hostConvMetaInFlightSize,
      0,
      'Synchronous throw in getConversationMetadata must NOT leak hostConvMetaInFlight entries',
    );
  } finally {
    resilienceVm.cleanupTimers();
  }

  // Scenario H (P2-8): No unused dead `isBooting` inside buildGoalCompanionParallelTracks & soft motion selectors exclude booting
  const tracksFnSrc = appSrc.match(/function buildGoalCompanionParallelTracks\([\s\S]*?\n  \}/)?.[0] || '';
  assert.ok(tracksFnSrc.length > 0);
  assert.equal(/\bisBooting\b/.test(tracksFnSrc), false, 'buildGoalCompanionParallelTracks must not keep dead isBooting var');
  assert.match(cssNoComments, /:root\[data-motion="soft"\][^\{]*:not\(\[data-mood="booting"\]\)[^\{]*\.gc-orb-ring/);
});
