import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { closeStoreDb, openStoreDb } from '../lib/db.mjs';
import {
  extractContextDetailFromGeneratorMetadata,
  extractUsageFromGeneratorMetadata,
  getThreadContextDetail,
  parseProtoDurationMs,
  resetLsEndpointCache,
  resetThreadContextDetailCache,
} from '../lib/ls-client.mjs';
import {
  reduceExternalCodexRollout,
  resetExternalCodexSessionsCache,
} from '../lib/engines/codex-external-sessions.mjs';
import { getCodexEventsPath } from '../lib/engines/codex-events.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function writeRollout(sessionsRoot, relDateDir, filename, lines) {
  const dir = join(sessionsRoot, relDateDir);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  const body = `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

async function startMockLs(t, { projects = {}, conversations = {}, generatorMetadataByCascade = new Map() } = {}) {
  let genMetaRequests = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    let payload = {};
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      payload = {};
    }
    res.setHeader('Content-Type', 'application/json');

    if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData') {
      res.end(
        JSON.stringify({
          clientModelConfigs: [
            {
              label: 'Gemini 4 Neon (XHigh)',
              modelId: 'gemini-4-neon-xhigh',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M528' },
            },
          ],
        }),
      );
      return;
    }

    if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectoryGeneratorMetadata') {
      genMetaRequests++;
      const entry = generatorMetadataByCascade.get(payload.cascadeId);
      res.end(JSON.stringify({ generatorMetadata: Array.isArray(entry) ? entry : [] }));
      return;
    }

    if (req.url === '/exa.language_server_pb.LanguageServerService/ReadProject') {
      const name = projects[payload.id] || '';
      res.end(JSON.stringify(name ? { project: { id: payload.id, name } } : {}));
      return;
    }

    if (req.url === '/product.v1.ConversationService/GetConversation') {
      const conv = conversations[payload.conversationId] || null;
      if (!conv) {
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 'not_found', message: 'conversation not found' }));
        return;
      }
      res.end(JSON.stringify({ conversation: conv }));
      return;
    }

    if (req.url === '/product.v1.ConversationService/ListConversations') {
      res.end(JSON.stringify({ conversations: Object.values(conversations) }));
      return;
    }

    res.end(JSON.stringify({}));
  });

  await new Promise((resolveFn) => server.listen(0, '127.0.0.1', resolveFn));
  const addr = server.address();
  t.after(() => new Promise((resolveFn) => server.close(resolveFn)));
  return {
    address: `127.0.0.1:${addr.port}`,
    getGenMetaRequests: () => genMetaRequests,
    close: () => new Promise((resolveFn) => server.close(resolveFn)),
  };
}

async function startSidecarHttpServer(t, { tempRoot, geminiDir, appDataDir, codexHome, lsAddress = '' }) {
  const sdkStub = join(tempRoot, 'sdk-stub.mjs');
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
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);

const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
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
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 405, error: 'Method Not Allowed' }));
    return;
  }
  const data = Object.fromEntries(u.searchParams.entries());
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
    env: {
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      CODEX_HOME: codexHome,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: lsAddress ? 'test-ctx-csrf' : '',
      PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
      APT_FORBID_DEFAULT_HOST_STATE_DIR: '1',
    },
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
    async get(pathWithQuery) {
      const res = await fetch(`http://127.0.0.1:${port}${pathWithQuery}`);
      const json = await res.json();
      return { status: res.status, json };
    },
  };
}

