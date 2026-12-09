import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { closeStoreDb, openStoreDb } from '../lib/db.mjs';
import {
  buildSendUserCascadeMessagePayload,
  buildUserMessageDedupKey,
  deriveTextAndQuotesFromSegments,
  formatQuotesAsMarkdown,
  formatSegmentsAsMarkdown,
  isTextBlockRejectionError,
  MESSAGE_QUOTE_MAX_ITEM_CHARS,
  MESSAGE_QUOTE_MAX_ITEMS,
  MESSAGE_QUOTE_MAX_TOTAL_CHARS,
  MESSAGE_SEGMENT_MAX_ITEMS,
  normalizeMessageQuotes,
  normalizeMessageSegments,
  resetLsEndpointCache,
  resetModelConfigCache,
  sendUserCascadeMessage,
  validateMessageSegmentsInput,
  WORKER_UPDATE_STEPS_AGENT_SPEC,
} from '../lib/ls-client.mjs';
import {
  extractUserMessageWithQuotes,
  extractTranscriptDuration,
  parseThreadTranscript,
  resetTranscriptCaches,
} from '../lib/transcript.mjs';
import { parseCodexThreadTimeline, resetCodexEventsCache } from '../lib/engines/codex-events.mjs';
import { resetSlashCatalogCache } from '../lib/slash-commands.mjs';
import {
  executeTaskAction,
  getThreadMessages,
  initCoordinator,
  loadRegistry,
  manageTasks,
  normalizeKey,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
} from '../lib/store.mjs';
import { THREAD_PURPOSE_TASK_DOSSIER_REFRESH } from '../lib/tasks.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');

function createTempEnv(t, prefix = 'pt-quotes-') {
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
  resetSlashCatalogCache();

  const preCleanups = [];
  t.after(async () => {
    for (const fn of preCleanups) {
      try {
        await fn();
      } catch {
        // Best-effort deterministic cleanup before temp dir removal
      }
    }
    try {
      closeStoreDb();
    } catch {
      // Ignore close errors
    }
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetCodexEventsCache();
    resetSlashCatalogCache();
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
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function writeTranscriptLogs(appDataDir, convId, steps, fullSteps = null) {
  const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'transcript.jsonl'),
    `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`,
    'utf8',
  );
  if (Array.isArray(fullSteps)) {
    writeFileSync(
      join(dir, 'transcript_full.jsonl'),
      `${fullSteps.map((s) => JSON.stringify(s)).join('\n')}\n`,
      'utf8',
    );
  }
}

function writeMockAgentApi(tempRoot, logFile) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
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

function writeMockCodexCli(tempRoot, logFile) {
  const jsFile = join(tempRoot, 'mock-codex-quotes.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.173.0\\n');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  process.stderr.write('Logged in using ChatGPT\\n');
  process.exit(0);
}
if (argv[0] === 'models') {
  process.stdout.write(JSON.stringify({ models: [{ slug: 'gpt-5.4', displayName: 'GPT-5.4', defaultReasoningLevel: 'medium', contextWindow: 256000 }] }) + '\\n');
  process.exit(0);
}
let promptText = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) promptText += chunk;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv, promptText }) + '\\n', 'utf8');
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '019cf888-1111-7222-8333-abcdef123456' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'Codex acknowledged quotes.' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 15 } }) + '\\n');
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'mock-codex-quotes.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, 'mock-codex-quotes.sh');
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  chmodSync(shFile, 0o755);
  return shFile;
}

function startMockLsServer(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = {};
    }
    requests.push({ method: req.method, url: req.url, body });
    res.setHeader('Content-Type', 'application/json');
    handler(req, res, body);
  });
  return new Promise((resolveFn, rejectFn) => {
    server.on('error', rejectFn);
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      process.env.ANTIGRAVITY_LS_ADDRESS = address;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-quotes-test';
      resetLsEndpointCache();
      t.after(() => {
        try {
          server.closeAllConnections?.();
          server.close();
        } catch {
          // ignore
        }
      });
      resolveFn({ address, requests });
    });
  });
}

async function startSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, codexHome, lsAddress, agentApiExe = '' } = {},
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
        ANTIGRAVITY_CSRF_TOKEN: lsAddress ? 'csrf-quotes-test' : '',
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
              body: JSON.stringify(body),
            }
          : {}),
      });
      const json = await res.json();
      return { status: res.status, json };
    },
  };
}

test('1. normalizeMessageQuotes & formatQuotesAsMarkdown: filtering, CRLF normalization, 6000/20/24000 caps, dedup, label sanitization, and markdown formatting', () => {
  assert.equal(MESSAGE_QUOTE_MAX_ITEMS, 20);
  assert.equal(MESSAGE_QUOTE_MAX_ITEM_CHARS, 6000);
  assert.equal(MESSAGE_QUOTE_MAX_TOTAL_CHARS, 24000);
  assert.equal(MESSAGE_SEGMENT_MAX_ITEMS, 64);
  assert.deepEqual(normalizeMessageQuotes(null), []);
  assert.deepEqual(normalizeMessageQuotes('not-an-array'), []);
  assert.deepEqual(
    normalizeMessageQuotes([
      null,
      'str',
      { text: '' },
      { text: '   \r\n\t  ' },
      { content: '  indented\r\nline2', label: 'Code\n]Line\x07\u00b7Name' },
      { text: '  indented\nline2', label: 'Dup' },
    ]),
    [{ label: 'Code LineName', text: '  indented\nline2' }],
  );

  // Label cap 40 chars + illegal-only label falls back to 'Quote'
  const longLabel = 'L'.repeat(55);
  const labelRes = normalizeMessageQuotes([
    { text: 'q1', label: longLabel },
    { text: 'q2', label: ']\r\n\u00b7\x1b' },
  ]);
  assert.equal(labelRes[0].label, 'L'.repeat(40));
  assert.equal(labelRes[1].label, 'Quote');

  // Single item truncation at 6000 chars + surrogate-safe truncation
  const highSurrogateBoundary = `${'x'.repeat(5999)}\uD83D\uDE00tail`;
  const truncSingle = normalizeMessageQuotes([{ text: highSurrogateBoundary }]);
  assert.equal(truncSingle[0].text.length, 5999);
  assert.equal(truncSingle[0].text, 'x'.repeat(5999));

  // Deduplication after 6000-char truncation
  const samePrefixA = `${'y'.repeat(6000)}AAA`;
  const samePrefixB = `${'y'.repeat(6000)}BBB`;
  const dedupTrunc = normalizeMessageQuotes([{ text: samePrefixA }, { text: samePrefixB }]);
  assert.equal(dedupTrunc.length, 1);

  // More than 5 items (e.g. 12 and 20) are preserved; 21st item is capped at 20
  const twentyOneItems = Array.from({ length: 21 }, (_, i) => ({
    text: `item-${i}`,
    label: `Q${i}`,
  }));
  const eightRes = normalizeMessageQuotes(twentyOneItems.slice(0, 8));
  assert.equal(eightRes.length, 8);
  const twentyRes = normalizeMessageQuotes(twentyOneItems);
  assert.equal(twentyRes.length, 20);
  assert.deepEqual(
    twentyRes.map((q) => q.text),
    Array.from({ length: 20 }, (_, i) => `item-${i}`),
  );

  // Total 24000-char cap truncates the last fitting item safely
  const fiveBig = [
    { text: 'a'.repeat(6000), label: 'A' },
    { text: 'b'.repeat(6000), label: 'B' },
    { text: 'c'.repeat(6000), label: 'C' },
    { text: 'd'.repeat(5000), label: 'D' },
    { text: 'e'.repeat(2000), label: 'E' },
    { text: 'f'.repeat(100), label: 'F' },
  ];
  const capped = normalizeMessageQuotes(fiveBig);
  assert.equal(capped.length, 5);
  assert.equal(capped[0].text.length, 6000);
  assert.equal(capped[1].text.length, 6000);
  assert.equal(capped[2].text.length, 6000);
  assert.equal(capped[3].text.length, 5000);
  assert.equal(capped[4].text.length, 1000);
  assert.equal(
    capped.reduce((sum, q) => sum + q.text.length, 0),
    24000,
  );

  // formatQuotesAsMarkdown: blank line as '>', multi-quote spacing, pure quote empty followUp
  const md1 = formatQuotesAsMarkdown(
    [{ text: 'line1\r\n\r\nline3' }, { text: 'second' }],
    'Please review',
  );
  assert.equal(md1, '> line1\n>\n> line3\n\n> second\n\nPlease review');

  const mdPure = formatQuotesAsMarkdown([{ text: 'only\nquote' }], '   ');
  assert.equal(mdPure, '> only\n> quote');

  assert.equal(formatQuotesAsMarkdown([], '  just text  '), 'just text');
});

