import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  configureTranscriptCache,
  getTranscriptCacheStats,
  loadTranscriptSteps,
  parseThreadTranscript,
  peekLiveActivity,
  resetTranscriptCaches,
  scanPendingBackgroundTasks,
} from '../lib/transcript.mjs';

function createTempTranscriptEnv(t, prefix = 'pt-large-tx-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const brainDir = join(appDataDir, 'brain');
  mkdirSync(brainDir, { recursive: true });

  const prev = {
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
  };
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  resetTranscriptCaches({ resetLimits: true });

  t.after(() => {
    resetTranscriptCaches({ resetLimits: true });
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  const writePair = (convId, mainContent, fullContent = null) => {
    const logDir = join(brainDir, convId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const txPath = join(logDir, 'transcript.jsonl');
    const fullPath = join(logDir, 'transcript_full.jsonl');
    writeFileSync(txPath, typeof mainContent === 'string' ? mainContent : `${mainContent.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
    if (fullContent !== null) {
      writeFileSync(fullPath, typeof fullContent === 'string' ? fullContent : `${fullContent.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
    }
    return { txPath, fullPath };
  };

  return { tempRoot, brainDir, writePair };
}

test('> 48 MB transcript + transcript_full incremental tail read, shared single tail key pagination, UTF-8 multibyte cut boundary, and fullTailCache budget & truncation invalidation', (t) => {
  const { brainDir, writePair } = createTempTranscriptEnv(t, 'pt-large-tail-');
  const convId = 'conv-large-tail-50mb';
  const logDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  const txPath = join(logDir, 'transcript.jsonl');
  const fullPath = join(logDir, 'transcript_full.jsonl');

  // Build > 49 MB transcript.jsonl + > 10 MB transcript_full.jsonl
  const blockLines = [];
  for (let i = 0; i < 40; i++) {
    const idx = i * 2;
    blockLines.push(
      JSON.stringify({
        step_index: idx,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>Historical task block #${i}</USER_REQUEST>`,
        created_at: '2026-12-01T00:00:00.000Z',
      }),
    );
    blockLines.push(
      JSON.stringify({
        step_index: idx + 1,
        type: 'GENERIC',
        status: 'DONE',
        content: `Historical output ${'D'.repeat(2000)}`,
        created_at: '2026-12-01T00:00:01.000Z',
      }),
    );
  }
  const blockChunk = `${blockLines.join('\n')}\n`;
  const fullGenericChunk = `${JSON.stringify({
    step_index: 1,
    type: 'GENERIC',
    status: 'DONE',
    content: `Full historical blob ${'F'.repeat(16000)}`,
  })}\n`;

  const txChunks = [];
  let txBytes = 0;
  while (txBytes < 50 * 1024 * 1024) {
    txChunks.push(blockChunk);
    txBytes += Buffer.byteLength(blockChunk);
  }

  // Append recent tail turns including nested object containing "step_index" (P2-6 regression) & truncated PLANNER_RESPONSE
  const tailStepBase = 90000;
  const recentTurnLines = [];
  const fullTailLines = [];
  for (let r = 0; r < 140; r++) {
    const sIdx = tailStepBase + r * 2;
    recentTurnLines.push(
      JSON.stringify({
        step_index: sIdx,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>Recent turn ${r} 中文边界🚀</USER_REQUEST>`,
        created_at: '2026-12-14T01:05:00.000Z',
      }),
    );
    if (r === 139) {
      recentTurnLines.push(
        JSON.stringify({
          step_index: sIdx + 1,
          type: 'PLANNER_RESPONSE',
          truncated_fields: ['content'],
          content: 'Short preview <truncated 4000 bytes>',
          created_at: '2026-12-14T01:09:05.000Z',
        }),
      );
      fullTailLines.push(
        JSON.stringify({
          meta: { step_index: 999999 },
          step_index: sIdx + 1,
          type: 'PLANNER_RESPONSE',
          content: 'FULL_RESOLVED_TAIL_REPLY_50MB_OK',
          created_at: '2026-12-14T01:09:05.000Z',
        }),
      );
    } else {
      recentTurnLines.push(
        JSON.stringify({
          step_index: sIdx + 1,
          type: 'PLANNER_RESPONSE',
          content: `Recent reply ${r}`,
          created_at: '2026-12-14T01:05:05.000Z',
        }),
      );
    }
  }
  txChunks.push(`${recentTurnLines.join('\n')}\n`);
  writeFileSync(txPath, txChunks.join(''), 'utf8');

  const fullChunks = [];
  for (let f = 0; f < 640; f++) {
    fullChunks.push(fullGenericChunk);
  }
  fullChunks.push(`${fullTailLines.join('\n')}\n`);
  writeFileSync(fullPath, fullChunks.join(''), 'utf8');

  assert.ok(statSync(txPath).size > 49 * 1024 * 1024, 'Fixture transcript.jsonl must exceed 49 MB');

  // 1. Cold tail read & shared single-key pagination (P1-3: maxItems 60 -> 80 -> 120 -> 160 keeps timeline === 1!)
  const p60 = parseThreadTranscript(convId, [], { maxItems: 60 });
  assert.equal(p60.hasMore, true);
  assert.equal(p60.items.length, 60);
  assert.ok(p60.items.some((it) => it.kind === 'assistant' && it.text === 'FULL_RESOLVED_TAIL_REPLY_50MB_OK'));

  for (const pageLimit of [80, 120, 160]) {
    const paged = parseThreadTranscript(convId, [], { maxItems: pageLimit });
    assert.equal(paged.items.length, pageLimit);
  }
  const statsAfterPaging = getTranscriptCacheStats();
  assert.equal(statsAfterPaging.fullTranscript, 0, 'Large tail read must bypass fullTranscriptCache');
  assert.equal(statsAfterPaging.timeline, 1, 'Pagination across limits must share single per-conversation tail cache key');
  assert.ok(statsAfterPaging.fullTailBytes <= Math.min(8 * 1024 * 1024, Math.floor(statsAfterPaging.maxBytes * 0.2)));

  // 2. Append a new turn -> incremental resume avoids 50MB reread (diagnostic + CI-safe < 2000ms threshold)
  appendFileSync(
    txPath,
    `${JSON.stringify({
      step_index: 95000,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>Incremental wakeup turn</USER_REQUEST>',
      created_at: '2026-12-14T02:00:00.000Z',
    })}\n${JSON.stringify({
      step_index: 95001,
      type: 'PLANNER_RESPONSE',
      content: 'Incremental tail answer ready',
      created_at: '2026-12-14T02:00:02.000Z',
    })}\n`,
    'utf8',
  );

  const t0 = performance.now();
  const incParsed = parseThreadTranscript(convId, [], { maxItems: 60 });
  const incElapsedMs = performance.now() - t0;
  t.diagnostic(`>49MB transcript incremental resume took ${incElapsedMs.toFixed(2)}ms`);
  assert.ok(incParsed.items.some((it) => it.kind === 'assistant' && it.text === 'Incremental tail answer ready'));
  assert.ok(incElapsedMs < 2000, `Expected incremental >48MB tail resume well under 2000ms, got ${incElapsedMs.toFixed(1)}ms`);

  // 3. UTF-8 multibyte character split right at tailBytes window boundary -> cleanly dropped without U+FFFD corruption
  const convUtf8 = 'conv-utf8-split-01';
  const multiBytePrefix = `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `头部填充:${'汉'.repeat(800)}` })}\n`;
  const midEmojiStep = `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: `中间会被切开的消息:${'🚀'.repeat(200)}` })}\n`;
  const cleanTailStep = `${JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>完整尾行你好🎉</USER_REQUEST>' })}\n`;
  const utf8Raw = `${multiBytePrefix}${midEmojiStep}${cleanTailStep}`;
  writePair(convUtf8, utf8Raw);
  // Pick tailBytes splitting right inside midEmojiStep (guaranteed non-newline, inside 4-byte UTF-8 emoji bytes!)
  const tailCutInsideEmoji = Buffer.byteLength(cleanTailStep) + 80;
  const loadedSplit = loadTranscriptSteps({ conversationId: convUtf8, tailBytes: tailCutInsideEmoji, resolveFull: false });
  assert.equal(loadedSplit.truncatedByTail, true);
  assert.equal(loadedSplit.steps.length, 1, 'Partial first line split inside multibyte UTF-8 must be dropped cleanly');
  assert.equal(loadedSplit.steps[0].step_index, 2);
  assert.ok(!JSON.stringify(loadedSplit.steps[0]).includes('\uFFFD'), 'Surviving lines must never contain U+FFFD replacement chars');

  // 4. fullTailStepCache invalidates cleanly on transcript_full truncation/rewrite and enforces sub-budget cap
  const convFullInv = 'conv-full-tail-inv';
  const { fullPath: fullInvPath } = writePair(
    convFullInv,
    [
      { step_index: 0, type: 'USER_INPUT', content: 'start' },
      { step_index: 1, type: 'PLANNER_RESPONSE', truncated_fields: ['content'], content: 'trunc <truncated 5000>' },
    ],
    [
      { step_index: 0, type: 'USER_INPUT', content: 'start' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: `OLD_FULL_BODY_${'Z'.repeat(8000)}` },
    ],
  );
  // Load tail-only via resolveFull
  const tailLoad1 = loadTranscriptSteps({ conversationId: convFullInv, tailBytes: 120, resolveFull: true, fullOnlyNonGeneric: true });
  assert.ok(tailLoad1.steps.some((s) => s.content?.startsWith('OLD_FULL_BODY_')));
  assert.ok(getTranscriptCacheStats().fullTail >= 1);

  // Rewrite & truncate transcript_full.jsonl to smaller content -> cache must invalidate immediately
  writeFileSync(
    fullInvPath,
    `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'NEW_SHORT_REWRITTEN' })}\n`,
    'utf8',
  );
  const tailLoad2 = loadTranscriptSteps({ conversationId: convFullInv, tailBytes: 120, resolveFull: true, fullOnlyNonGeneric: true });
  assert.ok(tailLoad2.steps.some((s) => s.content === 'NEW_SHORT_REWRITTEN'));

  // Configure tiny global byte cap -> fullTailBytes must obey <= 20% budget strictly
  configureTranscriptCache({ maxBytes: 4000 });
  const cappedStats = getTranscriptCacheStats();
  assert.ok(cappedStats.fullTailBytes <= Math.floor(4000 * 0.2));

  // 5. thr-1046 P2-1 regression: uncommitted half-line in transcript_full.jsonl never advances offset past '\n'
  //    or permanently blacklists missing index, AND Phase 1 append-only reuse picks up newly appended steps!
  resetTranscriptCaches({ resetLimits: true });
  const convHalf = 'conv-full-tail-half-line';
  const fullLine0 = JSON.stringify({
    step_index: 0,
    type: 'USER_INPUT',
    content: `Seed prefix padding to fix 256-byte head signature: ${'P'.repeat(280)}`,
  });
  const step1FullJson = JSON.stringify({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    content: 'STEP1_CACHED_TAIL_BODY',
  });
  const step2FullJson = JSON.stringify({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    content: 'STEP2_HALF_LINE_FLUSH_RECOVERED_OK',
  });
  const splitPos = Math.floor(step2FullJson.length / 2);
  const step2FirstHalf = step2FullJson.slice(0, splitPos);
  const step2SecondHalf = step2FullJson.slice(splitPos);

  const { txPath: halfTxPath, fullPath: halfFullPath } = writePair(
    convHalf,
    [
      { step_index: 0, type: 'USER_INPUT', content: `start-${'H'.repeat(180)}` },
      { step_index: 1, type: 'PLANNER_RESPONSE', truncated_fields: ['content'], content: 's1 <truncated 5000>' },
      { step_index: 2, type: 'PLANNER_RESPONSE', truncated_fields: ['content'], content: 's2 <truncated 5000>' },
    ],
    // Commit step 0 + step 1 with trailing '\n', followed immediately by half of step 2 WITHOUT '\n'
    `${fullLine0}\n${step1FullJson}\n${step2FirstHalf}`,
  );

  // First tail lookup while step 2 is still uncommitted half-line -> recovers step 1, leaves step 2 unresolved (retryable)
  const halfLoad1 = loadTranscriptSteps({ conversationId: convHalf, tailBytes: 230, resolveFull: true, fullOnlyNonGeneric: true });
  assert.equal(halfLoad1.truncatedByTail, true);
  assert.equal(halfLoad1.steps.find((s) => s.step_index === 1)?.content, 'STEP1_CACHED_TAIL_BODY');
  assert.equal(halfLoad1.steps.find((s) => s.step_index === 2)?.content, 's2 <truncated 5000>');

  // Complete step 2 line with second half + '\n' -> next poll MUST immediately resolve step 2 completely (no permanent missingIndices loss)
  appendFileSync(halfFullPath, `${step2SecondHalf}\n`, 'utf8');
  const halfLoad2 = loadTranscriptSteps({ conversationId: convHalf, tailBytes: 230, resolveFull: true, fullOnlyNonGeneric: true });
  assert.equal(
    halfLoad2.steps.find((s) => s.step_index === 2)?.content,
    'STEP2_HALF_LINE_FLUSH_RECOVERED_OK',
    'Once half-line completes with newline, committedOffset cursor must advance cleanly and resolve full step',
  );

  // 6. Phase 1 append-only reuse check: append brand-new step 3 full line + main truncated step 3,
  //    verify Phase 1 resolves step 3 while retaining already-cached step 1 & step 2 in fullTailStepCache
  appendFileSync(
    halfTxPath,
    `${JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', truncated_fields: ['content'], content: 's3 <truncated 5000>' })}\n`,
    'utf8',
  );
  appendFileSync(
    halfFullPath,
    `${JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'STEP3_PHASE1_APPEND_HIT_OK' })}\n`,
    'utf8',
  );
  const phase1Load = loadTranscriptSteps({ conversationId: convHalf, tailBytes: 340, resolveFull: true, fullOnlyNonGeneric: true });
  assert.equal(phase1Load.truncatedByTail, true);
  assert.equal(phase1Load.steps.find((s) => s.step_index === 1)?.content, 'STEP1_CACHED_TAIL_BODY');
  assert.equal(phase1Load.steps.find((s) => s.step_index === 2)?.content, 'STEP2_HALF_LINE_FLUSH_RECOVERED_OK');
  assert.equal(phase1Load.steps.find((s) => s.step_index === 3)?.content, 'STEP3_PHASE1_APPEND_HIT_OK');
  assert.equal(getTranscriptCacheStats().fullTranscript, 0);
});

test('schedule edge cases (thr-1038 & thr-1039): parallel run_command safety, Cron/negative duration, ANY case, cross-conv sender, timeline TTL sync, no-envelope SYSTEM_MESSAGE & 2000-timer stress', (t) => {
  const { writePair } = createTempTranscriptEnv(t, 'pt-sched-edge-');
  const baseMs = 1_770_000_000_000;
  const iso = (d) => new Date(baseMs + d).toISOString();

  // 1. P2-3 negative control: explicit `schedule` alongside `run_command` where mismatched GENERIC contains `Task Description: npm run build`
  // Must stay conservative blocking bg_task, NOT passive timer!
  const convMisalign = 'conv-sched-misalign';
  writePair(convMisalign, [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Parallel run</USER_REQUEST>', created_at: iso(0) },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { id: 'tc-s', name: 'schedule', args: { DurationSeconds: 600, Prompt: 'Wait' } },
        { id: 'tc-r', name: 'run_command', args: { CommandLine: 'npm run build', WaitMsBeforeAsync: 500 } },
      ],
      created_at: iso(1000),
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: conv-sched-misalign/task-2\nTask Description: npm run build',
      created_at: iso(2000),
    },
  ]);
  const misalignLive = peekLiveActivity(convMisalign, { runState: 'RUN_STATE_IDLE', nowMs: baseMs + 5000 });
  assert.equal(misalignLive.hasBlockingBgTask, true, 'Non-Timer Task Description paired with schedule must conservatively stay blocking');

  // 2. CronExpression (no DurationSeconds), negative DurationSeconds -> fallback to default maxAge; uppercase 'ANY' wakes up immediately
  const convVariants = 'conv-sched-variants';
  const cronSteps = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Run cron & bad dur</USER_REQUEST>', created_at: iso(0) },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { id: 'tc-cron', name: 'schedule', args: { CronExpression: '*/5 * * * *', Prompt: 'Poll cron', TimerCondition: 'ANY' } },
        { id: 'tc-neg', name: 'schedule', args: { DurationSeconds: -10, Prompt: 'Bad dur', TimerCondition: 'Agent-Worker-2' } },
      ],
      created_at: iso(1000),
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: timer-cron-1\nTask Description: Cron: */5 * * * *',
      created_at: iso(2000),
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: timer-neg-2',
      created_at: iso(2000),
    },
  ];
  // Active past short 30s (fallback default 45m), case-insensitive ANY + Agent-Worker-2
  const activeBoth = scanPendingBackgroundTasks(cronSteps, undefined, { conversationId: convVariants, nowMs: baseMs + 120_000 });
  assert.equal(activeBoth.length, 2);
  assert.equal(activeBoth.every((x) => x.isScheduleTimer), true);

  // P2-4 & P2-5: no-envelope SYSTEM_MESSAGE must NOT wake 'ANY', while cross-conversation `other-conv-99/agent-worker-2` MUST NOT reclaim `timer-neg-2`
  const afterNoEnvelopeSteps = [
    ...cronSteps,
    { step_index: 4, type: 'SYSTEM_MESSAGE', content: 'Plain notice containing [Message] literal in body', created_at: iso(5000) },
  ];
  writePair(convVariants, afterNoEnvelopeSteps);
  assert.equal(
    scanPendingBackgroundTasks(afterNoEnvelopeSteps, undefined, { conversationId: convVariants, nowMs: baseMs + 10_000 }).length,
    2,
    'No-envelope SYSTEM_MESSAGE must NOT wake ANY timer (aligned between timeline and scan)',
  );

  const blockedCrossSteps = [
    ...afterNoEnvelopeSteps,
    { step_index: 5, type: 'SYSTEM_MESSAGE', content: '[Message] timestamp=2026-01-01T00:00:06Z sender=other-conv-99/agent-worker-2 content=Cross talk', created_at: iso(6000) },
  ];
  writePair(convVariants, blockedCrossSteps);
  const afterCross = scanPendingBackgroundTasks(blockedCrossSteps, undefined, { conversationId: convVariants, nowMs: baseMs + 10_000 });
  assert.equal(afterCross.length, 1, 'Valid [Message] wakes ANY cron timer, while cross-conversation sender MUST keep specific sender timer pending');
  assert.equal(afterCross[0].taskId, 'timer-neg-2');

  // Case-insensitive match from own conversation clears timer-neg-2
  const wokenSteps = [
    ...blockedCrossSteps,
    { step_index: 6, type: 'SYSTEM_MESSAGE', content: '[Message] timestamp=2026-01-01T00:00:08Z sender=conv-sched-variants/agent-worker-2 content=Done', created_at: iso(8000) },
  ];
  const remainingAfterWoken = scanPendingBackgroundTasks(wokenSteps, undefined, { conversationId: convVariants, nowMs: baseMs + 10_000 });
  assert.equal(remainingAfterWoken.length, 0);

  // 3. P2-5: Timeline `parseThreadTranscript` expires `DurationSeconds` + 30s timer synchronously with scanPendingBackgroundTasks
  const convTtlSync = 'conv-sched-tl-ttl';
  writePair(convTtlSync, [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Short wait never</USER_REQUEST>', created_at: iso(0) },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ id: 'tc-tl-1', name: 'schedule', args: { DurationSeconds: 10, Prompt: 'Never timer', TimerCondition: 'never' } }],
      created_at: iso(1000),
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: timer-tl-1\nTask Description: Timer: 10s',
      created_at: iso(2000),
    },
  ]);
  const tlRunning = parseThreadTranscript(convTtlSync, [], { nowMs: baseMs + 20_000 });
  const entryBefore = tlRunning.items.find((x) => x.kind === 'trace')?.entries?.find((e) => e.name === 'schedule');
  assert.equal(entryBefore.running, true);

  const tlExpired = parseThreadTranscript(convTtlSync, [], { nowMs: baseMs + 45_000 });
  const entryAfter = tlExpired.items.find((x) => x.kind === 'trace')?.entries?.find((e) => e.name === 'schedule');
  assert.equal(entryAfter.running, false, 'Timeline must mirror DurationSeconds + 30s expiration even without subsequent wakeup');
  assert.equal(entryAfter.done, true);

  // 4. thr-1039 P2-1 adversarial benchmark: 2,000 `never` timers x 4,000 USER_INPUTs (O(1) skip instead of 8e6 quadratic scan)
  const advSteps = [];
  for (let i = 0; i < 2000; i++) {
    advSteps.push({
      step_index: i * 2,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ id: `t-${i}`, name: 'schedule', args: { DurationSeconds: 1800, Prompt: 'Never wake', TimerCondition: 'never' } }],
      created_at: iso(1000),
    });
    advSteps.push({
      step_index: i * 2 + 1,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: timer-adv-${i}\nTask Description: Timer: 1800s`,
      created_at: iso(1000),
    });
  }
  for (let m = 0; m < 4000; m++) {
    advSteps.push({
      step_index: 4000 + m,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>Wake #${m}</USER_REQUEST>`,
      created_at: iso(5000),
    });
  }
  const tAdv0 = performance.now();
  const advActive = scanPendingBackgroundTasks(advSteps, undefined, { nowMs: baseMs + 10_000 });
  const advElapsedMs = performance.now() - tAdv0;
  t.diagnostic(`2000 never timers x 4000 messages scan took ${advElapsedMs.toFixed(2)}ms`);
  assert.equal(advActive.length, 2000);
  assert.ok(advElapsedMs < 1000, `Expected O(1) indexed timer scan well under 1000ms, got ${advElapsedMs.toFixed(1)}ms`);
});
