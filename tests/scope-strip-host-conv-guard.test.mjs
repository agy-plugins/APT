import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const THIS_DIR = dirname(THIS_FILE);
const REPO_ROOT = resolve(THIS_DIR, '..');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const STORE_MJS_PATH = join(REPO_ROOT, 'lib', 'store.mjs');

const UNICODE_TRIANGLE_RE = /[\u25b2-\u25bc\u25c0\u25c6\u25e2-\u25e5\u25ec\u23f4-\u23f7]/;

function findBalancedClose(src, openIdx, openCh, closeCh) {
  let depth = 0;
  let i = openIdx;
  let canStartRegex = true;
  const tplBraceStack = [];

  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      canStartRegex = false;
      continue;
    }
    if (ch === '`') {
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          tplBraceStack.push(depth);
          depth += 1;
          i += 2;
          canStartRegex = true;
          break;
        }
        if (src[i] === '`') {
          i += 1;
          canStartRegex = false;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i += 1;
      let inClass = false;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']' && inClass) inClass = false;
        else if (src[i] === '/' && !inClass) {
          i += 1;
          while (i < src.length && /[a-z]/i.test(src[i])) i += 1;
          break;
        }
        i += 1;
      }
      canStartRegex = false;
      continue;
    }
    if (ch === openCh) {
      depth += 1;
      canStartRegex = true;
      i += 1;
      continue;
    }
    if (ch === closeCh) {
      if (closeCh === '}' && tplBraceStack.length > 0 && depth - 1 === tplBraceStack[tplBraceStack.length - 1]) {
        tplBraceStack.pop();
        depth -= 1;
        i += 1;
        while (i < src.length) {
          if (src[i] === '\\') {
            i += 2;
            continue;
          }
          if (src[i] === '$' && src[i + 1] === '{') {
            tplBraceStack.push(depth);
            depth += 1;
            i += 2;
            canStartRegex = true;
            break;
          }
          if (src[i] === '`') {
            i += 1;
            canStartRegex = false;
            break;
          }
          i += 1;
        }
        continue;
      }
      depth -= 1;
      i += 1;
      if (depth === 0) return i - 1;
      canStartRegex = closeCh === '}' || closeCh === ';';
      continue;
    }
    if (ch === '{') {
      depth += 1;
      canStartRegex = true;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (tplBraceStack.length > 0 && depth - 1 === tplBraceStack[tplBraceStack.length - 1]) {
        tplBraceStack.pop();
        depth -= 1;
        i += 1;
        while (i < src.length) {
          if (src[i] === '\\') {
            i += 2;
            continue;
          }
          if (src[i] === '$' && src[i + 1] === '{') {
            tplBraceStack.push(depth);
            depth += 1;
            i += 2;
            canStartRegex = true;
            break;
          }
          if (src[i] === '`') {
            i += 1;
            canStartRegex = false;
            break;
          }
          i += 1;
        }
        continue;
      }
      depth -= 1;
      canStartRegex = true;
      i += 1;
      continue;
    }
    if (/[a-zA-Z0-9_$\])]/.test(ch)) {
      const m = src.slice(i).match(/^(?:return|throw|typeof|void|delete|await|case|in|of|new|else)\b/);
      if (m && (i === 0 || !/[a-zA-Z0-9_$]/.test(src[i - 1]))) {
        canStartRegex = true;
        i += m[0].length;
        continue;
      }
      canStartRegex = false;
      i += 1;
      continue;
    }
    canStartRegex = true;
    i += 1;
  }
  return -1;
}

function extractFunctionSource(src, fnName) {
  const patterns = [`async function ${fnName}(`, `function ${fnName}(`];
  let idx = -1;
  for (const pat of patterns) {
    idx = src.indexOf(pat);
    if (idx !== -1) break;
  }
  assert.notEqual(idx, -1, `Could not find ${fnName} in app.js`);

  const parenStart = src.indexOf('(', idx);
  assert.notEqual(parenStart, -1, `Could not find parameter paren for ${fnName}`);
  const parenEnd = findBalancedClose(src, parenStart, '(', ')');
  assert.notEqual(parenEnd, -1, `Unbalanced parameters for ${fnName}`);
  const braceStart = src.indexOf('{', parenEnd);
  assert.notEqual(braceStart, -1, `Could not find body brace for ${fnName}`);
  const braceEnd = findBalancedClose(src, braceStart, '{', '}');
  assert.notEqual(braceEnd, -1, `Unbalanced braces while extracting ${fnName}`);
  return src.slice(idx, braceEnd + 1);
}

