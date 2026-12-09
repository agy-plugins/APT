import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { closeStoreDb, openStoreDb, writeRegistrySnapshotToDb } from '../lib/db.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '..');

function makeEnv(prefix = 'pt-batch2-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const brainDir = join(appDataDir, 'brain');
  const repoDir = join(root, 'repo');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(join(repoDir, '.agents', 'rules'), { recursive: true });
  return { root, geminiDir, appDataDir, stateDir, brainDir, repoDir };
}

function writeTranscript(brainDir, convId, lines) {
  const dir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'transcript.jsonl'),
    lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    'utf8',
  );
}

test('v1.3.0 Batch 2 integration (#18+#19+#24+#25+#26+#28): sidecar /api/state preserves duration & rev 14 capabilities and invalidates archivedDigest on external worktree removal', async () => {
  const env = makeEnv();
  const wtDir = join(env.repoDir, '.worktrees', 'thr-010-demo');
  mkdirSync(wtDir, { recursive: true });

  const scopeKey = process.platform === 'win32' ? resolve(env.repoDir).toLowerCase() : resolve(env.repoDir);
  const longPrompt = 'Implement cross-feature batch 2 checks. '.repeat(25);
  const reg = {
    version: 1,
    activeCoordinatorId: 'conv-coord-b2',
    coordinators: {
      [scopeKey]: {
        conversationId: 'conv-coord-b2',
        projectId: 'proj-b2',
        scopeKey,
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        defaultBranch: 'dev',
        model: 'Claude Sonnet 4.6',
        registeredAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
    },
    projectSeqs: { [scopeKey]: 11 },
    threads: {
      'thr-001': {
        threadId: 'thr-001',
        localId: 'thr-001',
        projectSeq: 1,
        projectId: 'proj-b2',
        scopeKey,
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        coordinatorId: 'conv-coord-b2',
        conversationId: 'conv-b2-active',
        title: 'Active telemetry thread',
        taskPrompt: longPrompt,
        pendingUserMessages: ['cached-draft'],
        acknowledgedStepIndex: 2,
        model: 'Claude Sonnet 4.6',
        status: 'IDLE',
        createdAt: '2026-11-29T01:00:00.000Z',
        updatedAt: '2026-11-29T01:05:00.000Z',
        archived: false,
      },
      'thr-010': {
        threadId: 'thr-010',
        localId: 'thr-010',
        projectSeq: 10,
        projectId: 'proj-b2',
        scopeKey,
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        coordinatorId: 'conv-coord-b2',
        conversationId: 'conv-b2-arch-wt',
        title: 'Archived worktree thread',
        taskPrompt: longPrompt,
        worktreePath: wtDir,
        branch: 'thread/thr-010-demo',
        git: {
          branch: 'thread/thr-010-demo',
          exists: true,
          clean: true,
          dirtyCount: 0,
          aheadCount: 0,
          merged: true,
        },
        duration: {
          totalMs: 42_000,
          completedMs: 42_000,
          currentTurnMs: 12_000,
          activeRunStartedAt: null,
          turns: 2,
          frozenAt: '2026-11-29T02:00:00.000Z',
        },
        status: 'COMPLETED',
        createdAt: '2026-11-29T01:30:00.000Z',
        updatedAt: '2026-11-29T02:00:00.000Z',
        archived: true,
        archivedAt: '2026-11-29T02:00:00.000Z',
      },
      'thr-011': {
        threadId: 'thr-011',
        localId: 'thr-011',
        projectSeq: 11,
        projectId: 'proj-b2',
        scopeKey,
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        coordinatorId: 'conv-coord-b2',
        conversationId: 'conv-b2-arch-ro',
        title: 'Archived read-only thread',
        duration: {
          totalMs: 15_000,
          completedMs: 15_000,
          currentTurnMs: 15_000,
          activeRunStartedAt: null,
          turns: 1,
          frozenAt: '2026-11-29T02:05:00.000Z',
        },
        status: 'COMPLETED',
        createdAt: '2026-11-29T02:04:00.000Z',
        updatedAt: '2026-11-29T02:05:00.000Z',
        archived: true,
        archivedAt: '2026-11-29T02:05:00.000Z',
      },
    },
    decisions: {},
  };
  const seedDb = openStoreDb(env.stateDir);
  try {
    writeRegistrySnapshotToDb(seedDb, reg, { countPerf: false });
  } finally {
    closeStoreDb(env.stateDir);
  }

  writeTranscript(env.brainDir, 'conv-b2-active', [
    { step_index: 0, type: 'USER_INPUT', content: 'Run check', created_at: '2026-11-29T01:00:00.000Z' },
    { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done turn 1', created_at: '2026-11-29T01:00:25.000Z' },
    { step_index: 2, type: 'USER_INPUT', content: 'Follow up', created_at: '2026-11-29T01:02:00.000Z' },
    { step_index: 3, type: 'PLANNER_RESPONSE', content: 'Done turn 2', created_at: '2026-11-29T01:03:10.000Z' },
  ]);

  const mainUrl = pathToFileURL(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs')).href;
  const storeUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href;
  const probeScript = `
    import { rmSync } from 'node:fs';
    import { register } from 'node:module';
    const loaderSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === 'sidecar_sdk') {
          return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(\\\`
            export class Response {
              constructor(body = '', init = {}) {
                this.body = body;
                this.status = init.status || 200;
                this.headers = init.headers || {};
              }
            }
            export class SidecarApp {
              constructor() {
                globalThis.__ptRoutes = { get: new Map(), post: new Map() };
              }
              api(path, handler, method = 'POST') {
                const m = String(method || 'POST').toUpperCase();
                if (m === 'GET') globalThis.__ptRoutes.get.set(path, handler);
                else globalThis.__ptRoutes.post.set(path, handler);
              }
              page() {}
              run() {}
            }
          \\\`) };
        }
        return nextResolve(specifier, context);
      }
    \`;
    register('data:text/javascript,' + encodeURIComponent(loaderSrc));
    await import(${JSON.stringify(mainUrl)});
    const store = await import(${JSON.stringify(storeUrl)});
    const stateHandler = globalThis.__ptRoutes.get.get('/api/state');
    const parseRes = (raw) =>
      raw && typeof raw === 'object' && 'body' in raw && typeof raw.body === 'string'
        ? JSON.parse(raw.body)
        : raw;

    const beforeCompact = parseRes(await stateHandler({ workspace: ${JSON.stringify(env.repoDir)} }));
    const beforeArch = parseRes(await stateHandler({ workspace: ${JSON.stringify(env.repoDir)}, archivedOnly: '1' }));

    // Mutate returned cache-cloned object and verify cache isolation on active syncThreads
    const direct1 = await store.syncThreads({ workspacePath: ${JSON.stringify(env.repoDir)}, compact: true });
    const origMs = direct1.threads[0]?.duration?.totalMs;
    if (direct1.threads[0]?.duration) direct1.threads[0].duration.totalMs = 999999999;
    const direct2 = await store.syncThreads({ workspacePath: ${JSON.stringify(env.repoDir)}, compact: true });

    // Externally remove thr-010 worktree directory (without editing registry)
    rmSync(${JSON.stringify(wtDir)}, { recursive: true, force: true });

    const afterCompact = parseRes(await stateHandler({ workspace: ${JSON.stringify(env.repoDir)} }));
    const afterArch = parseRes(await stateHandler({ workspace: ${JSON.stringify(env.repoDir)}, archivedOnly: '1' }));

    console.log(JSON.stringify({
      beforeCompact,
      beforeArch,
      origMs,
      afterMutTotalMs: direct2.threads[0]?.duration?.totalMs,
      afterCompact,
      afterArch,
    }));
  `;

  try {
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript], {
      env: buildTestChildEnv(
        {
          ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
          ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
          PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
        },
        { tempRoot: env.root },
      ),
      maxBuffer: 8 * 1024 * 1024,
    });
    const out = JSON.parse(stdout.trim());

    // 1. Server API revision 26 & all Batch 1/2 capabilities exposed
    assert.equal(out.beforeCompact.serverInfo?.apiRevision, 38);
    for (const cap of [
      'slash_commands',
      'version_drift_details',
      'compact_state_payload',
      'batch_archive_worktrees',
      'legacy_topic_split',
    ]) {
      assert.equal(
        out.beforeCompact.serverInfo?.capabilities?.includes(cap),
        true,
        `Missing expected capability: ${cap}`,
      );
    }

    // 2. #19 compact payload trims heavy fields while preserving #25 duration telemetry
    assert.equal(out.beforeCompact.archivedThreads, undefined);
    assert.equal(out.beforeCompact.archivedCount, 2);
    const activeThr = out.beforeCompact.threads.find((x) => x.threadId === 'thr-001');
    assert.ok(activeThr);
    assert.equal('taskPrompt' in activeThr, false);
    assert.equal('pendingUserMessages' in activeThr, false);
    assert.equal('acknowledgedStepIndex' in activeThr, false);
    assert.ok(activeThr.taskSnippet);
    assert.equal(activeThr.duration?.turns, 2);
    assert.equal(activeThr.duration?.completedMs, 95_000);
    assert.equal(out.origMs, 95_000);
    assert.equal(out.afterMutTotalMs, 95_000, 'cloneThreadRecordForCache must isolate duration object');

    // 3. #19 archivedOnly=1 + #28 pending worktree + #25 frozen duration + digest invalidation
    const wtBefore = out.beforeArch.archivedThreads.find((x) => x.threadId === 'thr-010');
    const roBefore = out.beforeArch.archivedThreads.find((x) => x.threadId === 'thr-011');
    assert.equal(wtBefore.git?.exists, true);
    assert.equal(wtBefore.duration?.totalMs, 42_000);
    assert.equal(wtBefore.duration?.frozenAt, '2026-11-29T02:00:00.000Z');
    assert.equal(roBefore.duration?.totalMs, 15_000);

    assert.notEqual(
      out.afterCompact.archivedDigest,
      out.beforeCompact.archivedDigest,
      'archivedDigest must change when archived worktree is removed externally',
    );
    const wtAfter = out.afterArch.archivedThreads.find((x) => x.threadId === 'thr-010');
    assert.equal(wtAfter.git?.exists, false, 'archivedOnly=1 must reflect git.exists=false after external deletion');
    assert.equal(wtAfter.duration?.totalMs, 42_000);
  } finally {
    removeTestTempDir(env.root);
  }
});

test('v1.3.0 Batch 2 static contracts: bypassCache:true on #24/#26 write paths, app.js rev 14, LF, and zero U+00B7', () => {
  const storeSrc = readFileSync(join(REPO_ROOT, 'lib', 'store.mjs'), 'utf8');
  for (const fnName of [
    'reverifyMemorySplitScope',
    'migrateProjectMemory',
    'requestBatchArchiveWorktreesToCoordinator',
  ]) {
    const idx = storeSrc.indexOf(`function ${fnName}(`);
    assert.notEqual(idx, -1, `Expected ${fnName} in lib/store.mjs`);
    const nextFn = storeSrc.indexOf('\nexport ', idx + 10);
    const block = storeSrc.slice(idx, nextFn > idx ? nextFn : idx + 8000);
    assert.match(block, /loadRegistry\(\s*\{\s*bypassCache:\s*true\s*\}\s*\)/, `${fnName} must use loadRegistry({ bypassCache: true })`);
  }

  const appSrc = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  assert.match(appSrc, /const EXPECTED_SERVER_API_REVISION = 38;/);

  for (const rel of [
    'lib/store.mjs',
    'lib/transcript.mjs',
    'lib/memory.mjs',
    'lib/version-drift.mjs',
    'sidecars/threads/main.mjs',
    'tests/v130-batch2-integration.test.mjs',
  ]) {
    const bytes = readFileSync(join(REPO_ROOT, rel));
    assert.equal(bytes.includes(Buffer.from('\r')), false, `${rel} must use strict LF`);
    assert.equal(bytes.toString('utf8').includes('\u00B7'), false, `${rel} must not contain U+00B7`);
  }
});
