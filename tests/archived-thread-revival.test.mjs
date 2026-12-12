import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  closeStoreDb,
  CURRENT_SCHEMA_VERSION,
  openStoreDb,
  queryArchivedAgyThreadsByConversationIds,
  queryThreadById,
} from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  executeTaskDossierAction,
  getTaskDossierForScope,
  getThreadDetail,
  hasPostArchiveUserTurnEvidence,
  initCoordinator,
  loadRegistry,
  manageTasks,
  normalizeKey,
  resetRepoInfoCache,
  resetStorePerfCaches,
  saveRegistry,
  syncCompletionToCoordinator,
  syncThreads,
  unarchiveThread,
} from '../lib/store.mjs';
import { getTranscriptCacheStats, resetTranscriptCaches } from '../lib/transcript.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars/threads/main.mjs');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars/threads/app.js');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars/threads/index.html');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars/threads/theme.css');
const HOOK_HANDLER_PATH = join(REPO_ROOT, 'scripts/hook-handler.mjs');

function initGitRepo(dir, branch = 'dev') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

function createIsolatedEnv(t, prefix = 'pt-revive-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  resetLsEndpointCache();
  resetRepoInfoCache();
  resetStorePerfCaches();
  resetTranscriptCaches();

  t.after(() => {
    try {
      closeStoreDb();
    } catch {
      // Ignore close failures during teardown
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    resetRepoInfoCache();
    resetStorePerfCaches();
    resetTranscriptCaches();
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function createCaptureAgentApi(dir) {
  const logPath = join(dir, 'agentapi-capture.jsonl');
  const runnerPath = join(dir, 'fake-agentapi.mjs');
  writeFileSync(
    runnerPath,
    [
      'import { appendFileSync } from "node:fs";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'const argv = process.argv.slice(2);',
      'const isDirect = argv[0] === "send-message";',
      'const convId = argv.length >= 2 ? argv[argv.length - 2] : "";',
      'const message = argv.length >= 1 ? argv[argv.length - 1] : "";',
      'appendFileSync(logPath, JSON.stringify({ argv, isDirect, convId, message }) + "\\n", "utf8");',
      'process.stdout.write(JSON.stringify({ response: { sendMessage: { ok: true } } }));',
    ].join('\n'),
    'utf8',
  );

  let exePath;
  if (process.platform === 'win32') {
    exePath = join(dir, 'agentapi.cmd');
    writeFileSync(
      exePath,
      `@echo off\r\n"${process.execPath}" "${runnerPath}" %*\r\n`,
      'utf8',
    );
  } else {
    exePath = join(dir, 'agentapi');
    writeFileSync(exePath, `#!/bin/sh\nexec "${process.execPath}" "${runnerPath}" "$@"\n`, 'utf8');
    chmodSync(exePath, 0o755);
  }

  return {
    exePath,
    logPath,
    readCalls() {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

function startMockLsServer(t, { convMap = new Map(), listConvs = null } = {}) {
  const listCalls = [];
  const getCalls = [];
  const updateCalls = [];
  let failUpdate = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = String(req.url || '').split('?')[0];
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {};
      }
      res.setHeader('Content-Type', 'application/json');

      if (path.endsWith('/ListConversations')) {
        listCalls.push(body);
        const rows =
          typeof listConvs === 'function'
            ? listConvs(body)
            : Array.isArray(listConvs)
              ? listConvs
              : [...convMap.values()];
        const includeArchived = Boolean(body.includeArchived);
        const filtered = rows.filter((c) => {
          if (!c) return false;
          if (!includeArchived && c?.annotations?.archived === true) return false;
          return true;
        });
        res.end(JSON.stringify({ conversations: filtered }));
        return;
      }

      if (path.endsWith('/GetConversation')) {
        const cid = String(body.conversationId || body.id || '').trim();
        getCalls.push(cid);
        const conv = convMap.get(cid);
        if (!conv) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'conversation_not_found' }));
          return;
        }
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }

      if (path.endsWith('/UpdateConversation')) {
        updateCalls.push(body);
        if (failUpdate) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'simulated_ls_failure' }));
          return;
        }
        const cid = String(body.conversationId || body.id || '').trim();
        const existing = convMap.get(cid);
        if (existing) {
          existing.annotations = {
            ...(existing.annotations || {}),
            ...(body.annotations || {}),
            ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
          };
        }
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (path.endsWith('/GetSelectableModels') || path.endsWith('/GetModelConfig')) {
        res.end(JSON.stringify({ models: [], defaultModel: null }));
        return;
      }

      if (path.endsWith('/CreateConversation')) {
        const cid = `conv-mock-auto-${convMap.size + 1}`;
        const conv = {
          id: cid,
          state: { runState: 'RUN_STATE_IDLE', updateTime: new Date().toISOString() },
          annotations: {},
        };
        convMap.set(cid, conv);
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }

      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolveFn, rejectFn) => {
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      process.env.ANTIGRAVITY_LS_ADDRESS = address;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-revive-test';
      resetLsEndpointCache();
      t.after(() => {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // Ignore server close error
        }
      });
      resolveFn({
        address,
        listCalls,
        getCalls,
        updateCalls,
        setFailUpdate(flag) {
          failUpdate = Boolean(flag);
        },
      });
    });
  });
}

function writeTranscript(appDataDir, convId, steps) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const text = steps.map((s) => JSON.stringify(s)).join('\n') + '\n';
  writeFileSync(join(logsDir, 'transcript.jsonl'), text, 'utf8');
  return join(logsDir, 'transcript.jsonl');
}

