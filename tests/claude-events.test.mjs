import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  extractClaudeDuration,
  extractClaudeThreadCompletion,
  extractClaudeUsage,
  extractContextWindowFromModelUsage,
  getClaudeEventsCacheStats,
  loadClaudeEvents,
  parseClaudeDurationTurns,
  parseClaudeThreadTimeline,
  peekClaudeLiveActivity,
  readClaudeTurnStderrTail,
  reduceClaudeEvents,
  resetClaudeEventsCache,
  setClaudeEventsCacheLimitsForTest,
} from '../lib/engines/claude-events.mjs';
import { createClaudeEngineAdapter } from '../lib/engines/claude-engine.mjs';

function makeTempDir(t, prefix = 'pt-claude-events-') {
  const dir = makeTestTempDir(prefix);
  const geminiDir = join(dir, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  mkdirSync(join(appDataDir, 'apt'), { recursive: true });
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  t.after(() => {
    resetClaudeEventsCache();
    setClaudeEventsCacheLimitsForTest();
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    removeTestTempDir(dir);
  });
  return dir;
}

test('claude-events maps stream-json events, Anthropic token/cost/1M math, TodoWrite steps, and redacts middle dots', (t) => {
  const root = makeTempDir(t);
  const worktreeDir = join(root, 'wt');
  mkdirSync(worktreeDir, { recursive: true });
  const eventsPath = join(root, 'events.jsonl');

  const briefPrompt = [
    '# 子线程任务分配: [thr-535] 测试 Claude Code 事件归约',
    '',
    '## 任务指令',
    '完成 Claude stream-json 解析测试。',
    '',
    '## 完成与汇报规范',
    '请以 `### 线程总结` 结束。',
  ].join('\n');

  const lines = [
    {
      type: 'pt.turn_input',
      turn: 1,
      text: briefPrompt,
      isBrief: true,
      model: 'claude-sonnet-4-6[1m]',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      createdAt: '2026-12-08T01:00:00.000Z',
    },
    {
      type: 'system',
      subtype: 'init',
      session_id: 'sess-claude-0001',
      model: 'claude-sonnet-4-6[1m]',
      cwd: worktreeDir,
      ptTimestamp: '2026-12-08T01:00:01.000Z',
    },
    {
      type: 'assistant',
      ptTimestamp: '2026-12-08T01:00:02.000Z',
      message: {
        id: 'msg_01',
        model: 'claude-sonnet-4-6[1m]',
        content: [
          { type: 'thinking', thinking: 'Inspecting project files before editing.' },
          {
            type: 'tool_use',
            id: 'toolu_todo_1',
            name: 'TodoWrite',
            input: {
              todos: [
                { content: 'Read files', status: 'completed' },
                { content: 'Update config', status: 'in_progress' },
                { content: 'Run check', status: 'pending' },
              ],
            },
          },
          {
            type: 'tool_use',
            id: 'toolu_bash_1',
            name: 'Bash',
            input: { command: 'node --check lib/store.mjs' },
          },
          {
            type: 'tool_use',
            id: 'toolu_edit_1',
            name: 'Edit',
            input: { file_path: join(worktreeDir, 'src', 'app.mjs') },
          },
        ],
        usage: {
          input_tokens: 1500,
          cache_creation_input_tokens: 2000,
          cache_read_input_tokens: 50000,
          output_tokens: 450,
        },
      },
    },
    {
      type: 'user',
      ptTimestamp: '2026-12-08T01:00:04.000Z',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_bash_1', content: 'Syntax OK', is_error: false },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_edit_1',
            content: `Non-fatal lint hint: unused import ${['sk', 'ant', 'secret', '1234567890abcdef'].join('-')}`,
            is_error: true,
          },
        ],
      },
    },
    {
      type: 'system',
      subtype: 'compact_boundary',
      ptTimestamp: '2026-12-08T01:00:05.000Z',
    },
    {
      type: 'assistant',
      ptTimestamp: '2026-12-08T01:00:08.000Z',
      message: {
        id: 'msg_02',
        model: 'claude-sonnet-4-6[1m]',
        content: [
          {
            type: 'text',
            text: [
              'Done inspecting Foo\u00B7Bar.',
              '',
              '### 线程总结',
              '已完成 `src/app.mjs` 校验与更新。',
            ].join('\n'),
          },
        ],
        usage: {
          input_tokens: 1200,
          cache_creation_input_tokens: 300,
          cache_read_input_tokens: 40000,
          output_tokens: 600,
        },
      },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 8200,
      num_turns: 2,
      total_cost_usd: 0.0425,
      session_id: 'sess-claude-0001',
      ptTimestamp: '2026-12-08T01:00:09.000Z',
      usage: {
        input_tokens: 2700,
        cache_creation_input_tokens: 2300,
        cache_read_input_tokens: 90000,
        output_tokens: 1050,
      },
      modelUsage: {
        'claude-sonnet-4-6[1m]': {
          contextWindow: 1000000,
          inputTokens: 2700,
          outputTokens: 1050,
          cacheReadInputTokens: 90000,
          cacheCreationInputTokens: 2300,
        },
      },
    },
    {
      type: 'pt.turn_exit',
      turn: 1,
      exitCode: 0,
      signal: '',
      endedAt: '2026-12-08T01:00:09.100Z',
    },
  ];
  writeFileSync(eventsPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

  const threadStub = {
    threadId: 'thr-535-ev',
    worktreePath: worktreeDir,
    claude: {
      eventsFile: eventsPath,
      model: 'claude-sonnet-4-6[1m]',
      effort: 'high',
    },
  };

  const timeline = parseClaudeThreadTimeline(threadStub, [], {
    overrideEventsPath: eventsPath,
    runState: 'RUN_STATE_IDLE',
  });
  assert.ok(timeline.items.length >= 4);
  assert.equal(timeline.items.some((it) => it.kind === 'steps_card'), true);
  assert.equal(timeline.reduced.claudeSessionId, 'sess-claude-0001');
  assert.equal(timeline.reduced.hasTurnError, false);
  assert.ok(timeline.reduced.nonFatalItemErrors.length >= 1);
  // Zero U+00B7 leaking out of text or summary
  for (const it of timeline.items) {
    assert.equal(String(it.text || '').includes('\u00B7'), false);
  }
  assert.equal(timeline.reduced.lastSummary.includes('\u00B7'), false);

  // Anthropic token & 1M window math
  const usage = extractClaudeUsage(threadStub, { overrideEventsPath: eventsPath });
  assert.ok(usage);
  assert.equal(usage.compactLimit, 1_000_000);
  // Latest assistant turn contextTokens = 1200 + 40000 + 300 = 41500
  assert.equal(usage.contextTokens, 41500);
  assert.equal(usage.lastInputTokens, 1500); // 1200 + 300
  assert.equal(usage.lastCacheReadTokens, 40000);
  assert.equal(usage.lastOutputTokens, 600);
  assert.equal(usage.cacheWriteTokens, 2300);
  assert.equal(usage.inputTokens, 5000); // 2700 + 2300
  assert.equal(usage.cacheReadTokens, 90000);
  assert.equal(usage.outputTokens, 1050);
  assert.equal(usage.totalTokens, 96050); // 2700 + 2300 + 90000 + 1050
  assert.equal(usage.compactCount, 1);
  assert.equal(usage.costUsd, 0.0425);

  const act = peekClaudeLiveActivity(threadStub, {
    overrideEventsPath: eventsPath,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(act.stepsProgress.done, 1);
  assert.equal(act.stepsProgress.total, 3);
  assert.equal(act.stepsProgress.currentTitle, 'Update config');
  assert.equal(act.turnCompletedCount, 1);
  assert.equal(act.turnExitCode, 0);

  const comp = extractClaudeThreadCompletion(threadStub, { overrideEventsPath: eventsPath });
  assert.ok(comp.fullReport.includes('### 线程总结'));
  assert.equal(comp.claudeSessionId, 'sess-claude-0001');

  const parsedDur = parseClaudeDurationTurns(
    loadClaudeEvents(threadStub, { overrideEventsPath: eventsPath }).events,
  );
  assert.equal(parsedDur.turns.length, 1);
  const dur = extractClaudeDuration(threadStub, { overrideEventsPath: eventsPath, isRunning: false });
  assert.equal(dur.turns, 1);
  assert.ok(dur.totalMs >= 8000);
});

test('claude-events incrementally appends cache, handles stderr non-zero exit + secret redaction, and respects LRU eviction', (t) => {
  const root = makeTempDir(t);
  const eventsPath = join(root, 'events-err.jsonl');
  const stderrPath = join(root, 'turn-1.stderr.log');
  const syntheticStderrToken = ['sk', 'ant', 'api03', 'secretvalue1234567890'].join('-');
  writeFileSync(
    stderrPath,
    `Fatal auth failure with token ${syntheticStderrToken}\nprocess aborted\n`,
    'utf8',
  );
  writeFileSync(
    eventsPath,
    [
      JSON.stringify({
        type: 'pt.turn_input',
        turn: 1,
        text: 'Investigate build',
        createdAt: '2026-12-08T02:00:00.000Z',
      }),
      JSON.stringify({
        type: 'pt.turn_exit',
        turn: 1,
        exitCode: 1,
        signal: '',
        endedAt: '2026-12-08T02:00:02.000Z',
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const tail = readClaudeTurnStderrTail({ threadId: 't-err', claude: { eventsFile: eventsPath } }, 1, {
    overrideEventsPath: eventsPath,
  });
  assert.equal(tail.includes('sk-ant-api03'), false);

  const res = reduceClaudeEvents(
    loadClaudeEvents({ threadId: 't-err', claude: { eventsFile: eventsPath } }, { overrideEventsPath: eventsPath }).events,
    {
      runState: 'RUN_STATE_IDLE',
      fallbackStderrReader: () => tail,
    },
  );
  assert.equal(res.hasTurnError, true);
  assert.equal(res.lastError.includes('sk-ant-api03'), false);

  // Incremental cache append + LRU bound
  setClaudeEventsCacheLimitsForTest({ maxEntries: 2, maxBytes: 1024 * 1024 });
  const p1 = join(root, 'inc1.jsonl');
  const p2 = join(root, 'inc2.jsonl');
  const p3 = join(root, 'inc3.jsonl');
  writeFileSync(p1, `${JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'a', createdAt: '2026-12-08T00:00:00Z' })}\n`);
  const firstLoad = loadClaudeEvents('inc1', { overrideEventsPath: p1 });
  assert.equal(firstLoad.events.length, 1);
  appendFileSync(p1, `${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })}\n`);
  const secondLoad = loadClaudeEvents('inc1', { overrideEventsPath: p1 });
  assert.equal(secondLoad.events.length, 2);

  writeFileSync(p2, `${JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'b', createdAt: '2026-12-08T00:00:00Z' })}\n`);
  writeFileSync(p3, `${JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'c', createdAt: '2026-12-08T00:00:00Z' })}\n`);
  loadClaudeEvents('inc2', { overrideEventsPath: p2 });
  loadClaudeEvents('inc3', { overrideEventsPath: p3 });
  assert.ok(getClaudeEventsCacheStats().entries <= 2);
});

test('claude-events isolates parent_tool_use_id subagent events into Trace and keeps TodoWrite progress consistent across truncation', () => {
  const todos14 = Array.from({ length: 14 }, (_, idx) => ({
    content: `Main step ${idx + 1}`,
    status: idx < 10 ? 'completed' : idx === 10 ? 'in_progress' : 'pending',
    activeForm: idx === 10 ? 'Executing main step 11' : undefined,
  }));
  // Inject a blank item that must be excluded before slice(0, 12)
  todos14.splice(2, 0, { content: '   ', status: 'completed' });

  const reduced = reduceClaudeEvents(
    [
      {
        type: 'pt.turn_input',
        turn: 1,
        text: 'Coordinate audit',
        isBrief: false,
        createdAt: '2026-12-08T03:00:00.000Z',
      },
      {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-main-parent',
        model: 'claude-opus-4-6',
        createdAt: '2026-12-08T03:00:01.000Z',
      },
      {
        type: 'assistant',
        session_id: 'sess-main-parent',
        createdAt: '2026-12-08T03:00:02.000Z',
        message: {
          id: 'msg-main-1',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 4000, cache_read_input_tokens: 8000, output_tokens: 300 },
          content: [
            {
              type: 'tool_use',
              id: 'toolu-parent-task',
              name: 'Task',
              input: { description: 'Inspect auth module', subagent_type: 'Explore' },
            },
          ],
        },
      },
      // Subagent events carrying parent_tool_use_id
      {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-sub-999',
        model: 'claude-haiku-4-5',
        parent_tool_use_id: 'toolu-parent-task',
        createdAt: '2026-12-08T03:00:03.000Z',
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu-parent-task',
        createdAt: '2026-12-08T03:00:04.000Z',
        message: {
          id: 'msg-sub-1',
          model: 'claude-haiku-4-5',
          usage: { input_tokens: 120, cache_read_input_tokens: 50, output_tokens: 40 },
          content: [
            { type: 'thinking', thinking: 'Subagent checking auth files' },
            {
              type: 'tool_use',
              id: 'toolu-sub-todo',
              name: 'TodoWrite',
              input: { todos: [{ content: 'Subagent internal todo', status: 'in_progress' }] },
            },
            {
              type: 'tool_use',
              id: 'toolu-sub-read',
              name: 'Read',
              input: { file_path: 'lib/auth.mjs' },
            },
            { type: 'text', text: 'Subagent raw finding that MUST NOT become main final reply.' },
          ],
        },
      },
      {
        type: 'user',
        parent_tool_use_id: 'toolu-parent-task',
        createdAt: '2026-12-08T03:00:05.000Z',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu-sub-read',
              is_error: false,
              content: 'ok',
            },
          ],
        },
      },
      {
        type: 'result',
        subtype: 'success',
        parent_tool_use_id: 'toolu-parent-task',
        result: 'Subagent internal summary',
        usage: { input_tokens: 120, cache_read_input_tokens: 50, output_tokens: 40 },
        createdAt: '2026-12-08T03:00:06.000Z',
      },
      // Main agent TodoWrite (14 non-empty + 1 blank -> top 12 visible)
      {
        type: 'user',
        createdAt: '2026-12-08T03:00:07.000Z',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu-parent-task',
              is_error: false,
              content: 'Task completed',
            },
          ],
        },
      },
      {
        type: 'assistant',
        createdAt: '2026-12-08T03:00:08.000Z',
        message: {
          id: 'msg-main-2',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 4000, cache_read_input_tokens: 8000, output_tokens: 600 },
          content: [
            {
              type: 'tool_use',
              id: 'toolu-main-todo',
              name: 'TodoWrite',
              input: { todos: todos14 },
            },
            { type: 'text', text: 'Main Coordinator Deliverable' },
          ],
        },
      },
      // Stray late subagent usage before main result must not override contextTokens=12000
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu-parent-task',
        createdAt: '2026-12-08T03:00:09.000Z',
        message: {
          id: 'msg-sub-late',
          model: 'claude-haiku-4-5',
          usage: { input_tokens: 10, cache_read_input_tokens: 40, output_tokens: 20 },
          content: [{ type: 'text', text: 'Late subagent echo' }],
        },
      },
      {
        type: 'result',
        subtype: 'success',
        session_id: 'sess-main-parent',
        result: 'Main Coordinator Deliverable',
        usage: { input_tokens: 8000, cache_read_input_tokens: 16000, output_tokens: 900 },
        createdAt: '2026-12-08T03:00:10.000Z',
      },
    ],
    { runState: 'RUN_STATE_IDLE' },
  );

  assert.equal(reduced.claudeSessionId, 'sess-main-parent');
  assert.equal(reduced.resolvedModel, 'claude-opus-4-6');
  assert.equal(reduced.lastSummary, 'Main Coordinator Deliverable');
  assert.equal(reduced.fullReport, 'Main Coordinator Deliverable');
  assert.equal(reduced.rawText, 'Main Coordinator Deliverable');
  assert.equal(reduced.turnCompletedCount, 1);

  // Main assistant items exclude subagent texts; Trace retains subagent entries tagged subagent=true
  const assistantItems = reduced.items.filter((it) => it.kind === 'assistant');
  assert.equal(assistantItems.length, 1);
  assert.equal(assistantItems[0].text, 'Main Coordinator Deliverable');
  const traces = reduced.items.filter((it) => it.kind === 'trace');
  assert.ok(traces.length >= 1);
  const subEntries = traces.flatMap((tr) => tr.entries || []).filter((en) => en.subagent === true);
  assert.ok(subEntries.length >= 2);
  assert.ok(subEntries.every((en) => en.parentToolUseId === 'toolu-parent-task'));

  // Main single-turn context stays 12000 (not overwritten by subagent 50/170 or cumulative 24000)
  assert.equal(reduced.usage.contextTokens, 12000);

  // P3-3: TodoWrite truncation caps visible list at 12 and aligns done/total strictly with visible list
  assert.equal(reduced.stepsList.length, 12);
  assert.equal(reduced.stepsProgress.total, 12);
  assert.equal(reduced.stepsProgress.done, 10);
  assert.equal(reduced.stepsProgress.currentTitle, 'Executing main step 11');
  assert.equal(reduced.stepsList.some((s) => s.title.includes('Subagent')), false);
});

