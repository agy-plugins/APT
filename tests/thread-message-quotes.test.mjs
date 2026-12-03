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
  formatQuotesAsMarkdown,
  isTextBlockRejectionError,
  normalizeMessageQuotes,
  resetLsEndpointCache,
  resetModelConfigCache,
  sendUserCascadeMessage,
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

test('1. normalizeMessageQuotes & formatQuotesAsMarkdown: filtering, CRLF normalization, 6000/5/16000 caps, dedup, label sanitization, and markdown formatting', () => {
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

  // Max 5 items cap
  const sixItems = Array.from({ length: 6 }, (_, i) => ({
    text: `item-${i}`,
    label: `Q${i}`,
  }));
  const fiveRes = normalizeMessageQuotes(sixItems);
  assert.equal(fiveRes.length, 5);
  assert.deepEqual(
    fiveRes.map((q) => q.text),
    ['item-0', 'item-1', 'item-2', 'item-3', 'item-4'],
  );

  // Total 16000-char cap truncates the last fitting item safely
  const threeBig = [
    { text: 'a'.repeat(6000), label: 'A' },
    { text: 'b'.repeat(6000), label: 'B' },
    { text: 'c'.repeat(6000), label: 'C' },
    { text: 'd'.repeat(100), label: 'D' },
  ];
  const capped = normalizeMessageQuotes(threeBig);
  assert.equal(capped.length, 3);
  assert.equal(capped[0].text.length, 6000);
  assert.equal(capped[1].text.length, 6000);
  assert.equal(capped[2].text.length, 4000);
  assert.equal(
    capped.reduce((sum, q) => sum + q.text.length, 0),
    16000,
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
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T12:00:00Z' },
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
      created_at: '2026-12-03T12:00:01.000Z',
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
      created_at: '2026-12-03T12:00:01.000Z',
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>> const fb = true;\n\nFail-open follow-up</USER_REQUEST>',
      created_at: '2026-12-03T12:00:30.000Z',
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
      created_at: '2026-12-03T12:00:01.000Z',
    },
    {
      step_index: 1,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>> const fb = true;\n\nFail-open follow-up</USER_REQUEST>',
      created_at: '2026-12-03T12:00:30.000Z',
    },
    {
      step_index: 2,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: `[Message] timestamp=2026-12-03T12:01:00Z sender=agentapi priority=MESSAGE_PRIORITY_NORMAL content=${sentViaAgentApi}</SYSTEM_MESSAGE>`,
      created_at: '2026-12-03T12:01:00.000Z',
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
            state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-03T12:00:00Z' },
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
  assert.equal(emptyBoth.json.serverInfo.apiRevision, 24);
  assert.equal(emptyBoth.json.serverInfo.capabilities.length, 31);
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
