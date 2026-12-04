import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { closeStoreDb, openStoreDb } from '../lib/db.mjs';
import {
  assertAttachmentsSupportedByEngineAndModel,
  buildSendUserCascadeMessagePayload,
  buildUserMessageDedupKey,
  detectAttachmentMagicMime,
  extractSelectableModels,
  resetLsEndpointCache,
  resetModelConfigCache,
  sanitizeAttachmentName,
  THREAD_ATTACHMENT_MAX_BINARY_BYTES,
  THREAD_ATTACHMENT_MAX_COUNT,
  validateThreadAttachments,
} from '../lib/ls-client.mjs';
import { parseThreadTranscript, resetTranscriptCaches } from '../lib/transcript.mjs';
import { buildCodexExecArgs, buildCodexResumeArgs } from '../lib/engines/codex-client.mjs';
import { resetCodexEventsCache } from '../lib/engines/codex-events.mjs';
import { reduceExternalCodexRollout } from '../lib/engines/codex-external-sessions.mjs';
import {
  archiveThread,
  getThreadMessages,
  initCoordinator,
  loadRegistry,
  normalizeKey,
  resetWorkspaceFilesCache,
  saveRegistry,
  sendThreadMessage,
} from '../lib/store.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');

// Minimal valid binary headers/samples for magic-byte tests
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x18, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00', 'latin1');
const HEIC_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypheic', 'ascii'),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
]);
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
]);
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'ascii');

function createTempEnv(t, prefix = 'pt-attach-') {
  const tempRoot = makeTestTempDir(prefix);
  const homeDir = join(tempRoot, 'home');
  const geminiDir = join(homeDir, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const codexHome = join(tempRoot, '.codex');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CODEX_HOME',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CODEX_HOME = codexHome;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetCodexEventsCache();
  resetWorkspaceFilesCache();

  const preCleanups = [];
  t.after(async () => {
    for (const fn of preCleanups) {
      try {
        await fn();
      } catch {
        // Best-effort deterministic cleanup
      }
    }
    try {
      closeStoreDb();
    } catch {
      // Ignore DB close error
    }
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetCodexEventsCache();
    resetWorkspaceFilesCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, homeDir, geminiDir, appDataDir, stateDir, codexHome, preCleanups };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  writeFileSync(join(repoDir, 'main-only.js'), 'export const mainOnly = true;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function createFakeAgentApiLogger(dir, logFile) {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, 'fake-agentapi.mjs');
  writeFileSync(
    scriptPath,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'fake-agentapi.cmd');
    writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = join(dir, 'fake-agentapi.sh');
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);
  return shPath;
}

function createFakeCodexCli(dir, logFile) {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, 'fake-codex-cli.mjs');
  writeFileSync(
    scriptPath,
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.173.0\\n');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  process.stderr.write('Logged in using ChatGPT\\n');
  process.exit(0);
}
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const stdinText = Buffer.concat(chunks).toString('utf8');
const oIdx = args.indexOf('-o');
const outFile = oIdx >= 0 ? args[oIdx + 1] : '';
if (outFile) {
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, 'Done checking image attachment.', 'utf8');
}
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '01955555-5555-7555-8555-555555555555' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done checking image attachment.' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 8 } }) + '\\n');
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'codex.cmd');
    writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = join(dir, 'codex');
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);
  return shPath;
}

async function startMockLsServer(t, {
  models = [],
  failSendStatus = 0,
  failSendMessage = 'Send failed',
} = {}) {
  const rpcCalls = [];
  let modelConfigData = {
    clientModelConfigs: models,
  };
  let failSendOnce = { status: failSendStatus, message: failSendMessage };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      rpcCalls.push({ url: req.url, body });

      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(modelConfigData));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
        if (failSendOnce.status >= 400) {
          res.writeHead(failSendOnce.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: failSendOnce.message }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/UpdateConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ trajectorySummaries: {} }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
    });
  });

  await new Promise((resolveFn) => server.listen(0, '127.0.0.1', resolveFn));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(() => {
    try {
      server.close();
    } catch {
      // Ignore close error
    }
  });

  return {
    baseUrl,
    rpcCalls,
    setModelConfigs(list) {
      modelConfigData = { clientModelConfigs: list };
    },
    setFailSend(status, message = 'Send rejected') {
      failSendOnce = { status, message };
    },
  };
}