test('Static hygiene: strict LF, zero U+00B7, zero execFileSync in main.mjs, zero child_process in codex-external-sessions.mjs', () => {
  const files = [
    'lib/ls-client.mjs',
    'lib/engines/codex-external-sessions.mjs',
    'lib/store.mjs',
    'sidecars/threads/main.mjs',
    'tests/thread-context-detail.test.mjs',
  ];
  for (const rel of files) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.equal(src.includes('\r'), false, `${rel} must use strict LF line endings`);
    assert.equal(src.includes('\u00b7'), false, `${rel} must not contain U+00B7 middle dot`);
  }
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/);
  assert.match(mainSrc, /const SERVER_API_REVISION = 27;/);
  assert.match(mainSrc, /app\.api\(\s*['"]\/api\/thread_context_detail['"]\s*,\s*handleThreadContextDetail\s*,\s*['"]GET['"]\s*\)/);

  const extSrc = readFileSync(join(REPO_ROOT, 'lib/engines/codex-external-sessions.mjs'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  assert.doesNotMatch(extSrc, /\bchild_process\b/);
  assert.doesNotMatch(extSrc, /\b(?:execSync|execFileSync|spawnSync|spawn|execFile)\b/);
});

test('parseProtoDurationMs & extractUsageFromGeneratorMetadata extract lightweight speed/split scalars without tokenBreakdown bloat', () => {
  assert.equal(parseProtoDurationMs('5.484060200s'), 5484);
  assert.equal(parseProtoDurationMs('3.235932800s'), 3236);
  assert.equal(parseProtoDurationMs('250ms'), 250);
  assert.equal(parseProtoDurationMs('1.5e-2s'), 15);
  assert.equal(parseProtoDurationMs({ seconds: 2, nanos: 500_000_000 }), 2500);
  assert.equal(parseProtoDurationMs({ seconds: '4', nanos: 125_000_000 }), 4125);
  assert.equal(parseProtoDurationMs(1820), 1820);
  assert.equal(parseProtoDurationMs('0s'), 0);
  assert.equal(parseProtoDurationMs('-1.5s'), 0);
  assert.equal(parseProtoDurationMs(null), 0);
  assert.equal(parseProtoDurationMs(undefined), 0);
  assert.equal(parseProtoDurationMs(NaN), 0);
  assert.equal(parseProtoDurationMs({}), 0);
  assert.equal(parseProtoDurationMs([]), 0);
  assert.equal(parseProtoDurationMs('not-a-duration'), 0);

  const generatorMetadata = [
    // Valid sample 1: 100 tok / 1.0s = 100.0
    {
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        timeToFirstToken: '1.100s',
        streamingDuration: '1.000s',
        usage: { inputTokens: '1000', cacheReadTokens: '10000', outputTokens: '100', thinkingOutputTokens: '60', responseOutputTokens: '40' },
        chatStartMetadata: { checkpointIndex: -1, contextWindowMetadata: { estimatedTokensUsed: 11200, maxContextTokens: 512000 } },
      },
    },
    // Short duration sample (filtered: 0.18s < 0.25s)
    {
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        timeToFirstToken: '0.500s',
        streamingDuration: '0.180s',
        usage: { inputTokens: '200', cacheReadTokens: '11000', outputTokens: '200' },
      },
    },
    // Valid sample 2: 300 tok / 2.0s = 150.0
    {
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        timeToFirstToken: '1.400s',
        streamingDuration: '2.000s',
        usage: { inputTokens: '500', cacheReadTokens: '11200', outputTokens: '300', thinkingOutputTokens: '180', responseOutputTokens: '120' },
      },
    },
    // Low output sample (filtered: 20 < 32)
    {
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        timeToFirstToken: '0.400s',
        streamingDuration: '2.000s',
        usage: { inputTokens: '100', cacheReadTokens: '11500', outputTokens: '20' },
      },
    },
    // Valid sample 3: 400 tok / 2.0s = 200.0
    {
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        timeToFirstToken: '1.600s',
        streamingDuration: '2.000s',
        usage: { inputTokens: '800', cacheReadTokens: '11600', outputTokens: '400', thinkingOutputTokens: '250', responseOutputTokens: '150' },
      },
    },
    // Valid sample 4: 500 tok / 2.5s = 200.0 + tokenBreakdown present (must NOT leak into usage!)
    {
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        timeToFirstToken: '1.820s',
        streamingDuration: '2.500s',
        usage: { inputTokens: '2345', cacheReadTokens: '77876', outputTokens: '500', thinkingOutputTokens: '310', responseOutputTokens: '190' },
        chatStartMetadata: {
          checkpointIndex: 0,
          contextWindowMetadata: {
            estimatedTokensUsed: 89323,
            maxContextTokens: 512000,
            tokenBreakdown: {
              totalTokens: 89323,
              groups: [
                {
                  type: 'TOKEN_TYPE_CHAT_MESSAGES',
                  name: 'Chat Messages',
                  numTokens: 65684,
                  children: [{ name: '0: USER_INPUT', numTokens: 500 }],
                },
              ],
            },
          },
        },
      },
    },
  ];

  const usage = extractUsageFromGeneratorMetadata({ generatorMetadata });
  assert.ok(usage);
  assert.equal(usage.estimatedTokensUsed, 89323);
  assert.equal(usage.lastInputTokens, 2345);
  assert.equal(usage.lastCacheReadTokens, 77876);
  assert.equal(usage.lastOutputTokens, 500);
  assert.equal(usage.thinkingOutputTokens, 310);
  assert.equal(usage.responseOutputTokens, 190);
  assert.equal(usage.contextTokens, 80221);
  assert.equal(usage.compactLimit, 512000);
  assert.equal(usage.compactPercent, 16);
  assert.equal(usage.compactCount, 1);

  // Speed: valid samples are #1 (100/1.0s), #2 (300/2.0s), #3 (400/2.0s), #4 (500/2.5s)
  assert.equal(usage.speedSampleCount, 4);
  assert.equal(usage.latestTokPerSec, 200);
  // Last 3 valid: (300 + 400 + 500) / (2.0 + 2.0 + 2.5) = 1200 / 6.5 = 184.615 -> 184.6
  assert.equal(usage.windowTokPerSec, 184.6);
  // All 4 valid: (100 + 300 + 400 + 500) / (1.0 + 2.0 + 2.0 + 2.5) = 1300 / 7.5 = 173.333 -> 173.3
  assert.equal(usage.avgTokPerSec, 173.3);
  assert.equal(usage.latestTtftMs, 1820);
  assert.equal(usage.latestStreamingMs, 2500);

  // Must NEVER serialize tokenBreakdown, groups, or children into SQLite usage_json
  assert.equal('tokenBreakdown' in usage, false);
  assert.equal('groups' in usage, false);
  assert.equal('children' in usage, false);
  const serialized = JSON.stringify(usage);
  assert.equal(serialized.includes('tokenBreakdown'), false);
  assert.equal(serialized.includes('CHAT_MESSAGES'), false);

  // All samples filtered -> speed falls back cleanly to 0
  const filteredOnly = extractUsageFromGeneratorMetadata({
    generatorMetadata: [
      {
        chatModel: {
          streamingDuration: '0.100s',
          timeToFirstToken: '0.200s',
          usage: { inputTokens: '100', cacheReadTokens: '200', outputTokens: '50' },
        },
      },
      {
        chatModel: {
          streamingDuration: '2.000s',
          timeToFirstToken: '0.300s',
          usage: { inputTokens: '100', cacheReadTokens: '200', outputTokens: '20' },
        },
      },
    ],
  });
  assert.equal(filteredOnly.speedSampleCount, 0);
  assert.equal(filteredOnly.latestTokPerSec, 0);
  assert.equal(filteredOnly.windowTokPerSec, 0);
  assert.equal(filteredOnly.avgTokPerSec, 0);
  assert.equal(filteredOnly.latestTtftMs, 300);
  assert.equal(filteredOnly.latestStreamingMs, 2000);
});