test('2. buildSendUserCascadeMessagePayload & sendUserCascadeMessage: native textBlock, pure quote, slashCommand coexistence, and strict single fail-open', async (t) => {
  createTempEnv(t, 'pt-ls-quotes-');

  // Empty text + empty quotes rejects
  assert.throws(() => buildSendUserCascadeMessagePayload('conv-1', '   ', { quotes: [] }));

  // Positional & object signature with single/multi quotes, pure quote, and slashCommand
  const singlePayload = buildSendUserCascadeMessagePayload('conv-1', 'Explain this', {
    quotes: [{ text: 'const a = 1;', label: 'Snippet' }],
  });
  assert.deepEqual(singlePayload, {
    cascadeId: 'conv-1',
    items: [
      { item: { textBlock: { content: 'const a = 1;', label: 'Snippet' } } },
      { text: ' Explain this' },
    ],
  });

  const pureQuotePayload = buildSendUserCascadeMessagePayload({
    cascadeId: 'conv-1',
    text: '',
    quotes: [{ text: 'first' }, { content: 'second', label: 'Ctx' }],
  });
  assert.deepEqual(pureQuotePayload, {
    cascadeId: 'conv-1',
    items: [
      { item: { textBlock: { content: 'first', label: 'Quote' } } },
      { item: { textBlock: { content: 'second', label: 'Ctx' } } },
    ],
  });

  const withSlashPayload = buildSendUserCascadeMessagePayload('conv-1', 'run check', {
    quotes: [{ text: 'line 42', label: 'Quote' }],
    slashCommand: { name: 'goal' },
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.deepEqual(withSlashPayload.items, [
    { item: { textBlock: { content: 'line 42', label: 'Quote' } } },
    { text: ' ' },
    { item: { slashCommand: { name: 'goal' } } },
    { text: ' run check' },
  ]);
  assert.deepEqual(withSlashPayload.customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  const withSlashOnlyPayload = buildSendUserCascadeMessagePayload('conv-1', '', {
    quotes: [{ text: 'line 42', label: 'Quote' }],
    slashCommand: { name: 'goal' },
  });
  assert.deepEqual(withSlashOnlyPayload.items, [
    { item: { textBlock: { content: 'line 42', label: 'Quote' } } },
    { text: ' ' },
    { item: { slashCommand: { name: 'goal' } } },
  ]);

  // Error classifier boundaries
  assert.equal(isTextBlockRejectionError(new Error('HTTP 400: unknown field "textBlock"')), true);
  assert.equal(
    isTextBlockRejectionError(new Error('HTTP 400: {"code":"invalid_argument","message":"invalid textBlock"}')),
    true,
  );
  assert.equal(
    isTextBlockRejectionError(new Error('HTTP 501: {"code":"unimplemented","message":"unimplemented"}')),
    true,
  );
  assert.equal(isTextBlockRejectionError(new Error('HTTP 500: unknown field "textBlock"')), false);
  assert.equal(isTextBlockRejectionError(new Error('HTTP 400: unknown field "customAgentSpec"')), false);
  const abortErr = new Error('The operation was aborted');
  abortErr.name = 'AbortError';
  assert.equal(isTextBlockRejectionError(abortErr), false);

  let mode = 'reject_text_block';
  let holdRes = null;
  const ls = await startMockLsServer(t, (req, res) => {
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      if (mode === 'reject_text_block' && ls.requests.at(-1).body.items?.some((it) => it.item?.textBlock)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ message: 'unknown field "textBlock"' }));
        return;
      }
      if (
        mode === 'reject_custom_spec' &&
        ls.requests.at(-1).body.customAgentSpec
      ) {
        res.statusCode = 400;
        res.end(JSON.stringify({ message: 'unknown field "customAgentSpec"' }));
        return;
      }
      if (mode === 'http_500') {
        res.statusCode = 500;
        res.end(JSON.stringify({ message: 'internal server error mentioning textBlock' }));
        return;
      }
      if (mode === 'timeout') {
        holdRes = res;
        return;
      }
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => {
    try {
      holdRes?.end?.();
    } catch {
      // ignore
    }
  });

  // Fail-open single retry degrades textBlock to Markdown while preserving customAgentSpec
  mode = 'reject_text_block';
  await sendUserCascadeMessage('conv-fb-1', 'Explain', {
    quotes: [{ text: 'const x = 1;', label: 'Code' }],
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal(ls.requests.length, 2);
  assert.ok(ls.requests[0].body.items[0].item?.textBlock);
  assert.deepEqual(ls.requests[1].body.items, [{ text: '> const x = 1;\n\nExplain' }]);
  assert.deepEqual(ls.requests[1].body.customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);

  // Pure quote fail-open degrades to Markdown without empty message error
  ls.requests.length = 0;
  await sendUserCascadeMessage('conv-fb-pure', '', {
    quotes: [{ text: 'line1\nline2' }],
  });
  assert.equal(ls.requests.length, 2);
  assert.deepEqual(ls.requests[1].body.items, [{ text: '> line1\n> line2' }]);

  // customAgentSpec rejection preserves textBlock
  ls.requests.length = 0;
  mode = 'reject_custom_spec';
  await sendUserCascadeMessage('conv-fb-spec', 'Check', {
    quotes: [{ text: 'keep me', label: 'Quote' }],
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
  });
  assert.equal(ls.requests.length, 2);
  assert.equal('customAgentSpec' in ls.requests[1].body, false);
  assert.ok(ls.requests[1].body.items[0].item?.textBlock);

  // HTTP 500 must NEVER retry (no double send)
  ls.requests.length = 0;
  mode = 'http_500';
  await assert.rejects(
    () =>
      sendUserCascadeMessage('conv-500', 'Do not retry', {
        quotes: [{ text: 'q' }],
      }),
    /HTTP 500/,
  );
  assert.equal(ls.requests.length, 1);

  // Network timeout must NEVER retry (no double send)
  ls.requests.length = 0;
  mode = 'timeout';
  await assert.rejects(
    () =>
      sendUserCascadeMessage('conv-timeout', 'Do not retry timeout', {
        quotes: [{ text: 'q' }],
        timeoutMs: 120,
      }),
    /timed out/i,
  );
  assert.equal(ls.requests.length, 1);
});

test('3. lib/transcript.mjs extractUserMessageWithQuotes & parseThreadTranscript: Antigravity <ADDITIONAL_METADATA>, userInput.items, boundaries, pure quotes, and legacy compatibility', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-tx-quotes-');

  // Single + multi quote + multiline code block with blank line + adjacent time/slash/upload metadata
  const multiRaw = [
    '<USER_REQUEST>',
    '@[Quote] @[Snippet] Compare these and keep @[Quote] literal',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-03T11:26:15+08:00.',
    '',
    '@[Quote] is a [Text Block]:',
    'function first() {',
    '',
    '  return 1;',
    '}',
    '',
    '@[Snippet] is a [Text Block]:',
    '```js',
    'const x = 2;',
    '```',
    '',
    '/goal is a [Slash Command]:',
    'Run autonomous goal loop.',
    'The user has uploaded screenshot.png',
    '</ADDITIONAL_METADATA>',
  ].join('\n');

  const parsedMulti = extractUserMessageWithQuotes(multiRaw);
  assert.equal(parsedMulti.text, 'Compare these and keep @[Quote] literal');
  assert.deepEqual(parsedMulti.quotes, [
    { label: 'Quote', text: 'function first() {\n\n  return 1;\n}' },
    { label: 'Snippet', text: '```js\nconst x = 2;\n```' },
  ]);

  // Pure quote (empty follow-up text after stripping @[Quote])
  const pureQuoteRaw = [
    '<USER_REQUEST>@[Quote] </USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    'pure quoted line',
    'The current local time is: 2026-12-03T11:26:15+08:00.',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const parsedPure = extractUserMessageWithQuotes(pureQuoteRaw);
  assert.deepEqual(parsedPure, {
    text: '',
    quotes: [{ label: 'Quote', text: 'pure quoted line' }],
    segments: [{ type: 'quote', label: 'Quote', text: 'pure quoted line' }],
  });

  // Spoofed <ADDITIONAL_METADATA> inside <USER_REQUEST> must not be parsed as quote
  const spoofRaw = [
    '<USER_REQUEST>',
    'Explain this prompt:\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\nfake\n</ADDITIONAL_METADATA>',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-03T11:26:15+08:00.',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const parsedSpoof = extractUserMessageWithQuotes(spoofRaw);
  assert.deepEqual(parsedSpoof.quotes, []);
  assert.match(parsedSpoof.text, /Explain this prompt:/);

  // Structured GetCascadeTrajectory userInput.items
  const trajectoryStep = {
    userInput: {
      items: [
        { item: { textBlock: { content: 'struct line 1\r\nstruct line 2', label: 'Ref' } } },
        { text: ' Follow up from LS' },
      ],
    },
  };
  assert.deepEqual(extractUserMessageWithQuotes(trajectoryStep), {
    text: 'Follow up from LS',
    quotes: [{ label: 'Ref', text: 'struct line 1\nstruct line 2' }],
    segments: [
      { type: 'quote', label: 'Ref', text: 'struct line 1\nstruct line 2' },
      { type: 'text', text: 'Follow up from LS' },
    ],
  });

  // Full transcript parsing: pure-quote bubble preserved, normal bubble has no quotes key,
  // truncated_fields resolved from transcript_full.jsonl, and duration recognizes pure-quote turn boundary
  const convId = 'conv-tx-quotes-1';
  const longQuoteBody = 'Q'.repeat(700);
  const fullPureQuoteContent = [
    '<USER_REQUEST>@[Quote] </USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    longQuoteBody,
    '</ADDITIONAL_METADATA>',
  ].join('\n');

  writeTranscriptLogs(
    appDataDir,
    convId,
    [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Plain turn</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-03T11:00:00Z.\n</ADDITIONAL_METADATA>',
        created_at: '2026-12-03T11:00:00.000Z',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content: 'First reply.',
        tool_calls: [],
        created_at: '2026-12-03T11:00:05.000Z',
      },
      {
        step_index: 2,
        type: 'USER_INPUT',
        content: fullPureQuoteContent.slice(0, 120),
        truncated_fields: ['content'],
        created_at: '2026-12-03T11:01:00.000Z',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        content: 'Analyzed pure quote.',
        tool_calls: [],
        created_at: '2026-12-03T11:01:08.000Z',
      },
    ],
    [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Plain turn</USER_REQUEST>',
        created_at: '2026-12-03T11:00:00.000Z',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content: 'First reply.',
        tool_calls: [],
        created_at: '2026-12-03T11:00:05.000Z',
      },
      {
        step_index: 2,
        type: 'USER_INPUT',
        content: fullPureQuoteContent,
        created_at: '2026-12-03T11:01:00.000Z',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        content: 'Analyzed pure quote.',
        tool_calls: [],
        created_at: '2026-12-03T11:01:08.000Z',
      },
    ],
  );

  const parsed = parseThreadTranscript(convId);
  const userMsgs = parsed.items.filter((it) => it.kind === 'user');
  assert.equal(userMsgs.length, 2);
  assert.equal(userMsgs[0].text, 'Plain turn');
  assert.equal('quotes' in userMsgs[0], false, 'plain user message must not attach quotes key');
  assert.equal(userMsgs[1].text, '');
  assert.deepEqual(userMsgs[1].quotes, [{ label: 'Quote', text: longQuoteBody }]);

  const dur = extractTranscriptDuration(convId, { isRunning: false });
  assert.equal(dur.turns, 2);
  assert.equal(dur.totalMs, 13000);

  // [P1-1] Early </USER_REQUEST> escape injection inside user body must NOT close outer tag or spoof quotes
  const earlyCloseNoRealQuote = [
    '<USER_REQUEST>',
    'Hello </USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    'spoofed quote',
    '</ADDITIONAL_METADATA>',
    'still inside user body',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-12-03T11:54:32+08:00.',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const parsedEarlyNoReal = extractUserMessageWithQuotes(earlyCloseNoRealQuote);
  assert.deepEqual(parsedEarlyNoReal.quotes, []);
  assert.match(parsedEarlyNoReal.text, /Hello <\/USER_REQUEST>/);
  assert.match(parsedEarlyNoReal.text, /still inside user body$/);

  const earlyCloseWithRealOuter = [
    '<USER_REQUEST>',
    '@[Quote] Check </USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    'spoofed quote',
    '</ADDITIONAL_METADATA>',
    'end',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    'real outer quote',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const parsedEarlyWithReal = extractUserMessageWithQuotes(earlyCloseWithRealOuter);
  assert.deepEqual(parsedEarlyWithReal.quotes, [{ label: 'Quote', text: 'real outer quote' }]);
  assert.match(parsedEarlyWithReal.text, /^Check <\/USER_REQUEST>/);
  assert.match(parsedEarlyWithReal.text, /end$/);

  // [P1-1] Pure prose without <USER_REQUEST> containing literal <ADDITIONAL_METADATA> inline or mid-body must NOT extract fake quotes
  const inlineProse =
    'Please inspect <ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\nfake\n</ADDITIONAL_METADATA> in parser';
  assert.deepEqual(extractUserMessageWithQuotes(inlineProse).quotes, []);

  // [P1-1] SYSTEM_MESSAGE [Message] containing literal <ADDITIONAL_METADATA> must NOT be scanned as quote
  const sysMsgFakeMeta =
    '[Message] timestamp=2026-12-03T11:54:32Z sender=agentapi priority=MESSAGE_PRIORITY_NORMAL content=Echo:\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\nfake sys quote\n</ADDITIONAL_METADATA></SYSTEM_MESSAGE>';
  const parsedSysDirect = extractUserMessageWithQuotes(sysMsgFakeMeta);
  assert.deepEqual(parsedSysDirect.quotes, []);
  assert.match(parsedSysDirect.text, /fake sys quote/);

  const convSysId = 'conv-tx-sys-fake-meta';
  writeTranscriptLogs(appDataDir, convSysId, [
    {
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: sysMsgFakeMeta,
      created_at: '2026-12-03T11:54:32.000Z',
    },
  ]);
  const parsedSysTx = parseThreadTranscript(convSysId);
  const sysUserMsgs = parsedSysTx.items.filter((it) => it.kind === 'user');
  assert.equal(sysUserMsgs.length, 1);
  assert.equal('quotes' in sysUserMsgs[0], false);
  assert.match(sysUserMsgs[0].text, /fake sys quote/);
});

test('4. pendingUserMessages deduplication across native textBlock, Markdown fail-open / agentapi fallback, and pure-quote completion', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-dedup-quotes-');
  const repoDir = join(tempRoot, 'repo-dedup');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  let rejectLsTextBlock = false;
  let forceLs503 = false;
  const ls = await startMockLsServer(t, (req, res, body) => {
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.end(
        JSON.stringify({
          conversation: {
            id: body.conversationId,
            state: { runState: 'RUN_STATE_IDLE', updateTime: new Date(Date.now() + 60_000).toISOString() },
          },
        }),
      );
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
      res.end(JSON.stringify({ generatorMetadata: [] }));
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      if (forceLs503) {
        res.statusCode = 503;
        res.end(JSON.stringify({ message: 'unavailable' }));
        return;
      }
      if (rejectLsTextBlock && body.items?.some((it) => it.item?.textBlock)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ message: 'unknown field "textBlock"' }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const agentApiLog = join(tempRoot, 'agentapi.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: 'conv-coord-dedup',
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] Dedup',
  };
  reg.threads['pt-dedup-1'] = {
    threadId: 'pt-dedup-1',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-dedup-1',
    coordinatorId: 'conv-coord-dedup',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'Dedup Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  saveRegistry(reg);

  // Create a task linked to thr-001 so we can verify inspectThreadForTaskArchive sees pure-quote pending consumed
  const tskRes = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-dedup',
    title: 'Pure quote task archive check',
    threadIds: ['pt-dedup-1'],
  });
  assert.equal(tskRes.ok, true);

  // (a) Native textBlock send with pure quote (empty message)
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: '',
    quotes: [{ label: 'Snippet', text: 'const x = 42;' }],
  });
  assert.ok(ls.requests.some((r) => r.url.endsWith('/SendUserCascadeMessage')));

  // Before transcript flushes, getThreadMessages renders optimistic pending bubble WITH quotes
  const pendingView1 = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  const pendingUsers1 = pendingView1.items.filter((it) => it.kind === 'user');
  assert.equal(pendingUsers1.length, 1);
  assert.equal(pendingUsers1[0].pending, true);
  assert.equal(pendingUsers1[0].text, '');
  assert.deepEqual(pendingUsers1[0].quotes, [{ label: 'Snippet', text: 'const x = 42;' }]);
  assert.equal(pendingView1.thread.pendingUserMessages.length, 1);

  // Write persisted native USER_INPUT + <ADDITIONAL_METADATA>
  const step0Ts = new Date(Date.now() + 1_000).toISOString();
  writeTranscriptLogs(appDataDir, 'conv-dedup-1', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>@[Snippet] </USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Snippet] is a [Text Block]:',
        'const x = 42;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      created_at: step0Ts,
    },
  ]);

  const flushedView1 = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  const flushedUsers1 = flushedView1.items.filter((it) => it.kind === 'user');
  assert.equal(flushedUsers1.length, 1, 'must not produce duplicate bubble after native flush');
  assert.equal(Boolean(flushedUsers1[0].pending), false);
  assert.deepEqual(flushedUsers1[0].quotes, [{ label: 'Snippet', text: 'const x = 42;' }]);
  assert.equal(flushedView1.thread.pendingUserMessages.length, 0);

  // (b) LS textBlock fail-open Markdown fallback deduplication
  rejectLsTextBlock = true;
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: 'Fail-open follow-up',
    quotes: [{ label: 'FailOpen', text: 'const fb = true;' }],
  });
  const pendingFailOpen = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  assert.equal(pendingFailOpen.items.filter((it) => it.kind === 'user').length, 2);
  assert.deepEqual(pendingFailOpen.items.at(-1).quotes, [{ label: 'FailOpen', text: 'const fb = true;' }]);

  const step1Ts = new Date(Date.now() + 2_000).toISOString();
  writeTranscriptLogs(appDataDir, 'conv-dedup-1', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>@[Snippet] </USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Snippet] is a [Text Block]:',
        'const x = 42;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      created_at: step0Ts,
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>> const fb = true;\n\nFail-open follow-up</USER_REQUEST>',
      created_at: step1Ts,
    },
  ]);
  const flushedFailOpen = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  assert.equal(flushedFailOpen.items.filter((it) => it.kind === 'user').length, 2);
  assert.equal(flushedFailOpen.thread.pendingUserMessages.length, 0);

  // (c) agentapi fallback sends Markdown and deduplicates against formatQuotesAsMarkdown(pm.quotes, pm.text)
  rejectLsTextBlock = false;
  forceLs503 = true;
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: 'Check fallback',
    quotes: [{ label: 'Code', text: 'let y = 2;' }],
  });
  const agentCalls = readFileSync(agentApiLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const sentViaAgentApi = agentCalls.at(-1).at(-1);
  assert.equal(
    sentViaAgentApi,
    process.platform === 'win32' ? '> let y = 2;  Check fallback' : '> let y = 2;\n\nCheck fallback',
  );

  // Before transcript flushes, pending bubble renders with structured quotes
  const pendingView2 = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  assert.equal(pendingView2.items.filter((it) => it.kind === 'user').length, 3);
  assert.deepEqual(pendingView2.items.at(-1).quotes, [{ label: 'Code', text: 'let y = 2;' }]);

  // Persist agentapi Markdown fallback step in transcript.jsonl (exact captured payload including cmd newline collapse)
  const step2Ts = new Date(Date.now() + 3_000).toISOString();
  writeTranscriptLogs(appDataDir, 'conv-dedup-1', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>@[Snippet] </USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Snippet] is a [Text Block]:',
        'const x = 42;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      created_at: step0Ts,
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>> const fb = true;\n\nFail-open follow-up</USER_REQUEST>',
      created_at: step1Ts,
    },
    {
      step_index: 2,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: `[Message] timestamp=${step2Ts} sender=agentapi priority=MESSAGE_PRIORITY_NORMAL content=${sentViaAgentApi}</SYSTEM_MESSAGE>`,
      created_at: step2Ts,
    },
  ]);

  const flushedView2 = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  const flushedUsers2 = flushedView2.items.filter((it) => it.kind === 'user');
  assert.equal(flushedUsers2.length, 3, 'Markdown fallback must deduplicate against pending quotes');
  assert.equal(flushedUsers2.every((u) => !u.pending), true);
  assert.equal(flushedView2.thread.pendingUserMessages.length, 0);

  // Verify inspectThreadForTaskArchive allows archiving when pure-quote pending was consumed
  const archRes = await executeTaskAction({
    action: 'archive',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-dedup',
    taskId: tskRes.task.localId,
    archiveThreads: true,
  });
  assert.equal(archRes.ok, true);
  assert.deepEqual(archRes.threadArchiveSummary?.archivedThreadIds, ['thr-001']);

  // Also test direct dedup key helper consistency
  assert.equal(
    buildUserMessageDedupKey('  hi  ', [{ text: '  foo\r\nbar  ' }]),
    buildUserMessageDedupKey('hi', [{ text: 'foo\nbar' }]),
  );
});

