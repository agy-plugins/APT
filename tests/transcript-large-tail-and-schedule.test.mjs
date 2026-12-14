import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  getTranscriptCacheStats,
  parseThreadTranscript,
  resetTranscriptCaches,
} from '../lib/transcript.mjs';

test('> 48 MB transcript + transcript_full incremental tail read stays fast without blowing global 48 MB cache budget', (t) => {
  const tempRoot = makeTestTempDir('pt-large-tx-');
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const brainDir = join(appDataDir, 'brain');
  const convId = 'conv-large-tail-50mb';
  const logDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });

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

  const txPath = join(logDir, 'transcript.jsonl');
  const fullPath = join(logDir, 'transcript_full.jsonl');

  // Build > 49 MB transcript.jsonl + > 10 MB transcript_full.jsonl quickly using repeated blocks
  const blockLines = [];
  const stepBase = 0;
  for (let i = 0; i < 40; i++) {
    const idx = stepBase + i * 2;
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
  const blockChunk = `${blockLines.join('\n')}\n`; // ~90KB per chunk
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

  // Append recent tail turns including a truncated PLANNER_RESPONSE resolved via transcript_full.jsonl
  const tailStepBase = 90000;
  const recentTurnLines = [];
  const fullTailLines = [];
  for (let r = 0; r < 12; r++) {
    const sIdx = tailStepBase + r * 2;
    recentTurnLines.push(
      JSON.stringify({
        step_index: sIdx,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>Recent turn ${r}</USER_REQUEST>`,
        created_at: `2026-12-14T01:0${Math.min(9, r)}:00.000Z`,
      }),
    );
    if (r === 11) {
      recentTurnLines.push(
        JSON.stringify({
          step_index: sIdx + 1,
          type: 'PLANNER_RESPONSE',
          truncated_fields: ['content'],
          content: 'Short preview <truncated 4000 bytes>',
          created_at: `2026-12-14T01:09:05.000Z`,
        }),
      );
      fullTailLines.push(
        JSON.stringify({
          step_index: sIdx + 1,
          type: 'PLANNER_RESPONSE',
          content: 'FULL_RESOLVED_TAIL_REPLY_50MB_OK',
          created_at: `2026-12-14T01:09:05.000Z`,
        }),
      );
    } else {
      recentTurnLines.push(
        JSON.stringify({
          step_index: sIdx + 1,
          type: 'PLANNER_RESPONSE',
          content: `Recent reply ${r}`,
          created_at: `2026-12-14T01:0${Math.min(9, r)}:05.000Z`,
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

  // 1. Cold tail read with maxItems=60: resolves recent turns + full reply cleanly without fullTranscript cache bloat
  const firstParsed = parseThreadTranscript(convId, [], { maxItems: 60 });
  assert.equal(firstParsed.hasMore, true);
  assert.ok(firstParsed.items.length <= 60 && firstParsed.items.length >= 20);
  assert.ok(
    firstParsed.items.some((it) => it.kind === 'assistant' && it.text === 'FULL_RESOLVED_TAIL_REPLY_50MB_OK'),
    'Tail read on >48MB transcript must recover recent truncated PLANNER_RESPONSE',
  );
  const statsAfterFirst = getTranscriptCacheStats();
  assert.equal(statsAfterFirst.fullTranscript, 0, 'Large tail read must bypass fullTranscriptCache to prevent 48MB mutual eviction');
  assert.ok(statsAfterFirst.totalBytes <= statsAfterFirst.maxBytes);

  // 2. Append a new turn to the 50MB transcript and verify incremental checkpoint resume is sub-200ms (typically <15ms)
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
  assert.ok(
    incParsed.items.some((it) => it.kind === 'assistant' && it.text === 'Incremental tail answer ready'),
    'Incremental tail resume must pick up newly appended turn on 50MB file',
  );
  assert.ok(incElapsedMs < 200, `Expected incremental >48MB tail resume < 200ms (target <15ms), got ${incElapsedMs.toFixed(1)}ms`);
});