test('extractContextDetailFromGeneratorMetadata maps all 9 groups, truncates children to Top 12, computes percents, and handles empty fallback', () => {
  const manyChildren = Array.from({ length: 18 }, (_, idx) => ({
    name: `step_${idx + 1}`,
    numTokens: (idx + 1) * 100,
    extraBlob: 'should-not-pass-through',
  }));

  const genMeta = [
    {
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        timeToFirstToken: '1.2s',
        streamingDuration: '2.5s',
        usage: {
          inputTokens: '2345',
          cacheReadTokens: '77876',
          outputTokens: '1240',
          thinkingOutputTokens: '620',
          responseOutputTokens: '620',
        },
        chatStartMetadata: {
          checkpointIndex: 2,
          contextWindowMetadata: {
            estimatedTokensUsed: 89323,
            maxContextTokens: 512000,
            truncationReason: 'HISTORY_TRIMMED',
            tokenBreakdown: {
              totalTokens: 89323,
              groups: [
                { type: 'TOKEN_TYPE_CHAT_MESSAGES', name: 'Chat Messages', numTokens: 65684, children: manyChildren },
                { type: 'TOKEN_TYPE_SYSTEM_PROMPT', name: 'System Prompt', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 4200, children: [] },
                { type: 'TOKEN_TYPE_TOOLS', name: 'Tools', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 8400, children: [] },
                { type: 'TOKEN_TYPE_SUBAGENTS', name: 'Subagents', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 2800, children: [] },
                { type: 'TOKEN_TYPE_SKILLS', name: 'Skills', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 1700, children: [] },
                { type: 'TOKEN_TYPE_RULES', name: 'Rules', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 2400, children: [] },
                { type: 'TOKEN_TYPE_PLUGINS', name: 'Plugins', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 1500, children: [] },
                { type: 'TOKEN_TYPE_MCP_TOOLS', name: 'Mcp Tools', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 600, children: [] },
                { type: 'TOKEN_TYPE_FUTURE_CUSTOM', name: 'Custom Misc', numTokens: 2039, children: [] },
              ],
            },
          },
        },
      },
    },
    // Trailing entry WITHOUT tokenBreakdown: must preserve previous tokenBreakdown
    {
      chatModel: {
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        usage: { inputTokens: '0', cacheReadTokens: '0', outputTokens: '0' },
      },
    },
  ];

  const detail = extractContextDetailFromGeneratorMetadata(genMeta, { modelName: 'Gemini 4 Neon (XHigh)' });
  assert.equal(detail.modelName, 'Gemini 4 Neon (XHigh)');
  assert.deepEqual(detail.context, {
    usedTokens: 80221,
    estimatedTokensUsed: 89323,
    maxTokens: 512000,
    percent: 15.7,
    remainingTokens: 431779,
    remainingPercent: 84.3,
    compactCount: 1,
    truncationReason: 'HISTORY_TRIMMED',
    basis: 'reported',
  });
  assert.deepEqual(detail.turnSplit, {
    cacheReadTokens: 77876,
    cacheReadPercent: 97.1,
    newInputTokens: 2345,
    newInputPercent: 2.9,
    outputTokens: 1240,
    thinkingOutputTokens: 620,
    responseOutputTokens: 620,
  });
  assert.deepEqual(detail.totals, {
    totalTokens: 81461,
    inputTokens: 2345,
    cacheReadTokens: 77876,
    outputTokens: 1240,
    reasoningOutputTokens: 620,
  });
  assert.equal(detail.speed.supported, true);
  assert.equal(detail.speed.latestTokPerSec, 496);
  assert.equal(detail.breakdown.supported, true);
  assert.equal(detail.breakdown.totalTokens, 89323);
  assert.deepEqual(
    detail.breakdown.groups.map((g) => g.key),
    [
      'chat_messages',
      'system_prompt',
      'tools',
      'subagents',
      'skills',
      'rules',
      'plugins',
      'mcp_tools',
      'other',
    ],
  );
  assert.equal(detail.breakdown.groups[0].percent, 12.8);
  assert.equal(detail.breakdown.groups[0].children.length, 12);
  assert.deepEqual(detail.breakdown.groups[0].children[0], { name: 'step_18', numTokens: 1800 });
  assert.deepEqual(detail.breakdown.groups[0].children[11], { name: 'step_7', numTokens: 700 });
  assert.equal('extraBlob' in detail.breakdown.groups[0].children[0], false);

  // When maxContextTokens is 0, percent falls back to breakdown totalTokens
  const noMax = extractContextDetailFromGeneratorMetadata({
    generatorMetadata: [
      {
        chatModel: {
          chatStartMetadata: {
            contextWindowMetadata: {
              tokenBreakdown: {
                totalTokens: 1000,
                groups: [{ name: 'A', numTokens: 250 }],
              },
            },
          },
        },
      },
    ],
  });
  assert.equal(noMax.context.maxTokens, 0);
  assert.equal(noMax.context.percent, null);
  assert.equal(noMax.context.remainingTokens, 0);
  assert.equal(noMax.context.remainingPercent, null);
  assert.equal(noMax.breakdown.groups[0].key, 'other');
  assert.equal(noMax.breakdown.groups[0].percent, 25);

  // Null / empty graceful fallback
  const emptyDetail = extractContextDetailFromGeneratorMetadata(null, { modelName: 'Fallback Model' });
  assert.equal(emptyDetail.modelName, 'Fallback Model');
  assert.equal(emptyDetail.breakdown.supported, false);
  assert.deepEqual(emptyDetail.breakdown.groups, []);
  assert.equal(emptyDetail.speed.supported, false);
  assert.equal(emptyDetail.context.usedTokens, 0);
  assert.equal(emptyDetail.context.basis, 'none');
});