test('Issue #85: extractContextWindowFromModelUsage handles exact, relaxed, canonicalModel, family alias, and multi-model Haiku fallback', () => {
  const multiModelUsage = {
    'claude-haiku-4-5-20251001': { contextWindow: 200000, inputTokens: 400 },
    'claude-opus-5-5': { contextWindow: 1000000, inputTokens: 12000 },
  };

  // Exact match
  assert.equal(extractContextWindowFromModelUsage(multiModelUsage, 'claude-opus-5-5'), 1_000_000);
  assert.equal(
    extractContextWindowFromModelUsage(multiModelUsage, 'claude-haiku-4-5-20251001'),
    200_000,
  );

  // Relaxed: alias family match (opus / opus[1m]) skips earlier Haiku subagent 200k entry
  assert.equal(extractContextWindowFromModelUsage(multiModelUsage, 'opus'), 1_000_000);
  assert.equal(extractContextWindowFromModelUsage(multiModelUsage, 'opus[1m]'), 1_000_000);
  // Alias family match for haiku does not pick opus 1M
  assert.equal(extractContextWindowFromModelUsage(multiModelUsage, 'haiku'), 200_000);

  // Relaxed: strip [1m] suffix & case-insensitive match
  assert.equal(
    extractContextWindowFromModelUsage(
      {
        'claude-haiku-4-5': { contextWindow: 200000 },
        'claude-opus-4-6': { contextWindow: 1000000 },
      },
      'CLAUDE-OPUS-4-6[1M]',
    ),
    1_000_000,
  );

  // Relaxed: entry.canonicalModel match
  assert.equal(
    extractContextWindowFromModelUsage(
      {
        'claude-haiku-4-5': { contextWindow: 200000 },
        'custom-bedrock-endpoint': { contextWindow: 1000000, canonicalModel: 'claude-opus-5-5' },
      },
      'opus[1m]',
    ),
    1_000_000,
  );

  // Multi-model fallback when preferredModel is empty or unrecognized
  assert.equal(extractContextWindowFromModelUsage(multiModelUsage, ''), 1_000_000);
  assert.equal(extractContextWindowFromModelUsage(multiModelUsage, 'unknown-alias'), 1_000_000);

  // Haiku-only modelUsage still returns 200_000
  assert.equal(
    extractContextWindowFromModelUsage({ 'claude-haiku-4-5': { contextWindow: 200000 } }, ''),
    200_000,
  );
});

