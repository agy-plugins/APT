import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import { resetClaudeEventsCache } from '../lib/engines/claude-events.mjs';
import { resetClaudeSshMirrorBlobCache } from '../lib/engines/claude-ssh-mirror.mjs';
import {
  buildMirrorPullbackSummary,
  getPullbackBaselinePath,
  getPullbackDirForThread,
  stageMirrorPullbackResult,
} from '../lib/engines/claude-ssh-mirror-pullback.mjs';
import { resetClaudeSshProbeCache } from '../lib/engines/claude-ssh.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  initCoordinator,
  loadRegistry,
  loadSettings,
  normalizeKey,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const INDEX_HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const THEME_CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const MCP_SERVER_PATH = join(REPO_ROOT, 'mcp', 'server.mjs');

function setupIsolatedEnv(t, prefix = 'pt-i82-ui-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const homeDir = join(tempRoot, 'home');
  const claudeDir = join(homeDir, '.claude');
  const tmpDir = join(tempRoot, 'tmp');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CLAUDE_CONFIG_DIR',
    'HOME',
    'USERPROFILE',
    'TEMP',
    'TMP',
    'TMPDIR',
    'PROJECT_THREADS_STATE_DIR',
  ];
  const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.PROJECT_THREADS_STATE_DIR = stateDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.TEMP = tmpDir;
  process.env.TMP = tmpDir;
  process.env.TMPDIR = tmpDir;

  const resetAll = () => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetClaudeProbeCache();
    resetClaudeSshProbeCache();
    resetClaudeSshMirrorBlobCache();
    resetClaudeEventsCache();
    resetTranscriptCaches();
  };
  resetAll();

  t.after(() => {
    resetAll();
    for (const k of envKeys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, homeDir, claudeDir, tmpDir };
}

function createSpySshWrapper(tempRoot) {
  const binDir = join(tempRoot, 'spy-bin');
  mkdirSync(binDir, { recursive: true });
  const spyLogPath = join(tempRoot, 'spy-ssh-invocations.log');
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, 'spy-ssh.cmd');
    writeFileSync(
      cmdPath,
      `@echo off\r\necho invoked>> "${spyLogPath}"\r\nexit /b 99\r\n`,
      'utf8',
    );
    return { sshBinaryPath: cmdPath, spyLogPath };
  }
  const shPath = join(binDir, 'spy-ssh');
  writeFileSync(
    shPath,
    `#!/bin/sh\necho invoked >> "${spyLogPath}"\nexit 99\n`,
    'utf8',
  );
  chmodSync(shPath, 0o755);
  return { sshBinaryPath: shPath, spyLogPath };
}

function readSpySshCount(spyLogPath) {
  if (!existsSync(spyLogPath)) return 0;
  return readFileSync(spyLogPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim()).length;
}

function initGitRepoAndWorktree(tempRoot) {
  const repoDir = join(tempRoot, 'repo-main');
  const wtDir = join(tempRoot, 'wt-worker-1');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'app.js'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'clean.js'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'conflict.js'), 'export const b = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'core.autocrlf=false', 'worktree', 'add', '-b', 'thread/thr-001-mirror-write', wtDir, 'HEAD'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  return { repoDir, wtDir };
}

function makeFakeElement(id = '', tag = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    id,
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    options: [],
    dataset: {},
    style: {},
    classList: {
      add(...names) {
        for (const n of names) if (n) classSet.add(n);
      },
      remove(...names) {
        for (const n of names) classSet.delete(n);
      },
      toggle(n, force) {
        if (force === true) classSet.add(n);
        else if (force === false) classSet.delete(n);
        else if (classSet.has(n)) classSet.delete(n);
        else classSet.add(n);
      },
      contains(n) {
        return classSet.has(n);
      },
    },
    set className(val) {
      classSet.clear();
      for (const n of String(val || '').split(/\s+/).filter(Boolean)) classSet.add(n);
    },
    get className() {
      return [...classSet].join(' ');
    },
    setAttribute(k, v) {
      attrs.set(String(k), String(v));
      if (k === 'class') this.className = v;
      if (String(k).startsWith('data-')) {
        const camel = String(k)
          .slice(5)
          .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(v);
      }
    },
    getAttribute(k) {
      return attrs.has(String(k)) ? attrs.get(String(k)) : null;
    },
    removeAttribute(k) {
      attrs.delete(String(k));
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async trigger(type, ev = {}) {
      const fns = listeners.get(type) || [];
      for (const fn of fns) {
        await fn({ currentTarget: el, target: el, preventDefault() {}, ...ev });
      }
    },
    closest() {
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    scrollIntoView() {},
    focus() {},
  };
  return el;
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

async function startMockLsServer(t) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = String(req.url || '');
      let body = '{}';
      if (url.includes('GetUserStatus')) {
        body = JSON.stringify({
          userStatus: {
            cascadeModelConfigData: { clientModelConfigs: [] },
            defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M35' } },
          },
        });
      } else if (url.includes('GetAllCascadeTrajectories')) {
        body = JSON.stringify({ trajectorySummaries: {} });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
  });
  return await new Promise((resolveFn, rejectFn) => {
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      t.after(() => {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // ignore
        }
      });
      resolveFn({ address });
    });
  });
}