function runHook(envVars, eventName, payload) {
  const childEnv = buildTestChildEnv(envVars);
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [HOOK_HANDLER_PATH, eventName], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error
      }
      rejectRun(new Error(`hook-handler(${eventName}) timed out`));
    }, 15_000);
    child.stdout.on('data', (c) => {
      stdout += String(c);
    });
    child.stderr.on('data', (c) => {
      stderr += String(c);
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once('close', (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
    child.stdin.end(JSON.stringify(payload || {}));
  });
}

function extractBalancedFn(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `${fnName} must exist in app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Could not find body brace for ${fnName}`);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${fnName}`);
}

async function startSidecarHttpServer(t, { tempRoot, geminiDir, appDataDir, lsAddress, exePath }) {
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
  page(path, handler) { this.pages.push({ path, handler }); }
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
      for (const [hk, hv] of Object.entries(headers)) {
        res.setHeader(hk, hv);
      }
      res.statusCode = Number(out?.init?.status) || 200;
      res.end(String(out?.body ?? ''));
      return;
    }
  }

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
    res.setHeader('Allow', [...new Set(samePathRoutes.map((r) => r.method))].join(', '));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 405, error: 'Method Not Allowed' }));
    return;
  }

  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }

  const out = await route.handler(data);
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

  const childEnv = buildTestChildEnv(
    {
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-revive-test',
      ...(exePath ? { ANTIGRAVITY_AGENTAPI_EXE: exePath } : {}),
    },
    { tempRoot },
  );

  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [driver], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const port = await new Promise((resolvePort, rejectPort) => {
    let buf = '';
    const timer = setTimeout(() => rejectPort(new Error('Sidecar driver timeout')), 15_000);
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      const m = buf.match(/READY\s+(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolvePort(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      buf += String(chunk);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`Sidecar driver exited ${code}: ${buf}`));
    });
  });

  t.after(() => {
    try {
      child.stdin.end();
      child.kill();
    } catch {
      // Ignore kill error
    }
  });

  return {
    port,
    async request(pathname, opts = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, opts);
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

test('Issue #86 static contracts & hygiene: API rev 38, 48 capabilities (thread_unarchive), POST-only /api/thread_unarchive, HTML/CSS/I18N parity, 19 infinite CSS & zero U+00B7', () => {
  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appSrc = readFileSync(APP_JS_PATH, 'utf8');
  const htmlSrc = readFileSync(INDEX_HTML_PATH, 'utf8');
  const cssSrc = readFileSync(THEME_CSS_PATH, 'utf8');
  const dbSrc = readFileSync(join(REPO_ROOT, 'lib/db.mjs'), 'utf8');
  const storeSrc = readFileSync(join(REPO_ROOT, 'lib/store.mjs'), 'utf8');
  const hookSrc = readFileSync(HOOK_HANDLER_PATH, 'utf8');
  const txSrc = readFileSync(join(REPO_ROOT, 'lib/transcript.mjs'), 'utf8');
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');

  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*41\s*;/);
  assert.match(appSrc, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*41\s*;/);
  const capsMatch = mainSrc.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(capsMatch, 'SERVER_CAPABILITIES must exist in sidecars/threads/main.mjs');
  const caps = capsMatch[1].match(/'[^']+'/g) || [];
  assert.equal(caps.length, 51, `Expected 51 SERVER_CAPABILITIES, got ${caps.length}`);
  assert.ok(caps.includes("'thread_unarchive'"), 'SERVER_CAPABILITIES must include thread_unarchive');

  // Drift files & DB schema & Directive invariants preserved
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 41, 'DEFAULT_DRIFT_WATCH_FILES must stay 41');
  assert.equal(CURRENT_SCHEMA_VERSION, 2, 'SQLite schema must stay v2');
  assert.match(hookSrc, /const\s+DIRECTIVE_VERSION\s*=\s*25\s*;/);

  // Strict POST-only registration, zero GET fallback
  assert.match(
    mainSrc,
    /app\.api\(\s*['"]\/api\/thread_unarchive['"]\s*,\s*handleThreadUnarchive\s*,\s*['"]POST['"]\s*\)/,
  );
  assert.equal(/registerDualApi\([^)]*thread_unarchive/.test(mainSrc), false);
  assert.equal(/thread_unarchive_get/.test(mainSrc), false);
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/);

  // Index DB query & store unarchive primitive + review P1/P2 contracts
  assert.match(dbSrc, /export\s+function\s+queryArchivedAgyThreadsByConversationIds\s*\(/);
  assert.match(dbSrc, /export\s+function\s+hasArchivedAgyThreadsEligibleForReconcile\s*\(/);
  assert.match(dbSrc, /hasArchivedAgyThreadsEligibleForReconcile[\s\S]*?LIMIT 1/);
  assert.match(storeSrc, /export\s+async\s+function\s+unarchiveThread\s*\(/);
  assert.match(storeSrc, /export\s+function\s+hasPostArchiveUserTurnEvidence\s*\(/);
  assert.match(
    storeSrc,
    /reconcileRevivedArchivedAgyThreads[\s\S]*?archivedReviveReconcileAtByScope\.get\([\s\S]*?hasArchivedAgyThreadsEligibleForReconcile/,
  );

  // HTML button placed right before #btn-archive-cur
  const unarchBtnIdx = htmlSrc.indexOf('id="btn-unarchive-cur"');
  const archBtnIdx = htmlSrc.indexOf('id="btn-archive-cur"');
  assert.ok(unarchBtnIdx > 0 && unarchBtnIdx < archBtnIdx, '#btn-unarchive-cur must precede #btn-archive-cur');

  // App.js syntax + VM parse + typeof guards inside sliced helpers
  new vm.Script(appSrc, { filename: 'app.js' });
  assert.match(appSrc, /function\s+supportsThreadUnarchive\s*\(/);
  assert.match(appSrc, /async\s+function\s+requestUnarchiveThread\s*\(/);
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);

  // Strict 3-locale I18N symmetry & zero U+00B7
  const i18nMatch = appSrc.match(/const\s+I18N\s*=\s*(\{[\s\S]*?\n  \});/);
  assert.ok(i18nMatch);
  const i18n = new Function(`return ${i18nMatch[1]}`)();
  const enKeys = Object.keys(i18n.en).sort();
  const zhCnKeys = Object.keys(i18n['zh-CN']).sort();
  const zhTwKeys = Object.keys(i18n['zh-TW']).sort();
  assert.deepEqual(zhCnKeys, enKeys);
  assert.deepEqual(zhTwKeys, enKeys);
  for (const key of [
    'actUnarchive',
    'actUnarchiving',
    'actUnarchiveTip',
    'unarchiveSuccessToast',
    'unarchiveLsWarnToast',
    'unarchiveErrToast',
    'unarchiveUnsupportedErr',
  ]) {
    assert.ok(enKeys.includes(key), `Missing I18N key ${key}`);
  }

  // CSS invariants: exact 19 non-comment infinite animations & 0 transition:all & unarchive rules
  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((cssNoComments.match(/\binfinite\b/g) || []).length, 19);
  assert.equal((cssNoComments.match(/transition:\s*all\b/g) || []).length, 0);
  assert.match(cssSrc, /button\.row-act\.act-unarchive/);
  assert.match(cssSrc, /:root\[data-theme="light"\]\s+button\.row-act\.act-unarchive/);

  // 10 localized READMEs synchronized to rev 38, 48 capabilities, thread_unarchive, detailsIdx <= 70, zero BOM/U+00B7
  const readmes = readdirSync(REPO_ROOT)
    .filter((n) => /^README(?:\.[a-zA-Z-]+)?\.md$/.test(n))
    .sort();
  assert.equal(readmes.length, 10, `Expected 10 README files, got ${readmes.length}`);
  for (const name of readmes) {
    const raw = readFileSync(join(REPO_ROOT, name));
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, `${name} must not have BOM`);
    const txt = raw.toString('utf8');
    assert.equal(txt.includes('\u00B7'), false, `${name} must not contain U+00B7`);
    assert.equal(txt.includes('rev 36'), false, `${name} must not have leftover rev 36`);
    assert.ok(txt.includes('rev 41'), `${name} missing rev 40`);
    assert.ok(txt.includes('51'), `${name} missing 50 capabilities`);
    assert.ok(txt.includes('thread_unarchive'), `${name} missing thread_unarchive`);
    assert.ok(txt.includes('#86'), `${name} missing #86`);
    const detailsIdx = txt.split(/\r?\n/).findIndex((l) => l.includes('<details')) + 1;
    assert.ok(detailsIdx > 0 && detailsIdx <= 70, `${name} <details> line ${detailsIdx} > 70`);
  }

  // Strict LF & zero U+00B7 across modified files
  for (const [label, src] of [
    ['lib/db.mjs', dbSrc],
    ['lib/store.mjs', storeSrc],
    ['lib/transcript.mjs', txSrc],
    ['scripts/hook-handler.mjs', hookSrc],
    ['sidecars/threads/main.mjs', mainSrc],
    ['sidecars/threads/app.js', appSrc],
    ['sidecars/threads/theme.css', cssSrc],
    ['tests/archived-thread-revival.test.mjs', selfSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must contain zero U+00B7`);
    if (label.endsWith('.mjs')) {
      assert.equal(src.includes('\r\n'), false, `${label} must strictly use LF`);
    }
  }
});

test('Phase 1 Main Channel: PreInvocation and Stop hooks auto-revive archived AGY worker threads, sync coordinator + task dossier, and never revive coordinator or unchanged archived threads', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-hooks-');
  const repoDir = join(tempRoot, 'repo-hooks');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const agentApi = createCaptureAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = agentApi.exePath;

  const coordConv = 'conv-coord-hook-001';
  const retiredCoordConv = 'conv-coord-retired-hook';
  const workerConv1 = 'conv-worker-hook-pre-001';
  const workerConv2 = 'conv-worker-hook-stop-002';
  const workerConv3 = 'conv-worker-hook-noop-003';

  const pastArchIso = new Date(Date.now() - 120_000).toISOString();
  const pastStepIso = new Date(Date.now() - 150_000).toISOString();
  const newStepIso = new Date(Date.now() - 5_000).toISOString();

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [workerConv1, { id: workerConv1, state: { runState: 'RUN_STATE_RUNNING' }, annotations: { archived: true } }],
    [workerConv2, { id: workerConv2, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [workerConv3, { id: workerConv3, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } }],
  ]);
  const ls = await startMockLsServer(t, { convMap });

  await initCoordinator({
    workspacePath: repoDir,
    conversationId: retiredCoordConv,
    title: '[Coordinator] Old',
  });
  await initCoordinator({
    workspacePath: repoDir,
    conversationId: coordConv,
    title: '[Coordinator] Active',
  });

  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    title: 'Auto revive verification task',
    issueRef: '#86',
  });
  assert.equal(taskRes.ok, true);
  const taskId = taskRes.task.taskKey;
  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId: taskRes.task.localId,
  });

  const reg = loadRegistry();
  reg.threads['thr-001'] = {
    threadId: 'thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: workerConv1,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'PreInvocation Archived Worker',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: pastArchIso,
    lastSyncedStepIndex: 2,
    archivedMaxStepIndex: 2,
    createdAt: pastStepIso,
    updatedAt: pastArchIso,
  };
  reg.threads['thr-002'] = {
    threadId: 'thr-002',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: workerConv2,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    taskId,
    title: 'Stop Hook Archived Worker',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: pastArchIso,
    lastSyncedStepIndex: 2,
    archivedMaxStepIndex: 2,
    lastSummary: 'Old summary before archive.',
    createdAt: pastStepIso,
    updatedAt: pastArchIso,
  };
  reg.threads['thr-003'] = {
    threadId: 'thr-003',
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: workerConv3,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Unchanged Archived Worker',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: pastArchIso,
    lastSyncedStepIndex: 4,
    archivedMaxStepIndex: 4,
    lastSummary: 'Already synced step 4.',
    createdAt: pastStepIso,
    updatedAt: pastArchIso,
  };
  saveRegistry(reg);
  await manageTasks({
    action: 'link_thread',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId: taskRes.task.localId,
    threadId: 'thr-002',
  });

  writeTranscript(appDataDir, workerConv1, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: pastStepIso },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Old answer', created_at: pastStepIso },
  ]);
  writeTranscript(appDataDir, workerConv2, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: pastStepIso },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Old answer', created_at: pastStepIso },
    { step_index: 4, type: 'USER_INPUT', content: 'Re-run bugfix', created_at: newStepIso },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      content: '### Thread Summary\nHook Stop auto-revive delivered sync.',
      tool_calls: [],
      created_at: newStepIso,
    },
  ]);
  writeTranscript(appDataDir, workerConv3, [
    { step_index: 0, type: 'USER_INPUT', content: 'Old turn', created_at: pastStepIso },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      content: '### Thread Summary\nAlready synced step 4.',
      tool_calls: [],
      created_at: pastStepIso,
    },
  ]);

  const hookEnv = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-revive-test',
    ANTIGRAVITY_AGENTAPI_EXE: agentApi.exePath,
  };

  // 1. PreInvocation revives archived AGY worker thr-001 when new user turn signal exists, preserving lastSyncedStepIndex watermark
  const preRes = await runHook(hookEnv, 'PreInvocation', {
    conversationId: workerConv1,
    lastUserInput: 'Resume thr-001 with follow-up prompt',
    initialNumSteps: 4,
  });
  assert.equal(preRes.status, 0);
  const thr1After = queryThreadById(openStoreDb(), 'thr-001');
  assert.equal(thr1After.archived, false);
  assert.equal(thr1After.archivedAt || '', '');
  assert.equal(thr1After.runState, 'RUN_STATE_RUNNING');
  assert.equal(thr1After.bucket, 'working');
  assert.equal(thr1After.lastSyncedStepIndex, 2, 'Watermark must survive revive for dedup');

  // 2. PreInvocation for retired coordinator never revives or converts coordinator into worker row
  const preRetiredCoord = await runHook(hookEnv, 'PreInvocation', { conversationId: retiredCoordConv });
  assert.equal(preRetiredCoord.status, 0);
  assert.equal(Object.keys(loadRegistry().threads).length, 3);

  // 3. Stop hook revives thr-002 with new step 5, sends [THREAD_COMPLETION_SYNC], and updates task dossier
  const stopRes = await runHook(hookEnv, 'Stop', { conversationId: workerConv2 });
  assert.equal(stopRes.status, 0);
  const thr2After = queryThreadById(openStoreDb(), 'thr-002');
  assert.equal(thr2After.archived, false);
  assert.equal(thr2After.runState, 'RUN_STATE_IDLE');
  assert.equal(thr2After.lastSyncedStepIndex, 5);

  const calls = agentApi.readCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].convId, coordConv);
  assert.match(calls[0].message, /\[THREAD_COMPLETION_SYNC\]/);

  const dossierRes = await getTaskDossierForScope({
    taskId: taskRes.task.localId,
    workspacePath: repoDir,
    coordinatorId: coordConv,
  });
  assert.ok(dossierRes.ok);
  const taskDossierMd = readFileSync(join(repoDir, '.agents', 'tasks', 'tsk-001.md'), 'utf8');
  assert.match(taskDossierMd, /thr-002/);
  assert.match(taskDossierMd, /Stop Hook Archived Worker/);

  // 4. Stop hook on unchanged archived thr-003 (no new step growth) must NOT resurrect
  const stopNoop = await runHook(hookEnv, 'Stop', { conversationId: workerConv3 });
  assert.equal(stopNoop.status, 0);
  assert.equal(queryThreadById(openStoreDb(), 'thr-003').archived, true);
  assert.equal(agentApi.readCalls().length, 1);
});

test('Phase 1 Backup Channel: 12s throttled ListConversations revives short-turn IDLE and active RUNNING threads, syncs task dossier, enforces strict anti-false-resurrection and anti-jitter grace period', async (t) => {
  const { tempRoot, appDataDir } = createIsolatedEnv(t, 'pt-revive-reconcile-');
  const repoDir = join(tempRoot, 'repo-reconcile');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const agentApi = createCaptureAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = agentApi.exePath;

  const coordConv = 'conv-coord-reconcile-001';
  const shortIdleConv = 'conv-revive-short-idle';
  const liveRunConv = 'conv-revive-live-run';
  const staleTrapConv = 'conv-trap-false-resurrection';
  const justArchConv = 'conv-trap-grace-window';

  const nowMs = Date.now();
  const ancientCreatedIso = new Date(nowMs - 86_400_000 * 10).toISOString();
  const archivedOldIso = new Date(nowMs - 60_000).toISOString();
  const stepOldIso = new Date(nowMs - 90_000).toISOString();
  const newShortTurnIso = new Date(nowMs - 2_000).toISOString();
  const archivedJustNowIso = new Date(nowMs - 1_500).toISOString();

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [
      shortIdleConv,
      {
        id: shortIdleConv,
        state: { runState: 'RUN_STATE_IDLE', updateTime: newShortTurnIso },
        annotations: { archived: false },
      },
    ],
    [
      liveRunConv,
      {
        id: liveRunConv,
        state: { runState: 'RUN_STATE_RUNNING', updateTime: newShortTurnIso },
        annotations: { archived: false },
      },
    ],
    [
      staleTrapConv,
      {
        id: staleTrapConv,
        state: { runState: 'RUN_STATE_IDLE', updateTime: stepOldIso },
        annotations: { archived: false },
      },
    ],
    [
      justArchConv,
      {
        id: justArchConv,
        state: { runState: 'RUN_STATE_RUNNING', updateTime: archivedJustNowIso },
        annotations: { archived: false },
      },
    ],
  ]);
  const ls = await startMockLsServer(t, { convMap });

  await initCoordinator({
    workspacePath: repoDir,
    conversationId: coordConv,
    title: '[Coordinator] Reconcile',
  });
  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    title: 'Short turn task',
    issueRef: '#86',
  });
  await executeTaskDossierAction({
    action: 'init',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId: taskRes.task.localId,
  });

  const reg = loadRegistry();
  reg.threads['thr-short'] = {
    threadId: 'thr-short',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: shortIdleConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    taskId: taskRes.task.taskKey,
    title: 'Fast 10s Short Turn Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archivedOldIso,
    lastSyncedStepIndex: 1,
    archivedMaxStepIndex: 1,
    createdAt: ancientCreatedIso,
    updatedAt: archivedOldIso,
  };
  reg.threads['thr-live'] = {
    threadId: 'thr-live',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: liveRunConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Live Running Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archivedOldIso,
    lastSyncedStepIndex: 1,
    archivedMaxStepIndex: 1,
    createdAt: ancientCreatedIso,
    updatedAt: archivedOldIso,
  };
  reg.threads['thr-trap'] = {
    threadId: 'thr-trap',
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: staleTrapConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Historical Archived Trap',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archivedOldIso,
    lastSyncedStepIndex: 3,
    archivedMaxStepIndex: 3,
    createdAt: ancientCreatedIso,
    updatedAt: archivedOldIso,
  };
  reg.threads['thr-grace'] = {
    threadId: 'thr-grace',
    projectSeq: 4,
    localId: 'thr-004',
    displayId: 'thr-004',
    conversationId: justArchConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Just Archived Grace Trap',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archivedJustNowIso,
    lastSyncedStepIndex: 1,
    archivedMaxStepIndex: 1,
    createdAt: ancientCreatedIso,
    updatedAt: archivedJustNowIso,
  };
  saveRegistry(reg);
  await manageTasks({
    action: 'link_thread',
    workspacePath: repoDir,
    coordinatorId: coordConv,
    taskId: taskRes.task.localId,
    threadId: 'thr-short',
  });

  // Short-turn transcript has new USER_INPUT + PLANNER_RESPONSE newer than archivedAt even though mtimes are all now
  writeTranscript(appDataDir, shortIdleConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: stepOldIso },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Old turn', created_at: stepOldIso },
    { step_index: 3, type: 'USER_INPUT', content: 'Fast turn', created_at: newShortTurnIso },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      content: '### Thread Summary\nFast short turn already IDLE.',
      tool_calls: [],
      created_at: newShortTurnIso,
    },
  ]);
  // Live running transcript has no new finished steps yet
  writeTranscript(appDataDir, liveRunConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Old', created_at: stepOldIso },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Old', created_at: stepOldIso },
  ]);
  // Historical trap transcript has NO new steps or timestamps newer than archivedAt (only disk write mtime is new!)
  writeTranscript(appDataDir, staleTrapConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Historical', created_at: stepOldIso },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      content: '### Thread Summary\nHistorical answer.',
      tool_calls: [],
      created_at: stepOldIso,
    },
  ]);

  // Verify DB point query filters accurately on idx_threads_conv_id
  const db = openStoreDb();
  const pointHits = queryArchivedAgyThreadsByConversationIds(
    db,
    [shortIdleConv, staleTrapConv, 'nonexistent-conv'],
    { scopeKey },
  );
  assert.equal(pointHits.length, 2);

  // First sync: calls ListConversations ONCE, revives thr-short (bypassing PROCESS_BOOT_ISO + 8s wait) & thr-live, keeps traps archived!
  const snap1 = await syncThreads({
    workspacePath: repoDir,
    coordinatorId: coordConv,
    includeArchived: true,
  });
  assert.equal(ls.listCalls.length, 1);
  assert.equal(ls.listCalls[0].includeArchived, false);
  assert.deepEqual(ls.listCalls[0].tags, ['project-thread']);

  const after1 = loadRegistry().threads;
  assert.equal(after1['thr-short'].archived, false, 'Short-turn completed thread must auto-revive');
  assert.equal(
    after1['thr-short'].lastSyncedStepIndex,
    4,
    'Short-turn must bypass old-thread IDLE block and deliver completion callback immediately',
  );
  assert.equal(after1['thr-live'].archived, false, 'LS RUNNING thread must auto-revive');
  assert.equal(after1['thr-live'].runState, 'RUN_STATE_RUNNING');

  assert.equal(
    after1['thr-trap'].archived,
    true,
    'ANTI-FALSE-RESURRECTION: archived:false + IDLE without new steps MUST stay archived',
  );
  assert.equal(
    after1['thr-grace'].archived,
    true,
    'GRACE WINDOW: newly archived thread (<8s) MUST stay archived',
  );

  // Verify callback and task dossier update ran only for thr-short (never thr-trap)
  const calls = agentApi.readCalls();
  assert.equal(calls.length, 1);
  assert.match(calls[0].message, /\[THREAD_COMPLETION_SYNC\].*thr-001/);

  const dossier = await getTaskDossierForScope({
    taskId: taskRes.task.localId,
    workspacePath: repoDir,
    coordinatorId: coordConv,
  });
  assert.equal(dossier.ok, true);
  const shortDossierMd = readFileSync(join(repoDir, '.agents', 'tasks', 'tsk-001.md'), 'utf8');
  assert.match(shortDossierMd, /thr-001/);
  assert.equal(snap1.threads.filter((x) => !x.archived).length, 2);

  // Second immediate poll without force must respect 12s throttle and skip ListConversations
  await syncThreads({ workspacePath: repoDir, coordinatorId: coordConv });
  assert.equal(ls.listCalls.length, 1, '12s throttle must prevent back-to-back ListConversations calls');

  // Forced reconcile bypasses 12s throttle when eligible archived AGY thread still exists
  await syncThreads({
    workspacePath: repoDir,
    coordinatorId: coordConv,
    forceArchivedReconcile: true,
  });
  assert.equal(ls.listCalls.length, 2, 'forceArchivedReconcile bypasses 12s throttle');
  assert.equal(loadRegistry().threads['thr-trap'].archived, true);
});

test('Edge cases: unarchive grace anti-bounce, retired coordinator migration in unarchiveThread & syncCompletionToCoordinator, and cleaned worktree callback copy', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-edges-');
  const repoDir = join(tempRoot, 'repo-edges');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const agentApi = createCaptureAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = agentApi.exePath;

  const oldCoord = 'conv-coord-retired-edge';
  const newCoord = 'conv-coord-active-edge';
  const goneWtConv = 'conv-worker-gone-wt';
  const liveWtConv = 'conv-worker-live-wt';

  const nowIso = new Date().toISOString();
  const convMap = new Map([
    [oldCoord, { id: oldCoord, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [newCoord, { id: newCoord, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    // Intentionally return stale annotations.archived=true initially to verify unarchive grace anti-bounce
    [goneWtConv, { id: goneWtConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } }],
    [liveWtConv, { id: liveWtConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
  ]);
  const ls = await startMockLsServer(t, { convMap });

  // Bind old coordinator, seed thread pointing to oldCoord & already cleaned worktree (worktreePath='') with residual branch
  await initCoordinator({
    workspacePath: repoDir,
    conversationId: oldCoord,
    title: '[Coordinator] Old',
  });
  const reg = loadRegistry();
  reg.threads['thr-gone-wt'] = {
    threadId: 'thr-gone-wt',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: goneWtConv,
    coordinatorId: oldCoord,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: '',
    branch: 'thread/thr-001-cleaned-orphan',
    git: { exists: false, dirtyCount: 0, aheadCount: 0, merged: true },
    title: 'Cleaned Worktree Restored Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: new Date(Date.now() - 60_000).toISOString(),
    lastSyncedStepIndex: 1,
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    updatedAt: nowIso,
  };
  reg.threads['thr-live-wt'] = {
    threadId: 'thr-live-wt',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: liveWtConv,
    coordinatorId: oldCoord,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: repoDir,
    branch: 'dev',
    title: 'Active Worktree Thread With Retired Coord',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    updatedAt: nowIso,
  };
  saveRegistry(reg);

  // Rebind to newCoord (retiring oldCoord)
  await initCoordinator({
    workspacePath: repoDir,
    conversationId: newCoord,
    title: '[Coordinator] New Active',
  });

  // 1. unarchiveThread migrates retired coordinatorId -> newCoord & calls LS UpdateConversation({ archived: false })
  ls.setFailUpdate(false);
  // First verify even if LS transiently fails, manual unarchiveThread doesn't crash; let's test success RPC first
  const restRes = await unarchiveThread(
    'thr-gone-wt',
    { workspacePath: repoDir, coordinatorId: newCoord },
    { source: 'manual', syncLs: true },
  );
  assert.equal(restRes.ok, true);
  assert.equal(restRes.unarchived, true);
  assert.equal(restRes.migratedCoordinatorId, newCoord);
  assert.equal(restRes.thread.archived, false);
  assert.equal(restRes.thread.coordinatorId, newCoord);
  const workerUpdateCalls = ls.updateCalls.filter(
    (c) => c.conversationId === goneWtConv && c.annotations?.archived === false,
  );
  assert.equal(workerUpdateCalls.length, 1);

  // Put LS back to stale archived=true to test 8s unarchiveAt grace period during syncThreads
  convMap.get(goneWtConv).annotations.archived = true;
  await syncThreads({ workspacePath: repoDir, coordinatorId: newCoord, includeArchived: true });
  const afterStaleLs = queryThreadById(openStoreDb(), 'thr-gone-wt');
  assert.equal(afterStaleLs.archived, false, 'Unarchive grace window must prevent LS stale bounce-back');

  // 2. Cleaned worktree safety: getThreadDetail & syncThreads succeed cleanly without throwing
  const detail = await getThreadDetail('thr-gone-wt', {
    workspacePath: repoDir,
    coordinatorId: newCoord,
  });
  assert.equal(detail.threadId, 'thr-gone-wt');
  assert.equal(detail.worktreePath, '');

  // 3. syncCompletionToCoordinator on cleaned-worktree thread omits 'Isolated branch' despite residual t.branch
  writeTranscript(appDataDir, goneWtConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: '### Thread Summary\nNo worktree exists now.', tool_calls: [] },
  ]);
  const cbGone = await syncCompletionToCoordinator({ threadId: 'thr-gone-wt', force: false });
  assert.equal(cbGone.synced, true);

  // 4. syncCompletionToCoordinator on thr-live-wt whose coordinatorId STILL pointed to retired oldCoord routes to newCoord & emits Isolated branch
  writeTranscript(appDataDir, liveWtConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1' },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '### Thread Summary\nRouted to new coordinator.', tool_calls: [] },
  ]);
  const cbLive = await syncCompletionToCoordinator({ threadId: 'thr-live-wt', force: false });
  assert.equal(cbLive.synced, true);
  assert.equal(queryThreadById(openStoreDb(), 'thr-live-wt').coordinatorId, newCoord);

  const calls = agentApi.readCalls();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].convId, newCoord);
  assert.equal(calls[1].convId, newCoord);
  assert.equal(calls[0].message.includes('Isolated branch'), false, 'Cleaned worktree must NOT emit Isolated branch');
  assert.equal(calls[1].message.includes('Isolated branch'), true, 'Live worktree MUST emit Isolated branch');

  // Verify hook-handler PreInvocation [APT Update] reminder omits Isolated branch when worktreePath is empty despite residual branch
  const updReg = loadRegistry();
  updReg.threads['thr-apt-gone'] = {
    threadId: 'thr-apt-gone',
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: 'conv-worker-apt-gone',
    coordinatorId: newCoord,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: '',
    branch: 'thread/thr-003-orphan-branch',
    title: 'APT Update Cleaned WT',
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    archived: false,
    lastCompletedAt: new Date().toISOString(),
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
  };
  saveRegistry(updReg);
  writeTranscript(appDataDir, 'conv-worker-apt-gone', [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1' },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '### Thread Summary\nFinished without worktree.', tool_calls: [] },
  ]);
  const aptPre = await runHook(
    {
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-revive-test',
      ANTIGRAVITY_AGENTAPI_EXE: agentApi.exePath,
    },
    'PreInvocation',
    { conversationId: newCoord },
  );
  assert.equal(aptPre.status, 0);
  const aptInjected = JSON.parse(aptPre.stdout || '{}');
  const aptText = (aptInjected.injectSteps || [])
    .map((s) => s?.systemMessage?.systemMessage || '')
    .join('\n');
  assert.match(aptText, /\[APT Update\]/);
  assert.match(aptText, /thr-003/);
  assert.equal(aptText.includes('Isolated branch'), false, '[APT Update] must NOT emit Isolated branch when worktreePath is empty');

  // Re-archiving restored cleaned-worktree thread works cleanly
  const reArch = await archiveThread('thr-gone-wt', { workspacePath: repoDir, removeWorktree: true });
  assert.equal(reArch.ok, true);
  assert.equal(reArch.thread.archived, true);
});

test('Phase 2 Sidecar POST-only /api/thread_unarchive: strict POST (GET 405, _get 404), fail-closed validation, LS failure tolerance, and idempotency', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-http-');
  const repoDir = join(tempRoot, 'repo-http');
  const foreignDir = join(tempRoot, 'repo-foreign');
  initGitRepo(repoDir, 'dev');
  initGitRepo(foreignDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const coordConv = 'conv-coord-http';
  const thrConv = 'conv-worker-http';
  const internalConv = 'conv-internal-http';

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [thrConv, { id: thrConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } }],
    [internalConv, { id: internalConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } }],
  ]);
  const ls = await startMockLsServer(t, { convMap });

  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] HTTP' });
  await initCoordinator({ workspacePath: foreignDir, conversationId: 'conv-foreign', title: '[Coordinator] Foreign' });

  const reg = loadRegistry();
  reg.threads['thr-http-001'] = {
    threadId: 'thr-http-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: thrConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'HTTP Unarchive Target',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: new Date(Date.now() - 30_000).toISOString(),
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 30_000).toISOString(),
  };
  reg.threads['thr-internal-002'] = {
    threadId: 'thr-internal-002',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: internalConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    purpose: 'task_dossier_refresh',
    title: '__pt_task_dossier_refresh__',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: new Date(Date.now() - 30_000).toISOString(),
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 30_000).toISOString(),
  };
  saveRegistry(reg);

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    lsAddress: ls.address,
  });

  // Boot meta & headers verify rev 39 / 50 capabilities
  const page = await sidecar.request('/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-pt-api-revision'), '41');

  // Strict POST-only: GET returns 405, _get returns 404
  const getMethodRes = await sidecar.request('/api/thread_unarchive');
  assert.equal(getMethodRes.status, 405);
  const getLegacyRes = await sidecar.request('/api/thread_unarchive_get');
  assert.equal(getLegacyRes.status, 404);

  // Missing threadId -> fail-closed 400
  const missingTid = await sidecar.request('/api/thread_unarchive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: repoDir, coordinatorId: coordConv }),
  });
  assert.equal(missingTid.json.ok, false);
  assert.equal(missingTid.json.statusCode, 400);

  // Foreign workspace -> fail-closed rejected
  const foreignRes = await sidecar.request('/api/thread_unarchive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: foreignDir, coordinatorId: 'conv-foreign', threadId: 'thr-http-001' }),
  });
  assert.equal(foreignRes.json.ok, false);

  // Internal dossier refresh thread -> fail-closed 403
  const internalRes = await sidecar.request('/api/thread_unarchive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: repoDir, coordinatorId: coordConv, threadId: 'thr-internal-002' }),
  });
  assert.equal(internalRes.json.ok, false);
  assert.equal(internalRes.json.statusCode, 403);

  // Even when LS UpdateConversation returns 500, manual restore stays resilient and succeeds locally
  ls.setFailUpdate(true);
  const restoreOk = await sidecar.request('/api/thread_unarchive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: repoDir, coordinatorId: coordConv, threadId: 'thr-http-001' }),
  });
  assert.equal(restoreOk.status, 200);
  assert.equal(restoreOk.json.ok, true);
  assert.equal(restoreOk.json.action, 'thread_unarchive');
  assert.equal(restoreOk.json.archived, false);
  assert.equal(restoreOk.json.unarchived, true);
  assert.equal(restoreOk.json.lsSynced, false, 'Manual unarchive must report lsSynced=false when LS fails');
  assert.equal(restoreOk.json.serverInfo.apiRevision, 41);
  assert.equal(restoreOk.json.serverInfo.capabilities.includes('thread_unarchive'), true);
  assert.ok(ls.updateCalls.some((c) => c.conversationId === thrConv && c.annotations?.archived === false));

  // Idempotent repeat POST on active thread -> alreadyActive: true, lsSynced: true, ZERO LS RPC calls
  const updateCountBeforeRepeat = ls.updateCalls.length;
  const repeatRes = await sidecar.request('/api/thread_unarchive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: repoDir, coordinatorId: coordConv, threadId: 'thr-http-001' }),
  });
  assert.equal(repeatRes.json.ok, true);
  assert.equal(repeatRes.json.alreadyActive, true);
  assert.equal(repeatRes.json.lsSynced, true);
  assert.equal(ls.updateCalls.length, updateCountBeforeRepeat, 'Already-active restore must NOT trigger LS RPC');
});

test('Phase 2 Frontend UI VM: capability gating, archived list/task-card row Restore button, View B header Restore button, POST-only call, double-click lock & .task-group-header isolation', async () => {
  const appSrc = readFileSync(APP_JS_PATH, 'utf8');
  const i18nMatch = appSrc.match(/const\s+I18N\s*=\s*(\{[\s\S]*?\n  \});/);
  assert.ok(i18nMatch);

  const fnCode = [
    extractBalancedFn(appSrc, 'supportsThreadUnarchive'),
    extractBalancedFn(appSrc, 'resetThreadUnarchiveUiState'),
    extractBalancedFn(appSrc, 'requestUnarchiveThread'),
    extractBalancedFn(appSrc, 'renderSwarmRow'),
    extractBalancedFn(appSrc, 'renderThreadHeader'),
    extractBalancedFn(appSrc, 'bindOverviewEvents'),
  ].join('\n\n');

  const btnUnarchiveCur = {
    hidden: true,
    disabled: false,
    textContent: '',
    title: '',
  };
  const els = new Map([
    ['btn-unarchive-cur', btnUnarchiveCur],
    ['btn-archive-cur', { hidden: true }],
    ['btn-clean-wt-cur', { hidden: true }],
    ['btn-merge-wt-cur', { hidden: true }],
    ['btn-cancel-cur', { hidden: true }],
    ['btn-copy-codex-resume', { hidden: true, disabled: false, dataset: {}, title: '', innerHTML: '' }],
    ['btn-popout-cur', { hidden: true }],
    ['chat-status-dot', { className: '' }],
    ['composer-meta', { innerHTML: '', dataset: {} }],
    ['chat-tid', { textContent: '', title: '', dataset: {} }],
    ['chat-title-text', { textContent: '', title: '' }],
    ['chat-engine-badge', { hidden: true, className: '', textContent: '', title: '' }],
    ['chat-ssh-badge', { hidden: true, className: '', textContent: '', title: '' }],
    ['chat-sandbox-badge', { hidden: true, textContent: '', className: '', title: '' }],
    ['chat-model-badge', { hidden: true, textContent: '', title: '' }],
    ['chat-branch-pill', { hidden: true, textContent: '', title: '' }],
    ['chat-usage-bar', { hidden: true, innerHTML: '' }],
  ]);

  const posts = [];
  const toasts = [];
  const switchedTabs = [];
  let postResolver = null;
  let postShouldFail = false;

  const ctx = {
    I18N_RAW: new Function(`return ${i18nMatch[1]}`)(),
    LOCALE: 'en',
    L() {
      return ctx.I18N_RAW[ctx.LOCALE] || ctx.I18N_RAW.en;
    },
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    fmtRel: () => '1m ago',
    relTime: () => '1m ago',
    cleanPreviewText: (s) => String(s || ''),
    extractThreadSummaryText: (th) => th.lastSummary || '',
    extractStatusHeadline: () => '',
    computeInlineSubtitle: () => 'idle',
    getActiveMainWorkerConvId: () => '',
    formatThreadModelLabel: () => 'Flash',
    formatModelDisplay: () => 'Flash',
    formatDuration: () => '5s',
    computeLiveDurationMs: () => 5000,
    isCodexThread: () => false,
    isClaudeThread: () => false,
    buildRowEngineBadgesHtml: () => '',
    getThreadDisplayId: (th) => th.localId || th.threadId,
    renderIco: (name) => `<svg data-ico="${name}"></svg>`,
    ICONS: {
      doneCheck: '',
      archCheck: '',
      rowSpinner: '',
      waitAlert: '',
      copy: '',
      folder: '',
      chevronDown: '',
      plus: '',
    },
    pendingModelByThread: new Map(),
    modelMenuOpen: false,
    elLiveBar: { hidden: false },
    syncSendButtonState: () => {},
    closeModelMenu: () => {},
    applyInternalDossierReadOnlyUiState: () => {},
    updateCoordinatorControls: () => {},
    cachedThreads: [],
    syncHostConversationScope: async () => {},
    buildScopePayload: (extra) => ({ workspace: '/repo', coordinatorId: 'coord-1', ...extra }),
    postApi: async (url, query, body, opts) => {
      posts.push({ url, query, body, opts });
      if (postShouldFail) throw new Error('Simulated backend unarchive error');
      if (postResolver) {
        return new Promise((r) => {
          postResolver = () => r({ ok: true, action: 'thread_unarchive', lsSynced: true, thread: { ...body, archived: false } });
        });
      }
      return {
        ok: true,
        action: 'thread_unarchive',
        lsSynced: ctx.mockLsSynced !== false,
        thread: { ...body, archived: false },
      };
    },
    mockLsSynced: true,
    flashToast: (msg, tone) => toasts.push({ msg, tone }),
    switchBoardTab: (tab) => switchedTabs.push(tab),
    refreshBoard: async () => {},
    renderBoard: () => {},
    refreshOpenThread: async () => {},
    serverApiRevision: 36,
    serverCapabilities: new Set(['compact_state_payload']),
    threadUnarchiveMutationToken: 0,
    threadUnarchiveBusyIds: new Set(),
    scopeEpoch: 1,
    currentTab: 'archived',
    openThreadId: '',
    openThreadObj: null,
    lastSnap: null,
    lastBoardKey: 'k1',
    lastThreadsCardsRenderKey: 'k2',
    lastArchivedRenderKey: 'k3',
    lastArchivedTasksSecRenderKey: 'k4',
    lastThreadStamp: 's1',
    cachedArchivedThreads: [],
    cachedArchivedLoaded: true,
    cachedArchivedDigest: 'd1',
    archivedTasksListLoaded: true,
    cachedTaskDetailByKey: new Map(),
    activeThreadsById: new Map(),
    document: {
      getElementById: (id) => els.get(id) || null,
    },
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Promise,
  };

  vm.createContext(ctx);
  vm.runInContext(
    `
    const L = () => ctx.L();
    ${fnCode}
    ctx.exported = {
      supportsThreadUnarchive,
      resetThreadUnarchiveUiState,
      requestUnarchiveThread,
      renderSwarmRow,
      renderThreadHeader,
      bindOverviewEvents,
      setTab: (t) => { currentTab = t; },
      setOpenThreadId: (id) => { openThreadId = id; },
      setCap: (rev, caps) => { serverApiRevision = rev; serverCapabilities = new Set(caps); },
      getBusy: () => threadUnarchiveBusyIds,
      getActiveMap: () => activeThreadsById,
    };
    `,
    Object.assign(ctx, { ctx }),
  );

  const api = ctx.exported;

  // 1. Old rev 36 without 'thread_unarchive' -> Restore button hidden in row & View B header
  assert.equal(api.supportsThreadUnarchive(), false);
  const archRowOld = api.renderSwarmRow({
    threadId: 'pt-thr-arch-1',
    localId: 'thr-001',
    title: 'Archived Row',
    archived: true,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(archRowOld.includes('act-unarchive'), false);

  api.renderThreadHeader({
    threadId: 'pt-thr-arch-1',
    localId: 'thr-001',
    title: 'Archived Row',
    archived: true,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(btnUnarchiveCur.hidden, true);

  // 2. rev 38 + 'thread_unarchive' -> Restore rendered on archived row (standalone OR expanded task-card row), hidden on active/internal rows
  api.setCap(38, ['compact_state_payload', 'thread_unarchive']);
  assert.equal(api.supportsThreadUnarchive(), true);

  const archRowHtml = api.renderSwarmRow({
    threadId: 'pt-thr-arch-1',
    localId: 'thr-001',
    title: 'Archived Row',
    archived: true,
    runState: 'RUN_STATE_IDLE',
  });
  assert.match(archRowHtml, /class="row-act act-unarchive"/);
  assert.match(archRowHtml, /data-action="unarchive-thread"/);
  assert.match(archRowHtml, /data-id="pt-thr-arch-1"/);

  const activeRowHtml = api.renderSwarmRow({
    threadId: 'pt-thr-active-1',
    localId: 'thr-002',
    title: 'Active Row',
    archived: false,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(activeRowHtml.includes('act-unarchive'), false);

  const internalRowHtml = api.renderSwarmRow({
    threadId: 'pt-thr-int-1',
    localId: 'thr-003',
    purpose: 'task_dossier_refresh',
    title: '__pt_task_dossier_refresh__',
    archived: true,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(internalRowHtml.includes('act-unarchive'), false);

  // 3. View B header Restore button visible on archived worker, hidden on active worker
  api.renderThreadHeader({
    threadId: 'pt-thr-arch-1',
    localId: 'thr-001',
    title: 'Archived Row',
    archived: true,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(btnUnarchiveCur.hidden, false);
  assert.equal(btnUnarchiveCur.textContent, 'Restore');

  api.renderThreadHeader({
    threadId: 'pt-thr-active-1',
    localId: 'thr-002',
    title: 'Active Row',
    archived: false,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(btnUnarchiveCur.hidden, true);

  // 4. requestUnarchiveThread enforces POST-only (allowGetFallback: false), double-click busy guard, failure toast & success tab switch
  const btnStub = { disabled: false, textContent: 'Restore' };
  let finishPending;
  postResolver = true;
  const customPostPromise = new Promise((resolve) => {
    finishPending = () => {
      postResolver();
      resolve();
    };
  });
  const req1 = api.requestUnarchiveThread(
    { threadId: 'pt-thr-arch-1', localId: 'thr-001', taskId: 'tsk-001' },
    { triggerBtn: btnStub },
  );
  // Allow async postApi setup tick
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(api.getBusy().has('pt-thr-arch-1'), true);
  assert.equal(btnStub.disabled, true);

  // Duplicate click while in flight must no-op immediately
  const reqDup = await api.requestUnarchiveThread(
    { threadId: 'pt-thr-arch-1', localId: 'thr-001' },
    { triggerBtn: btnStub },
  );
  assert.equal(reqDup, null);
  assert.equal(posts.length, 1, 'Double-click while busy must NOT send duplicate POST');
  assert.equal(posts[0].url, '/api/thread_unarchive');
  assert.equal(posts[0].opts.allowGetFallback, false);

  finishPending();
  await req1;
  await customPostPromise.catch(() => {});
  assert.equal(api.getBusy().has('pt-thr-arch-1'), false);
  assert.deepEqual(switchedTabs, ['threads']);
  assert.equal(toasts.at(-1)?.tone, 'ok');

  // Error toast + button unlock when POST fails
  postShouldFail = true;
  postResolver = null;
  await api.requestUnarchiveThread({ threadId: 'pt-thr-arch-1', localId: 'thr-001' }, { triggerBtn: btnStub });
  assert.equal(toasts.at(-1)?.tone, 'err');
  assert.equal(btnStub.disabled, false);
  assert.equal(api.getBusy().has('pt-thr-arch-1'), false);

  // 5. bindOverviewEvents delegates click on .row-act[data-action="unarchive-thread"] to POST /api/thread_unarchive
  postShouldFail = false;
  let clickHandler = null;
  const containerStub = {
    dataset: {},
    addEventListener(type, fn) {
      if (type === 'click') clickHandler = fn;
    },
  };
  api.bindOverviewEvents(containerStub);
  assert.equal(typeof clickHandler, 'function');
  const rowBtnStub = {
    disabled: false,
    textContent: 'Restore',
    dataset: { action: 'unarchive-thread', id: 'pt-thr-arch-1' },
  };
  clickHandler({
    stopPropagation: () => {},
    target: {
      closest: (sel) =>
        sel === 'button[data-action]' || sel === '[data-action]' || sel === '.row-act'
          ? rowBtnStub
          : null,
    },
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(posts.length, 3);
  assert.equal(posts[2].url, '/api/thread_unarchive');
  assert.equal(posts[2].body.threadId, 'pt-thr-arch-1');
  assert.equal(posts[2].opts.allowGetFallback, false);

  // 6. When lsSynced === false, requestUnarchiveThread shows explicit warning toast ('warn')
  ctx.mockLsSynced = false;
  await api.requestUnarchiveThread({ threadId: 'pt-thr-arch-1', localId: 'thr-001' }, { triggerBtn: btnStub });
  const warnToast = toasts.at(-1);
  assert.equal(warnToast?.tone, 'warn');
  assert.match(warnToast?.msg || '', /LS|revert/i);
  ctx.mockLsSynced = true;

  // 7. Task-group-header was NOT modified vs baseline (tsk-057 collaboration boundary)
  const { stdout: appDiffOut } = await execFileAsync(
    'git',
    ['diff', 'dev', '--', 'sidecars/threads/app.js'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(
    /task-group-header|renderTaskGroupHeader/.test(appDiffOut),
    false,
    'Issue #86 diff must NOT modify .task-group-header owned by parallel tsk-057',
  );
});

test('Review P1-1 regression: running-when-archived AGY thread continuing current turn (incl. <8s grace & 2s clock skew) never revives on Stop Hook or sends [THREAD_COMPLETION_SYNC]', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-p1-1-');
  const repoDir = join(tempRoot, 'repo-p1-1');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const agentApi = createCaptureAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = agentApi.exePath;

  const coordConv = 'conv-coord-p1-1';
  const runningConvOldArch = 'conv-run-arch-old';
  const runningConvLiveGrace = 'conv-run-arch-grace';

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [runningConvOldArch, { id: runningConvOldArch, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } }],
    [runningConvLiveGrace, { id: runningConvLiveGrace, state: { runState: 'RUN_STATE_RUNNING' }, annotations: { archived: false } }],
  ]);
  const ls = await startMockLsServer(t, { convMap });
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] P1-1' });

  const nowMs = Date.now();
  const preUserIso = new Date(nowMs - 25_000).toISOString();
  const oldArchIso = new Date(nowMs - 15_000).toISOString();
  const tailReplyIso = new Date(nowMs - 1_000).toISOString();

  writeTranscript(appDataDir, runningConvOldArch, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: new Date(nowMs - 60_000).toISOString() },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Turn 1 done', tool_calls: [], created_at: new Date(nowMs - 50_000).toISOString() },
    { step_index: 2, type: 'USER_INPUT', content: 'Turn 2 started before archive', created_at: preUserIso },
  ]);
  writeTranscript(appDataDir, runningConvLiveGrace, [
    { step_index: 0, type: 'USER_INPUT', content: 'Running turn before archive', created_at: new Date(nowMs - 2_000).toISOString() },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Calling tools', tool_calls: [{ name: 'read_file' }], created_at: new Date(nowMs - 1_000).toISOString() },
  ]);

  const reg = loadRegistry();
  reg.threads['thr-p11-old'] = {
    threadId: 'thr-p11-old',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: runningConvOldArch,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Archived While Turn 2 Running (>8s ago)',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: oldArchIso,
    archivedMaxStepIndex: 2,
    lastSyncedStepIndex: 1,
    createdAt: new Date(nowMs - 60_000).toISOString(),
    updatedAt: oldArchIso,
  };
  reg.threads['thr-p11-grace'] = {
    threadId: 'thr-p11-grace',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: runningConvLiveGrace,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Archive Running Thread Then Immediately Hit Stop',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    createdAt: new Date(nowMs - 3_000).toISOString(),
    updatedAt: new Date(nowMs - 1_000).toISOString(),
  };
  saveRegistry(reg);

  // Live archive the RUNNING thread first (captures archivedAt = now and archivedMaxStepIndex)
  const archLiveRes = await archiveThread('thr-p11-grace', { workspacePath: repoDir, removeWorktree: false });
  assert.equal(archLiveRes.ok, true);
  const graceArchivedAtMs = Date.parse(archLiveRes.thread.archivedAt);

  // Case A: Same pre-archive Turn 2 writes subsequent PLANNER_RESPONSE after archivedAt and triggers Stop (>8s past archive)
  writeTranscript(appDataDir, runningConvOldArch, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: new Date(nowMs - 60_000).toISOString() },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Turn 1 done', tool_calls: [], created_at: new Date(nowMs - 50_000).toISOString() },
    { step_index: 2, type: 'USER_INPUT', content: 'Turn 2 started before archive', created_at: preUserIso },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: 'Working step', tool_calls: [{ name: 'run_command' }], created_at: tailReplyIso },
    { step_index: 4, type: 'PLANNER_RESPONSE', content: '### Thread Summary\nFinished same pre-archive turn.', tool_calls: [], created_at: tailReplyIso },
  ]);

  // Case B: Thread archived within 8s grace finishes pre-archive running turn (no post-archive USER_INPUT) -> stays archived;
  // plus pre-#86 legacy archive (!hasArchivedMaxStep) inside +2s tolerance window also stays archived.
  const withinClockSkewIso = new Date(graceArchivedAtMs + 1_000).toISOString();
  writeTranscript(appDataDir, runningConvLiveGrace, [
    { step_index: 0, type: 'USER_INPUT', content: 'Running turn before archive', created_at: new Date(graceArchivedAtMs - 2_000).toISOString() },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Calling tools', tool_calls: [{ name: 'read_file' }], created_at: new Date(graceArchivedAtMs - 1_000).toISOString() },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '### Thread Summary\nTail completion of pre-archive turn.', tool_calls: [], created_at: withinClockSkewIso },
  ]);

  const legacySkewConv = 'conv-run-legacy-skew';
  convMap.set(legacySkewConv, { id: legacySkewConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } });
  const regSkew = loadRegistry();
  regSkew.threads['thr-p11-legacy-skew'] = {
    threadId: 'thr-p11-legacy-skew',
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: legacySkewConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Legacy Archive Within 2s Clock Skew',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archLiveRes.thread.archivedAt,
    lastSyncedStepIndex: 1,
    createdAt: new Date(graceArchivedAtMs - 10_000).toISOString(),
    updatedAt: archLiveRes.thread.archivedAt,
  };
  saveRegistry(regSkew);
  writeTranscript(appDataDir, legacySkewConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Old turn', created_at: new Date(graceArchivedAtMs - 5_000).toISOString() },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Synced 1', tool_calls: [], created_at: new Date(graceArchivedAtMs - 4_000).toISOString() },
    { step_index: 2, type: 'USER_INPUT', content: 'Within +2s skew without archivedMaxStepIndex', created_at: withinClockSkewIso },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: '### Thread Summary\nShould stay archived.', tool_calls: [], created_at: new Date(graceArchivedAtMs + 1_200).toISOString() },
  ]);

  const hookEnv = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-revive-test',
    ANTIGRAVITY_AGENTAPI_EXE: agentApi.exePath,
  };

  const stopOld = await runHook(hookEnv, 'Stop', { conversationId: runningConvOldArch });
  assert.equal(stopOld.status, 0);
  assert.equal(queryThreadById(openStoreDb(), 'thr-p11-old').archived, true, 'Same-turn completion after archive MUST NOT revive');

  const stopGrace = await runHook(hookEnv, 'Stop', { conversationId: runningConvLiveGrace });
  assert.equal(stopGrace.status, 0);
  assert.equal(queryThreadById(openStoreDb(), 'thr-p11-grace').archived, true, 'Within 8s grace without new user turn MUST NOT revive');

  const stopLegacySkew = await runHook(hookEnv, 'Stop', { conversationId: legacySkewConv });
  assert.equal(stopLegacySkew.status, 0);
  assert.equal(
    queryThreadById(openStoreDb(), 'thr-p11-legacy-skew').archived,
    true,
    'Without archivedMaxStepIndex, +1s inside 2s clock skew MUST NOT revive',
  );
  assert.equal(agentApi.readCalls().length, 0, 'Zero [THREAD_COMPLETION_SYNC] callbacks allowed');
});

test('Review P1-2 regression: historical archive lacking archivedMaxStepIndex with trailing GENERIC checkpoint step > lastSyncedStepIndex never falsely resurrects', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-p1-2-');
  const repoDir = join(tempRoot, 'repo-p1-2');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const agentApi = createCaptureAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = agentApi.exePath;

  const coordConv = 'conv-coord-p1-2';
  const legacyConv = 'conv-legacy-generic-tail';
  const oldStepIso = new Date(Date.now() - 120_000).toISOString();
  const archivedIso = new Date(Date.now() - 60_000).toISOString();
  const genericIso = new Date(Date.now() - 10_000).toISOString();

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [
      legacyConv,
      {
        id: legacyConv,
        state: { runState: 'RUN_STATE_IDLE', updateTime: genericIso },
        annotations: { archived: false },
      },
    ],
  ]);
  const ls = await startMockLsServer(t, { convMap });
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] P1-2' });

  // Note: archivedMaxStepIndex intentionally OMITTED (simulating pre-#86 legacy archive record)
  const reg = loadRegistry();
  reg.threads['thr-legacy-gen'] = {
    threadId: 'thr-legacy-gen',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: legacyConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Historical Archive With Trailing GENERIC Step',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archivedIso,
    lastSyncedStepIndex: 2,
    createdAt: oldStepIso,
    updatedAt: archivedIso,
  };
  saveRegistry(reg);

  // Trailing GENERIC step pushes maxStepIndex=5 (> lastSyncedStepIndex=2), while latestUserStepIndex=0 (<2)
  writeTranscript(appDataDir, legacyConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: oldStepIso },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: '### Thread Summary\nSynced at step 2.', tool_calls: [], created_at: oldStepIso },
    { step_index: 5, type: 'GENERIC', content: 'post-turn checkpoint', updated_at: genericIso },
  ]);

  await syncThreads({ workspacePath: repoDir, coordinatorId: coordConv, forceArchivedReconcile: true });
  assert.equal(
    queryThreadById(openStoreDb(), 'thr-legacy-gen').archived,
    true,
    'Reconcile must NEVER compare trailing GENERIC maxStepIndex against lastSyncedStepIndex',
  );

  const hookEnv = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-revive-test',
    ANTIGRAVITY_AGENTAPI_EXE: agentApi.exePath,
  };
  const stopRes = await runHook(hookEnv, 'Stop', { conversationId: legacyConv });
  assert.equal(stopRes.status, 0);
  assert.equal(
    queryThreadById(openStoreDb(), 'thr-legacy-gen').archived,
    true,
    'Stop hook must NEVER revive pre-#86 archive due to trailing GENERIC step',
  );
  assert.equal(agentApi.readCalls().length, 0);
});

test('Review P2-1 regression: Hook revival triggers best-effort LS unarchive so post-8s syncSingleThreadRecord stays active without bouncing back', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-p2-1-hook-');
  const repoDir = join(tempRoot, 'repo-p2-1');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const coordConv = 'conv-coord-p2-1';
  const hookConv = 'conv-hook-best-effort-ls';

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    // LS initially still says annotations.archived: true!
    [hookConv, { id: hookConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } }],
  ]);
  const ls = await startMockLsServer(t, { convMap });
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] P2-1' });

  const reg = loadRegistry();
  reg.threads['thr-p21-hook'] = {
    threadId: 'thr-p21-hook',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: hookConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Hook Best-Effort LS Unarchive Target',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: new Date(Date.now() - 60_000).toISOString(),
    archivedMaxStepIndex: 1,
    lastSyncedStepIndex: 1,
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
  };
  saveRegistry(reg);

  const preRes = await runHook(
    {
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-revive-test',
    },
    'PreInvocation',
    {
      conversationId: hookConv,
      lastUserInput: 'Resume after archive',
      initialNumSteps: 3,
    },
  );
  assert.equal(preRes.status, 0);
  assert.ok(
    ls.updateCalls.some((c) => c.conversationId === hookConv && c.annotations?.archived === false),
    'PreInvocation revival must best-effort call UpdateConversation({ archived: false })',
  );
  assert.equal(convMap.get(hookConv).annotations.archived, false);

  // Simulate >8s elapsed after Hook revival (beyond 8s unarchivedAt grace window)
  const db = openStoreDb();
  const expiredGraceIso = new Date(Date.now() - 20_000).toISOString();
  const row = queryThreadById(db, 'thr-p21-hook');
  assert.equal(row.archived, false);
  const regExpired = loadRegistry();
  regExpired.threads['thr-p21-hook'].unarchivedAt = expiredGraceIso;
  regExpired.threads['thr-p21-hook'].runState = 'RUN_STATE_IDLE';
  saveRegistry(regExpired);

  convMap.get(hookConv).state.runState = 'RUN_STATE_IDLE';
  await syncThreads({ workspacePath: repoDir, coordinatorId: coordConv });
  const afterSync = queryThreadById(openStoreDb(), 'thr-p21-hook');
  assert.equal(afterSync.archived, false, 'Post-grace syncSingleThreadRecord must stay active because LS was unarchived');
});

test('Review P2-2 & P2-1 regression: unarchiveThread never mutates active RUNNING threads (zero writes / worktree preserved / zero LS RPC), and reports lsSynced cleanly for Codex vs AGY failure', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-p2-2-');
  const repoDir = join(tempRoot, 'repo-p2-2');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const coordConv = 'conv-coord-p2-2';
  const activeRunConv = 'conv-active-running-p22';
  const activeWtConv = 'conv-active-wt-p22';
  const fakeMissingWt = join(tempRoot, 'nonexistent-wt-still-active');

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [activeRunConv, { id: activeRunConv, state: { runState: 'RUN_STATE_RUNNING' }, annotations: { archived: false } }],
    [activeWtConv, { id: activeWtConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
  ]);
  const ls = await startMockLsServer(t, { convMap });
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] P2-2' });

  const startMs = Date.now() - 10_000;
  const reg = loadRegistry();
  reg.threads['thr-active-run'] = {
    threadId: 'thr-active-run',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: activeRunConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Active Running Thread',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
    duration: {
      totalMs: 10_000,
      completedMs: 0,
      currentTurnMs: 10_000,
      activeRunStartedAt: startMs,
      turns: 1,
      source: 'transcript',
    },
    createdAt: new Date(startMs).toISOString(),
    updatedAt: new Date(startMs).toISOString(),
  };
  reg.threads['thr-active-wt'] = {
    threadId: 'thr-active-wt',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: activeWtConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: fakeMissingWt,
    branch: 'thread/thr-002-active',
    git: { exists: false, aheadCount: 1 },
    title: 'Already Active Thread With Worktree Metadata',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    createdAt: new Date(startMs).toISOString(),
    updatedAt: new Date(startMs).toISOString(),
  };
  reg.threads['thr-codex-arch'] = {
    threadId: 'thr-codex-arch',
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    engine: 'codex',
    conversationId: 'codex:thr-003-conv',
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Archived Codex Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: new Date(startMs).toISOString(),
    createdAt: new Date(startMs - 5000).toISOString(),
    updatedAt: new Date(startMs).toISOString(),
  };
  saveRegistry(reg);

  const db = openStoreDb();
  const runBefore = queryThreadById(db, 'thr-active-run');
  const wtBefore = queryThreadById(db, 'thr-active-wt');
  const lsCallsBefore = ls.updateCalls.length;

  // 1. Stale IDLE reconcile racing against active RUNNING thread -> zero writes, RUNNING & activeRunStartedAt preserved
  const raceRes = await unarchiveThread(
    'thr-active-run',
    { workspacePath: repoDir, coordinatorId: coordConv },
    { source: 'reconcile', runState: 'RUN_STATE_IDLE', syncLs: false },
  );
  assert.equal(raceRes.ok, true);
  assert.equal(raceRes.alreadyActive, true);
  assert.equal(raceRes.unarchived, false);
  const runAfter = queryThreadById(db, 'thr-active-run');
  assert.equal(runAfter.runState, 'RUN_STATE_RUNNING');
  assert.equal(runAfter.duration?.activeRunStartedAt, startMs);
  assert.equal(runAfter.rowVersion, runBefore.rowVersion, 'Non-manual already-active unarchive must do ZERO DB writes');

  // 2. Manual restore on already-active thread via HTTP POST -> alreadyActive: true, zero DB writes, zero LS RPC, preserves worktreePath & git
  const sidecar = await startSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    lsAddress: ls.address,
  });
  const activePost = await sidecar.request('/api/thread_unarchive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: repoDir, coordinatorId: coordConv, threadId: 'thr-active-wt' }),
  });
  assert.equal(activePost.json.ok, true);
  assert.equal(activePost.json.alreadyActive, true);
  assert.equal(activePost.json.lsSynced, true);
  assert.equal(ls.updateCalls.length, lsCallsBefore, 'Manual restore of active thread must NOT call LS');
  const wtAfter = queryThreadById(db, 'thr-active-wt');
  assert.equal(wtAfter.worktreePath, fakeMissingWt, 'Manual restore of active thread must preserve worktreePath');
  assert.deepEqual(wtAfter.git, wtBefore.git, 'Manual restore of active thread must preserve git metadata');
  assert.equal(wtAfter.rowVersion, wtBefore.rowVersion, 'Manual restore of active thread must do ZERO DB writes');

  // 3. Manual restore of archived Codex thread -> lsSynced: true and ZERO AGY LS calls
  const codexPost = await sidecar.request('/api/thread_unarchive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: repoDir, coordinatorId: coordConv, threadId: 'thr-codex-arch' }),
  });
  assert.equal(codexPost.json.ok, true);
  assert.equal(codexPost.json.unarchived, true);
  assert.equal(codexPost.json.lsSynced, true);
  assert.equal(ls.updateCalls.length, lsCallsBefore, 'Non-AGY engine unarchive must not call AGY LS');
});

test('Review P2-3 & Hook immunity regression: active coordinator / Codex / internal dossier threads immune to Hooks, plus throttle-first LIMIT 1 & updateTime negative cache skipping duplicate transcript parses', async (t) => {
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-p2-3-neg-');
  const repoDir = join(tempRoot, 'repo-p2-3');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const agentApi = createCaptureAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = agentApi.exePath;

  const coordConv = 'conv-coord-immune';
  const codexConv = 'codex:conv-immune';
  const internalConv = 'conv-internal-immune';
  const negConv = 'conv-neg-cache-001';

  const nowMs = Date.now();
  const updateT1 = new Date(nowMs - 50_000).toISOString();
  const updateT2 = new Date(nowMs - 5_000).toISOString();
  const oldStepIso = new Date(nowMs - 90_000).toISOString();
  const newUserIso = new Date(nowMs - 2_000).toISOString();

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [
      negConv,
      {
        id: negConv,
        state: { runState: 'RUN_STATE_IDLE', updateTime: updateT1 },
        annotations: { archived: false },
      },
    ],
  ]);
  const ls = await startMockLsServer(t, { convMap });
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] Immune' });

  const reg = loadRegistry();
  reg.threads['thr-codex-imm'] = {
    threadId: 'thr-codex-imm',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    engine: 'codex',
    conversationId: codexConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Archived Codex Worker',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: new Date(nowMs - 60_000).toISOString(),
    createdAt: oldStepIso,
    updatedAt: updateT1,
  };
  reg.threads['thr-internal-imm'] = {
    threadId: 'thr-internal-imm',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: internalConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    purpose: 'task_dossier_refresh',
    title: '__pt_task_dossier_refresh__',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: new Date(nowMs - 60_000).toISOString(),
    createdAt: oldStepIso,
    updatedAt: updateT1,
  };
  reg.threads['thr-neg'] = {
    threadId: 'thr-neg',
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: negConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Negative Cache Archived Trap',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: updateT1,
    archivedMaxStepIndex: 1,
    lastSyncedStepIndex: 1,
    createdAt: oldStepIso,
    updatedAt: updateT1,
  };
  saveRegistry(reg);

  writeTranscript(appDataDir, internalConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Refresh', created_at: newUserIso },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Done', tool_calls: [], created_at: newUserIso },
  ]);
  writeTranscript(appDataDir, negConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Turn 1', created_at: oldStepIso },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done 1', tool_calls: [], created_at: oldStepIso },
  ]);

  const hookEnv = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-revive-test',
    ANTIGRAVITY_AGENTAPI_EXE: agentApi.exePath,
  };

  // A. Hook immunity: active coordinator, non-AGY Codex, and internal dossier refresh thread remain untouched
  for (const cid of [coordConv, codexConv, internalConv]) {
    const rPre = await runHook(hookEnv, 'PreInvocation', { conversationId: cid });
    assert.equal(rPre.status, 0);
    const rStop = await runHook(hookEnv, 'Stop', { conversationId: cid });
    assert.equal(rStop.status, 0);
  }
  const db = openStoreDb();
  assert.equal(Object.keys(loadRegistry().threads).length, 3);
  assert.equal(queryThreadById(db, 'thr-codex-imm').archived, true);
  assert.equal(queryThreadById(db, 'thr-internal-imm').archived, true);

  // B. Negative cache & throttle-first verification:
  // 1) First reconcile parses transcript once (populates transcript activity/timeline cache) and stores neg cache
  resetTranscriptCaches();
  await syncThreads({ workspacePath: repoDir, coordinatorId: coordConv, forceArchivedReconcile: true });
  assert.equal(ls.listCalls.length, 1);
  assert.equal(queryThreadById(db, 'thr-neg').archived, true);
  assert.ok(getTranscriptCacheStats().activity >= 1, 'First pass should inspect transcript');

  // 1b) Without force inside 12s window, throttle-first short-circuits before SQLite & ListConversations
  await syncThreads({ workspacePath: repoDir, coordinatorId: coordConv });
  assert.equal(ls.listCalls.length, 1, '12s throttle must short-circuit before ListConversations');

  // 2) Clear transcript caches WITHOUT clearing store negative cache; unchanged updateTime=T1 MUST skip transcript re-parse
  resetTranscriptCaches();
  assert.equal(getTranscriptCacheStats().activity, 0);
  await syncThreads({ workspacePath: repoDir, coordinatorId: coordConv, forceArchivedReconcile: true });
  assert.equal(ls.listCalls.length, 2);
  assert.equal(
    getTranscriptCacheStats().activity,
    0,
    'Negative cache must skip duplicate transcript.jsonl parsing while updateTime is unchanged',
  );

  // 3) Advance LS conv.state.updateTime -> negative cache invalidates and re-parses transcript
  convMap.get(negConv).state.updateTime = updateT2;
  await syncThreads({ workspacePath: repoDir, coordinatorId: coordConv, forceArchivedReconcile: true });
  assert.equal(ls.listCalls.length, 3);
  assert.ok(
    getTranscriptCacheStats().activity >= 1,
    'Changing conv.state.updateTime must invalidate negative cache and re-check transcript',
  );
  assert.equal(queryThreadById(db, 'thr-neg').archived, true);
});

test('Review Round 2 (thr-728) P2 & P3-1/P3-2 regression: PreInvocation post-archive user-turn gate, hasPostArchiveUserTurnEvidence tolerance matrix, and immediate <8s Stop re-run delivery', async (t) => {
  const baseMs = Date.now();
  const iso = (deltaMs) => new Date(baseMs + deltaMs).toISOString();

  // 1. Pure unit matrix for hasPostArchiveUserTurnEvidence (P3-2 tolerance window & boundaries)
  const archIso = iso(0);
  const thrWithBaseline = { archived: true, archivedAt: archIso, archivedMaxStepIndex: 2, lastSyncedStepIndex: 1 };
  const thrLegacyNoArchMax = { archived: true, archivedAt: archIso, lastSyncedStepIndex: 2 };

  // Pre-archive user turn (userMs < archivedAtMs) MUST always return false even with higher user index
  assert.equal(
    hasPostArchiveUserTurnEvidence(thrWithBaseline, { latestUserStepIndex: 5, latestUserStepAt: iso(-1) }),
    false,
    'userMs < archivedAtMs must strictly return false',
  );
  // Within [archivedAtMs, archivedAtMs + 2000ms] tolerance window:
  assert.equal(
    hasPostArchiveUserTurnEvidence(thrWithBaseline, { latestUserStepIndex: 3, latestUserStepAt: iso(1_000) }),
    true,
    'P3-2: userMs in [0, +2000ms] WITH archivedMaxStepIndex & userIdx > baseline must revive',
  );
  assert.equal(
    hasPostArchiveUserTurnEvidence(thrWithBaseline, { latestUserStepIndex: 2, latestUserStepAt: iso(1_000) }),
    false,
    'P3-2: userMs in [0, +2000ms] WITHOUT userIdx > archivedMaxStepIndex must stay false',
  );
  assert.equal(
    hasPostArchiveUserTurnEvidence(thrLegacyNoArchMax, { latestUserStepIndex: 3, latestUserStepAt: iso(1_000) }),
    false,
    'P3-2: userMs in [0, +2000ms] WITHOUT archivedMaxStepIndex must stay false',
  );
  // Strictly past +2000ms tolerance window:
  assert.equal(
    hasPostArchiveUserTurnEvidence(thrWithBaseline, { latestUserStepIndex: 3, latestUserStepAt: iso(2_500) }),
    true,
  );
  assert.equal(
    hasPostArchiveUserTurnEvidence(thrWithBaseline, { latestUserStepIndex: 2, latestUserStepAt: iso(2_500) }),
    false,
  );
  // Missing timestamps fallback:
  assert.equal(
    hasPostArchiveUserTurnEvidence(thrWithBaseline, { latestUserStepIndex: 3, latestUserStepAt: '' }),
    true,
  );
  assert.equal(
    hasPostArchiveUserTurnEvidence(thrLegacyNoArchMax, { latestUserStepIndex: 0, latestUserStepAt: '' }),
    false,
  );

  // 2. End-to-end PreInvocation negative & positive gates + immediate <8s Stop re-run (P3-1 + P3-2)
  const { tempRoot, geminiDir, appDataDir } = createIsolatedEnv(t, 'pt-revive-r2-');
  const repoDir = join(tempRoot, 'repo-r2');
  initGitRepo(repoDir, 'dev');
  const scopeKey = normalizeKey(repoDir);

  const agentApi = createCaptureAgentApi(tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = agentApi.exePath;

  const coordConv = 'conv-coord-r2';
  const preBgConv = 'conv-pre-bg-guard';
  const preFlushedConv = 'conv-pre-flushed';
  const quickStopConv = 'conv-quick-stop-under-8s';

  const convMap = new Map([
    [coordConv, { id: coordConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
    [preBgConv, { id: preBgConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } }],
    [preFlushedConv, { id: preFlushedConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } }],
    [quickStopConv, { id: quickStopConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: false } }],
  ]);
  const ls = await startMockLsServer(t, { convMap });
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] R2' });

  const oldTs = new Date(Date.now() - 60_000).toISOString();
  const archPastTs = new Date(Date.now() - 30_000).toISOString();

  // Transcript for preBgConv already contains pre-archive USER_INPUT(step 0) plus steps 1..4 (maxStepIndex=4, 5 steps)
  writeTranscript(appDataDir, preBgConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Pre-archive running prompt', created_at: oldTs },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Thinking step', tool_calls: [], created_at: oldTs },
    { step_index: 2, type: 'PLANNER_RESPONSE', content: 'Tool 1', tool_calls: [{ name: 'run_command' }], created_at: oldTs },
    { step_index: 3, type: 'GENERIC', content: 'Tool output', created_at: oldTs },
    { step_index: 4, type: 'PLANNER_RESPONSE', content: 'Same turn continuation', tool_calls: [{ name: 'read_file' }], created_at: new Date(Date.now() - 1_000).toISOString() },
  ]);
  // Transcript for preFlushedConv already received a post-archive USER_INPUT step
  writeTranscript(appDataDir, preFlushedConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Old turn', created_at: oldTs },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Old reply', tool_calls: [], created_at: oldTs },
    { step_index: 3, type: 'USER_INPUT', content: 'Flushed post-archive prompt', created_at: new Date(Date.now() - 1_000).toISOString() },
  ]);
  // Transcript for quickStopConv starts with pre-archive turn, archived right now, then re-run 1s later
  writeTranscript(appDataDir, quickStopConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Original turn', created_at: oldTs },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Original done', tool_calls: [], created_at: oldTs },
  ]);

  const reg = loadRegistry();
  reg.threads['thr-pre-bg'] = {
    threadId: 'thr-pre-bg',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: preBgConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'PreInvocation Guard Target',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archPastTs,
    archivedMaxStepIndex: 2,
    lastSyncedStepIndex: 1,
    createdAt: oldTs,
    updatedAt: archPastTs,
  };
  reg.threads['thr-pre-flushed'] = {
    threadId: 'thr-pre-flushed',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: preFlushedConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'PreInvocation Flushed Transcript Target',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archPastTs,
    archivedMaxStepIndex: 1,
    lastSyncedStepIndex: 1,
    createdAt: oldTs,
    updatedAt: archPastTs,
  };
  reg.threads['thr-quick-stop'] = {
    threadId: 'thr-quick-stop',
    projectSeq: 3,
    localId: 'thr-003',
    displayId: 'thr-003',
    conversationId: quickStopConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Quick Re-Run Under 8s Target',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    lastSyncedStepIndex: 1,
    createdAt: oldTs,
    updatedAt: oldTs,
  };
  saveRegistry(reg);

  const hookEnv = {
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ANTIGRAVITY_LS_ADDRESS: ls.address,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-revive-test',
    ANTIGRAVITY_AGENTAPI_EXE: agentApi.exePath,
  };

  const db = openStoreDb();

  // Negative 1: Empty lastUserInput (background wakeup / tool continuation) -> MUST NOT revive
  const rEmpty = await runHook(hookEnv, 'PreInvocation', {
    conversationId: preBgConv,
    lastUserInput: '',
    initialNumSteps: 10,
  });
  assert.equal(rEmpty.status, 0);
  assert.equal(queryThreadById(db, 'thr-pre-bg').archived, true, 'Empty lastUserInput must NEVER revive');

  // Negative 2A: Same-turn re-entry (maxStepIndex=4 -> 5 steps 0..4, initialNumSteps=5 gives 5-1=4 <= 4) with pre-archive prompt -> MUST NOT revive
  const rSameSteps = await runHook(hookEnv, 'PreInvocation', {
    conversationId: preBgConv,
    lastUserInput: 'Pre-archive running prompt',
    initialNumSteps: 5,
  });
  assert.equal(rSameSteps.status, 0);
  assert.equal(queryThreadById(db, 'thr-pre-bg').archived, true, 'initialNumSteps - 1 <= effectiveStepBaseline must NEVER revive');
  assert.equal(ls.updateCalls.filter((c) => c.conversationId === preBgConv).length, 0);

  // Negative 2A': Off-by-one boundary check (maxStepIndex=4, initialNumSteps=5 gives 5-1=4 <= 4) even with a distinct prompt -> MUST NOT revive
  const rOffByOneBoundary = await runHook(hookEnv, 'PreInvocation', {
    conversationId: preBgConv,
    lastUserInput: 'Distinct prompt but stale 1-based step count',
    initialNumSteps: 5,
  });
  assert.equal(rOffByOneBoundary.status, 0);
  assert.equal(queryThreadById(db, 'thr-pre-bg').archived, true, 'Off-by-one initialNumSteps=5 (5-1=4 <= 4) must NEVER revive even with distinct prompt');
  assert.equal(ls.updateCalls.filter((c) => c.conversationId === preBgConv).length, 0);

  // Negative 2B: Same-turn unflushed tool step re-entry (initialNumSteps=6 gives 6-1=5 > 4, BUT same pre-archive prompt) -> MUST NOT revive
  const rOldPromptReplay = await runHook(hookEnv, 'PreInvocation', {
    conversationId: preBgConv,
    lastUserInput: '  Pre-archive   running prompt\n',
    initialNumSteps: 6,
  });
  assert.equal(rOldPromptReplay.status, 0);
  assert.equal(queryThreadById(db, 'thr-pre-bg').archived, true, 'Replaying identical pre-archive prompt with new unflushed tool step must NEVER revive');
  assert.equal(ls.updateCalls.filter((c) => c.conversationId === preBgConv).length, 0);

  // Negative 3 (P3-1): Historical archive without archivedMaxStepIndex and without transcript must NOT fall back to lastSyncedStepIndex on PreInvocation
  const legacyPreConv = 'conv-pre-legacy-no-baseline';
  convMap.set(legacyPreConv, { id: legacyPreConv, state: { runState: 'RUN_STATE_IDLE' }, annotations: { archived: true } });
  const regLegacy = loadRegistry();
  regLegacy.threads['thr-pre-legacy'] = {
    threadId: 'thr-pre-legacy',
    projectSeq: 4,
    localId: 'thr-004',
    displayId: 'thr-004',
    conversationId: legacyPreConv,
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Legacy Archive Missing Baseline Target',
    runState: 'RUN_STATE_IDLE',
    bucket: 'archived',
    archived: true,
    archivedAt: archPastTs,
    lastSyncedStepIndex: 1,
    createdAt: oldTs,
    updatedAt: archPastTs,
  };
  saveRegistry(regLegacy);
  const rLegacyPre = await runHook(hookEnv, 'PreInvocation', {
    conversationId: legacyPreConv,
    lastUserInput: 'Legacy un-baselined prompt',
    initialNumSteps: 5,
  });
  assert.equal(rLegacyPre.status, 0);
  assert.equal(queryThreadById(db, 'thr-pre-legacy').archived, true, 'Missing archivedMaxStepIndex and transcript must not use lastSyncedStepIndex fallback');

  // Positive 1: Genuine post-archive new user input (maxStepIndex=4, initialNumSteps=6 gives 6-1=5 > 4 AND distinct prompt) -> revives to RUNNING!
  const rNewPrompt = await runHook(hookEnv, 'PreInvocation', {
    conversationId: preBgConv,
    lastUserInput: 'Brand new user request after restore',
    initialNumSteps: 6,
  });
  assert.equal(rNewPrompt.status, 0);
  const thrPreBgAfter = queryThreadById(db, 'thr-pre-bg');
  assert.equal(thrPreBgAfter.archived, false);
  assert.equal(thrPreBgAfter.runState, 'RUN_STATE_RUNNING');
  assert.equal(thrPreBgAfter.bucket, 'working');

  // Positive 2: Flushed post-archive USER_INPUT in transcript -> revives even if PreInvocation carries only conversationId
  const rFlushed = await runHook(hookEnv, 'PreInvocation', { conversationId: preFlushedConv });
  assert.equal(rFlushed.status, 0);
  assert.equal(queryThreadById(db, 'thr-pre-flushed').archived, false);
  assert.equal(queryThreadById(db, 'thr-pre-flushed').runState, 'RUN_STATE_RUNNING');

  // Positive 3 (P3-1 + P3-2): Archive thr-quick-stop now, user restores & completes genuine new turn within 1s (<8s!) -> Stop revives & delivers [THREAD_COMPLETION_SYNC]
  const archQuick = await archiveThread('thr-quick-stop', { workspacePath: repoDir, removeWorktree: false });
  assert.equal(archQuick.ok, true);
  const quickArchMs = Date.parse(archQuick.thread.archivedAt);
  writeTranscript(appDataDir, quickStopConv, [
    { step_index: 0, type: 'USER_INPUT', content: 'Original turn', created_at: oldTs },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Original done', tool_calls: [], created_at: oldTs },
    { step_index: 2, type: 'USER_INPUT', content: 'Immediate manual restore follow-up', created_at: new Date(quickArchMs + 1_000).toISOString() },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      content: '### Thread Summary\nImmediate re-run within 8s completed and synced.',
      tool_calls: [],
      created_at: new Date(quickArchMs + 1_500).toISOString(),
    },
  ]);

  const stopQuick = await runHook(hookEnv, 'Stop', { conversationId: quickStopConv });
  assert.equal(stopQuick.status, 0);
  const thrQuickAfter = queryThreadById(db, 'thr-quick-stop');
  assert.equal(thrQuickAfter.archived, false, 'Immediate re-run <8s with strong step growth must revive on Stop');
  assert.equal(thrQuickAfter.lastSyncedStepIndex, 3);
  const cbCalls = agentApi.readCalls();
  assert.equal(cbCalls.length, 1);
  assert.match(cbCalls[0].message, /\[THREAD_COMPLETION_SYNC\].*thr-003/);
});