test('Issue #85: streaming 1M detection, [1m] config preservation, non-1M boundaries, and result.modelUsage precedence', (t) => {
  const root = makeTempDir(t, 'pt-claude-1m-stream-');

  // 1. Streaming (no result event): model='opus' + resolvedModel='claude-opus-5-5' -> 1_000_000
  //    Even when caller initially passed compactLimit=200_000 from pre-stream 'opus'.
  for (const resolvedNative of ['claude-opus-5-5', 'claude-opus-4-7']) {
    const events = [
      {
        type: 'pt.turn_input',
        turn: 1,
        text: 'Analyze architecture',
        isBrief: false,
        model: 'opus',
      },
      {
        type: 'system',
        subtype: 'init',
        session_id: 'sess-stream-native-1m',
        model: resolvedNative,
      },
      {
        type: 'assistant',
        message: {
          id: 'msg-stream-1',
          model: resolvedNative,
          content: [{ type: 'text', text: 'Working...' }],
          usage: { input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 120 },
        },
      },
    ];
    const reduced = reduceClaudeEvents(events, {
      thread: { claude: { model: 'opus' }, resolvedModel: 'opus' },
      runState: 'RUN_STATE_RUNNING',
      compactLimit: 200_000,
    });
    assert.equal(reduced.resolvedModel, resolvedNative);
    assert.equal(reduced.usage.compactLimit, 1_000_000, `${resolvedNative} streaming must be 1M`);
  }

  // 2. Streaming (no result event): model='opus[1m]' + API model='claude-opus-4-6' (no [1m]) preserves 1_000_000
  const streamExplicit1m = reduceClaudeEvents(
    [
      { type: 'pt.turn_input', turn: 1, text: 'Check logs', isBrief: false, model: 'opus[1m]' },
      { type: 'system', subtype: 'init', session_id: 'sess-explicit-1m', model: 'claude-opus-4-6' },
      {
        type: 'assistant',
        message: {
          id: 'msg-exp-1',
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: 'Inspecting...' }],
          usage: { input_tokens: 2000, cache_read_input_tokens: 3000, output_tokens: 80 },
        },
      },
    ],
    {
      thread: { claude: { model: 'opus[1m]' }, resolvedModel: 'claude-opus-4-6' },
      runState: 'RUN_STATE_RUNNING',
    },
  );
  assert.equal(streamExplicit1m.usage.compactLimit, 1_000_000);

  // 3. Streaming boundaries: haiku and normal claude-sonnet-4-6 / claude-opus-4-6 remain 200_000
  for (const [cfgModel, apiModel] of [
    ['haiku', 'claude-haiku-4-5'],
    ['sonnet', 'claude-sonnet-4-6'],
    ['opus', 'claude-opus-4-6'],
  ]) {
    const non1m = reduceClaudeEvents(
      [
        { type: 'pt.turn_input', turn: 1, text: 'Ping', isBrief: false, model: cfgModel },
        { type: 'system', subtype: 'init', session_id: `sess-${cfgModel}`, model: apiModel },
        {
          type: 'assistant',
          message: {
            id: `msg-${cfgModel}`,
            model: apiModel,
            content: [{ type: 'text', text: 'Pong' }],
            usage: { input_tokens: 100, output_tokens: 10 },
          },
        },
      ],
      {
        thread: { claude: { model: cfgModel }, resolvedModel: apiModel },
        runState: 'RUN_STATE_RUNNING',
      },
    );
    assert.equal(non1m.usage.compactLimit, 200_000, `${cfgModel}/${apiModel} must remain 200k`);
  }

  // 4. Final result.modelUsage measured value takes highest precedence (even overriding [1m] or Haiku order)
  const measuredOverride = reduceClaudeEvents(
    [
      { type: 'pt.turn_input', turn: 1, text: 'Ping', isBrief: false, model: 'opus[1m]' },
      { type: 'system', subtype: 'init', session_id: 'sess-measured-200k', model: 'claude-opus-4-6' },
      {
        type: 'assistant',
        message: {
          id: 'msg-m1',
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: 'Done' }],
          usage: { input_tokens: 500, output_tokens: 50 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        session_id: 'sess-measured-200k',
        usage: { input_tokens: 500, output_tokens: 50 },
        modelUsage: {
          'claude-opus-4-6': { contextWindow: 200000 },
        },
      },
    ],
    {
      thread: { claude: { model: 'opus[1m]' }, resolvedModel: 'claude-opus-4-6' },
      runState: 'RUN_STATE_IDLE',
      compactLimit: 1_000_000,
    },
  );
  assert.equal(measuredOverride.usage.compactLimit, 200_000);

  // Multi-model result.modelUsage with Haiku listed first still resolves primary Opus 1M
  const measuredMultiModel = reduceClaudeEvents(
    [
      { type: 'pt.turn_input', turn: 1, text: 'Audit', isBrief: false, model: 'opus' },
      { type: 'system', subtype: 'init', session_id: 'sess-multi-1m', model: 'opus' },
      {
        type: 'assistant',
        message: {
          id: 'msg-mm1',
          model: 'opus',
          content: [{ type: 'text', text: 'Complete' }],
          usage: { input_tokens: 800, output_tokens: 90 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        session_id: 'sess-multi-1m',
        usage: { input_tokens: 800, output_tokens: 90 },
        modelUsage: {
          'claude-haiku-4-5': { contextWindow: 200000 },
          'claude-opus-5-5': { contextWindow: 1000000 },
        },
      },
    ],
    {
      thread: { claude: { model: 'opus' }, resolvedModel: 'opus' },
      runState: 'RUN_STATE_IDLE',
    },
  );
  assert.equal(measuredMultiModel.usage.compactLimit, 1_000_000);

  // 5. Adapter syncStatus + getMessages + extractUsage integration on streaming Turn 1
  const eventsFile = join(root, 'adapter-stream.jsonl');
  writeFileSync(
    eventsFile,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Check', isBrief: false, model: 'opus' }),
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-ad-1', model: 'claude-opus-5-5' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg-ad-1',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'Streaming reply' }],
          usage: { input_tokens: 3000, cache_read_input_tokens: 7000, output_tokens: 200 },
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  const adapter = createClaudeEngineAdapter({ isPidAlive: () => true });
  const threadRec = {
    threadId: 'thr-85-ad-1',
    engine: 'claude',
    runState: 'RUN_STATE_RUNNING',
    resolvedModel: 'opus',
    modelDisplayName: 'Claude Opus (High)',
    claude: { eventsFile, runDir: root, turnSeq: 1, pid: 12345, model: 'opus', effort: 'high' },
  };
  const syncRes = adapter.syncStatus(threadRec);
  assert.equal(syncRes.dirty, true);
  assert.equal(threadRec.resolvedModel, 'claude-opus-5-5');
  assert.equal(threadRec.modelDisplayName, 'Claude Opus 5.5 (High)');
  assert.equal(threadRec.usage.compactLimit, 1_000_000);
  assert.equal(adapter.extractUsage(threadRec).compactLimit, 1_000_000);
  assert.equal(adapter.getMessages(threadRec).reduced.usage.compactLimit, 1_000_000);

  // 6. P2-1: Same-model multi-turn preserves Turn 1 measured contextWindow during Turn 2 streaming,
  //    then refreshes when Turn 2's new result.modelUsage arrives.
  const sameModelTurn1Events = [
    { type: 'pt.turn_input', turn: 1, text: 'Turn 1', isBrief: false, model: 'opus[1m]' },
    { type: 'system', subtype: 'init', session_id: 'sess-p2-1', model: 'claude-opus-4-6' },
    {
      type: 'assistant',
      message: {
        id: 'msg-p2-t1',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'T1 done' }],
        usage: { input_tokens: 1000, output_tokens: 100 },
      },
    },
    {
      type: 'result',
      subtype: 'success',
      session_id: 'sess-p2-1',
      usage: { input_tokens: 1000, output_tokens: 100 },
      modelUsage: { 'claude-opus-4-6': { contextWindow: 200000 } },
    },
    { type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '' },
  ];
  const sameModelTurn2StreamingEvents = [
    ...sameModelTurn1Events,
    { type: 'pt.turn_input', turn: 2, text: 'Turn 2', isBrief: false, model: 'opus[1m]' },
    { type: 'system', subtype: 'init', session_id: 'sess-p2-1', model: 'claude-opus-4-6' },
    {
      type: 'assistant',
      message: {
        id: 'msg-p2-t2',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'T2 streaming...' }],
        usage: { input_tokens: 2000, cache_read_input_tokens: 5000, output_tokens: 120 },
      },
    },
  ];
  const sameModelStreamingReduced = reduceClaudeEvents(sameModelTurn2StreamingEvents, {
    thread: { claude: { model: 'opus[1m]' }, resolvedModel: 'claude-opus-4-6' },
    runState: 'RUN_STATE_RUNNING',
    compactLimit: 1_000_000,
  });
  assert.equal(
    sameModelStreamingReduced.usage.compactLimit,
    200_000,
    'Same-model Turn 2 streaming must retain Turn 1 measured 200k instead of bouncing to 1M',
  );

  // When Turn 2 result.modelUsage updates to 1M, new measured value takes over
  const sameModelTurn2CompletedReduced = reduceClaudeEvents(
    [
      ...sameModelTurn2StreamingEvents,
      {
        type: 'result',
        subtype: 'success',
        session_id: 'sess-p2-1',
        usage: { input_tokens: 2000, output_tokens: 120 },
        modelUsage: { 'claude-opus-4-6': { contextWindow: 1000000 } },
      },
    ],
    {
      thread: { claude: { model: 'opus[1m]' }, resolvedModel: 'claude-opus-4-6' },
      runState: 'RUN_STATE_IDLE',
      compactLimit: 1_000_000,
    },
  );
  assert.equal(sameModelTurn2CompletedReduced.usage.compactLimit, 1_000_000);

  // 7. Model-switch multi-turn & P3-1: switching from 1M Turn 1 -> 200k Turn 2 discards old 1M immediately
  //    and ignores stale thread.resolvedModel / passedLimit (including "follow CLI default" auto mode).
  const switchedExplicitReduced = reduceClaudeEvents(
    [
      { type: 'pt.turn_input', turn: 1, text: 'T1', isBrief: false, model: 'opus[1m]' },
      { type: 'system', subtype: 'init', session_id: 'sess-sw-1', model: 'claude-opus-4-7' },
      {
        type: 'assistant',
        message: {
          id: 'msg-sw-1',
          model: 'claude-opus-4-7',
          content: [{ type: 'text', text: 'T1' }],
          usage: { input_tokens: 1000, output_tokens: 50 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        session_id: 'sess-sw-1',
        usage: { input_tokens: 1000, output_tokens: 50 },
        modelUsage: { 'claude-opus-4-7': { contextWindow: 1000000 } },
      },
      { type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '' },
      { type: 'pt.turn_input', turn: 2, text: 'T2', isBrief: false, model: 'sonnet' },
      { type: 'system', subtype: 'init', session_id: 'sess-sw-1', model: 'claude-sonnet-4-6' },
      {
        type: 'assistant',
        message: {
          id: 'msg-sw-2',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'T2 streaming...' }],
          usage: { input_tokens: 1500, output_tokens: 60 },
        },
      },
    ],
    {
      thread: { claude: { model: 'sonnet' }, resolvedModel: 'claude-opus-4-7' },
      runState: 'RUN_STATE_RUNNING',
      compactLimit: 1_000_000,
    },
  );
  assert.equal(
    switchedExplicitReduced.usage.compactLimit,
    200_000,
    'Switching from 1M Turn 1 to claude-sonnet-4-6 Turn 2 must drop stale 1M immediately',
  );

  // Follow CLI default (model: '') switching from Turn 1 claude-opus-4-7 -> Turn 2 claude-sonnet-4-6
  // even with stale thread.resolvedModel='claude-opus-4-7' & stale passed compactLimit=1_000_000
  for (const withTurn1Result of [true, false]) {
    const autoSwitchEvents = [
      { type: 'pt.turn_input', turn: 1, text: 'Auto T1', isBrief: false, model: '' },
      { type: 'system', subtype: 'init', session_id: 'sess-auto-sw', model: 'claude-opus-4-7' },
      {
        type: 'assistant',
        message: {
          id: 'msg-as-1',
          model: 'claude-opus-4-7',
          content: [{ type: 'text', text: 'T1' }],
          usage: { input_tokens: 900, output_tokens: 40 },
        },
      },
      ...(withTurn1Result
        ? [
            {
              type: 'result',
              subtype: 'success',
              session_id: 'sess-auto-sw',
              usage: { input_tokens: 900, output_tokens: 40 },
              modelUsage: { 'claude-opus-4-7': { contextWindow: 1000000 } },
            },
          ]
        : []),
      { type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '' },
      { type: 'pt.turn_input', turn: 2, text: 'Auto T2', isBrief: false, model: '' },
      { type: 'system', subtype: 'init', session_id: 'sess-auto-sw', model: 'claude-sonnet-4-6' },
      {
        type: 'assistant',
        message: {
          id: 'msg-as-2',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'T2 streaming...' }],
          usage: { input_tokens: 1200, output_tokens: 70 },
        },
      },
    ];
    const autoSwitched = reduceClaudeEvents(autoSwitchEvents, {
      thread: { claude: { model: '' }, resolvedModel: 'claude-opus-4-7' },
      runState: 'RUN_STATE_RUNNING',
      compactLimit: 1_000_000,
    });
    assert.equal(autoSwitched.resolvedModel, 'claude-sonnet-4-6');
    assert.equal(
      autoSwitched.usage.compactLimit,
      200_000,
      `Auto mode switch (withTurn1Result=${withTurn1Result}) must not leak stale 1M from Turn 1`,
    );
  }
});