test('5. Codex CLI quotes: formats stdin Markdown, preserves clean text + structured quotes in pt.turn_input, and renders/deduplicates pure quotes', async (t) => {
  const { tempRoot, stateDir, preCleanups } = createTempEnv(t, 'pt-codex-quotes-');
  const repoDir = join(tempRoot, 'repo-codex');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  const codexLog = join(tempRoot, 'codex-invocations.jsonl');
  const mockCodex = writeMockCodexCli(tempRoot, codexLog);
  saveSettings({ codex: { binaryPath: mockCodex } });

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: 'conv-coord-codex',
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] Codex',
  };
  const runDir = join(stateDir, 'codex-runs', 'pt-codex-q1');
  const eventsFile = join(runDir, 'events.jsonl');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    eventsFile,
    `${JSON.stringify({
      type: 'pt.turn_input',
      turn: 1,
      text: 'Initial task',
      isBrief: true,
      createdAt: '2026-12-03T11:00:00.000Z',
    })}\n${JSON.stringify({
      type: 'thread.started',
      thread_id: '019cf888-1111-7222-8333-abcdef123456',
    })}\n${JSON.stringify({
      type: 'item.completed',
      item: { id: 'm0', type: 'agent_message', text: 'Ready.' },
    })}\n${JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 },
    })}\n${JSON.stringify({
      type: 'pt.turn_exit',
      turn: 1,
      exitCode: 0,
      endedAt: '2026-12-03T11:00:05.000Z',
    })}\n`,
    'utf8',
  );

  reg.threads['pt-codex-q1'] = {
    threadId: 'pt-codex-q1',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'codex:pt-codex-q1',
    coordinatorId: 'conv-coord-codex',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    threadType: 'readonly',
    engine: 'codex',
    title: 'Codex Quotes',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    codex: {
      sessionId: '019cf888-1111-7222-8333-abcdef123456',
      runDir,
      eventsFile,
      turnSeq: 1,
      exitedTurnSeq: 1,
      exitedAt: '2026-12-03T11:00:05.000Z',
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      sandboxMode: 'read-only',
    },
  };
  saveRegistry(reg);

  const db = openStoreDb();
  preCleanups.push(async () => {
    for (let i = 0; i < 60; i++) {
      const row = db.prepare('SELECT codex_json FROM threads WHERE thread_id = ?').get('pt-codex-q1');
      const parsed = row?.codex_json ? JSON.parse(row.codex_json) : null;
      if (parsed?.turnSeq && parsed?.exitedTurnSeq >= parsed.turnSeq && parsed?.exitedAt) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  // Pure-quote follow-up with empty text
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: '',
    quotes: [{ label: 'Code', text: 'fn main() {}\n// end' }],
  });

  // Wait deterministically for turn 2 mock process exit
  for (let i = 0; i < 60; i++) {
    const row = db.prepare('SELECT codex_json FROM threads WHERE thread_id = ?').get('pt-codex-q1');
    const parsed = row?.codex_json ? JSON.parse(row.codex_json) : null;
    if (parsed?.exitedTurnSeq >= 2 && parsed?.exitedAt) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const invocations = readFileSync(codexLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(invocations.at(-1).promptText, '> fn main() {}\n> // end');

  const rawEvents = readFileSync(eventsFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const turn2Input = rawEvents.find((ev) => ev?.type === 'pt.turn_input' && ev.turn === 2);
  assert.ok(turn2Input);
  assert.equal(turn2Input.text, '');
  assert.deepEqual(turn2Input.quotes, [{ label: 'Code', text: 'fn main() {}\n// end' }]);

  const tl = parseCodexThreadTimeline(loadRegistry().threads['pt-codex-q1'], [], {
    overrideEventsPath: eventsFile,
  });
  const userItems = tl.items.filter((it) => it.kind === 'user');
  assert.equal(userItems.length, 2);
  assert.equal('quotes' in userItems[0], false);
  assert.equal(userItems[1].text, '');
  assert.deepEqual(userItems[1].quotes, [{ label: 'Code', text: 'fn main() {}\n// end' }]);

  const msgOut = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  const msgUsers = msgOut.items.filter((it) => it.kind === 'user');
  assert.equal(msgUsers.length, 2);
  assert.equal(msgUsers[1].pending, undefined);
  assert.deepEqual(msgUsers[1].quotes, [{ label: 'Code', text: 'fn main() {}\n// end' }]);
  assert.equal(msgOut.thread.pendingUserMessages.length, 0);

  // Also test Codex follow-up with BOTH skillName + quotes + message text
  const skillDir = join(repoDir, '.agents', 'skills', 'quote-skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: quote-skill\ndescription: Quote skill test\n---\nInstructions',
    'utf8',
  );
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: 'Run check on quoted code',
    skillName: 'quote-skill',
    quotes: [{ label: 'Diff', text: '+ const safe = true;' }],
  });
  for (let i = 0; i < 60; i++) {
    const row = db.prepare('SELECT codex_json FROM threads WHERE thread_id = ?').get('pt-codex-q1');
    const parsed = row?.codex_json ? JSON.parse(row.codex_json) : null;
    if (parsed?.exitedTurnSeq >= 3 && parsed?.exitedAt) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const invocations3 = readFileSync(codexLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.match(invocations3.at(-1).promptText, /^> \+ const safe = true;\n\nRun check on quoted code/);
  assert.ok(invocations3.at(-1).promptText.includes('[pt-skill-trigger:start]'));

  const rawEvents3 = readFileSync(eventsFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const turn3Input = rawEvents3.find((ev) => ev?.type === 'pt.turn_input' && ev.turn === 3);
  assert.ok(turn3Input);
  assert.equal(turn3Input.text, 'Run check on quoted code');
  assert.deepEqual(turn3Input.quotes, [{ label: 'Diff', text: '+ const safe = true;' }]);

  const msgOut3 = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  const msgUsers3 = msgOut3.items.filter((it) => it.kind === 'user');
  assert.equal(msgUsers3.length, 3);
  assert.equal(msgUsers3[2].text, 'Run check on quoted code');
  assert.deepEqual(msgUsers3[2].quotes, [{ label: 'Diff', text: '+ const safe = true;' }]);
  assert.equal(msgOut3.thread.pendingUserMessages.length, 0);
});

test('6. Sidecar POST /api/thread_send E2E & static hygiene: empty+empty 400, pure-quote 200, internal task_dossier_refresh 403 fail-closed', async (t) => {
  const { tempRoot, geminiDir, appDataDir, codexHome } = createTempEnv(t, 'pt-e2e-quotes-');
  const repoDir = join(tempRoot, 'repo-e2e');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  const ls = await startMockLsServer(t, (req, res, body) => {
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.end(
        JSON.stringify({
          conversation: {
            id: body.conversationId,
            state: { runState: 'RUN_STATE_IDLE', updateTime: new Date(Date.now() + 60_000).toISOString() },
          },
        }),
      );
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
      res.end(JSON.stringify({ generatorMetadata: [] }));
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await initCoordinator({
    workspacePath: repoDir,
    conversationId: 'conv-coord-e2e',
    title: '[Coordinator] E2E',
  });
  const reg = loadRegistry();
  reg.threads['pt-e2e-1'] = {
    threadId: 'pt-e2e-1',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-e2e-1',
    coordinatorId: 'conv-coord-e2e',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'E2E Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  reg.threads['pt-e2e-internal'] = {
    threadId: 'pt-e2e-internal',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: 'conv-e2e-internal',
    coordinatorId: 'conv-coord-e2e',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    purpose: THREAD_PURPOSE_TASK_DOSSIER_REFRESH,
    title: 'Internal Dossier Refresh',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    archived: false,
  };
  saveRegistry(reg);

  closeStoreDb();

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    codexHome,
    lsAddress: ls.address,
  });

  // (a) Empty message + empty quotes -> 400
  const emptyBoth = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'thr-001',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-e2e',
      message: '   ',
      quotes: [],
    },
  });
  assert.equal(emptyBoth.json.ok, false);
  assert.equal(emptyBoth.json.action, 'send');
  assert.equal(emptyBoth.json.statusCode, 400);
  assert.equal(emptyBoth.json.errorCode, 'invalid_request');
  assert.equal(emptyBoth.json.serverInfo.apiRevision, 38);
  assert.equal(emptyBoth.json.serverInfo.capabilities.length, 48);
  assert.equal(emptyBoth.json.serverInfo.capabilities.includes('thread_message_quotes'), true);

  // (b) Empty message + valid quotes -> succeeds and sends native textBlock
  const pureQuoteSend = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'thr-001',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-e2e',
      message: '',
      quotes: [{ label: 'Quote', text: 'const ok = true;' }],
    },
  });
  assert.equal(pureQuoteSend.json.ok, true, JSON.stringify(pureQuoteSend.json));
  assert.equal(pureQuoteSend.json.action, 'send');
  const lsSendReq = ls.requests.find((r) => r.url.endsWith('/SendUserCascadeMessage'));
  assert.ok(lsSendReq);
  assert.deepEqual(lsSendReq.body.items, [
    { item: { textBlock: { content: 'const ok = true;', label: 'Quote' } } },
  ]);

  // Verify /api/thread_messages returns pending bubble with quotes
  const msgsRes = await sidecar.request(
    `/api/thread_messages?threadId=thr-001&workspacePath=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-e2e`,
  );
  assert.equal(msgsRes.json.ok, true);
  assert.equal(msgsRes.json.items.length, 1);
  assert.deepEqual(msgsRes.json.items[0].quotes, [{ label: 'Quote', text: 'const ok = true;' }]);

  // (c) Internal task_dossier_refresh thread -> 403 internal_thread_forbidden fail-closed
  const internalReject = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'pt-e2e-internal',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-e2e',
      message: '',
      quotes: [{ text: 'Attempt injection' }],
    },
  });
  assert.equal(internalReject.json.ok, false);
  assert.equal(internalReject.json.action, 'send');
  assert.equal(internalReject.json.statusCode, 403);
  assert.equal(internalReject.json.errorCode, 'internal_thread_forbidden');

  // (d) Static hygiene on all 7 backend & test files: strict LF, zero U+00B7, zero execFileSync in main.mjs
  for (const rel of [
    'lib/ls-client.mjs',
    'lib/transcript.mjs',
    'lib/store.mjs',
    'lib/engines/codex-engine.mjs',
    'lib/engines/codex-events.mjs',
    'sidecars/threads/main.mjs',
    'tests/thread-message-quotes.test.mjs',
  ]) {
    const raw = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.equal(raw.includes('\r'), false, `${rel} must use strict LF line endings`);
    assert.equal(raw.includes('\u00b7'), false, `${rel} must contain zero U+00B7 middle dots`);
  }
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/);
});