function scanBuildScopePayloadCalls(appSrc) {
  const calls = [];
  let idx = 0;
  while ((idx = appSrc.indexOf('buildScopePayload(', idx)) !== -1) {
    const before = appSrc.slice(Math.max(0, idx - 24), idx);
    if (/function\s+$/.test(before)) {
      idx += 'buildScopePayload('.length;
      continue;
    }
    const parenStart = idx + 'buildScopePayload'.length;
    const parenEnd = findBalancedClose(appSrc, parenStart, '(', ')');
    assert.notEqual(parenEnd, -1, `Unbalanced buildScopePayload call at offset ${idx}`);
    const p = parenEnd + 1;
    const line = appSrc.slice(0, idx).split('\n').length;
    const callText = appSrc.slice(idx, p);
    const hasStripTrue = /stripUnmatchedHostConv\s*:\s*true/.test(callText);
    const surrounding = appSrc.slice(Math.max(0, idx - 180), Math.min(appSrc.length, p + 220));
    calls.push({ line, callText, hasStripTrue, surrounding });
    idx = p;
  }
  return calls;
}

function classifyWhitelistEntry(call) {
  const s = call.surrounding;
  if (s.includes("'/api/init'") && s.includes("'/api/init_get'")) {
    return 'POST /api/init (btn-bind)';
  }
  if (s.includes('/api/coordinator_candidates')) {
    return 'GET /api/coordinator_candidates';
  }
  if (
    s.includes('wantLegacyArchived') &&
    s.includes('includeArchived') &&
    s.includes('/api/state')
  ) {
    return 'GET /api/state (refreshBoard main poll)';
  }
  return '';
}

function createTempEnv(t, prefix = 'pt-scope-guard-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(tempRoot, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  const unboundDir = join(tempRoot, 'pictures');

  mkdirSync(join(geminiDir, 'antigravity'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(unboundDir, { recursive: true });

  for (const repoDir of [repoA, repoB]) {
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  }

  t.after(() => {
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, repoA, repoB, unboundDir };
}

async function importFreshStoreAndDb(env) {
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
  const dbMod = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'db.mjs')).href);

  const restore = () => {
    try {
      dbMod.closeStoreDb?.();
    } catch {
      // Ignore close error on cleanup
    }
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return { storeMod, dbMod, restore };
}

function startMockLs(t, { conversations = {} } = {}) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const urlPath = String(req.url || '').split('?')[0];
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      res.setHeader('Content-Type', 'application/json');
      if (urlPath.endsWith('/GetWorkspaceUris')) {
        res.end(JSON.stringify({ workspaceUris: [] }));
        return;
      }
      if (urlPath.endsWith('/GetConversation')) {
        const cid = body.conversationId || body.id || '';
        const conv = conversations[cid] || null;
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      if (urlPath.endsWith('/GetSelectableModels') || urlPath.endsWith('/GetModelConfig')) {
        res.end(JSON.stringify({ models: [], defaultModel: null }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolveFn, rejectFn) => {
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // Ignore close error
        }
      });
      resolveFn({ address: `127.0.0.1:${addr.port}` });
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

const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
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
      data = { ...data, ...JSON.parse(rawBody) };
    }
  }
  const result = await route.handler(data, { method, path: u.pathname });
  if (result && typeof result === 'object' && 'body' in result && result.init) {
    res.statusCode = Number(result.init.status) || 200;
    res.setHeader('Content-Type', 'application/json');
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
      APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      APT_LS_ADDRESS: lsAddress,
      PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      PT_DISABLE_AUTO_WATCHDOG: '1',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(() => {
    try {
      child.kill();
    } catch {
      // Ignore cleanup errors
    }
  });

  const port = await new Promise((resolvePort, rejectPort) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      rejectPort(new Error(`Sidecar server startup timeout: stdout=${stdout} stderr=${stderr}`));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const line = stdout.split(/\r?\n/).find((l) => l.trim().startsWith('{'));
      if (line) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.port) {
            clearTimeout(timer);
            resolvePort(parsed.port);
          }
        } catch {
          // Wait for complete line
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`Sidecar server exited early (${code}): ${stderr}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    async request(urlPath, opts = {}) {
      const res = await fetch(`${baseUrl}${urlPath}`, opts);
      const text = await res.text();
      return { status: res.status, json: JSON.parse(text) };
    },
  };
}

test('Static whitelist guard: every buildScopePayload call in app.js passes stripUnmatchedHostConv: true except the 3 whitelisted routes', () => {
  const appRaw = readFileSync(APP_JS_PATH, 'utf8');
  const appSrc = appRaw.replace(/\r\n/g, '\n');
  const storeRaw = readFileSync(STORE_MJS_PATH, 'utf8');
  const selfRaw = readFileSync(THIS_FILE, 'utf8');

  for (const [label, content] of [
    ['lib/store.mjs', storeRaw],
    ['tests/scope-strip-host-conv-guard.test.mjs', selfRaw],
  ]) {
    assert.equal(content.includes('\r\n'), false, `${label} must use strict LF`);
    assert.equal(content.charCodeAt(0) === 0xfeff, false, `${label} must not contain BOM`);
    assert.equal(content.includes('\u00b7'), false, `${label} must not contain U+00B7`);
    assert.equal(UNICODE_TRIANGLE_RE.test(content), false, `${label} must not contain triangle glyphs`);
  }
  assert.equal(appSrc.charCodeAt(0) === 0xfeff, false, 'app.js must not contain BOM');
  assert.equal(appSrc.includes('\u00b7'), false, 'app.js must not contain U+00B7');
  assert.equal(UNICODE_TRIANGLE_RE.test(appSrc), false, 'app.js must not contain triangle glyphs');

  const calls = scanBuildScopePayloadCalls(appSrc);
  assert.ok(calls.length >= 70, `Expected >= 70 buildScopePayload calls, found ${calls.length}`);

  const whitelistedLabels = [];
  const nonWhitelistedWithoutStrip = [];
  const whitelistedWithStrip = [];

  for (const c of calls) {
    const wl = classifyWhitelistEntry(c);
    if (wl) {
      whitelistedLabels.push(wl);
      if (c.hasStripTrue) {
        whitelistedWithStrip.push(`${wl} at L${c.line}`);
      }
    } else if (!c.hasStripTrue) {
      nonWhitelistedWithoutStrip.push(`L${c.line}: ${c.callText.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
  }

  assert.deepEqual(
    whitelistedLabels.sort(),
    [
      'GET /api/coordinator_candidates',
      'GET /api/state (refreshBoard main poll)',
      'POST /api/init (btn-bind)',
    ],
    'Must preserve exact 3 whitelisted routes',
  );
  assert.deepEqual(
    whitelistedWithStrip,
    [],
    'Whitelisted routes must NOT strip hostConvId',
  );
  assert.deepEqual(
    nonWhitelistedWithoutStrip,
    [],
    `Found non-whitelisted buildScopePayload() calls missing { stripUnmatchedHostConv: true }:\n${nonWhitelistedWithoutStrip.join('\n')}`,
  );

  // loadTaskTodos() must align with refreshBoard() and avoid blocking on host metadata when workspace is non-empty
  const loadTaskTodosSrc = extractFunctionSource(appSrc, 'loadTaskTodos');
  assert.match(
    loadTaskTodosSrc,
    /syncHostConversationScope\(\{\s*waitForMeta:\s*!String\(workspace \|\| ''\)\.trim\(\),?\s*\}\)/,
  );
});

