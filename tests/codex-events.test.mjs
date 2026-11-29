import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractCodexThreadCompletion,
  getCodexEventsCacheStats,
  loadCodexEvents,
  parseCodexThreadTimeline,
  peekCodexLiveActivity,
  resetCodexEventsCache,
  setCodexEventsCacheLimitsForTest,
} from '../lib/engines/codex-events.mjs';

function makeTempDir(t, prefix = 'pt-codex-events-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    resetCodexEventsCache();
    setCodexEventsCacheLimitsForTest();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
      // Ignore cleanup failures
    }
  });
  return dir;
}

test('codex-events maps full ThreadEvent/ThreadItem stream, merges item updates, strips U+00B7, and computes usage & summaries', (t) => {
  const root = makeTempDir(t);
  const eventsPath = join(root, 'events.jsonl');

  const promptBrief = [
    '# 子线程任务分配: [thr-012] 修复调度问题',
    '',
    '## 隔离工作区与 Git 分支',
    '- **分配的 Worktree 路径**: `/tmp/wt`',
    '',
    '## 任务指令',
    '排查并修复 Codex 事件流映射。',
    '',
    '## 完成与汇报规范',
    '请附 `### 线程总结`。',
  ].join('\n');

  const lines = [
    JSON.stringify({
      type: 'pt.turn_input',
      turn: 1,
      text: promptBrief,
      isBrief: true,
      createdAt: '2026-11-29T01:00:00.000Z',
    }),
    JSON.stringify({ type: 'thread.started', thread_id: '0199a213-aaaa-bbbb-cccc-ddddeeeeffff' }),
    JSON.stringify({ type: 'turn.started', timestamp: '2026-11-29T01:00:01.000Z' }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'reason-1',
        type: 'reasoning',
        text: 'Inspecting parser\u00b7details',
      },
      timestamp: '2026-11-29T01:00:03.000Z',
    }),
    JSON.stringify({
      type: 'item.started',
      item: {
        id: 'cmd-1',
        type: 'command_execution',
        command: 'node --test tests/codex-events.test.mjs',
        status: 'in_progress',
      },
      timestamp: '2026-11-29T01:00:04.000Z',
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'cmd-1',
        type: 'command_execution',
        command: 'node --test tests/codex-events.test.mjs',
        aggregated_output: 'pass 3',
        exit_code: 0,
        status: 'completed',
      },
      timestamp: '2026-11-29T01:00:07.000Z',
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'fc-1',
        type: 'file_change',
        changes: [{ path: 'lib/engines/codex-events.mjs', kind: 'update' }],
        status: 'completed',
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'mcp-1',
        type: 'mcp_tool_call',
        server: 'github',
        tool: 'get_issue',
        arguments: { number: 27 },
        result: { title: 'Codex Engine' },
        status: 'completed',
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'ws-1',
        type: 'web_search',
        query: 'codex exec json schema',
        status: 'completed',
      },
    }),
    JSON.stringify({
      type: 'item.updated',
      item: {
        id: 'todo-1',
        type: 'todo_list',
        items: [
          { text: 'Parse JSONL\u00b7stream', completed: true },
          { text: 'Build UI bridge', completed: false, status: 'in_progress' },
          { text: 'Run tests', completed: false },
        ],
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'msg-1',
        type: 'agent_message',
        text: '分析完成。\n\n### 线程总结\n已完成事件流解析与\u00b7清洗。',
      },
      timestamp: '2026-11-29T01:00:10.000Z',
    }),
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 12000, cached_input_tokens: 3000, output_tokens: 1500 },
      timestamp: '2026-11-29T01:00:11.000Z',
    }),
  ];

  writeFileSync(eventsPath, `${lines.join('\n')}\n`, 'utf8');

  const timeline = parseCodexThreadTimeline('thr-ev-1', [], {
    overrideEventsPath: eventsPath,
    runState: 'RUN_STATE_IDLE',
    compactLimit: 30000,
  });

  assert.equal(timeline.items.some((it) => it.kind === 'task_brief'), true);
  assert.equal(timeline.items.some((it) => it.kind === 'steps_card'), true);
  const traces = timeline.items.filter((it) => it.kind === 'trace');
  assert.equal(traces.length, 1);
  // cmd-1 started + completed merged into a single tool entry (cmd, file_change, mcp, web_search = 4 calls)
  assert.equal(traces[0].calls.length, 4);
  assert.equal(traces[0].calls[0].outputPreview, 'pass 3');
  assert.equal(traces[0].calls[0].done, true);
  assert.equal(traces[0].calls[1].category, 'edit');
  assert.equal(traces[0].calls[2].category, 'mcp');
  assert.equal(traces[0].calls[3].category, 'search');

  const assistant = timeline.items.find((it) => it.kind === 'assistant');
  assert.ok(assistant);
  assert.equal(assistant.isFinalReply, true);
  assert.equal(assistant.showFooter, true);

  const act = peekCodexLiveActivity('thr-ev-1', {
    overrideEventsPath: eventsPath,
    runState: 'RUN_STATE_IDLE',
    compactLimit: 30000,
  });
  assert.equal(act.codexSessionId, '0199a213-aaaa-bbbb-cccc-ddddeeeeffff');
  assert.equal(act.toolStepCount, 4);
  assert.deepEqual(act.stepsProgress, {
    done: 1,
    total: 3,
    currentTitle: 'Build UI bridge',
  });
  assert.equal(act.stepsList.length, 3);
  assert.equal(act.stepsList[0].title.includes('\u00b7'), false);
  assert.equal(act.usage.inputTokens, 9000);
  assert.equal(act.usage.cacheReadTokens, 3000);
  assert.equal(act.usage.outputTokens, 1500);
  assert.equal(act.usage.totalTokens, 13500);
  assert.equal(act.usage.contextTokens, 12000);
  assert.equal(act.usage.compactPercent, 40);
  assert.equal(act.lastSummary.includes('\u00b7'), false);
  assert.match(act.lastSummary, /已完成事件流解析/);

  const comp = extractCodexThreadCompletion('thr-ev-1', {
    overrideEventsPath: eventsPath,
    compactLimit: 30000,
  });
  assert.ok(comp.stepIndex >= 0);
  assert.match(comp.fullReport, /已完成事件流解析/);
  assert.equal(comp.fullReport.includes('\u00b7'), false);
});

