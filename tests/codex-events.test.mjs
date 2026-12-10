import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { redactPotentialSecrets } from '../lib/engines/codex-client.mjs';
import {
  extractCodexDuration,
  extractCodexThreadCompletion,
  getCodexEventsCacheStats,
  loadCodexEvents,
  parseCodexDurationTurns,
  parseCodexThreadTimeline,
  peekCodexLiveActivity,
  readCodexTurnStderrTail,
  resetCodexEventsCache,
  setCodexEventsCacheLimitsForTest,
} from '../lib/engines/codex-events.mjs';

function makeTempDir(t, prefix = 'pt-codex-events-') {
  const dir = makeTestTempDir(prefix);
  const geminiDir = join(dir, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  mkdirSync(join(appDataDir, 'apt'), { recursive: true });
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  t.after(() => {
    resetCodexEventsCache();
    setCodexEventsCacheLimitsForTest();
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    removeTestTempDir(dir);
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
  const fakeProjKey = ['sk', 'proj', 'topsecret9999'].join('-');
  const fakeLiveKey = ['sk', 'live', 'secret123456'].join('-');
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
          message: `Upstream header Authorization: Bearer secretToken123 and ${fakeProjKey} failed`,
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
        error: { message: `Rejected key OPENAI_API_KEY=${fakeLiveKey} in request` },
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
    assert.equal(item.text.includes(fakeLiveKey), false);
    assert.match(item.text, /\[redacted\]/);
  }
  const act = peekCodexLiveActivity('thr-sec', { overrideEventsPath: eventsPath, compactLimit: 30000 });
  assert.equal(act.lastError.includes(fakeLiveKey), false);
  assert.match(act.lastError, /\[redacted\]/);
});

test('Issue #31 G2/G6/G7/G8: redacted stderr tail + symlink guard, safe multi-file diffs, head+tail command output, and ptTimestamp durations', (t) => {
  const root = makeTempDir(t, 'pt-codex-g2678-');
  const runDir = join(root, 'codex-run');
  const worktreeDir = join(root, 'wt');
  const outsideFile = join(root, 'outside-secret.log');
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(worktreeDir, 'src'), { recursive: true });
  writeFileSync(join(worktreeDir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(worktreeDir, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');
  writeFileSync(outsideFile, ['OUTSIDE_SECRET', 'should_never_be_read\n'].join('='), 'utf8');

  // Turn 1 stderr with noise prefix > 2KB, secret token, and U+00B7 middle dot
  const stderrPath1 = join(runDir, 'turn-001.stderr.log');
  const filler = 'debug line padding before error\n'.repeat(80);
  const fakeStderrProjKey = ['sk', 'proj', 'secretValue987654'].join('-');
  writeFileSync(
    stderrPath1,
    `${filler}Trace step\u00b7detail\nFatal error: OPENAI_API_KEY=${fakeStderrProjKey}\nTraceback end line\n`,
    'utf8',
  );
  const tail1 = readCodexTurnStderrTail('thr-g', 1, {
    overrideEventsPath: join(runDir, 'events.jsonl'),
    maxBytes: 2048,
  });
  assert.ok(tail1.length <= 2048);
  assert.equal(tail1.includes(fakeStderrProjKey), false);
  assert.equal(tail1.includes('\u00b7'), false);
  assert.match(tail1, /OPENAI_API_KEY=\[redacted\]/);
  assert.match(tail1, /Traceback end line/);

  // Turn 2 symlink stderr must fail closed cleanly (return empty string)
  const symlinkStderrPath = join(runDir, 'turn-002.stderr.log');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, symlinkStderrPath, 'file');
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    const tailSymlink = readCodexTurnStderrTail('thr-g', 2, {
      overrideEventsPath: join(runDir, 'events.jsonl'),
    });
    assert.equal(tailSymlink, '', 'Symlink stderr file must be rejected fail-closed');
  }

  // Events timeline covering G6 multi-file + traversal + diff, G7 head+tail cmd, G8 ptTimestamp, G2 stderr exit
  const longCmdOut =
    'HEAD_LINE_1\nHEAD_LINE_2\n' +
    'middle output padding line 1234567890\n'.repeat(70) +
    'TAIL_ASSERTION_FAILED: expected 42 received 0\n';
  const diffSample = '@@ -1,2 +1,2 @@\n-const x = 1;\n+const x = 2;\n';

  const eventsPath = join(runDir, 'events.jsonl');
  writeFileSync(
    eventsPath,
    [
      JSON.stringify({
        type: 'pt.turn_input',
        turn: 1,
        text: 'Inspect trace diff and error tail',
        isBrief: false,
        createdAt: '2026-11-29T02:00:00.000Z',
      }),
      JSON.stringify({
        type: 'thread.started',
        thread_id: '0199a213-g2678-1',
        ptTimestamp: '2026-11-29T02:00:01.000Z',
      }),
      JSON.stringify({
        type: 'turn.started',
        ptTimestamp: '2026-11-29T02:00:02.000Z',
      }),
      JSON.stringify({
        type: 'item.completed',
        ptTimestamp: '2026-11-29T02:00:14.000Z',
        item: {
          id: 'r-g8',
          type: 'reasoning',
          text: 'Comparing file_change and command_execution behavior.',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        ptTimestamp: '2026-11-29T02:00:18.000Z',
        item: {
          id: 'fc-g6',
          type: 'file_change',
          changes: [
            { kind: 'update', path: 'src/a.mjs', diff: diffSample },
            { kind: 'update', path: 'src/b.mjs' },
            { kind: 'update', path: '../outside-secret.log' },
          ],
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        ptTimestamp: '2026-11-29T02:00:25.000Z',
        item: {
          id: 'cmd-g7',
          type: 'command_execution',
          command: 'node --test tests/failing.test.mjs --verbose',
          aggregated_output: longCmdOut,
          exit_code: 2,
          status: 'failed',
        },
      }),
      JSON.stringify({
        type: 'pt.turn_exit',
        turn: 1,
        exitCode: 1,
        signal: '',
        endedAt: '2026-11-29T02:00:26.000Z',
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const mockThread = {
    threadId: 'thr-g',
    worktreePath: worktreeDir,
    codex: { sessionId: '0199a213-g2678-1' },
  };
  const tl = parseCodexThreadTimeline(mockThread, [], { overrideEventsPath: eventsPath });

  // G8 trace + thought duration accuracy via ptTimestamp
  const trace = tl.items.find((it) => it.kind === 'trace');
  assert.ok(trace);
  assert.ok(trace.durationSec >= 20, `Expected trace duration >= 20s, got ${trace.durationSec}`);
  const thought = trace.entries.find((en) => en.kind === 'thought');
  assert.ok(thought);
  assert.equal(thought.durationSec, 12);

  // G6 multi-file safe file:/// URIs + traversal blocked + diffPreview
  const editCall = trace.calls.find((c) => c.name === 'file_change');
  assert.ok(editCall);
  assert.equal(editCall.files.length, 3);
  assert.ok(editCall.files[0].fileUri.startsWith('file:///'));
  assert.ok(editCall.files[1].fileUri.startsWith('file:///'));
  assert.equal(editCall.files[2].fileUri, '', 'Relative .. traversal must never emit file:/// link');
  assert.match(editCall.diffPreview, /\+const x = 2;/);

  // G7 head+tail output preservation + exitCode
  const cmdCall = trace.calls.find((c) => c.name === 'command_execution');
  assert.ok(cmdCall);
  assert.equal(cmdCall.exitCode, 2);
  assert.match(cmdCall.outputPreview, /HEAD_LINE_1/);
  assert.match(cmdCall.outputPreview, /omitted \d+ chars/);
  assert.match(cmdCall.outputPreview, /TAIL_ASSERTION_FAILED/);

  // G2 stderr tail surfaced in timeline error & summary
  const errItem = tl.items.find((it) => it.kind === 'error');
  assert.ok(errItem);
  assert.match(errItem.text, /OPENAI_API_KEY=\[redacted\]/);
  assert.match(errItem.text, /Traceback end line/);
  assert.match(tl.reduced.lastError, /Traceback end line/);
  assert.match(tl.reduced.lastSummary, /Codex 异常退出/);

  // G8 parseCodexDurationTurns + extractCodexDuration honor ptTimestamp & historical fallback
  const dur = extractCodexDuration(mockThread, {
    overrideEventsPath: eventsPath,
    isRunning: false,
  });
  assert.ok(dur.totalMs >= 25000, `Expected turn totalMs >= 25000, got ${dur.totalMs}`);

  // Historical log fallback (no intermediate timestamps between pt.turn_input and pt.turn_exit)
  const histPath = join(root, 'historical-events.jsonl');
  writeFileSync(
    histPath,
    [
      JSON.stringify({
        type: 'pt.turn_input',
        turn: 1,
        text: 'Legacy run without intermediate timestamps',
        createdAt: '2026-11-29T03:00:00.000Z',
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'r-old', type: 'reasoning', text: 'Legacy reasoning step' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      JSON.stringify({
        type: 'pt.turn_exit',
        turn: 1,
        exitCode: 0,
        endedAt: '2026-11-29T03:00:19.000Z',
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  const histTl = parseCodexThreadTimeline(mockThread, [], { overrideEventsPath: histPath });
  const histTrace = histTl.items.find((it) => it.kind === 'trace');
  assert.ok(histTrace);
  assert.equal(histTrace.durationSec, 19);
  assert.equal(histTrace.entries.find((e) => e.kind === 'thought')?.durationSec, 19);
  const histParsed = parseCodexDurationTurns(loadCodexEvents(mockThread, { overrideEventsPath: histPath }).events);
  assert.equal(histParsed.turns.length, 1);
  assert.ok(histParsed.turns[0].lastNonUserMs > histParsed.turns[0].startMs);
});

test('Issue #31 P1-1/P1-2/P1-3/P2-1/P2-2: sessionId regex guard, multiline ANTIGRAVITY_CSRF_TOKEN/*_TOKEN redaction, command detail cap, per-turn lastError reset, and fail-closed fileUri', (t) => {
  const root = makeTempDir(t, 'pt-codex-review-fixes-');

  // P1-2: multiline preservation + ANTIGRAVITY_CSRF_TOKEN & *_TOKEN / *_SECRET redaction + zero U+00B7
  const rawMultiline = [
    'Line 1\u00b7with middle dot',
    'ANTIGRAVITY_CSRF_TOKEN=csrf-secret-value-123',
    'CUSTOM_DEPLOY_TOKEN="my-deploy-tok"',
    'APP_WEBHOOK_SECRET: webhook_sec_987',
    'DB_PASSWORD=p@ssw0rd! max_tokens=1000',
  ].join('\n');
  const redacted = redactPotentialSecrets(rawMultiline);
  assert.equal(redacted.includes('\u00b7'), false);
  assert.equal(redacted.split('\n').length, 5, 'redactPotentialSecrets must preserve all line breaks');
  assert.equal(redacted.includes('csrf-secret-value-123'), false);
  assert.equal(redacted.includes('my-deploy-tok'), false);
  assert.equal(redacted.includes('webhook_sec_987'), false);
  assert.equal(redacted.includes('p@ssw0rd!'), false);
  assert.match(redacted, /ANTIGRAVITY_CSRF_TOKEN=\[redacted\]/);
  assert.match(redacted, /CUSTOM_DEPLOY_TOKEN=\[redacted\]/);
  assert.match(redacted, /APP_WEBHOOK_SECRET:\[redacted\]/);
  assert.match(redacted, /max_tokens=1000/, 'Benign plural token count parameter must not be over-redacted');

  // P1-1, P1-3, P2-1, P2-2 in event stream reduction
  const eventsPath = join(root, 'review-fixes.jsonl');
  const hugeCmd = `echo ANTIGRAVITY_CSRF_TOKEN=leak-cmd-secret && ` + 'x'.repeat(3200) + ' && echo END_CMD';
  writeFileSync(
    eventsPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn 1 fails', createdAt: '2026-11-29T04:00:00.000Z' }),
      JSON.stringify({ type: 'thread.started', thread_id: '0199-bad && calc.exe' }),
      JSON.stringify({ type: 'thread.started', thread_id: '../escape' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'fc-nobase', type: 'file_change', changes: [{ kind: 'update', path: '/etc/passwd' }], status: 'completed' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'cmd-huge', type: 'command_execution', command: hugeCmd, aggregated_output: 'ok', exit_code: 0, status: 'completed' } }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Turn 1 crashed with CUSTOM_ACCESS_TOKEN=secret111' } }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'Turn 2 succeeds', createdAt: '2026-11-29T04:01:00.000Z' }),
      JSON.stringify({ type: 'thread.started', thread_id: '0199a213-valid-session-99' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'msg-t2', type: 'agent_message', text: 'Recovered ok' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Thread without workDir context & tainted initial sessionId
  const tl = parseCodexThreadTimeline(
    { threadId: 'thr-p1p2', codex: { sessionId: 'tainted;rm -rf /' } },
    [],
    { overrideEventsPath: eventsPath, runState: 'RUN_STATE_IDLE' },
  );

  // P1-1: tainted initial sessionId & injected thread.started skipped; valid sessionId accepted
  assert.equal(tl.reduced.codexSessionId, '0199a213-valid-session-99');

  // P1-3: new successful turn resets reduced.lastError so stale turn-1 error does not leak
  assert.equal(tl.reduced.lastError, '');

  // P2-2: file_change without baseWorkDir must NOT build file:/// URI even for absolute paths
  const turn1Trace = tl.items.find((it) => it.kind === 'trace');
  assert.ok(turn1Trace);
  const fc = turn1Trace.calls.find((c) => c.name === 'file_change');
  assert.equal(fc.fileUri, '');
  assert.equal(fc.files[0].fileUri, '');

  // P2-1: oversized command detail truncated <= 2400 chars and redacted
  const cmdCall = turn1Trace.calls.find((c) => c.name === 'command_execution');
  assert.ok(cmdCall.detail.length <= 2400);
  assert.equal(cmdCall.detail.includes('leak-cmd-secret'), false);
  assert.match(cmdCall.detail, /ANTIGRAVITY_CSRF_TOKEN=\[redacted\]/);
  assert.match(cmdCall.detail, /END_CMD/);
});

test('Issue #55: non-fatal item.error stays visible without triggering hasTurnError, while real failures and multi-turn transitions converge accurately', (t) => {
  const root = makeTempDir(t, 'pt-codex-issue55-events-');

  // 1. Full happy path with non-fatal item.completed(type="error") -> agent_message -> turn.completed -> pt.turn_exit(0)
  const warnEventsPath = join(root, 'nonfatal-item-error.jsonl');
  writeFileSync(
    warnEventsPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Run task with marketplace timeout', createdAt: '2026-12-03T01:00:00.000Z' }),
      JSON.stringify({ type: 'thread.started', thread_id: '0199a213-issue55-warn-1' }),
      JSON.stringify({ type: 'turn.started', ptTimestamp: '2026-12-03T01:00:01.000Z' }),
      JSON.stringify({
        type: 'item.completed',
        ptTimestamp: '2026-12-03T01:00:31.000Z',
        item: {
          id: 'item_6',
          type: 'error',
          message: 'Background plugin marketplace refresh timed out after 30s (Authorization: Bearer tokSecret55)',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        ptTimestamp: '2026-12-03T01:00:40.000Z',
        item: {
          id: 'msg_1',
          type: 'agent_message',
          text: 'All requested edits succeeded.\n\n### 线程总结\n已完成修复与校验。',
        },
      }),
      JSON.stringify({
        type: 'turn.completed',
        ptTimestamp: '2026-12-03T01:00:41.000Z',
        usage: { input_tokens: 800, cached_input_tokens: 200, output_tokens: 150 },
      }),
      JSON.stringify({
        type: 'pt.turn_exit',
        turn: 1,
        exitCode: 0,
        signal: '',
        endedAt: '2026-12-03T01:00:41.500Z',
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const tlWarn = parseCodexThreadTimeline('thr-55-warn', [], {
    overrideEventsPath: warnEventsPath,
    runState: 'RUN_STATE_IDLE',
  });
  const warnErrItems = tlWarn.items.filter((it) => it.kind === 'error');
  assert.equal(warnErrItems.length, 1, 'Non-fatal item.error must remain visible in timeline');
  assert.equal(warnErrItems[0].nonFatal, true);
  assert.match(warnErrItems[0].text, /Background plugin marketplace refresh timed out/);
  assert.equal(warnErrItems[0].text.includes('tokSecret55'), false);
  assert.match(warnErrItems[0].text, /\[redacted\]/);

  assert.equal(tlWarn.reduced.hasTurnError, false);
  assert.equal(tlWarn.reduced.lastError, '');
  assert.equal(tlWarn.reduced.turnCompletedInCurrentTurn, true);
  assert.equal(tlWarn.reduced.turnExitCode, 0);
  assert.equal(tlWarn.reduced.nonFatalItemErrors.length, 1);
  assert.match(tlWarn.reduced.lastItemWarning, /Background plugin marketplace refresh timed out/);
  assert.match(tlWarn.reduced.lastSummary, /已完成修复与校验/);
  assert.equal(tlWarn.reduced.lastSummary.startsWith('[Codex 异常退出]'), false);

  const actWarn = peekCodexLiveActivity('thr-55-warn', {
    overrideEventsPath: warnEventsPath,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(actWarn.hasTurnError, false);
  assert.equal(actWarn.lastError, '');
  assert.equal(actWarn.turnCompletedInCurrentTurn, true);
  assert.equal(actWarn.nonFatalItemErrors.length, 1);

  const compWarn = extractCodexThreadCompletion('thr-55-warn', { overrideEventsPath: warnEventsPath });
  assert.equal(compWarn.hasTurnError, false);
  assert.equal(compWarn.turnCompletedInCurrentTurn, true);
  assert.ok(compWarn.stepIndex >= 0);
  assert.match(compWarn.fullReport, /已完成修复与校验/);

  // 2. Genuine failures still produce hasTurnError === true and turnCompletedInCurrentTurn === false
  // 2a. turn.failed after non-fatal item.error
  const failTurnPath = join(root, 'fatal-turn-failed.jsonl');
  writeFileSync(
    failTurnPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Run failing turn', createdAt: '2026-12-03T02:00:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'w1', type: 'error', message: 'Plugin timeout warning' } }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Model quota exhausted' } }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 1, signal: '', endedAt: '2026-12-03T02:00:05.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actFail = peekCodexLiveActivity('thr-55-fail', { overrideEventsPath: failTurnPath, runState: 'RUN_STATE_IDLE' });
  assert.equal(actFail.hasTurnError, true);
  assert.equal(actFail.turnCompletedInCurrentTurn, false);
  assert.match(actFail.lastError, /Model quota exhausted/);

  // 2b. Unrecovered top-level `error` event without subsequent turn.completed
  const topErrFatalPath = join(root, 'top-error-fatal.jsonl');
  writeFileSync(
    topErrFatalPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Run top error', createdAt: '2026-12-03T02:10:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'error', message: 'Fatal stream disconnect' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 1, signal: '', endedAt: '2026-12-03T02:10:02.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actTopFatal = peekCodexLiveActivity('thr-55-top-fatal', { overrideEventsPath: topErrFatalPath, runState: 'RUN_STATE_IDLE' });
  assert.equal(actTopFatal.hasTurnError, true);
  assert.equal(actTopFatal.turnCompletedInCurrentTurn, false);
  assert.match(actTopFatal.lastError, /Fatal stream disconnect/);

  // 2c. Transient top-level `error` followed by normal turn.completed & exitCode=0 recovers cleanly
  const topErrRecoveredPath = join(root, 'top-error-recovered.jsonl');
  writeFileSync(
    topErrRecoveredPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Run transient reconnect', createdAt: '2026-12-03T02:20:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'error', message: 'Reconnecting stream... 1/5' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'msg_rec', type: 'agent_message', text: 'Recovered output' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', endedAt: '2026-12-03T02:20:05.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const tlTopRec = parseCodexThreadTimeline('thr-55-top-rec', [], { overrideEventsPath: topErrRecoveredPath, runState: 'RUN_STATE_IDLE' });
  assert.equal(tlTopRec.reduced.hasTurnError, false);
  assert.equal(tlTopRec.reduced.lastError, '');
  assert.equal(tlTopRec.reduced.turnCompletedInCurrentTurn, true);
  assert.ok(tlTopRec.items.some((it) => it.kind === 'error' && /Reconnecting stream/.test(it.text)));

  // 2d. Non-zero exitCode=1 even if turn.completed arrived, and synthetic null exitCode without turn.completed
  const nonZeroAfterCompletePath = join(root, 'nonzero-after-complete.jsonl');
  writeFileSync(
    nonZeroAfterCompletePath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Crash on exit', createdAt: '2026-12-03T02:30:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 1, signal: '', endedAt: '2026-12-03T02:30:03.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actNonZero = peekCodexLiveActivity('thr-55-nz', { overrideEventsPath: nonZeroAfterCompletePath, runState: 'RUN_STATE_IDLE' });
  assert.equal(actNonZero.hasTurnError, true);
  assert.equal(actNonZero.turnCompletedInCurrentTurn, false);

  const missingCompleteNullExitPath = join(root, 'missing-complete-null-exit.jsonl');
  writeFileSync(
    missingCompleteNullExitPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Died silently', createdAt: '2026-12-03T02:35:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'w-null', type: 'error', message: 'Plugin timeout' } }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: null, signal: '', abnormal: true, endedAt: '2026-12-03T02:35:10.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actNullAbnormal = peekCodexLiveActivity('thr-55-null-abn', {
    overrideEventsPath: missingCompleteNullExitPath,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(actNullAbnormal.hasTurnError, true);
  assert.equal(actNullAbnormal.turnCompletedInCurrentTurn, false);
  assert.equal(actNullAbnormal.lastCompletedAt, '');

  // 3. Multi-turn switches:
  // 3a. Turn 1 non-fatal item.error + turn.completed -> Turn 2 genuine turn.failed
  const multiWarnThenFailPath = join(root, 'multi-warn-then-fail.jsonl');
  writeFileSync(
    multiWarnThenFailPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn 1', createdAt: '2026-12-03T03:00:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'w_t1', type: 'error', message: 'Turn 1 plugin timeout' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm_t1', type: 'agent_message', text: 'Turn 1 finished cleanly.' } }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-12-03T03:00:05.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', endedAt: '2026-12-03T03:00:05.500Z' }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'Turn 2', createdAt: '2026-12-03T03:01:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Turn 2 fatal failure' } }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 2, exitCode: 1, signal: '', endedAt: '2026-12-03T03:01:04.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const compWarnThenFail = extractCodexThreadCompletion('thr-55-m1', {
    overrideEventsPath: multiWarnThenFailPath,
  });
  assert.equal(compWarnThenFail.hasTurnError, true);
  assert.equal(compWarnThenFail.turnCompletedInCurrentTurn, false);
  assert.equal(compWarnThenFail.turnExitCode, 1);
  assert.match(compWarnThenFail.lastError, /Turn 2 fatal failure/);
  assert.equal(compWarnThenFail.fullReport, '', 'Stale Turn 1 fullReport must not leak into failed Turn 2');
  assert.deepEqual(compWarnThenFail.nonFatalItemErrors, []);

  // 3b. Turn 1 turn.failed -> Turn 2 non-fatal item.error + normal turn.completed
  const multiFailThenWarnOkPath = join(root, 'multi-fail-then-warn-ok.jsonl');
  writeFileSync(
    multiFailThenWarnOkPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn 1 fails', createdAt: '2026-12-03T03:10:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Turn 1 crashed' } }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 1, signal: '', endedAt: '2026-12-03T03:10:02.000Z' }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'Turn 2 retries', createdAt: '2026-12-03T03:11:00.000Z' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'w_t2', type: 'error', message: 'Turn 2 non-fatal marketplace warning' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm_t2', type: 'agent_message', text: 'Turn 2 succeeded.\n\n### 线程总结\n二轮重试成功。' } }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-12-03T03:11:08.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 2, exitCode: 0, signal: '', endedAt: '2026-12-03T03:11:08.500Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const compFailThenOk = extractCodexThreadCompletion('thr-55-m2', {
    overrideEventsPath: multiFailThenWarnOkPath,
  });
  assert.equal(compFailThenOk.hasTurnError, false);
  assert.equal(compFailThenOk.lastError, '');
  assert.equal(compFailThenOk.turnCompletedInCurrentTurn, true);
  assert.equal(compFailThenOk.turnExitCode, 0);
  assert.match(compFailThenOk.lastItemWarning, /Turn 2 non-fatal marketplace warning/);
  assert.match(compFailThenOk.fullReport, /二轮重试成功/);

  // 3c. Multi-turn without pt.turn_input boundary (bare turn.started -> turn.failed -> turn.started -> item.error -> turn.completed)
  const bareMultiPath = join(root, 'bare-multi-turn.jsonl');
  writeFileSync(
    bareMultiPath,
    [
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Bare turn 1 failed' } }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'w_bare', type: 'error', message: 'Bare non-fatal warning' } }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm_bare', type: 'agent_message', text: 'Bare turn 2 ok' } }),
      JSON.stringify({ type: 'turn.completed' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actBare = peekCodexLiveActivity('thr-55-bare', {
    overrideEventsPath: bareMultiPath,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(actBare.hasTurnError, false);
  assert.equal(actBare.lastError, '');
  assert.equal(actBare.turnCompletedInCurrentTurn, true);
  assert.match(actBare.lastItemWarning, /Bare non-fatal warning/);

  // 4. [P1-2 & P2-1] turnCompletedAtInCurrentTurn stays isolated from Turn 1 on Turn 2 crash, and turn.completed + SIGKILL fails closed
  const multiSigAndTsPath = join(root, 'multi-sigkill-ts.jsonl');
  writeFileSync(
    multiSigAndTsPath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn 1', createdAt: '2026-01-01T00:59:00.000Z' }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-01-01T01:00:00.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', endedAt: '2026-01-01T01:00:01.000Z' }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'Turn 2', createdAt: '2026-01-02T00:00:00.000Z' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm2_sig', type: 'agent_message', text: 'Partial done' } }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-01-02T00:01:00.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 2, exitCode: null, signal: 'SIGKILL', endedAt: '2026-01-02T00:01:02.000Z' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actSig = peekCodexLiveActivity('thr-55-sig', {
    overrideEventsPath: multiSigAndTsPath,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(actSig.hasTurnError, true);
  assert.equal(actSig.turnCompletedInCurrentTurn, false);
  assert.equal(actSig.turnExitSignal, 'SIGKILL');
  assert.match(actSig.lastError, /SIGKILL/);
  assert.equal(actSig.lastCompletedAt, '2026-01-02T00:01:00.000Z');

  const multiTurn2MissingCompletePath = join(root, 'multi-t2-missing-complete.jsonl');
  writeFileSync(
    multiTurn2MissingCompletePath,
    [
      JSON.stringify({ type: 'pt.turn_input', turn: 1, text: 'Turn 1', createdAt: '2026-01-01T00:59:00.000Z' }),
      JSON.stringify({ type: 'turn.completed', ptTimestamp: '2026-01-01T01:00:00.000Z' }),
      JSON.stringify({ type: 'pt.turn_exit', turn: 1, exitCode: 0, signal: '', endedAt: '2026-01-01T01:00:01.000Z' }),
      JSON.stringify({ type: 'pt.turn_input', turn: 2, text: 'Turn 2', createdAt: '2026-01-02T00:00:00.000Z' }),
      JSON.stringify({ type: 'turn.started', ptTimestamp: '2026-01-02T00:00:01.000Z' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm2_mid', type: 'agent_message', text: 'Mid-turn reply' } }),
    ].join('\n') + '\n',
    'utf8',
  );
  const actT2Mid = peekCodexLiveActivity('thr-55-t2mid', {
    overrideEventsPath: multiTurn2MissingCompletePath,
    runState: 'RUN_STATE_IDLE',
  });
  assert.equal(actT2Mid.turnCompletedInCurrentTurn, false);
  assert.equal(actT2Mid.turnCompletedAtInCurrentTurn, '');
  assert.equal(actT2Mid.lastCompletedAt, '2026-01-01T01:00:00.000Z');
});