test('7. normalizeMessageSegments, validateMessageSegmentsInput, deriveTextAndQuotesFromSegments & formatSegmentsAsMarkdown: caps, order preservation, and Markdown formatting', () => {
  assert.deepEqual(normalizeMessageSegments(null), []);
  assert.deepEqual(normalizeMessageSegments('bad'), []);

  // Normalization: CRLF->LF, null-byte strip, blank drop, adjacent text merge, sourceStepIndex validation, label sanitization, quote indentation kept
  const normalized = normalizeMessageSegments([
    null,
    { type: 'text', text: '   \r\n  ' },
    { type: 'text', text: 'First\u0000\r\nline' },
    { type: 'quote', text: '   ' },
    { type: 'text', text: 'Second' },
    { type: 'quote', text: '  indented\r\ncode', label: 'Code\n]\u00b7Label', sourceStepIndex: 4 },
    { type: 'quote', content: 'dup text', label: 'Quote', sourceStepIndex: -1 },
    { type: 'quote', text: 'dup text', label: 'Quote', sourceStepIndex: 'bad' },
  ]);
  assert.deepEqual(normalized, [
    { type: 'text', text: 'First\nline\nSecond' },
    { type: 'quote', label: 'Code Label', text: '  indented\ncode', sourceStepIndex: 4 },
    { type: 'quote', label: 'Quote', text: 'dup text' },
    { type: 'quote', label: 'Quote', text: 'dup text' },
  ]);

  // Quote caps (6000/item surrogate-safe, 20 quotes, 24000 total) preserve trailing text segments without truncating long text
  const longProse = 'P'.repeat(7500);
  const cappedSegs = normalizeMessageSegments([
    { type: 'quote', text: `${'x'.repeat(5999)}\uD83D\uDE00tail` },
    { type: 'quote', text: 'a'.repeat(6000) },
    { type: 'quote', text: 'b'.repeat(6000) },
    { type: 'quote', text: 'c'.repeat(5000) },
    { type: 'quote', text: 'd'.repeat(2000) },
    { type: 'quote', text: 'sixth-quote-dropped' },
    { type: 'text', text: longProse },
  ]);
  const cappedQuotes = cappedSegs.filter((s) => s.type === 'quote');
  assert.equal(cappedQuotes.length, 5);
  assert.equal(cappedQuotes[0].text.length, 5999);
  assert.equal(cappedQuotes[1].text.length, 6000);
  assert.equal(cappedQuotes[2].text.length, 6000);
  assert.equal(cappedQuotes[3].text.length, 5000);
  assert.equal(cappedQuotes[4].text.length, 1001);
  assert.equal(
    cappedQuotes.reduce((sum, q) => sum + q.text.length, 0),
    24000,
  );
  assert.equal(cappedSegs.at(-1).type, 'text');
  assert.equal(cappedSegs.at(-1).text.length, 7500);

  // Max 20 quotes cap even with short quotes (> 5 quotes like 12 or 20 preserved; 21st dropped)
  const twentyOneQuotes = [];
  for (let i = 0; i < 21; i++) {
    twentyOneQuotes.push({ type: 'quote', text: `q-${i}` });
    twentyOneQuotes.push({ type: 'text', text: `t-${i}` });
  }
  const twelveSegOut = normalizeMessageSegments(twentyOneQuotes.slice(0, 24));
  assert.equal(twelveSegOut.filter((s) => s.type === 'quote').length, 12);
  const maxTwentyOut = normalizeMessageSegments(twentyOneQuotes);
  assert.equal(maxTwentyOut.filter((s) => s.type === 'quote').length, 20);
  assert.equal(maxTwentyOut.at(-1).text, 't-19\nt-20');

  // validateMessageSegmentsInput allows 20 quotes / 64 segments and rejects 21 quotes / 65 segments
  const validTwentyInterleaved = [];
  for (let i = 0; i < 20; i++) {
    validTwentyInterleaved.push({ type: 'quote', text: `q-${i}` });
    validTwentyInterleaved.push({ type: 'text', text: `t-${i}` });
  }
  const validatedTwenty = validateMessageSegmentsInput(validTwentyInterleaved);
  assert.equal(validatedTwenty.filter((s) => s.type === 'quote').length, 20);
  assert.equal(validateMessageSegmentsInput(Array.from({ length: 64 }, () => ({ type: 'text', text: 'a' }))).length, 1);

  // validateMessageSegmentsInput error contracts
  assert.throws(
    () => validateMessageSegmentsInput('not-an-array'),
    (e) => e.statusCode === 400 && e.code === 'invalid_request',
  );
  assert.throws(
    () => validateMessageSegmentsInput(Array.from({ length: MESSAGE_SEGMENT_MAX_ITEMS + 1 }, () => ({ type: 'text', text: 'a' }))),
    (e) => e.statusCode === 400 && e.code === 'invalid_request',
  );
  assert.throws(
    () => validateMessageSegmentsInput([{ type: 'exec', text: 'ls' }]),
    (e) => e.statusCode === 400 && e.code === 'invalid_request',
  );
  assert.throws(
    () => validateMessageSegmentsInput([{ type: 'text', text: 123 }]),
    (e) => e.statusCode === 400 && e.code === 'invalid_request',
  );
  assert.throws(
    () => validateMessageSegmentsInput([{ type: 'quote', text: 'q', sourceStepIndex: -2 }]),
    (e) => e.statusCode === 400 && e.code === 'invalid_request',
  );
  assert.throws(
    () =>
      validateMessageSegmentsInput(
        Array.from({ length: MESSAGE_QUOTE_MAX_ITEMS + 1 }, (_, i) => ({ type: 'quote', text: `q-${i}` })),
      ),
    (e) => e.statusCode === 400 && e.code === 'invalid_request',
  );

  // deriveTextAndQuotesFromSegments deduplicates quotes[] while retaining ordered segments
  const derived = deriveTextAndQuotesFromSegments([
    { type: 'quote', label: 'Quote', text: 'same' },
    { type: 'text', text: '一致' },
    { type: 'quote', label: 'Quote', text: 'same' },
    { type: 'text', text: '继续' },
  ]);
  assert.equal(derived.text, '一致\n继续');
  assert.deepEqual(derived.quotes, [{ label: 'Quote', text: 'same' }]);
  assert.equal(derived.segments.length, 4);

  // formatSegmentsAsMarkdown preserves interleaved order & quote-to-reply pairing
  const md = formatSegmentsAsMarkdown([
    { type: 'quote', label: 'Quote', text: 'line A\n\nline B' },
    { type: 'text', text: '一致' },
    { type: 'quote', label: 'Quote', text: 'line C' },
    { type: 'text', text: '这里什么情况下是被预置覆盖' },
  ]);
  assert.equal(
    md,
    '[Quote 1]\n> line A\n>\n> line B\n一致\n\n[Quote 2]\n> line C\n这里什么情况下是被预置覆盖',
  );

  const mdCustomPrefix = formatSegmentsAsMarkdown([
    { type: 'text', text: '请对比：' },
    { type: 'quote', label: 'Snippet', text: 'x = 1' },
    { type: 'text', text: '结论如下' },
  ]);
  assert.equal(mdCustomPrefix, '请对比：\n\n[Quote 1: Snippet]\n> x = 1\n结论如下');
});