test('codex-external-sessions prefers last_token_usage over cumulative total_token_usage and dynamically updates model_context_window', () => {
  // 1. Long session: cumulative input_tokens (1,500,000) exceeds window (258,400),
  //    while last_token_usage.input_tokens (80,221) is accurate (~31%).
  //    Also model_context_window dynamically updates: 128000 -> 200000 -> 258400 -> 272000.
  const events = [
    {
      timestamp: '2026-12-03T01:00:00Z',
      type: 'session_meta',
      payload: {
        id: '019a0000-1111-7000-8000-000000000001',
        cwd: '/repo/project',
        context_window: 128000,
      },
    },
    {
      timestamp: '2026-12-03T01:00:01Z',
      type: 'event_msg',
      payload: {
        type: 'task_started',
        model_context_window: 200000,
      },
    },
    {
      timestamp: '2026-12-03T01:00:10Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 258400,
          total_token_usage: {
            input_tokens: 400000,
            cached_input_tokens: 350000,
            output_tokens: 10000,
            reasoning_output_tokens: 4000,
            total_tokens: 410000,
          },
          last_token_usage: {
            input_tokens: 140000,
            cached_input_tokens: 130000,
            output_tokens: 1000,
            reasoning_output_tokens: 400,
            total_tokens: 141000,
          },
        },
      },
    },
    // Explicit compaction + sharp context drop
    {
      timestamp: '2026-12-03T01:05:00Z',
      type: 'event_msg',
      payload: {
        type: 'context_compacted',
      },
    },
    {
      timestamp: '2026-12-03T01:10:00Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 272000,
          total_token_usage: {
            input_tokens: 1500000,
            cached_input_tokens: 1400000,
            output_tokens: 35000,
            reasoning_output_tokens: 12000,
            total_tokens: 1535000,
          },
          last_token_usage: {
            input_tokens: 80221,
            cached_input_tokens: 77876,
            output_tokens: 1240,
            reasoning_output_tokens: 620,
            total_tokens: 81461,
          },
        },
      },
    },
    // Null info ping should NOT clobber previous token usage
    {
      timestamp: '2026-12-03T01:10:05Z',
      type: 'event_msg',
      payload: { type: 'token_count', info: null },
    },
  ];

  const reduced = reduceExternalCodexRollout(events);
  assert.equal(reduced.meta.contextWindow, 272000);
  assert.ok(reduced.usage);
  assert.equal(reduced.usage.usageBasis, 'last_turn');
  assert.equal(reduced.usage.contextTokens, 80221);
  assert.equal(reduced.usage.lastInputTokens, 2345);
  assert.equal(reduced.usage.lastCacheReadTokens, 77876);
  assert.equal(reduced.usage.lastOutputTokens, 1240);
  assert.equal(reduced.usage.lastReasoningOutputTokens, 620);
  assert.equal(reduced.usage.compactLimit, 272000);
  assert.equal(reduced.usage.compactPercent, 29);
  assert.equal(reduced.usage.compactCount, 1);
  assert.equal(reduced.usage.totalInputTokens, 100000);
  assert.equal(reduced.usage.totalCacheReadTokens, 1400000);
  assert.equal(reduced.usage.totalOutputTokens, 35000);
  assert.equal(reduced.usage.reasoningOutputTokens, 12000);
  assert.equal(reduced.usage.totalTokens, 1535000);

  // 2. Legacy token_usage_record with both thread_token_usage and payload.usage
  const legacyTurnRecord = reduceExternalCodexRollout([
    {
      timestamp: '2026-12-03T02:00:00Z',
      type: 'token_usage_record',
      payload: {
        model_context_window: 200000,
        thread_token_usage: {
          input_tokens: 500000,
          cached_input_tokens: 450000,
          output_tokens: 20000,
          reasoning_output_tokens: 5000,
        },
        usage: {
          input_tokens: 45000,
          cached_input_tokens: 40000,
          output_tokens: 800,
          reasoning_output_tokens: 300,
        },
      },
    },
  ]);
  assert.equal(legacyTurnRecord.usage.usageBasis, 'last_turn');
  assert.equal(legacyTurnRecord.usage.contextTokens, 45000);
  assert.equal(legacyTurnRecord.usage.lastInputTokens, 5000);
  assert.equal(legacyTurnRecord.usage.lastCacheReadTokens, 40000);
  assert.equal(legacyTurnRecord.usage.compactLimit, 200000);
  assert.equal(legacyTurnRecord.usage.compactPercent, 23);
  assert.equal(legacyTurnRecord.usage.totalTokens, 520000);

  // 3. Fallback to total_token_usage only when last_token_usage is absent
  const fallbackOnly = reduceExternalCodexRollout([
    {
      timestamp: '2026-12-03T03:00:00Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 128000,
          total_token_usage: { input_tokens: 30000, cached_input_tokens: 20000, output_tokens: 1200 },
        },
      },
    },
  ]);
  assert.equal(fallbackOnly.usage.usageBasis, 'turn_cumulative');
  assert.equal(fallbackOnly.usage.contextTokens, 30000);
  assert.equal(fallbackOnly.usage.compactLimit, 128000);
  assert.equal(fallbackOnly.usage.compactPercent, 23);
});