async function startSidecarHttpServer(t, { tempRoot, geminiDir, appDataDir, lsAddress, homeDir, tmpDir }) {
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
  try {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathName = parsedUrl.pathname;
    const reqMethod = String(req.method || 'GET').toUpperCase();

    if (reqMethod === 'GET') {
      const page = pages.find((p) => p.path === pathName);
      if (page) {
        const result = await page.handler();
        const status = Number(result?.init?.status) || 200;
        const headers = { ...(result?.init?.headers || {}) };
        res.writeHead(status, headers);
        res.end(result?.body ?? '');
        return;
      }
    }

    const matchingPathRoutes = routes.filter((r) => r.path === pathName);
    if (matchingPathRoutes.length === 0) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, errorCode: 'not_found', error: 'Not Found' }));
      return;
    }
    const route = matchingPathRoutes.find((r) => r.method === reqMethod);
    if (!route) {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, statusCode: 405, errorCode: 'method_not_allowed', error: 'Method Not Allowed' }));
      return;
    }

    let data = {};
    if (reqMethod === 'GET') {
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        data[k] = v;
      }
    } else {
      const rawBody = await new Promise((resolveBody) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
      });
      if (rawBody.trim()) {
        data = JSON.parse(rawBody);
      }
    }

    const result = await route.handler(data, { method: reqMethod, pathname: pathName });
    if (result && typeof result === 'object' && 'body' in result && 'init' in result) {
      const status = Number(result.init?.status) || 200;
      res.writeHead(status, { 'Content-Type': 'application/json', ...(result.init?.headers || {}) });
      res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
      return;
    }
    const status = Number(result?.statusCode) || (result?.ok === false ? 400 : 200);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  }
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  process.stdout.write(JSON.stringify({ port }) + '\\n');
});
`,
    'utf8',
  );

  const childEnv = {
    ...process.env,
    ANTIGRAVITY_GEMINI_DIR: geminiDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    PROJECT_THREADS_STATE_DIR: join(appDataDir, 'apt'),
    ANTIGRAVITY_LS_ADDRESS: lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-i82-test',
    HOME: homeDir,
    USERPROFILE: homeDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
  };

  const child = spawn(process.execPath, [driver], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += String(d);
  });

  const { port } = await new Promise((resolvePort, rejectPort) => {
    let buf = '';
    const timer = setTimeout(() => {
      rejectPort(new Error(`Sidecar server startup timed out. stderr: ${stderr}`));
    }, 12_000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectPort(new Error(`Sidecar exited early (${code}). stderr: ${stderr}`));
    });
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        resolvePort(JSON.parse(buf.slice(0, nl)));
      }
    });
  });

  t.after(() => {
    try {
      child.kill();
    } catch {
      // ignore
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async request(pathAndQuery, opts = {}) {
      const method = String(opts.method || (opts.json !== undefined ? 'POST' : 'GET')).toUpperCase();
      const res = await fetch(`${baseUrl}${pathAndQuery}`, {
        method,
        ...(opts.json !== undefined
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(opts.json),
            }
          : {}),
      });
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

function seedWritableMirrorThreadWithPatch({
  repoDir,
  wtDir,
  coordConv,
  sshBinaryPath,
  cleanNewContent = 'export const a = 2;\nexport const extra = true;\n',
  conflictNewContent = 'export const b = 99;\n',
  conflictMode = 'local_dirty', // 'none' | 'local_dirty' | 'exec_sensitive'
  conflictPath = 'src/conflict.js',
  pullbackStatus = 'pending_conflict',
}) {
  const scopeKey = normalizeKey(repoDir);
  const runDir = join(wtDir, '.apt-claude-run');
  mkdirSync(runDir, { recursive: true });
  const headOid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtDir, encoding: 'utf8' }).trim();
  const cleanDiskBytes = readFileSync(join(wtDir, 'src', 'clean.js'));
  const cleanDiskSha = createHash('sha256').update(cleanDiskBytes).digest('hex');
  const conflictDiskSha = createHash('sha256').update(readFileSync(join(wtDir, 'src', 'conflict.js'))).digest('hex');
  const baseFiles = {
    'README.md': { oid: '11'.repeat(20), mode: '100644', eolStyle: 'lf', sha256: createHash('sha256').update(readFileSync(join(wtDir, 'README.md'))).digest('hex') },
    'src/clean.js': { oid: '22'.repeat(20), mode: '100644', eolStyle: 'lf', sha256: cleanDiskSha },
    'src/conflict.js': { oid: '33'.repeat(20), mode: '100644', eolStyle: 'lf', sha256: conflictDiskSha },
  };
  const pbDir = getPullbackDirForThread('thr-001', runDir);
  mkdirSync(pbDir, { recursive: true });
  writeFileSync(
    getPullbackBaselinePath('thr-001', runDir),
    JSON.stringify({
      version: 1,
      threadId: 'thr-001',
      turnSeq: 1,
      mirrorKey: 'mirror-k1',
      mirrorRepoHash: '12'.repeat(20),
      worktreePath: wtDir,
      worktreeRealPath: wtDir,
      mainRepoRoot: repoDir,
      baseSnapshotOid: headOid,
      snapshotFiles: baseFiles,
      createdAt: new Date().toISOString(),
    }),
    'utf8',
  );

  const reg = loadRegistry();
  const threadRec = {
    threadId: 'thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'claude:thr-001',
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtDir,
    branch: 'thread/thr-001-mirror-write',
    baseRef: 'dev',
    engine: 'claude',
    threadType: 'worktree',
    title: 'Writable mirror test thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'ready',
    createdAt: new Date(Date.now() - 20_000).toISOString(),
    updatedAt: new Date().toISOString(),
    claude: {
      transport: 'ssh',
      permissionMode: 'acceptEdits',
      runDir,
      turnSeq: 1,
      ssh: {
        host: 'dev@work-vm',
        sshBinaryPath,
        mode: 'remote_mirror',
        mirrorWriteMode: 'review_patch',
        mirrorWritable: true,
        mirrorRoot: '~/.apt-mirrors',
        serialOnly: true,
      },
    },
  };

  if (pullbackStatus === 'interrupted_unpulled') {
    threadRec.mirrorPullback = {
      status: 'interrupted_unpulled',
      patchId: '',
      turnSeq: 1,
      fileCount: 0,
      conflictCount: 0,
      rejectedCount: 0,
      addedCount: 0,
      modifiedCount: 0,
      deletedCount: 0,
      updatedAt: new Date().toISOString(),
      lastError: 'SSH interrupted during pullback.',
    };
    reg.threads['thr-001'] = threadRec;
    saveRegistry(reg);
    return { scopeKey, runDir, patchId: '' };
  }

  const cleanBuf = Buffer.from(cleanNewContent, 'utf8');
  const evaluatedEntries = [
    {
      path: 'src/clean.js',
      status: 'M',
      oldMode: '100644',
      newMode: '100644',
      oldOid: '22'.repeat(20),
      newOid: '44'.repeat(20),
      addedLines: 2,
      deletedLines: 1,
      targetWriteBuf: cleanBuf,
      targetSha256: createHash('sha256').update(cleanBuf).digest('hex'),
      targetEolStyle: 'lf',
      baselineSha256: baseFiles['src/clean.js'].sha256,
      baselineEolStyle: 'lf',
      localCasSha256: baseFiles['src/clean.js'].sha256,
      conflict: false,
      conflictReason: '',
      execSensitive: false,
      rejected: false,
      applicable: true,
      forceApplicable: true,
      diffPreview: '@@ -1,1 +1,2 @@\n-export const a = 1;\n+export const a = 2;\n+export const extra = true;\n',
      diffTruncated: false,
    },
  ];
  if (conflictMode === 'local_dirty') {
    const dirtyLocalContent = 'export const b = 42; // local edit\n';
    writeFileSync(join(wtDir, 'src', 'conflict.js'), dirtyLocalContent, 'utf8');
    const cBuf = Buffer.from(conflictNewContent, 'utf8');
    evaluatedEntries.push({
      path: conflictPath,
      status: 'M',
      oldMode: '100644',
      newMode: '100644',
      oldOid: '33'.repeat(20),
      newOid: '55'.repeat(20),
      addedLines: 1,
      deletedLines: 1,
      targetWriteBuf: cBuf,
      targetSha256: createHash('sha256').update(cBuf).digest('hex'),
      targetEolStyle: 'lf',
      baselineSha256: baseFiles['src/conflict.js'].sha256,
      baselineEolStyle: 'lf',
      localCasSha256: createHash('sha256').update(dirtyLocalContent).digest('hex'),
      conflict: true,
      conflictReason: 'local_changed_after_stage',
      execSensitive: false,
      rejected: false,
      applicable: false,
      forceApplicable: true,
      diffPreview: '@@ -1,1 +1,1 @@\n-export const b = 1;\n+export const b = 99;\n',
      diffTruncated: false,
    });
  } else if (conflictMode === 'exec_sensitive') {
    const hBuf = Buffer.from('#!/bin/sh\necho hook\n', 'utf8');
    evaluatedEntries.push({
      path: '.claude/hooks/test.sh',
      status: 'A',
      oldMode: '000000',
      newMode: '100755',
      oldOid: '00'.repeat(20),
      newOid: '66'.repeat(20),
      addedLines: 2,
      deletedLines: 0,
      targetWriteBuf: hBuf,
      targetSha256: createHash('sha256').update(hBuf).digest('hex'),
      targetEolStyle: 'lf',
      baselineSha256: '',
      baselineEolStyle: '',
      localCasSha256: '',
      conflict: true,
      conflictReason: 'exec_sensitive_review',
      execSensitive: true,
      rejected: false,
      applicable: false,
      forceApplicable: true,
      diffPreview: '@@ -0,0 +1,2 @@\n+#!/bin/sh\n+echo hook\n',
      diffTruncated: false,
    });
  }

  const patchDoc = stageMirrorPullbackResult({
    threadId: 'thr-001',
    baselineRunDir: runDir,
    worktreePath: wtDir,
    worktreeRealPath: wtDir,
    mainRepoRoot: repoDir,
    mirrorWriteMode: 'review_patch',
    turnSeq: 1,
    baseSnapshotOid: headOid,
    evaluatedEntries,
    statusOverride: pullbackStatus,
  });

  threadRec.mirrorPullback = buildMirrorPullbackSummary(patchDoc);
  reg.threads['thr-001'] = threadRec;
  saveRegistry(reg);
  return { scopeKey, runDir, patchId: patchDoc.patchId };
}

test('Issue #82 Phase 2 static & security contracts: rev 38, 48 capabilities, POST-only mirror_pullback_action, GET 405 mirrorWriteMode, HTML/CSS/I18N parity & MCP docs', () => {
  const mainSrc = readFileSync(MAIN_MJS_PATH, 'utf8');
  const appSrc = readFileSync(APP_JS_PATH, 'utf8');
  const htmlSrc = readFileSync(INDEX_HTML_PATH, 'utf8');
  const cssSrc = readFileSync(THEME_CSS_PATH, 'utf8');
  const mcpSrc = readFileSync(MCP_SERVER_PATH, 'utf8');

  assert.equal(mainSrc.includes('\r'), false, 'main.mjs strict LF');
  assert.equal(mcpSrc.includes('\r'), false, 'mcp/server.mjs strict LF');
  for (const [name, src] of [
    ['main.mjs', mainSrc],
    ['app.js', appSrc],
    ['index.html', htmlSrc],
    ['theme.css', cssSrc],
    ['mcp/server.mjs', mcpSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${name} must contain zero U+00B7`);
  }

  // API rev 38 & 48 capabilities including claude_ssh_remote_mirror_write
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/, 'main.mjs must never use execFileSync');
  assert.match(mainSrc, /const\s+SERVER_API_REVISION\s*=\s*39\s*;/);
  const capsMatch = mainSrc.match(/const\s+SERVER_CAPABILITIES\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(capsMatch, 'SERVER_CAPABILITIES must exist');
  const caps = [...capsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(caps.length, 49, `Expected 49 SERVER_CAPABILITIES, got ${caps.length}`);
  assert.equal(caps.includes('claude_ssh_remote_mirror_write'), true);

  // Pullback HTTP route contracts: GET detail + strict POST-only action + payload sanitization
  assert.match(
    mainSrc,
    /app\.api\(\s*['"]\/api\/mirror_pullback_detail['"]\s*,\s*handleMirrorPullbackDetail\s*,\s*['"]GET['"]\s*\)/,
  );
  assert.match(
    mainSrc,
    /app\.api\(\s*['"]\/api\/mirror_pullback_action['"]\s*,\s*handleMirrorPullbackAction\s*,\s*['"]POST['"]\s*\)/,
  );
  assert.doesNotMatch(mainSrc, /registerDualApi\(\s*['"]\/api\/mirror_pullback_action['"]/);
  assert.match(mainSrc, /FORBIDDEN_GET_SSH_SENSITIVE_FIELDS\s*=\s*\[[\s\S]*?['"]mirrorWriteMode['"]/);
  assert.match(mainSrc, /findForbiddenGetSettingsField\(data\)/);
  assert.match(mainSrc, /hasTruthyGetResetInput\(data\)/);
  assert.match(mainSrc, /hasForbiddenGetSshFieldInput\(data,\s*['"]claude['"]\)/);
  assert.match(
    mainSrc,
    /handleMirrorPullbackAction[\s\S]*?sanitizedPayload\s*=\s*\{[\s\S]*?action:\s*raw\.action[\s\S]*?executeMirrorPullbackAction\(threadRef,\s*sanitizedPayload,\s*scope\)/,
  );
  assert.doesNotMatch(
    mainSrc,
    /executeMirrorPullbackAction\([^)]*,\s*[^)]*,\s*[^)]*,/,
    'HTTP handler must never forward a 4th internalOpts argument',
  );

  // Frontend contracts: rev 38, capability helper, zero native dialogs, HTML mounts, strict POST action
  assert.match(appSrc, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*39\s*;/);
  assert.match(appSrc, /function\s+supportsClaudeSshRemoteMirrorWrite\s*\(/);
  assert.doesNotMatch(appSrc, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);
  assert.match(appSrc, /postApi\(\s*['"]\/api\/mirror_pullback_action['"]\s*,\s*['"]['"][\s\S]*?allowGetFallback:\s*false/);
  for (const id of [
    'claude-ssh-mirror-write-field',
    'set-claude-ssh-mirror-write',
    'warn-set-claude-ssh-mirror-write',
    'f-claude-ssh-mirror-write-card',
    'mirror-pullback-panel',
    'composer-mirror-pullback-banner',
  ]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `index.html missing #${id}`);
  }

  // theme.css invariants: strictly 19 non-comment infinite animations, 0 transition: all, 4 themes
  const strippedCss = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  const infCount = (strippedCss.match(/\binfinite\b/g) || []).length;
  const transAllCount = (strippedCss.match(/transition\s*:\s*all\b/gi) || []).length;
  assert.equal(infCount, 19, `Expected 19 non-comment infinite animations, got ${infCount}`);
  assert.equal(transAllCount, 0, `Expected 0 transition: all declarations, got ${transAllCount}`);
  for (const sel of [
    '.pt-mirror-pullback-panel',
    ':root[data-theme="light"] .pt-mirror-pullback-panel',
    ':root[data-status-tint="off"] .pt-mirror-pullback-panel',
    ':root[data-theme="light"][data-status-tint="off"] .pt-mirror-pullback-panel',
    '.claude-ssh-mirror-write-card',
    ':root[data-theme="light"] .claude-ssh-mirror-write-card',
  ]) {
    assert.ok(cssSrc.includes(sel), `theme.css missing selector ${sel}`);
  }

  // Trilingual I18N 1:1 key parity & zero U+00B7
  const i18nStart = appSrc.indexOf('  const I18N = {');
  const i18nEnd = appSrc.slice(i18nStart).match(/\r?\n  \};\r?\n/);
  assert.ok(i18nStart !== -1 && i18nEnd);
  const i18nObj = vm.runInNewContext(
    `${appSrc.slice(i18nStart, i18nStart + i18nEnd.index + i18nEnd[0].length)}\nI18N;`,
  );
  const enKeys = Object.keys(i18nObj.en).sort();
  assert.deepEqual(Object.keys(i18nObj['zh-CN']).sort(), enKeys);
  assert.deepEqual(Object.keys(i18nObj['zh-TW']).sort(), enKeys);
  for (const key of [
    'claudeSshMirrorWriteLabel',
    'mirrorPullbackPanelTitleReview',
    'mirrorPullbackBtnApplyAll',
    'mirrorPullbackBtnApplyClean',
    'mirrorPullbackBtnForceApply',
    'mirrorPullbackBtnManualPullback',
    'mirrorPullbackBtnDiscard',
    'mirrorPullbackCasConflictAlert',
    'mirrorPullbackComposerPendingWarn',
  ]) {
    assert.ok(key in i18nObj.en, `I18N missing key ${key}`);
  }

  // MCP server documentation & 409 error surfacing
  assert.match(mcpSrc, /mirrorWriteMode="review_patch" or "auto_apply"/);
  assert.match(mcpSrc, /PT_PULL_V1/);
  assert.match(mcpSrc, /case\s+'send_thread_message':[\s\S]*?try\s*\{[\s\S]*?catch\s*\(err\)/);
});

test('Issue #82 Phase 2 Sidecar HTTP E2E: rev 38 / 48 caps, mirrorWriteMode GET 405, scoped detail (0 SSH), strict POST pullback action & CAS 409', async (t) => {
  const { tempRoot, geminiDir, appDataDir, homeDir, tmpDir } = setupIsolatedEnv(t, 'pt-i82-http-');
  const { sshBinaryPath, spyLogPath } = createSpySshWrapper(tempRoot);
  const { repoDir, wtDir } = initGitRepoAndWorktree(tempRoot);
  const foreignRepo = join(tempRoot, 'repo-foreign');
  mkdirSync(foreignRepo, { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: foreignRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: foreignRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: foreignRepo, stdio: 'ignore' });
  writeFileSync(join(foreignRepo, 'f.txt'), 'foreign\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: foreignRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: foreignRepo, stdio: 'ignore' });

  const ls = await startMockLsServer(t);
  const coordConv = 'conv-coord-i82-http';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] i82' });
  await initCoordinator({ workspacePath: foreignRepo, conversationId: 'conv-foreign-i82', title: '[Coordinator] Foreign' });

  const { scopeKey, patchId } = seedWritableMirrorThreadWithPatch({
    repoDir,
    wtDir,
    coordConv,
    sshBinaryPath,
    conflictMode: 'local_dirty',
    pullbackStatus: 'pending_conflict',
  });

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    lsAddress: ls.address,
    homeDir,
    tmpDir,
  });

  // 1. Rev 38 & 48 capabilities
  const rootRes = await sidecar.request('/');
  assert.equal(rootRes.status, 200);
  assert.equal(rootRes.headers.get('x-pt-api-revision'), '39');
  const stateRes = await sidecar.request(`/api/state?workspace=${encodeURIComponent(repoDir)}`);
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json.serverInfo.apiRevision, 39);
  assert.equal(stateRes.json.serverInfo.capabilities.length, 49);
  assert.equal(stateRes.json.serverInfo.capabilities.includes('claude_ssh_remote_mirror_write'), true);
  assert.equal(
    stateRes.json.threads?.[0]?.mirrorPullback?.status,
    'pending_conflict',
    `Unexpected /api/state payload: ${JSON.stringify(stateRes.json)}`,
  );

  // 2. GET /api/settings_save(_get) mirrorWriteMode 405 guards & POST global/project/400
  for (const getPath of [
    `/api/settings_save?mirrorWriteMode=review_patch&workspacePath=${encodeURIComponent(repoDir)}`,
    `/api/settings_save_get?claude[ssh][mirrorWriteMode]=auto_apply&workspacePath=${encodeURIComponent(repoDir)}`,
    `/api/settings_save?claude.ssh.mirrorWriteMode=review_patch&workspacePath=${encodeURIComponent(repoDir)}`,
    `/api/settings_save?claude=${encodeURIComponent(JSON.stringify({ ssh: { mirrorWriteMode: 'auto_apply' } }))}&workspacePath=${encodeURIComponent(repoDir)}`,
  ]) {
    const g405 = await sidecar.request(getPath, { method: 'GET' });
    assert.equal(g405.status, 405, `Expected 405 for ${getPath}`);
  }

  const badMode = await sidecar.request('/api/settings_save', {
    json: {
      scope: 'global',
      section: 'claude',
      claude: { transport: 'ssh', ssh: { mode: 'remote_mirror', host: 'dev@work-vm', mirrorWriteMode: 'invalid_x' } },
    },
  });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.json.errorCode, 'invalid_claude_ssh_mirror_write_mode');

  const saveGlobal = await sidecar.request('/api/settings_save', {
    json: {
      scope: 'global',
      section: 'claude',
      claude: { transport: 'ssh', ssh: { mode: 'remote_mirror', host: 'dev@work-vm', sshBinaryPath, mirrorWriteMode: 'review_patch' } },
    },
  });
  assert.equal(saveGlobal.status, 200);
  assert.equal(saveGlobal.json.ok, true);
  assert.equal(saveGlobal.json.effective.claude.ssh.mirrorWriteMode, 'review_patch');

  const saveProj = await sidecar.request('/api/settings_save', {
    json: {
      scope: 'project',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      section: 'claude',
      claude: { ssh: { mode: 'remote_mirror', host: 'dev@work-vm', mirrorWriteMode: 'auto_apply' } },
    },
  });
  assert.equal(saveProj.status, 200);
  assert.equal(saveProj.json.effective.claude.ssh.mirrorWriteMode, 'auto_apply');

  const saveProjInherit = await sidecar.request('/api/settings_save', {
    json: {
      scope: 'project',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      section: 'claude',
      claude: { ssh: { mirrorWriteMode: null } },
    },
  });
  assert.equal(saveProjInherit.status, 200);
  assert.equal(saveProjInherit.json.effective.claude.ssh.mirrorWriteMode, 'review_patch');

  // P1-1: Global auto_apply + project 'off' MUST NOT be bypassed by indirect GET /api/settings_save(_get) claude/reset attacks
  const setAutoGlobal = await sidecar.request('/api/settings_save', {
    json: {
      scope: 'global',
      section: 'claude',
      claude: { transport: 'ssh', ssh: { mode: 'remote_mirror', host: 'dev@work-vm', sshBinaryPath, mirrorWriteMode: 'auto_apply' } },
    },
  });
  assert.equal(setAutoGlobal.status, 200);
  const setOffProj = await sidecar.request('/api/settings_save', {
    json: {
      scope: 'project',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      section: 'claude',
      claude: { ssh: { mode: 'remote_mirror', host: 'dev@work-vm', mirrorWriteMode: 'off' } },
    },
  });
  assert.equal(setOffProj.status, 200);
  assert.equal(setOffProj.json.effective.claude.ssh.mirrorWriteMode, 'off');

  const p1BypassPaths = [
    `/api/settings_save_get?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&claude=${encodeURIComponent(JSON.stringify({ ssh: null }))}`,
    `/api/settings_save?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&claude=${encodeURIComponent(JSON.stringify({ ssh: null }))}`,
    `/api/settings_save_get?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&claude=null`,
    `/api/settings_save_get?reset=1&scope=project&section=claude&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}`,
    `/api/settings_save?reset=true&scope=project&section=all&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}`,
    `/api/settings_save_get?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&claude=${encodeURIComponent(JSON.stringify({ transport: 'ssh', ssh: { mode: 'remote_mirror' } }))}`,
    `/api/settings_save_get?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&claude[transport]=ssh`,
    `/api/settings_save_get?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&projects=${encodeURIComponent(JSON.stringify({ [scopeKey]: { claude: null } }))}`,
  ];
  for (const bypassUrl of p1BypassPaths) {
    const bypassRes = await sidecar.request(bypassUrl, { method: 'GET' });
    assert.equal(bypassRes.status, 405, `Expected P1-1 HTTP 405 for ${bypassUrl}`);
    assert.equal(bypassRes.json?.errorCode, 'method_not_allowed');
  }
  const verifyStillOff = await sidecar.request(`/api/settings?workspacePath=${encodeURIComponent(repoDir)}`);
  assert.equal(verifyStillOff.status, 200);
  assert.equal(verifyStillOff.json.effective.claude.ssh.mirrorWriteMode, 'off');

  // Seed a non-mirror thread to verify /api/mirror_pullback_detail 400 symmetry (P3-2)
  const regNonMirror = loadRegistry();
  regNonMirror.threads['thr-local-002'] = {
    threadId: 'thr-local-002',
    projectSeq: 2,
    localId: 'thr-local-002',
    displayId: 'thr-local-002',
    conversationId: 'claude:thr-local-002',
    coordinatorId: coordConv,
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtDir,
    engine: 'claude',
    threadType: 'worktree',
    title: 'Local Claude thread',
    runState: 'RUN_STATE_IDLE',
    claude: { transport: 'local' },
  };
  saveRegistry(regNonMirror);

  // 3. GET /api/mirror_pullback_detail Fail-Closed scope + diff + live localCasSha256 (0 SSH dials)
  const unScopedDetail = await sidecar.request('/api/mirror_pullback_detail?threadId=thr-001');
  assert.equal(unScopedDetail.status, 403);
  const crossDetail = await sidecar.request(
    `/api/mirror_pullback_detail?threadId=thr-001&workspacePath=${encodeURIComponent(foreignRepo)}`,
  );
  assert.equal(crossDetail.status, 403);

  const detailRes = await sidecar.request(
    `/api/mirror_pullback_detail?threadId=thr-001&workspacePath=${encodeURIComponent(repoDir)}`,
  );
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.json.ok, true);
  assert.equal(detailRes.json.patchId, patchId);
  assert.equal('worktreeRealPath' in detailRes.json, false, 'P3-2: detail must omit internal worktreeRealPath');
  assert.equal(detailRes.json.entries.length, 2);
  const nonMirrorDetail = await sidecar.request(
    `/api/mirror_pullback_detail?threadId=thr-local-002&workspacePath=${encodeURIComponent(repoDir)}`,
  );
  assert.equal(nonMirrorDetail.status, 400);
  assert.equal(nonMirrorDetail.json.errorCode, 'mirror_pullback_unsupported_thread');
  const cleanEntry = detailRes.json.entries.find((e) => e.path === 'src/clean.js');
  const conflictEntry = detailRes.json.entries.find((e) => e.path === 'src/conflict.js');
  assert.ok(cleanEntry && conflictEntry);
  assert.equal(cleanEntry.applicable, true);
  assert.match(cleanEntry.diffPreview, /\+export const a = 2;/);
  assert.equal(conflictEntry.conflict, true);
  assert.equal(conflictEntry.conflictReason, 'local_changed_after_stage');
  assert.ok(conflictEntry.localCasSha256 && conflictEntry.localCasSha256.length === 64);

  // 4. POST /api/mirror_pullback_action strict POST-only & whitelist boundary
  const getAction405 = await sidecar.request(
    `/api/mirror_pullback_action?threadId=thr-001&action=discard&workspacePath=${encodeURIComponent(repoDir)}`,
    { method: 'GET' },
  );
  assert.equal(getAction405.status, 405);
  const getDual404 = await sidecar.request(
    `/api/mirror_pullback_action_get?threadId=thr-001&action=discard&workspacePath=${encodeURIComponent(repoDir)}`,
    { method: 'GET' },
  );
  assert.equal(getDual404.status, 404);
  const postDual404 = await sidecar.request('/api/mirror_pullback_action_get', {
    json: { threadId: 'thr-001', action: 'discard', workspacePath: repoDir },
  });
  assert.equal(postDual404.status, 404);

  const unScopedAction = await sidecar.request('/api/mirror_pullback_action', {
    json: { threadId: 'thr-001', action: 'discard' },
  });
  assert.equal(unScopedAction.status, 403);

  // Verify forged paths/claudeDeps/fsHooks/allowBinary/budget are stripped at HTTP boundary
  // P2-6: Pass VALID CAS for src/clean.js + forged paths: ['src/clean.js'] (without `files`).
  // If `paths` leaked through, force_apply would apply src/clean.js and succeed 200; since it's stripped,
  // force_apply validates ALL pending entries and fails CAS specifically on `src/conflict.js`!
  const bypassPathsForce = await sidecar.request('/api/mirror_pullback_action', {
    json: {
      threadId: 'thr-001',
      action: 'force_apply',
      patchId,
      paths: ['src/clean.js'],
      expectedLocalCasSha256: { 'src/clean.js': cleanEntry.localCasSha256 },
      workspacePath: repoDir,
      claudeDeps: { injected: true },
      fsHooks: { shouldBeIgnored: true },
      budget: { maxFiles: 999999 },
      allowBinary: true,
    },
  });
  assert.equal(bypassPathsForce.status, 409);
  assert.equal(bypassPathsForce.json.errorCode, 'mirror_pullback_cas_mismatch');
  assert.equal(bypassPathsForce.json.path, 'src/conflict.js');

  // P2-4 & P3-1 over HTTP: missing/wrong patchId -> 409, empty files: [] -> 400
  const missingPatchRes = await sidecar.request('/api/mirror_pullback_action', {
    json: { threadId: 'thr-001', action: 'apply_non_conflicting', workspacePath: repoDir },
  });
  assert.equal(missingPatchRes.status, 409);
  assert.equal(missingPatchRes.json.errorCode, 'mirror_pullback_patch_mismatch');
  const emptyFilesForceRes = await sidecar.request('/api/mirror_pullback_action', {
    json: { threadId: 'thr-001', action: 'force_apply', patchId, files: [], workspacePath: repoDir },
  });
  assert.equal(emptyFilesForceRes.status, 400);
  assert.equal(emptyFilesForceRes.json.errorCode, 'mirror_pullback_invalid_paths');

  // P2-6: Sending poisoned budget: { maxFiles: 0 } is stripped at HTTP boundary and does NOT trigger 422 budget_exceeded
  const applyCleanRes = await sidecar.request('/api/mirror_pullback_action', {
    json: {
      threadId: 'thr-001',
      action: 'apply_non_conflicting',
      patchId,
      workspacePath: repoDir,
      fsHooks: { shouldBeIgnored: true },
      budget: { maxFiles: 0 },
      allowBinary: true,
    },
  });
  assert.equal(applyCleanRes.status, 200);
  assert.equal(applyCleanRes.json.ok, true);
  assert.deepEqual(applyCleanRes.json.appliedPaths, ['src/clean.js']);
  assert.equal(applyCleanRes.json.status, 'pending_conflict');
  assert.match(readFileSync(join(wtDir, 'src', 'clean.js'), 'utf8'), /export const extra = true;/);

  // 5. force_apply CAS 409 mismatch then real CAS success
  const staleForce = await sidecar.request('/api/mirror_pullback_action', {
    json: {
      threadId: 'thr-001',
      action: 'force_apply',
      patchId,
      files: ['src/conflict.js'],
      expectedLocalCasSha256: { 'src/conflict.js': '0'.repeat(64) },
      workspacePath: repoDir,
    },
  });
  assert.equal(staleForce.status, 409);
  assert.equal(staleForce.json.errorCode, 'mirror_pullback_cas_mismatch');

  const okForce = await sidecar.request('/api/mirror_pullback_action', {
    json: {
      threadId: 'thr-001',
      action: 'force_apply',
      patchId,
      files: ['src/conflict.js'],
      expectedLocalCasSha256: { 'src/conflict.js': conflictEntry.localCasSha256 },
      workspacePath: repoDir,
    },
  });
  assert.equal(okForce.status, 200);
  assert.equal(okForce.json.ok, true);
  assert.equal(okForce.json.status, 'applied');
  assert.equal(readFileSync(join(wtDir, 'src', 'conflict.js'), 'utf8'), 'export const b = 99;\n');

  // 6. Stage clean pending_review patch -> apply_all -> re-stage -> discard (including interrupted_unpulled discard)
  const stagedClean = seedWritableMirrorThreadWithPatch({
    repoDir,
    wtDir,
    coordConv,
    sshBinaryPath,
    conflictMode: 'none',
    cleanNewContent: 'export const a = 7;\n',
    pullbackStatus: 'pending_review',
  });
  const applyAllRes = await sidecar.request('/api/mirror_pullback_action', {
    json: { threadId: 'thr-001', action: 'apply_all', patchId: stagedClean.patchId, workspacePath: repoDir },
  });
  assert.equal(applyAllRes.status, 200);
  assert.equal(applyAllRes.json.status, 'applied');
  assert.equal(readFileSync(join(wtDir, 'src', 'clean.js'), 'utf8'), 'export const a = 7;\n');

  const stagedDiscard = seedWritableMirrorThreadWithPatch({
    repoDir,
    wtDir,
    coordConv,
    sshBinaryPath,
    conflictMode: 'none',
    cleanNewContent: 'export const a = 999;\n',
    pullbackStatus: 'pending_review',
  });
  const discardRes = await sidecar.request('/api/mirror_pullback_action', {
    json: { threadId: 'thr-001', action: 'discard', patchId: stagedDiscard.patchId, workspacePath: repoDir },
  });
  assert.equal(discardRes.status, 200);
  assert.equal(discardRes.json.status, 'discarded');
  assert.equal(readFileSync(join(wtDir, 'src', 'clean.js'), 'utf8'), 'export const a = 7;\n');

  seedWritableMirrorThreadWithPatch({
    repoDir,
    wtDir,
    coordConv,
    sshBinaryPath,
    pullbackStatus: 'interrupted_unpulled',
  });
  const discardUnpulled = await sidecar.request('/api/mirror_pullback_action', {
    json: { threadId: 'thr-001', action: 'discard', workspacePath: repoDir },
  });
  assert.equal(discardUnpulled.status, 200);
  assert.equal(discardUnpulled.json.status, 'discarded');

  // Zero SSH invocations occurred throughout all HTTP detail/action/settings/state calls!
  assert.equal(readSpySshCount(spyLogPath), 0);
});

test('Issue #82 Phase 2 MCP server contracts: send_thread_message surfaces 409 mirror_pullback_*, list_threads & get_thread_detail propagate mirrorPullback', async (t) => {
  const { tempRoot } = setupIsolatedEnv(t, 'pt-i82-mcp-');
  const { sshBinaryPath } = createSpySshWrapper(tempRoot);
  const { repoDir, wtDir } = initGitRepoAndWorktree(tempRoot);
  const ls = await startMockLsServer(t);
  const coordConv = 'conv-coord-i82-mcp';
  await initCoordinator({ workspacePath: repoDir, conversationId: coordConv, title: '[Coordinator] MCP i82' });
  seedWritableMirrorThreadWithPatch({
    repoDir,
    wtDir,
    coordConv,
    sshBinaryPath,
    conflictMode: 'none',
    pullbackStatus: 'pending_review',
  });

  // Verify store-level 409 code & test MCP handleToolCall over subprocess/stdio or direct check
  await assert.rejects(
    () => sendThreadMessage({ threadId: 'thr-001', message: 'follow up', workspacePath: repoDir }),
    (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_pending',
  );

  // Exercise real MCP stdio server list_threads / get_thread_detail / send_thread_message
  const mcpProc = spawn(process.execPath, [MCP_SERVER_PATH], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-mcp-test',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      mcpProc.kill();
    } catch {
      // ignore
    }
  });

  const responses = new Map();
  let buf = '';
  mcpProc.stdout.on('data', (chunk) => {
    buf += String(chunk);
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      } catch {
        // ignore non-json
      }
    }
  });

  const rpcCall = async (id, method, params) => {
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const deadline = Date.now() + 8000;
    while (!responses.has(id)) {
      if (Date.now() > deadline) throw new Error(`MCP RPC ${id} (${method}) timed out`);
      await new Promise((r) => setTimeout(r, 30));
    }
    return responses.get(id);
  };

  await rpcCall(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0' },
  });
  const listRes = await rpcCall(2, 'tools/call', {
    name: 'list_threads',
    arguments: { workspacePath: repoDir },
  });
  assert.equal(listRes.result?.structuredContent?.threads?.[0]?.mirrorPullback?.status, 'pending_review');
  const detailRes = await rpcCall(3, 'tools/call', {
    name: 'get_thread_detail',
    arguments: { threadId: 'thr-001', workspacePath: repoDir },
  });
  assert.equal(detailRes.result?.structuredContent?.mirrorPullback?.status, 'pending_review');
  const sendRes = await rpcCall(4, 'tools/call', {
    name: 'send_thread_message',
    arguments: { threadId: 'thr-001', message: 'continue', workspacePath: repoDir },
  });
  assert.equal(sendRes.result?.isError, true);
  assert.equal(sendRes.result?.structuredContent?.statusCode, 409);
  assert.equal(sendRes.result?.structuredContent?.errorCode, 'mirror_pullback_pending');
  assert.match(sendRes.result?.content?.[0]?.text || '', /409 mirror_pullback_pending/);
});

test('Issue #82 Phase 2 Frontend UI VM: mirrorWriteMode settings, writable dispatch unlock + acceptEdits lock, cards, View B Diff + CAS 409 + composer banner', async () => {
  const appSrc = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appSrc.indexOf('  const I18N = {');
  const i18nEnd = appSrc.slice(i18nStart).match(/\r?\n  \};\r?\n/);
  const i18nCode = appSrc.slice(i18nStart, i18nStart + i18nEnd.index + i18nEnd[0].length);

  const claudeDomStart = appSrc.indexOf('  // ---------- Claude Code Execution Engine Card ----------');
  const claudeDomEnd = appSrc.indexOf('  function clearClaudeToast()', claudeDomStart);
  assert.ok(claudeDomStart !== -1 && claudeDomEnd !== -1);
  const claudeDomSlice = appSrc.slice(claudeDomStart, claudeDomEnd);
  const fnsToExtract = [
    'supportsClaudeSshRemoteMirrorWrite',
    'resolveEffectiveClaudeSshMirrorWriteMode',
    'syncClaudeSshMirrorWriteControls',
    'buildClaudeSshSettingsDraftFromInputs',
    'renderClaudeSettingsCard',
    'submitClaudeSettingsSave',
    'getClaudeSshWorktreeBlockReason',
    'syncDispatchClaudeSshUi',
    'syncDispatchClaudePermissionUi',
    'formatDispatchErrorMessage',
    'renderMirrorPullbackCardPillHtml',
    'isActiveMirrorPullbackStatus',
    'computeMirrorPullbackPatchKey',
    'formatMirrorPullbackReasonText',
    'renderMirrorPullbackDiffHtml',
    'renderComposerMirrorPullbackBanner',
    'renderMirrorPullbackPanel',
    'loadMirrorPullbackDetail',
    'syncMirrorPullbackViewForThread',
    'executeMirrorPullbackUiAction',
  ];
  const fnSources = fnsToExtract.map((name) => extractBalancedFn(appSrc, name)).join('\n\n');

  const elements = new Map();
  const getEl = (id, tag = 'div') => {
    if (!elements.has(id)) elements.set(id, makeFakeElement(id, tag));
    return elements.get(id);
  };
  for (const selId of [
    'set-claude-ssh-mirror-write',
    'set-claude-ssh-mode',
    'set-claude-ssh-host',
    'set-claude-ssh-port',
    'set-claude-ssh-remote-bin',
    'set-claude-ssh-remote-cwd',
    'set-claude-ssh-local-bin',
    'set-claude-ssh-timeout',
    'set-claude-ssh-max-payload',
    'set-claude-ssh-mirror-root',
    'set-claude-ssh-max-bundle-mb',
    'set-claude-ssh-snapshot-ttl',
    'set-claude-ssh-max-snapshots',
    'set-claude-ssh-mirror-exclude',
    'set-claude-ssh-secret-exempt',
    'set-claude-default-model',
    'set-claude-default-effort',
    'f-claude-perm',
  ]) {
    getEl(selId, 'select');
  }
  const optFollow = makeFakeElement('', 'option');
  optFollow.value = '';
  const optBypass = makeFakeElement('', 'option');
  optBypass.value = 'bypassPermissions';
  const optAccept = makeFakeElement('', 'option');
  optAccept.value = 'acceptEdits';
  const optAuto = makeFakeElement('', 'option');
  optAuto.value = 'auto';
  getEl('f-claude-perm', 'select').options = [optFollow, optBypass, optAccept, optAuto];
  getEl('f-claude-perm', 'select').value = 'bypassPermissions';
  getEl('opt-claude-ssh-mirror-write-inherit', 'option').value = 'inherit';

  const fetchCalls = [];
  const postCalls = [];
  let nextDetailResponse = {
    ok: true,
    threadId: 'thr-001',
    patchId: 'patch-1',
    turnSeq: 1,
    entries: [
      {
        path: 'src/app.js',
        status: 'M',
        addedLines: 2,
        deletedLines: 1,
        conflict: false,
        rejected: false,
        casDriftedSinceStage: false,
        localCasSha256: 'a'.repeat(64),
        diffPreview: '@@ -1,1 +1,2 @@\n-const x = 1;\n+const x = 2;\n+const y = 3;\n',
        diffTruncated: false,
      },
    ],
  };
  let nextActionResponse = {
    ok: true,
    action: 'apply_all',
    status: 'applied',
    appliedCount: 1,
    thread: null,
    detail: null,
  };
  const toastLog = [];

  const sandbox = {
    document: {
      getElementById: (id) => getEl(id),
    },
    URLSearchParams,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    Date,
    esc: (s) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
    serverApiRevision: 38,
    serverCapabilities: new Set(['claude_engine', 'claude_ssh_transport', 'claude_ssh_remote_mirror', 'claude_ssh_remote_mirror_write']),
    curLocale: 'zh-CN',
    L: () => sandbox.I18N[sandbox.curLocale] || sandbox.I18N.en,
    settingsScope: 'global',
    loadedSettingsData: {
      scopeKey: 'proj-k1',
      settings: {
        claude: { transport: 'ssh', ssh: { mode: 'remote_mirror', host: 'dev@work-vm', mirrorWriteMode: 'off' } },
        projects: { 'proj-k1': { claude: { ssh: { mirrorWriteMode: null } } } },
      },
      effective: {
        claude: {
          transport: 'ssh',
          worktreePermissionMode: 'bypassPermissions',
          ssh: { mode: 'remote_mirror', host: 'dev@work-vm', mirrorRoot: '~/.apt-mirrors', mirrorWriteMode: 'off' },
          global: {
            transport: 'ssh',
            worktreePermissionMode: 'bypassPermissions',
            ssh: { mode: 'remote_mirror', host: 'dev@work-vm', mirrorWriteMode: 'off' },
          },
          project: { ssh: {} },
        },
      },
    },
    getCurrentEffectiveSettings: () => sandbox.loadedSettingsData.effective,
    getEffectiveClaudeSettingsSafe: () => sandbox.loadedSettingsData.effective.claude,
    getClaudeSettingsScopeInfo: () => ({
      isProj: sandbox.settingsScope === 'project',
      claudeEff: sandbox.loadedSettingsData.effective.claude,
    }),
    getClaudeDraftEffectiveTransport: () => 'ssh',
    getClaudeDraftEffectiveSshMode: () => 'remote_mirror',
    claudeSaving: false,
    claudeDirtyByUser: false,
    claudeProbeLoading: false,
    claudeProbeLoadedAt: 0,
    settingsScreenOpen: true,
    claudeSshPreviewBusy: false,
    claudeSshPreviewState: null,
    claudeDraftPermMode: 'bypassPermissions',
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    claudeDraftSshMappings: [],
    claudeDraftSshSerial: 'true',
    claudeDraftSshCleanup: 'true',
    claudeDraftSshContentScanMode: 'strict',
    claudeDraftSshMirrorWriteMode: 'off',
    dispatchEngine: 'claude',
    dispatchThreadMode: 'worktree',
    lastHasGitRepo: true,
    dispatchInFlight: false,
    lastClaudeProbe: { transport: 'ssh', installed: true, checked: true, needsManualProbe: false, loginStatus: { loggedIn: true } },
    getDispatchEngine: () => sandbox.dispatchEngine,
    getDispatchThreadMode: () => sandbox.dispatchThreadMode,
    readSelectedDefaultModel: () => 'claude-sonnet-4-6',
    normalizeModelId: (x) => x,
    supportsClaudeEngine: () => true,
    supportsClaudeSshTransport: () => true,
    supportsClaudeSshRemoteMirror: () => true,
    supportsClaudeSshMirrorFilters: () => true,
    supportsClaudeSshMirrorContentScanToggle: () => true,
    CLAUDE_SSH_MIRROR_LIMITS: { maxMirrorExcludePatterns: 128, maxSecretExemptPaths: 64, defaultMaxBundleMb: 50, defaultSnapshotTtlHours: 24, defaultMaxSnapshots: 10 },
    activeScopeKey: 'proj-k1',
    lastSnap: null,
    syncClaudeDefaultsInputs: () => {},
    parseAndValidateClaudeSshMirrorExcludeText: () => ({ ok: true, values: [], error: '' }),
    parseAndValidateClaudeSshSecretExemptText: () => ({ ok: true, values: [], error: '' }),
    parseClaudeSshMirrorBundleBytes: (raw, { allowEmpty } = {}) =>
      allowEmpty && !raw ? { ok: true, value: null } : { ok: true, value: 50 * 1024 * 1024 },
    formatClaudeSshMirrorBundleMeta: () => '50 MB',
    validateClaudeSshMirrorRootInput: (v) => ({ ok: true, value: String(v || '~/.apt-mirrors').trim() || '~/.apt-mirrors' }),
    validateClaudeSshMirrorInputs: () => ({ ok: true }),
    sanitizeDraftClaudeModel: (m) => String(m || '').trim(),
    resolvePreferredClaudeInstallCommand: () => 'npm i -g @anthropic-ai/claude-code',
    renderDispatchClaudeSshPreviewResult: () => {},
    syncDispatchMirrorTargetSelect: () => false,
    isDispatchMirrorTargetInvalid: () => false,
    getClaudeSshMirrorTargetBlockReason: () => '',
    populateDispatchModelSelect: () => {},
    isDispatchDrawerOpen: () => false,
    renderComposerAttachBar: () => {},
    warnIncompatibleComposerAttachments: () => {},
    renderSettingsScreen: () => {},
    loadClaudeProbe: () => {},
    scopeEpoch: 1,
    API_READ_TIMEOUT_MS: 5000,
    openThreadId: 'thr-001',
    openThreadObj: null,
    openMirrorPullbackDetail: null,
    openMirrorPullbackThreadId: '',
    openMirrorPullbackLoading: false,
    openMirrorPullbackError: '',
    openMirrorPullbackReqSeq: 0,
    openMirrorPullbackLoadedPatchKey: '',
    mirrorPullbackActionBusy: false,
    mirrorPullbackActionSeq: 0,
    mirrorPullbackConfirmKey: '',
    claudePermBeforeMirrorLock: '',
    claudePermLockedByMirrorWrite: false,
    mirrorPullbackActionError: '',
    mirrorPullbackCasNotice: '',
    mirrorPullbackDiffExpandedSet: new Set(),
    resetMirrorPullbackState() {
      this.openMirrorPullbackDetail = null;
      this.openMirrorPullbackThreadId = '';
      this.openMirrorPullbackLoading = false;
      this.openMirrorPullbackError = '';
      this.openMirrorPullbackReqSeq += 1;
      this.openMirrorPullbackLoadedPatchKey = '';
      this.mirrorPullbackActionBusy = false;
      this.mirrorPullbackActionSeq += 1;
      this.mirrorPullbackConfirmKey = '';
      this.mirrorPullbackActionError = '';
      this.mirrorPullbackCasNotice = '';
      this.mirrorPullbackDiffExpandedSet.clear();
    },
    elFClaudeSshBlockAlert: getEl('f-claude-ssh-block-alert'),
    elFClaudeSshRemoteHint: getEl('f-claude-ssh-remote-hint'),
    elFClaudeSshMirrorWriteCard: getEl('f-claude-ssh-mirror-write-card'),
    elFClaudeSshMirrorWriteTitle: getEl('f-claude-ssh-mirror-write-title'),
    elFClaudeSshMirrorWriteDesc: getEl('f-claude-ssh-mirror-write-desc'),
    elFClaudeSshContextBox: getEl('f-claude-ssh-context-box'),
    elFClaudePermField: getEl('f-claude-perm-field'),
    elFClaudePerm: getEl('f-claude-perm'),
    elFClaudePermHint: getEl('f-claude-perm-hint'),
    elClaudeSshMirrorWriteField: getEl('claude-ssh-mirror-write-field'),
    elSetClaudeSshMirrorWrite: getEl('set-claude-ssh-mirror-write'),
    elOptClaudeSshMirrorWriteInherit: getEl('opt-claude-ssh-mirror-write-inherit'),
    elValClaudeSshMirrorWriteBadge: getEl('val-claude-ssh-mirror-write-badge'),
    elWarnSetClaudeSshMirrorWrite: getEl('warn-set-claude-ssh-mirror-write'),
    elMirrorPullbackPanel: getEl('mirror-pullback-panel'),
    elComposerMirrorPullbackBanner: getEl('composer-mirror-pullback-banner'),
    buildScopePayload: (extra) => ({ workspacePath: '/repo', ...extra }),
    syncHostConversationScope: async () => {},
    syncSettingsTabIndicators: () => {},
    renderClaudeProbeBox: () => {},
    syncClaudeSshContentScanControls: () => {},
    syncClaudeSshSerialControls: () => {},
    syncClaudePermButtons: () => {},
    syncClaudeTransportButtons: () => {},
    syncClaudeSshModeButtons: () => {},
    syncClaudeSshCleanupControls: () => {},
    renderClaudeSshMappingsList: () => {},
    syncDispatchModelSelectForState: () => {},
    invalidateDispatchClaudeSshPreview: () => {},
    syncDispatchModeUi: () => {},
    renderThreadHeader: () => {},
    refreshBoard: () => {},
    clearClaudeToast: () => {},
    flashClaudeToast: () => {},
    flashToast: (msg, tone) => toastLog.push({ msg, tone }),
    fetchJsonWithTimeout: async (url) => {
      fetchCalls.push(url);
      return { data: nextDetailResponse };
    },
    postApi: async (postUrl, getUrl, body, opts) => {
      postCalls.push({ postUrl, getUrl, body, opts });
      if (postUrl === '/api/settings_save') {
        const nextMode = body.claude?.ssh?.mirrorWriteMode;
        if (nextMode !== undefined) {
          sandbox.loadedSettingsData.effective.claude.ssh.mirrorWriteMode = nextMode || 'review_patch';
          sandbox.loadedSettingsData.effective.claude.global.ssh.mirrorWriteMode = nextMode || 'review_patch';
        }
        return {
          ok: true,
          settings: sandbox.loadedSettingsData.settings,
          effective: sandbox.loadedSettingsData.effective,
        };
      }
      return nextActionResponse;
    },
  };
  sandbox.getLoadedServerApiRevision = () => Number(sandbox.serverApiRevision) || 0;
  sandbox.hasServerCapability = (cap) => sandbox.serverCapabilities.has(cap);

  vm.runInNewContext(`${i18nCode}\nthis.I18N = I18N;\n${claudeDomSlice}\n${fnSources}`, sandbox);

  // 1. Capability check + legacy degradation
  assert.equal(sandbox.supportsClaudeSshRemoteMirrorWrite(), true);
  sandbox.serverCapabilities.delete('claude_ssh_remote_mirror_write');
  sandbox.serverApiRevision = 37;
  assert.equal(sandbox.supportsClaudeSshRemoteMirrorWrite(), false);
  sandbox.serverCapabilities.add('claude_ssh_remote_mirror_write');
  sandbox.serverApiRevision = 38;
  assert.equal(sandbox.supportsClaudeSshRemoteMirrorWrite(), true);

  // 2. Settings UI: Global vs Project inherit & POST-only save
  sandbox.renderClaudeSettingsCard(true);
  assert.equal(getEl('claude-ssh-mirror-write-field').hidden, false);
  assert.equal(getEl('opt-claude-ssh-mirror-write-inherit').hidden, true);
  assert.equal(getEl('set-claude-ssh-mirror-write').value, 'off');
  assert.equal(getEl('warn-set-claude-ssh-mirror-write').hidden, true);

  sandbox.claudeDraftSshMirrorWriteMode = 'review_patch';
  sandbox.claudeDirtyByUser = true;
  sandbox.renderClaudeSettingsCard(false);
  assert.equal(getEl('claude-ssh-mirror-write-field').classList.contains('is-writable'), true);
  assert.equal(getEl('warn-set-claude-ssh-mirror-write').hidden, false);
  await sandbox.submitClaudeSettingsSave(false);
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].postUrl, '/api/settings_save');
  assert.equal(postCalls[0].opts.allowGetFallback, false);
  assert.equal(postCalls[0].body.claude.ssh.mirrorWriteMode, 'review_patch');

  sandbox.settingsScope = 'project';
  sandbox.claudeDraftSshMirrorWriteMode = 'inherit';
  sandbox.renderClaudeSettingsCard(false);
  assert.equal(getEl('opt-claude-ssh-mirror-write-inherit').hidden, false);
  const projDraft = sandbox.buildClaudeSshSettingsDraftFromInputs('project', sandbox.loadedSettingsData.effective.claude);
  assert.equal(projDraft.mirrorWriteMode, null);

  // 3. Dispatch drawer: off blocks worktree; review_patch/auto_apply unlock; #f-claude-perm-field hides in all remote_mirror modes & restores on local
  sandbox.loadedSettingsData.effective.claude.ssh.mirrorWriteMode = 'off';
  assert.notEqual(sandbox.getClaudeSshWorktreeBlockReason(), '');
  sandbox.syncDispatchClaudeSshUi();
  sandbox.syncDispatchClaudePermissionUi();
  assert.equal(getEl('btn-submit-dispatch').disabled, true);
  assert.equal(getEl('f-claude-ssh-block-alert').hidden, false);
  assert.equal(getEl('f-claude-ssh-mirror-write-card').hidden, true);
  assert.equal(getEl('f-claude-perm-field').hidden, true);
  assert.equal(getEl('f-claude-perm').disabled, true);
  assert.equal(optBypass.disabled, false);

  sandbox.loadedSettingsData.effective.claude.ssh.mirrorWriteMode = 'review_patch';
  assert.equal(sandbox.getClaudeSshWorktreeBlockReason(), '');
  sandbox.syncDispatchClaudeSshUi();
  sandbox.syncDispatchClaudePermissionUi();
  assert.equal(getEl('btn-submit-dispatch').disabled, false);
  assert.equal(getEl('f-claude-ssh-block-alert').hidden, true);
  assert.equal(getEl('f-claude-ssh-mirror-write-card').hidden, false);
  assert.equal(getEl('f-claude-ssh-mirror-write-card').classList.contains('is-review'), true);
  assert.equal(getEl('f-claude-perm-field').hidden, true);
  assert.equal(getEl('f-claude-perm').value, 'acceptEdits');
  assert.equal(getEl('f-claude-perm').disabled, true);
  assert.equal(optBypass.disabled, true);
  assert.equal(optAccept.disabled, false);

  // Old rev 37 Sidecar blocks writable remote_mirror even if setting says review_patch
  sandbox.serverCapabilities.delete('claude_ssh_remote_mirror_write');
  sandbox.serverApiRevision = 37;
  assert.match(sandbox.getClaudeSshWorktreeBlockReason(), /rev >= 38/);
  sandbox.serverCapabilities.add('claude_ssh_remote_mirror_write');
  sandbox.serverApiRevision = 38;

  // Switching back to local Worktree unhides #f-claude-perm-field, restores prior permission mode & unlocks options (P3-4)
  sandbox.loadedSettingsData.effective.claude.transport = 'local';
  sandbox.syncDispatchClaudePermissionUi();
  assert.equal(getEl('f-claude-perm-field').hidden, false);
  assert.equal(getEl('f-claude-perm').disabled, false);
  assert.equal(optBypass.disabled, false);
  assert.equal(getEl('f-claude-perm').value, 'bypassPermissions');

  // Verify user-chosen 'auto' permission mode is preserved across writable mirror lock -> unlock
  getEl('f-claude-perm').value = 'auto';
  sandbox.loadedSettingsData.effective.claude.transport = 'ssh';
  sandbox.loadedSettingsData.effective.claude.ssh.mirrorWriteMode = 'auto_apply';
  sandbox.syncDispatchClaudePermissionUi();
  assert.equal(getEl('f-claude-perm-field').hidden, true);
  assert.equal(getEl('f-claude-perm').value, 'acceptEdits');
  assert.equal(getEl('f-claude-perm').disabled, true);
  sandbox.loadedSettingsData.effective.claude.ssh.mirrorWriteMode = 'off';
  sandbox.loadedSettingsData.effective.claude.transport = 'local';
  sandbox.syncDispatchClaudePermissionUi();
  assert.equal(getEl('f-claude-perm-field').hidden, false);
  assert.equal(getEl('f-claude-perm').value, 'auto');
  assert.equal(getEl('f-claude-perm').disabled, false);

  // 4. Card badges & View B Diff + conflict + CAS 409 refresh + manual pullback + composer banner
  const reviewTh = {
    threadId: 'thr-001',
    engine: 'claude',
    archived: false,
    claude: { transport: 'ssh', ssh: { mode: 'remote_mirror', host: 'dev@work-vm' } },
    mirrorPullback: { status: 'pending_review', patchId: 'patch-1', turnSeq: 1, fileCount: 1, addedCount: 0, modifiedCount: 1, deletedCount: 0 },
  };
  const pillHtml = sandbox.renderMirrorPullbackCardPillHtml(reviewTh);
  assert.match(pillHtml, /o2-mirror-pullback-pill is-review/);
  assert.equal(pillHtml.includes('\u00B7'), false);

  sandbox.openThreadObj = reviewTh;
  await sandbox.loadMirrorPullbackDetail(reviewTh);
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0], /\/api\/mirror_pullback_detail\?/);
  const panelEl = getEl('mirror-pullback-panel');
  assert.equal(panelEl.hidden, false);
  assert.match(panelEl.innerHTML, /pt-dossier-diff-line is-add/);
  assert.match(panelEl.innerHTML, /data-pb-act="apply_all"/);
  assert.match(panelEl.innerHTML, /data-confirm-key="discard:patch-1"/);

  sandbox.renderComposerMirrorPullbackBanner(reviewTh);
  assert.equal(getEl('composer-mirror-pullback-banner').hidden, false);

  // Conflict state + CAS 409 auto-refresh detail
  const conflictTh = {
    ...reviewTh,
    mirrorPullback: { status: 'pending_conflict', patchId: 'patch-2', turnSeq: 2, fileCount: 2, conflictCount: 1, rejectedCount: 0 },
  };
  nextDetailResponse = {
    ok: true,
    threadId: 'thr-001',
    patchId: 'patch-2',
    turnSeq: 2,
    entries: [
      {
        path: '.claude/hooks/x.sh',
        status: 'A',
        addedLines: 1,
        deletedLines: 0,
        conflict: true,
        conflictReason: 'exec_sensitive_review',
        rejected: false,
        casDriftedSinceStage: true,
        localCasSha256: 'c'.repeat(64),
        diffPreview: '@@ -0,0 +1,1 @@\n+echo hi\n',
        diffTruncated: false,
      },
    ],
  };
  sandbox.openThreadObj = conflictTh;
  await sandbox.loadMirrorPullbackDetail(conflictTh, { force: true });
  assert.match(panelEl.innerHTML, /data-confirm-key="force_apply:patch-2"/);

  // Two-step confirm sets confirmKey inline without native confirm
  sandbox.mirrorPullbackConfirmKey = 'force_apply:patch-2';
  sandbox.renderMirrorPullbackPanel(conflictTh);
  assert.match(panelEl.innerHTML, /data-pb-act="force_apply"/);
  assert.match(panelEl.innerHTML, /data-action="mirror-pb-cancel-confirm"/);

  nextActionResponse = { ok: false, statusCode: 409, errorCode: 'mirror_pullback_cas_mismatch', error: 'CAS mismatch' };
  const fetchCountBeforeCas = fetchCalls.length;
  await sandbox.executeMirrorPullbackUiAction('force_apply');
  assert.equal(postCalls[postCalls.length - 1].postUrl, '/api/mirror_pullback_action');
  assert.equal(postCalls[postCalls.length - 1].opts.allowGetFallback, false);
  assert.deepEqual(postCalls[postCalls.length - 1].body.files, ['.claude/hooks/x.sh']);
  assert.equal(postCalls[postCalls.length - 1].body.expectedLocalCasSha256['.claude/hooks/x.sh'], 'c'.repeat(64));
  // CAS 409 cleared confirmKey, populated notice banner, and auto-refreshed detail!
  assert.equal(sandbox.mirrorPullbackConfirmKey, '');
  assert.equal(fetchCalls.length, fetchCountBeforeCas + 1);
  assert.match(panelEl.innerHTML, /pt-mirror-pb-alert is-cas/);

  // Apply all updates openThreadObj & hides banner
  nextActionResponse = {
    ok: true,
    action: 'apply_all',
    status: 'applied',
    appliedCount: 1,
    thread: { ...reviewTh, mirrorPullback: { status: 'applied', patchId: 'patch-2', fileCount: 1 } },
    detail: null,
  };
  sandbox.openThreadObj = reviewTh;
  await sandbox.executeMirrorPullbackUiAction('apply_all');
  assert.equal(toastLog.some((x) => x.tone === 'ok'), true);

  // interrupted_unpulled renders Manual Pullback + inline two-step Discard and transitions on manual_pullback
  const unpulledTh = {
    ...reviewTh,
    mirrorPullback: { status: 'interrupted_unpulled', patchId: '', turnSeq: 2, fileCount: 0 },
  };
  sandbox.openThreadObj = unpulledTh;
  sandbox.renderMirrorPullbackPanel(unpulledTh);
  assert.match(panelEl.innerHTML, /data-pb-act="manual_pullback"/);
  assert.match(panelEl.innerHTML, /data-action="mirror-pb-arm-confirm"/);
  nextActionResponse = {
    ok: true,
    action: 'manual_pullback',
    status: 'pending_review',
    thread: reviewTh,
    detail: { ...nextDetailResponse, patchId: 'patch-3', entries: nextDetailResponse.entries },
  };
  await sandbox.executeMirrorPullbackUiAction('manual_pullback');
  assert.equal(sandbox.openThreadObj.mirrorPullback.status, 'pending_review');
  assert.match(panelEl.innerHTML, /data-pb-act="apply_all"/);

  // 5. Phase 2 Review Closures (P2-1, P2-2, P2-3, P3-5): Diff hunk `---`/`+++`, XSS escaping, detail fail anti-loop & cross-thread races
  // P2-3: File headers before @@ are skipped, while `--- comment` & `+++ x` INSIDE hunk are rendered as real del/add lines!
  const hunkDiffHtml = sandbox.renderMirrorPullbackDiffHtml(
    [
      'diff --git a/query.sql b/query.sql',
      'index 1111111..2222222 100644',
      '--- a/query.sql',
      '+++ b/query.sql',
      '@@ -1,3 +1,3 @@',
      '--- dropped sql comment',
      '+++ x',
      ' SELECT 1;',
    ].join('\n'),
  );
  assert.equal(hunkDiffHtml.includes('a/query.sql'), false);
  assert.equal(hunkDiffHtml.includes('b/query.sql'), false);
  assert.match(hunkDiffHtml, /is-del[\s\S]*?-- dropped sql comment/);
  assert.match(hunkDiffHtml, /is-add[\s\S]*?\+\+ x/);

  // P3-5 XSS escaping: hostile path and diff line MUST be escaped cleanly
  const xssTh = {
    ...reviewTh,
    threadId: 'thr-xss',
    mirrorPullback: { status: 'pending_review', patchId: 'patch-xss', turnSeq: 1, fileCount: 1, addedCount: 0, modifiedCount: 1, deletedCount: 0 },
  };
  sandbox.resetMirrorPullbackState();
  sandbox.openThreadId = 'thr-xss';
  sandbox.openThreadObj = xssTh;
  nextDetailResponse = {
    ok: true,
    threadId: 'thr-xss',
    patchId: 'patch-xss',
    turnSeq: 1,
    entries: [
      {
        path: 'src/<img src=x onerror=alert(1)>.js',
        status: 'M',
        addedLines: 1,
        deletedLines: 0,
        conflict: false,
        rejected: false,
        casDriftedSinceStage: false,
        localCasSha256: 'e'.repeat(64),
        diffPreview: '@@ -1,1 +1,1 @@\n+<img src=x onerror=alert(1)>\n',
        diffTruncated: false,
      },
    ],
  };
  await sandbox.loadMirrorPullbackDetail(xssTh, { force: true });
  assert.equal(panelEl.innerHTML.includes('<img src=x'), false, 'Raw <img> tag must never appear unescaped');
  assert.equal(panelEl.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'), true);

  // P2-2: Failed detail load marks openMirrorPullbackLoadedPatchKey so syncMirrorPullbackViewForThread does not poll-loop or clear confirm state
  const origFetchFn = sandbox.fetchJsonWithTimeout;
  const origPostFn = sandbox.postApi;
  let customFetchCount = 0;
  sandbox.fetchJsonWithTimeout = async () => {
    customFetchCount += 1;
    return { data: { ok: false, error: 'Simulated transient load failure' } };
  };
  const failTh = {
    ...reviewTh,
    threadId: 'thr-fail',
    mirrorPullback: { status: 'pending_review', patchId: 'patch-fail', turnSeq: 1, fileCount: 1 },
  };
  sandbox.resetMirrorPullbackState();
  sandbox.openThreadId = 'thr-fail';
  sandbox.openThreadObj = failTh;
  await sandbox.loadMirrorPullbackDetail(failTh, { force: true });
  assert.equal(customFetchCount, 1);
  assert.equal(sandbox.openMirrorPullbackError, 'Simulated transient load failure');
  assert.equal(sandbox.openMirrorPullbackLoadedPatchKey, sandbox.computeMirrorPullbackPatchKey(failTh));
  sandbox.mirrorPullbackConfirmKey = 'discard:patch-fail';
  sandbox.syncMirrorPullbackViewForThread(failTh);
  sandbox.syncMirrorPullbackViewForThread(failTh);
  assert.equal(customFetchCount, 1, 'P2-2: repeat sync poll must not spin detail requests on error');
  assert.equal(sandbox.mirrorPullbackConfirmKey, 'discard:patch-fail', 'P2-2: repeat sync poll must preserve armed confirmKey');
  // Explicit retry { force: true } recovers
  sandbox.fetchJsonWithTimeout = async () => {
    customFetchCount += 1;
    return { data: { ok: true, threadId: 'thr-fail', patchId: 'patch-fail', turnSeq: 1, entries: [] } };
  };
  await sandbox.loadMirrorPullbackDetail(failTh, { force: true });
  assert.equal(customFetchCount, 2);
  assert.equal(sandbox.openMirrorPullbackError, '');

  // P3-5 + P2-1: Out-of-order detail response + Cross-thread action resolution MUST NOT clobber active thread state
  let resolveA;
  const thA = {
    ...reviewTh,
    threadId: 'thr-race-A',
    mirrorPullback: { status: 'pending_review', patchId: 'patch-A', turnSeq: 1, fileCount: 1 },
  };
  const thB = {
    ...reviewTh,
    threadId: 'thr-race-B',
    mirrorPullback: { status: 'pending_review', patchId: 'patch-B', turnSeq: 2, fileCount: 1 },
  };
  const detailA = {
    ok: true,
    threadId: 'thr-race-A',
    patchId: 'patch-A',
    turnSeq: 1,
    entries: [{ path: 'file-a.js', status: 'M', localCasSha256: '1'.repeat(64), diffPreview: '@@ -1 +1 @@\n+a\n' }],
  };
  const detailB = {
    ok: true,
    threadId: 'thr-race-B',
    patchId: 'patch-B',
    turnSeq: 2,
    entries: [{ path: 'file-b.js', status: 'M', localCasSha256: '2'.repeat(64), diffPreview: '@@ -1 +1 @@\n+b\n' }],
  };
  sandbox.fetchJsonWithTimeout = (url) => {
    const u = String(url);
    if (u.includes('thr-race-A')) {
      return new Promise((r) => {
        resolveA = () => r({ data: detailA });
      });
    }
    return Promise.resolve({ data: detailB });
  };
  sandbox.resetMirrorPullbackState();
  sandbox.openThreadId = 'thr-race-A';
  sandbox.openThreadObj = thA;
  const pDetailA = sandbox.loadMirrorPullbackDetail(thA, { force: true });
  sandbox.resetMirrorPullbackState();
  sandbox.openThreadId = 'thr-race-B';
  sandbox.openThreadObj = thB;
  await sandbox.loadMirrorPullbackDetail(thB, { force: true });
  resolveA();
  await pDetailA;
  assert.equal(sandbox.openMirrorPullbackThreadId, 'thr-race-B');
  assert.equal(sandbox.openMirrorPullbackDetail?.threadId, 'thr-race-B');
  assert.match(panelEl.innerHTML, /file-b\.js/);
  assert.equal(panelEl.innerHTML.includes('file-a.js'), false);

  // Cross-thread action race (success & 409 CAS mismatch)
  let resolvePostA;
  let notifyPostStarted;
  let refreshBoardCalls = 0;
  let detailCallsDuringAction = 0;
  sandbox.refreshBoard = () => {
    refreshBoardCalls += 1;
  };
  sandbox.fetchJsonWithTimeout = async () => {
    detailCallsDuringAction += 1;
    return { data: detailB };
  };
  sandbox.postApi = () =>
    new Promise((r) => {
      resolvePostA = r;
      notifyPostStarted?.();
    });
  for (const raceReply of [
    {
      ok: true,
      action: 'apply_all',
      status: 'applied',
      appliedCount: 1,
      thread: { ...thA, mirrorPullback: { status: 'applied', patchId: 'patch-A', fileCount: 1 } },
      detail: null,
    },
    {
      ok: false,
      statusCode: 409,
      errorCode: 'mirror_pullback_cas_mismatch',
      error: 'Stale CAS on thr-race-A',
    },
  ]) {
    resolvePostA = null;
    const postStarted = new Promise((r) => {
      notifyPostStarted = r;
    });
    sandbox.resetMirrorPullbackState();
    sandbox.openThreadId = 'thr-race-A';
    sandbox.openThreadObj = thA;
    sandbox.openMirrorPullbackThreadId = 'thr-race-A';
    sandbox.openMirrorPullbackDetail = detailA;
    const actionPromise = sandbox.executeMirrorPullbackUiAction('apply_all');
    await postStarted;
    // Switch to thr-race-B while thr-race-A postApi is in flight
    sandbox.resetMirrorPullbackState();
    sandbox.openThreadId = 'thr-race-B';
    sandbox.openThreadObj = thB;
    sandbox.openMirrorPullbackThreadId = 'thr-race-B';
    sandbox.openMirrorPullbackDetail = detailB;
    const expectedKeyB = sandbox.computeMirrorPullbackPatchKey(thB);
    sandbox.openMirrorPullbackLoadedPatchKey = expectedKeyB;
    const toastsBefore = toastLog.length;
    const refreshesBefore = refreshBoardCalls;
    resolvePostA(raceReply);
    await actionPromise;
    assert.equal(sandbox.openThreadObj.threadId, 'thr-race-B');
    assert.equal(sandbox.openMirrorPullbackThreadId, 'thr-race-B');
    assert.equal(sandbox.openMirrorPullbackDetail?.threadId, 'thr-race-B');
    assert.equal(sandbox.openMirrorPullbackLoadedPatchKey, expectedKeyB);
    assert.equal(sandbox.mirrorPullbackActionError, '');
    assert.equal(sandbox.mirrorPullbackCasNotice, '');
    assert.equal(detailCallsDuringAction, 0, 'P2-1: cross-thread action must NOT trigger loadMirrorPullbackDetail for new thread');
    assert.equal(toastLog.length, toastsBefore + 1);
    assert.equal(refreshBoardCalls, refreshesBefore + 1);
  }
  sandbox.fetchJsonWithTimeout = origFetchFn;
  sandbox.postApi = origPostFn;
});