test('8. Interleaved segments -> buildSendUserCascadeMessagePayload & sendUserCascadeMessage fail-open', async (t) => {
  createTempEnv(t, 'pt-ls-segments-');

  // Ordered text + textBlock interleaving + slashCommand object + media
  const interleavedPayload = buildSendUserCascadeMessagePayload('conv-seg-1', '', {
    segments: [
      { type: 'text', text: '先看这里' },
      { type: 'quote', label: 'Quote', text: 'const a = 1;' },
      { type: 'text', text: '一致' },
      { type: 'quote', label: 'Snippet', text: 'const b = 2;' },
      { type: 'text', text: '这里什么情况下是被预置覆盖' },
    ],
    slashCommand: { name: 'goal' },
    media: [
      {
        mimeType: 'image/png',
        description: 'shot.png',
        inlineData: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      },
    ],
  });
  assert.deepEqual(interleavedPayload.items, [
    { text: '先看这里 ' },
    { item: { textBlock: { content: 'const a = 1;', label: 'Quote' } } },
    { text: ' 一致 ' },
    { item: { textBlock: { content: 'const b = 2;', label: 'Snippet' } } },
    { text: ' 这里什么情况下是被预置覆盖' },
    { text: ' ' },
    { item: { slashCommand: { name: 'goal' } } },
  ]);
  assert.equal(interleavedPayload.media.length, 1);

  // Fail-open retry degrades interleaved segments to order-preserving Markdown while keeping customAgentSpec & media
  let rejectTextBlock = true;
  const ls = await startMockLsServer(t, (req, res, body) => {
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      if (rejectTextBlock && body.items?.some((it) => it.item?.textBlock)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ message: 'unknown field "textBlock"' }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await sendUserCascadeMessage('conv-seg-fb', '', {
    segments: [
      { type: 'quote', label: 'Quote', text: 'line 1' },
      { type: 'text', text: '一致' },
      { type: 'quote', label: 'Quote', text: 'line 2' },
      { type: 'text', text: '这里什么情况下是被预置覆盖' },
    ],
    modelEnum: 'MODEL_PLACEHOLDER_M528',
    customAgentSpec: WORKER_UPDATE_STEPS_AGENT_SPEC,
    media: [
      {
        mimeType: 'image/png',
        description: 'shot.png',
        inlineData: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
      },
    ],
  });
  assert.equal(ls.requests.length, 2);
  assert.deepEqual(ls.requests[0].body.items, [
    { item: { textBlock: { content: 'line 1', label: 'Quote' } } },
    { text: ' 一致 ' },
    { item: { textBlock: { content: 'line 2', label: 'Quote' } } },
    { text: ' 这里什么情况下是被预置覆盖' },
  ]);
  assert.deepEqual(ls.requests[1].body.items, [
    {
      text: '[Quote 1]\n> line 1\n一致\n\n[Quote 2]\n> line 2\n这里什么情况下是被预置覆盖',
    },
  ]);
  assert.deepEqual(ls.requests[1].body.customAgentSpec, WORKER_UPDATE_STEPS_AGENT_SPEC);
  assert.equal(ls.requests[1].body.media.length, 1);
});

test('9. lib/transcript.mjs cursor-order segment restoration: duplicate @[Quote] placeholders, out-of-order labels, userInput.items, and large Markdown fallback', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-tx-segments-');

  // (a) Multiple @[Quote] placeholders with duplicate label & literal @[Quote] text at end
  const dupLabelRaw = [
    '<USER_REQUEST>',
    '@[Quote] 一致',
    '@[Quote] 这里什么情况下是被预置覆盖（顺便 keep @[Quote] literal）',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    '  const preset = 1;',
    '',
    '@[Quote] is a [Text Block]:',
    '  const override = 2;',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const parsedDup = extractUserMessageWithQuotes(dupLabelRaw);
  assert.deepEqual(parsedDup.segments, [
    { type: 'quote', label: 'Quote', text: '  const preset = 1;' },
    { type: 'text', text: '一致' },
    { type: 'quote', label: 'Quote', text: '  const override = 2;' },
    { type: 'text', text: '这里什么情况下是被预置覆盖（顺便 keep @[Quote] literal）' },
  ]);
  assert.deepEqual(parsedDup.quotes, [
    { label: 'Quote', text: '  const preset = 1;' },
    { label: 'Quote', text: '  const override = 2;' },
  ]);
  assert.equal(
    parsedDup.text,
    '一致\n这里什么情况下是被预置覆盖（顺便 keep @[Quote] literal）',
  );

  // (b) Distinct Quote / Quote 2 labels appearing in different order in <USER_REQUEST> vs <ADDITIONAL_METADATA>
  const reorderedRaw = [
    '<USER_REQUEST>前缀 @[Quote 2] 中间 @[Quote] 结尾</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    '@[Quote] is a [Text Block]:',
    'first-in-meta',
    '@[Quote 2] is a [Text Block]:',
    'second-in-meta',
    '</ADDITIONAL_METADATA>',
  ].join('\n');
  const parsedReordered = extractUserMessageWithQuotes(reorderedRaw);
  assert.deepEqual(parsedReordered.segments, [
    { type: 'text', text: '前缀' },
    { type: 'quote', label: 'Quote 2', text: 'second-in-meta' },
    { type: 'text', text: '中间' },
    { type: 'quote', label: 'Quote', text: 'first-in-meta' },
    { type: 'text', text: '结尾' },
  ]);
  assert.equal(parsedReordered.text, '前缀 中间 结尾');

  // (c) Structured userInput.items interleaved restoration
  const structuredStep = {
    userInput: {
      items: [
        { text: 'Compare ' },
        { item: { textBlock: { content: '  a = 1', label: 'Quote' } } },
        { text: ' with ' },
        { item: { textBlock: { content: '  b = 2', label: 'Quote 2' } } },
        { text: ' please' },
      ],
    },
  };
  const parsedStructured = extractUserMessageWithQuotes(structuredStep);
  assert.deepEqual(parsedStructured.segments, [
    { type: 'text', text: 'Compare' },
    { type: 'quote', label: 'Quote', text: '  a = 1' },
    { type: 'text', text: 'with' },
    { type: 'quote', label: 'Quote 2', text: '  b = 2' },
    { type: 'text', text: 'please' },
  ]);
  assert.equal(parsedStructured.quotes.length, 2);

  // (d) Pure Markdown fallback > 6000 chars is NOT silently truncated
  const bigMarkdownBody = `[Quote 1]\n> ${'M'.repeat(7000)}\n完整回复不截断`;
  const parsedBigMd = extractUserMessageWithQuotes(`<USER_REQUEST>${bigMarkdownBody}</USER_REQUEST>`);
  assert.deepEqual(parsedBigMd.quotes, []);
  assert.equal(parsedBigMd.text, bigMarkdownBody);
  assert.deepEqual(parsedBigMd.segments, [{ type: 'text', text: bigMarkdownBody }]);

  // (e) parseThreadTranscript strips workspace_file marker from segments and preserves attachments
  const convId = 'conv-tx-segments-ws';
  writeTranscriptLogs(appDataDir, convId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>[Attached Workspace File: src/app.js] (Please read this file inside the current workspace/worktree.) @[Quote] 一致 @[Quote 2] 继续</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Quote] is a [Text Block]:',
        'q1',
        '@[Quote 2] is a [Text Block]:',
        'q2',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      userInput: {
        media: [
          {
            mime_type: 'image/png',
            uri: `C:/demo/.gemini/antigravity/brain/${convId}/.user_uploaded/media_0_ok.png`,
          },
        ],
      },
      created_at: '2026-12-03T12:10:00.000Z',
    },
  ]);
  const txParsed = parseThreadTranscript(convId);
  const uMsg = txParsed.items.find((it) => it.kind === 'user');
  assert.ok(uMsg);
  assert.equal(uMsg.text.includes('[Attached Workspace File:'), false);
  assert.equal(uMsg.text, '一致\n继续');
  assert.deepEqual(uMsg.segments, [
    { type: 'quote', label: 'Quote', text: 'q1' },
    { type: 'text', text: '一致' },
    { type: 'quote', label: 'Quote 2', text: 'q2' },
    { type: 'text', text: '继续' },
  ]);
  assert.equal(uMsg.attachments.length, 2);

  // (f) userInput.items strips redundant boundary placeholder echo while preserving user literal @[Quote]
  const echoItemsStep = {
    userInput: {
      items: [
        { item: { textBlock: { content: 'echo target', label: 'Ref' } } },
        { text: '@[Ref] Follow up with keep @[Ref] literal' },
      ],
    },
  };
  const parsedEcho = extractUserMessageWithQuotes(echoItemsStep);
  assert.equal(parsedEcho.text, 'Follow up with keep @[Ref] literal');
  assert.deepEqual(parsedEcho.segments, [
    { type: 'quote', label: 'Ref', text: 'echo target' },
    { type: 'text', text: 'Follow up with keep @[Ref] literal' },
  ]);

  const precedingLiteralStep = {
    userInput: {
      items: [
        { text: '请对比 @[Quote] 的字面用法 ' },
        { item: { textBlock: { content: 'real code', label: 'Quote' } } },
      ],
    },
  };
  const parsedPrecedingLiteral = extractUserMessageWithQuotes(precedingLiteralStep);
  assert.deepEqual(parsedPrecedingLiteral.segments, [
    { type: 'text', text: '请对比 @[Quote] 的字面用法' },
    { type: 'quote', label: 'Quote', text: 'real code' },
  ]);
});