async function startSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, codexHome, lsAddress = '', agentApiExe = '' } = {},
) {
  const sdkStub = join(tempRoot, 'sdk-att-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) {
    this.__isStubResponse = true;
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

  const loader = join(tempRoot, 'sdk-att-loader.mjs');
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

  const driver = join(tempRoot, 'sidecar-att-driver.mjs');
  writeFileSync(
    driver,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register(pathToFileURL(${JSON.stringify(loader)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);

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
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }
  const out = await route.handler(data);
  if (out && out.__isStubResponse) {
    res.statusCode = Number(out.init?.status) || 200;
    for (const [k, v] of Object.entries(out.init?.headers || {})) {
      res.setHeader(k, String(v));
    }
    if (!res.getHeader('Content-Type') && out.init?.contentType) {
      res.setHeader('Content-Type', out.init.contentType);
    }
    res.end(Buffer.isBuffer(out.body) ? out.body : String(out.body ?? ''));
    return;
  }
  res.statusCode = 200;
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
    cwd: tempRoot,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        CODEX_HOME: codexHome,
        ANTIGRAVITY_LS_ADDRESS: lsAddress || '',
        ANTIGRAVITY_CSRF_TOKEN: lsAddress ? 'csrf-att-test' : '',
        ANTIGRAVITY_AGENTAPI_EXE: agentApiExe || '',
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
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
      rejectFn(new Error(`Sidecar timeout: stdout=${outBuf} stderr=${errBuf}`));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      outBuf += chunk;
      const m = outBuf.match(/READY\s+(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveFn(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectFn(new Error(`Sidecar exited (${code}): ${errBuf}`));
    });
  });

  return {
    async request(pathWithQuery, { method = 'GET', body = null } = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${pathWithQuery}`, {
        method,
        ...(body !== null
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: typeof body === 'string' ? body : JSON.stringify(body),
            }
          : {}),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      let json = null;
      const ctype = String(res.headers.get('content-type') || '');
      if (ctype.includes('json')) {
        try {
          json = JSON.parse(buf.toString('utf8'));
        } catch {
          json = null;
        }
      }
      return { status: res.status, headers: res.headers, body: buf, json };
    },
  };
}

async function registerActiveCoordinatorAndThread({
  repoDir,
  worktreePath = '',
  threadId = 'thr-001',
  conversationId = 'conv-worker-001',
  coordinatorId = 'conv-coord-001',
  engine = 'antigravity',
  sessionId = '',
  binaryPath = '',
  modelEnum = '',
  modelDisplayName = '',
  resolvedModel = '',
}) {
  const wsKey = normalizeKey(repoDir);
  await initCoordinator({
    workspacePath: repoDir,
    conversationId: coordinatorId,
  });
  const reg = loadRegistry();
  reg.threads[threadId] = {
    threadId,
    localSeq: Number(String(threadId).replace(/[^\d]/g, '')) || 1,
    localId: threadId,
    conversationId,
    coordinatorId,
    workspaceKey: wsKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath,
    branch: worktreePath ? `thread/${threadId}` : '',
    title: 'Attachment test thread',
    engine,
    ...(engine === 'codex'
      ? {
          codex: {
            sessionId,
            ...(binaryPath ? { binaryPath } : {}),
            sandboxMode: 'workspace-write',
            turnSeq: sessionId ? 1 : 0,
            lastTurnCompletedSeq: sessionId ? 1 : 0,
          },
        }
      : {}),
    ...(modelEnum ? { modelEnum } : {}),
    ...(modelDisplayName ? { modelDisplayName } : {}),
    ...(resolvedModel ? { resolvedModel } : {}),
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  };
  saveRegistry(reg);
  return wsKey;
}

test('1. validateThreadAttachments & magic detection: valid MIME headers, forged bytes rejection, caps, sanitization, and model/engine gates', () => {
  assert.equal(detectAttachmentMagicMime(PNG_BYTES), 'image/png');
  assert.equal(detectAttachmentMagicMime(JPEG_BYTES), 'image/jpeg');
  assert.equal(detectAttachmentMagicMime(WEBP_BYTES), 'image/webp');
  assert.equal(detectAttachmentMagicMime(GIF_BYTES), 'image/gif');
  assert.equal(detectAttachmentMagicMime(HEIC_BYTES), 'image/heic');
  assert.equal(detectAttachmentMagicMime(MP4_BYTES), null);
  assert.equal(detectAttachmentMagicMime(PDF_BYTES), 'application/pdf');
  assert.equal(detectAttachmentMagicMime(Buffer.from('<html><script>alert(1)</script></html>')), null);

  // Sanitize dangerous names and forbidden middle dots
  assert.equal(sanitizeAttachmentName('../../dir/\x01shot\u00B71.png', 'png'), 'shot1.png');
  assert.equal(sanitizeAttachmentName('', 'webp'), 'attachment.webp');
  assert.ok(sanitizeAttachmentName('a'.repeat(200) + '.png', 'png').length <= 120);

  // Valid multi-format attachments on Antigravity model supporting PNG + WEBP + PDF + HEIC
  const richModel = {
    id: 'rich-model',
    supportsImages: true,
    supportedMimeTypes: ['image/png', 'image/webp', 'image/heic', 'application/pdf'],
  };
  const validOut = validateThreadAttachments(
    [
      {
        kind: 'image',
        name: 'data:shot.png',
        mimeType: 'image/png',
        dataBase64: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
      },
      {
        kind: 'image',
        name: 'photo.heic',
        mimeType: 'image/heic',
        dataBase64: HEIC_BYTES.toString('base64'),
      },
      {
        kind: 'file',
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        dataBase64: PDF_BYTES.toString('base64'),
      },
    ],
    { engine: 'antigravity', modelInfo: richModel },
  );
  assert.equal(validOut.binaryAttachments.length, 3);
  assert.equal(validOut.metadata[0].kind, 'image');
  assert.equal(validOut.metadata[1].mimeType, 'image/heic');
  assert.equal(validOut.metadata[2].kind, 'file');
  assert.equal(validOut.metadata[2].isImage, false);

  // Forged PNG claiming HTML bytes -> invalid_attachment_magic
  assert.throws(
    () =>
      validateThreadAttachments(
        [
          {
            kind: 'image',
            name: 'evil.png',
            mimeType: 'image/png',
            dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
          },
        ],
        { engine: 'antigravity', modelInfo: richModel },
      ),
    (err) => err?.code === 'invalid_attachment_magic' && err?.statusCode === 400,
  );

  // PNG bytes claiming image/jpeg -> invalid_attachment_magic
  assert.throws(
    () =>
      validateThreadAttachments(
        [
          {
            kind: 'image',
            name: 'mismatch.jpg',
            mimeType: 'image/jpeg',
            dataBase64: PNG_BYTES.toString('base64'),
          },
        ],
        { engine: 'antigravity', modelInfo: richModel },
      ),
    (err) => err?.code === 'invalid_attachment_magic' && err?.statusCode === 400,
  );

  // MP4 pretending to be HEIC -> invalid_attachment_magic
  assert.throws(
    () =>
      validateThreadAttachments(
        [
          {
            kind: 'image',
            name: 'video.heic',
            mimeType: 'image/heic',
            dataBase64: MP4_BYTES.toString('base64'),
          },
        ],
        { engine: 'antigravity', modelInfo: richModel },
      ),
    (err) => err?.code === 'invalid_attachment_magic',
  );

  // Corrupt base64
  assert.throws(
    () =>
      validateThreadAttachments(
        [
          {
            kind: 'image',
            name: 'bad.png',
            mimeType: 'image/png',
            dataBase64: '!!!not-base64!!!',
          },
        ],
        { engine: 'antigravity', modelInfo: richModel },
      ),
    (err) => err?.code === 'invalid_attachment_magic' && err?.statusCode === 400,
  );

  // Exceeds count = 5
  const sixItems = Array.from({ length: THREAD_ATTACHMENT_MAX_COUNT + 1 }, (_, i) => ({
    kind: 'image',
    name: `p${i}.png`,
    mimeType: 'image/png',
    dataBase64: PNG_BYTES.toString('base64'),
  }));
  assert.throws(
    () => validateThreadAttachments(sixItems, { engine: 'antigravity', modelInfo: richModel }),
    (err) => err?.code === 'attachment_limit_exceeded' && err?.statusCode === 400,
  );

  // Exceeds single binary 4MB cap
  const over4MbPng = Buffer.concat([
    PNG_BYTES,
    Buffer.alloc(THREAD_ATTACHMENT_MAX_BINARY_BYTES + 16 - PNG_BYTES.length, 0),
  ]);
  assert.throws(
    () =>
      validateThreadAttachments(
        [{ kind: 'image', name: 'huge.png', mimeType: 'image/png', dataBase64: over4MbPng.toString('base64') }],
        { engine: 'antigravity', modelInfo: richModel },
      ),
    (err) => err?.code === 'attachment_limit_exceeded' && err?.statusCode === 400,
  );

  // Exceeds total 8MB binary cap (3 * 3MB = 9MB)
  const threeMbPng = Buffer.concat([
    PNG_BYTES,
    Buffer.alloc(3 * 1024 * 1024 - PNG_BYTES.length, 0),
  ]);
  assert.throws(
    () =>
      validateThreadAttachments(
        [0, 1, 2].map((i) => ({
          kind: 'image',
          name: `big-${i}.png`,
          mimeType: 'image/png',
          dataBase64: threeMbPng.toString('base64'),
        })),
        { engine: 'antigravity', modelInfo: richModel },
      ),
    (err) => err?.code === 'attachment_limit_exceeded' && err?.statusCode === 400,
  );

  // Model gate: image blocked when supportsImages=false & supportedMimeTypes=[]
  assert.throws(
    () =>
      assertAttachmentsSupportedByEngineAndModel([{ kind: 'image', mimeType: 'image/png' }], {
        engine: 'antigravity',
        modelInfo: { id: 'text-only', supportsImages: false, supportedMimeTypes: [] },
      }),
    (err) => err?.code === 'attachment_mime_unsupported' && err?.statusCode === 400,
  );

  // Codex gate: supports png/jpeg/webp/gif, rejects PDF and HEIC
  validateThreadAttachments(
    [
      { kind: 'image', name: 'a.png', mimeType: 'image/png', dataBase64: PNG_BYTES.toString('base64') },
      { kind: 'image', name: 'b.gif', mimeType: 'image/gif', dataBase64: GIF_BYTES.toString('base64') },
    ],
    { engine: 'codex' },
  );
  assert.throws(
    () =>
      validateThreadAttachments(
        [{ kind: 'file', name: 'doc.pdf', mimeType: 'application/pdf', dataBase64: PDF_BYTES.toString('base64') }],
        { engine: 'codex' },
      ),
    (err) => err?.code === 'attachment_mime_unsupported' && err?.statusCode === 400,
  );
  assert.throws(
    () =>
      validateThreadAttachments(
        [{ kind: 'image', name: 'photo.heic', mimeType: 'image/heic', dataBase64: HEIC_BYTES.toString('base64') }],
        { engine: 'codex' },
      ),
    (err) => err?.code === 'attachment_mime_unsupported' && err?.statusCode === 400,
  );
});

test('2. Antigravity SendUserCascadeMessage media + supportedMimeTypes passthrough + media-only placeholder + fail-closed agentapi guard', async (t) => {
  const env = createTempEnv(t, 'pt-attach-ag-');
  const repoDir = initGitRepo(join(env.tempRoot, 'repo'));
  const agentLog = join(env.tempRoot, 'agentapi.log');
  const fakeAgentApi = createFakeAgentApiLogger(join(env.tempRoot, 'bin'), agentLog);

  const mockLs = await startMockLsServer(t, {
    models: [
      {
        model: 'MODEL_VISION_PDF',
        label: 'Vision Plus PDF',
        modelOrAlias: { model: 'MODEL_VISION_PDF' },
        supportsImages: true,
        supportedMimeTypes: {
          'IMAGE/PNG': true,
          'application/pdf': true,
          'image/webp': false,
        },
        isDefault: true,
      },
      {
        model: 'MODEL_TEXT_ONLY',
        label: 'Text Only Model',
        modelOrAlias: { model: 'MODEL_TEXT_ONLY' },
        supportsImages: false,
        supportedMimeTypes: [],
      },
      {
        model: 'MODEL_IMG_ARRAY',
        label: 'Image Array Model',
        modelOrAlias: { model: 'MODEL_IMG_ARRAY' },
        supportsImages: true,
        supportedMimeTypes: ['IMAGE/JPEG', 'image/png', 'image/png'],
      },
    ],
  });

  // Verify extractSelectableModels normalizes supportedMimeTypes cleanly
  const modelsRes = extractSelectableModels({
    clientModelConfigs: [
      {
        model: 'MODEL_A',
        label: 'Model A',
        modelOrAlias: { model: 'MODEL_A' },
        supportsImages: true,
        supportedMimeTypes: { 'IMAGE/PNG': true, 'Application/PDF': true, 'text/plain': false },
      },
      {
        model: 'MODEL_B',
        label: 'Model B',
        modelOrAlias: { model: 'MODEL_B' },
        supportsImages: true,
        supportedMimeTypes: ['image/webp', 'IMAGE/WEBP', ''],
      },
    ],
  });
  assert.deepEqual(modelsRes[0].supportedMimeTypes, ['image/png', 'application/pdf']);
  assert.deepEqual(modelsRes[1].supportedMimeTypes, ['image/webp']);

  process.env.ANTIGRAVITY_LS_ADDRESS = mockLs.baseUrl;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-att';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = fakeAgentApi;
  resetLsEndpointCache();
  resetModelConfigCache();

  await registerActiveCoordinatorAndThread({
    repoDir,
    threadId: 'thr-001',
    conversationId: 'conv-ag-001',
    coordinatorId: 'conv-coord-001',
    engine: 'antigravity',
    modelEnum: 'MODEL_VISION_PDF',
    modelDisplayName: 'Vision Plus PDF',
  });

  // (a) buildSendUserCascadeMessagePayload media-only fallback
  const builtPayload = buildSendUserCascadeMessagePayload('conv-ag-001', '', {
    media: [{ mimeType: 'image/png', description: 'ui.png', inlineData: PNG_BYTES.toString('base64') }],
  });
  assert.equal(builtPayload.items[0].text, 'Please inspect the attached media.');
  assert.equal(builtPayload.media.length, 1);
  assert.equal(builtPayload.media[0].mimeType, 'image/png');

  // (b) Send media-only PNG via sendThreadMessage -> LS receives media & pendingUserMessages strips dataBase64
  const sendMediaOnly = await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-001',
    message: '',
    attachments: [
      {
        kind: 'image',
        name: 'ui.png',
        mimeType: 'image/png',
        dataBase64: PNG_BYTES.toString('base64'),
      },
    ],
  });
  assert.equal(sendMediaOnly.ok, true);
  const sendRpc = mockLs.rpcCalls.filter((c) => c.url.endsWith('/SendUserCascadeMessage')).pop();
  assert.ok(sendRpc);
  assert.equal(sendRpc.body.items[0].text, 'Please inspect the attached media.');
  assert.equal(sendRpc.body.media.length, 1);
  assert.equal(sendRpc.body.media[0].mimeType, 'image/png');
  assert.equal(sendRpc.body.media[0].inlineData, PNG_BYTES.toString('base64'));

  // Verify SQLite pendingUserMessages stores metadata without dataBase64
  const regAfterSend = loadRegistry();
  const savedPending = regAfterSend.threads['thr-001'].pendingUserMessages;
  assert.equal(savedPending.length, 1);
  assert.equal(savedPending[0].text, '');
  assert.equal(savedPending[0].attachments[0].kind, 'image');
  assert.equal(savedPending[0].attachments[0].mimeType, 'image/png');
  assert.equal('dataBase64' in savedPending[0].attachments[0], false);

  // (c) Model MIME gate rejection: PDF not supported by MODEL_IMG_ARRAY, image blocked on MODEL_TEXT_ONLY
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-001',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-001',
        model: 'MODEL_IMG_ARRAY',
        message: 'read pdf',
        attachments: [
          {
            kind: 'file',
            name: 'doc.pdf',
            mimeType: 'application/pdf',
            dataBase64: PDF_BYTES.toString('base64'),
          },
        ],
      }),
    (err) => err?.code === 'attachment_mime_unsupported' && err?.statusCode === 400,
  );
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-001',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-001',
        model: 'MODEL_TEXT_ONLY',
        message: 'check image',
        attachments: [
          {
            kind: 'image',
            name: 'shot.png',
            mimeType: 'image/png',
            dataBase64: PNG_BYTES.toString('base64'),
          },
        ],
      }),
    (err) => err?.code === 'attachment_mime_unsupported' && err?.statusCode === 400,
  );

  // (d) Fail-closed when LS rejects SendUserCascadeMessage with 500: NEVER fall back to agentapi!
  mockLs.setFailSend(500, 'LS crashed');
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-001',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-001',
        message: 'with image',
        attachments: [
          {
            kind: 'image',
            name: 'shot.png',
            mimeType: 'image/png',
            dataBase64: PNG_BYTES.toString('base64'),
          },
        ],
      }),
    /500/,
  );
  assert.equal(existsSync(agentLog), false, 'Binary attachment must never fall back to agentapi on LS error');

  // (e) Fail-closed when LS endpoint is unavailable: binary -> media_requires_ls (503); workspace_file-only -> agentapi fallback OK
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  rmSync(join(env.stateDir, 'ls-endpoint.json'), { force: true });
  resetLsEndpointCache();

  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-001',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-001',
        message: 'no ls image',
        attachments: [
          {
            kind: 'image',
            name: 'shot.png',
            mimeType: 'image/png',
            dataBase64: PNG_BYTES.toString('base64'),
          },
        ],
      }),
    (err) => err?.code === 'media_requires_ls' && err?.statusCode === 503,
  );
  assert.equal(existsSync(agentLog), false);

  const wsOnlyRes = await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-001',
    message: '',
    attachments: [{ kind: 'workspace_file', path: 'README.md' }],
  });
  assert.equal(wsOnlyRes.ok, true);
  assert.equal(existsSync(agentLog), true);
  const loggedAgentArgs = readFileSync(agentLog, 'utf8');
  assert.match(loggedAgentArgs, /\[Attached Workspace File: README\.md\]/);
});

test('3. Codex -i CLI args + isolated attachments staging (zero worktree pollution) + archive cleanup & events preservation', async (t) => {
  const env = createTempEnv(t, 'pt-attach-codex-');
  const repoDir = initGitRepo(join(env.tempRoot, 'repo'));
  const wtDir = join(env.tempRoot, 'wt-codex-001');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-cdx-1', wtDir], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repoDir, stdio: 'ignore' });
    } catch {
      // Worktree may already be archived
    }
  });
  writeFileSync(join(wtDir, 'feature.js'), 'export const feat = 42;\n', 'utf8');

  // Verify buildCodexExecArgs & buildCodexResumeArgs -i / -- / - placement
  const execNoImg = buildCodexExecArgs({ lastMsgFile: '/tmp/out.txt', model: 'gpt-5.4' });
  assert.equal(execNoImg.includes('--'), false);
  assert.equal(execNoImg.at(-1), '-');

  const execImgs = buildCodexExecArgs({
    lastMsgFile: '/tmp/out.txt',
    model: 'gpt-5.4',
    images: ['/tmp/a.png', '/tmp/b.jpg'],
  });
  assert.deepEqual(execImgs.slice(-6), ['-i', '/tmp/a.png', '-i', '/tmp/b.jpg', '--', '-']);

  const resumeImgs = buildCodexResumeArgs({
    sessionId: '01955555-5555-7555-8555-555555555555',
    lastMsgFile: '/tmp/out.txt',
    model: 'gpt-5.4',
    images: ['/tmp/a.png'],
  });
  assert.deepEqual(resumeImgs.slice(-5), [
    '-i',
    '/tmp/a.png',
    '--',
    '01955555-5555-7555-8555-555555555555',
    '-',
  ]);
  assert.throws(
    () => buildCodexExecArgs({ lastMsgFile: '/tmp/out.txt', images: ['-evil.png'] }),
    /Invalid Codex image path/i,
  );

  // Real sendThreadMessage -> fake Codex CLI binary capturing CLI args and stdin
  const codexLog = join(env.tempRoot, 'codex-spawn.log');
  const fakeCodexExe = createFakeCodexCli(join(env.tempRoot, 'codex-bin'), codexLog);
  await registerActiveCoordinatorAndThread({
    repoDir,
    worktreePath: wtDir,
    threadId: 'thr-cdx-1',
    conversationId: 'conv-cdx-001',
    coordinatorId: 'conv-coord-001',
    engine: 'codex',
    sessionId: '01955555-5555-7555-8555-555555555555',
    binaryPath: fakeCodexExe,
  });

  // First stage a rollback test when spawnTurn throws
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-cdx-1',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-001',
        message: 'will fail spawn',
        attachments: [
          {
            kind: 'image',
            name: 'rollback.png',
            mimeType: 'image/png',
            dataBase64: PNG_BYTES.toString('base64'),
          },
        ],
        codexDeps: {
          binaryPath: fakeCodexExe,
          spawnCodexTurn: () => {
            throw new Error('spawn failed intentionally');
          },
        },
      }),
    /spawn failed intentionally/,
  );
  const attachDirAfterRollback = join(env.stateDir, 'codex-runs', 'thr-cdx-1', 'attachments');
  assert.equal(
    existsSync(attachDirAfterRollback) ? readdirSync(attachDirAfterRollback).length : 0,
    0,
    'Staged files must be rolled back if spawnTurn throws',
  );

  // Now perform real Codex follow-up with PNG + JPEG + workspace_file + empty message
  const res = await sendThreadMessage({
    threadId: 'thr-cdx-1',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-001',
    message: '',
    attachments: [
      { kind: 'image', name: 'img1.png', mimeType: 'image/png', dataBase64: PNG_BYTES.toString('base64') },
      { kind: 'image', name: 'img2.jpg', mimeType: 'image/jpeg', dataBase64: JPEG_BYTES.toString('base64') },
      { kind: 'workspace_file', path: 'feature.js' },
    ],
    codexDeps: {
      binaryPath: fakeCodexExe,
    },
  });
  assert.equal(res.ok, true);

  // Wait briefly for fake codex child process to exit & write log
  for (let i = 0; i < 40 && !existsSync(codexLog); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(existsSync(codexLog), true, 'Fake Codex CLI must be spawned and exit');
  const spawnRecord = JSON.parse(readFileSync(codexLog, 'utf8').trim().split('\n')[0]);
  const iFlags = [];
  for (let i = 0; i < spawnRecord.args.length; i++) {
    if (spawnRecord.args[i] === '-i') iFlags.push(spawnRecord.args[i + 1]);
  }
  assert.equal(iFlags.length, 2);
  assert.ok(iFlags[0].includes('codex-runs') && iFlags[0].includes('attachments'));
  assert.ok(existsSync(iFlags[0]) && existsSync(iFlags[1]));
  const dashDashIdx = spawnRecord.args.indexOf('--');
  assert.ok(dashDashIdx > 0);
  assert.equal(spawnRecord.args[dashDashIdx + 1], '01955555-5555-7555-8555-555555555555');
  assert.equal(spawnRecord.args[dashDashIdx + 2], '-');
  assert.match(spawnRecord.stdinText, /\[Attached Workspace File: feature\.js\]/);

  // Worktree git status must have zero untracked attachment artifacts (except feature.js we created)
  const wtStatus = execFileSync('git', ['status', '--porcelain'], { cwd: wtDir, encoding: 'utf8' });
  assert.equal(wtStatus.trim(), '?? feature.js');

  // Events JSONL & getThreadMessages must preserve attachment metadata with zero dataBase64 & zero host absPath
  const eventsPath = join(env.stateDir, 'codex-runs', 'thr-cdx-1', 'events.jsonl');
  const eventsRaw = readFileSync(eventsPath, 'utf8');
  assert.equal(eventsRaw.includes(PNG_BYTES.toString('base64')), false);
  assert.equal(eventsRaw.includes(iFlags[0]), false);

  const msgs = await getThreadMessages({
    threadId: 'thr-cdx-1',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-001',
  });
  const userTurn = msgs.items.filter((it) => it.kind === 'user').at(-1);
  assert.ok(userTurn);
  assert.equal(userTurn.text, '');
  assert.equal(userTurn.attachments.length, 3);
  assert.equal(userTurn.attachments[0].kind, 'image');
  assert.ok(userTurn.attachments[0].mediaName);
  assert.equal(userTurn.attachments[2].kind, 'workspace_file');
  assert.equal(userTurn.attachments[2].path, 'feature.js');

  // Mark thread idle before archive and confirm archive removes worktree cleanly while preserving events.jsonl
  const regIdle = loadRegistry();
  regIdle.threads['thr-cdx-1'].runState = 'RUN_STATE_IDLE';
  regIdle.threads['thr-cdx-1'].bucket = 'waiting';
  if (regIdle.threads['thr-cdx-1'].codex) regIdle.threads['thr-cdx-1'].codex.pid = 0;
  saveRegistry(regIdle);
  rmSync(join(wtDir, 'feature.js'));
  await archiveThread('thr-cdx-1', {
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-001',
    removeWorktree: true,
    deleteBranch: true,
  });
  assert.equal(existsSync(wtDir), false);
  assert.equal(existsSync(eventsPath), true);
});

test('4. GET /api/workspace_files E2E route + worktree isolation + ignore filters + non-git fallback + workspace_file confinement', async (t) => {
  const env = createTempEnv(t, 'pt-attach-ws-');
  const repoDir = initGitRepo(join(env.tempRoot, 'repoA'));
  const repoB = initGitRepo(join(env.tempRoot, 'repoB'));
  const wtDir = join(env.tempRoot, 'wt-thr-001');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001', wtDir], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repoDir, stdio: 'ignore' });
    } catch {
      // Ignore cleanup errors
    }
  });

  // Main-only ignored dirs that must NEVER appear
  mkdirSync(join(repoDir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(repoDir, 'node_modules', 'pkg', 'index.js'), '// ignored\n', 'utf8');
  mkdirSync(join(repoDir, 'dist'), { recursive: true });
  writeFileSync(join(repoDir, 'dist', 'bundle.js'), '// ignored\n', 'utf8');
  mkdirSync(join(repoDir, 'build'), { recursive: true });
  writeFileSync(join(repoDir, 'build', 'app.js'), '// ignored\n', 'utf8');
  mkdirSync(join(repoDir, '.worktrees', 'other'), { recursive: true });
  writeFileSync(join(repoDir, '.worktrees', 'other', 'leak.js'), '// ignored\n', 'utf8');

  // Worktree-exclusive files (git diff against main repo + ignored subdirs inside worktree)
  mkdirSync(join(wtDir, 'src'), { recursive: true });
  writeFileSync(join(wtDir, 'src', 'wt-alpha.mjs'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(wtDir, 'src', 'wt-beta.mjs'), 'export const b = 2;\n', 'utf8');
  writeFileSync(join(wtDir, 'src', 'wt-gamma.mjs'), 'export const c = 3;\n', 'utf8');
  rmSync(join(wtDir, 'main-only.js'));
  mkdirSync(join(wtDir, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(wtDir, 'node_modules', 'dep', 'x.js'), '// ignored\n', 'utf8');

  // Worktree symlink/junction escaping outside worktree root
  const outsideSecretDir = join(env.tempRoot, 'outside-secret');
  mkdirSync(outsideSecretDir, { recursive: true });
  writeFileSync(join(outsideSecretDir, 'secret.txt'), 'TOP_SECRET\n', 'utf8');
  const junctionLink = join(wtDir, 'escape-link');
  symlinkSync(outsideSecretDir, junctionLink, process.platform === 'win32' ? 'junction' : 'dir');

  await registerActiveCoordinatorAndThread({
    repoDir,
    worktreePath: wtDir,
    threadId: 'thr-001',
    conversationId: 'conv-wt-001',
    coordinatorId: 'conv-coord-001',
    engine: 'antigravity',
  });
  await initCoordinator({ workspacePath: repoB, conversationId: 'conv-coord-b' });

  const nonGitDir = join(env.tempRoot, 'non-git-ws');
  mkdirSync(join(nonGitDir, 'lib'), { recursive: true });
  mkdirSync(join(nonGitDir, 'node_modules', 'foo'), { recursive: true });
  writeFileSync(join(nonGitDir, 'lib', 'helper.mjs'), 'export default 1;\n', 'utf8');
  writeFileSync(join(nonGitDir, 'node_modules', 'foo', 'skip.js'), '// skip\n', 'utf8');
  await initCoordinator({ workspacePath: nonGitDir, conversationId: 'conv-coord-nongit' });

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    codexHome: env.codexHome,
  });

  // 1. Worktree thread file listing: isolated from main-only.js, includes wt-*, excludes ignored dirs
  const wtList = await sidecar.request(
    `/api/workspace_files?threadId=thr-001&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-001`,
  );
  assert.equal(wtList.status, 200);
  assert.equal(wtList.json.ok, true);
  assert.equal(wtList.json.rootLabel, 'worktree');
  const paths = wtList.json.files.map((f) => f.path);
  assert.equal(paths.includes('src/wt-alpha.mjs'), true);
  assert.equal(paths.includes('main-only.js'), false, 'Worktree must NOT see files deleted in worktree / main-only');
  assert.equal(paths.some((p) => p.includes('node_modules') || p.includes('.git/') || p.includes('.worktrees') || p.includes('dist/') || p.includes('build/')), false);
  const alphaEntry = wtList.json.files.find((f) => f.path === 'src/wt-alpha.mjs');
  assert.deepEqual(alphaEntry, { path: 'src/wt-alpha.mjs', name: 'wt-alpha.mjs', dir: 'src', ext: 'mjs' });

  // 2. Query substring + limit clamping
  const filtered = await sidecar.request(
    `/api/workspace_files?threadId=thr-001&q=wt-&limit=2&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-001`,
  );
  assert.equal(filtered.json.ok, true);
  assert.equal(filtered.json.total, 3);
  assert.equal(filtered.json.truncated, true);
  assert.equal(filtered.json.files.length, 2);

  // 3. Cross-project fail-closed & empty scope
  const noScope = await sidecar.request('/api/workspace_files?threadId=thr-001');
  assert.equal(noScope.json.ok, false);
  assert.equal(noScope.json.statusCode, 403);
  assert.equal(noScope.json.errorCode, 'scope_required');

  const crossProj = await sidecar.request(
    `/api/workspace_files?threadId=thr-001&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-b`,
  );
  assert.equal(crossProj.json.ok, false);
  assert.equal(crossProj.json.statusCode, 403);
  assert.equal(crossProj.json.errorCode, 'forbidden_cross_project');

  // 4. Non-git workspace readdir fallback (initCoordinator creates .agents/rules/project-memory.md, node_modules excluded)
  const nonGitRes = await sidecar.request(
    `/api/workspace_files?workspace=${encodeURIComponent(nonGitDir)}&coordinatorId=conv-coord-nongit`,
  );
  assert.equal(nonGitRes.json.ok, true);
  assert.equal(nonGitRes.json.rootLabel, 'workspace');
  assert.deepEqual(
    nonGitRes.json.files.map((f) => f.path),
    ['.agents/rules/project-memory.md', 'lib/helper.mjs'],
  );

  // 5. Reject symlink escape, traversal, .git/config, and missing files in POST /api/thread_send
  for (const [badPath, expectedStatus, expectedCode] of [
    ['../outside-secret/secret.txt', 400, 'invalid_request'],
    ['.git/config', 400, 'invalid_request'],
    ['escape-link/secret.txt', 403, 'SYMLINK_ESCAPE'],
    ['does-not-exist.mjs', 404, 'ENOENT'],
  ]) {
    const rej = await sidecar.request('/api/thread_send', {
      method: 'POST',
      body: {
        threadId: 'thr-001',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-001',
        message: 'check file',
        attachments: [{ kind: 'workspace_file', path: badPath }],
      },
    });
    assert.equal(rej.json.ok, false, `Path "${badPath}" must fail`);
    assert.equal(rej.json.statusCode, expectedStatus, `Status for "${badPath}"`);
    assert.equal(rej.json.errorCode, expectedCode, `ErrorCode for "${badPath}"`);
  }

  // 6. Removed worktree must fail-closed with worktree_removed (never fall back to main repo)
  execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repoDir, stdio: 'ignore' });
  const removedWtList = await sidecar.request(
    `/api/workspace_files?threadId=thr-001&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-001`,
  );
  assert.equal(removedWtList.json.ok, false);
  assert.equal(removedWtList.json.statusCode, 400);
  assert.equal(removedWtList.json.errorCode, 'worktree_removed');

  const removedWtSend = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'thr-001',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-001',
      message: 'check main-only fallback blocked',
      attachments: [{ kind: 'workspace_file', path: 'main-only.js' }],
    },
  });
  assert.equal(removedWtSend.json.ok, false);
  assert.equal(removedWtSend.json.statusCode, 400);
  assert.equal(removedWtSend.json.errorCode, 'worktree_removed');

  // 7. Retired coordinator rejected with 403
  await initCoordinator({ workspacePath: repoB, conversationId: 'conv-coord-b-new' });
  const retiredRes = await sidecar.request(
    `/api/workspace_files?workspace=${encodeURIComponent(repoB)}&coordinatorId=conv-coord-b`,
  );
  assert.equal(retiredRes.json.ok, false);
  assert.equal(retiredRes.json.statusCode, 403);
  assert.equal(retiredRes.json.errorCode, 'coordinator_retired');
});

test('5. GET /api/thread_media security: Antigravity + Codex binary serving, magic MIME override, nosniff/Cache-Control, traversal/symlink/cross-project/non-image 403', async (t) => {
  const env = createTempEnv(t, 'pt-attach-media-');
  const repoA = initGitRepo(join(env.tempRoot, 'repoA'));
  const repoB = initGitRepo(join(env.tempRoot, 'repoB'));

  await registerActiveCoordinatorAndThread({
    repoDir: repoA,
    threadId: 'thr-001',
    conversationId: 'conv-ag-media',
    coordinatorId: 'conv-coord-a',
    engine: 'antigravity',
  });
  const reg = loadRegistry();
  reg.threads['thr-002'] = {
    threadId: 'thr-002',
    localSeq: 2,
    localId: 'thr-002',
    conversationId: 'conv-cdx-media',
    coordinatorId: 'conv-coord-a',
    workspaceKey: normalizeKey(repoA),
    workspacePath: repoA,
    repoRoot: repoA,
    title: 'Codex media thread',
    engine: 'codex',
    codex: { sessionId: '01955555-5555-7555-8555-555555555555' },
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  };
  saveRegistry(reg);
  await initCoordinator({ workspacePath: repoB, conversationId: 'conv-coord-b' });

  // Antigravity media dir (real PNG bytes stored under .jpg extension just like Antigravity LS does!)
  const agUploadDir = join(env.appDataDir, 'brain', 'conv-ag-media', '.user_uploaded');
  mkdirSync(agUploadDir, { recursive: true });
  writeFileSync(join(agUploadDir, 'media_1700000_abcd.jpg'), PNG_BYTES);
  writeFileSync(join(agUploadDir, 'payload.html'), '<html><script>alert(1)</script></html>', 'utf8');
  writeFileSync(join(agUploadDir, '.secret.png'), PNG_BYTES);

  // Symlink/junction dir inside .user_uploaded escaping out
  const extDir = join(env.tempRoot, 'external-dir');
  mkdirSync(extDir, { recursive: true });
  writeFileSync(join(extDir, 'leak.png'), PNG_BYTES);
  symlinkSync(extDir, join(env.appDataDir, 'brain', 'conv-ag-media', '.user_uploaded_escape'), process.platform === 'win32' ? 'junction' : 'dir');

  // Codex media dir
  const cdxAttachDir = join(env.stateDir, 'codex-runs', 'thr-002', 'attachments');
  mkdirSync(cdxAttachDir, { recursive: true });
  writeFileSync(join(cdxAttachDir, 'turn-1-0-deadbeef.webp'), WEBP_BYTES);

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    codexHome: env.codexHome,
  });

  // 1. Antigravity valid PNG (filename ends in .jpg, magic is PNG -> Content-Type MUST be image/png!)
  const agRes = await sidecar.request(
    `/api/thread_media?threadId=thr-001&name=media_1700000_abcd.jpg&workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(agRes.status, 200);
  assert.equal(agRes.headers.get('content-type'), 'image/png');
  assert.equal(agRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(agRes.headers.get('cache-control'), 'private, max-age=300');
  assert.deepEqual(agRes.body, PNG_BYTES);

  // 2. Codex valid WEBP
  const cdxRes = await sidecar.request(
    `/api/thread_media?threadId=thr-002&name=turn-1-0-deadbeef.webp&workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(cdxRes.status, 200);
  assert.equal(cdxRes.headers.get('content-type'), 'image/webp');
  assert.equal(cdxRes.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(cdxRes.body, WEBP_BYTES);

  // 3. Reject HTML/non-image content with 403 media_type_forbidden
  const htmlRes = await sidecar.request(
    `/api/thread_media?threadId=thr-001&name=payload.html&workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(htmlRes.status, 403);
  assert.equal(htmlRes.json.errorCode, 'media_type_forbidden');

  // 4. Reject traversal, hidden dotfile, missing file, cross-project caller
  const dotRes = await sidecar.request(
    `/api/thread_media?threadId=thr-001&name=.secret.png&workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(dotRes.status, 400);

  const travRes = await sidecar.request(
    `/api/thread_media?threadId=thr-001&name=${encodeURIComponent('../.user_uploaded_escape/leak.png')}&workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(travRes.status, 400);

  const missingRes = await sidecar.request(
    `/api/thread_media?threadId=thr-001&name=missing.png&workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(missingRes.status, 404);

  const crossRes = await sidecar.request(
    `/api/thread_media?threadId=thr-001&name=media_1700000_abcd.jpg&workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-b`,
  );
  assert.equal(crossRes.status, 403);
  assert.equal(crossRes.json.errorCode, 'forbidden_cross_project');

  // 5. Reject symlinked .user_uploaded folder directly
  const regSymlink = loadRegistry();
  regSymlink.threads['thr-sym'] = {
    ...regSymlink.threads['thr-001'],
    threadId: 'thr-sym',
    localSeq: 3,
    localId: 'thr-sym',
    conversationId: 'conv-sym-test',
  };
  saveRegistry(regSymlink);
  mkdirSync(join(env.appDataDir, 'brain', 'conv-sym-test'), { recursive: true });
  symlinkSync(
    extDir,
    join(env.appDataDir, 'brain', 'conv-sym-test', '.user_uploaded'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const symRes = await sidecar.request(
    `/api/thread_media?threadId=thr-sym&name=leak.png&workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`,
  );
  assert.equal(symRes.status, 403);
  assert.equal(symRes.json.errorCode, 'SYMLINK_ESCAPE');
});

test('6. Transcript USER_INPUT.media & external Codex input_image parsing + pending dedup + sidecar capabilities(32) & static hygiene', async (t) => {
  const env = createTempEnv(t, 'pt-attach-parse-');
  const repoDir = initGitRepo(join(env.tempRoot, 'repo'));
  await registerActiveCoordinatorAndThread({
    repoDir,
    threadId: 'thr-001',
    conversationId: 'conv-tx-001',
    coordinatorId: 'conv-coord-001',
    engine: 'antigravity',
  });

  // (a) Antigravity transcript.jsonl with USER_INPUT.media (both image-only placeholder turn and workspace_file + image turn)
  const txDir = join(env.appDataDir, 'brain', 'conv-tx-001', '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  writeFileSync(
    join(txDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: 0,
        status: 'DONE',
        created_at: '2026-12-03T10:01:00.000Z',
        userInput: {
          items: [{ text: 'Please inspect the attached media.' }],
          media: [
            {
              mime_type: 'image/png',
              uri: 'C:/Users/demo/.gemini/antigravity/brain/conv-tx-001/.user_uploaded/media_100_aa11.jpg',
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        status: 'DONE',
        created_at: '2026-12-03T10:01:05.000Z',
        plannerResponse: { response: 'Inspected image.' },
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: 2,
        status: 'DONE',
        created_at: '2026-12-03T10:02:00.000Z',
        userInput: {
          items: [{ text: '[Attached Workspace File: src/app.js] (Please read this file inside the current workspace/worktree.)\n\nFix bug' }],
          media: [
            {
              mime_type: 'image/webp',
              uri: '/home/u/.gemini/antigravity/brain/conv-tx-001/.user_uploaded/media_200_bb22.webp',
            },
          ],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Pending messages that match turn 0 (with local filename before LS renamed it!)
  const pendingMsgs = [
    {
      id: 'pending-0',
      text: '',
      createdAt: '2026-12-03T10:00:59.000Z',
      attachments: [{ kind: 'image', name: 'clipboard-shot.png', mimeType: 'image/png', isImage: true }],
    },
  ];
  const parsed = parseThreadTranscript('conv-tx-001', pendingMsgs);
  const userItems = parsed.items.filter((it) => it.kind === 'user');
  assert.equal(userItems.length, 2, 'Pending image-only message must deduplicate against LS USER_INPUT.media');
  assert.equal(userItems[0].text, '', 'Synthetic placeholder must be stripped on pure-media turn');
  assert.equal(userItems[0].attachments.length, 1);
  assert.equal(userItems[0].attachments[0].mediaName, 'media_100_aa11.jpg');
  assert.equal(userItems[0].attachments[0].isImage, true);
  assert.equal(userItems[1].text, 'Fix bug');
  assert.deepEqual(
    userItems[1].attachments.map((a) => ({ kind: a.kind, path: a.path, mediaName: a.mediaName })),
    [
      { kind: 'image', path: undefined, mediaName: 'media_200_bb22.webp' },
      { kind: 'workspace_file', path: 'src/app.js', mediaName: undefined },
    ],
  );

  // Dedup key parity check
  assert.equal(
    buildUserMessageDedupKey('', [], [{ kind: 'image', name: 'local.png', mimeType: 'image/png' }]),
    buildUserMessageDedupKey('', [], [{ kind: 'image', name: 'media_999.jpg', mimeType: 'image/jpeg', mediaName: 'media_999.jpg' }]),
  );

  // (b) External Codex session rollout parser (input_image + event_msg images + dedup)
  const extTurns = reduceExternalCodexRollout([
    {
      timestamp: '2026-12-03T10:05:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'data:image/png;base64,' + PNG_BYTES.toString('base64') },
        ],
      },
    },
    {
      timestamp: '2026-12-03T10:05:00.100Z',
      type: 'event_msg',
      payload: {
        type: 'user_message',
        message: '',
        images: ['C:/Users/demo/Desktop/screenshot.png'],
      },
    },
  ]);
  const extUserMsgs = extTurns.items.filter((it) => it.kind === 'user');
  assert.equal(extUserMsgs.length, 1);
  assert.equal(extUserMsgs[0].attachments.length, 1);
  assert.equal(extUserMsgs[0].attachments[0].kind, 'image');
  assert.equal(extUserMsgs[0].attachments[0].isImage, true);
  assert.equal(extUserMsgs[0].attachments[0].readOnly, true);

  // (c) Sidecar capability #32 + 12MB raw guard + strict static hygiene checks
  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    codexHome: env.codexHome,
  });
  const stateRes = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-001`,
  );
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json.serverInfo.apiRevision, 26);
  assert.equal(stateRes.json.serverInfo.capabilities.length, 36);
  assert.equal(stateRes.json.serverInfo.capabilities.includes('thread_attachments'), true);

  const bigStr = JSON.stringify([
    { kind: 'image', name: 'big.png', mimeType: 'image/png', dataBase64: 'A'.repeat(12 * 1024 * 1024 + 64) },
  ]);
  const over12Mb = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'thr-001',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-001',
      message: '',
      attachments: bigStr,
    },
  });
  assert.equal(over12Mb.json.ok, false);
  assert.equal(over12Mb.json.statusCode, 400);
  assert.equal(over12Mb.json.errorCode, 'attachment_limit_exceeded');

  // Static hygiene: LF-only, zero U+00B7, no execFileSync in main.mjs, no child_process in codex-external-sessions.mjs
  const touchedFiles = [
    'lib/ls-client.mjs',
    'lib/transcript.mjs',
    'lib/store.mjs',
    'lib/engines/codex-client.mjs',
    'lib/engines/codex-engine.mjs',
    'lib/engines/codex-events.mjs',
    'lib/engines/codex-external-sessions.mjs',
    'sidecars/threads/main.mjs',
    'tests/thread-attachments.test.mjs',
  ];
  for (const rel of touchedFiles) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use strict LF line endings`);
    if (rel !== 'tests/thread-attachments.test.mjs') {
      assert.equal(text.includes('\u00B7'), false, `${rel} must not contain U+00B7 middle dot`);
    }
  }
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  assert.equal(mainSrc.includes('execFileSync'), false);
  const extSrc = readFileSync(join(REPO_ROOT, 'lib/engines/codex-external-sessions.mjs'), 'utf8');
  assert.equal(/['"](?:node:)?child_process['"]/.test(extSrc), false);
});

test('7. Review fixes regressions: [P1-1] order-independent mixed dedup, [P1-2] ftyp whitelist, [P1-3] Codex getCodexRunDir media, [P2-3] Git 120000 symlink filter, [P2-4] mid-stage & pre-spawn rollback', async (t) => {
  const env = createTempEnv(t, 'pt-attach-review-');
  const repoDir = initGitRepo(join(env.tempRoot, 'repo'));

  // [P1-1] Unit dedup parity regardless of attachment order + workspace_file deduplication
  assert.equal(
    buildUserMessageDedupKey('hi', [], [
      { kind: 'workspace_file', path: 'src/a.js' },
      { kind: 'image', name: 'local.png', mimeType: 'image/png' },
      { kind: 'workspace_file', path: 'src/a.js' },
    ]),
    buildUserMessageDedupKey('hi', [], [
      { kind: 'image', mediaName: 'media_99_ab.jpg', mimeType: 'image/jpeg' },
      { kind: 'workspace_file', path: 'src/a.js' },
    ]),
  );

  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
  const dedupValidated = validateThreadAttachments(
    [
      { kind: 'workspace_file', path: 'src/a.js' },
      { kind: 'workspace_file', path: './src/a.js' },
      { kind: 'image', name: 'shot.png', mimeType: 'image/png', dataBase64: PNG_BYTES.toString('base64') },
    ],
    {
      engine: 'antigravity',
      modelInfo: { id: 'm1', supportsImages: true, supportedMimeTypes: ['image/png'] },
      resolveWorkspaceFileFn: (p) => ({
        relPath: p.replace(/^\.\//, ''),
        absPath: join(repoDir, p),
        byteSize: 20,
      }),
    },
  );
  assert.equal(dedupValidated.workspaceFiles.length, 1);
  assert.equal(dedupValidated.metadata.length, 2);

  // [P1-1] E2E Antigravity sendThreadMessage with workspace_file BEFORE image -> single user bubble after transcript sync
  const mockLs = await startMockLsServer(t, {
    models: [
      {
        model: 'MODEL_MIXED',
        label: 'Mixed Model',
        modelOrAlias: { model: 'MODEL_MIXED' },
        supportsImages: true,
        supportedMimeTypes: ['image/png', 'image/heic', 'image/heif'],
        isDefault: true,
      },
    ],
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = mockLs.baseUrl;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-rev';
  resetLsEndpointCache();
  resetModelConfigCache();

  await registerActiveCoordinatorAndThread({
    repoDir,
    threadId: 'thr-p11',
    conversationId: 'conv-p11',
    coordinatorId: 'conv-coord-rev',
    engine: 'antigravity',
    modelEnum: 'MODEL_MIXED',
  });

  const mixedSend = await sendThreadMessage({
    threadId: 'thr-p11',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-rev',
    message: 'mixed order check',
    attachments: [
      { kind: 'workspace_file', path: 'README.md' },
      { kind: 'image', name: 'ui.png', mimeType: 'image/png', dataBase64: PNG_BYTES.toString('base64') },
    ],
  });
  assert.equal(mixedSend.ok, true);

  const txDir = join(env.appDataDir, 'brain', 'conv-p11', '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  writeFileSync(
    join(txDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: 0,
        status: 'DONE',
        created_at: new Date().toISOString(),
        userInput: {
          items: [
            {
              text: '[Attached Workspace File: README.md] (Please read this file inside the current workspace/worktree.)\n\nmixed order check',
            },
          ],
          media: [
            {
              mime_type: 'image/jpeg',
              uri: 'C:/Users/demo/.gemini/antigravity/brain/conv-p11/.user_uploaded/media_1_ab.jpg',
            },
          ],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  const p11Msgs = await getThreadMessages({
    threadId: 'thr-p11',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-rev',
  });
  const p11UserItems = p11Msgs.items.filter((it) => it.kind === 'user');
  assert.equal(p11UserItems.length, 1, 'Mixed attachment order must deduplicate with zero double bubble');
  assert.equal(p11UserItems[0].text, 'mixed order check');
  assert.equal(p11UserItems[0].attachments.length, 2);

  // [P1-2] Strict ftyp whitelist vs unknown ftyp brands (mp4a, XXXX)
  const makeFtyp = (brand) =>
    Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from(`ftyp${brand}`, 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
    ]);
  const heixBytes = makeFtyp('heix');
  const mif1Bytes = makeFtyp('mif1');
  const mp4aBytes = makeFtyp('mp4a');
  const dashBytes = makeFtyp('dash');
  const xxxxBytes = makeFtyp('XXXX');
  assert.equal(detectAttachmentMagicMime(heixBytes), 'image/heic');
  assert.equal(detectAttachmentMagicMime(mif1Bytes), 'image/heif');
  assert.equal(detectAttachmentMagicMime(mp4aBytes), null);
  assert.equal(detectAttachmentMagicMime(dashBytes), null);
  assert.equal(detectAttachmentMagicMime(xxxxBytes), null);

  for (const [label, badBytes] of [
    ['mp4a', mp4aBytes],
    ['XXXX', xxxxBytes],
  ]) {
    assert.throws(
      () =>
        validateThreadAttachments(
          [
            {
              kind: 'image',
              name: `${label}.heic`,
              mimeType: 'image/heic',
              dataBase64: badBytes.toString('base64'),
            },
          ],
          {
            engine: 'antigravity',
            modelInfo: { id: 'm1', supportsImages: true, supportedMimeTypes: ['image/heic', 'image/heif'] },
          },
        ),
      (err) => err?.code === 'invalid_attachment_magic' && err?.statusCode === 400,
    );
  }

  const agUploadDirP11 = join(env.appDataDir, 'brain', 'conv-p11', '.user_uploaded');
  mkdirSync(agUploadDirP11, { recursive: true });
  writeFileSync(join(agUploadDirP11, 'ok_mif1.heif'), mif1Bytes);
  writeFileSync(join(agUploadDirP11, 'bad_mp4a.heic'), mp4aBytes);
  writeFileSync(join(agUploadDirP11, 'bad_xxxx.heic'), xxxxBytes);

  // [P1-3] Codex getCodexRunDir media alignment (codex: prefix, custom runDir, out-of-bounds runDir)
  const prefixedRunDir = join(env.stateDir, 'codex-runs', 'thr-prefixed', 'attachments');
  mkdirSync(prefixedRunDir, { recursive: true });
  writeFileSync(join(prefixedRunDir, 'turn-1-0-prefixed.png'), PNG_BYTES);

  const customRunDir = join(env.stateDir, 'codex-runs', 'custom-run-abc', 'attachments');
  mkdirSync(customRunDir, { recursive: true });
  writeFileSync(join(customRunDir, 'turn-2-0-custom.webp'), WEBP_BYTES);

  const outsideRunDir = join(env.stateDir, 'outside-runs', 'attachments');
  mkdirSync(outsideRunDir, { recursive: true });
  writeFileSync(join(outsideRunDir, 'escape.png'), PNG_BYTES);

  const regP13 = loadRegistry();
  const wsKeyRepo = normalizeKey(repoDir);
  regP13.threads['codex:thr-prefixed'] = {
    threadId: 'codex:thr-prefixed',
    localSeq: 10,
    localId: 'thr-010',
    conversationId: 'conv-cdx-prefixed',
    coordinatorId: 'conv-coord-rev',
    workspaceKey: wsKeyRepo,
    workspacePath: repoDir,
    repoRoot: repoDir,
    engine: 'codex',
    codex: { sessionId: '01955555-5555-7555-8555-555555555555' },
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  };
  regP13.threads['thr-custom-dir'] = {
    threadId: 'thr-custom-dir',
    localSeq: 11,
    localId: 'thr-011',
    conversationId: 'conv-cdx-custom',
    coordinatorId: 'conv-coord-rev',
    workspaceKey: wsKeyRepo,
    workspacePath: repoDir,
    repoRoot: repoDir,
    engine: 'codex',
    codex: {
      sessionId: '01955555-5555-7555-8555-555555555556',
      runDir: join(env.stateDir, 'codex-runs', 'custom-run-abc'),
    },
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  };
  regP13.threads['thr-escape-dir'] = {
    threadId: 'thr-escape-dir',
    localSeq: 12,
    localId: 'thr-012',
    conversationId: 'conv-cdx-escape',
    coordinatorId: 'conv-coord-rev',
    workspaceKey: wsKeyRepo,
    workspacePath: repoDir,
    repoRoot: repoDir,
    engine: 'codex',
    codex: {
      sessionId: '01955555-5555-7555-8555-555555555557',
      runDir: join(env.stateDir, 'outside-runs'),
    },
    runState: 'RUN_STATE_IDLE',
    bucket: 'waiting',
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  };
  saveRegistry(regP13);

  // [P2-3] Tracked Git symlink (mode 120000) in repo must be filtered from /api/workspace_files
  const blobSha = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repoDir,
    input: '../secret.txt',
    encoding: 'utf8',
  }).trim();
  execFileSync(
    'git',
    ['update-index', '--add', '--cacheinfo', `120000,${blobSha},sym-link.txt`],
    { cwd: repoDir, stdio: 'ignore' },
  );
  // Keep working tree entry present so it is NOT filtered as --deleted, strictly testing mode 120000 filter
  writeFileSync(join(repoDir, 'sym-link.txt'), '../secret.txt', 'utf8');
  execFileSync('git', ['commit', '-m', 'add git 120000 symlink'], { cwd: repoDir, stdio: 'ignore' });
  resetWorkspaceFilesCache();

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    codexHome: env.codexHome,
    lsAddress: mockLs.baseUrl,
  });

  // [P1-2] HTTP /api/thread_media checks
  const okMif1Res = await sidecar.request(
    `/api/thread_media?threadId=thr-p11&name=ok_mif1.heif&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-rev`,
  );
  assert.equal(okMif1Res.status, 200);
  assert.equal(okMif1Res.headers.get('content-type'), 'image/heif');

  for (const badMediaName of ['bad_mp4a.heic', 'bad_xxxx.heic']) {
    const rejRes = await sidecar.request(
      `/api/thread_media?threadId=thr-p11&name=${encodeURIComponent(badMediaName)}&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-rev`,
    );
    assert.equal(rejRes.status, 403);
    assert.equal(rejRes.json.errorCode, 'media_type_forbidden');
  }

  // [P1-3] HTTP /api/thread_media Codex runDir alignment checks
  const cdxPrefixedRes = await sidecar.request(
    `/api/thread_media?threadId=${encodeURIComponent('codex:thr-prefixed')}&name=turn-1-0-prefixed.png&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-rev`,
  );
  assert.equal(cdxPrefixedRes.status, 200);
  assert.equal(cdxPrefixedRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(cdxPrefixedRes.body, PNG_BYTES);

  const cdxCustomRes = await sidecar.request(
    `/api/thread_media?threadId=thr-custom-dir&name=turn-2-0-custom.webp&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-rev`,
  );
  assert.equal(cdxCustomRes.status, 200);
  assert.equal(cdxCustomRes.headers.get('content-type'), 'image/webp');
  assert.deepEqual(cdxCustomRes.body, WEBP_BYTES);

  const cdxEscapeRes = await sidecar.request(
    `/api/thread_media?threadId=thr-escape-dir&name=escape.png&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-rev`,
  );
  assert.equal(cdxEscapeRes.status, 403);
  assert.equal(cdxEscapeRes.json.errorCode, 'SYMLINK_ESCAPE');

  // [P2-3] HTTP /api/workspace_files omits mode 120000 Git symlink
  const wsRes = await sidecar.request(
    `/api/workspace_files?refresh=1&workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-rev`,
  );
  assert.equal(wsRes.status, 200);
  assert.equal(wsRes.json.ok, true);
  const wsPaths = wsRes.json.files.map((f) => f.path);
  assert.equal(wsPaths.includes('README.md'), true);
  assert.equal(wsPaths.includes('sym-link.txt'), false, 'Mode 120000 Git symlink must be filtered out');

  // [P2-4] Codex mid-stage failure & post-stage / pre-spawn failure cleanup with zero leaked files
  const wtCdx = join(env.tempRoot, 'wt-p24');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-p24', wtCdx], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtCdx], { cwd: repoDir, stdio: 'ignore' });
    } catch {
      // Ignore cleanup errors
    }
  });
  const fakeCodexExe = createFakeCodexCli(join(env.tempRoot, 'p24-bin'), join(env.tempRoot, 'p24.log'));
  await registerActiveCoordinatorAndThread({
    repoDir,
    worktreePath: wtCdx,
    threadId: 'thr-p24',
    conversationId: 'conv-p24',
    coordinatorId: 'conv-coord-rev',
    engine: 'codex',
    sessionId: '01955555-5555-7555-8555-555555555599',
    binaryPath: fakeCodexExe,
  });

  // Case A: writeFile fails on 2nd image inside stageCodexAttachmentsForTurn -> 1st image must be unlinked
  let writeCallCount = 0;
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-p24',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-rev',
        message: 'mid-stage fail',
        attachments: [
          { kind: 'image', name: 'first.png', mimeType: 'image/png', dataBase64: PNG_BYTES.toString('base64') },
          { kind: 'image', name: 'second.jpg', mimeType: 'image/jpeg', dataBase64: JPEG_BYTES.toString('base64') },
        ],
        codexDeps: {
          binaryPath: fakeCodexExe,
          writeFile: (filePath, buf, opts) => {
            writeCallCount += 1;
            if (writeCallCount === 2) {
              throw new Error('ENOSPC: no space left on device');
            }
            return writeFileSync(filePath, buf, opts);
          },
        },
      }),
    /ENOSPC/,
  );
  const p24AttachDir = join(env.stateDir, 'codex-runs', 'thr-p24', 'attachments');
  assert.equal(
    existsSync(p24AttachDir) ? readdirSync(p24AttachDir).length : 0,
    0,
    'First staged image must be rolled back when 2nd writeFile fails',
  );

  // Case B: failure between stageCodexAttachmentsForTurn and spawnTurnFn (appendCodexHostEvent throws) -> all staged images must be unlinked
  let spawnWasCalled = false;
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-p24',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-rev',
        message: 'pre-spawn fail',
        attachments: [
          { kind: 'image', name: 'one.png', mimeType: 'image/png', dataBase64: PNG_BYTES.toString('base64') },
          { kind: 'image', name: 'two.jpg', mimeType: 'image/jpeg', dataBase64: JPEG_BYTES.toString('base64') },
        ],
        codexDeps: {
          binaryPath: fakeCodexExe,
          appendCodexHostEvent: () => {
            throw new Error('EIO: events write failed');
          },
          spawnCodexTurn: () => {
            spawnWasCalled = true;
            throw new Error('should not reach spawnCodexTurn');
          },
        },
      }),
    /EIO: events write failed/,
  );
  assert.equal(spawnWasCalled, false);
  assert.equal(
    existsSync(p24AttachDir) ? readdirSync(p24AttachDir).length : 0,
    0,
    'All staged images must be rolled back when error occurs between staging and spawnTurnFn',
  );
});