test('GET /api/thread_context_detail E2E: fail-closed isolation, Antigravity LS + cache + offline fallback, managed Codex, external Codex', async (t) => {
  const tempRoot = makeTestTempDir('pt-ctx-detail-');
  t.after(() => removeTestTempDir(tempRoot));

  const geminiDir = join(tempRoot, 'gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const codexHome = join(tempRoot, 'codex-home');
  const sessionsDir = join(codexHome, 'sessions');
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);

  const extSidA = '019a0000-aaaa-7000-8000-000000000011';
  const extSidB = '019a0000-bbbb-7000-8000-000000000022';
  const codexManagedSid = '019a0000-cccc-7000-8000-000000000033';
  const codexRolloutSid = '019a0000-dddd-7000-8000-000000000044';

  writeRollout(sessionsDir, '2026/12/03', `rollout-2026-12-03T01-05-00-${codexRolloutSid}.jsonl`, [
    {
      timestamp: '2026-12-03T01:05:00Z',
      type: 'session_meta',
      payload: { id: codexRolloutSid, cwd: repoA, context_window: 200000 },
    },
    {
      timestamp: '2026-12-03T01:05:10Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 272000,
          total_token_usage: {
            input_tokens: 180000,
            cached_input_tokens: 165000,
            output_tokens: 4500,
            reasoning_output_tokens: 1500,
          },
          last_token_usage: {
            input_tokens: 54000,
            cached_input_tokens: 50000,
            output_tokens: 900,
            reasoning_output_tokens: 300,
          },
        },
      },
    },
  ]);

  writeRollout(sessionsDir, '2026/12/03', `rollout-2026-12-03T01-00-00-${extSidA}.jsonl`, [
    {
      timestamp: '2026-12-03T01:00:00Z',
      type: 'session_meta',
      payload: { id: extSidA, cwd: repoA, context_window: 128000, source: 'cli' },
    },
    {
      timestamp: '2026-12-03T01:00:01Z',
      type: 'turn_context',
      payload: { cwd: repoA, model: 'gpt-5.4', effort: 'xhigh' },
    },
    {
      timestamp: '2026-12-03T01:00:05Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Check external context' },
    },
    {
      timestamp: '2026-12-03T01:00:10Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 272000,
          total_token_usage: {
            input_tokens: 900000,
            cached_input_tokens: 850000,
            output_tokens: 15000,
            reasoning_output_tokens: 6000,
            total_tokens: 915000,
          },
          last_token_usage: {
            input_tokens: 68000,
            cached_input_tokens: 64000,
            output_tokens: 1000,
            reasoning_output_tokens: 400,
            total_tokens: 69000,
          },
        },
      },
    },
  ]);

  writeRollout(sessionsDir, '2026/12/03', `rollout-2026-12-03T01-00-00-${extSidB}.jsonl`, [
    {
      timestamp: '2026-12-03T01:00:00Z',
      type: 'session_meta',
      payload: { id: extSidB, cwd: repoB, context_window: 200000 },
    },
    {
      timestamp: '2026-12-03T01:00:10Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          model_context_window: 200000,
          last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200 },
          total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 200 },
        },
      },
    },
  ]);

  const genMetaByCascade = new Map([
    [
      'conv-agy-a',
      [
        {
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon (XHigh)',
            timeToFirstToken: '1.820s',
            streamingDuration: '8.040s',
            usage: {
              inputTokens: '2345',
              cacheReadTokens: '77876',
              outputTokens: '1240',
              thinkingOutputTokens: '620',
              responseOutputTokens: '620',
            },
            chatStartMetadata: {
              checkpointIndex: 0,
              contextWindowMetadata: {
                estimatedTokensUsed: 89323,
                maxContextTokens: 512000,
                tokenBreakdown: {
                  totalTokens: 89323,
                  groups: [
                    {
                      type: 'TOKEN_TYPE_CHAT_MESSAGES',
                      name: 'Chat Messages',
                      numTokens: 65684,
                      children: [{ name: '3648: CHECKPOINT', numTokens: 9214 }],
                    },
                    {
                      type: 'TOKEN_TYPE_SYSTEM_PROMPT',
                      name: 'System Prompt',
                      source: 'TOKEN_SOURCE_SYSTEM',
                      numTokens: 4200,
                      children: [{ name: 'identity', numTokens: 100 }],
                    },
                  ],
                },
              },
            },
          },
        },
      ],
    ],
  ]);

  const ls = await startMockLs(t, {
    projects: { 'proj-a': 'Alpha', 'proj-b': 'Beta' },
    conversations: {
      'conv-coord-a': { id: 'conv-coord-a', metadata: { projectId: 'proj-a' }, state: { runState: 'RUN_STATE_IDLE' } },
      'conv-coord-b': { id: 'conv-coord-b', metadata: { projectId: 'proj-b' }, state: { runState: 'RUN_STATE_IDLE' } },
      'conv-agy-a': { id: 'conv-agy-a', metadata: { projectId: 'proj-a' }, state: { runState: 'RUN_STATE_IDLE' } },
      'conv-agy-offline': { id: 'conv-agy-offline', metadata: { projectId: 'proj-a' }, state: { runState: 'RUN_STATE_IDLE' } },
    },
    generatorMetadataByCascade: genMetaByCascade,
  });

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevCodexHome = process.env.CODEX_HOME;

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-ctx-csrf';
  process.env.CODEX_HOME = codexHome;
  resetLsEndpointCache();
  resetThreadContextDetailCache();
  resetExternalCodexSessionsCache();

  t.after(() => {
    closeStoreDb();
    process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    process.env.CODEX_HOME = prevCodexHome;
    resetLsEndpointCache();
    resetThreadContextDetailCache();
    resetExternalCodexSessionsCache();
  });

  const store = await import('../lib/store.mjs');
  const keyA = store.normalizeKey(repoA);
  const keyB = store.normalizeKey(repoB);

  const codexEventsFile = getCodexEventsPath('pt-a-codex-1');
  mkdirSync(dirname(codexEventsFile), { recursive: true });
  writeFileSync(
    codexEventsFile,
    [
      JSON.stringify({ type: 'thread.started', thread_id: codexManagedSid }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 12000, cached_input_tokens: 9000, output_tokens: 600, reasoning_output_tokens: 200 },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  store.saveRegistry({
    version: 1,
    seq: 4,
    decisionSeq: 0,
    projectSeqs: { [keyA]: 3, [keyB]: 1 },
    coordinators: {
      [keyA]: {
        key: keyA,
        conversationId: 'conv-coord-a',
        retiredCoordinatorIds: ['conv-coord-retired-a'],
        projectId: 'proj-a',
        projectName: 'Alpha',
        workspacePath: repoA,
        repoRoot: repoA,
      },
      [keyB]: {
        key: keyB,
        conversationId: 'conv-coord-b',
        projectId: 'proj-b',
        projectName: 'Beta',
        workspacePath: repoB,
        repoRoot: repoB,
      },
    },
    threads: {
      'pt-a-agy-1': {
        threadId: 'pt-a-agy-1',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        projectId: 'proj-a',
        coordinatorId: 'conv-coord-a',
        conversationId: 'conv-agy-a',
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        runState: 'RUN_STATE_IDLE',
        createdAt: '2026-12-03T01:00:00Z',
        updatedAt: '2026-12-03T02:41:00Z',
      },
      'pt-a-agy-offline': {
        threadId: 'pt-a-agy-offline',
        localId: 'thr-002',
        displayId: 'thr-002',
        projectSeq: 2,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        projectId: 'proj-a',
        coordinatorId: 'conv-coord-a',
        conversationId: 'conv-agy-offline',
        modelDisplayName: 'Gemini 4 Neon (XHigh)',
        archived: true,
        runState: 'RUN_STATE_IDLE',
        usage: {
          totalTokens: 50000,
          inputTokens: 10000,
          cacheReadTokens: 38000,
          outputTokens: 2000,
          contextTokens: 24000,
          compactLimit: 512000,
          compactPercent: 5,
          compactCount: 2,
          estimatedTokensUsed: 25000,
          lastInputTokens: 2000,
          lastCacheReadTokens: 22000,
          lastOutputTokens: 800,
          thinkingOutputTokens: 500,
          responseOutputTokens: 300,
          latestTokPerSec: 120.5,
          windowTokPerSec: 118.2,
          avgTokPerSec: 115.0,
          latestTtftMs: 900,
          latestStreamingMs: 4000,
          speedSampleCount: 3,
          source: 'ls',
        },
        createdAt: '2026-12-03T01:00:00Z',
        updatedAt: '2026-12-03T02:00:00Z',
      },
      'pt-a-codex-1': {
        threadId: 'pt-a-codex-1',
        localId: 'thr-003',
        displayId: 'thr-003',
        projectSeq: 3,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        projectId: 'proj-a',
        coordinatorId: 'conv-coord-a',
        conversationId: 'codex:pt-a-codex-1',
        engine: 'codex',
        modelDisplayName: 'GPT-5.4 (High)',
        codex: { model: 'gpt-5.4', reasoningEffort: 'high', sessionId: codexManagedSid },
        usage: {
          totalTokens: 12600,
          inputTokens: 3000,
          cacheReadTokens: 9000,
          outputTokens: 600,
          contextTokens: 12000,
          compactLimit: 258400,
          compactPercent: 5,
          compactCount: 0,
          source: 'codex',
        },
        runState: 'RUN_STATE_IDLE',
        createdAt: '2026-12-03T01:00:00Z',
        updatedAt: '2026-12-03T02:30:00Z',
      },
      'pt-a-codex-rollout': {
        threadId: 'pt-a-codex-rollout',
        localId: 'thr-004',
        displayId: 'thr-004',
        projectSeq: 4,
        workspaceKey: keyA,
        workspacePath: repoA,
        repoRoot: repoA,
        projectId: 'proj-a',
        coordinatorId: 'conv-coord-a',
        conversationId: 'codex:pt-a-codex-rollout',
        engine: 'codex',
        modelDisplayName: 'GPT-5.4 (XHigh)',
        codex: { model: 'gpt-5.4', reasoningEffort: 'xhigh', sessionId: codexRolloutSid },
        usage: {
          totalTokens: 1000,
          inputTokens: 500,
          cacheReadTokens: 400,
          outputTokens: 100,
          contextTokens: 900,
          compactLimit: 200000,
          compactPercent: 0,
          compactCount: 0,
          source: 'codex',
        },
        runState: 'RUN_STATE_IDLE',
        createdAt: '2026-12-03T01:05:00Z',
        updatedAt: '2026-12-03T02:35:00Z',
      },
      'pt-b-agy-1': {
        threadId: 'pt-b-agy-1',
        localId: 'thr-001',
        displayId: 'thr-001',
        projectSeq: 1,
        workspaceKey: keyB,
        workspacePath: repoB,
        repoRoot: repoB,
        projectId: 'proj-b',
        coordinatorId: 'conv-coord-b',
        conversationId: 'conv-agy-b',
        runState: 'RUN_STATE_IDLE',
        createdAt: '2026-12-03T01:00:00Z',
      },
    },
  });

  // Sync thr-001 via getThreadMessages and confirm SQLite usage_json persists speed scalars without tokenBreakdown
  await store.getThreadMessages({
    threadId: 'pt-a-agy-1',
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    requireScope: true,
  });
  const db = openStoreDb();
  const row = db.prepare('SELECT usage_json FROM threads WHERE thread_id = ?').get('pt-a-agy-1');
  assert.ok(row?.usage_json);
  const parsedDbUsage = JSON.parse(row.usage_json);
  assert.equal(parsedDbUsage.latestTokPerSec, 154.2);
  assert.equal(parsedDbUsage.lastInputTokens, 2345);
  assert.equal(parsedDbUsage.lastCacheReadTokens, 77876);
  assert.equal('tokenBreakdown' in parsedDbUsage, false);
  assert.equal('groups' in parsedDbUsage, false);
  assert.equal('children' in parsedDbUsage, false);

  // Verify direct ls-client TTL cache (64 LRU / 4000ms)
  let fakeNow = 1_000_000;
  const nowFn = () => fakeNow;
  resetThreadContextDetailCache();
  const callsBefore = ls.getGenMetaRequests();
  const d1 = await getThreadContextDetail('conv-agy-a', { nowFn });
  const d2 = await getThreadContextDetail('conv-agy-a', { nowFn });
  assert.equal(d1.cacheHit, false);
  assert.equal(d2.cacheHit, true);
  assert.equal(ls.getGenMetaRequests() - callsBefore, 1);
  // Expiry after 4000ms refreshes from LS
  fakeNow += 4500;
  const d3 = await getThreadContextDetail('conv-agy-a', { nowFn });
  assert.equal(d3.cacheHit, false);
  assert.equal(ls.getGenMetaRequests() - callsBefore, 2);
  // LRU eviction when exceeding 64 distinct conversations
  for (let i = 0; i < 65; i++) {
    genMetaByCascade.set(`conv-lru-${i}`, genMetaByCascade.get('conv-agy-a'));
    await getThreadContextDetail(`conv-lru-${i}`, { nowFn });
  }
  const d4 = await getThreadContextDetail('conv-agy-a', { nowFn });
  assert.equal(d4.cacheHit, false, 'Oldest entry beyond 64 LRU cap must be evicted');

  // [P2-4] Cache key must isolate by scopeKey AND dynamic resolveLsEndpoint() port (even when ANTIGRAVITY_LS_ADDRESS env is unset)
  const scoped1 = await getThreadContextDetail('conv-agy-a', { scopeKey: 'scope-alpha', nowFn });
  const scoped1Hit = await getThreadContextDetail('conv-agy-a', { scopeKey: 'scope-alpha', nowFn });
  const scoped2 = await getThreadContextDetail('conv-agy-a', { scopeKey: 'scope-beta', nowFn });
  assert.equal(scoped1.cacheHit, false);
  assert.equal(scoped1Hit.cacheHit, true);
  assert.equal(scoped2.cacheHit, false, 'Different scopeKey must bypass cache');

  const ls2 = await startMockLs(t, {
    projects: { 'proj-a': 'Alpha' },
    conversations: {},
    generatorMetadataByCascade: genMetaByCascade,
  });
  const daemonDir = join(appDataDir, 'daemon');
  mkdirSync(daemonDir, { recursive: true });
  const ls1Port = Number(ls.address.split(':')[1]);
  const ls2Port = Number(ls2.address.split(':')[1]);
  const lsEpFile = join(appDataDir, 'apt', 'ls-endpoint.json');

  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  writeFileSync(
    join(daemonDir, 'hub_1.json'),
    JSON.stringify({ pid: process.pid, httpPort: ls1Port, csrfToken: 'test-ctx-csrf' }),
    'utf8',
  );
  writeFileSync(
    lsEpFile,
    JSON.stringify({ address: ls.address, csrfToken: 'test-ctx-csrf', updatedAt: new Date(Date.now() + 1000).toISOString() }),
    'utf8',
  );
  resetLsEndpointCache();
  const port1Res = await getThreadContextDetail('conv-agy-a', { scopeKey: 'scope-dyn', nowFn });
  assert.equal(port1Res.cacheHit, false);

  // Simulate LS hot-restart on a new port without changing ANTIGRAVITY_LS_ADDRESS
  writeFileSync(
    join(daemonDir, 'hub_1.json'),
    JSON.stringify({ pid: process.pid, httpPort: ls2Port, csrfToken: 'test-ctx-csrf-2' }),
    'utf8',
  );
  writeFileSync(
    lsEpFile,
    JSON.stringify({ address: ls2.address, csrfToken: 'test-ctx-csrf-2', updatedAt: new Date(Date.now() + 5000).toISOString() }),
    'utf8',
  );
  resetLsEndpointCache();
  const port2Res = await getThreadContextDetail('conv-agy-a', { scopeKey: 'scope-dyn', nowFn });
  assert.equal(port2Res.cacheHit, false, 'Dynamic LS port change must bypass previous port cache');
  assert.equal(ls2.getGenMetaRequests(), 1);

  process.env.ANTIGRAVITY_LS_ADDRESS = ls.address;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-ctx-csrf';
  resetLsEndpointCache();

  // Close DB handle before spawning Sidecar child on Windows SQLite
  closeStoreDb();

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot,
    geminiDir,
    appDataDir,
    codexHome,
    lsAddress: ls.address,
  });

  const scopeA = `workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-a`;

  // 1. Fail-closed validation & cross-project isolation matrix
  const emptyParams = await sidecar.get(`/api/thread_context_detail?${scopeA}`);
  assert.equal(emptyParams.json.ok, false);
  assert.equal(emptyParams.json.statusCode, 400);

  const bothParams = await sidecar.get(
    `/api/thread_context_detail?${scopeA}&threadId=pt-a-agy-1&externalCodexSessionId=${extSidA}`,
  );
  assert.equal(bothParams.json.ok, false);
  assert.equal(bothParams.json.statusCode, 400);

  const badExtSid = await sidecar.get(
    `/api/thread_context_detail?${scopeA}&externalCodexSessionId=bad-sid`,
  );
  assert.equal(badExtSid.json.ok, false);
  assert.equal(badExtSid.json.statusCode, 400);

  const noScopeThread = await sidecar.get('/api/thread_context_detail?threadId=pt-a-agy-1');
  assert.equal(noScopeThread.json.ok, false);
  assert.equal(noScopeThread.json.statusCode, 403);

  // [P2-3] outside-of-project alone is non-project sentinel and must fail closed immediately
  const outsideOnlyThread = await sidecar.get(
    '/api/thread_context_detail?threadId=pt-a-agy-1&projectId=outside-of-project',
  );
  assert.equal(outsideOnlyThread.json.ok, false);
  assert.equal(outsideOnlyThread.json.statusCode, 403);
  assert.equal(outsideOnlyThread.json.errorCode, 'scope_required');

  const wildcardScope = await sidecar.get('/api/thread_context_detail?threadId=pt-a-agy-1&workspaceKey=*');
  assert.equal(wildcardScope.json.ok, false);
  assert.equal(wildcardScope.json.statusCode, 403);

  const crossProjThread = await sidecar.get(`/api/thread_context_detail?${scopeA}&threadId=pt-b-agy-1`);
  assert.equal(crossProjThread.json.ok, false);
  assert.equal(crossProjThread.json.statusCode, 403);

  const crossCoordThread = await sidecar.get(
    `/api/thread_context_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-b&threadId=pt-a-agy-1`,
  );
  assert.equal(crossCoordThread.json.ok, false);
  assert.equal(crossCoordThread.json.statusCode, 403);

  const retiredCoordThread = await sidecar.get(
    `/api/thread_context_detail?workspace=${encodeURIComponent(repoA)}&coordinatorId=conv-coord-retired-a&threadId=pt-a-agy-1`,
  );
  assert.equal(retiredCoordThread.json.ok, false);
  assert.equal(retiredCoordThread.json.statusCode, 403);

  const missingThread = await sidecar.get(`/api/thread_context_detail?${scopeA}&threadId=pt-missing-999`);
  assert.equal(missingThread.json.ok, false);
  assert.equal(missingThread.json.statusCode, 404);

  const crossExtSession = await sidecar.get(
    `/api/thread_context_detail?${scopeA}&externalCodexSessionId=${extSidB}`,
  );
  assert.equal(crossExtSession.json.ok, false);
  assert.equal(crossExtSession.json.statusCode, 403);

  // 2. Managed Antigravity (live LS + Sidecar TTL cache + project-local thr-001 lookup)
  const lsCallsStart = ls.getGenMetaRequests();
  const agyRes1 = await sidecar.get(`/api/thread_context_detail?${scopeA}&threadId=pt-a-agy-1`);
  const agyRes2 = await sidecar.get(`/api/thread_context_detail?${scopeA}&threadId=thr-001`);
  assert.equal(agyRes1.json.ok, true);
  assert.equal(agyRes1.json.engine, 'antigravity');
  assert.equal(agyRes1.json.modelName, 'Gemini 4 Neon (XHigh)');
  assert.equal(agyRes1.json.context.usedTokens, 80221);
  assert.equal(agyRes1.json.context.maxTokens, 512000);
  assert.equal(agyRes1.json.context.percent, 15.7);
  assert.equal(agyRes1.json.turnSplit.cacheReadPercent, 97.1);
  assert.equal(agyRes1.json.speed.supported, true);
  assert.equal(agyRes1.json.speed.latestTokPerSec, 154.2);
  assert.equal(agyRes1.json.breakdown.supported, true);
  assert.equal(agyRes1.json.breakdown.groups.length, 2);
  assert.equal(agyRes2.json.ok, true);
  assert.equal(agyRes2.json.context.usedTokens, 80221);
  assert.equal(ls.getGenMetaRequests() - lsCallsStart, 1, 'Repeated hover within 4s must hit Sidecar cache');

  // 3. Managed Antigravity offline fallback (LS has empty generatorMetadata for conv-agy-offline)
  const agyFallback = await sidecar.get(`/api/thread_context_detail?${scopeA}&threadId=pt-a-agy-offline`);
  assert.equal(agyFallback.json.ok, true);
  assert.equal(agyFallback.json.engine, 'antigravity');
  assert.equal(agyFallback.json.context.usedTokens, 24000);
  assert.equal(agyFallback.json.context.compactCount, 2);
  assert.equal(agyFallback.json.speed.supported, true);
  assert.equal(agyFallback.json.speed.latestTokPerSec, 120.5);
  assert.equal(agyFallback.json.breakdown.supported, false);
  assert.deepEqual(agyFallback.json.breakdown.groups, []);

  // 4. Managed Codex CLI thread (events.jsonl) + optional rollout enrichment
  const codexRes = await sidecar.get(`/api/thread_context_detail?${scopeA}&threadId=pt-a-codex-1`);
  assert.equal(codexRes.json.ok, true);
  assert.equal(codexRes.json.engine, 'codex');
  assert.equal(codexRes.json.modelName, 'GPT-5.4 (High)');
  assert.equal(codexRes.json.context.usedTokens, 12000);
  assert.equal(codexRes.json.context.maxTokens, 258400);
  assert.equal(codexRes.json.turnSplit.cacheReadTokens, 9000);
  assert.equal(codexRes.json.turnSplit.newInputTokens, 3000);
  assert.equal(codexRes.json.turnSplit.thinkingOutputTokens, 200);
  assert.equal(codexRes.json.turnSplit.responseOutputTokens, 400);
  assert.equal(codexRes.json.totals.reasoningOutputTokens, 200);
  assert.equal(codexRes.json.speed.supported, false);
  assert.equal(codexRes.json.breakdown.supported, false);

  const codexRolloutRes = await sidecar.get(`/api/thread_context_detail?${scopeA}&threadId=pt-a-codex-rollout`);
  assert.equal(codexRolloutRes.json.ok, true);
  assert.equal(codexRolloutRes.json.engine, 'codex');
  assert.equal(codexRolloutRes.json.context.usedTokens, 54000);
  assert.equal(codexRolloutRes.json.context.maxTokens, 272000);
  assert.equal(codexRolloutRes.json.turnSplit.cacheReadTokens, 50000);
  assert.equal(codexRolloutRes.json.turnSplit.newInputTokens, 4000);
  assert.equal(codexRolloutRes.json.turnSplit.thinkingOutputTokens, 300);
  assert.equal(codexRolloutRes.json.turnSplit.responseOutputTokens, 600);
  assert.equal(codexRolloutRes.json.totals.reasoningOutputTokens, 1500);
  assert.equal(codexRolloutRes.json.speed.supported, false);
  assert.equal(codexRolloutRes.json.breakdown.supported, false);

  // 5. External Codex session: both /api/external_codex_session_detail (usage) & /api/thread_context_detail
  const extLegacyDetail = await sidecar.get(
    `/api/external_codex_session_detail?${scopeA}&sessionId=${extSidA}`,
  );
  assert.equal(extLegacyDetail.json.ok, true);
  assert.equal(extLegacyDetail.json.session.usage.contextTokens, 68000);
  assert.equal(extLegacyDetail.json.session.usage.compactLimit, 272000);
  assert.equal(extLegacyDetail.json.session.usage.compactPercent, 25);
  assert.equal(extLegacyDetail.json.session.usage.lastInputTokens, 4000);
  assert.equal(extLegacyDetail.json.session.usage.lastCacheReadTokens, 64000);

  const extCtxRes = await sidecar.get(
    `/api/thread_context_detail?${scopeA}&externalCodexSessionId=${extSidA}`,
  );
  assert.equal(extCtxRes.json.ok, true);
  assert.equal(extCtxRes.json.engine, 'external_codex');
  assert.equal(extCtxRes.json.modelName, 'GPT 5.4 (XHigh)');
  assert.equal(extCtxRes.json.context.usedTokens, 68000);
  assert.equal(extCtxRes.json.context.maxTokens, 272000);
  assert.equal(extCtxRes.json.context.percent, 25);
  assert.equal(extCtxRes.json.context.remainingTokens, 204000);
  assert.equal(extCtxRes.json.context.remainingPercent, 75);
  assert.equal(extCtxRes.json.context.basis, 'last_turn');
  assert.equal(extCtxRes.json.turnSplit.cacheReadTokens, 64000);
  assert.equal(extCtxRes.json.turnSplit.newInputTokens, 4000);
  assert.equal(extCtxRes.json.turnSplit.cacheReadPercent, 94.1);
  assert.equal(extCtxRes.json.turnSplit.newInputPercent, 5.9);
  assert.equal(extCtxRes.json.turnSplit.outputTokens, 1000);
  assert.equal(extCtxRes.json.turnSplit.thinkingOutputTokens, 400);
  assert.equal(extCtxRes.json.turnSplit.responseOutputTokens, 600);
  assert.equal(extCtxRes.json.totals.totalTokens, 915000);
  assert.equal(extCtxRes.json.totals.inputTokens, 50000);
  assert.equal(extCtxRes.json.totals.cacheReadTokens, 850000);
  assert.equal(extCtxRes.json.totals.outputTokens, 15000);
  assert.equal(extCtxRes.json.totals.reasoningOutputTokens, 6000);
  assert.equal(extCtxRes.json.speed.supported, false);
  assert.equal(extCtxRes.json.breakdown.supported, false);
});
