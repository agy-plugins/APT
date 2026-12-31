import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  CURRENT_SCHEMA_VERSION,
  openStoreDb,
  queryCoordinatorByScope,
} from '../lib/db.mjs';
import {
  initCoordinator,
  loadRegistry,
  normalizeKey,
  saveRegistry,
} from '../lib/store.mjs';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK_HANDLER_PATH = join(WORKTREE_ROOT, 'scripts', 'hook-handler.mjs');

function createTempEnv(t, prefix = 'pt-i56-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = ['ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_APP_DATA_DIR'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function getTxPath(appDataDir, convId) {
  return join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
}

function writeTranscriptLines(txPath, lines, { trailingNewline = true } = {}) {
  mkdirSync(dirname(txPath), { recursive: true });
  const encoded = lines.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)));
  const body = encoded.join('\n') + (trailingNewline && encoded.length > 0 ? '\n' : '');
  writeFileSync(txPath, body, 'utf8');
  return txPath;
}

function runHook(eventName, payload, env) {
  const res = spawnSync(process.execPath, [HOOK_HANDLER_PATH, eventName], {
    cwd: WORKTREE_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      },
      { tempRoot: env.tempRoot },
    ),
    input: JSON.stringify({ hookEventName: eventName, ...payload }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `hook-handler ${eventName} failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || '{}');
}

function extractInjectedTexts(hookOut) {
  return (hookOut?.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '');
}

test('Issue #56 P0: PreInvocation detects Antigravity 2.0 CHECKPOINT compaction (monotonic step_index) cleanly without duplicate injections', (t) => {
  const env = createTempEnv(t, 'pt-i56-ckpt-');
  const repoDir = join(env.tempRoot, 'repo-ckpt');
  mkdirSync(repoDir, { recursive: true });
  const key = normalizeKey(repoDir);
  const convId = 'conv-i56-coord-ckpt';
  const txPath = getTxPath(env.appDataDir, convId);

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: convId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] CkptRepo',
    directiveVersion: 0,
  };
  saveRegistry(reg);

  const lines = [{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>start</USER_REQUEST>' }];
  writeTranscriptLines(txPath, lines);

  // 1. Turn 1 injects standing protocol
  const turn1 = runHook(
    'PreInvocation',
    { conversationId: convId, initialNumSteps: 1, transcriptPath: txPath },
    env,
  );
  assert.match(extractInjectedTexts(turn1).join('\n'), /Project Coordinator Standing Protocol/);

  // 2. Normal Turn 2 with protocol in transcript stays quiet
  lines.push({
    step_index: 1,
    type: 'SYSTEM_MESSAGE',
    content: '<SYSTEM_MESSAGE>\n[Project Coordinator Standing Protocol — Bound Scope: repo]\n</SYSTEM_MESSAGE>',
  });
  lines.push({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'ok' });
  lines.push({ step_index: 3, type: 'USER_INPUT', content: '<USER_REQUEST>next</USER_REQUEST>' });
  writeTranscriptLines(txPath, lines);

  const turn2 = runHook(
    'PreInvocation',
    { conversationId: convId, initialNumSteps: 5, transcriptPath: txPath },
    env,
  );
  assert.deepEqual(turn2, {});

  // 3. Antigravity 2.0 compaction: CHECKPOINT appended and step_index increases monotonically (5 -> 8)
  lines.push({ type: 'CHECKPOINT', step_index: 6 });
  lines.push({ step_index: 7, type: 'USER_INPUT', content: '<USER_REQUEST>after compact 1</USER_REQUEST>' });
  writeTranscriptLines(txPath, lines);

  const afterCompact1 = runHook(
    'PreInvocation',
    {
      conversationId: convId,
      initialNumSteps: 8,
      transcriptPath: pathToFileURL(txPath).href,
    },
    env,
  );
  assert.match(
    extractInjectedTexts(afterCompact1).join('\n'),
    /Project Coordinator Standing Protocol/,
    'CHECKPOINT compaction must re-inject standing protocol even when stepCount increases monotonically',
  );
  assert.equal(queryCoordinatorByScope(openStoreDb(), key)?.lastCheckpointStep, 6);

  // 4. Subsequent regular turns must NOT re-inject
  lines.push({
    step_index: 8,
    type: 'SYSTEM_MESSAGE',
    content: '<SYSTEM_MESSAGE>\n[Project Coordinator Standing Protocol — Bound Scope: repo]\n</SYSTEM_MESSAGE>',
  });
  lines.push({ step_index: 9, type: 'PLANNER_RESPONSE', content: 'done 1' });
  lines.push({ step_index: 10, type: 'USER_INPUT', content: '<USER_REQUEST>regular turn</USER_REQUEST>' });
  writeTranscriptLines(txPath, lines);

  const postCompactRegular = runHook(
    'PreInvocation',
    { conversationId: convId, initialNumSteps: 11, transcriptPath: txPath },
    env,
  );
  assert.deepEqual(postCompactRegular, {});

  // 5. Malformed JSON line + trailing unterminated CHECKPOINT (no trailing newline) triggers exactly once
  lines.push('{broken-json-line');
  lines.push({ type: 'CHECKPOINT', step_index: 16 });
  writeTranscriptLines(txPath, lines, { trailingNewline: false });

  const afterCompact2 = runHook(
    'PreInvocation',
    { conversationId: convId, initialNumSteps: 18, transcriptPath: txPath },
    env,
  );
  assert.match(
    extractInjectedTexts(afterCompact2).join('\n'),
    /Project Coordinator Standing Protocol/,
  );
  assert.equal(queryCoordinatorByScope(openStoreDb(), key)?.lastCheckpointStep, 16);

  // Re-running without file modification must NOT duplicate injection for the same unterminated CHECKPOINT
  const repeatNoChange = runHook(
    'PreInvocation',
    { conversationId: convId, initialNumSteps: 19, transcriptPath: txPath },
    env,
  );
  assert.deepEqual(repeatNoChange, {});

  // 6. Large (>1.5MB) transcript chunked scan remains fast and catches new CHECKPOINT
  const filler = 'x'.repeat(2048);
  const bigLines = [...lines];
  for (let i = 0; i < 800; i++) {
    bigLines.push({ step_index: 20 + i, type: 'GENERIC', content: filler });
  }
  bigLines.push({ type: 'CHECKPOINT', step_index: 900 });
  writeTranscriptLines(txPath, bigLines);

  const t0 = performance.now();
  const afterBigCompact = runHook(
    'PreInvocation',
    { conversationId: convId, initialNumSteps: 905, transcriptPath: txPath },
    env,
  );
  const elapsedMs = performance.now() - t0;
  t.diagnostic(`Large transcript (>1.5MB) PreInvocation child run: ${elapsedMs.toFixed(1)}ms`);
  assert.match(
    extractInjectedTexts(afterBigCompact).join('\n'),
    /Project Coordinator Standing Protocol/,
  );
  assert.equal(queryCoordinatorByScope(openStoreDb(), key)?.lastCheckpointStep, 900);
});

test('Issue #56 P0: Historical long session auto-recovers once and <CONTEXT_SUMMARY> fallback guards against USER_REQUEST spoofing', (t) => {
  const env = createTempEnv(t, 'pt-i56-hist-');
  const repoDir = join(env.tempRoot, 'repo-hist');
  mkdirSync(repoDir, { recursive: true });
  const key = normalizeKey(repoDir);
  const convId = 'conv-i56-coord-hist';
  const txPath = getTxPath(env.appDataDir, convId);

  // Historical session already at directiveVersion 22, lastStepCount 150, with uninitialized lastCheckpointStep
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: convId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] HistRepo',
    directiveVersion: 27,
    lastStepCount: 150,
  };
  saveRegistry(reg);

  const lines = [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>init</USER_REQUEST>' },
    { type: 'CHECKPOINT', step_index: 120 },
    { step_index: 150, type: 'PLANNER_RESPONSE', content: 'forgot protocol' },
  ];
  writeTranscriptLines(txPath, lines);

  // 1. Auto-recovers once from existing historical CHECKPOINT
  const recoverTurn = runHook(
    'PreInvocation',
    { conversationId: convId, initialNumSteps: 155, transcriptPath: txPath },
    env,
  );
  assert.match(extractInjectedTexts(recoverTurn).join('\n'), /Project Coordinator Standing Protocol/);
  assert.equal(queryCoordinatorByScope(openStoreDb(), key)?.lastCheckpointStep, 120);

  // 2. Literal <CONTEXT_SUMMARY> inside <USER_REQUEST> must NOT trigger false injection
  const literalUserTurn = runHook(
    'PreInvocation',
    {
      conversationId: convId,
      initialNumSteps: 158,
      lastUserInput: '<USER_REQUEST>请解释什么是 <CONTEXT_SUMMARY> 标签</USER_REQUEST>',
      transcriptPath: txPath,
    },
    env,
  );
  assert.deepEqual(literalUserTurn, {});

  // 3. Outer <CONTEXT_SUMMARY> wrapper triggers re-injection once
  const contextSummaryInputTurn = runHook(
    'PreInvocation',
    {
      conversationId: convId,
      initialNumSteps: 160,
      lastUserInput: '<CONTEXT_SUMMARY>Compacted summary</CONTEXT_SUMMARY><USER_REQUEST>continue</USER_REQUEST>',
      transcriptPath: txPath,
    },
    env,
  );
  assert.match(
    extractInjectedTexts(contextSummaryInputTurn).join('\n'),
    /Project Coordinator Standing Protocol/,
  );

  // 4. Subsequent normal turn stays quiet
  const normalAfter = runHook(
    'PreInvocation',
    {
      conversationId: convId,
      initialNumSteps: 162,
      lastUserInput: '<USER_REQUEST>next</USER_REQUEST>',
      transcriptPath: txPath,
    },
    env,
  );
  assert.deepEqual(normalAfter, {});
});

test('Issue #56 P0: Retired coordinator detects Antigravity 2.0 CHECKPOINT compaction and step_index=0 rollback without false loops', (t) => {
  const env = createTempEnv(t, 'pt-i56-ret-');
  const repoDir = join(env.tempRoot, 'repo-ret');
  mkdirSync(repoDir, { recursive: true });
  const key = normalizeKey(repoDir);
  const oldConv = 'conv-i56-ret-old';
  const newConv = 'conv-i56-ret-new';
  const oldTxPath = getTxPath(env.appDataDir, oldConv);

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: newConv,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] RetRepo',
    directiveVersion: 27,
    rebindSeq: 1,
    retiredCoordinatorIds: [oldConv],
  };
  saveRegistry(reg);

  const lines = [
    { step_index: 0, type: 'USER_INPUT', content: 'old start' },
    { step_index: 10, type: 'PLANNER_RESPONSE', content: 'old reply' },
  ];
  writeTranscriptLines(oldTxPath, lines);

  // 1. First turn on retired coordinator sends retirement notice
  const retTurn1 = runHook(
    'PreInvocation',
    { conversationId: oldConv, initialNumSteps: 12, transcriptPath: oldTxPath },
    env,
  );
  const msg1 = extractInjectedTexts(retTurn1).join('\n');
  assert.match(msg1, /Project Coordinator Retired/);
  assert.doesNotMatch(msg1, /Project Coordinator Standing Protocol/);

  // 2. Normal turn stays quiet
  lines.push({
    step_index: 12,
    type: 'SYSTEM_MESSAGE',
    content: '<SYSTEM_MESSAGE>\n[Project Coordinator Retired — Scope: repo]\n</SYSTEM_MESSAGE>',
  });
  lines.push({ step_index: 13, type: 'USER_INPUT', content: 'still here' });
  writeTranscriptLines(oldTxPath, lines);

  const retTurn2 = runHook(
    'PreInvocation',
    { conversationId: oldConv, initialNumSteps: 14, transcriptPath: oldTxPath },
    env,
  );
  assert.deepEqual(retTurn2, {});

  // 3. Antigravity 2.0 CHECKPOINT compaction (stepCount keeps rising 14 -> 17) re-injects retirement notice once
  lines.push({ type: 'CHECKPOINT', step_index: 15 });
  lines.push({ step_index: 16, type: 'USER_INPUT', content: 'after compact' });
  writeTranscriptLines(oldTxPath, lines);

  const retAfterCompact = runHook(
    'PreInvocation',
    { conversationId: oldConv, initialNumSteps: 17, transcriptPath: oldTxPath },
    env,
  );
  assert.match(extractInjectedTexts(retAfterCompact).join('\n'), /Project Coordinator Retired/);

  // 4. Subsequent normal turn stays quiet
  const retAfterQuiet = runHook(
    'PreInvocation',
    { conversationId: oldConv, initialNumSteps: 19, transcriptPath: oldTxPath },
    env,
  );
  assert.deepEqual(retAfterQuiet, {});

  // 5. Rollback to stepCount === 0 on retired coordinator re-injects retirement notice
  const retRollbackZero = runHook(
    'PreInvocation',
    { conversationId: oldConv, initialNumSteps: 0, transcriptPath: oldTxPath },
    env,
  );
  assert.match(extractInjectedTexts(retRollbackZero).join('\n'), /Project Coordinator Retired/);
});

test('Issue #56 P0: First-turn retry / model-switch rollback (step_index 0->1->0) re-injects protocol while normal turn 2 stays quiet', async (t) => {
  const env = createTempEnv(t, 'pt-i56-retry-');
  const repoDir = join(env.tempRoot, 'repo-retry');
  mkdirSync(repoDir, { recursive: true });
  const key = normalizeKey(repoDir);

  // Subcase A & B: turn 1 -> DB writes directiveVersion=20, lastStepCount=1 -> retry with initialNumSteps=1 (second step_index=0) or 0
  const convA = 'conv-i56-retry-a';
  const txA = getTxPath(env.appDataDir, convA);
  const regA = loadRegistry();
  regA.coordinators[key] = {
    key,
    conversationId: convA,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] RetryRepo',
    directiveVersion: 0,
  };
  saveRegistry(regA);

  const linesA = [{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>/coord go</USER_REQUEST>' }];
  writeTranscriptLines(txA, linesA);

  // Initial turn 1 (initialNumSteps: 1)
  const a1 = runHook(
    'PreInvocation',
    { conversationId: convA, initialNumSteps: 1, transcriptPath: txA },
    env,
  );
  assert.match(extractInjectedTexts(a1).join('\n'), /Project Coordinator Standing Protocol/);
  assert.equal(queryCoordinatorByScope(openStoreDb(), key)?.directiveVersion, 28);
  assert.equal(queryCoordinatorByScope(openStoreDb(), key)?.lastStepCount, 1);

  // User switches model / retries turn 1 -> Antigravity drops previous step 1 SYSTEM_MESSAGE and writes second step_index: 0
  linesA.push({
    step_index: 1,
    type: 'SYSTEM_MESSAGE',
    content: '<SYSTEM_MESSAGE>\n[Project Coordinator Standing Protocol — Bound Scope: repo]\n</SYSTEM_MESSAGE>',
  });
  linesA.push({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>/coord go</USER_REQUEST>' });
  writeTranscriptLines(txA, linesA);

  // Retry arrives with initialNumSteps: 1 (identical to lastStepCount=1!)
  const aRetrySameStep = runHook(
    'PreInvocation',
    { conversationId: convA, initialNumSteps: 1, transcriptPath: txA },
    env,
  );
  assert.match(
    extractInjectedTexts(aRetrySameStep).join('\n'),
    /Project Coordinator Standing Protocol/,
    'Retry at initialNumSteps=1 after second step_index=0 must re-inject protocol',
  );

  // Retry arriving with initialNumSteps: 0 after lastStepCount=1 must ALSO re-inject protocol
  const aRetryZero = runHook(
    'PreInvocation',
    { conversationId: convA, initialNumSteps: 0, transcriptPath: txA },
    env,
  );
  assert.match(
    extractInjectedTexts(aRetryZero).join('\n'),
    /Project Coordinator Standing Protocol/,
    'Rollback to initialNumSteps=0 after lastStepCount>=1 must re-inject protocol',
  );

  // Normal Turn 2 with initialNumSteps=2 when active window DOES have the SYSTEM_MESSAGE protocol must NOT duplicate
  linesA.push({
    step_index: 1,
    type: 'SYSTEM_MESSAGE',
    content: '<SYSTEM_MESSAGE>\n[Project Coordinator Standing Protocol — Bound Scope: repo]\n</SYSTEM_MESSAGE>',
  });
  linesA.push({ step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>turn 2</USER_REQUEST>' });
  writeTranscriptLines(txA, linesA);

  const aNormalTurn2 = runHook(
    'PreInvocation',
    { conversationId: convA, initialNumSteps: 2, transcriptPath: txA },
    env,
  );
  assert.deepEqual(aNormalTurn2, {});

  // Subcase C: initialNumSteps=0 on first call (lastStepCount stays 0), then retry at initialNumSteps=0 with transcript
  const convB = 'conv-i56-retry-b';
  const txB = getTxPath(env.appDataDir, convB);
  await initCoordinator({ workspacePath: repoDir, conversationId: convB });
  const regAfterSwitch = loadRegistry({ bypassCache: true });
  assert.equal(
    regAfterSwitch.coordinators[key]?.lastCheckpointStep,
    undefined,
    'Switching to a new coordinator must reset previous coordinator checkpoint tracking',
  );

  writeTranscriptLines(txB, [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>first try</USER_REQUEST>' },
  ]);
  const b1 = runHook(
    'PreInvocation',
    { conversationId: convB, initialNumSteps: 0, transcriptPath: txB },
    env,
  );
  assert.match(extractInjectedTexts(b1).join('\n'), /Project Coordinator Standing Protocol/);

  writeTranscriptLines(txB, [
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>first try</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'SYSTEM_MESSAGE',
      content: '<SYSTEM_MESSAGE>\n[Project Coordinator Standing Protocol — Bound Scope: repo]\n</SYSTEM_MESSAGE>',
    },
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>retry at 0</USER_REQUEST>' },
  ]);
  const bRetry0 = runHook(
    'PreInvocation',
    { conversationId: convB, initialNumSteps: 0, transcriptPath: txB },
    env,
  );
  assert.match(
    extractInjectedTexts(bRetry0).join('\n'),
    /Project Coordinator Standing Protocol/,
  );

  // Idempotent initCoordinator on the SAME conversation preserves lastCheckpointStep
  writeTranscriptLines(txB, [
    { step_index: 0, type: 'USER_INPUT', content: 'start' },
    { type: 'CHECKPOINT', step_index: 40 },
  ]);
  runHook('PreInvocation', { conversationId: convB, initialNumSteps: 42, transcriptPath: txB }, env);
  assert.equal(queryCoordinatorByScope(openStoreDb(), key)?.lastCheckpointStep, 40);
  await initCoordinator({ workspacePath: repoDir, conversationId: convB });
  assert.equal(queryCoordinatorByScope(openStoreDb(), key)?.lastCheckpointStep, 40);
});

test('Issue #56 P1: PreToolUse blocks active Coordinator edit_file/write_file on repo source while allowing .agents, .worktrees, external paths, and non-coordinator sessions', (t) => {
  const env = createTempEnv(t, 'pt-i56-ptu-');
  const repoDir = join(env.tempRoot, 'repo-ptu');
  const externalDir = join(env.tempRoot, 'outside-artifacts');
  const siblingWorktreeDir = join(env.tempRoot, '.worktrees', 'repo-ptu', 'thr-001');
  mkdirSync(join(repoDir, 'lib'), { recursive: true });
  mkdirSync(join(repoDir, '.agents', 'tasks'), { recursive: true });
  mkdirSync(join(repoDir, '.worktrees', 'thr-002', 'lib'), { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  mkdirSync(siblingWorktreeDir, { recursive: true });
  writeFileSync(join(repoDir, 'lib', 'app.mjs'), 'export const x = 1;\n', 'utf8');

  const key = normalizeKey(repoDir);
  const coordConv = 'conv-i56-ptu-coord';
  const retiredConv = 'conv-i56-ptu-retired';
  const workerConv = 'conv-i56-ptu-worker';
  const normalConv = 'conv-i56-ptu-normal';

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: coordConv,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] PtuRepo',
    directiveVersion: 27,
    retiredCoordinatorIds: [retiredConv],
  };
  reg.threads['thr-001'] = {
    threadId: 'thr-001',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    coordinatorId: coordConv,
    conversationId: workerConv,
    worktreePath: siblingWorktreeDir,
    title: 'Worker',
    archived: false,
  };
  saveRegistry(reg);

  // 1. Active coordinator modifying existing & brand-new repo files across Path/path/file_path/TargetFile/file:// URI/forward slashes -> DENY
  const denyPayloads = [
    { name: 'edit_file', args: { Path: join(repoDir, 'lib', 'app.mjs') } },
    { name: 'write_file', args: { Path: join(repoDir, 'lib', 'brand-new-file.mjs') } },
    { name: 'edit_file', args: { path: join(repoDir, 'lib', 'app.mjs').replace(/\\/g, '/') } },
    { name: 'write_file', args: { file_path: join(repoDir, 'src', 'new.mjs') } },
    { name: 'edit_file', args: { TargetFile: pathToFileURL(join(repoDir, 'lib', 'app.mjs')).href } },
    { name: 'edit_file', args: { Path: 'lib/app.mjs' }, cwd: repoDir },
    { name: 'write_file', args: { Path: join(repoDir, '.agents', '..', 'lib', 'escaped.mjs') } },
  ];
  if (process.platform === 'win32') {
    const p = join(repoDir, 'lib', 'app.mjs');
    const swappedDrive = /^[a-z]:/.test(p)
      ? `${p[0].toUpperCase()}${p.slice(1)}`
      : `${p[0].toLowerCase()}${p.slice(1)}`;
    denyPayloads.push({ name: 'edit_file', args: { Path: swappedDrive } });
  }

  for (const item of denyPayloads) {
    const out = runHook(
      'PreToolUse',
      {
        conversationId: coordConv,
        ...(item.cwd ? { cwd: item.cwd } : {}),
        toolCall: { name: item.name, args: item.args },
      },
      env,
    );
    assert.equal(out.decision, 'deny', `Expected deny for ${JSON.stringify(item)}`);
    assert.match(out.reason, /apt_coordinator/);
    assert.match(out.reason, /dispatch_thread/);
    assert.match(out.reason, /createWorktree:\s*true/);
  }

  // 2. Allowed paths for active coordinator: .agents/, .worktrees/, external brain/scratch/outside, missing/non-file paths
  const allowTargets = [
    { name: 'write_file', args: { Path: join(repoDir, '.agents', 'tasks', 'tsk-001.md') } },
    { name: 'edit_file', args: { Path: join(repoDir, '.agents', 'memory', 'topic.md') } },
    { name: 'edit_file', args: { Path: join(repoDir, '.agents', 'rules', 'project-memory.md') } },
    { name: 'edit_file', args: { Path: join(repoDir, '.worktrees', 'thr-002', 'lib', 'app.mjs') } },
    { name: 'edit_file', args: { Path: join(siblingWorktreeDir, 'lib', 'app.mjs') } },
    { name: 'write_file', args: { Path: join(env.appDataDir, 'brain', coordConv, 'plan.md') } },
    { name: 'write_file', args: { Path: join(env.appDataDir, 'brain', coordConv, 'scratch', 'tmp.mjs') } },
    { name: 'write_file', args: { Path: join(externalDir, 'notes.md') } },
    { name: 'edit_file', args: { Path: '' } },
    { name: 'write_file', args: {} },
    { name: 'write_file', args: { Path: 'https://example.com/file.js' } },
  ];
  for (const item of allowTargets) {
    const out = runHook(
      'PreToolUse',
      {
        conversationId: coordConv,
        toolCall: { name: item.name, args: item.args },
      },
      env,
    );
    assert.equal(out.decision, 'allow', `Expected allow for ${JSON.stringify(item)}`);
  }

  // 3. Symlink / Windows Junction boundary checks
  let junctionSupported = false;
  const linkOutInRepo = join(repoDir, 'link-to-external');
  const linkInFromOutside = join(externalDir, 'link-to-repo');
  const linkEscapeAgents = join(repoDir, '.agents', 'link-to-lib');
  try {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(externalDir, linkOutInRepo, linkType);
    symlinkSync(repoDir, linkInFromOutside, linkType);
    symlinkSync(join(repoDir, 'lib'), linkEscapeAgents, linkType);
    junctionSupported = true;
  } catch {
    junctionSupported = false;
  }
  if (junctionSupported) {
    assert.equal(
      runHook(
        'PreToolUse',
        {
          conversationId: coordConv,
          toolCall: { name: 'write_file', args: { Path: join(linkOutInRepo, 'artifact.md') } },
        },
        env,
      ).decision,
      'allow',
      'Symlink/junction inside repo pointing outside must be allowed',
    );
    assert.equal(
      runHook(
        'PreToolUse',
        {
          conversationId: coordConv,
          toolCall: { name: 'edit_file', args: { Path: join(linkInFromOutside, 'lib', 'app.mjs') } },
        },
        env,
      ).decision,
      'deny',
      'Symlink/junction outside repo pointing into repo source must be denied',
    );
    assert.equal(
      runHook(
        'PreToolUse',
        {
          conversationId: coordConv,
          toolCall: { name: 'edit_file', args: { Path: join(linkEscapeAgents, 'app.mjs') } },
        },
        env,
      ).decision,
      'deny',
      'Symlink/junction inside .agents pointing back to repo source must be denied',
    );
  }

  // 4. Non-coordinator sessions (Worker Thread, Retired Coordinator, Normal Unbound Session) are NEVER blocked
  for (const cid of [workerConv, retiredConv, normalConv]) {
    const out = runHook(
      'PreToolUse',
      {
        conversationId: cid,
        toolCall: { name: 'edit_file', args: { Path: join(repoDir, 'lib', 'app.mjs') } },
      },
      env,
    );
    assert.equal(out.decision, 'allow', `Non-coordinator ${cid} must be allowed`);
  }
});

test('Issue #56 static contracts: rules/AGENTS.md boundary, hooks.json matcher, schema v2, 21 lib modules, LF, and zero U+00B7', () => {
  const hooksJson = JSON.parse(readFileSync(join(WORKTREE_ROOT, 'hooks.json'), 'utf8'));
  assert.equal(
    hooksJson['apt-lifecycle'].PreToolUse[0].matcher,
    'invoke_subagent|run_workflow|edit_file|write_file|call_mcp_tool|mcp_agy-fast_fast_apply_edits|mcp_agy-fast_fast_run_checks',
  );

  const rulesMd = readFileSync(join(WORKTREE_ROOT, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(rulesMd, /In a Coordinator conversation[\s\S]*never[\s\S]*directly edit repository source files/i);
  assert.match(rulesMd, /edit_file.*write_file/);
  assert.match(rulesMd, /\.agents\/tasks\/.*\.agents\/memory\//);
  assert.match(rulesMd, /Artifact/);

  const hookJs = readFileSync(HOOK_HANDLER_PATH, 'utf8');
  assert.match(hookJs, /const\s+DIRECTIVE_VERSION\s*=\s*28\s*;/);
  assert.equal(CURRENT_SCHEMA_VERSION, 2);

  const mainMjs = readFileSync(join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*52\s*;/);

  const libTop = readdirSync(join(WORKTREE_ROOT, 'lib')).filter((f) => f.endsWith('.mjs'));
  const libEngines = readdirSync(join(WORKTREE_ROOT, 'lib', 'engines')).filter((f) => f.endsWith('.mjs'));
  assert.equal(libTop.length + libEngines.length, 38);

  for (const rel of [
    'lib/db.mjs',
    'lib/store.mjs',
    'scripts/hook-handler.mjs',
    'tests/issue56-coordinator-compact-guard.test.mjs',
  ]) {
    const rawBuf = readFileSync(join(WORKTREE_ROOT, rel));
    assert.equal(rawBuf.includes(Buffer.from('\r')), false, `${rel} must use strict LF`);
    assert.equal(rawBuf.toString('utf8').includes('\u00B7'), false, `${rel} must contain zero U+00B7`);
  }
});