test('Frontend VM reproduction: unbound workspace, bound project A (foreign/worker/retired vs coord), and standalone conv: scope', async () => {
  const appSrc = readFileSync(APP_JS_PATH, 'utf8').replace(/\r\n/g, '\n');

  const hostEntryStart = appSrc.indexOf('const readRawSidecarConvId = () =>');
  const hostEntryEnd = appSrc.indexOf('const doFetch =', hostEntryStart);
  assert.ok(hostEntryStart >= 0 && hostEntryEnd > hostEntryStart);

  const fnCode = [
    'isValidConversationIdFormat',
    'normalizeValidConversationId',
    'extractHostProjectIdFromMeta',
    'syncHostConversationScope',
    'getEffectiveScopeProjectId',
    'buildScopePayload',
    'buildTaskDetailCacheStamp',
    'getArchivedTasksSourceStamp',
    'validateSafeRepoDocPath',
    'abortTaskDossierRequest',
    'abortTaskDossierDocRequest',
    'abortCtxPopoverRequest',
    'abortTaskTodosRequest',
    'loadTaskTodos',
    'loadCoordTaskDetail',
    'loadAllTasksForArchivedScope',
    'loadTaskDossier',
    'loadTaskDossierDoc',
    'fetchThreadContextDetail',
  ]
    .map((name) => extractFunctionSource(appSrc, name))
    .join('\n\n');

  const fetchCalls = [];
  let metaBehavior = 'hang';
  let metaCalls = 0;

  const sandbox = {
    URLSearchParams,
    Set,
    Map,
    Array,
    Object,
    String,
    Boolean,
    Number,
    JSON,
    Date,
    Math,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
  };

  vm.runInNewContext(
    `
    const API_READ_TIMEOUT_MS = 10000;
    const HOST_META_TIMEOUT_MS = 500;
    let curLocale = 'zh-CN';
    const L = () => ({
      todoLoadErrTitle: 'Failed',
      coordTaskArchLoadErr: 'Failed',
      archivedTasksSecLoadErr: 'Failed',
      dossierLoadErrTitle: 'Failed',
      dossierActionFailed: 'Failed',
    });
    let params = new URLSearchParams('');
    let lastSdkConvId = '';
    let eventHostConvId = '';
    let lastHostConvId = '';
    let hostProjectId = '';
    let manualPopoutConvId = '';
    let lastBoardKey = '';
    let lastThreadsCardsRenderKey = '';
    let threadsCardsDirty = false;
    let currentTab = 'todos';
    let workspace = '';
    let activeScopeKey = '';
    let scopeEpoch = 1;
    let lastSnapScopeEpoch = 1;
    let lastSnap = null;
    let initialScopeBootstrapped = true;
    let boardRefreshInFlight = false;
    let boardRefreshQueuedForce = false;
    const hostConvMetaInFlight = new Map();
    let window = {
      sidecar: {
        conversationId: '',
        agent: {
          getConversationMetadata: (cid) => _onGetMeta(cid),
        },
      },
    };
    ${appSrc.slice(hostEntryStart, hostEntryEnd)}

    let taskTodosReqSeq = 0;
    let taskTodosAbortController = null;
    let taskTodosLoading = false;
    let taskTodosError = '';
    let taskTodosErrorAt = 0;
    let taskTodosErrorScopeKey = '';
    let taskTodosData = null;
    let taskTodosLoaded = false;
    let taskTodosScopeKey = '';
    let taskTodosLastTasksDigest = '';
    let taskTodosDeferredSilentRender = false;
    let todoImeComposing = false;

    let taskMutationToken = 0;
    const cachedTaskDetailByKey = new Map();
    const expandedArchivedTaskThreadIds = new Set();
    let archivedTasksSectionExpanded = false;
    let archivedTasksListLoaded = false;
    let archivedTasksListLoading = false;
    let archivedTasksListScopeKey = '';
    let archivedTasksListDigest = '';
    let archivedTasksListError = '';
    let archivedTasksListErrorScope = '';
    let archivedTasksListErrorStamp = '';
    let archivedTasksInFlightPromise = null;
    let cachedAllTasks = [];
    let archivedSubtab = 'threads';

    let openDossierTaskKey = 'tsk-001';
    let dossierReqSeq = 0;
    let dossierAbortController = null;
    let dossierLoading = false;
    let dossierError = '';
    let dossierData = null;
    let dossierBgLastPollAt = 0;

    let dossierDocReqSeq = 0;
    let dossierDocAbortController = null;
    let dossierDocPath = '';
    let dossierDocId = '';
    let dossierDocLoading = false;
    let dossierDocError = '';
    let dossierDocData = null;
    let dossierActiveView = 'overview';

    let ctxPopoverReqSeq = 0;
    let ctxPopoverAbortController = null;
    let ctxPopoverOpen = false;
    let ctxPopoverTargetKey = '';
    const ctxPopoverCache = new Map();
    let activeCtxTarget = null;

    const supportsCoordinatorTasks = () => true;
    const supportsCoordinatorTaskDossier = () => true;
    const supportsTaskTodosWorkbench = () => true;
    const supportsThreadContextDetail = () => true;
    const supportsExternalSessionsHub = () => true;
    const supportsCoordinatorTaskLabels = () => true;
    const getActiveContextSourceTarget = () => activeCtxTarget;
    const renderTodosWorkbenchPane = () => {};
    const pruneTodoWorkbenchSelection = () => {};
    const syncTodoWorkbenchTabUi = () => {};
    const getFocusedTodoWorkbenchInputKind = () => '';
    const renderBoard = () => {};
    const renderArchivedTasksSection = () => {};
    const syncArchivedTaskFilterSelect = () => {};
    const renderArchivedPane = () => {};
    const syncArchivedSearchToolbar = () => {};
    const renderTaskDossierScreen = () => {};
    const applyDossierDataSnapshot = (d) => { dossierData = d; };
    const renderTaskDossierDocsPane = () => {};
    const renderThreadContextPopover = () => {};
    const captureUiLanguageHintToken = () => null;
    const applyServerLocaleHint = () => {};
    const applyLocale = () => {};
    const inspectServerInfo = () => {};
    const refreshBoard = async () => {};

    const fetchJsonWithTimeout = async (url) => {
      _fetchCalls.push(url);
      if (url.startsWith('/api/task_todos?')) {
        return { data: { ok: true, scopeKey: activeScopeKey, sources: [], counts: { total: 0, done: 0, open: 0, next: 0, running: 0, backlog: 0 } } };
      }
      if (url.startsWith('/api/tasks?')) {
        if (url.includes('taskId=')) {
          return { data: { ok: true, task: { taskKey: 'tsk-001', localId: 'tsk-001', title: 'Demo' } } };
        }
        return { data: { ok: true, tasks: [], scopeKey: activeScopeKey } };
      }
      if (url.startsWith('/api/task_dossier?')) {
        return { data: { ok: true, task: { taskKey: 'tsk-001' }, dossier: { exists: true, content: '', todos: [] } } };
      }
      if (url.startsWith('/api/task_dossier_doc?')) {
        return { data: { ok: true, doc: { target: 'docs/spec.md', content: '# Spec' } } };
      }
      if (url.startsWith('/api/thread_context_detail?')) {
        return { data: { ok: true, totalTokens: 100 } };
      }
      return { data: { ok: true } };
    };

    ${fnCode}

    this.api = {
      setState: (p = {}) => {
        if ('workspace' in p) workspace = p.workspace;
        if ('activeScopeKey' in p) activeScopeKey = p.activeScopeKey;
        if ('scopeEpoch' in p) scopeEpoch = p.scopeEpoch;
        if ('lastSnapScopeEpoch' in p) lastSnapScopeEpoch = p.lastSnapScopeEpoch;
        if ('lastSnap' in p) lastSnap = p.lastSnap;
        if ('hostProjectId' in p) hostProjectId = p.hostProjectId;
        if ('sidecarConv' in p) {
          window.sidecar.conversationId = p.sidecarConv;
          lastSdkConvId = p.sidecarConv;
          lastHostConvId = p.sidecarConv;
        }
        if ('lastHostConvId' in p) lastHostConvId = p.lastHostConvId;
        if ('openDossierTaskKey' in p) openDossierTaskKey = p.openDossierTaskKey;
        if ('activeCtxTarget' in p) activeCtxTarget = p.activeCtxTarget;
        if ('clearCaches' in p && p.clearCaches) {
          cachedTaskDetailByKey.clear();
          archivedTasksListLoaded = false;
          archivedTasksListError = '';
          ctxPopoverCache.clear();
        }
      },
      buildScopePayload,
      loadTaskTodos,
      loadCoordTaskDetail,
      loadAllTasksForArchivedScope,
      loadTaskDossier,
      loadTaskDossierDoc,
      fetchThreadContextDetail,
    };
    `,
    Object.assign(sandbox, {
      _fetchCalls: fetchCalls,
      _onGetMeta: () => {
        metaCalls += 1;
        if (metaBehavior === 'hang') {
          return new Promise(() => {});
        }
        return Promise.resolve({ metadata: {} });
      },
    }),
  );

  const getLastQuery = (prefix) => {
    const found = [...fetchCalls].reverse().find((u) => u.startsWith(prefix));
    assert.ok(found, `Expected fetch call starting with ${prefix}`);
    return new URLSearchParams(found.split('?')[1] || '');
  };

  // 1. Unbound workspace d:\pictures (coordinator: null) + foreign host chat ec9f0708-... + hanging getConversationMetadata
  sandbox.api.setState({
    workspace: 'd:\\pictures',
    activeScopeKey: 'd:\\pictures',
    scopeEpoch: 1,
    lastSnapScopeEpoch: 1,
    sidecarConv: 'ec9f0708-1111-2222-3333-444455556666',
    lastHostConvId: '', // force syncHostConversationScope to run
    hostProjectId: 'proj-other',
    lastSnap: {
      scopeKey: 'd:\\pictures',
      projectId: '',
      coordinator: null,
      threads: [],
    },
  });
  metaBehavior = 'hang';
  const startMs = Date.now();
  await sandbox.api.loadTaskTodos({ force: true });
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 250, `loadTaskTodos with workspace must not block on metadata (took ${elapsedMs}ms)`);
  const qsUnbound = getLastQuery('/api/task_todos?');
  assert.equal(qsUnbound.get('workspace'), 'd:\\pictures');
  assert.equal(qsUnbound.get('workspaceKey'), 'd:\\pictures');
  assert.equal(qsUnbound.get('conversationId'), '');
  assert.equal(qsUnbound.get('projectId'), '');

  // 2. Bound Project A across foreign / own worker / retired coordinator vs active coordinator
  const ctxTarget = { kind: 'managed', id: 'thr-a1', targetKey: 'managed:thr-a1' };
  for (const unmatchedConv of ['conv-foreign-other', 'conv-worker-a', 'conv-retired-a']) {
    fetchCalls.length = 0;
    sandbox.api.setState({
      workspace: '/repo-a',
      activeScopeKey: '/repo-a',
      scopeEpoch: 2,
      lastSnapScopeEpoch: 2,
      sidecarConv: unmatchedConv,
      hostProjectId: unmatchedConv === 'conv-foreign-other' ? 'proj-other' : 'proj-a',
      lastSnap: {
        scopeKey: '/repo-a',
        projectId: 'proj-a',
        coordinator: { conversationId: 'conv-coord-a', projectId: 'proj-a' },
        threads: [{ threadId: 'thr-a1', conversationId: 'conv-worker-a' }],
      },
      activeCtxTarget: ctxTarget,
      clearCaches: true,
    });

    await sandbox.api.loadTaskTodos({ force: true });
    await sandbox.api.loadCoordTaskDetail('tsk-001', { force: true });
    await sandbox.api.loadAllTasksForArchivedScope({ force: true });
    await sandbox.api.loadTaskDossier('tsk-001');
    await sandbox.api.loadTaskDossierDoc('tsk-001', 'docs/spec.md', 'doc-1');
    await sandbox.api.fetchThreadContextDetail(ctxTarget, 'stamp-1', 2);

    assert.equal(fetchCalls.length, 6, `Expected all 6 endpoints called for ${unmatchedConv}`);
    const byEndpoint = [
      ['/api/task_todos', (qs) => !qs.has('taskId')],
      ['/api/tasks', (qs) => qs.get('taskId') === 'tsk-001'],
      ['/api/tasks', (qs) => !qs.has('taskId') && qs.get('includeArchived') === '1'],
      ['/api/task_dossier', (qs) => qs.get('taskId') === 'tsk-001'],
      ['/api/task_dossier_doc', (qs) => qs.get('target') === 'docs/spec.md'],
      ['/api/thread_context_detail', (qs) => qs.get('threadId') === 'thr-a1'],
    ];
    for (const [epPath, pred] of byEndpoint) {
      const matchUrl = fetchCalls.find((u) => {
        const [p, qStr] = u.split('?');
        return p === epPath && pred(new URLSearchParams(qStr || ''));
      });
      assert.ok(matchUrl, `Missing call for ${epPath} (${unmatchedConv})`);
      const qs = new URLSearchParams(matchUrl.split('?')[1]);
      assert.equal(qs.get('conversationId'), '', `${epPath} must strip ${unmatchedConv}`);
      assert.equal(qs.get('projectId'), 'proj-a');
      assert.equal(qs.get('workspaceKey'), '/repo-a');
    }
  }

  // When hostConvId === coordinator.conversationId, all 6 preserve conversationId
  fetchCalls.length = 0;
  sandbox.api.setState({
    sidecarConv: 'conv-coord-a',
    hostProjectId: 'proj-a',
    clearCaches: true,
  });
  await sandbox.api.loadTaskTodos({ force: true });
  await sandbox.api.loadCoordTaskDetail('tsk-001', { force: true });
  await sandbox.api.loadAllTasksForArchivedScope({ force: true });
  await sandbox.api.loadTaskDossier('tsk-001');
  await sandbox.api.loadTaskDossierDoc('tsk-001', 'docs/spec.md', 'doc-1');
  await sandbox.api.fetchThreadContextDetail(ctxTarget, 'stamp-1', 2);
  assert.equal(fetchCalls.length, 6);
  for (const url of fetchCalls) {
    const qs = new URLSearchParams(url.split('?')[1]);
    assert.equal(qs.get('conversationId'), 'conv-coord-a', `${url} must preserve matching coordinator conversationId`);
  }

  // Workspace-less board with empty boardProjectId also clears foreign hostProjectId when stripping hostConvId
  fetchCalls.length = 0;
  sandbox.api.setState({
    workspace: '',
    activeScopeKey: '/repo-a',
    scopeEpoch: 3,
    lastSnapScopeEpoch: 3,
    sidecarConv: 'conv-foreign-other',
    hostProjectId: 'proj-other',
    lastSnap: {
      scopeKey: '/repo-a',
      projectId: '',
      coordinator: { conversationId: 'conv-coord-a', projectId: '' },
      threads: [],
    },
    clearCaches: true,
  });
  await sandbox.api.loadCoordTaskDetail('tsk-001', { force: true });
  const qsNoWsEmptyProj = getLastQuery('/api/tasks?');
  assert.equal(qsNoWsEmptyProj.get('conversationId'), '');
  assert.equal(qsNoWsEmptyProj.get('projectId'), '');

  // 3. Standalone unbound conv: scope preserves conversationId without workspace/coordinator/projectId
  fetchCalls.length = 0;
  const metaCallsBefore = metaCalls;
  metaBehavior = 'ok';
  sandbox.api.setState({
    workspace: '',
    activeScopeKey: 'conv:conv-solo-1',
    scopeEpoch: 4,
    lastSnapScopeEpoch: 4,
    sidecarConv: 'conv-solo-1',
    lastHostConvId: '',
    hostProjectId: '',
    lastSnap: {
      scopeKey: 'conv:conv-solo-1',
      projectId: '',
      coordinator: null,
      threads: [],
    },
    clearCaches: true,
  });
  await sandbox.api.loadTaskTodos({ force: true });
  const qsSolo = getLastQuery('/api/task_todos?');
  assert.equal(qsSolo.get('conversationId'), 'conv-solo-1', 'Standalone conv: scope must keep conversationId');
  assert.ok(metaCalls > metaCallsBefore, 'Workspace-less loadTaskTodos must await metadata lookup');
});