test('10. pendingUserMessages interleaved segments + mixed attachments dedup & order-sensitivity across Antigravity and Codex', async (t) => {
  const { tempRoot, appDataDir, stateDir, preCleanups } = createTempEnv(t, 'pt-dedup-segments-');
  const repoDir = join(tempRoot, 'repo-seg-dedup');
  initGitRepo(repoDir);
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'src', 'index.js'), 'export const ok = true;\n', 'utf8');
  const scopeKey = normalizeKey(repoDir);

  const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const pngB64 = PNG_BYTES.toString('base64');

  let rejectTextBlock = false;
  let forceLs503 = false;
  const ls = await startMockLsServer(t, (req, res, body) => {
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.end(
        JSON.stringify({
          conversation: {
            id: body.conversationId,
            state: { runState: 'RUN_STATE_IDLE', updateTime: new Date(Date.now() + 60_000).toISOString() },
          },
        }),
      );
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
      res.end(JSON.stringify({ generatorMetadata: [] }));
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
      res.end(
        JSON.stringify({
          clientModelConfigs: [
            {
              model: 'MODEL_SEG_MEDIA',
              label: 'Seg Media Model',
              modelOrAlias: { model: 'MODEL_SEG_MEDIA' },
              supportsImages: true,
              supportedMimeTypes: ['image/png', 'image/jpeg'],
              isDefault: true,
            },
          ],
        }),
      );
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      if (forceLs503) {
        res.statusCode = 503;
        res.end(JSON.stringify({ message: 'unavailable' }));
        return;
      }
      if (rejectTextBlock && body.items?.some((it) => it.item?.textBlock)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ message: 'unknown field "textBlock"' }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const agentApiLog = join(tempRoot, 'agentapi-seg.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentApiLog);

  const codexLog = join(tempRoot, 'codex-seg.jsonl');
  const mockCodex = writeMockCodexCli(tempRoot, codexLog);
  saveSettings({ codex: { binaryPath: mockCodex } });

  const codexBaseMs = Date.now() - 300_000;
  const codexInitCreatedAt = new Date(codexBaseMs).toISOString();
  const codexInitEndedAt = new Date(codexBaseMs + 5_000).toISOString();
  const codexRunDir = join(stateDir, 'codex-runs', 'pt-seg-codex');
  const codexEventsFile = join(codexRunDir, 'events.jsonl');
  mkdirSync(codexRunDir, { recursive: true });
  writeFileSync(
    codexEventsFile,
    `${JSON.stringify({
      type: 'pt.turn_input',
      turn: 1,
      text: 'Initial Codex task',
      isBrief: true,
      createdAt: codexInitCreatedAt,
    })}\n${JSON.stringify({
      type: 'thread.started',
      thread_id: '019cf888-1111-7222-8333-abcdef123456',
    })}\n${JSON.stringify({
      type: 'item.completed',
      item: { id: 'm0', type: 'agent_message', text: 'Ready.' },
    })}\n${JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 },
    })}\n${JSON.stringify({
      type: 'pt.turn_exit',
      turn: 1,
      exitCode: 0,
      endedAt: codexInitEndedAt,
    })}\n`,
    'utf8',
  );

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    conversationId: 'conv-coord-seg',
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] Segments',
  };
  reg.threads['pt-seg-agy'] = {
    threadId: 'pt-seg-agy',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-seg-agy',
    coordinatorId: 'conv-coord-seg',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    modelEnum: 'MODEL_SEG_MEDIA',
    title: 'Segments AGY',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  reg.threads['pt-seg-codex'] = {
    threadId: 'pt-seg-codex',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: 'codex:pt-seg-codex',
    coordinatorId: 'conv-coord-seg',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    threadType: 'readonly',
    engine: 'codex',
    title: 'Segments Codex',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    codex: {
      sessionId: '019cf888-1111-7222-8333-abcdef123456',
      runDir: codexRunDir,
      eventsFile: codexEventsFile,
      turnSeq: 1,
      exitedTurnSeq: 1,
      exitedAt: codexInitEndedAt,
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      sandboxMode: 'read-only',
    },
  };
  saveRegistry(reg);

  const db = openStoreDb();
  preCleanups.push(async () => {
    for (let i = 0; i < 60; i++) {
      const row = db.prepare('SELECT codex_json FROM threads WHERE thread_id = ?').get('pt-seg-codex');
      const parsed = row?.codex_json ? JSON.parse(row.codex_json) : null;
      if (parsed?.turnSeq && parsed?.exitedTurnSeq >= parsed.turnSeq && parsed?.exitedAt) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  // (a) Antigravity native interleaved segments + mixed [workspace_file, image] attachments
  const segsA = [
    { type: 'quote', label: 'Quote', text: 'const x = 1;', sourceStepIndex: 2 },
    { type: 'text', text: '一致' },
    { type: 'quote', label: 'Quote', text: 'const y = 2;', sourceStepIndex: 2 },
    { type: 'text', text: '这里什么情况下是被预置覆盖' },
  ];
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    segments: segsA,
    attachments: [
      { kind: 'workspace_file', path: 'src/index.js' },
      { kind: 'image', name: 'ui.png', mimeType: 'image/png', dataBase64: pngB64 },
    ],
  });
  const lsSendA = ls.requests.find((r) => r.url.endsWith('/SendUserCascadeMessage'));
  assert.ok(lsSendA);
  assert.equal(
    lsSendA.body.items[0].text,
    '[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.)\n\n',
  );
  const pendingAgy1 = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  const pendingUser1 = pendingAgy1.items.filter((it) => it.kind === 'user');
  assert.equal(pendingUser1.length, 1);
  assert.equal(pendingUser1[0].pending, true);
  assert.deepEqual(pendingUser1[0].segments, segsA);
  assert.equal(pendingUser1[0].attachments.length, 2);

  // Flush native transcript (note media returned with image/jpeg & reversed relative to workspace_file)
  const segStep0Ts = new Date(Date.now() + 1_000).toISOString();
  writeTranscriptLogs(appDataDir, 'conv-seg-agy', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.) @[Quote] 一致 @[Quote 2] 这里什么情况下是被预置覆盖</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Quote] is a [Text Block]:',
        'const x = 1;',
        '@[Quote 2] is a [Text Block]:',
        'const y = 2;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      userInput: {
        media: [
          {
            mime_type: 'image/jpeg',
            uri: 'C:/demo/.gemini/antigravity/brain/conv-seg-agy/.user_uploaded/media_1_reencoded.jpg',
          },
        ],
      },
      created_at: segStep0Ts,
    },
  ]);
  const flushedAgy1 = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  const flushedUsers1 = flushedAgy1.items.filter((it) => it.kind === 'user');
  assert.equal(flushedUsers1.length, 1, 'Interleaved segments + mixed attachments must deduplicate without double bubble');
  assert.equal(Boolean(flushedUsers1[0].pending), false);
  assert.equal(flushedUsers1[0].text.includes('[Attached Workspace File:'), false);
  assert.equal(flushedUsers1[0].text, '一致\n这里什么情况下是被预置覆盖');
  assert.equal(flushedAgy1.thread.pendingUserMessages.length, 0);

  // (b) Same text + quotes in DIFFERENT segment order must NOT falsely deduplicate
  const segsReordered = [
    { type: 'text', text: '一致\n这里什么情况下是被预置覆盖' },
    { type: 'quote', label: 'Quote', text: 'const x = 1;' },
    { type: 'quote', label: 'Quote', text: 'const y = 2;' },
  ];
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    segments: segsReordered,
    attachments: [
      { kind: 'workspace_file', path: 'src/index.js' },
      { kind: 'image', name: 'ui.png', mimeType: 'image/png', dataBase64: pngB64 },
    ],
  });
  const pendingReordered = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  assert.equal(pendingReordered.items.filter((it) => it.kind === 'user').length, 2);
  assert.equal(pendingReordered.items.at(-1).pending, true);

  // Flush step 1 as LS textBlock fail-open Markdown (formatSegmentsAsMarkdown) -> still deduplicates!
  const segStep1Ts = new Date(Date.now() + 2_000).toISOString();
  writeTranscriptLogs(appDataDir, 'conv-seg-agy', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.) @[Quote] 一致 @[Quote 2] 这里什么情况下是被预置覆盖</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Quote] is a [Text Block]:',
        'const x = 1;',
        '@[Quote 2] is a [Text Block]:',
        'const y = 2;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      userInput: {
        media: [{ mime_type: 'image/png', uri: 'C:/demo/.gemini/antigravity/brain/conv-seg-agy/.user_uploaded/media_1.png' }],
      },
      created_at: segStep0Ts,
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.)\n\n${formatSegmentsAsMarkdown(segsReordered)}</USER_REQUEST>`,
      userInput: {
        media: [{ mime_type: 'image/png', uri: 'C:/demo/.gemini/antigravity/brain/conv-seg-agy/.user_uploaded/media_2.png' }],
      },
      created_at: segStep1Ts,
    },
  ]);
  const flushedReordered = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  assert.equal(flushedReordered.items.filter((it) => it.kind === 'user').length, 2);
  assert.equal(flushedReordered.thread.pendingUserMessages.length, 0);

  // (c) agentapi fallback sends formatSegmentsAsMarkdown and deduplicates
  forceLs503 = true;
  const segsAgentApi = [
    { type: 'quote', label: 'Quote', text: 'let k = 1;' },
    { type: 'text', text: 'first' },
    { type: 'quote', label: 'Quote', text: 'let m = 2;' },
    { type: 'text', text: 'second' },
  ];
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    segments: segsAgentApi,
  });
  const sentAgentArg = JSON.parse(readFileSync(agentApiLog, 'utf8').trim().split('\n').at(-1)).at(-1);
  assert.ok(sentAgentArg.includes('[Quote 1]') && sentAgentArg.includes('[Quote 2]'));

  const segStep2Ts = new Date(Date.now() + 3_000).toISOString();
  writeTranscriptLogs(appDataDir, 'conv-seg-agy', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.) @[Quote] 一致 @[Quote 2] 这里什么情况下是被预置覆盖</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Quote] is a [Text Block]:',
        'const x = 1;',
        '@[Quote 2] is a [Text Block]:',
        'const y = 2;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      userInput: {
        media: [{ mime_type: 'image/png', uri: 'C:/demo/.gemini/antigravity/brain/conv-seg-agy/.user_uploaded/media_1.png' }],
      },
      created_at: segStep0Ts,
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.)\n\n${formatSegmentsAsMarkdown(segsReordered)}</USER_REQUEST>`,
      userInput: {
        media: [{ mime_type: 'image/png', uri: 'C:/demo/.gemini/antigravity/brain/conv-seg-agy/.user_uploaded/media_2.png' }],
      },
      created_at: segStep1Ts,
    },
    {
      step_index: 2,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: `[Message] timestamp=${segStep2Ts} sender=agentapi priority=MESSAGE_PRIORITY_NORMAL content=${sentAgentArg}</SYSTEM_MESSAGE>`,
      created_at: segStep2Ts,
    },
  ]);
  const flushedAgentApi = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  assert.equal(flushedAgentApi.items.filter((it) => it.kind === 'user').length, 3);
  assert.equal(flushedAgentApi.thread.pendingUserMessages.length, 0);

  // (e) Literal @[Quote] preceding real quote in user prose deduplicates without double bubble
  forceLs503 = false;
  const literalPrefixSegs = [
    { type: 'text', text: '请对比 @[Quote] 的字面用法' },
    { type: 'quote', label: 'Quote', text: 'const realLiteralCheck = 1;' },
    { type: 'text', text: '和这里' },
  ];
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    segments: literalPrefixSegs,
  });
  const segStep3Ts = new Date(Date.now() + 4_000).toISOString();
  writeTranscriptLogs(appDataDir, 'conv-seg-agy', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.) @[Quote] 一致 @[Quote 2] 这里什么情况下是被预置覆盖</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Quote] is a [Text Block]:',
        'const x = 1;',
        '@[Quote 2] is a [Text Block]:',
        'const y = 2;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      userInput: {
        media: [{ mime_type: 'image/png', uri: 'C:/demo/.gemini/antigravity/brain/conv-seg-agy/.user_uploaded/media_1.png' }],
      },
      created_at: segStep0Ts,
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.)\n\n${formatSegmentsAsMarkdown(segsReordered)}</USER_REQUEST>`,
      userInput: {
        media: [{ mime_type: 'image/png', uri: 'C:/demo/.gemini/antigravity/brain/conv-seg-agy/.user_uploaded/media_2.png' }],
      },
      created_at: segStep1Ts,
    },
    {
      step_index: 2,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: `[Message] timestamp=${segStep2Ts} sender=agentapi priority=MESSAGE_PRIORITY_NORMAL content=${sentAgentArg}</SYSTEM_MESSAGE>`,
      created_at: segStep2Ts,
    },
    {
      step_index: 3,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>请对比 @[Quote] 的字面用法 @[Quote] 和这里</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Quote] is a [Text Block]:',
        'const realLiteralCheck = 1;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      created_at: segStep3Ts,
    },
  ]);
  const flushedLiteralPrefix = await getThreadMessages({ threadId: 'thr-001', workspacePath: repoDir });
  assert.equal(
    flushedLiteralPrefix.items.filter((it) => it.kind === 'user').length,
    4,
    'Literal @[Quote] preceding real quote must deduplicate cleanly without double bubble',
  );
  assert.equal(flushedLiteralPrefix.thread.pendingUserMessages.length, 0);

  // (d) Codex interleaved segments + mixed attachments: order-preserving Markdown prompt + pt.turn_input segments + dedup
  const codexSegs = [
    { type: 'quote', label: 'Quote', text: 'const a = 1;' },
    { type: 'text', text: '一致' },
    { type: 'quote', label: 'Quote', text: 'const b = 2;' },
    { type: 'text', text: '这里什么情况下是被预置覆盖' },
  ];
  await sendThreadMessage({
    threadId: 'thr-002',
    workspacePath: repoDir,
    segments: codexSegs,
    attachments: [
      { kind: 'workspace_file', path: 'src/index.js' },
      { kind: 'image', name: 'ui.png', mimeType: 'image/png', dataBase64: pngB64 },
    ],
  });
  for (let i = 0; i < 60; i++) {
    const row = db.prepare('SELECT codex_json FROM threads WHERE thread_id = ?').get('pt-seg-codex');
    const parsed = row?.codex_json ? JSON.parse(row.codex_json) : null;
    if (parsed?.exitedTurnSeq >= 2 && parsed?.exitedAt) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const codexInvocations = readFileSync(codexLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(
    codexInvocations.at(-1).promptText,
    '[Attached Workspace File: src/index.js] (Please read this file inside the current workspace/worktree.)\n\n[Quote 1]\n> const a = 1;\n一致\n\n[Quote 2]\n> const b = 2;\n这里什么情况下是被预置覆盖',
  );
  const codexEvents = readFileSync(codexEventsFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const turn2Input = codexEvents.find((ev) => ev?.type === 'pt.turn_input' && ev.turn === 2);
  assert.ok(turn2Input);
  assert.deepEqual(turn2Input.segments, codexSegs);
  assert.equal(turn2Input.attachments.length, 2);

  const codexMsgOut = await getThreadMessages({ threadId: 'thr-002', workspacePath: repoDir });
  const codexUsers = codexMsgOut.items.filter((it) => it.kind === 'user');
  assert.equal(codexUsers.length, 2);
  assert.equal(codexUsers[1].pending, undefined);
  assert.deepEqual(codexUsers[1].segments, codexSegs);
  assert.equal(codexUsers[1].attachments.length, 2);
  assert.equal(codexMsgOut.thread.pendingUserMessages.length, 0);
});

test('11. Sidecar POST /api/thread_send segments E2E validation, interleaved delivery, and backward compat with quotes[]', async (t) => {
  const { tempRoot, geminiDir, appDataDir, codexHome } = createTempEnv(t, 'pt-e2e-segments-');
  const repoDir = join(tempRoot, 'repo-e2e-seg');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  const ls = await startMockLsServer(t, (req, res, body) => {
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.end(
        JSON.stringify({
          conversation: {
            id: body.conversationId,
            state: { runState: 'RUN_STATE_IDLE', updateTime: new Date(Date.now() + 60_000).toISOString() },
          },
        }),
      );
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
      res.end(JSON.stringify({ generatorMetadata: [] }));
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await initCoordinator({
    workspacePath: repoDir,
    conversationId: 'conv-coord-e2e-seg',
    title: '[Coordinator] E2E Segments',
  });
  const reg = loadRegistry();
  reg.threads['pt-e2e-seg-1'] = {
    threadId: 'pt-e2e-seg-1',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-e2e-seg-1',
    coordinatorId: 'conv-coord-e2e-seg',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'E2E Segments Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  saveRegistry(reg);
  closeStoreDb();

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    codexHome,
    lsAddress: ls.address,
  });

  // (a) Invalid segments rejected with 400 invalid_request while apiRevision=28 & capabilities=38 remain unchanged
  const badCases = [
    { segments: 'not-json' },
    { segments: { type: 'text', text: 'obj' } },
    { segments: [{ type: 'unknown', text: 'bad' }] },
    { segments: [{ type: 'quote', text: 'q', sourceStepIndex: -1 }] },
    { segments: Array.from({ length: MESSAGE_QUOTE_MAX_ITEMS + 1 }, (_, i) => ({ type: 'quote', text: `q-${i}` })) },
    { segments: Array.from({ length: MESSAGE_SEGMENT_MAX_ITEMS + 1 }, () => ({ type: 'text', text: 'x' })) },
    { segments: [{ type: 'text', text: 'A'.repeat(2 * 1024 * 1024 + 128) }] },
    { message: '', quotes: [], segments: [{ type: 'text', text: '   ' }] },
  ];
  for (const payload of badCases) {
    const res = await sidecar.request('/api/thread_send', {
      method: 'POST',
      body: {
        threadId: 'thr-001',
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-e2e-seg',
        ...payload,
      },
    });
    assert.equal(res.json.ok, false);
    assert.equal(res.json.statusCode, 400);
    assert.equal(res.json.errorCode, 'invalid_request');
    assert.equal(res.json.serverInfo.apiRevision, 38);
    assert.equal(res.json.serverInfo.capabilities.length, 48);
  }

  // (b) Valid interleaved segments -> LS receives interleaved items, /api/thread_messages returns pending segments, then deduplicates after flush
  const sentSegments = [
    { type: 'quote', label: 'Quote', text: 'const x = 1;', sourceStepIndex: 1 },
    { type: 'text', text: '一致' },
    { type: 'quote', label: 'Snippet', text: 'const y = 2;', sourceStepIndex: 3 },
    { type: 'text', text: '这里什么情况下是被预置覆盖' },
  ];
  const segSend = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'thr-001',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-e2e-seg',
      segments: sentSegments,
    },
  });
  assert.equal(segSend.json.ok, true, JSON.stringify(segSend.json));
  const lsSendReq = ls.requests.find((r) => r.url.endsWith('/SendUserCascadeMessage'));
  assert.ok(lsSendReq);
  assert.deepEqual(lsSendReq.body.items, [
    { item: { textBlock: { content: 'const x = 1;', label: 'Quote' } } },
    { text: ' 一致 ' },
    { item: { textBlock: { content: 'const y = 2;', label: 'Snippet' } } },
    { text: ' 这里什么情况下是被预置覆盖' },
  ]);

  const pendingMsgs = await sidecar.request(
    `/api/thread_messages?threadId=thr-001&workspacePath=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-e2e-seg`,
  );
  assert.equal(pendingMsgs.json.ok, true);
  assert.equal(pendingMsgs.json.items.length, 1);
  assert.equal(pendingMsgs.json.items[0].pending, true);
  assert.deepEqual(pendingMsgs.json.items[0].segments, sentSegments);

  writeTranscriptLogs(appDataDir, 'conv-e2e-seg-1', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: [
        '<USER_REQUEST>@[Quote] 一致 @[Snippet] 这里什么情况下是被预置覆盖</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        '@[Quote] is a [Text Block]:',
        'const x = 1;',
        '@[Snippet] is a [Text Block]:',
        'const y = 2;',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      created_at: new Date(Date.now() + 1_000).toISOString(),
    },
  ]);

  const flushedMsgs = await sidecar.request(
    `/api/thread_messages?threadId=thr-001&workspacePath=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-e2e-seg`,
  );
  assert.equal(flushedMsgs.json.ok, true);
  assert.equal(flushedMsgs.json.items.length, 1);
  assert.equal(Boolean(flushedMsgs.json.items[0].pending), false);
  assert.deepEqual(flushedMsgs.json.items[0].segments, [
    { type: 'quote', label: 'Quote', text: 'const x = 1;' },
    { type: 'text', text: '一致' },
    { type: 'quote', label: 'Snippet', text: 'const y = 2;' },
    { type: 'text', text: '这里什么情况下是被预置覆盖' },
  ]);

  // (c) Backward compatibility: legacy quotes[] + message without segments still works cleanly
  ls.requests.length = 0;
  const legacySend = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'thr-001',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-e2e-seg',
      message: 'Legacy follow-up',
      quotes: [{ label: 'Quote', text: 'legacy q' }],
    },
  });
  assert.equal(legacySend.json.ok, true);
  const legacyReq = ls.requests.find((r) => r.url.endsWith('/SendUserCascadeMessage'));
  assert.deepEqual(legacyReq.body.items, [
    { item: { textBlock: { content: 'legacy q', label: 'Quote' } } },
    { text: ' Legacy follow-up' },
  ]);

  // (d) 20 interleaved quotes (40 segments <= 64, <= 24000 chars) pass validation and reach LS intact
  ls.requests.length = 0;
  const twentySegments = [];
  for (let i = 0; i < 20; i++) {
    twentySegments.push({ type: 'quote', label: `Q${i + 1}`, text: `twenty-quote-${i + 1}` });
    twentySegments.push({ type: 'text', text: `note-${i + 1}` });
  }
  const twentySend = await sidecar.request('/api/thread_send', {
    method: 'POST',
    body: {
      threadId: 'thr-001',
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-e2e-seg',
      segments: twentySegments,
    },
  });
  assert.equal(twentySend.json.ok, true, JSON.stringify(twentySend.json));
  const twentyLsReq = ls.requests.find((r) => r.url.endsWith('/SendUserCascadeMessage'));
  assert.ok(twentyLsReq);
  assert.equal(twentyLsReq.body.items.filter((it) => it.item?.textBlock).length, 20);
});