test('codex-events handles malformed lines, incomplete trailing partial JSON line, incremental append, turn.failed, and LRU entry/byte caps', (t) => {
  const root = makeTempDir(t);
  const eventsPath = join(root, 'inc-events.jsonl');

  writeFileSync(
    eventsPath,
    [
      JSON.stringify({ type: 'thread.started', thread_id: '0199a213-inc-1111' }),
      '{corrupt_json_line_with_newline',
      '{"type":"turn.started"', // incomplete trailing line (no newline yet)
    ].join('\n'),
    'utf8',
  );

  const pass1 = loadCodexEvents('thr-inc', { overrideEventsPath: eventsPath });
  assert.equal(pass1.events.length, 1);
  assert.equal(pass1.events[0].thread_id, '0199a213-inc-1111');

  // Finish writing the partial line and append turn.failed
  appendFileSync(
    eventsPath,
    `,"timestamp":"2026-11-29T01:01:00.000Z"}\n${JSON.stringify({
      type: 'turn.failed',
      error: { message: 'Sandbox\u00b7blocked write' },
    })}\n`,
    'utf8',
  );

  const pass2 = loadCodexEvents('thr-inc', { overrideEventsPath: eventsPath });
  assert.equal(pass2.events.length, 3);
  const tl = parseCodexThreadTimeline('thr-inc', [], { overrideEventsPath: eventsPath });
  const errItem = tl.items.find((it) => it.kind === 'error');
  assert.ok(errItem);
  assert.equal(errItem.text.includes('\u00b7'), false);
  assert.match(errItem.text, /Sandbox - blocked write/);

  // Verify true LRU eviction by entry count & byte cap
  resetCodexEventsCache();
  setCodexEventsCacheLimitsForTest({ maxEntries: 2, maxBytes: 1500 });
  for (let i = 1; i <= 4; i++) {
    const p = join(root, `lru-${i}.jsonl`);
    writeFileSync(
      p,
      `${JSON.stringify({ type: 'thread.started', thread_id: `sess-${i}-${'x'.repeat(200)}` })}\n`,
      'utf8',
    );
    loadCodexEvents(`thr-lru-${i}`, { overrideEventsPath: p });
  }
  const stats = getCodexEventsCacheStats();
  assert.ok(stats.entries <= 2, `Expected LRU entries <= 2, got ${stats.entries}`);
  assert.ok(stats.totalBytes <= 1500, `Expected LRU bytes <= 1500, got ${stats.totalBytes}`);
});


test('P1-3 & P2-1: codex-events accumulates multi-turn usage without double-counting cached tokens and redacts secrets from errors', (t) => {
  const root = makeTempDir(t, 'pt-codex-p13-p21-');
  const eventsPath = join(root, 'usage-err-events.jsonl');
  writeFileSync(
    eventsPath,
    [
      JSON.stringify({ type: 'thread.started', thread_id: '0199a213-sec-1' }),
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn 1' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'err-item-1',
          type: 'error',
          message: 'Upstream header Authorization: Bearer secretToken123 and sk-proj-topsecret9999 failed',
        },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 12000, cached_input_tokens: 3000, output_tokens: 1500 },
      }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'Turn 2' }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 15000, cached_input_tokens: 10000, output_tokens: 500 },
      }),
      JSON.stringify({
        type: 'turn.failed',
        error: { message: 'Rejected key OPENAI_API_KEY=sk-live-secret123456 in request' },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const tl = parseCodexThreadTimeline('thr-sec', [], {
    overrideEventsPath: eventsPath,
    compactLimit: 30000,
  });
  const u = tl.reduced.usage;
  assert.ok(u);
  // Turn 1 uncached: 12000-3000=9000, Turn 2 uncached: 15000-10000=5000 -> total uncached=14000
  assert.equal(u.inputTokens, 14000);
  assert.equal(u.cacheReadTokens, 13000);
  assert.equal(u.outputTokens, 2000);
  assert.equal(u.totalTokens, 29000);
  assert.equal(u.contextTokens, 15000);
  assert.equal(u.compactPercent, 50);

  const errItems = tl.items.filter((it) => it.kind === 'error');
  assert.equal(errItems.length, 2);
  for (const item of errItems) {
    assert.equal(item.text.includes('secretToken123'), false);
    assert.equal(item.text.includes('topsecret9999'), false);
    assert.equal(item.text.includes('sk-live-secret123456'), false);
    assert.match(item.text, /\[redacted\]/);
  }
  const act = peekCodexLiveActivity('thr-sec', { overrideEventsPath: eventsPath, compactLimit: 30000 });
  assert.equal(act.lastError.includes('sk-live-secret123456'), false);
  assert.match(act.lastError, /\[redacted\]/);
});