test('Sidecar HTTP E2E: unbound workspace works with stripped conversationId while direct foreign conversationId remains Fail-Closed 403', async (t) => {
  const env = createTempEnv(t, 'pt-scope-http-');
  const { storeMod, restore } = await importFreshStoreAndDb(env);
  t.after(restore);

  await storeMod.initCoordinator({ workspacePath: env.repoA, coordinatorId: 'conv-coord-a' });
  await storeMod.initCoordinator({ workspacePath: env.repoB, coordinatorId: 'conv-coord-b' });

  const taskA = await storeMod.executeTaskAction({
    workspacePath: env.repoA,
    action: 'create',
    title: 'Repo A Task',
  });
  const dossierPathA = join(env.repoA, '.agents', 'tasks', `${taskA.task.localId}.md`);
  mkdirSync(dirname(dossierPathA), { recursive: true });
  writeFileSync(dossierPathA, `# ${taskA.task.localId}: Repo A Task\n\n## Roadmap & Todos\n- [ ] Step 1\n`, 'utf8');

  const regA = storeMod.loadRegistry();
  regA.threads['thr-a-1'] = {
    threadId: 'thr-a-1',
    conversationId: 'conv-worker-a',
    coordinatorId: 'conv-coord-a',
    workspaceKey: storeMod.normalizeKey(env.repoA),
    title: 'Worker A',
    archived: false,
  };
  storeMod.saveRegistry(regA);

  const ls = await startMockLs(t, {
    conversations: {
      'conv-coord-a': { id: 'conv-coord-a', state: { runState: 'RUN_STATE_IDLE' } },
      'conv-coord-b': { id: 'conv-coord-b', state: { runState: 'RUN_STATE_IDLE' } },
      'conv-worker-a': { id: 'conv-worker-a', state: { runState: 'RUN_STATE_IDLE' } },
    },
  });
  const sidecar = await startSidecarHttpServer(t, env, ls.address);

  // Positive: unbound directory with stripped conversationId='' succeeds 200
  const unboundEnc = encodeURIComponent(env.unboundDir);
  const posUnbound = await sidecar.request(
    `/api/task_todos?workspace=${unboundEnc}&workspaceKey=${unboundEnc}&conversationId=`,
  );
  assert.equal(posUnbound.status, 200);
  assert.equal(posUnbound.json.ok, true);
  assert.deepEqual(posUnbound.json.sources, []);
  assert.equal(posUnbound.json.counts.total, 0);

  // Negative Fail-Closed: direct request with unbound workspace + foreign project's worker or coordinator MUST 403
  for (const foreignConv of ['conv-worker-a', 'conv-coord-a']) {
    const negUnbound = await sidecar.request(
      `/api/task_todos?workspace=${unboundEnc}&conversationId=${encodeURIComponent(foreignConv)}`,
    );
    assert.equal(negUnbound.status, 403, `Expected 403 for unboundDir + ${foreignConv}`);
    assert.match(String(negUnbound.json.error || ''), /Cross-project access denied/);
  }

  // Negative Fail-Closed: direct request to repoA dossier/docs/tasks with repoB's coordinator MUST 403
  const repoAEnc = encodeURIComponent(env.repoA);
  const taskIdEnc = encodeURIComponent(taskA.task.taskKey);
  for (const url of [
    `/api/task_dossier?workspace=${repoAEnc}&taskId=${taskIdEnc}&conversationId=conv-coord-b`,
    `/api/task_dossier_doc?workspace=${repoAEnc}&taskId=${taskIdEnc}&target=README.md&conversationId=conv-coord-b`,
    `/api/tasks?workspace=${repoAEnc}&conversationId=conv-coord-b`,
  ]) {
    const negRes = await sidecar.request(url);
    assert.equal(negRes.status, 403, `Expected 403 for ${url}`);
    assert.match(String(negRes.json.error || ''), /Cross-project access denied/);
  }

  // Unbound workspace write guard: stripped conversationId='' triggers coordinator_required (NOT Cross-project access denied)
  const writeUnbound = await sidecar.request('/api/task_todos_action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspace: env.unboundDir,
      workspaceKey: env.unboundDir,
      conversationId: '',
      action: 'mount_checklist_doc',
      filePath: 'notes.md',
    }),
  });
  assert.equal(writeUnbound.status, 403);
  assert.equal(writeUnbound.json.errorCode, 'coordinator_required');
  assert.equal(String(writeUnbound.json.error || '').includes('Cross-project access denied'), false);
});

test('Backend saveSettingsWithFastResponse prioritizes workspacePath over foreign conversationId and never overwrites foreign project settings', async (t) => {
  const env = createTempEnv(t, 'pt-save-settings-iso-');
  const { storeMod, restore } = await importFreshStoreAndDb(env);
  t.after(restore);

  const keyA = storeMod.normalizeKey(env.repoA);
  const keyB = storeMod.normalizeKey(env.repoB);

  await storeMod.initCoordinator({ workspacePath: env.repoA, coordinatorId: 'conv-coord-a' });
  const reg = storeMod.loadRegistry();
  reg.threads['thr-a-1'] = {
    threadId: 'thr-a-1',
    conversationId: 'conv-worker-a',
    coordinatorId: 'conv-coord-a',
    workspaceKey: keyA,
    title: 'Worker A',
    archived: false,
  };
  storeMod.saveRegistry(reg);
  const coordTxPath = join(env.appDataDir, 'brain', 'conv-coord-a', '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(coordTxPath), { recursive: true });
  writeFileSync(
    coordTxPath,
    `${JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).\n</USER_SETTINGS_CHANGE>',
    })}\n${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-pro-a',
    })}\n`,
    'utf8',
  );

  // Seed repoA project override; repoB has NO coordinator registered yet
  const seedA = await storeMod.saveSettingsWithFastResponse({
    scope: 'project',
    workspaceKey: keyA,
    worktreeModel: 'gemini-4-pro-a',
  });
  assert.equal(seedA.ok, true);
  assert.notEqual(seedA.coordinatorModel, '', 'Seed check: repoA coordinator transcript model should resolve');

  // 1. Project save targeting repoB (workspacePath only) while foreign repoA coord/worker conversationId is attached
  for (const foreignConv of ['conv-coord-a', 'conv-worker-a']) {
    const resB = await storeMod.saveSettingsWithFastResponse({
      scope: 'project',
      workspacePath: env.repoB,
      conversationId: foreignConv,
      worktreeModel: 'gemini-4-pro-b',
    });
    assert.equal(resB.ok, true);
    assert.equal(resB.scopeKey, keyB, `Must resolve to repoB (${keyB}) despite ${foreignConv}`);
    assert.equal(resB.coordinatorModel, '', `Must not leak repoA coordinator model via ${foreignConv}`);
    const settingsDoc = storeMod.loadSettings();
    assert.equal(settingsDoc.projects[keyA]?.worktreeModel, 'gemini-4-pro-a', 'repoA override must stay untouched');
    assert.equal(settingsDoc.projects[keyB]?.worktreeModel, 'gemini-4-pro-b', 'repoB override must be saved');
  }

  // 2. Global save from unregistered standalone directory + foreign conversationId must not mis-attribute scopeKey to repoA
  const resGlobalUnbound = await storeMod.saveSettingsWithFastResponse({
    scope: 'global',
    workspacePath: env.unboundDir,
    conversationId: 'conv-coord-a',
    uiLanguage: 'zh-CN',
  });
  assert.equal(resGlobalUnbound.ok, true);
  assert.equal(resGlobalUnbound.scopeKey, '', 'Unregistered workspacePath must not fall back to foreign conversationId scopeKey');
  assert.equal(resGlobalUnbound.coordinatorModel, '', 'Must not leak foreign coordinatorModel on unbound global save');
});
